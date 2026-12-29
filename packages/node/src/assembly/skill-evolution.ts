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
export const SKILL_EVOLUTION_STATE_SCHEMA = 'operon.node.skill-evolution-state/v1';

export const SKILL_EVOLUTION_STAGES = Object.freeze([
  'baseline', 'propose', 'review', 'authorize', 'decide', 'memory', 'register', 'restore', 'record',
] as const);

export const PROPOSAL_STATES = Object.freeze(['pending', 'approved', 'rejected', 'applied'] as const);

export type SkillEvolutionProposalState = (typeof PROPOSAL_STATES)[number];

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

/**
 * Durable state port. `load` returns the last state written by `save` (or
 * `undefined`/`null` on a fresh store); `save` receives a frozen, JSON-only
 * snapshot (`SKILL_EVOLUTION_STATE_SCHEMA`) and must persist it atomically.
 * A thrown `save` reverts the in-memory mutation and refuses the call.
 */
export interface SkillEvolutionStore {
  load(): unknown;
  save(state: unknown): void;
}

export interface SkillEvolutionOptions {
  readonly wiki: SkillEvolutionWiki;
  readonly memory?: SkillEvolutionMemoryPort;
  /** Optional durable state port; without it lineages live in process memory. */
  readonly store?: SkillEvolutionStore;
  /** Author recorded on every review; defaults to `operon-skill-evolution`. */
  readonly author?: string;
  /** Maximum versions in one skill lineage (baseline included); at least 2. */
  readonly maxVersions?: number;
}

export interface SkillEvolutionProposalInput {
  readonly skill: unknown;
  readonly proposals?: unknown;
  readonly evaluate: (skill: unknown) => unknown;
  /** Optional structured evaluator detail (`{ score, criterion }`) forwarded to `refineSkill`. */
  readonly evaluateDetail?: (skill: unknown) => unknown;
  /** Optional opaque preference sink; receives digest-only records produced by `refineSkill`. */
  readonly preferenceSink?: (record: unknown) => void;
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

/** JSON-only snapshot written through {@link SkillEvolutionStore}. */
export interface SkillEvolutionState {
  readonly schema: typeof SKILL_EVOLUTION_STATE_SCHEMA;
  readonly lineages: readonly {
    readonly skillKey: string;
    readonly path: readonly string[];
    readonly name: string;
    readonly versions: readonly SkillEvolutionVersion[];
  }[];
  readonly skills: Readonly<Record<string, unknown>>;
  readonly proposals: readonly {
    readonly id: string;
    readonly skillKey: string;
    readonly path: readonly string[];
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
    readonly revision: number;
    readonly reviewDigest: string;
    readonly candidate: unknown;
    readonly state: SkillEvolutionProposalState;
    readonly approvedBy: string | null;
    readonly approvalNote: string | null;
  }[];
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
  readonly revision: number;
  readonly reviewDigest: string;
  readonly candidate: SkillLike;
  state: SkillEvolutionProposalState;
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

const invalidState = (detail: string): never => {
  throw new NodeError(NODE_ERRORS.SKILL_EVOLUTION_STATE, detail);
};

const need = (condition: boolean, detail: string): void => {
  if (!condition) invalidState(detail);
};

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const readVersion = (value: unknown): SkillEvolutionVersion => {
  need(isObject(value), 'persisted version must be an object');
  const entry = value as Record<string, unknown>;
  need(Number.isInteger(entry.version) && (entry.version as number) >= 1,
    'persisted version number must be a positive integer');
  need((STATE_KINDS as readonly unknown[]).includes(entry.state), 'persisted version state is not recognised');
  need(typeof entry.digest === 'string' && entry.digest.length > 0,
    'persisted version digest must be a non-empty string');
  need(entry.proposalId === null || typeof entry.proposalId === 'string',
    'persisted version proposalId must be a string or null');
  need(entry.fromDigest === null || typeof entry.fromDigest === 'string',
    'persisted version fromDigest must be a string or null');
  need(entry.rollbackOf === null || (Number.isInteger(entry.rollbackOf) && (entry.rollbackOf as number) >= 1),
    'persisted version rollbackOf must be a positive integer or null');
  need(entry.actor === null || typeof entry.actor === 'string', 'persisted version actor must be a string or null');
  need(entry.note === null || typeof entry.note === 'string', 'persisted version note must be a string or null');
  return Object.freeze({
    version: entry.version as number,
    state: entry.state as SkillEvolutionVersionState,
    digest: entry.digest as string,
    proposalId: entry.proposalId as string | null,
    fromDigest: entry.fromDigest as string | null,
    rollbackOf: entry.rollbackOf as number | null,
    actor: entry.actor as string | null,
    note: entry.note as string | null,
  });
};

const readLineage = (value: unknown): Lineage => {
  need(isObject(value), 'persisted lineage must be an object');
  const entry = value as Record<string, unknown>;
  need(typeof entry.skillKey === 'string' && entry.skillKey.length > 0,
    'persisted lineage skillKey must be a non-empty string');
  need(Array.isArray(entry.path) && entry.path.length > 0
    && entry.path.every((segment) => typeof segment === 'string' && segment.length > 0),
  'persisted lineage path must be a non-empty array of non-empty strings');
  need(typeof entry.name === 'string' && entry.name.length > 0,
    'persisted lineage name must be a non-empty string');
  need(Array.isArray(entry.versions) && entry.versions.length > 0,
    'persisted lineage versions must be a non-empty array');
  return {
    skillKey: entry.skillKey as string,
    path: Object.freeze([...(entry.path as string[])]),
    name: entry.name as string,
    versions: (entry.versions as unknown[]).map(readVersion),
  };
};

const readSkillEntry = (value: unknown): SkillLike => {
  need(skillProblem(value) === null, 'persisted skill must satisfy the skill shape');
  return cloneSkill(value as SkillLike);
};

const readProposal = (value: unknown): {
  readonly id: string; readonly skillKey: string; readonly path: readonly string[]; readonly name: string;
  readonly baseDigest: string; readonly candidateDigest: string; readonly initial: number; readonly final: number;
  readonly accepted: number; readonly rejected: number; readonly suppressed: number;
  readonly stepsBefore: number; readonly stepsAfter: number; readonly author: string;
  readonly reviewId: string; readonly revision: number; readonly reviewDigest: string;
  readonly candidate: SkillLike; readonly state: SkillEvolutionProposalState;
  readonly approvedBy: string | null; readonly approvalNote: string | null;
} => {
  need(isObject(value), 'persisted proposal must be an object');
  const entry = value as Record<string, unknown>;
  for (const field of ['id', 'skillKey', 'name', 'baseDigest', 'candidateDigest', 'author', 'reviewId', 'reviewDigest']) {
    need(typeof entry[field] === 'string' && (entry[field] as string).length > 0,
      `persisted proposal ${field} must be a non-empty string`);
  }
  need(Array.isArray(entry.path) && entry.path.length > 0
    && entry.path.every((segment) => typeof segment === 'string' && segment.length > 0),
  'persisted proposal path must be a non-empty array of non-empty strings');
  need(isCount(entry.accepted) && isCount(entry.rejected) && isCount(entry.suppressed)
    && isCount(entry.stepsBefore) && isCount(entry.stepsAfter),
  'persisted proposal counts must be non-negative numbers');
  need(typeof entry.initial === 'number' && Number.isFinite(entry.initial)
    && typeof entry.final === 'number' && Number.isFinite(entry.final),
  'persisted proposal scores must be finite numbers');
  need(typeof entry.revision === 'number' && Number.isInteger(entry.revision) && entry.revision >= 0,
    'persisted proposal revision must be a non-negative integer');
  need((PROPOSAL_STATES as readonly unknown[]).includes(entry.state), 'persisted proposal state is not recognised');
  need(entry.approvedBy === null || typeof entry.approvedBy === 'string',
    'persisted proposal approvedBy must be a string or null');
  need(entry.approvalNote === null || typeof entry.approvalNote === 'string',
    'persisted proposal approvalNote must be a string or null');
  const decided = entry.state === 'approved' || entry.state === 'applied';
  need(!decided || (typeof entry.approvedBy === 'string' && typeof entry.approvalNote === 'string'),
    'a decided persisted proposal needs an approver and a note');
  return {
    id: entry.id as string,
    skillKey: entry.skillKey as string,
    path: Object.freeze([...(entry.path as string[])]),
    name: entry.name as string,
    baseDigest: entry.baseDigest as string,
    candidateDigest: entry.candidateDigest as string,
    initial: entry.initial as number,
    final: entry.final as number,
    accepted: entry.accepted as number,
    rejected: entry.rejected as number,
    suppressed: entry.suppressed as number,
    stepsBefore: entry.stepsBefore as number,
    stepsAfter: entry.stepsAfter as number,
    author: entry.author as string,
    reviewId: entry.reviewId as string,
    revision: entry.revision as number,
    reviewDigest: entry.reviewDigest as string,
    candidate: readSkillEntry(entry.candidate),
    state: entry.state as SkillEvolutionProposalState,
    approvedBy: entry.approvedBy as string | null,
    approvalNote: entry.approvalNote as string | null,
  };
};

const readState = (value: unknown): {
  readonly lineages: readonly Lineage[];
  readonly skills: ReadonlyArray<readonly [string, SkillLike]>;
  readonly proposals: readonly ReturnType<typeof readProposal>[];
} => {
  need(isObject(value), 'persisted state must be an object');
  const state = value as Record<string, unknown>;
  need(state.schema === SKILL_EVOLUTION_STATE_SCHEMA, 'persisted state has an unsupported schema');
  need(Array.isArray(state.lineages) && Array.isArray(state.proposals) && isObject(state.skills),
    'persisted state needs lineages, skills and proposals');
  return {
    lineages: (state.lineages as unknown[]).map(readLineage),
    skills: Object.entries(state.skills as Record<string, unknown>)
      .map(([digest, skill]) => [digest, readSkillEntry(skill)] as const),
    proposals: (state.proposals as unknown[]).map(readProposal),
  };
};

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
  if (options.store !== undefined && (!isObject(options.store)
    || typeof options.store.load !== 'function' || typeof options.store.save !== 'function')) {
    throw new NodeError(NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'store must expose load() and save()');
  }
  const wiki = options.wiki;
  const memory = options.memory;
  const store = options.store;
  const lineages = new Map<string, Lineage>();
  const proposals = new Map<string, ProposalRecord>();
  const skills = new Map<string, SkillLike>();

  const dumpState = (): SkillEvolutionState => Object.freeze({
    schema: SKILL_EVOLUTION_STATE_SCHEMA,
    lineages: Object.freeze([...lineages.values()].map((lineage) => Object.freeze({
      skillKey: lineage.skillKey,
      path: Object.freeze([...lineage.path]),
      name: lineage.name,
      versions: Object.freeze([...lineage.versions]),
    }))),
    skills: Object.freeze(Object.fromEntries(
      [...skills.entries()].map(([digest, skill]) => [digest, cloneSkill(skill)] as const),
    )),
    proposals: Object.freeze([...proposals.values()].map((record) => Object.freeze({
      id: record.id,
      skillKey: record.skillKey,
      path: Object.freeze([...record.path]),
      name: record.name,
      baseDigest: record.baseDigest,
      candidateDigest: record.candidateDigest,
      initial: record.initial,
      final: record.final,
      accepted: record.accepted,
      rejected: record.rejected,
      suppressed: record.suppressed,
      stepsBefore: record.stepsBefore,
      stepsAfter: record.stepsAfter,
      author: record.author,
      reviewId: record.reviewId,
      revision: record.revision,
      reviewDigest: record.reviewDigest,
      candidate: cloneSkill(record.candidate),
      state: record.state,
      approvedBy: record.approvedBy,
      approvalNote: record.approvalNote,
    }))),
  });

  const hydrate = (raw: unknown): void => {
    const state = readState(raw);
    lineages.clear();
    proposals.clear();
    skills.clear();
    for (const lineage of state.lineages) {
      lineages.set(lineage.skillKey, {
        skillKey: lineage.skillKey,
        path: Object.freeze([...lineage.path]),
        name: lineage.name,
        versions: [...lineage.versions],
      });
    }
    for (const [digest, skill] of state.skills) skills.set(digest, skill);
    for (const entry of state.proposals) {
      const review = __skills.createSkillReview({
        store: new __agent.ReviewStore(),
      }) as unknown as ReviewFlowLike;
      const submitted = review.submit(cloneSkill(entry.candidate), {
        revision: entry.revision,
        author: entry.author,
      });
      need(submitted.reviewId === entry.reviewId && submitted.digest === entry.reviewDigest,
        'persisted proposal review does not match its candidate');
      if (entry.state === 'approved' || entry.state === 'applied') {
        try {
          review.decide({
            decision: 'approve',
            actor: entry.approvedBy,
            note: entry.approvalNote,
            expectedRevision: entry.revision,
            expectedDigest: entry.reviewDigest,
          });
        } catch {
          return invalidState('persisted proposal approval cannot be replayed');
        }
      }
      proposals.set(entry.id, {
        id: entry.id,
        skillKey: entry.skillKey,
        path: [...entry.path],
        name: entry.name,
        baseDigest: entry.baseDigest,
        candidateDigest: entry.candidateDigest,
        initial: entry.initial,
        final: entry.final,
        accepted: entry.accepted,
        rejected: entry.rejected,
        suppressed: entry.suppressed,
        stepsBefore: entry.stepsBefore,
        stepsAfter: entry.stepsAfter,
        author: entry.author,
        reviewId: submitted.reviewId,
        review,
        revision: Number(submitted.revision),
        reviewDigest: submitted.digest,
        candidate: cloneSkill(entry.candidate),
        state: entry.state,
        approvedBy: entry.approvedBy,
        approvalNote: entry.approvalNote,
      });
    }
  };

  /** Write the current state; a refused write restores `before` and returns false. */
  const persist = (before: SkillEvolutionState | null): boolean => {
    if (store === undefined) return true;
    try {
      store.save(dumpState());
      return true;
    } catch {
      hydrate(before);
      return false;
    }
  };

  if (store !== undefined) {
    let loaded: unknown;
    try {
      loaded = store.load();
    } catch (error) {
      throw new NodeError(NODE_ERRORS.SKILL_EVOLUTION_STATE, `state store load failed: ${messageOf(error)}`);
    }
    if (loaded !== undefined && loaded !== null) hydrate(loaded);
  }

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
    if (input.evaluateDetail !== undefined && typeof input.evaluateDetail !== 'function') {
      return refusal('baseline', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'evaluateDetail must be a function');
    }
    if (input.preferenceSink !== undefined && typeof input.preferenceSink !== 'function') {
      return refusal('baseline', NODE_ERRORS.SKILL_EVOLUTION_INPUT, 'preferenceSink must be a function');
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
    if (input.evaluateDetail !== undefined) refineOptions.evaluateDetail = input.evaluateDetail;
    if (input.preferenceSink !== undefined) refineOptions.preferenceSink = input.preferenceSink;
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
    const before = store === undefined ? null : dumpState();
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
      revision: Number(submitted.revision),
      reviewDigest: submitted.digest,
      candidate: cloneSkill(candidate),
      state: 'pending',
      approvedBy: null,
      approvalNote: null,
    });
    if (!persist(before)) {
      return refusal('review', NODE_ERRORS.SKILL_EVOLUTION_STATE, 'state store refused the update', {
        skillKey, baseDigest, candidateDigest, ...counts,
      });
    }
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
    const before = store === undefined ? null : dumpState();
    proposal.state = decision === 'approve' ? 'approved' : 'rejected';
    proposal.approvedBy = decision === 'approve' ? actor : null;
    proposal.approvalNote = decision === 'approve' ? text : null;
    if (!persist(before)) {
      return refusal('decide', NODE_ERRORS.SKILL_EVOLUTION_STATE, 'state store refused the update', {
        proposalId, reviewId: proposal.reviewId,
      });
    }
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
    const before = store === undefined ? null : dumpState();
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
    if (!persist(before)) {
      return refusal('record', NODE_ERRORS.SKILL_EVOLUTION_STATE, 'state store refused the update', {
        proposalId, reviewId: proposal.reviewId, skillKey: proposal.skillKey, version,
        digest: proposal.candidateDigest, previousDigest: current.digest, memory: memoryOutcome,
      });
    }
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
    const before = store === undefined ? null : dumpState();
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
    if (!persist(before)) {
      return refusal('record', NODE_ERRORS.SKILL_EVOLUTION_STATE, 'state store refused the update', {
        proposalId, skillKey: proposal.skillKey, version, digest: target.digest,
        previousDigest: current.digest, restoredVersion: target.version, memory: memoryOutcome,
      });
    }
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
