import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createJournal, createRuntime, toPosition, comparePositions, hash,
  WorkflowError, WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), 'operon-wf-'));
  return { dir, file: join(dir, 'journal.json') };
}

test('positions validate, compare and refuse foreign runs', () => {
  assert.equal(toPosition(0), 0);
  assert.equal(toPosition(7), 7);
  assert.throws(() => toPosition(-1), RangeError);
  assert.throws(() => toPosition(1.5), RangeError);
  assert.equal(comparePositions(toPosition(1), toPosition(2), 'r', 'r'), -1);
  assert.equal(comparePositions(toPosition(2), toPosition(2), 'r', 'r'), 0);
  assert.equal(comparePositions(toPosition(3), toPosition(2), 'r', 'r'), 1);
  assert.throws(
    () => comparePositions(toPosition(1), toPosition(2), 'r1', 'r2'),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.POSITION_FOREIGN,
  );
});

test('journal chains digests, reads by cursor and persists atomically', () => {
  const journal = createJournal();
  assert.deepEqual(journal.head(), { lsn: 0, digest: 'GENESIS' });
  const first = journal.append({ kind: 'RunStarted', runId: 'r1', generation: 0, taskPath: '', idemKey: 'k', epoch: 0, payloadDigest: 'd1' });
  const second = journal.append({ kind: 'StepCheckpoint', runId: 'r1', generation: 0, taskPath: '', idemKey: null, epoch: 0, payloadDigest: 'd2' });
  assert.equal(first.lsn, 1);
  assert.equal(second.lsn, 2);
  assert.equal(second.prev, first.digest);
  const { digest, ...entryBase } = second;
  assert.equal(hash(entryBase), digest);
  assert.equal(digest, journal.head().digest);
  assert.equal(journal.verify().ok, true);
  assert.equal(journal.readAfter(0).length, 2);
  assert.equal(journal.readAfter(1, 1).length, 1);
  assert.equal(journal.readAfter(2).length, 0);
  assert.equal(journal.all().length, 2);
});

test('file journal reloads, persists and detects lsn, prev and digest tampering', () => {
  const { dir, file } = tempFile();
  try {
    const journal = createJournal({ file });
    journal.append({ kind: 'RunStarted', runId: 'r1', generation: 0, taskPath: '', idemKey: null, epoch: 0, payloadDigest: 'd' });
    journal.append({ kind: 'RunCompleted', runId: 'r1', generation: 0, taskPath: '', idemKey: null, epoch: 0, payloadDigest: 'e' });

    const reloaded = createJournal({ file });
    assert.equal(reloaded.head().lsn, 2);
    assert.equal(reloaded.verify().ok, true);
    reloaded.append({ kind: 'RunStarted', runId: 'r2', generation: 0, taskPath: '', idemKey: null, epoch: 0, payloadDigest: 'f' });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 3);

    type MutableEntry = Record<string, unknown> & { lsn?: number; prev?: string; payloadDigest?: string };
    const original = JSON.parse(readFileSync(file, 'utf8')) as MutableEntry[];
    const tampered = (mutator: (entries: MutableEntry[]) => void) => {
      const copy = structuredClone(original);
      mutator(copy);
      writeFileSync(file, JSON.stringify(copy));
      return createJournal({ file }).verify();
    };
    assert.deepEqual(tampered((entries) => { entries[0]!.lsn = 9; }), { ok: false, lsn: 9, reason: 'lsn' });
    assert.deepEqual(tampered((entries) => { entries[1]!.prev = 'WRONG'; }), { ok: false, lsn: 2, reason: 'prev' });
    assert.deepEqual(tampered((entries) => { entries[2]!.payloadDigest = 'changed'; }), { ok: false, lsn: 3, reason: 'digest' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('commitCAS orders idempotent fold, epoch fence and CAS', () => {
  const runtime = createRuntime();
  const created = runtime.commitCAS({ runId: 'r1', idempotencyKey: 'k1', expectedPosition: 0, event: { kind: 'RunStarted' } });
  assert.deepEqual(created, { ok: true, applied: 1, lsn: 1, duplicate: false });

  // 1. Fold: the same key returns the original receipt even if the epoch has moved.
  runtime.fence(2);
  const replay = runtime.commitCAS({ runId: 'r1', idempotencyKey: 'k1', epoch: 0, expectedPosition: 99, event: { kind: 'RunStarted' } });
  assert.deepEqual(replay, { ok: true, applied: 1, lsn: 1, duplicate: true });
  const conflictReplay = runtime.commitCAS({ runId: 'r1', idempotencyKey: 'k1', event: { kind: 'RunCompleted' } });
  assert.deepEqual(conflictReplay, { ok: false, error: 'IDEMPOTENT_CONFLICT', code: WORKFLOW_ERRORS.IDEMPOTENT_CONFLICT });

  // 2. Fence: an old epoch is refused before CAS can succeed.
  const fenced = runtime.commitCAS({ runId: 'r1', idempotencyKey: 'k2', epoch: 1, expectedPosition: 1 });
  assert.equal(fenced.ok, false);
  assert.equal(fenced.error, 'EPOCH_FENCED');
  assert.equal(fenced.code, WORKFLOW_ERRORS.EPOCH_FENCED);
  assert.equal(runtime.journal.head().lsn, 1);

  // 3. CAS: a wrong expectation is refused.
  const conflict = runtime.commitCAS({ runId: 'r1', expectedPosition: 0 });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, 'CAS_CONFLICT');
  assert.equal(conflict.code, WORKFLOW_ERRORS.CAS_CONFLICT);

  const accepted = runtime.commitCAS({ runId: 'r1', expectedPosition: 1, event: { kind: 'StepCheckpoint', taskPath: '1' } });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.lsn, 2);
  assert.equal(runtime.journal.head().lsn, 2);
});

test('fence is monotonic and rejects invalid epochs', () => {
  const runtime = createRuntime({ epoch: 1 });
  assert.throws(() => runtime.fence(-1), RangeError);
  assert.throws(() => runtime.fence(1.5), RangeError);
  assert.deepEqual(runtime.fence(1), { epoch: 1, fenced: false });
  assert.deepEqual(runtime.fence(0), { epoch: 1, fenced: false });
  assert.deepEqual(runtime.fence(3), { epoch: 3, fenced: true });
  assert.equal(runtime.position().epoch, 3);
});

test('checkpoint enforces monotonic positions and idempotent repeats', () => {
  const runtime = createRuntime();
  assert.deepEqual(runtime.checkpoint('r1', toPosition(1), 'a'), { written: true, position: 1, lsn: 1 });
  assert.deepEqual(runtime.checkpoint('r1', toPosition(1), 'a'), { written: false, position: 1 });
  assert.throws(
    () => runtime.checkpoint('r1', toPosition(0), 'b'),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.POSITION_REGRESSION,
  );
  assert.throws(
    () => runtime.checkpoint('r1', toPosition(1), 'different'),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.POSITION_REGRESSION,
  );
  assert.deepEqual(runtime.checkpoint('r1', 2, 'b'), { written: true, position: 2, lsn: 2 });
  assert.throws(() => runtime.checkpoint('r1', -1, 'c'), RangeError);
});

test('read barrier waits for applied index and position separates committed from applied', async () => {
  const runtime = createRuntime();
  runtime.commitCAS({ runId: 'r1', event: { kind: 'RunStarted' } });
  runtime.commitCAS({ runId: 'r1', event: { kind: 'RunCompleted' } });
  assert.equal(runtime.position().committedPosition, 2);
  assert.equal(runtime.position().appliedPosition, 0);

  assert.equal(await runtime.barrier(0), 0);
  let resolved = false;
  const pending = runtime.barrier(2).then((value) => { resolved = true; return value; });
  runtime.apply(1);
  await Promise.resolve();
  assert.equal(resolved, false);
  assert.equal(runtime.apply(0), 1);
  assert.equal(runtime.apply(1), 1);
  assert.equal(runtime.apply(99), 2);
  assert.equal(await pending, 2);
  assert.equal(runtime.position().appliedPosition, 2);
  assert.equal(runtime.readAfter(1).length, 1);
  assert.equal(runtime.readAfter(0, 1).length, 1);
});

test('commitCAS defaults the event kind and fields', () => {
  const runtime = createRuntime();
  const result = runtime.commitCAS({ runId: 'r1' });
  assert.equal(result.ok, true);
  const entry = runtime.journal.all()[0]!;
  assert.equal(entry.kind, 'Commit');
  assert.equal(entry.taskPath, '');
  assert.equal(entry.generation, 0);
});

test('a corrupt or malformed journal file is refused by name at construction', () => {
  const { dir, file } = tempFile();
  try {
    const isCorrupt = (err: unknown): boolean => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.JOURNAL_CORRUPT;
    writeFileSync(file, '{not json');
    assert.throws(() => createJournal({ file }), isCorrupt);
    writeFileSync(file, JSON.stringify({ entries: [] }));
    assert.throws(() => createJournal({ file }), isCorrupt);
    for (const entry of [
      null,
      'entry',
      [],
      { lsn: '1', prev: 'GENESIS', digest: 'd' },
      { lsn: 1, prev: 7, digest: 'd' },
      { lsn: 1, prev: 'GENESIS', digest: null },
      { prev: 'GENESIS', digest: 'd' },
    ]) {
      writeFileSync(file, JSON.stringify([entry]));
      assert.throws(() => createJournal({ file }), isCorrupt);
    }
    // A wrong lsn value is a shape-valid entry; verify still names the tampered lsn.
    writeFileSync(file, JSON.stringify([{ lsn: 9, prev: 'GENESIS', digest: 'd' }]));
    assert.deepEqual(createJournal({ file }).verify(), { ok: false, lsn: 9, reason: 'lsn' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
