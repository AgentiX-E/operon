// Read-only projection over the authority journal.
//
// The projection is a pure fold of the log up to a position. It writes
// nothing, never advances a run, and reports the position it read so a caller
// can tell a fresh view from a stale one.

export function projectRuns(entries, { upTo = entries.length, head = entries.length } = {}) {
  const runs = {};
  for (const entry of entries) {
    if (entry.lsn > upTo) break;
    if (entry.kind === 'RunStarted') {
      runs[entry.runId] = { runId: entry.runId, status: 'running', steps: 0, lsn: entry.lsn };
      continue;
    }
    const run = runs[entry.runId];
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
