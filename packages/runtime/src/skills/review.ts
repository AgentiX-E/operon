// Skill review: candidates are reviewed as pointer-addressable step lines
// through the agent review state machine injected by the host, decisions feed
// the registration gate, and edit proposals are archived against the same
// revision as the annotations they answer.
//
// The module keeps no second review state machine: `store` is the injected
// review store (for example `ReviewStore` from the runtime `agent` engine), and
// skills maps candidate steps to `/steps/N` pointers on top of it.

import {
  REVIEW_ERRORS, SKILL_ERRORS, SKILL_REVIEW_FILE,
  SKILL_REVIEW_EVENTS, SKILL_REVIEW_PROVIDER_CONTRACT, SKILL_REVIEW_PROVIDER_ERRORS,
} from '@agentix-e/operon-specs';
import { safeAttributeCode } from '../observability/attributes.js';
import { isObservability } from '../observability/emit.js';
import type { Observability } from '../observability/emit.js';
import { hash, canonical } from './hash.js';
import { buildSkillManifest } from './manifest.js';
import type { SkillManifest } from './manifest.js';
import { applyEdit } from './refine.js';
import { isObject } from './apiskill/internal.js';
import type {
  Skill, SkillReviewCompletedEvent, SkillReviewDegradedEvent, SkillReviewEvent, SkillReviewFinding,
  SkillReviewOutcome, SkillReviewOutcomeDegraded, SkillReviewProvider, SkillReviewProviderRequest,
  SkillReviewRequestedEvent, SkillReviewSkipped, SkillReviewStore, SkillStep,
} from './types.js';

export { SKILL_REVIEW_FILE };
export const SKILL_REVIEW_STATES: readonly string[] = Object.freeze(['idle', 'open', 'approved', 'changes-requested', 'commented']);

const POINTER = /^\/steps\/(0|[1-9]\d*)$/;
const STATE_OF: Readonly<Record<string, string>> = Object.freeze({
  approve: 'approved',
  'request-changes': 'changes-requested',
  comment: 'commented',
});

export class SkillReviewError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SkillReviewError';
    this.code = code;
    this.details = details;
  }
}

interface SubmitOptions {
  revision?: string | number;
  author?: string | null;
}

interface SubmitResult {
  readonly reviewId: string | null;
  readonly revision: string | number;
  readonly digest: string;
  readonly manifest: SkillManifest;
  readonly steps: number;
  readonly carried: number;
  readonly orphaned: number;
}

interface WikiLike {
  put(skill: unknown): unknown;
}

interface AnnotateOptions {
  pointer?: string;
  body?: string;
  author?: string | null;
}

interface AnnotationRecord {
  readonly threadId: unknown;
  readonly pointer: string;
  readonly line: number;
  readonly revision: string | number | null;
  readonly digest: string | null;
}

interface ReplyOptions {
  threadId?: string;
  body?: string;
  author?: string | null;
}

interface ReplyRecord {
  readonly ok: true;
  readonly threadId: string;
  readonly replies: number;
}

interface ResolveOptions {
  threadId?: string;
  actor?: string | null;
}

interface ResolveRecord {
  readonly ok: true;
  readonly threadId: string;
  readonly status: 'closed';
}

interface ReviewThreadReplyRecord {
  readonly author: string | null;
  readonly body: string;
}

interface ReviewThreadRecord {
  readonly id: string;
  readonly status: string;
  readonly anchor: { readonly file: string; readonly line: number; readonly quote: string };
  readonly replies: readonly ReviewThreadReplyRecord[];
  readonly resolvedBy: string | null;
}

interface ProposeEditOptions {
  ops?: readonly { kind?: unknown; at?: unknown; step?: unknown; [key: string]: unknown }[] | undefined;
  revision?: string | number | null;
}

interface ProposalRecord {
  readonly proposalId: string;
  readonly revision: string | number | null;
  readonly digest: string | null;
  readonly before: SkillStep[];
  readonly after: SkillStep[];
}

interface ProposalApplied extends ProposalRecord {
  readonly ok: true;
}

interface ProposalRejected {
  readonly ok: false;
  readonly code: string;
  readonly reason: string;
}

interface DecideOptions {
  decision?: string;
  note?: string;
  actor?: string | null;
  expectedRevision?: unknown;
  expectedDigest?: unknown;
}

interface DecisionRecord {
  readonly actor: string | null;
  readonly decision: string | undefined;
  readonly note: string;
  readonly revision: string | number | null;
  readonly digest: string | null;
}

interface DecisionResult {
  readonly ok: true;
  readonly reviewId: string | null;
  readonly decision: DecisionRecord;
}

interface RegisterOptions {
  wiki?: unknown;
  skill?: Skill;
}

interface RegisterRejected {
  readonly ok: false;
  readonly code: typeof SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED;
}

interface RegisterAccepted {
  readonly ok: true;
  readonly reviewId: string | null;
  readonly node: unknown;
}

interface ReviewStatus {
  reviewId: string | null;
  revision: string | number | null;
  digest: string | null;
  skillDigest: string | null;
  state: string | undefined;
  threads: ReviewThreadRecord[];
  annotations: AnnotationRecord[];
  proposals: ProposalRecord[];
  decisions: DecisionRecord[];
  lastDecision: DecisionRecord | null;
}

interface SkillReviewFlow {
  submit(skill: Skill, options?: SubmitOptions): Readonly<SubmitResult>;
  annotate(options?: AnnotateOptions): Readonly<AnnotationRecord>;
  reply(options?: ReplyOptions): Readonly<ReplyRecord>;
  resolve(options?: ResolveOptions): Readonly<ResolveRecord>;
  proposeEdit(options?: ProposeEditOptions): Readonly<ProposalApplied> | Readonly<ProposalRejected>;
  decide(options?: DecideOptions): Readonly<DecisionResult>;
  register(options?: RegisterOptions): Readonly<RegisterRejected> | Readonly<RegisterAccepted>;
  review(options?: { context?: unknown }): Promise<Readonly<SkillReviewOutcome>>;
  status(): Readonly<ReviewStatus>;
}

interface CreateSkillReviewOptions {
  store?: unknown;
  reviewId?: string;
  provider?: unknown;
  onEvent?: unknown;
  observability?: unknown;
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function isRevision(value: unknown): value is string | number {
  return nonEmpty(value) || (typeof value === 'number' && Number.isInteger(value) && value >= 0);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

function assertCandidate(skill: unknown): asserts skill is Skill {
  if (!isObject(skill) || !Array.isArray(skill.steps) || skill.steps.length === 0
    || skill.steps.some((step) => !isObject(step))) {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID,
      'a skill candidate needs a non-empty array of step objects');
  }
}

/** Map a candidate's steps to one reviewable line per step, in pointer order. */
export function skillReviewFiles(skill: Skill): Array<{ path: typeof SKILL_REVIEW_FILE; content: string }> {
  assertCandidate(skill);
  return [{ path: SKILL_REVIEW_FILE, content: skill.steps.map(canonical).join('\n') }];
}

function pointerIndex(pointer: unknown, steps: readonly unknown[]): number {
  const match = typeof pointer === 'string' ? POINTER.exec(pointer) : null;
  if (!match) {
    throw new SkillReviewError(REVIEW_ERRORS.ANCHOR_DRIFT, 'a skill anchor must name /steps/<index>');
  }
  const index = Number(match[1]);
  if (index >= steps.length) {
    throw new SkillReviewError(REVIEW_ERRORS.ANCHOR_DRIFT, `step ${index} is outside the candidate`);
  }
  return index;
}

function assertStore(store: unknown): asserts store is SkillReviewStore {
  if (!isObject(store)) {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'skill review needs an injected review store');
  }
  for (const method of ['open', 'addThread', 'reply', 'resolve', 'decide']) {
    if (typeof store[method] !== 'function') {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, `skill review store needs ${method}()`);
    }
  }
  if (!Array.isArray(store.threads)) {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'skill review store needs threads');
  }
}

function assertWiki(wiki: unknown): asserts wiki is WikiLike {
  if (!isObject(wiki) || typeof wiki.put !== 'function') {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'registration needs a wiki with put()');
  }
}

function assertProvider(provider: unknown): asserts provider is SkillReviewProvider {
  if (!isObject(provider) || Array.isArray(provider)) {
    throw new SkillReviewError(SKILL_REVIEW_PROVIDER_ERRORS.PROVIDER_INVALID,
      'a skill review provider must be an object with name and review fields');
  }
  if (Object.keys(provider).some((key) => key !== 'name' && key !== 'review')
    || typeof provider.name !== 'string' || provider.name.length === 0
    || typeof provider.review !== 'function') {
    throw new SkillReviewError(SKILL_REVIEW_PROVIDER_ERRORS.PROVIDER_INVALID,
      'a skill review provider needs a non-empty name and a review() function');
  }
}

function emptySkipped(): SkillReviewSkipped {
  return Object.freeze({
    total: 0,
    byReason: Object.freeze({ 'anchor-drift': 0, 'empty-body': 0, 'invalid-finding': 0 }),
  }) as SkillReviewSkipped;
}

function normalizeFindings(rawFindings: readonly unknown[], steps: readonly SkillStep[]): {
  findings: readonly SkillReviewFinding[];
  skipped: SkillReviewSkipped;
} {
  const counts: { 'anchor-drift': number; 'empty-body': number; 'invalid-finding': number } = {
    'anchor-drift': 0, 'empty-body': 0, 'invalid-finding': 0,
  };
  const findings: SkillReviewFinding[] = [];
  for (const raw of rawFindings) {
    if (!isObject(raw) || Array.isArray(raw)) {
      counts['invalid-finding'] += 1;
      continue;
    }
    const pointer = raw.pointer;
    const match = typeof pointer === 'string' ? POINTER.exec(pointer) : null;
    if (match === null || Number(match[1]) >= steps.length) {
      counts['anchor-drift'] += 1;
      continue;
    }
    const body = raw.body;
    if (typeof body !== 'string' || body.trim().length === 0) {
      counts['empty-body'] += 1;
      continue;
    }
    const severity = raw.severity;
    const rule = raw.rule;
    const replacement = raw.replacementStep;
    if ((severity !== undefined && severity !== null && typeof severity !== 'string')
      || (rule !== undefined && rule !== null && typeof rule !== 'string')
      || (replacement !== undefined && replacement !== null
        && (!isObject(replacement) || Array.isArray(replacement)))) {
      counts['invalid-finding'] += 1;
      continue;
    }
    findings.push(deepFreeze({
      pointer: pointer as string,
      body,
      severity: typeof severity === 'string' ? severity : null,
      rule: typeof rule === 'string' ? rule : null,
      replacementStep: replacement === undefined || replacement === null
        ? null
        : deepFreeze(clone(replacement as SkillStep)),
    }));
  }
  const skipped: SkillReviewSkipped = deepFreeze({
    total: counts['anchor-drift'] + counts['empty-body'] + counts['invalid-finding'],
    byReason: counts,
  });
  return { findings: Object.freeze(findings), skipped };
}

/**
 * Create a review flow for one skill candidate (and its follow-up revisions).
 * The injected store owns revisions, threads and decisions; this object maps
 * pointers, archives edit proposals and gates registration on an approval.
 */
export function createSkillReview(
  { store, reviewId, provider, onEvent, observability = null }: CreateSkillReviewOptions = {},
): Readonly<SkillReviewFlow> {
  assertStore(store);
  if (observability !== null && !isObservability(observability)) {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'observability must be an observability facade');
  }
  const obs: Observability | null = observability;
  const reviewStore: SkillReviewStore = store;
  if (reviewId !== undefined && !nonEmpty(reviewId)) {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'reviewId must be a non-empty string when present');
  }
  let providerRef: SkillReviewProvider | null = null;
  if (provider !== undefined) {
    assertProvider(provider);
    providerRef = provider;
  }
  if (onEvent !== undefined && typeof onEvent !== 'function') {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'review event listener must be a function');
  }
  const listener = onEvent as ((event: SkillReviewEvent) => void) | undefined;
  let id: string | null = reviewId ?? null;
  let candidate: Skill | null = null;
  let revision: string | number | null = null;
  let digest: string | null = null;
  let skillDigest: string | null = null;
  let lastDecision: DecisionRecord | null = null;
  let decisions: DecisionRecord[] = [];
  let annotations: AnnotationRecord[] = [];
  let proposals: ProposalRecord[] = [];

  function requireOpen(): Skill {
    if (candidate === null) {
      throw new SkillReviewError(REVIEW_ERRORS.STALE_DECISION, 'no skill candidate is open for review');
    }
    return candidate;
  }

  function submit(skill: Skill, options: SubmitOptions = {}): Readonly<SubmitResult> {
    const files = skillReviewFiles(skill);
    const manifest = buildSkillManifest(files);
    const nextRevision = options.revision;
    if (!isRevision(nextRevision)) {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID,
        'a skill review revision is a non-empty string or a non-negative integer');
    }
    const reviewed = clone(skill);
    const author = options.author ?? null;
    const opened = reviewStore.open({ revision: nextRevision, files, author });
    if (id === null) {
      id = `skill-review:${hash({ revision: nextRevision, steps: reviewed.steps }).slice(0, 24)}`;
    }
    candidate = reviewed;
    revision = opened.revision;
    digest = opened.digest;
    skillDigest = hash(reviewed);
    lastDecision = null;
    return Object.freeze({
      reviewId: id,
      revision: opened.revision,
      digest: opened.digest,
      manifest,
      steps: reviewed.steps.length,
      carried: opened.carried,
      orphaned: opened.orphaned,
    });
  }

  function annotate({ pointer, body, author }: AnnotateOptions = {}): Readonly<AnnotationRecord> {
    const current = requireOpen();
    const index = pointerIndex(pointer, current.steps);
    if (typeof body !== 'string' || body.trim().length === 0) {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'an annotation needs a non-blank body');
    }
    const pointerValue = pointer!;
    const thread = reviewStore.addThread({
      file: SKILL_REVIEW_FILE,
      line: index + 1,
      quote: canonical(current.steps[index]),
      body,
      author: author ?? null,
    });
    const record: AnnotationRecord = Object.freeze({
      threadId: thread.id, pointer: pointerValue, line: index + 1, revision, digest,
    });
    annotations = [...annotations, record];
    return record;
  }

  function reply({ threadId, body, author }: ReplyOptions = {}): Readonly<ReplyRecord> {
    requireOpen();
    if (!nonEmpty(threadId)) {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'a thread reply needs a non-empty threadId');
    }
    if (typeof body !== 'string' || body.trim().length === 0) {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'a thread reply needs a non-blank body');
    }
    const result = reviewStore.reply({ threadId, body, author: author ?? null });
    if (!isObject(result) || !Number.isInteger(result.replies) || result.replies < 0) {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'the review store returned no reply count');
    }
    return Object.freeze({ ok: true as const, threadId, replies: result.replies as number });
  }

  function resolve({ threadId, actor }: ResolveOptions = {}): Readonly<ResolveRecord> {
    requireOpen();
    if (!nonEmpty(threadId)) {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'a thread resolution needs a non-empty threadId');
    }
    reviewStore.resolve({ threadId, actor: actor ?? null });
    return Object.freeze({ ok: true as const, threadId, status: 'closed' as const });
  }

  function proposeEdit({ ops, revision: proposalRevision }: ProposeEditOptions = {}):
  Readonly<ProposalApplied> | Readonly<ProposalRejected> {
    const current = requireOpen();
    if (proposalRevision !== revision) {
      throw new SkillReviewError(REVIEW_ERRORS.STALE_DECISION,
        'an edit proposal must name the reviewed revision');
    }
    const applied = applyEdit(current, { ops });
    if (!applied.ok) {
      return Object.freeze({ ok: false, code: applied.code, reason: applied.reason });
    }
    const proposal: ProposalRecord = deepFreeze({
      proposalId: hash({ revision, ops }).slice(0, 16),
      revision,
      digest,
      before: clone(current.steps),
      after: clone(applied.skill.steps),
    });
    proposals = [...proposals, proposal];
    return Object.freeze({ ok: true, ...proposal });
  }

  function decide({
    decision, note = '', actor, expectedRevision, expectedDigest,
  }: DecideOptions = {}): Readonly<DecisionResult> {
    requireOpen();
    if (decision !== 'approve' && (typeof note !== 'string' || note.trim().length === 0)) {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID,
        'a non-approval decision needs a non-blank note');
    }
    if (expectedRevision !== revision || expectedDigest !== digest) {
      throw new SkillReviewError(REVIEW_ERRORS.STALE_DECISION, 'decision names a different revision or digest');
    }
    reviewStore.decide({
      actor: actor ?? null,
      decision,
      expectedRevision,
      expectedDigest,
    });
    const record: DecisionRecord = Object.freeze({
      actor: actor ?? null,
      decision,
      note: nonEmpty(note) ? note : '',
      revision,
      digest,
    });
    lastDecision = record;
    decisions = [...decisions, record];
    return Object.freeze({ ok: true, reviewId: id, decision: record });
  }

  function register({ wiki, skill }: RegisterOptions = {}):
  Readonly<RegisterRejected> | Readonly<RegisterAccepted> {
    assertWiki(wiki);
    if (lastDecision === null || lastDecision.decision !== 'approve') {
      return Object.freeze({ ok: false, code: SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED });
    }
    if (skill !== undefined && hash(skill) !== skillDigest) {
      return Object.freeze({ ok: false, code: SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED });
    }
    const node = wiki.put(skill === undefined ? candidate : clone(skill));
    return Object.freeze({ ok: true, reviewId: id, node });
  }

  function report(event: SkillReviewEvent): void {
    if (listener !== undefined) listener(deepFreeze(event));
  }

  function degrade(
    eventId: string, revisionValue: string | number, activeReviewId: string, digestValue: string | null,
    code: string, cause: string,
  ): Readonly<SkillReviewOutcomeDegraded> {
    const event: SkillReviewDegradedEvent = {
      event: SKILL_REVIEW_EVENTS.DEGRADED,
      eventId,
      contract: SKILL_REVIEW_PROVIDER_CONTRACT,
      revision: revisionValue,
      reviewId: activeReviewId,
      code,
      cause,
    };
    report(event);
    return Object.freeze({
      ok: false as const,
      degraded: true as const,
      eventId,
      reviewId: activeReviewId,
      revision: revisionValue,
      digest: digestValue,
      code,
      cause,
      findings: Object.freeze([]) as readonly SkillReviewFinding[],
      skipped: emptySkipped(),
      summary: null,
    });
  }

  async function review({ context }: { context?: unknown } = {}): Promise<Readonly<SkillReviewOutcome>> {
    const current = requireOpen();
    if (obs !== null) {
      const verdict = obs.veto('skill.review.before', { 'operon.skill.steps': current.steps.length });
      if (!verdict.allow) {
        const code = safeAttributeCode(verdict.code, 'E_HOOK_DENIED');
        obs.event('skill.review.after', { 'operon.outcome': 'refused', 'operon.error_code': code });
        const revisionValue = revision as string | number;
        const activeReviewId = id as string;
        const digestValue = digest;
        const eventId = hash({
          contract: SKILL_REVIEW_PROVIDER_CONTRACT, revision: revisionValue, steps: hash(current.steps),
        }).slice(0, 24);
        return degrade(eventId, revisionValue, activeReviewId, digestValue, verdict.code, 'pipeline hook denied');
      }
    }
    const outcome = await runReview(context === undefined ? {} : { context });
    if (obs !== null) obs.event('skill.review.after', { 'operon.outcome': outcome.ok ? 'ok' : 'error' });
    return outcome;
  }

  async function runReview({ context }: { context?: unknown } = {}): Promise<Readonly<SkillReviewOutcome>> {
    const current = requireOpen();
    const revisionValue = revision as string | number;
    const activeReviewId = id as string;
    const digestValue = digest;
    const eventId = hash({
      contract: SKILL_REVIEW_PROVIDER_CONTRACT,
      revision: revisionValue,
      steps: hash(current.steps),
    }).slice(0, 24);
    const requested: SkillReviewRequestedEvent = {
      event: SKILL_REVIEW_EVENTS.REQUESTED,
      eventId,
      contract: SKILL_REVIEW_PROVIDER_CONTRACT,
      revision: revisionValue,
      reviewId: activeReviewId,
      stepCount: current.steps.length,
    };
    report(requested);
    if (providerRef === null) {
      return degrade(eventId, revisionValue, activeReviewId, digestValue,
        SKILL_REVIEW_PROVIDER_ERRORS.PROVIDER_ABSENT, 'no review provider is injected');
    }
    const activeProvider: SkillReviewProvider = providerRef;
    const request: SkillReviewProviderRequest = deepFreeze({
      contract: SKILL_REVIEW_PROVIDER_CONTRACT,
      skill: clone(current),
      revision: revisionValue,
      reviewId: activeReviewId,
      context: context === undefined ? null : context,
    });
    let raw: unknown;
    try {
      raw = await activeProvider.review(request);
    } catch (error) {
      return degrade(eventId, revisionValue, activeReviewId, digestValue,
        SKILL_REVIEW_PROVIDER_ERRORS.PROVIDER_FAILED,
        error instanceof Error ? error.message : String(error));
    }
    if (!isObject(raw) || Array.isArray(raw) || !Array.isArray(raw.findings)) {
      return degrade(eventId, revisionValue, activeReviewId, digestValue,
        SKILL_REVIEW_PROVIDER_ERRORS.PROVIDER_FAILED,
        'provider result must be an object with a findings array');
    }
    const summaryRaw = raw.summary;
    if (summaryRaw !== undefined && summaryRaw !== null && typeof summaryRaw !== 'string') {
      return degrade(eventId, revisionValue, activeReviewId, digestValue,
        SKILL_REVIEW_PROVIDER_ERRORS.PROVIDER_FAILED,
        'provider summary must be a string when present');
    }
    const summary = typeof summaryRaw === 'string' ? summaryRaw : null;
    const normalized = normalizeFindings(raw.findings, current.steps);
    for (const finding of normalized.findings) {
      annotate({ pointer: finding.pointer, body: finding.body, author: `provider:${activeProvider.name}` });
    }
    const completed: SkillReviewCompletedEvent = {
      event: SKILL_REVIEW_EVENTS.COMPLETED,
      eventId,
      contract: SKILL_REVIEW_PROVIDER_CONTRACT,
      revision: revisionValue,
      reviewId: activeReviewId,
      findings: normalized.findings,
      skipped: normalized.skipped,
      summary,
    };
    report(completed);
    return Object.freeze({
      ok: true as const,
      degraded: false as const,
      eventId,
      reviewId: activeReviewId,
      revision: revisionValue,
      digest: digestValue,
      findings: normalized.findings,
      skipped: normalized.skipped,
      summary,
    });
  }

  function status(): Readonly<ReviewStatus> {
    const state = lastDecision === null
      ? (candidate === null ? 'idle' : 'open')
      : STATE_OF[lastDecision.decision as string];
    const threads: ReviewThreadRecord[] = reviewStore.threads.map((thread) => ({
      id: thread.id,
      status: thread.status,
      anchor: { file: thread.anchor.file, line: thread.anchor.line, quote: thread.anchor.quote },
      replies: thread.replies.map((item) => ({ author: item.author, body: item.body })),
      resolvedBy: thread.resolvedBy ?? null,
    }));
    return deepFreeze({
      reviewId: id,
      revision,
      digest,
      skillDigest,
      state,
      threads,
      annotations: annotations.map((item) => ({ ...item })),
      proposals: proposals.map((item) => ({ ...item })),
      decisions: decisions.map((item) => ({ ...item })),
      lastDecision: lastDecision === null ? null : { ...lastDecision },
    });
  }

  return Object.freeze({
    submit,
    annotate,
    reply,
    resolve,
    proposeEdit,
    decide,
    register,
    review,
    status,
  });
}
