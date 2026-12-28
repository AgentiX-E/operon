// Branded positions and the two comparisons that must not be improvised.
//
// A position is a non-negative integer. `NO_POSITION` means "not committed
// yet". Comparing positions from two different runs is a named error rather
// than a lucky ordering.

import { NO_POSITION as SPEC_NO_POSITION } from '@agentix-e/operon-specs';
import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';

export type Position = number & { readonly __brand: 'Position' };

export const NO_POSITION = SPEC_NO_POSITION as Position;

export function toPosition(value: number): Position {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`invalid position: ${String(value)}`);
  }
  return value as Position;
}

export function comparePositions(a: Position, b: Position, runA: string, runB: string): -1 | 0 | 1 {
  if (runA !== runB) {
    throw new WorkflowError(
      WORKFLOW_ERRORS.POSITION_FOREIGN,
      `positions from different runs: ${runA} vs ${runB}`,
      { runA, runB },
    );
  }
  if (a < b) return -1;
  return a > b ? 1 : 0;
}
