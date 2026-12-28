import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createNodeStorage } from '../dist/index.js';
import { workflow as __workflow } from '@agentix-e/operon-runtime';
const { createHostStateStore, HOST_STATE_SCHEMA, HOST_STATE_DEFAULTS, WORKFLOW_ERRORS, WorkflowError } = __workflow;
type HostRunSnapshot = __workflow.HostRunSnapshot;
type HostStatePort = __workflow.HostStatePort;

const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof WorkflowError && error.code === code;

function snapshotOf(overrides: Partial<HostRunSnapshot> = {}): HostRunSnapshot {
  return {
    schema: HOST_STATE_SCHEMA,
    runId: 'run-1',
    kind: 'program',
    definitionDigest: 'digest-1',
    status: 'running',
    step: 2,
    state: { pc: 3, vars: { a: 1, b: true, c: null, d: [1, 'x'], e: { f: 'g' } } },
    output: { ok: true },
    ...overrides,
  };
}

function withTempFile(run: (file: string, dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'operon-host-state-'));
  return run(join(dir, 'storage.json'), dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('host state construction validates port, options and snapshot shape', async () => {
  assert.equal(HOST_STATE_SCHEMA, 'operon.workflow.host-snapshot/v1');
  assert.deepEqual({ ...HOST_STATE_DEFAULTS }, { owner: 'workflow-host', maxSnapshotBytes: 1048576 });
  for (const badPort of [null, 'port', {}, { append: 1, read: 1, position: 1, fence: 1 }]) {
    assert.throws(() => createHostStateStore(badPort), isCode(WORKFLOW_ERRORS.HOST_STATE_INVALID));
  }
  const storage = createNodeStorage();
  for (const badOptions of [
    null,
    { extra: 1 },
    { owner: 'bad owner!' },
    { maxSnapshotBytes: '1024' },
    { maxSnapshotBytes: 255 },
    { maxSnapshotBytes: 16777217 },
    { maxSnapshotBytes: 300.5 },
  ]) {
    assert.throws(() => createHostStateStore(storage, badOptions as never), isCode(WORKFLOW_ERRORS.HOST_STATE_INVALID));
  }
  const store = createHostStateStore(storage);
  assert.equal(store.owner, 'workflow-host');
  const custom = createHostStateStore(storage, { owner: 'node-1', maxSnapshotBytes: 2048 });
  assert.equal(custom.owner, 'node-1');

  for (const badSnapshot of [
    null,
    'snapshot',
    { ...snapshotOf(), extra: true },
    { ...snapshotOf(), schema: 'other' },
    { ...snapshotOf(), runId: 'bad run' },
    { ...snapshotOf(), kind: 'shell' },
    { ...snapshotOf(), definitionDigest: '' },
    { ...snapshotOf(), status: 'bad status' },
    { ...snapshotOf(), step: -1 },
    { ...snapshotOf(), step: 1.5 },
    { ...snapshotOf(), state: 'nope' },
    { ...snapshotOf(), state: { value: Number.NaN } },
    { ...snapshotOf(), state: { value: 1n } },
  ]) {
    await assert.rejects(store.save(badSnapshot as never), isCode(WORKFLOW_ERRORS.HOST_STATE_INVALID));
  }
  const oversized = createHostStateStore(storage, { maxSnapshotBytes: 256 });
  await assert.rejects(
    oversized.save(snapshotOf({ state: { blob: 'x'.repeat(300) } })),
    isCode(WORKFLOW_ERRORS.HOST_STATE_INVALID),
  );
});

test('snapshots persist through node storage, reload after restart and fold the latest per run', async () => {
  await withTempFile(async (file, dir) => {
    const storage = createNodeStorage({ file });
    const store = createHostStateStore(storage, { owner: 'node-1' });
    const first = await store.save(snapshotOf({ runId: 'run-a' }), { idempotencyKey: 'start-a' });
    assert.equal(first.position, 1);
    assert.equal(first.replayed, false);
    // Idempotent replay returns the original receipt.
    const replay = await store.save(snapshotOf({ runId: 'run-a' }), { idempotencyKey: 'start-a' });
    assert.equal(replay.position, 1);
    assert.equal(replay.replayed, true);

    const second = await store.save(
      snapshotOf({ runId: 'run-a', step: 5, status: 'completed', output: undefined as never }),
      { expectedPosition: first.position },
    );
    assert.equal(second.position, 2);
    // A snapshot without an output field normalizes it to null.
    const loaded = await store.load('run-a');
    assert.equal(loaded?.position, 2);
    assert.equal(loaded?.digest, second.digest);
    assert.equal(loaded?.snapshot.step, 5);
    assert.equal(loaded?.snapshot.status, 'completed');
    assert.equal(loaded?.snapshot.output, null);
    assert.equal(Object.isFrozen(loaded), true);
    assert.equal(Object.isFrozen(loaded!.snapshot), true);
    assert.equal(Object.isFrozen(loaded!.snapshot.state), true);
    assert.equal(await store.load('missing-run'), null);
    assert.deepEqual(await store.position(), {
      position: 2, committedPosition: 2, appliedPosition: 2, epoch: 0,
    });

    // Noise records and snapshots for other runs are ignored while folding.
    await storage.append({ epoch: 0, expectedPosition: null, body: 'not-a-snapshot' });
    await storage.append({ epoch: 0, expectedPosition: null, body: { schema: 'other', runId: 'run-a' } });
    assert.equal((await store.load('run-a'))?.position, 2);
    await storage.append({ epoch: 0, expectedPosition: null, body: snapshotOf({ runId: 'other' }) });
    assert.equal((await store.load('run-a'))?.position, 2);
    assert.equal((await store.load('other'))?.position, 5);

    // A fresh host process over the same file sees the pushed state.
    const reloaded = createHostStateStore(createNodeStorage({ file, readOnly: true }), { owner: 'node-2' });
    const afterRestart = await reloaded.load('run-a');
    assert.deepEqual(afterRestart?.snapshot, loaded?.snapshot);
    assert.equal(afterRestart?.digest, second.digest);
    void dir;
  });
});

test('host state maps storage conflicts, fencing, failures and invalid inputs', async () => {
  const storage = createNodeStorage();
  const store = createHostStateStore(storage, { owner: 'node-1' });
  const first = await store.save(snapshotOf(), { idempotencyKey: 'start-a' });
  await assert.rejects(
    store.save(snapshotOf({ step: 3 }), { expectedPosition: 0 }),
    isCode(WORKFLOW_ERRORS.HOST_STATE_CONFLICT),
  );
  await assert.rejects(
    store.save(snapshotOf({ step: 4 }), { idempotencyKey: 'start-a' }),
    (error: unknown) => error instanceof WorkflowError && error.code === WORKFLOW_ERRORS.HOST_STATE_INVALID,
  );
  await store.save(snapshotOf({ step: 3 }), { expectedPosition: first.position });

  for (const badOptions of [
    null,
    { nope: 1 },
    { epoch: -1 },
    { epoch: 1.5 },
    { epoch: '0' },
    { expectedPosition: -1 },
    { expectedPosition: 1.5 },
    { idempotencyKey: 'bad key' },
  ]) {
    await assert.rejects(store.save(snapshotOf(), badOptions as never), isCode(WORKFLOW_ERRORS.HOST_STATE_INVALID));
  }

  const fenced = await store.fence(2);
  assert.deepEqual(fenced, { owner: 'node-1', epoch: 2, fenced: true });
  assert.equal(Object.isFrozen(fenced), true);
  await assert.rejects(store.fence(-1), isCode(WORKFLOW_ERRORS.HOST_STATE_INVALID));
  await assert.rejects(store.fence(1.5), isCode(WORKFLOW_ERRORS.HOST_STATE_INVALID));
  // The default epoch follows the fence, while an explicit stale epoch is refused.
  await store.save(snapshotOf({ step: 4 }));
  await assert.rejects(
    store.save(snapshotOf({ step: 5 }), { epoch: 0 }),
    isCode(WORKFLOW_ERRORS.EPOCH_FENCED),
  );

  // A read-only host storage refuses writes with a mapped invalid error.
  await withTempFile(async (file) => {
    const writable = createNodeStorage({ file });
    await writable.append({ epoch: 0, expectedPosition: null, body: snapshotOf() });
    const readOnly = createHostStateStore(createNodeStorage({ file, readOnly: true }));
    await assert.rejects(readOnly.save(snapshotOf()), isCode(WORKFLOW_ERRORS.HOST_STATE_INVALID));
  });

  // Non-Error and missing-code failures from the port are translated, not leaked raw.
  const throwingPort: HostStatePort = {
    append: async () => {
      throw 'boom';
    },
    read: async () => {
      throw new Error('read boom');
    },
    position: storage.position.bind(storage),
    fence: storage.fence.bind(storage),
  };
  const broken = createHostStateStore(throwingPort);
  await assert.rejects(broken.save(snapshotOf()), (error: unknown) =>
    error instanceof WorkflowError
    && error.code === WORKFLOW_ERRORS.HOST_STATE_INVALID
    && error.message.includes('boom'));
  await assert.rejects(broken.load('run-1'), (error: unknown) =>
    error instanceof WorkflowError
    && error.code === WORKFLOW_ERRORS.HOST_STATE_INVALID
    && error.message.includes('read boom'));
  await assert.rejects(broken.load('bad run'), isCode(WORKFLOW_ERRORS.HOST_STATE_INVALID));

  // A stored record that claims the schema but is malformed is refused on load.
  await storage.append({
    epoch: 2, expectedPosition: null,
    body: { schema: HOST_STATE_SCHEMA, runId: 'corrupt-run', step: 'x' },
  });
  await assert.rejects(store.load('corrupt-run'), isCode(WORKFLOW_ERRORS.HOST_STATE_INVALID));
});
