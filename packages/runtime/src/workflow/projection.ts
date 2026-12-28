// Read-only projection over the authority journal.
//
// The projection is a pure fold of the log up to a position. It writes
// nothing, never advances a run, and reports the position it read so a caller
// can tell a fresh view from a stale one. Run ids are dictionary keys: an id
// such as `__proto__` is stored as an own entry, never followed to a prototype.

import { getOwn, setOwn } from './own.js';

export interface ProjectionEntry {
  readonly lsn: number;
  readonly kind: string;
  readonly runId: string;
}

export interface ProjectedRun {
  runId: string;
  status: string;
  steps: number;
  lsn: number;
}

export interface RunProjection {
  asOfLsn: number;
  stale: boolean;
  runs: Record<string, ProjectedRun>;
}

export function projectRuns(
  entries: readonly ProjectionEntry[],
  options: { upTo?: number; head?: number } = {},
): RunProjection {
  const { upTo = entries.length, head = entries.length } = options;
  const runs: Record<string, ProjectedRun> = {};
  for (const entry of entries) {
    if (entry.lsn > upTo) break;
    if (entry.kind === 'RunStarted') {
      setOwn(runs, entry.runId, { runId: entry.runId, status: 'running', steps: 0, lsn: entry.lsn });
      continue;
    }
    const run = getOwn(runs, entry.runId) as ProjectedRun | undefined;
    if (run === undefined) continue;
    run.lsn = entry.lsn;
    if (entry.kind === 'StepCheckpoint') run.steps += 1;
    else if (entry.kind === 'RunSuspended') run.status = 'waiting';
    else if (entry.kind === 'RunResumed') run.status = 'running';
    else if (entry.kind === 'RunCompleted') run.status = 'completed';
    else if (entry.kind === 'RunFailed') run.status = 'failed';
  }
  return { asOfLsn: Math.min(upTo, head), stale: upTo < head, runs };
}
