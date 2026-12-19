// Bounded refinement: only add / delete / replace of single steps, net length
// change at most two, and every candidate is judged on a held-out evaluation.
// An edit is accepted only when the held-out score strictly improves, or ties
// while the skill gets shorter. Rejected directions are suppressed after a run
// of refusals instead of spending more holdout evaluations on them.

import { SKILL_ERRORS } from '@agentix-e/operon-specs';

export const REFINE_DEFAULTS = Object.freeze({
  maxDelta: 2,
  maxProposals: 5,
  suppressAfter: 3,
});

export class RefineError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RefineError';
    this.code = code;
    this.details = details;
  }
}

const cloneStep = (step) => JSON.parse(JSON.stringify(step));

/**
 * Apply one bounded edit proposal to a skill. The input skill is not mutated.
 * Supported ops: add {at, step}, delete {at}, replace {at, step}. Operations
 * are applied in order against the working array; total step-count change
 * must stay within maxDelta.
 */
export function applyEdit(skill, edit, { maxDelta = REFINE_DEFAULTS.maxDelta } = {}) {
  if (skill === null || typeof skill !== 'object' || !Array.isArray(skill.steps)) {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'skill needs a steps array');
  }
  const ops = Array.isArray(edit?.ops) ? edit.ops : (edit ? [edit] : []);
  if (ops.length === 0) return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'empty-edit' };
  const steps = skill.steps.map(cloneStep);
  const originalLength = steps.length;
  for (const op of ops) {
    if (op === null || typeof op !== 'object' || !['add', 'delete', 'replace'].includes(op.kind)) {
      return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: `unknown op ${op?.kind}` };
    }
    if (!Number.isInteger(op.at)) return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'at must be an integer' };
    if (op.kind === 'add') {
      if (op.at < 0 || op.at > steps.length) return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'add index out of range' };
      if (!op.step || typeof op.step !== 'object' || typeof op.step.op !== 'string' || op.step.op.length === 0) {
        return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'add needs a step with an op' };
      }
      steps.splice(op.at, 0, cloneStep(op.step));
    } else if (op.kind === 'delete') {
      if (op.at < 0 || op.at >= steps.length) return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'delete index out of range' };
      if (steps.length <= 1) return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'delete would empty the skill' };
      steps.splice(op.at, 1);
    } else {
      if (op.at < 0 || op.at >= steps.length) return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'replace index out of range' };
      if (!op.step || typeof op.step !== 'object' || typeof op.step.op !== 'string' || op.step.op.length === 0) {
        return { ok: false, code: 'E_SKILL_EDIT_INVALID', reason: 'replace needs a step with an op' };
      }
      steps[op.at] = cloneStep(op.step);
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

const directionOf = (proposal) => {
  if (typeof proposal?.direction === 'string' && proposal.direction.length > 0) return proposal.direction;
  const kinds = new Set((proposal?.ops ?? (proposal ? [proposal] : [])).map((op) => op?.kind ?? 'unknown'));
  return [...kinds].sort().join('+');
};

/**
 * Run bounded refinement over proposals. `evaluate(skill)` returns the held-out
 * success rate. Returns the accepted skill plus the rejected buffer.
 */
export function refineSkill(skill, {
  proposals = [],
  evaluate,
  maxDelta = REFINE_DEFAULTS.maxDelta,
  maxProposals = REFINE_DEFAULTS.maxProposals,
  suppressAfter = REFINE_DEFAULTS.suppressAfter,
} = {}) {
  if (typeof evaluate !== 'function') throw new RefineError('E_SKILL_EDIT_INVALID', 'evaluate must be a function');
  if (!Array.isArray(proposals)) throw new RefineError('E_SKILL_EDIT_INVALID', 'proposals must be an array');
  if (!Number.isInteger(maxProposals) || maxProposals < 1 || !Number.isInteger(suppressAfter) || suppressAfter < 1) {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'maxProposals and suppressAfter must be positive integers');
  }
  const initial = evaluate(skill);
  if (typeof initial !== 'number' || !Number.isFinite(initial)) {
    throw new RefineError('E_SKILL_EDIT_INVALID', 'evaluate must return a finite number');
  }
  let current = skill;
  let baseline = initial;
  const accepted = [];
  const rejected = [];
  const suppressed = [];
  const rejectedBuffer = [];
  const rejectStreak = new Map();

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
    const score = evaluate(edited.skill);
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      throw new RefineError('E_SKILL_EDIT_INVALID', 'evaluate must return a finite number');
    }
    const improves = score > baseline;
    const shorterAtTie = score === baseline && edited.skill.steps.length < current.steps.length;
    if (improves || shorterAtTie) {
      accepted.push({ index, direction, score, reason: improves ? 'heldout-improved' : 'shorter-at-tie' });
      current = edited.skill;
      baseline = score;
      rejectStreak.set(direction, 0);
    } else {
      rejected.push({ index, direction, score, code: SKILL_ERRORS.E_SKILL_NO_LIFT, reason: 'heldout-not-improved' });
      rejectedBuffer.push({ index, direction, score, code: SKILL_ERRORS.E_SKILL_NO_LIFT });
      rejectStreak.set(direction, (rejectStreak.get(direction) ?? 0) + 1);
    }
  }
  return { skill: current, initial, baseline, accepted, rejected, suppressed, rejectedBuffer };
}
