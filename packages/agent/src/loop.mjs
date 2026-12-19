// The agent loop: a pure step interpreter, four gates, and a CAS commit batch.
//
// interpretStep is a pure function: it never writes a journal, never decides a
// commit, never reads a wall clock, and never mutates its input state. That is
// what makes replay a digest comparison rather than a visual similarity check.
// runGates applies four gates in a fixed order and names the first refusal.
// commitBatch is the only place a state transition becomes authoritative, and
// it only succeeds when the expected position equals the current position.

import { TASK_KINDS } from '@agentix-e/operon-specs';
import { hash } from './hash.mjs';

export const LOOP_ERRORS = Object.freeze({
  E_STEP_UNSUPPORTED: 'E_STEP_UNSUPPORTED',
  E_COMMIT_CONFLICT: 'E_COMMIT_CONFLICT',
  E_COMMIT_EMPTY: 'E_COMMIT_EMPTY',
});

const clone = (value) => JSON.parse(JSON.stringify(value));

const requireState = (state) => {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('state must be an object');
  }
};

/** Interpret one step against a copy of the state and return the pure transition. */
export function interpretStep(state, step, program = null) {
  requireState(state);
  if (step === null || typeof step !== 'object' || Array.isArray(step)) {
    throw new TypeError('step must be an object');
  }
  const next = clone({
    pc: state.pc ?? 0,
    values: state.values ?? {},
    effects: state.effects ?? [],
    steps: state.steps ?? 0,
    toolCalls: state.toolCalls ?? 0,
    done: state.done ?? false,
  });
  if (!TASK_KINDS.includes(step.kind)) {
    return { state: next, effect: null, done: next.done, pc: next.pc, fault: LOOP_ERRORS.E_STEP_UNSUPPORTED };
  }
  let effect;
  switch (step.kind) {
    case 'set': {
      const value = clone(step.value === undefined ? null : step.value);
      next.values[step.id ?? `v-${next.steps}`] = value;
      effect = { type: 'set', id: step.id ?? null, value };
      break;
    }
    case 'call': {
      effect = { type: 'tool', tool: step.tool ?? null, args: clone(step.args ?? {}) };
      next.toolCalls += 1;
      break;
    }
    case 'emit':
      effect = { type: 'event', event: step.event ?? null, data: clone(step.args ?? step.data ?? null) };
      break;
    case 'wait':
      effect = { type: 'wait', until: step.until ?? null, ticks: step.ticks ?? null };
      break;
    case 'listen':
      effect = { type: 'listen', to: step.event ?? step.to ?? null };
      break;
    case 'raise':
      effect = { type: 'raise', error: step.error ?? 'E_UNSPECIFIED' };
      break;
    case 'run':
      effect = { type: 'run', ref: step.ref ?? step.tool ?? null };
      break;
    case 'switch':
      effect = { type: 'switch', on: step.on ?? null, cases: clone(step.cases ?? []) };
      break;
    case 'try':
      effect = { type: 'try', body: clone(step.body ?? []), maxAttempts: step.maxAttempts ?? 1 };
      break;
    case 'for':
      effect = { type: 'for', each: step.each ?? null, body: clone(step.body ?? []) };
      break;
    case 'fork':
      effect = { type: 'fork', branches: clone(step.branches ?? []) };
      break;
    default: // 'do'
      effect = { type: 'do', steps: clone(step.steps ?? []) };
      break;
  }
  next.effects.push(effect);
  next.steps += 1;
  next.pc += 1;
  if (program && Array.isArray(program.instructions)) {
    next.done = next.pc >= program.instructions.length;
  }
  return { state: next, effect, done: next.done, pc: next.pc, fault: null };
}

/**
 * Four gates, in this order: budget -> policy -> approval -> verdict.
 * Each failure is a named refusal; the summary carries every failure in order
 * so a caller cannot see only the last one.
 */
export function runGates({ state, effect, limits = {}, policy = null, approval = null } = {}) {
  const refusals = [];
  const steps = state?.steps ?? 0;
  const toolCalls = (state?.toolCalls ?? 0) + (effect?.type === 'tool' ? 1 : 0);
  if (limits.maxSteps !== undefined && steps > limits.maxSteps) {
    refusals.push({ gate: 'budget', code: 'E_GATE_BUDGET', reason: 'max-steps' });
  } else if (limits.maxToolCalls !== undefined && toolCalls > limits.maxToolCalls) {
    refusals.push({ gate: 'budget', code: 'E_GATE_BUDGET', reason: 'max-tool-calls' });
  }
  if (policy && typeof policy.allow === 'function' && !policy.allow(effect)) {
    refusals.push({ gate: 'policy', code: 'E_GATE_POLICY', reason: 'policy-denied' });
  }
  if (effect?.requiresApproval === true && approval?.approved !== true) {
    refusals.push({ gate: 'approval', code: 'E_GATE_APPROVAL', reason: 'approval-missing' });
  }
  if (effect?.type === 'raise' || state?.fault) {
    refusals.push({ gate: 'verdict', code: 'E_GATE_VERDICT', reason: 'step-raised' });
  }
  return { ok: refusals.length === 0, refusals, first: refusals[0] ?? null };
}

/**
 * CAS commit batch. The input journal state is never mutated.
 * A non-matching expectedPosition is a conflict; a replayed idempotencyKey
 * returns the prior receipt without appending a second batch.
 */
export function commitBatch({ state, expectedPosition, batch, idempotencyKey = null, seen = null } = {}) {
  requireState(state);
  const position = state.position ?? 0;
  if (idempotencyKey !== null && seen instanceof Map && seen.has(idempotencyKey)) {
    return { ...seen.get(idempotencyKey), ok: true, replayed: true };
  }
  if (expectedPosition !== position) {
    return { ok: false, code: LOOP_ERRORS.E_COMMIT_CONFLICT, position };
  }
  if (!Array.isArray(batch) || batch.length === 0) {
    return { ok: false, code: LOOP_ERRORS.E_COMMIT_EMPTY, position };
  }
  const digest = hash({ prev: state.digest ?? 'GENESIS', batch });
  const nextPosition = position + 1;
  const receipt = { ok: true, replayed: false, position: nextPosition, digest };
  if (idempotencyKey !== null && seen instanceof Map) seen.set(idempotencyKey, receipt);
  return receipt;
}
