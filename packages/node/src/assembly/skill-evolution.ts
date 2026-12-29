// Host-side self-improvement closed loop for skills: propose -> approve or
// reject -> apply -> rollback.
//
// A proposal runs the runtime's bounded refinement (`refineSkill`, which
// consults the RRSI acceptance authority `selectRound`) against a
// host-supplied held-out evaluator and opens a digest-bound skill review.
// Nothing is written to the SkillWiki and no applied version is appended
// until an actor other than the author approves with a non-blank note.
// Applying an approved proposal registers the candidate and appends one
// version to an append-only per-skill lineage; rolling back appends a new
// version that names the target and restores its digest in the wiki. Every result is frozen and no
// result carries evaluator code or candidate step text.

import { agent as __agent, skills as __skills } from '@agentix-e/operon-runtime';
import { SKILL_ERRORS } from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from '../errors.js';
import { hash } from '../hash.js';

export const SKILL_EVOLUTION_SCHEMA = 'operon.node.skill-evolution/v1';

export const SKILL_EVOLUTION_STAGES = Object.freeze([
  'baseline', 'propose', 'review', 'authorize', 'decide', 'memory', 'register', 'restore', 'record',
] as const);

export type SkillEvolutionStage = (typeof SKILL_EVOLUTION_STAGES)[number];

export const SKILL_EVOLUTION_DEFAULTS = Object.freeze({
  author: 'operon-skill-evolution',
  maxVersions: 128,
  maxNoteChars: 2000,
});

const STATE_KINDS = Object.freeze(['baseline', 'applied', 'rollback'] as const);

export type SkillEvolutionVersionState = (typeof STATE_KINDS)[number];

export interface SkillEvolutionMemoryPort {
  propose(input: unknown): unknown;
}

export interface SkillEvolutionWiki {
  put(skill: unknown): unknown;
  get(digest: string): unknown;
}

export interface SkillEvolutionMemory {
  readonly admitted: boolean;
  readonly id: string | null;
}

export interface SkillEvolutionOptions {
  readonly wiki: SkillEvolutionWiki;
  readonly memory?: SkillEvolutionMemoryPort;
  /** Author recorded on every review; defaults to `operon-skill-evolution`. */
  readonly author?: string;
  /** Maximum versions in one skill lineage (baseline included); at least 2. */
  readonly maxVersions?: number;
}

export interface SkillEvolutionProposalInput {
  readonly skill: unknown;
  readonly proposals?: unknown;
  readonly evaluate: (skill: unknown) => unknown;
  readonly taskDigest?: string;
  readonly maxDelta?: number;
  readonly maxProposals?: number;
  readonly suppressAfter?: number;
  readonly tieTolerance?: number;
}

export interface SkillEvolutionDecisionInput {
  readonly proposalId: string;
  readonly actor: string;
  readonly note: string;
}

export interface SkillEvolutionApplyInput {
  readonly proposalId: string;
}

export interface SkillEvolutionRollbackInput {
  readonly proposalId: string;
  readonly actor: string;
  readonly reason: string;
  readonly toVersion?: number;
}

export interface SkillEvolutionStageRecord {
  readonly stage: SkillEvolutionStage;
  readonly ok: boolean;
  readonly code: string | null;
  readonly detail: string | null;
}

export interface SkillEvolutionProposalResult {
  readonly ok: boolean;
  readonly stage: SkillEvolutionStage;
  readonly code: string | null;
  readonly detail: string | null;
  readonly stages: readonly SkillEvolutionStageRecord[];
  readonly proposalId: string | null;
  readonly reviewId: string | null;
  readonly skillKey: string | null;
  readonly baseDigest: string | null;
  readonly candidateDigest: string | null;
  readonly accepted: number;
  readonly rejected: number;
  readonly suppressed: number;
  readonly initial: number | null;
  readonly final: number | null;
  readonly stepsBefore: number | null;
  readonly stepsAfter: number | null;
}

export interface SkillEvolutionDecisionResult {
  readonly ok: boolean;
  readonly stage: SkillEvolutionStage;
  readonly code: string | null;
  readonly detail: string | null;
  readonly stages: readonly SkillEvolutionStageRecord[];
  readonly proposalId: string | null;
  readonly reviewId: string | null;
  readonly state: 'approved' | 'rejected' | null;
  readonly actor: string | null;
}

export interface SkillEvolutionApplyResult {
  readonly ok: boolean;
  readonly stage: SkillEvolutionStage;
  readonly code: string | null;
  readonly detail: string | null;
  readonly stages: readonly SkillEvolutionStageRecord[];
  readonly proposalId: string | null;
  readonly reviewId: string | null;
  readonly skillKey: string | null;
  readonly version: number | null;
  readonly digest: string | null;
  readonly previousDigest: string | null;
  readonly memory: SkillEvolutionMemory | null;
}

export interface SkillEvolutionRollbackResult {
  readonly ok: boolean;
  readonly stage: SkillEvolutionStage;
  readonly code: string | null;
  readonly detail: string | null;
  readonly stages: readonly SkillEvolutionStageRecord[];
  readonly proposalId: string | null;
  readonly skillKey: string | null;
  readonly version: number | null;
  readonly digest: string | null;
  readonly previousDigest: string | null;
  readonly restoredVersion: number | null;
  readonly memory: SkillEvolutionMemory | null;
}

export interface SkillEvolutionVersion {
  readonly version: number;
  readonly state: SkillEvolutionVersionState;
  readonly digest: string;
  readonly proposalId: string | null;
  readonly fromDigest: string | null;
  readonly rollbackOf: number | null;
  readonly actor: string | null;
  readonly note: string | null;
}

export interface SkillEvolutionHistory {
  readonly skillKey: string;
  readonly path: readonly string[];
  readonly name: string;
  readonly versions: readonly SkillEvolutionVersion[];
}

export interface SkillEvolution {
  readonly schema: typeof SKILL_EVOLUTION_SCHEMA;
  readonly stages: readonly SkillEvolutionStage[];
  propose(input: SkillEvolutionProposalInput): Promise<SkillEvolutionProposalResult>;
  approve(input: SkillEvolutionDecisionInput): Promise<SkillEvolutionDecisionResult>;
  reject(input: SkillEvolutionDecisionInput): Promise<SkillEvolutionDecisionResult>;
  apply(input: SkillEvolutionApplyInput): Promise<SkillEvolutionApplyResult>;
  rollback(input: SkillEvolutionRollbackInput): Promise<SkillEvolutionRollbackResult>;
  history(): readonly SkillEvolutionHistory[];
}

interface SkillLike {
  path: string[];
  name: string;
  steps: Record<string, unknown>[];
  [key: string]: unknown;
}

interface RefineOutcome {
  readonly skill: SkillLike;
  readonly initial: number;
  readonly baseline: number;
  readonly accepted: readonly unknown[];
  readonly rejected: readonly unknown[];
  readonly suppressed: readonly unknown[];
}

interface ReviewSubmit {
  readonly reviewId: string;
  readonly revision: string | number;
  readonly digest: string;
}

interface ReviewFlowLike {
  submit(skill: unknown, options: { revision: number; author: string }): ReviewSubmit;
  decide(input: Record<string, unknown>): unknown;
  register(input: Record<string, unknown>): unknown;
}

interface ProposalRecord {
  readonly id: string;
  readonly skillKey: string;
  readonly path: string[];
  readonly name: string;
  readonly baseDigest: string;
  readonly candidateDigest: string;
  readonly initial: number;
  readonly final: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly suppressed: number;
  readonly stepsBefore: number;
  readonly stepsAfter: number;
  readonly author: string;
  readonly reviewId: string;
  readonly review: ReviewFlowLike;
  readonly revision: string | number;
  readonly reviewDigest: string;
  readonly candidate: SkillLike;
  state: 'pending' | 'approved' | 'rejected' | 'applied';
  approvedBy: string | null;
  approvalNote: string | null;
}

interface Lineage {
  readonly skillKey: string;
  readonly path: readonly string[];
  readonly name: string;
  versions: SkillEvolutionVersion[];
}

type MemoryOutcome =
  | { readonly ok: true; readonly value: SkillEvolutionMemory }
  | { readonly ok: false; readonly code: string; readonly detail: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const codeOf = (error: unknown, fallback: string): string => {
  const code = isObject(error) ? error.code : undefined;
  return typeof code === 'string' ? code : fallback;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const cloneSkill = (skill: SkillLike): SkillLike => JSON.parse(JSON.stringify(skill)) as SkillLike;

const skillProblem = (value: unknown): string | null => {
  if (!isObject(value)) return 'skill must be an object';
  const { path, name, steps } = value;
  if (!Array.isArray(path) || path.length === 0) {
    return 'skill.path must be a non-empty array of non-empty strings';
  }
  if (path.some((segment) => typeof segment !== 'string' || segment.length === 0)) {
    return 'skill.path must be a non-empty array of non-empty strings';
  }
  if (typeof name !== 'string' || name.length === 0) return 'skill.name must be a non-empty string';
  if (!Array.isArray(steps) || steps.length === 0) return 'skill.steps must be a non-empty array of step objects';
  if (steps.some((step) => !isObject(step))) return 'skill.steps must be a non-empty array of step objects';
  return null;
};

const proposeMemory = async (
  memory: SkillEvolutionMemoryPort,
  note: string,
  id: string,
  context: Record<string, unknown>,
): Promise<MemoryOutcome> => {
  let raw: unknown;
  try {
    raw = await memory.propose({ text: note, id, context });
  } catch (error) {
    return { ok: false, code: codeOf(error, NODE_ERRORS.MEMORY_FAILED), detail: messageOf(error) };
  }
  if (!isObject(raw)) {
    return { ok: false, code: NODE_ERRORS.MEMORY_FAILED, detail: 'memory propose returned a non-object' };
  }
  if (raw.ok !== true) {
    const code = typeof raw.code === 'string' ? raw.code : NODE_ERRORS.MEMORY_FAILED;
    const cause = typeof raw.cause === 'string' ? raw.cause : '';
    return { ok: false, code, detail: cause.length > 0 ? cause : 'memory propose degraded' };
  }
  if (typeof raw.admitted !== 'boolean') {
    return { ok: false, code: NODE_ERRORS.MEMORY_FAILED, detail: 'memory propose result needs a boolean admitted' };
  }
  return {
    ok: true,
    value: Object.freeze({ admitted: raw.admitted, id: typeof raw.id === 'string' ? raw.id : null }),
  };
};

const boundedText = (value: string): string => value.trim().slice(0, SKILL_EVOLUTION_DEFAULTS.maxNoteChars);

export function createSkillEvolution(options: SkillEvolutionOptions): SkillEvolution {
  if (!isObject(options) || !isObject(options.wiki)
    || typeof options.wiki.put !== 'function' || typeof options.wiki.get !== 'function') {
    throw new NodeError(NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'createSkillEvolution requires a wiki with put() and get()');
  }
  if (options.memory !== undefined && (!isObject(options.memory) || typeof options.memory.propose !== 'function')) {
    throw new NodeError(NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'memory must expose a propose function');
  }
  const author = options.author === undefined ? SKILL_EVOLUTION_DEFAULTS.author : options.author;
  if (typeof author !== 'string' || author.trim().length === 0) {
    throw new NodeError(NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'author must be a non-empty string');
  }
  const maxVersions = options.maxVersions === undefined ? SKILL_EVOLUTION_DEFAULTS.maxVersions : options.maxVersions;
  if (!Number.isInteger(maxVersions) || maxVersions < 2) {
    throw new NodeError(NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'maxVersions must be an integer of at least 2');
  }
  const wiki = options.wiki;
  const memory = options.memory;
  const lineages = new Map<string, Lineage>();
  const proposals = new Map<string, ProposalRecord>();
  const skills = new Map<string, SkillLike>();

  const propose = async (input: SkillEvolutionProposalInput): Promise<SkillEvolutionProposalResult> => {
    const stages: SkillEvolutionStageRecord[] = [];
    const record = (stage: SkillEvolutionStage, ok: boolean, code: string | null, detail: string | null): void => {
      stages.push(Object.freeze({ stage, ok, code, detail }));
    };
    const refusal = (stage: SkillEvolutionStage, code: string, detail: string,
      extras: Partial<SkillEvolutionProposalResult> = {}): SkillEvolutionProposalResult =>
      Object.freeze({
        ok: false, stage, code, detail, stages: Object.freeze([...stages]),
        proposalId: null, reviewId: null, skillKey: null, baseDigest: null, candidateDigest: null,
        accepted: 0, rejected: 0, suppressed: 0, initial: null, final: null,
        stepsBefore: null, stepsAfter: null, ...extras,
      });

    if (!isObject(input)) {
      return refusal('baseline', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'proposal input must be an object');
    }
    const problem = skillProblem(input.skill);
    if (problem !== null) {
      return refusal('baseline', NODE_ERRORS.SKILL_EVOLUTION_INPUT, problem);
    }
    if (typeof input.evaluate !== 'function') {
      return refusal('baseline', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'evaluate must be a function');
    }
    const skill = input.skill as SkillLike;
    const path = [...skill.path];
    const name = skill.name;
    const skillKey = hash({ path, name }).slice(0, 24);
    const baseDigest = __skills.hash({ path, name, steps: skill.steps }) as string;
    const lineage = lineages.get(skillKey);
    const current = lineage === undefined ? undefined : lineage.versions[lineage.versions.length - 1];
    if (current !== undefined && current.digest !== baseDigest) {
      return refusal('baseline', NODE_ERRORS.SKILL_EVOLUTION_STATE,
        'baseline skill does not match the current version', { skillKey, baseDigest });
    }
    const baseVersion = current === undefined ? 1 : current.version;
    record('baseline', true, null, `baseline ${baseDigest.slice(0, 12)}`);

    const refineOptions: Record<string, unknown> = {
      proposals: input.proposals === undefined ? [] : input.proposals,
      evaluate: input.evaluate,
    };
    if (input.taskDigest !== undefined) refineOptions.taskDigest = input.taskDigest;
    if (input.maxDelta !== undefined) refineOptions.maxDelta = input.maxDelta;
    if (input.maxProposals !== undefined) refineOptions.maxProposals = input.maxProposals;
    if (input.suppressAfter !== undefined) refineOptions.suppressAfter = input.suppressAfter;
    if (input.tieTolerance !== undefined) refineOptions.tieTolerance = input.tieTolerance;

    let refined: RefineOutcome;
    try {
      refined = __skills.refineSkill(skill as never, refineOptions as never) as unknown as RefineOutcome;
    } catch (error) {
      return refusal('propose', codeOf(error, NODE_ERRORS.SKILL_EVOLUTION_INPUT), messageOf(error), {
        skillKey, baseDigest, stepsBefore: skill.steps.length,
      });
    }
    const accepted = refined.accepted.length;
    const rejected = refined.rejected.length;
    const suppressed = refined.suppressed.length;
    const counts = {
      accepted, rejected, suppressed, initial: refined.initial, final: refined.baseline,
      stepsBefore: skill.steps.length,
    };
    record('propose', true, null, `accepted ${accepted}, rejected ${rejected}, suppressed ${suppressed}`);
    if (accepted === 0) {
      return Object.freeze({
        ok: true, stage: 'propose', code: null, detail: 'no accepted edit; skill unchanged',
        stages: Object.freeze([...stages]), proposalId: null, reviewId: null, skillKey,
        baseDigest, candidateDigest: baseDigest, ...counts, stepsAfter: skill.steps.length,
      });
    }
    if (baseVersion + 1 > maxVersions) {
      return refusal('review', NODE_ERRORS.SKILL_EVOLUTION_STATE,
        `version limit ${maxVersions} reached`, { skillKey, baseDigest, ...counts });
    }
    const candidate = refined.skill;
    const candidateDigest = __skills.hash({ path, name, steps: candidate.steps }) as string;
    const proposalId = hash({
      schema: SKILL_EVOLUTION_SCHEMA, skillKey, baseDigest, candidateDigest, accepted, rejected,
    }).slice(0, 24);
    if (proposals.has(proposalId)) {
      return refusal('review', NODE_ERRORS.SKILL_EVOLUTION_STATE, 'proposal already recorded', {
        skillKey, baseDigest, candidateDigest, ...counts,
      });
    }
    const review = __skills.createSkillReview({
      store: new __agent.ReviewStore(),
    }) as unknown as ReviewFlowLike;
    const submitted = review.submit(cloneSkill(candidate), { revision: 1, author });
    if (lineage === undefined) {
      lineages.set(skillKey, {
        skillKey,
        path: Object.freeze(path),
        name,
        versions: [Object.freeze({
          version: 1, state: 'baseline', digest: baseDigest, proposalId: null,
          fromDigest: null, rollbackOf: null, actor: null, note: null,
        })],
      });
      skills.set(baseDigest, cloneSkill(skill));
    }
    skills.set(candidateDigest, cloneSkill(candidate));
    proposals.set(proposalId, {
      id: proposalId,
      skillKey,
      path,
      name,
      baseDigest,
      candidateDigest,
      initial: refined.initial,
      final: refined.baseline,
      accepted,
      rejected,
      suppressed,
      stepsBefore: skill.steps.length,
      stepsAfter: candidate.steps.length,
      author,
      reviewId: submitted.reviewId,
      review,
      revision: submitted.revision,
      reviewDigest: submitted.digest,
      candidate: cloneSkill(candidate),
      state: 'pending',
      approvedBy: null,
      approvalNote: null,
    });
    record('review', true, null, `review ${submitted.reviewId}`);
    return Object.freeze({
      ok: true, stage: 'review', code: null, detail: null, stages: Object.freeze([...stages]),
      proposalId, reviewId: submitted.reviewId, skillKey, baseDigest, candidateDigest,
      ...counts, stepsAfter: candidate.steps.length,
    });
  };

  const decide = async (
    input: SkillEvolutionDecisionInput,
    decision: 'approve' | 'reject',
  ): Promise<SkillEvolutionDecisionResult> => {
    const stages: SkillEvolutionStageRecord[] = [];
    const record = (stage: SkillEvolutionStage, ok: boolean, code: string | null, detail: string | null): void => {
      stages.push(Object.freeze({ stage, ok, code, detail }));
    };
    const refusal = (stage: SkillEvolutionStage, code: string, detail: string,
      extras: Partial<SkillEvolutionDecisionResult> = {}): SkillEvolutionDecisionResult =>
      Object.freeze({
        ok: false, stage, code, detail, stages: Object.freeze([...stages]),
        proposalId: null, reviewId: null, state: null, actor: null, ...extras,
      });

    if (!isObject(input)) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'decision input must be an object');
    }
    const { proposalId, actor, note } = input;
    if (typeof proposalId !== 'string' || proposalId.length === 0) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'proposalId must be a non-empty string');
    }
    if (typeof actor !== 'string' || actor.trim().length === 0) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'actor must be a non-empty string', { proposalId });
    }
    if (typeof note !== 'string' || note.trim().length === 0) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'a decision needs a non-blank note', { proposalId });
    }
    const proposal = proposals.get(proposalId);
    if (proposal === undefined) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_STATE, 'unknown proposal', { proposalId });
    }
    if (proposal.state !== 'pending') {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_STATE, `proposal is ${proposal.state}`, {
        proposalId, reviewId: proposal.reviewId,
      });
    }
    record('authorize', true, null, `${proposal.skillKey.slice(0, 12)} ${decision}`);
    const text = boundedText(note);
    try {
      proposal.review.decide({
        decision: decision === 'approve' ? 'approve' : 'request-changes',
        actor,
        note: text,
        expectedRevision: proposal.revision,
        expectedDigest: proposal.reviewDigest,
      });
    } catch (error) {
      return refusal('decide', codeOf(error, NODE_ERRORS.SKILL_EVOLUTION_STATE), messageOf(error), {
        proposalId, reviewId: proposal.reviewId,
      });
    }
    proposal.state = decision === 'approve' ? 'approved' : 'rejected';
    proposal.approvedBy = decision === 'approve' ? actor : null;
    proposal.approvalNote = decision === 'approve' ? text : null;
    record('decide', true, null, `${decision} by ${actor}`);
    return Object.freeze({
      ok: true, stage: 'decide', code: null, detail: null, stages: Object.freeze([...stages]),
      proposalId, reviewId: proposal.reviewId,
      state: decision === 'approve' ? 'approved' : 'rejected', actor,
    });
  };

  const apply = async (input: SkillEvolutionApplyInput): Promise<SkillEvolutionApplyResult> => {
    const stages: SkillEvolutionStageRecord[] = [];
    const record = (stage: SkillEvolutionStage, ok: boolean, code: string | null, detail: string | null): void => {
      stages.push(Object.freeze({ stage, ok, code, detail }));
    };
    const refusal = (stage: SkillEvolutionStage, code: string, detail: string,
      extras: Partial<SkillEvolutionApplyResult> = {}): SkillEvolutionApplyResult =>
      Object.freeze({
        ok: false, stage, code, detail, stages: Object.freeze([...stages]),
        proposalId: null, reviewId: null, skillKey: null, version: null, digest: null,
        previousDigest: null, memory: null, ...extras,
      });

    if (!isObject(input)) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'apply input must be an object');
    }
    const { proposalId } = input;
    if (typeof proposalId !== 'string' || proposalId.length === 0) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'proposalId must be a non-empty string');
    }
    const proposal = proposals.get(proposalId);
    if (proposal === undefined) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_STATE, 'unknown proposal', { proposalId });
    }
    if (proposal.state === 'pending') {
      return refusal('authorize', SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED, 'proposal has not been approved', {
        proposalId, reviewId: proposal.reviewId,
      });
    }
    if (proposal.state !== 'approved') {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_STATE, `proposal is ${proposal.state}`, {
        proposalId, reviewId: proposal.reviewId,
      });
    }
    const lineage = lineages.get(proposal.skillKey) as Lineage;
    const current = lineage.versions[lineage.versions.length - 1] as SkillEvolutionVersion;
    if (current.digest !== proposal.baseDigest) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_STATE, 'baseline changed since the proposal', {
        proposalId, reviewId: proposal.reviewId, skillKey: proposal.skillKey, previousDigest: current.digest,
      });
    }
    if (current.version + 1 > maxVersions) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_STATE, `version limit ${maxVersions} reached`, {
        proposalId, reviewId: proposal.reviewId, skillKey: proposal.skillKey, previousDigest: current.digest,
      });
    }
    const version = current.version + 1;
    record('authorize', true, null, `apply ${proposal.id.slice(0, 12)}`);
    let memoryOutcome: SkillEvolutionMemory | null = null;
    if (memory !== undefined) {
      const note = boundedText(`Skill ${proposal.path.join('/')}/${proposal.name} evolved to version ${version} `
        + `(digest ${proposal.candidateDigest.slice(0, 12)}) via proposal ${proposal.id.slice(0, 12)} `
        + `approved by ${proposal.approvedBy}.`);
      const outcome = await proposeMemory(
        memory,
        note,
        `skill-evolution:${proposal.skillKey}:${version}`,
        { skillKey: proposal.skillKey, version, digest: proposal.candidateDigest },
      );
      if (!outcome.ok) {
        return refusal('memory', outcome.code, outcome.detail, {
          proposalId, reviewId: proposal.reviewId, skillKey: proposal.skillKey, version,
          digest: proposal.candidateDigest, previousDigest: current.digest,
        });
      }
      memoryOutcome = outcome.value;
      record('memory', true, null, outcome.value.admitted ? 'memory note admitted' : 'memory note not admitted');
    } else {
      record('memory', true, null, 'no memory port configured');
    }
    // The proposal was approved above, so registration always returns the
    // node the wiki derived from the reviewed candidate.
    proposal.review.register({ wiki });
    record('register', true, null, `registered ${proposal.candidateDigest.slice(0, 12)}`);
    lineage.versions = [...lineage.versions, Object.freeze({
      version,
      state: 'applied',
      digest: proposal.candidateDigest,
      proposalId: proposal.id,
      fromDigest: current.digest,
      rollbackOf: null,
      actor: proposal.approvedBy,
      note: proposal.approvalNote,
    })];
    proposal.state = 'applied';
    skills.set(proposal.candidateDigest, cloneSkill(proposal.candidate));
    record('record', true, null, `version ${version} ${proposal.candidateDigest.slice(0, 12)}`);
    return Object.freeze({
      ok: true, stage: 'record', code: null, detail: null, stages: Object.freeze([...stages]),
      proposalId, reviewId: proposal.reviewId, skillKey: proposal.skillKey, version,
      digest: proposal.candidateDigest, previousDigest: current.digest, memory: memoryOutcome,
    });
  };

  const rollback = async (input: SkillEvolutionRollbackInput): Promise<SkillEvolutionRollbackResult> => {
    const stages: SkillEvolutionStageRecord[] = [];
    const record = (stage: SkillEvolutionStage, ok: boolean, code: string | null, detail: string | null): void => {
      stages.push(Object.freeze({ stage, ok, code, detail }));
    };
    const refusal = (stage: SkillEvolutionStage, code: string, detail: string,
      extras: Partial<SkillEvolutionRollbackResult> = {}): SkillEvolutionRollbackResult =>
      Object.freeze({
        ok: false, stage, code, detail, stages: Object.freeze([...stages]),
        proposalId: null, skillKey: null, version: null, digest: null, previousDigest: null,
        restoredVersion: null, memory: null, ...extras,
      });

    if (!isObject(input)) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'rollback input must be an object');
    }
    const { proposalId, actor, reason, toVersion } = input;
    if (typeof proposalId !== 'string' || proposalId.length === 0) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'proposalId must be a non-empty string');
    }
    if (typeof actor !== 'string' || actor.trim().length === 0) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'actor must be a non-empty string', { proposalId });
    }
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'a rollback needs a non-blank reason', { proposalId });
    }
    if (toVersion !== undefined && (typeof toVersion !== 'number' || !Number.isInteger(toVersion) || toVersion < 1)) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'toVersion must be a positive integer when present', { proposalId });
    }
    const proposal = proposals.get(proposalId);
    if (proposal === undefined) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_STATE, 'unknown proposal', { proposalId });
    }
    if (proposal.state !== 'applied') {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_STATE, `proposal is ${proposal.state}`, {
        proposalId, skillKey: proposal.skillKey,
      });
    }
    const lineage = lineages.get(proposal.skillKey) as Lineage;
    const current = lineage.versions[lineage.versions.length - 1] as SkillEvolutionVersion;
    const targetNumber = toVersion === undefined ? current.version - 1 : toVersion;
    const target = lineage.versions.find((entry) => entry.version === targetNumber);
    if (target === undefined || targetNumber >= current.version) {
      return refusal('authorize', NODE_ERRORS.SKILL_EVOLUTION_STATE, 'rollback target is not an earlier version', {
        proposalId, skillKey: proposal.skillKey, previousDigest: current.digest,
      });
    }
    const version = current.version + 1;
    record('authorize', true, null, `rollback from ${current.version} to ${target.version}`);
    let memoryOutcome: SkillEvolutionMemory | null = null;
    if (memory !== undefined) {
      const note = boundedText(`Skill ${proposal.path.join('/')}/${proposal.name} rolled back to version `
        + `${target.version} (digest ${target.digest.slice(0, 12)}) at version ${version} by ${boundedText(actor)}: `
        + `${boundedText(reason)}`);
      const outcome = await proposeMemory(
        memory,
        note,
        `skill-evolution:${proposal.skillKey}:${version}`,
        { skillKey: proposal.skillKey, version, digest: target.digest, rollbackOf: target.version },
      );
      if (!outcome.ok) {
        return refusal('memory', outcome.code, outcome.detail, {
          proposalId, skillKey: proposal.skillKey, version, digest: target.digest,
          previousDigest: current.digest, restoredVersion: target.version,
        });
      }
      memoryOutcome = outcome.value;
      record('memory', true, null, outcome.value.admitted ? 'memory note admitted' : 'memory note not admitted');
    } else {
      record('memory', true, null, 'no memory port configured');
    }
    const restored = skills.get(target.digest) as SkillLike;
    wiki.put(cloneSkill(restored));
    record('restore', true, null, `restored ${target.digest.slice(0, 12)}`);
    lineage.versions = [...lineage.versions, Object.freeze({
      version,
      state: 'rollback',
      digest: target.digest,
      proposalId: null,
      fromDigest: current.digest,
      rollbackOf: target.version,
      actor: boundedText(actor),
      note: boundedText(reason),
    })];
    record('record', true, null, `version ${version} ${target.digest.slice(0, 12)}`);
    return Object.freeze({
      ok: true, stage: 'record', code: null, detail: null, stages: Object.freeze([...stages]),
      proposalId, skillKey: proposal.skillKey, version, digest: target.digest,
      previousDigest: current.digest, restoredVersion: target.version, memory: memoryOutcome,
    });
  };

  const history = (): readonly SkillEvolutionHistory[] =>
    Object.freeze([...lineages.values()]
      .sort((left, right) => left.skillKey.localeCompare(right.skillKey))
      .map((lineage) => Object.freeze({
        skillKey: lineage.skillKey,
        path: Object.freeze([...lineage.path]),
        name: lineage.name,
        versions: Object.freeze([...lineage.versions]),
      })));

  return Object.freeze({
    schema: SKILL_EVOLUTION_SCHEMA,
    stages: SKILL_EVOLUTION_STAGES,
    propose,
    approve: (input: SkillEvolutionDecisionInput) => decide(input, 'approve'),
    reject: (input: SkillEvolutionDecisionInput) => decide(input, 'reject'),
    apply,
    rollback,
    history,
  });
}
