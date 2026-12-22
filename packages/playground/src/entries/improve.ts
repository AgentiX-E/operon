// Entry 4: bounded improvement of a registered skill.
//
// A proposal changes at most two steps; the evaluation is a paired holdout
// comparison over five trials. The client recomputes the acceptance rule —
// strictly better, or equal with fewer steps — and refuses an evaluation whose
// own `accepted` flag disagrees with it. Three consecutive rejections in the
// same direction suppress that direction; the count is displayed, not hidden.

import { PLAYGROUND_ERRORS, fail } from '../errors.js';
import { isPlainObject } from '../guards.js';
import type { ImproveEntry, ImproveState, Transport } from '../types.js';
import { firstResult, optionalString, requireArray, requireInteger, requireString } from './shared.js';

export const EDIT_OPS = Object.freeze(['add', 'delete', 'replace'] as const);
export const EDIT_STEP_BOUND = 2;
export const DEFAULT_TRIALS = 5;
export const SUPPRESS_AFTER = 3;

type EditOp = (typeof EDIT_OPS)[number];

const seg = (value: string): string => encodeURIComponent(value);

function rate(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be a rate between 0 and 1`, { what, value: value ?? null });
  }
  return value;
}

/** The acceptance rule: strictly better, or equal with fewer steps. */
export function decideAcceptance(input: {
  baseline: number;
  candidate: number;
  stepsBefore: number;
  stepsAfter: number;
}): { readonly accepted: boolean; readonly reason: 'strict-lift' | 'regression' | 'fewer-steps' | 'no-improvement' } {
  const { baseline, candidate, stepsBefore, stepsAfter } = input;
  rate(baseline, 'baseline');
  rate(candidate, 'candidate');
  requireInteger(stepsBefore, 'stepsBefore', { min: 1 });
  requireInteger(stepsAfter, 'stepsAfter');
  if (candidate > baseline) return Object.freeze({ accepted: true, reason: 'strict-lift' });
  if (candidate < baseline) return Object.freeze({ accepted: false, reason: 'regression' });
  if (stepsAfter < stepsBefore) return Object.freeze({ accepted: true, reason: 'fewer-steps' });
  return Object.freeze({ accepted: false, reason: 'no-improvement' });
}

export function createImproveEntry(input: { transport: Transport }): ImproveEntry {
  const rawInput: unknown = input;
  const options: Record<string, unknown> = isPlainObject(rawInput) ? rawInput : {};
  const transport = options.transport as Partial<Transport> | undefined;
  if (!transport || typeof transport.requestEnvelope !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the improve entry needs a transport');
  }
  const client = transport as Transport;

  let state: ImproveState = Object.freeze({
    phase: 'idle',
    digest: null,
    editId: null,
    proposal: null,
    evaluation: null,
    rejectedCount: 0,
    suppressed: false,
  });

  async function propose(inputValue: { digest: string; failureRunIds: readonly string[] }): Promise<Record<string, unknown>> {
    const { digest, failureRunIds } = inputValue;
    requireString(digest, 'digest');
    requireArray(failureRunIds, 'failureRunIds');
    if (failureRunIds.length === 0) fail(PLAYGROUND_ERRORS.ENTRY, 'a proposal starts from at least one failed run');
    const runs = failureRunIds.map((id) => requireString(id, 'failureRunIds[]'));
    const envelope = await client.requestEnvelope({
      method: 'POST',
      path: `/skills/${seg(digest)}/edits:propose`,
      body: { failureRunIds: runs },
    });
    const result = firstResult(envelope, 'propose');
    const editId = requireString(result.editId, 'editId');
    const stepsBefore = requireInteger(result.stepsBefore, 'stepsBefore', { min: 1 });
    const stepsAfter = requireInteger(result.stepsAfter, 'stepsAfter');
    if (Math.abs(stepsAfter - stepsBefore) > EDIT_STEP_BOUND) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'a bounded edit changes at most two steps', { stepsBefore, stepsAfter });
    }
    const ops = requireArray(result.ops, 'edit ops').map((op) => {
      if (!isPlainObject(op) || typeof op.op !== 'string'
        || !(EDIT_OPS as readonly string[]).includes(op.op)) {
        fail(PLAYGROUND_ERRORS.ENTRY, 'an edit op is add, delete or replace');
      }
      return Object.freeze({ op: op.op as EditOp, path: optionalString(op.path, 'op.path') });
    });
    if (ops.length === 0) fail(PLAYGROUND_ERRORS.ENTRY, 'a proposal carries at least one op');
    const proposal = Object.freeze({ editId, ops: Object.freeze(ops), stepsBefore, stepsAfter });
    state = Object.freeze({
      ...state,
      phase: 'proposed',
      digest,
      editId,
      proposal,
      evaluation: null,
    });
    return proposal;
  }

  async function evaluate(optionsInput: {
    digest?: string | null;
    editId?: string | null;
    trials?: number;
  } = {}): Promise<Record<string, unknown>> {
    const { digest: digestInput = state.digest, editId: editIdInput = state.editId, trials = DEFAULT_TRIALS } = optionsInput;
    if (digestInput === null || editIdInput === null) fail(PLAYGROUND_ERRORS.ENTRY, 'propose an edit before evaluating it');
    const digest = requireString(digestInput, 'digest');
    const editId = requireString(editIdInput, 'editId');
    requireInteger(trials, 'trials', { min: 1 });
    const envelope = await client.requestEnvelope({
      method: 'POST',
      path: `/skills/${seg(digest)}/edits/${seg(editId)}:evaluate`,
      body: { trials },
    });
    const result = firstResult(envelope, 'evaluate');
    const baseline = rate(result.baseline, 'baseline');
    const candidate = rate(result.candidate, 'candidate');
    const stepsBefore = requireInteger(result.stepsBefore, 'stepsBefore', { min: 1 });
    const stepsAfter = requireInteger(result.stepsAfter, 'stepsAfter');
    if (typeof result.accepted !== 'boolean') fail(PLAYGROUND_ERRORS.ENTRY, 'evaluation reports an accepted boolean');
    const reportedAccepted = result.accepted;
    const rows = requireArray(result.trials, 'evaluation trials');
    if (rows.length !== trials) fail(PLAYGROUND_ERRORS.ENTRY, 'evaluation returns one row per trial', { trials, got: rows.length });
    const paired = rows.map((row, index) => {
      if (!isPlainObject(row) || row.index !== index + 1) {
        fail(PLAYGROUND_ERRORS.ENTRY, 'trial rows are numbered 1..trials in order', { expected: index + 1 });
      }
      return Object.freeze({
        index: index + 1,
        baseline: rate(row.baseline, 'trial.baseline'),
        candidate: rate(row.candidate, 'trial.candidate'),
      });
    });
    const decided = decideAcceptance({ baseline, candidate, stepsBefore, stepsAfter });
    if (decided.accepted !== reportedAccepted) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'an evaluation accepted flag must agree with the acceptance rule', {
        accepted: reportedAccepted,
        expected: decided.accepted,
      });
    }
    let newDigest: string | null = null;
    if (decided.accepted) {
      newDigest = requireString(result.newDigest, 'newDigest');
    } else if (result.newDigest !== undefined && result.newDigest !== null) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'a rejected edit produces no new digest');
    }
    const rejectedCount = result.rejectedCount === undefined
      ? state.rejectedCount
      : requireInteger(result.rejectedCount, 'rejectedCount');
    const suppressed = rejectedCount >= SUPPRESS_AFTER;
    if (result.suppressed !== undefined && result.suppressed !== suppressed) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'suppression is decided by the rejection count', {
        rejectedCount,
        reported: result.suppressed,
      });
    }
    const evaluation = Object.freeze({
      baseline,
      candidate,
      lift: candidate - baseline,
      trials: Object.freeze(paired),
      stepsBefore,
      stepsAfter,
      accepted: decided.accepted,
      reason: decided.reason,
      newDigest,
      rejectedCount,
      suppressed,
    });
    state = Object.freeze({
      ...state,
      phase: decided.accepted ? 'accepted' : 'rejected',
      evaluation,
      rejectedCount,
      suppressed,
    });
    return evaluation;
  }

  return { getState: () => state, propose, evaluate };
}
