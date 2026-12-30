// Step-budget finalization policy for agent loops.
//
// A tool-call loop with a hard step limit should not end with no answer when
// the model spends every round on tools. The policy reserves the last round
// (or a host-configured number of rounds) for a tool-free final answer: once
// `shouldFinalize(executed)` is true the caller must stop offering tools and
// ask for the final answer from the evidence already gathered.

export const DEFAULT_FINALIZE_RESERVE_STEPS = 1;

/** Guidance sent with the tool-free final-answer request. */
export const FINALIZE_ANSWER_GUIDANCE = 'No tool rounds remain. Give your final answer now in the '
  + 'required format using only the evidence already gathered.';

export interface FinalizePolicyOptions {
  /** Hard limit on executed tool rounds (upstream BFCL agentic limit is 20). */
  maxSteps: number;
  /** Tool rounds kept free for finalization; defaults to 1. */
  reserveSteps?: number;
}

export interface FinalizePolicy {
  readonly maxSteps: number;
  readonly reserveSteps: number;
  /** True once the next request must be a tool-free final answer. */
  shouldFinalize(executed: number): boolean;
  /** True once the hard limit is reached and no tool round may run. */
  exhausted(executed: number): boolean;
  /** Finalization guidance when `shouldFinalize(executed)` holds, else null. */
  guidance(executed: number): string | null;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return value;
}

export function createFinalizePolicy(options: unknown): FinalizePolicy {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createFinalizePolicy needs an options object');
  }
  const record = options as Record<string, unknown>;
  const maxSteps = record.maxSteps;
  if (typeof maxSteps !== 'number' || !Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new TypeError('finalize policy maxSteps must be a positive integer');
  }
  const reserveSteps = record.reserveSteps === undefined
    ? DEFAULT_FINALIZE_RESERVE_STEPS
    : nonNegativeInteger(record.reserveSteps, 'finalize policy reserveSteps');
  if (reserveSteps > maxSteps) {
    throw new TypeError('finalize policy reserveSteps must not exceed maxSteps');
  }
  const finalizeAt = maxSteps - reserveSteps;
  const checkExecuted = (executed: number): number => nonNegativeInteger(executed, 'executed steps');
  return Object.freeze({
    maxSteps,
    reserveSteps,
    shouldFinalize(executed: number): boolean {
      return checkExecuted(executed) >= finalizeAt;
    },
    exhausted(executed: number): boolean {
      return checkExecuted(executed) >= maxSteps;
    },
    guidance(executed: number): string | null {
      return checkExecuted(executed) >= finalizeAt ? FINALIZE_ANSWER_GUIDANCE : null;
    },
  });
}
