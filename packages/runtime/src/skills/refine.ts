// Bounded refinement: only add / delete / replace of single steps, net length
// change at most two, and every candidate is judged on a held-out evaluation.
// An edit is accepted only when the held-out score strictly improves, or ties
// while the skill gets shorter. Rejected directions are suppressed after a run
// of refusals instead of spending more holdout evaluations on them.

import {
  SKILL_ERRORS, initialState, screenBeforeScore, selectRound,
} from '@agentix-e/operon-specs';
import type { EvolutionEdit, SearchState } from '@agentix-e/operon-specs';
import { isObservability } from '../observability/emit.js';
import type { Observability } from '../observability/emit.js';
import { hash } from './hash.js';
import { isObject } from './apiskill/internal.js';
import type { Skill, SkillPreferenceRecord, SkillStep } from './types.js';

export const SKILL_PREFERENCE_SCHEMA = 'operon.skill-preference/1';

export const REFINE_DEFAULTS = Object.freeze({
  maxDelta: 2,
  maxProposals: 5,
  suppressAfter: 3,
});

// Scores enter the RRSI selector in hundredths (0..10000), the unit its
// thresholds are defined in; costs are the step count of the candidate, so a
// shorter skill is cheaper. `saveFraction` is a positive epsilon because any
// strictly shorter skill must earn the in-band cost credit while an equal-cost
// tie must not.
const SCORE_UNITS = 10000;
const SAVE_EPSILON = 1e-9;
const toScore = (value: number): number => Math.round(value * SCORE_UNITS);

export class RefineError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'RefineError';
    this.code = code;
    this.details = details;
  }
}

interface EditOp {
  kind?: unknown;
  at?: unknown;
  step?: unknown;
  [key: string]: unknown;
}

interface EditInput {
  ops?: readonly EditOp[] | undefined;
  kind?: unknown;
  at?: unknown;
  step?: unknown;
  [key: string]: unknown;
}

interface ApplyEditOptions {
  maxDelta?: number;
}

interface EditFailure {
  ok: false;
  code: string;
  reason: string;
}

interface EditSuccess {
  ok: true;
  skill: Skill;
}

type EditResult = EditFailure | EditSuccess;

interface ScoreAvailable {
  score: number;
  abstain: false;
  criterion: string | null;
}

interface ScoreAbstain {
  score: null;
  abstain: true;
  criterion: string | null;
}

type ScoreDetail = ScoreAvailable | ScoreAbstain;

interface RefineDetail {
  score?: unknown;
  criterion?: unknown;
  [key: string]: unknown;
}

interface RefineOptions {
  proposals?: readonly (EditInput | null | undefined)[];
  evaluate?: (skill: Skill) => number;
  evaluateDetail?: (skill: Skill) => RefineDetail | null | undefined;
  preferenceSink?: (record: Readonly<SkillPreferenceRecord>) => void;
  taskDigest?: string;
  tieTolerance?: number;
  maxDelta?: number;
  maxProposals?: number;
  suppressAfter?: number;
  observability?: unknown;
}

interface AcceptedEdit {
  index: number;
  direction: string;
  score: number;
  reason: 'heldout-improved' | 'shorter-at-tie';
}

interface RejectedEdit {
  index: number;
  direction: string;
  score?: number | null;
  code: string;
  reason: string;
}

interface RejectedBufferEntry {
  index: number;
  direction: string;
  code: string;
  score?: number | null;
}

interface SuppressedEdit {
  index: number;
  direction: string;
  reason: string;
}

interface RefineResult {
  skill: Skill;
  initial: number;
  baseline: number;
  accepted: AcceptedEdit[];
  rejected: RejectedEdit[];
  suppressed: SuppressedEdit[];
  rejectedBuffer: RejectedBufferEntry[];
}

const cloneStep = <T>(step: T): T => JSON.parse(JSON.stringify(step)) as T;

/**
 * Apply one bounded edit proposal to a skill. The input skill is not mutated.
 * Supported ops: add {at, step}, delete {at}, replace {at, step}. Operations
 * are applied in order against the working array; total step-count change
 * must stay within maxDelta.
 */
export function applyEdit(
  skill: Skill | null | undefined,
  edit: EditInput | null | undefined,
  { maxDelta = REFINE_DEFAULTS.maxDelta }: ApplyEditOptions = {},
): EditResult {
  if (skill === null || skill === undefined || !isObject(skill) || !Array.isArray(skill.steps)) {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'skill needs a steps array');
  }
  const ops: readonly unknown[] = isObject(edit) && Array.isArray(edit.ops)
    ? edit.ops
    : (edit ? [edit] : []);
  if (ops.length === 0) return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'empty-edit' };
  const steps: SkillStep[] = skill.steps.map(cloneStep);
  const originalLength = steps.length;
  for (const rawOp of ops) {
    if (!isObject(rawOp) || typeof rawOp.kind !== 'string' || !['add', 'delete', 'replace'].includes(rawOp.kind)) {
      const kind = isObject(rawOp) ? rawOp.kind : undefined;
      return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: `unknown op ${String(kind)}` };
    }
    const at = rawOp.at;
    if (typeof at !== 'number' || !Number.isInteger(at)) {
      return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'at must be an integer' };
    }
    if (rawOp.kind === 'add') {
      if (at < 0 || at > steps.length) return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'add index out of range' };
      const step = rawOp.step;
      const opName = isObject(step) ? step.op : undefined;
      if (!isObject(step) || typeof opName !== 'string' || opName.length === 0) {
        return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'add needs a step with an op' };
      }
      steps.splice(at, 0, cloneStep({ ...step, op: opName }));
    } else if (rawOp.kind === 'delete') {
      if (at < 0 || at >= steps.length) return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'delete index out of range' };
      if (steps.length <= 1) return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'delete would empty the skill' };
      steps.splice(at, 1);
    } else {
      if (at < 0 || at >= steps.length) return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'replace index out of range' };
      const step = rawOp.step;
      const opName = isObject(step) ? step.op : undefined;
      if (!isObject(step) || typeof opName !== 'string' || opName.length === 0) {
        return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'replace needs a step with an op' };
      }
      steps[at] = cloneStep({ ...step, op: opName });
    }
  }
  if (Math.abs(steps.length - originalLength) > maxDelta) {
    return {
      ok: false,
      code: 'E_SKILL_EDIT_BOUNDS',
      reason: `step count changed by ${steps.length - originalLength}, maxDelta ${maxDelta}`,
    };
  }
  return { ok: true, skill: { ...skill, steps } };
}

const directionOf = (proposal: unknown): string => {
  const record = isObject(proposal) ? proposal : null;
  if (record !== null && typeof record.direction === 'string' && record.direction.length > 0) return record.direction;
  const rawOps: readonly unknown[] = record !== null && Array.isArray(record.ops)
    ? record.ops
    : (proposal ? [proposal] : []);
  const kinds = new Set<string>(rawOps.map((op) => {
    if (!isObject(op)) return 'unknown';
    const kind = op.kind;
    if (kind === undefined || kind === null) return 'unknown';
    return typeof kind === 'string' ? kind : String(kind);
  }));
  return [...kinds].sort().join('+');
};

/**
 * Run bounded refinement over proposals. `evaluate(skill)` returns the held-out
 * success rate; `evaluateDetail(skill)` may supply `{ score, criterion }` and
 * lets a thrown or non-finite result become an explicit `abstain` instead of a
 * hard failure. When `preferenceSink` is given, each evaluated pair emits one
 * digest-only `operon.skill-preference/1` record (never task or skill text).
 */
export function refineSkill(skill: Skill, {
  proposals = [],
  evaluate,
  evaluateDetail,
  preferenceSink,
  taskDigest,
  tieTolerance = 0,
  maxDelta = REFINE_DEFAULTS.maxDelta,
  maxProposals = REFINE_DEFAULTS.maxProposals,
  suppressAfter = REFINE_DEFAULTS.suppressAfter,
  observability = null,
}: RefineOptions = {}): RefineResult {
  if (observability !== null && !isObservability(observability)) {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'observability must be an observability facade');
  }
  const obs: Observability | null = observability;
  if (typeof evaluate !== 'function' && typeof evaluateDetail !== 'function') {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'evaluate must be a function');
  }
  if (evaluateDetail !== undefined && typeof evaluateDetail !== 'function') {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'evaluateDetail must be a function');
  }
  if (preferenceSink !== undefined && typeof preferenceSink !== 'function') {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'preferenceSink must be a function');
  }
  if (typeof tieTolerance !== 'number' || !Number.isFinite(tieTolerance) || tieTolerance < 0) {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'tieTolerance must be a non-negative finite number');
  }
  if (taskDigest !== undefined && (typeof taskDigest !== 'string' || taskDigest.trim() === '')) {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'taskDigest must be a non-empty string');
  }
  if (!Array.isArray(proposals)) throw new RefineError('E_SKILL_EDIT_INVALID', 'proposals must be an array');
  if (!Number.isInteger(maxProposals) || maxProposals < 1 || !Number.isInteger(suppressAfter) || suppressAfter < 1) {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'maxProposals and suppressAfter must be positive integers');
  }
  const detailEvaluator = typeof evaluateDetail === 'function' ? evaluateDetail : null;
  const evaluateFn = evaluate as ((skill: Skill) => number) | undefined;
  const contextDigest = taskDigest ?? hash(skill);
  const readScore = (candidate: Skill): ScoreDetail => {
    if (detailEvaluator === null) {
      const score = evaluateFn!(candidate);
      if (typeof score !== 'number' || !Number.isFinite(score)) {
        throw new RefineError('E_SKILL_EDIT_INVALID', 'evaluate must return a finite number');
      }
      return { score, abstain: false, criterion: null };
    }
    let detail: RefineDetail | null | undefined;
    try {
      detail = detailEvaluator(candidate);
    } catch {
      return { score: null, abstain: true, criterion: null };
    }
    if (detail === null || typeof detail !== 'object'
      || typeof detail.score !== 'number' || !Number.isFinite(detail.score)) {
      return { score: null, abstain: true, criterion: null };
    }
    const criterion = typeof detail.criterion === 'string' && detail.criterion !== '' ? detail.criterion : null;
    return { score: detail.score, abstain: false, criterion };
  };
  const emitPreference = (
    baselineSkill: Skill,
    candidateSkill: Skill,
    baseline: ScoreDetail,
    candidate: ScoreDetail,
  ): void => {
    if (typeof preferenceSink !== 'function') return;
    const aDigest = hash(baselineSkill);
    const bDigest = hash(candidateSkill);
    let outcome: SkillPreferenceRecord['outcome'] = 'abstain';
    if (!baseline.abstain && !candidate.abstain) {
      if (candidate.score > baseline.score + tieTolerance) outcome = 'b';
      else if (baseline.score > candidate.score + tieTolerance) outcome = 'a';
      else outcome = 'tie';
    }
    const criterion = candidate.abstain ? baseline.criterion : candidate.criterion;
    const record: SkillPreferenceRecord = {
      schema: SKILL_PREFERENCE_SCHEMA,
      pairId: hash({ schema: SKILL_PREFERENCE_SCHEMA, taskDigest: contextDigest, aDigest, bDigest }),
      taskDigest: contextDigest,
      aDigest,
      bDigest,
      outcome,
      ...(criterion === null ? {} : { criterion }),
    };
    preferenceSink(Object.freeze(record));
  };
  const initialDetail = readScore(skill);
  if (initialDetail.abstain) {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'evaluate must return a finite number');
  }
  const initial = initialDetail.score;
  const startedAt = obs === null ? 0 : obs.now();
  if (obs !== null) obs.event('skill.refine.before', { 'operon.skill.steps': skill.steps.length });
  let current = skill;
  let baseline = initial;
  let baselineDetail: ScoreDetail = initialDetail;
  let search: SearchState = {
    ...initialState({ S_star: toScore(initial) }),
    incumbent: { id: 'baseline', score: toScore(initial), cost: skill.steps.length },
  };
  const accepted: AcceptedEdit[] = [];
  const rejected: RejectedEdit[] = [];
  const suppressed: SuppressedEdit[] = [];
  const rejectedBuffer: RejectedBufferEntry[] = [];
  const rejectStreak = new Map<string, number>();

  for (let index = 0; index < Math.min(proposals.length, maxProposals); index += 1) {
    const proposal = proposals[index];
    const direction = directionOf(proposal);
    if ((rejectStreak.get(direction) ?? 0) >= suppressAfter) {
      suppressed.push({ index, direction, reason: 'direction-suppressed' });
      continue;
    }
    const edited = applyEdit(current, proposal, { maxDelta });
    if (!edited.ok) {
      rejected.push({ index, direction, code: edited.code, reason: edited.reason });
      rejectedBuffer.push({ index, direction, code: edited.code });
      rejectStreak.set(direction, (rejectStreak.get(direction) ?? 0) + 1);
      continue;
    }
    // Screen the proposal before buying a held-out evaluation: a candidate
    // that copies measurement context is refused without being scored.
    const edit: EvolutionEdit = {
      id: `proposal-${index}`,
      component: 'skill',
      added: edited.skill.steps.length > current.steps.length,
      text: JSON.stringify({ direction, proposal }),
    };
    const screen = screenBeforeScore([edit]);
    if (!screen.ok) {
      rejected.push({
        index, direction, code: SKILL_ERRORS.E_SKILL_NO_LIFT,
        reason: `leak:${screen.findings[0]!.pattern}`,
      });
      rejectedBuffer.push({ index, direction, code: SKILL_ERRORS.E_SKILL_NO_LIFT });
      rejectStreak.set(direction, (rejectStreak.get(direction) ?? 0) + 1);
      continue;
    }
    const candidateDetail = readScore(edited.skill);
    emitPreference(current, edited.skill, baselineDetail, candidateDetail);
    if (obs !== null) {
      const baseScore = baselineDetail.score;
      const candScore = candidateDetail.score;
      const outcome = baseScore === null || candScore === null
        ? 'rejected'
        : candScore > baseScore + tieTolerance
          ? 'improved'
          : baseScore > candScore + tieTolerance ? 'rejected' : 'tie';
      obs.metric('operon.skill.refine.rounds', 1, { 'operon.skill.outcome': outcome });
    }
    if (candidateDetail.abstain) {
      rejected.push({
        index, direction, score: null, code: SKILL_ERRORS.E_SKILL_NO_LIFT, reason: 'abstain',
      });
      rejectedBuffer.push({ index, direction, score: null, code: SKILL_ERRORS.E_SKILL_NO_LIFT });
      rejectStreak.set(direction, (rejectStreak.get(direction) ?? 0) + 1);
      continue;
    }
    const score = candidateDetail.score;
    const verdict = selectRound(
      search,
      {
        id: edit.id,
        score: toScore(score),
        cost: edited.skill.steps.length,
        edits: [edit],
        screened: true,
        screen,
      },
      { allow: { saveFraction: SAVE_EPSILON } },
    );
    search = verdict.state;
    if (verdict.verdict === 'accept') {
      const improved = verdict.reason === 'gain';
      accepted.push({ index, direction, score, reason: improved ? 'heldout-improved' : 'shorter-at-tie' });
      current = edited.skill;
      baseline = score;
      baselineDetail = candidateDetail;
      rejectStreak.set(direction, 0);
    } else {
      rejected.push({ index, direction, score, code: SKILL_ERRORS.E_SKILL_NO_LIFT, reason: 'heldout-not-improved' });
      rejectedBuffer.push({ index, direction, score, code: SKILL_ERRORS.E_SKILL_NO_LIFT });
      rejectStreak.set(direction, (rejectStreak.get(direction) ?? 0) + 1);
    }
  }
  if (obs !== null) {
    const outcome = accepted.length > 0 ? 'improved' : 'rejected';
    obs.event('skill.refine.after', {
      'operon.skill.outcome': outcome,
      'operon.skill.accepted': accepted.length,
      'operon.skill.rejected': rejected.length,
      'operon.skill.suppressed': suppressed.length,
    });
    obs.span({
      kind: 'span',
      traceId: obs.telemetry.traceId(),
      spanId: obs.telemetry.spanId(),
      parentSpanId: null,
      name: 'operon.skill.refine',
      spanKind: 'internal',
      startEpochMs: startedAt,
      durationMs: Math.max(0, obs.now() - startedAt),
      status: 'ok',
      attributes: {
        'operon.skill.outcome': outcome,
        'operon.refine.rounds': accepted.length + rejected.length,
        'operon.skill.steps': current.steps.length,
      },
    });
  }
  return { skill: current, initial, baseline, accepted, rejected, suppressed, rejectedBuffer };
}
