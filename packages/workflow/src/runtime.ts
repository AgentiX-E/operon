// Durable runtime: the only place a transition becomes authoritative.
//
// The three decisions are ordered and the order is not swappable:
//   1. idempotent fold  -- a retry returns the original receipt
//   2. epoch fence      -- a stale writer is refused before it can touch CAS
//   3. CAS              -- expected position must equal the current head
// Swapping any two produces either a rejected legitimate retry, a livelock,
// or two writers in different epochs.

import { createJournal, type Journal, type JournalEntry } from './journal.js';
import { hash } from './hash.js';
import { toPosition } from './position.js';
import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';

export interface CommitEvent {
  kind?: string;
  generation?: number;
  taskPath?: string;
  [key: string]: unknown;
}

export interface CommitSpec {
  runId?: string;
  idempotencyKey?: string | null;
  expectedPosition?: number | null;
  epoch?: number;
  event?: CommitEvent;
  payloadDigest?: string;
}

export interface CommitResult {
  ok: boolean;
  applied?: number;
  lsn?: number;
  duplicate?: boolean;
  error?: string;
  code?: string;
}

export interface FenceResult {
  epoch: number;
  fenced: boolean;
}

export interface CheckpointResult {
  written: boolean;
  position: number;
  lsn?: number;
}

export interface PositionReport {
  position: number;
  committedPosition: number;
  appliedPosition: number;
  epoch: number;
}

export interface DurableRuntime {
  commitCAS(spec?: CommitSpec): CommitResult;
  fence(epoch: number): FenceResult;
  checkpoint(runId: string, position: number, digest: string): CheckpointResult;
  barrier(index: number): Promise<number>;
  apply(index: number): number;
  position(): PositionReport;
  journal: Journal;
  readAfter(lsn?: number, limit?: number): JournalEntry[];
}

interface Waiter {
  index: number;
  resolve: (value: number) => void;
}

export function createRuntime({ journal = createJournal(), epoch = 0 }: { journal?: Journal; epoch?: number } = {}): DurableRuntime {
  let currentEpoch = epoch;
  let appliedLsn = 0;
  const seen = new Map<string, { lsn: number; payloadDigest: string }>();
  const checkpoints = new Map<string, { position: number; digest: string }>();
  const waiters: Waiter[] = [];

  return {
    commitCAS(spec = {}) {
      const {
        runId = '', idempotencyKey = null, expectedPosition = null,
        epoch: writeEpoch = currentEpoch, event = {}, payloadDigest,
      } = spec;
      const digest = payloadDigest ?? hash(event);
      if (idempotencyKey !== null && seen.has(idempotencyKey)) {
        const prior = seen.get(idempotencyKey)!;
        if (prior.payloadDigest !== digest) {
          return { ok: false, error: 'IDEMPOTENT_CONFLICT', code: WORKFLOW_ERRORS.IDEMPOTENT_CONFLICT };
        }
        return { ok: true, applied: prior.lsn, lsn: prior.lsn, duplicate: true };
      }
      if (writeEpoch < currentEpoch) {
        return { ok: false, error: 'EPOCH_FENCED', code: WORKFLOW_ERRORS.EPOCH_FENCED };
      }
      const head = journal.head();
      if (expectedPosition !== null && expectedPosition !== head.lsn) {
        return { ok: false, error: 'CAS_CONFLICT', code: WORKFLOW_ERRORS.CAS_CONFLICT };
      }
      const entry = journal.append({
        kind: event.kind ?? 'Commit',
        runId,
        generation: event.generation ?? 0,
        taskPath: event.taskPath ?? '',
        idemKey: idempotencyKey,
        epoch: writeEpoch,
        payloadDigest: digest,
      });
      if (idempotencyKey !== null) seen.set(idempotencyKey, { lsn: entry.lsn, payloadDigest: digest });
      return { ok: true, applied: entry.lsn, lsn: entry.lsn, duplicate: false };
    },

    fence(epoch) {
      if (!Number.isInteger(epoch) || epoch < 0) throw new RangeError(`invalid epoch: ${String(epoch)}`);
      if (epoch > currentEpoch) {
        currentEpoch = epoch;
        return { epoch: currentEpoch, fenced: true };
      }
      return { epoch: currentEpoch, fenced: false };
    },

    checkpoint(runId, position, digest) {
      const pos = toPosition(position);
      const prior = checkpoints.get(runId);
      if (prior && pos < prior.position) {
        throw new WorkflowError(WORKFLOW_ERRORS.POSITION_REGRESSION, `checkpoint regression for ${runId}`);
      }
      if (prior && pos === prior.position) {
        if (prior.digest === digest) return { written: false, position: pos };
        throw new WorkflowError(WORKFLOW_ERRORS.POSITION_REGRESSION, `checkpoint digest changed at position ${pos}`);
      }
      const entry = journal.append({
        kind: 'StepCheckpoint',
        runId,
        generation: 0,
        taskPath: '',
        idemKey: null,
        epoch: currentEpoch,
        payloadDigest: digest,
      });
      checkpoints.set(runId, { position: pos, digest });
      return { written: true, position: pos, lsn: entry.lsn };
    },

    barrier(index) {
      if (appliedLsn >= index) return Promise.resolve(appliedLsn);
      return new Promise<number>((resolve) => {
        waiters.push({ index, resolve });
      });
    },

    apply(index) {
      if (index > appliedLsn) {
        appliedLsn = Math.min(index, journal.head().lsn);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const waiter = waiters[i]!;
          if (waiter.index <= appliedLsn) {
            waiter.resolve(appliedLsn);
            waiters.splice(i, 1);
          }
        }
      }
      return appliedLsn;
    },

    position() {
      const head = journal.head();
      return {
        position: head.lsn,
        committedPosition: head.lsn,
        appliedPosition: appliedLsn,
        epoch: currentEpoch,
      };
    },

    journal,
    readAfter(lsn, limit) {
      return journal.readAfter(lsn, limit);
    },
  };
}
