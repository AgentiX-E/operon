// The agent loop: a pure step interpreter, four gates, and a CAS commit batch.
//
// interpretStep is a pure function: it never writes a journal, never decides a
// commit, never reads a wall clock, and never mutates its input state. That is
// what makes replay a digest comparison rather than a visual similarity check.
// runGates applies four gates in a fixed order and names the first refusal.
// commitBatch is the only place a state transition becomes authoritative, and
// it only succeeds when the expected position equals the current position.

import { TASK_KINDS } from '@agentix-e/operon-specs';
import type { JsonValue } from '@agentix-e/operon-specs';
import type { CompiledProgram, LoopState } from './types.js';
import { hash } from './hash.js';

export const LOOP_ERRORS = Object.freeze({
  E_STEP_UNSUPPORTED: 'E_STEP_UNSUPPORTED',
  E_COMMIT_CONFLICT: 'E_COMMIT_CONFLICT',
  E_COMMIT_EMPTY: 'E_COMMIT_EMPTY',
});

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function requireState(state: unknown): asserts state is Record<string, unknown> {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('state must be an object');
  }
}

type InterpretStepResult =
  | { state: LoopState; effect: null; done: boolean; pc: number; fault: string }
  | { state: LoopState; effect: Record<string, unknown>; done: boolean; pc: number; fault: null };

/** Interpret one step against a copy of the state and return the pure transition. */
export function interpretStep(state: unknown, step: unknown, program: CompiledProgram | null = null): InterpretStepResult {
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
  }) as LoopState;
  const record = step as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== 'string' || !TASK_KINDS.some((known) => known === kind)) {
    return { state: next, effect: null, done: next.done, pc: next.pc, fault: LOOP_ERRORS.E_STEP_UNSUPPORTED };
  }
  let effect: Record<string, unknown>;
  switch (kind) {
    case 'set': {
      const value = clone(record.value === undefined ? null : record.value) as JsonValue;
      const key = (record.id ?? `v-${next.steps}`) as string;
      next.values[key] = value;
      effect = { type: 'set', id: record.id ?? null, value };
      break;
    }
    case 'call': {
      effect = { type: 'tool', tool: record.tool ?? null, args: clone(record.args ?? {}) };
      next.toolCalls += 1;
      break;
    }
    case 'emit':
      effect = { type: 'event', event: record.event ?? null, data: clone(record.args ?? record.data ?? null) };
      break;
    case 'wait':
      effect = { type: 'wait', until: record.until ?? null, ticks: record.ticks ?? null };
      break;
    case 'listen':
      effect = { type: 'listen', to: record.event ?? record.to ?? null };
      break;
    case 'raise':
      effect = { type: 'raise', error: record.error ?? 'E_UNSPECIFIED' };
      break;
    case 'run': {
      const extra: Record<string, unknown> = {};
      if (Array.isArray(record.command)) extra.command = clone(record.command);
      if (typeof record.runtime === 'string') extra.runtime = record.runtime;
      if (typeof record.opId === 'string') extra.opId = record.opId;
      if (typeof record.skillDigest === 'string') extra.skillDigest = record.skillDigest;
      if (record.limits !== null && typeof record.limits === 'object' && !Array.isArray(record.limits)) {
        extra.limits = clone(record.limits);
      }
      effect = { type: 'run', ref: record.ref ?? record.tool ?? null, ...extra };
      break;
    }
    case 'switch':
      effect = { type: 'switch', on: record.on ?? null, cases: clone(record.cases ?? []) };
      break;
    case 'try':
      effect = { type: 'try', body: clone(record.body ?? []), maxAttempts: record.maxAttempts ?? 1 };
      break;
    case 'for':
      effect = { type: 'for', each: record.each ?? null, body: clone(record.body ?? []) };
      break;
    case 'fork': {
      effect = { type: 'fork', branches: clone(record.branches ?? []) };
      if (record.mode !== undefined) effect.mode = record.mode;
      if (record.memory !== undefined) effect.memory = clone(record.memory);
      break;
    }
    default: // 'do'
      effect = { type: 'do', steps: clone(record.steps ?? []) };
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

interface GateLimits {
  maxSteps?: number;
  maxToolCalls?: number;
}

interface GateEffect {
  type?: unknown;
  requiresApproval?: unknown;
  [key: string]: unknown;
}

interface GatePolicy {
  allow?: (effect: GateEffect | null | undefined) => boolean;
}

interface GateApproval {
  approved?: unknown;
}

interface GateState {
  steps?: number;
  toolCalls?: number;
  fault?: unknown;
}

interface RunGatesInput {
  state?: GateState | null;
  effect?: GateEffect | null;
  limits?: GateLimits;
  policy?: GatePolicy | null;
  approval?: GateApproval | null;
}

interface GateRefusal {
  gate: 'budget' | 'policy' | 'approval' | 'verdict';
  code: string;
  reason: string;
}

interface RunGatesResult {
  ok: boolean;
  refusals: GateRefusal[];
  first: GateRefusal | null;
}

/**
 * Four gates, in this order: budget -> policy -> approval -> verdict.
 * Each failure is a named refusal; the summary carries every failure in order
 * so a caller cannot see only the last one.
 */
export function runGates({ state, effect, limits = {}, policy = null, approval = null }: RunGatesInput = {}): RunGatesResult {
  const refusals: GateRefusal[] = [];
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

interface CommitReceipt {
  ok: true;
  replayed: boolean;
  position: number;
  digest: string;
}

interface CommitFailure {
  ok: false;
  code: string;
  position: number;
}

type CommitResult = CommitReceipt | CommitFailure;

interface CommitBatchInput {
  state?: unknown;
  expectedPosition?: number;
  batch?: unknown;
  idempotencyKey?: string | null;
  seen?: Map<string, CommitReceipt> | null;
}

/**
 * CAS commit batch. The input journal state is never mutated.
 * A non-matching expectedPosition is a conflict; a replayed idempotencyKey
 * returns the prior receipt without appending a second batch.
 */
export function commitBatch({ state, expectedPosition, batch, idempotencyKey = null, seen = null }: CommitBatchInput = {}): CommitResult {
  requireState(state);
  const position = (state.position ?? 0) as number;
  if (idempotencyKey !== null && seen instanceof Map && seen.has(idempotencyKey)) {
    const prior = seen.get(idempotencyKey);
    if (prior !== undefined) return { ...prior, ok: true, replayed: true };
  }
  if (expectedPosition !== position) {
    return { ok: false, code: LOOP_ERRORS.E_COMMIT_CONFLICT, position };
  }
  if (!Array.isArray(batch) || batch.length === 0) {
    return { ok: false, code: LOOP_ERRORS.E_COMMIT_EMPTY, position };
  }
  const digest = hash({ prev: state.digest ?? 'GENESIS', batch });
  const nextPosition = position + 1;
  const receipt: CommitReceipt = { ok: true, replayed: false, position: nextPosition, digest };
  if (idempotencyKey !== null && seen instanceof Map) seen.set(idempotencyKey, receipt);
  return receipt;
}
