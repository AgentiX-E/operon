// Skill review: candidates are reviewed as pointer-addressable step lines
// through the agent review state machine injected by the host, decisions feed
// the registration gate, and edit proposals are archived against the same
// revision as the annotations they answer.
//
// The module keeps no second review state machine: `store` is the injected
// review store (for example `ReviewStore` from `@agentix-e/operon-agent`), and
// skills maps candidate steps to `/steps/N` pointers on top of it.

import { REVIEW_ERRORS, SKILL_ERRORS, SKILL_REVIEW_FILE } from '@agentix-e/operon-specs';
import { hash, canonical } from './hash.js';
import { applyEdit } from './refine.js';
import { isObject } from './apiskill/internal.js';
import type { Skill, SkillStep } from './types.js';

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

interface ReviewStoreLike {
  open(input: { revision: string | number; files: Array<{ path: string; content: string }>; author: string | null }):
    { revision: string | number; digest: string; carried: number; orphaned: number };
  addThread(input: { file: string; line: number; quote: string; body: string; author: string | null }):
    { id: unknown };
  decide(input: {
    actor: string | null;
    decision: string | undefined;
    expectedRevision: unknown;
    expectedDigest: unknown;
  }): unknown;
}

interface SkillWikiLike {
  put(skill: unknown): unknown;
}

interface SubmitOptions {
  revision?: string | number;
  author?: string | null;
}

interface SubmitResult {
  readonly reviewId: string | null;
  readonly revision: string | number;
  readonly digest: string;
  readonly steps: number;
  readonly carried: number;
  readonly orphaned: number;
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
  annotations: AnnotationRecord[];
  proposals: ProposalRecord[];
  decisions: DecisionRecord[];
  lastDecision: DecisionRecord | null;
}

interface SkillReviewFlow {
  submit(skill: Skill, options?: SubmitOptions): Readonly<SubmitResult>;
  annotate(options?: AnnotateOptions): Readonly<AnnotationRecord>;
  proposeEdit(options?: ProposeEditOptions): Readonly<ProposalApplied> | Readonly<ProposalRejected>;
  decide(options?: DecideOptions): Readonly<DecisionResult>;
  register(options?: RegisterOptions): Readonly<RegisterRejected> | Readonly<RegisterAccepted>;
  status(): Readonly<ReviewStatus>;
}

interface CreateSkillReviewOptions {
  store?: unknown;
  reviewId?: string;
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

function assertStore(store: unknown): asserts store is ReviewStoreLike {
  if (!isObject(store)) {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'skill review needs an injected review store');
  }
  for (const method of ['open', 'addThread', 'decide']) {
    if (typeof store[method] !== 'function') {
      throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, `skill review store needs ${method}()`);
    }
  }
}

function assertWiki(wiki: unknown): asserts wiki is SkillWikiLike {
  if (!isObject(wiki) || typeof wiki.put !== 'function') {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'registration needs a wiki with put()');
  }
}

/**
 * Create a review flow for one skill candidate (and its follow-up revisions).
 * The injected store owns revisions, threads and decisions; this object maps
 * pointers, archives edit proposals and gates registration on an approval.
 */
export function createSkillReview(
  { store, reviewId }: CreateSkillReviewOptions = {},
): Readonly<SkillReviewFlow> {
  assertStore(store);
  const reviewStore: ReviewStoreLike = store;
  if (reviewId !== undefined && !nonEmpty(reviewId)) {
    throw new SkillReviewError(REVIEW_ERRORS.DECISION_INVALID, 'reviewId must be a non-empty string when present');
  }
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

  function status(): Readonly<ReviewStatus> {
    const state = lastDecision === null
      ? (candidate === null ? 'idle' : 'open')
      : STATE_OF[lastDecision.decision as string];
    return deepFreeze({
      reviewId: id,
      revision,
      digest,
      skillDigest,
      state,
      annotations: annotations.map((item) => ({ ...item })),
      proposals: proposals.map((item) => ({ ...item })),
      decisions: decisions.map((item) => ({ ...item })),
      lastDecision: lastDecision === null ? null : { ...lastDecision },
    });
  }

  return Object.freeze({
    submit,
    annotate,
    proposeEdit,
    decide,
    register,
    status,
  });
}
