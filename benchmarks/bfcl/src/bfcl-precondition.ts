// Harness-side precondition recovery for BFCL multi-turn episodes.
//
// Several multi-turn actions refuse a call until a stated precondition holds
// and name in the refusal exactly what is missing (`All doors must be locked
// before starting the engine. Here are the unlocked doors: driver, passenger`
// or `Brake pedal needs to be pressed when starting the engine.`). When the
// model calls the requested action without having satisfied that precondition,
// the episode records a refused call and the requested state never happens.
//
// The recovery is deterministic tool-error recovery: it recognises the refusal
// in the tool result, executes the enabling tool the refusal names with the
// arguments the refusal names (or the tool's own full-press value), retries the
// refused call once, and records the enabling call immediately before the model
// call so the evaluator replays the same state. It never reads gold data and is
// bounded by `BFCL_PRECONDITION_MAX_PER_ITEM` per episode.

import { pyRepr } from './py-runtime.js';

export const BFCL_PRECONDITION_RECOVERY_MODES = Object.freeze(['off', 'enforce'] as const);

export type BfclPreconditionRecoveryMode = (typeof BFCL_PRECONDITION_RECOVERY_MODES)[number];

/** Upper bound of recovered calls inside one episode. */
export const BFCL_PRECONDITION_MAX_PER_ITEM = 4;

export interface BfclPreconditionEnablingCall {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface BfclPreconditionPlan {
  readonly enabling: BfclPreconditionEnablingCall;
  /** The enabling call rendered as a BFCL call string, for the recorded step. */
  readonly callString: string;
}

const UNLOCKED_DOORS = /All doors must be locked before starting the engine\. Here are the unlocked doors: ([a-z_]+(?:, [a-z_]+)*)/;
const BRAKE_NEEDS_PRESS = /Brake pedal needs to be pressed when starting the engine\./;
const BRAKE_NOT_FULL = /Must press the brake fully before starting the engine\./;

function renderCall(name: string, args: Readonly<Record<string, unknown>>): string {
  const pairs = Object.entries(args).map(([key, value]) => `${key}=${pyRepr(value)}`);
  return `${name}(${pairs.join(',')})`;
}

function plan(
  enabling: BfclPreconditionEnablingCall,
  offeredTools: readonly string[],
): BfclPreconditionPlan | null {
  if (!offeredTools.includes(enabling.name)) return null;
  return Object.freeze({
    enabling: Object.freeze({ name: enabling.name, arguments: Object.freeze({ ...enabling.arguments }) }),
    callString: renderCall(enabling.name, enabling.arguments),
  });
}

/**
 * Decide whether a refused tool result names a precondition this harness can
 * satisfy, and with which enabling call. `offeredTools` is the function list
 * the model was offered in this turn: a recovery never calls a tool the model
 * could not see.
 */
export function planBfclPreconditionRepair(
  result: string,
  offeredTools: readonly string[],
): BfclPreconditionPlan | null {
  const doors = UNLOCKED_DOORS.exec(result);
  if (doors !== null) {
    const names = doors[1]!.split(', ');
    return plan({ name: 'lockDoors', arguments: { unlock: false, door: names } }, offeredTools);
  }
  if (BRAKE_NEEDS_PRESS.test(result) || BRAKE_NOT_FULL.test(result)) {
    return plan({ name: 'pressBrakePedal', arguments: { pedalPosition: 1 } }, offeredTools);
  }
  return null;
}
