import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNodeStorage, StorageError, STORAGE_ERRORS, canonical, hash } from '../dist/index.js';
import type { NodeStorage, NodeStorageOptions, ProjectionFn, ViewFn } from '../dist/index.js';
import type {
  Position,
  JsonValue,
  StorageRequest,
  ReadRequest,
  FoldRequest,
  CheckpointRequest,
  FenceRequest,
  MirrorRequest,
  ViewRequest,
  PromoteRequest,
} from '@agentix-e/operon-specs';

const pos = (n: number): Position => n as unknown as Position;
const asValue = <T>(value: unknown): T => value as T;
const field = <T>(value: unknown, key: string): T => (value as Record<string, unknown>)[key] as T;
const num = (value: unknown): number => value as number;
const isCode = (code: string) => (err: unknown): boolean =>
  Boolean(err) && (err as { code?: string }).code === code;
const tmpStore = (): string => join(mkdtempSync(join(tmpdir(), 'operon-node-')), 'nested', 'storage.json');
const appendBody = (
  storage: NodeStorage,
  body: unknown,
  extra: { epoch?: number; idempotency?: NonNullable<StorageRequest<unknown>['idempotency']> } = {},
) => storage.append({ epoch: 0, expectedPosition: null, body, ...extra });

test('canonical JSON sorts keys at every level and hashes equal values equally', () => {
  assert.equal(canonical({ b: 1, a: [true, null, { d: 4, c: 3 }] }), '{"a":[true,null,{"c":3,"d":4}],"b":1}');
  assert.equal(canonical('x'), '"x"');
  assert.equal(canonical(7), '7');
  assert.equal(hash({ b: 1, a: 2 }), hash({ a: 2, b: 1 }));
  assert.notEqual(hash({ a: 1 }), hash({ a: 2 }));
});

test('a fresh reference storage reports an empty position and appends with a digest chain', async () => {
  const storage = createNodeStorage();
  assert.deepEqual(await storage.position(), { position: 0, committedPosition: 0, appliedPosition: 0, epoch: 0 });
  const first = await appendBody(storage, { n: 1 });
  assert.equal(first.position, 1);
  assert.equal(first.replayed, false);
  assert.equal(first.appliedPosition, 1);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  const second = await storage.append({ epoch: 0, expectedPosition: pos(1), body: { n: 1 } });
  assert.equal(second.position, 2);
  assert.notEqual(second.digest, first.digest);
  assert.deepEqual(await storage.position(), { position: 2, committedPosition: 2, appliedPosition: 2, epoch: 0 });
});

test('append folds idempotency keys by scope and refuses a key spent on different content', async () => {
  const storage = createNodeStorage();
  const first = await appendBody(storage, { tool: 'read' }, { idempotency: { key: 'k1', scope: 'content' } });
  const replay = await appendBody(storage, { tool: 'read' }, { idempotency: { key: 'k1', scope: 'content' } });
  assert.equal(replay.replayed, true);
  assert.equal(replay.position, first.position);
  assert.equal(replay.digest, first.digest);
  assert.equal((await storage.position()).position, 1);
  await assert.rejects(
    appendBody(storage, { tool: 'write' }, { idempotency: { key: 'k1', scope: 'content' } }),
    isCode(STORAGE_ERRORS.IDEMPOTENCY_CONFLICT),
  );
  const intentFirst = await appendBody(storage, { n: 1 }, { idempotency: { key: 'k2', scope: 'intent' } });
  const intentReplay = await appendBody(storage, { n: 2 }, { idempotency: { key: 'k2', scope: 'intent' } });
  assert.equal(intentReplay.replayed, true);
  assert.equal(intentReplay.position, intentFirst.position);
  // A key first spent under intent folds a later content claim as well.
  const afterIntent = await appendBody(storage, { n: 3 }, { idempotency: { key: 'k2', scope: 'content' } });
  assert.equal(afterIntent.replayed, true);
  assert.equal((await storage.position()).position, 2);
});

test('the write order is idempotent fold, then epoch fence, then CAS', async () => {
  const storage = createNodeStorage();
  const first = await appendBody(storage, { n: 1 }, { idempotency: { key: 'k', scope: 'content' } });
  const fenced = await storage.fence({ owner: 'w1', epoch: 2 });
  assert.deepEqual(fenced, { owner: 'w1', epoch: 2, fenced: true });
  assert.equal((await storage.position()).epoch, 2);
  // Fold happens before the fence: a replay still succeeds from a stale epoch.
  const replay = await appendBody(storage, { n: 1 }, { epoch: 1, idempotency: { key: 'k', scope: 'content' } });
  assert.equal(replay.replayed, true);
  assert.equal(replay.position, first.position);
  // Fence happens before CAS: a stale epoch wins over a mismatched position.
  await assert.rejects(
    storage.append({ epoch: 1, expectedPosition: pos(99), body: { n: 2 } }),
    isCode(STORAGE_ERRORS.EPOCH_FENCED),
  );
  await assert.rejects(
    storage.append({ epoch: 2, expectedPosition: pos(99), body: { n: 2 } }),
    (err: unknown) => {
      const failure = err as { code?: string; details?: unknown };
      assert.equal(failure.code, STORAGE_ERRORS.POSITION_CONFLICT);
      assert.deepEqual(failure.details, { expected: 99, actual: 1 });
      return true;
    },
  );
  assert.equal((await storage.position()).position, 1);
  const ok = await storage.append({ epoch: 2, expectedPosition: pos(1), body: { n: 2 } });
  assert.equal(ok.position, 2);
});

test('fences are monotone, idempotent at the same epoch, and refuse a lower epoch', async () => {
  const storage = createNodeStorage();
  assert.deepEqual(await storage.fence({ owner: 'w0', epoch: 0 }), { owner: 'w0', epoch: 0, fenced: false });
  assert.deepEqual(await storage.fence({ owner: 'w1', epoch: 2 }), { owner: 'w1', epoch: 2, fenced: true });
  assert.deepEqual(await storage.fence({ owner: 'w2', epoch: 2 }), { owner: 'w1', epoch: 2, fenced: false });
  await assert.rejects(storage.fence({ owner: 'w3', epoch: 1 }), isCode(STORAGE_ERRORS.EPOCH_FENCED));
  assert.deepEqual(await storage.fence({ owner: 'w4', epoch: 3 }), { owner: 'w4', epoch: 3, fenced: true });
});

test('checkpoints are monotone per run and idempotent at the same position and digest', async () => {
  const storage = createNodeStorage();
  assert.deepEqual(
    await storage.checkpoint({ runId: 'r1', position: pos(2), digest: 'd2', epoch: 0 }),
    { runId: 'r1', position: 2, digest: 'd2', written: true },
  );
  assert.deepEqual(
    await storage.checkpoint({ runId: 'r1', position: pos(2), digest: 'd2', epoch: 0 }),
    { runId: 'r1', position: 2, digest: 'd2', written: false },
  );
  await assert.rejects(
    storage.checkpoint({ runId: 'r1', position: pos(2), digest: 'other', epoch: 0 }),
    isCode(STORAGE_ERRORS.POSITION_CONFLICT),
  );
  await assert.rejects(
    storage.checkpoint({ runId: 'r1', position: pos(1), digest: 'd1', epoch: 0 }),
    isCode(STORAGE_ERRORS.POSITION_CONFLICT),
  );
  assert.equal((await storage.checkpoint({ runId: 'r1', position: pos(3), digest: 'd3', epoch: 0 })).written, true);
  await storage.fence({ owner: 'w', epoch: 4 });
  await assert.rejects(
    storage.checkpoint({ runId: 'r2', position: pos(1), digest: 'd1', epoch: 3 }),
    isCode(STORAGE_ERRORS.EPOCH_FENCED),
  );
});

test('reads honour cursors, limits and the applied barrier', async () => {
  const storage = createNodeStorage();
  await appendBody(storage, { n: 1 });
  await appendBody(storage, { n: 2 });
  await appendBody(storage, { n: 3 });
  const all = await storage.read({ after: pos(-1) });
  assert.deepEqual(all.records.map((r) => field<number>(r.body, 'n')), [1, 2, 3]);
  assert.equal(all.barrier, 'satisfied');
  assert.equal(all.position, 3);
  const page = await storage.read({ after: pos(0), limit: 2 });
  assert.deepEqual(page.records.map((r) => r.position), [1, 2]);
  const none = await storage.read({ after: pos(1), limit: 0 });
  assert.deepEqual(none.records, []);
  const tail = await storage.read({ after: pos(3) });
  assert.deepEqual(tail.records, []);

  const lagging = createNodeStorage({ autoApply: false });
  const lr = await appendBody(lagging, { n: 1 });
  assert.equal(lr.appliedPosition, 0);
  const pending = await lagging.read({ after: pos(0), requireApplied: true });
  assert.equal(pending.barrier, 'pending');
  assert.deepEqual(pending.records, []);
  assert.equal(pending.position, 1);
  assert.equal(pending.appliedPosition, 0);
  const unguarded = await lagging.read({ after: pos(0) });
  assert.equal(unguarded.barrier, 'satisfied');
  assert.equal(unguarded.records.length, 1);
  assert.equal((await lagging.position()).appliedPosition, 0);
  assert.deepEqual(await lagging.apply(1), { appliedPosition: 1 });
  const satisfied = await lagging.read({ after: pos(0), requireApplied: true });
  assert.equal(satisfied.barrier, 'satisfied');
  assert.equal(satisfied.records.length, 1);
  await assert.rejects(lagging.apply(2), isCode(STORAGE_ERRORS.SCHEMA));
  await assert.rejects(lagging.apply(0), isCode(STORAGE_ERRORS.SCHEMA));
  await assert.rejects(lagging.apply(-1), isCode(STORAGE_ERRORS.SCHEMA));
});

test('fold projects closed intervals deterministically for function and object projections', async () => {
  const sum: ProjectionFn = (state, record) => num(state ?? 0) + field<number>(record.body, 'n');
  const boxedStep: ProjectionFn = (state, record) => ({
    total: field<number>(state, 'total') + field<number>(record.body, 'n'),
  });
  const plainStep: ProjectionFn = (state, record) => num(state ?? 0) + field<number>(record.body, 'n');
  const projections = {
    sum,
    boxed: { initial: { total: 0 }, step: boxedStep },
    plain: { step: plainStep },
  };
  const storage = createNodeStorage({ projections });
  await appendBody(storage, { n: 1 });
  await appendBody(storage, { n: 2 });
  await appendBody(storage, { n: 3 });
  const full = await storage.fold({ projection: 'sum', from: null, to: null, epoch: 7 });
  assert.equal(full.state, 6);
  assert.equal(full.position, 3);
  const again = await storage.fold({ projection: 'sum', from: null, to: null, epoch: 7 });
  assert.deepEqual(again, full);
  const other = await storage.fold({ projection: 'sum', from: null, to: null, epoch: 8 });
  assert.notEqual(other.digest, full.digest);
  const middle = await storage.fold({ projection: 'sum', from: pos(2), to: pos(3), epoch: 0 });
  assert.equal(middle.state, 5);
  assert.equal(middle.position, 3);
  const boxed = await storage.fold({ projection: 'boxed', from: null, to: null, epoch: 0 });
  assert.deepEqual(boxed.state, { total: 6 });
  const plain = await storage.fold({ projection: 'plain', from: pos(2), to: pos(2), epoch: 0 });
  assert.equal(plain.state, 2);
  const zero = await storage.fold({ projection: 'sum', from: pos(0), to: pos(0), epoch: 0 });
  assert.equal(zero.state, null);
  assert.equal(zero.position, 0);
  await assert.rejects(storage.fold({ projection: 'sum', from: pos(4), to: null, epoch: 0 }), isCode(STORAGE_ERRORS.NOT_FOUND));
  await assert.rejects(storage.fold({ projection: 'sum', from: null, to: pos(4), epoch: 0 }), isCode(STORAGE_ERRORS.NOT_FOUND));
  await assert.rejects(storage.fold({ projection: 'sum', from: pos(3), to: pos(2), epoch: 0 }), isCode(STORAGE_ERRORS.SCHEMA));
  await assert.rejects(storage.fold({ projection: 'missing', from: null, to: null, epoch: 0 }), isCode(STORAGE_ERRORS.NOT_FOUND));
  await assert.rejects(storage.fold(asValue<FoldRequest>({ projection: 7, from: null, to: null, epoch: 0 })), isCode(STORAGE_ERRORS.SCHEMA));
  const broken = createNodeStorage({ projections: { broken: {}, weird: 7 } } as unknown as NodeStorageOptions);
  await assert.rejects(broken.fold({ projection: 'broken', from: null, to: null, epoch: 0 }), isCode(STORAGE_ERRORS.SCHEMA));
  await assert.rejects(broken.fold({ projection: 'weird', from: null, to: null, epoch: 0 }), isCode(STORAGE_ERRORS.SCHEMA));

  const empty = createNodeStorage({ projections: { sum: projections.sum } });
  const emptyFold = await empty.fold({ projection: 'sum', from: null, to: null, epoch: 0 });
  assert.equal(emptyFold.position, 0);
  assert.equal(emptyFold.state, null);
});

test('views project a prefix, report the applied cursor and refuse unknown or future views', async () => {
  const views: Record<string, ViewFn> = {
    scaled: ({ records, params }) => records.map((r) => field<number>(r.body, 'n') * num(params.scale ?? 1)),
    count: ({ records }) => records.length as unknown as JsonValue[],
  };
  const storage = createNodeStorage({ views });
  await appendBody(storage, { n: 1 });
  await appendBody(storage, { n: 2 });
  const head = await storage.view({ name: 'count' });
  assert.deepEqual(head, { name: 'count', asOf: 2, appliedPosition: 2, rows: 2 });
  const prefix = await storage.view({ name: 'scaled', params: { scale: 10 }, atPosition: pos(1) });
  assert.deepEqual(prefix.rows, [10]);
  assert.equal(prefix.asOf, 1);
  await assert.rejects(storage.view({ name: 'missing' }), isCode(STORAGE_ERRORS.NOT_FOUND));
  await assert.rejects(storage.view({ name: 'count', atPosition: pos(3) }), isCode(STORAGE_ERRORS.NOT_FOUND));
  await assert.rejects(storage.view(asValue<ViewRequest>({ name: 'count', params: [] })), isCode(STORAGE_ERRORS.SCHEMA));
  await assert.rejects(storage.view({ name: 'count', atPosition: pos(-1) }), isCode(STORAGE_ERRORS.SCHEMA));
});

test('mirror copies immutable references up to a source position and stays read-only until promoted', async () => {
  const source = createNodeStorage();
  await appendBody(source, { n: 1 });
  await appendBody(source, { n: 2 });
  await appendBody(source, { n: 3 });
  const mirror = createNodeStorage({
    readOnly: true,
    source,
    views: { count: ({ records }) => records.length as unknown as JsonValue[] },
  });
  const first = await mirror.mirror({ sourceCluster: 'home', upTo: pos(2), ref: 'r1' });
  assert.deepEqual(first, { mirrored: 2, position: 2, ref: 'r1' });
  const second = await mirror.mirror({ sourceCluster: 'home', upTo: pos(3), ref: 'r2' });
  assert.equal(second.mirrored, 1);
  assert.equal(second.position, 3);
  const mirrored = await mirror.read({ after: pos(0) });
  assert.deepEqual(mirrored.records.map((r) => field<number>(r.body, 'n')), [1, 2, 3]);
  const headDigest = mirrored.records[2]!.digest;
  const firstDigest = mirrored.records[1]!.digest;
  const view = await mirror.view({ name: 'count', atPosition: pos(2) });
  assert.equal(view.asOf, 2);

  await assert.rejects(appendBody(mirror, { n: 9 }), isCode(STORAGE_ERRORS.READ_ONLY));
  await assert.rejects(mirror.checkpoint({ runId: 'r', position: pos(1), digest: 'd', epoch: 0 }), isCode(STORAGE_ERRORS.READ_ONLY));
  await assert.rejects(mirror.fence({ owner: 'w', epoch: 1 }), isCode(STORAGE_ERRORS.READ_ONLY));

  const plain = createNodeStorage();
  await assert.rejects(plain.mirror({ sourceCluster: 'home', upTo: pos(1), ref: 'r' }), isCode(STORAGE_ERRORS.UNSUPPORTED));

  await assert.rejects(
    mirror.promote({ ref: 'nope', expectedDigest: headDigest, epoch: 1 }),
    isCode(STORAGE_ERRORS.NOT_FOUND),
  );
  await assert.rejects(
    mirror.promote({ ref: 'r2', expectedDigest: 'wrong', epoch: 1 }),
    isCode(STORAGE_ERRORS.POSITION_CONFLICT),
  );
  const promoted = await mirror.promote({ ref: 'r2', expectedDigest: headDigest, epoch: 1 });
  assert.deepEqual(promoted, { position: 3, digest: headDigest, promoted: true });
  const repeated = await mirror.promote({ ref: 'r2', expectedDigest: headDigest, epoch: 1 });
  assert.equal(repeated.promoted, false);
  const another = await mirror.promote({ ref: 'r1', expectedDigest: firstDigest, epoch: 1 });
  assert.equal(another.promoted, true);
  await assert.rejects(
    mirror.promote({ ref: 'r2', expectedDigest: headDigest, epoch: 0 }),
    isCode(STORAGE_ERRORS.EPOCH_FENCED),
  );
  const nextEpoch = await mirror.promote({ ref: 'r2', expectedDigest: headDigest, epoch: 2 });
  assert.equal(nextEpoch.promoted, true);
  const written = await mirror.append({ epoch: 2, expectedPosition: pos(3), body: { n: 4 } });
  assert.equal(written.position, 4);
});

test('a promoted mirror restores its promoted reference from the journal file', async () => {
  const file = tmpStore();
  const source = createNodeStorage();
  await appendBody(source, { n: 1 });
  const mirror = createNodeStorage({ file, readOnly: true, source });
  await mirror.mirror({ sourceCluster: 'home', upTo: pos(1), ref: 'r1' });
  const headDigest = (await mirror.read({ after: pos(0) })).records[0]!.digest;
  assert.equal((await mirror.promote({ ref: 'r1', expectedDigest: headDigest, epoch: 1 })).promoted, true);

  const reopened = createNodeStorage({ file, readOnly: true });
  assert.equal((await reopened.promote({ ref: 'r1', expectedDigest: headDigest, epoch: 1 })).promoted, false);
  assert.equal((await reopened.promote({ ref: 'r1', expectedDigest: headDigest, epoch: 2 })).promoted, true);
});

test('state survives a restart through the fsync journal file', async () => {
  const file = tmpStore();
  const first = createNodeStorage({ file });
  await first.append({
    epoch: 0,
    expectedPosition: null,
    idempotency: { key: 'persist', scope: 'content' },
    body: { n: 1 },
  });
  await first.checkpoint({ runId: 'run-1', position: pos(1), digest: 'd1', epoch: 0 });
  await first.fence({ owner: 'w1', epoch: 2 });
  assert.equal(existsSync(file), true);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).head, 1);

  const reopened = createNodeStorage({ file });
  assert.deepEqual(await reopened.position(), { position: 1, committedPosition: 1, appliedPosition: 1, epoch: 2 });
  const replay = await reopened.append({
    epoch: 2,
    expectedPosition: null,
    idempotency: { key: 'persist', scope: 'content' },
    body: { n: 1 },
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.position, 1);
  assert.equal((await reopened.checkpoint({ runId: 'run-1', position: pos(1), digest: 'd1', epoch: 2 })).written, false);
  assert.equal((await reopened.fence({ owner: 'w9', epoch: 2 })).owner, 'w1');
  const next = await reopened.append({ epoch: 2, expectedPosition: pos(1), body: { n: 2 } });
  assert.equal(next.position, 2);
});

test('every port method refuses malformed requests with E_STORAGE_SCHEMA', async () => {
  assert.throws(() => createNodeStorage(asValue<NodeStorageOptions>(null)), isCode(STORAGE_ERRORS.SCHEMA));
  assert.throws(() => createNodeStorage({ file: '' }), isCode(STORAGE_ERRORS.SCHEMA));
  assert.throws(() => createNodeStorage(asValue<NodeStorageOptions>({ readOnly: 'yes' })), isCode(STORAGE_ERRORS.SCHEMA));
  assert.throws(() => createNodeStorage(asValue<NodeStorageOptions>({ autoApply: 1 })), isCode(STORAGE_ERRORS.SCHEMA));
  assert.throws(() => createNodeStorage(asValue<NodeStorageOptions>({ projections: [] })), isCode(STORAGE_ERRORS.SCHEMA));
  assert.throws(() => createNodeStorage(asValue<NodeStorageOptions>({ views: null })), isCode(STORAGE_ERRORS.SCHEMA));
  assert.throws(() => createNodeStorage(asValue<NodeStorageOptions>({ source: 'x' })), isCode(STORAGE_ERRORS.SCHEMA));
  assert.throws(() => createNodeStorage(asValue<NodeStorageOptions>({ source: {} })), isCode(STORAGE_ERRORS.SCHEMA));

  const storage = createNodeStorage();
  const schema = (promise: Promise<unknown>) => assert.rejects(
    promise,
    (err: unknown) => err instanceof StorageError && err.code === STORAGE_ERRORS.SCHEMA,
  );
  await schema(storage.append(asValue<StorageRequest<unknown>>(null)));
  await schema(storage.append(asValue<StorageRequest<unknown>>({ expectedPosition: null, body: 1 })));
  await schema(storage.append({ epoch: -1, expectedPosition: null, body: 1 }));
  await schema(storage.append({ epoch: 0, expectedPosition: pos(-1), body: 1 }));
  await schema(storage.append(asValue<StorageRequest<unknown>>({ epoch: 0, expectedPosition: '0', body: 1 })));
  await schema(storage.append(asValue<StorageRequest<unknown>>({ epoch: 0, expectedPosition: null })));
  await schema(storage.append({ epoch: 0, expectedPosition: null, body: undefined }));
  await schema(storage.append({ epoch: 0, expectedPosition: null, body: Number.NaN }));
  await schema(storage.append({ epoch: 0, expectedPosition: null, body: [undefined] }));
  await schema(storage.append({ epoch: 0, expectedPosition: null, body: { bad: undefined } }));
  await schema(storage.append(asValue<StorageRequest<unknown>>({ epoch: 0, expectedPosition: null, body: 1, idempotency: null })));
  await schema(storage.append({ epoch: 0, expectedPosition: null, body: 1, idempotency: { key: '', scope: 'content' } }));
  await schema(storage.append(asValue<StorageRequest<unknown>>({ epoch: 0, expectedPosition: null, body: 1, idempotency: { key: 'k', scope: 'other' } })));

  await schema(storage.read(asValue<ReadRequest>(null)));
  await schema(storage.read(asValue<ReadRequest>({ after: 'x' })));
  await schema(storage.read({ after: pos(-2) }));
  await schema(storage.read({ after: pos(0), limit: -1 }));
  await schema(storage.read(asValue<ReadRequest>({ after: pos(0), requireApplied: 'yes' })));

  await schema(storage.fold(asValue<FoldRequest>(null)));
  await schema(storage.fold({ projection: '', from: null, to: null, epoch: 0 }));
  await schema(storage.fold({ projection: 'p', from: pos(-1), to: null, epoch: 0 }));
  await schema(storage.fold(asValue<FoldRequest>({ projection: 'p', to: 'x', from: null, epoch: 0 })));
  await schema(storage.fold({ projection: 'p', from: null, to: null, epoch: -1 }));

  await schema(storage.checkpoint(asValue<CheckpointRequest>(null)));
  await schema(storage.checkpoint({ runId: '', position: pos(0), digest: 'd', epoch: 0 }));
  await schema(storage.checkpoint({ runId: 'r', position: pos(-1), digest: 'd', epoch: 0 }));
  await schema(storage.checkpoint({ runId: 'r', position: pos(0), digest: '', epoch: 0 }));
  await schema(storage.checkpoint({ runId: 'r', position: pos(0), digest: 'd', epoch: -1 }));

  await schema(storage.fence(asValue<FenceRequest>(null)));
  await schema(storage.fence({ owner: '', epoch: 0 }));
  await schema(storage.fence({ owner: 'w', epoch: -1 }));

  await schema(storage.mirror(asValue<MirrorRequest>(null)));
  await schema(storage.mirror({ sourceCluster: '', upTo: pos(0), ref: 'r' }));
  await schema(storage.mirror({ sourceCluster: 'c', upTo: pos(-1), ref: 'r' }));
  await schema(storage.mirror({ sourceCluster: 'c', upTo: pos(0), ref: '' }));

  await schema(storage.view(asValue<ViewRequest>(null)));
  await schema(storage.view({ name: '' }));

  await schema(storage.promote(asValue<PromoteRequest>(null)));
  await schema(storage.promote({ ref: '', expectedDigest: 'd', epoch: 0 }));
  await schema(storage.promote({ ref: 'r', expectedDigest: '', epoch: 0 }));
  await schema(storage.promote({ ref: 'r', expectedDigest: 'd', epoch: -1 }));
});

test('a corrupt or malformed persisted state is refused with E_STORAGE_SCHEMA at construction', async () => {
  const { writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'operon-node-bad-'));
  const at = (name: string, content: string) => {
    const file = join(dir, name);
    writeFileSync(file, content);
    return file;
  };
  const isSchema = (err: unknown) => err instanceof StorageError && err.code === STORAGE_ERRORS.SCHEMA;
  assert.throws(() => createNodeStorage({ file: at('broken.json', '{not json') }), isSchema);
  assert.throws(() => createNodeStorage({ file: at('array.json', '[]') }), isSchema);
  interface CorruptState {
    version: number;
    head: number;
    applied: number;
    lastDigest: string;
    maxEpoch: number;
    owner: unknown;
    entries: unknown;
    checkpoints: unknown;
    idempotency: unknown;
    refs: unknown;
    mirrorCursors: unknown;
    promoted: unknown;
  }
  const base = (): CorruptState => ({
    version: 1, head: 0, applied: 0, lastDigest: 'GENESIS', maxEpoch: 0, owner: null,
    entries: [], checkpoints: {}, idempotency: {}, refs: {}, mirrorCursors: {}, promoted: null,
  });
  const mutations: Array<[string, (s: CorruptState) => void]> = [
    ['version', (s) => { s.version = 2; }],
    ['head', (s) => { s.head = -1; }],
    ['applied', (s) => { s.applied = 1; }],
    ['applied-type', (s) => { s.applied = 0.5; }],
    ['lastDigest', (s) => { s.lastDigest = ''; }],
    ['maxEpoch', (s) => { s.maxEpoch = -1; }],
    ['owner', (s) => { s.owner = 7; }],
    ['entries', (s) => { s.entries = {}; }],
    ['entries-length', (s) => { s.head = 1; }],
    ['entry-shape', (s) => { s.head = 1; s.applied = 1; s.entries = [null]; }],
    ['entry-position', (s) => { s.head = 1; s.applied = 1; s.entries = [{ position: 2, digest: 'd', body: 1, epoch: 0 }]; }],
    ['entry-digest', (s) => { s.head = 1; s.applied = 1; s.entries = [{ position: 1, digest: '', body: 1, epoch: 0 }]; }],
    ['entry-epoch', (s) => { s.head = 1; s.applied = 1; s.entries = [{ position: 1, digest: 'd', body: 1, epoch: -1 }]; }],
    ['checkpoints', (s) => { s.checkpoints = []; }],
    ['checkpoint-value', (s) => { s.checkpoints = { r1: { position: -1, digest: 'd' } }; }],
    ['checkpoint-shape', (s) => { s.checkpoints = { r1: null }; }],
    ['idempotency', (s) => { s.idempotency = null; }],
    ['idempotency-position', (s) => { s.idempotency = { k: { position: 0, digest: 'd', scope: 'content', payloadDigest: 'p' } }; }],
    ['idempotency-scope', (s) => { s.idempotency = { k: { position: 1, digest: 'd', scope: 'other', payloadDigest: 'p' } }; }],
    ['idempotency-digest', (s) => { s.idempotency = { k: { position: 1, digest: '', scope: 'content', payloadDigest: 'p' } }; }],
    ['idempotency-payload', (s) => { s.idempotency = { k: { position: 1, digest: 'd', scope: 'content', payloadDigest: '' } }; }],
    ['refs', (s) => { s.refs = 5; }],
    ['ref-shape', (s) => { s.refs = { r: null }; }],
    ['ref-source', (s) => { s.refs = { r: { sourceCluster: '', upTo: 0, position: 0, digest: 'd' } }; }],
    ['ref-upTo', (s) => { s.refs = { r: { sourceCluster: 'a', upTo: -1, position: 0, digest: 'd' } }; }],
    ['ref-position', (s) => { s.refs = { r: { sourceCluster: 'a', upTo: 0, position: -1, digest: 'd' } }; }],
    ['ref-digest', (s) => { s.refs = { r: { sourceCluster: 'a', upTo: 0, position: 0, digest: '' } }; }],
    ['cursors', (s) => { s.mirrorCursors = 'x'; }],
    ['cursor-value', (s) => { s.mirrorCursors = { c: 0 }; }],
    ['promoted', (s) => { s.promoted = 'yes'; }],
    ['promoted-ref', (s) => { s.promoted = { ref: '', epoch: 0 }; }],
    ['promoted-epoch', (s) => { s.promoted = { ref: 'r', epoch: -1 }; }],
  ];
  for (const [label, mutate] of mutations) {
    const state = base();
    mutate(state);
    assert.throws(() => createNodeStorage({ file: at(`${label}.json`, JSON.stringify(state)) }), isSchema, label);
  }
});

test('object keys that name inherited members are ordinary dictionary keys in a persisted storage', async () => {
  const file = tmpStore();
  const storage = createNodeStorage({ file });
  const first = await storage.append({
    epoch: 0, expectedPosition: null, body: { n: 1 }, idempotency: { key: '__proto__', scope: 'content' },
  });
  assert.equal(first.replayed, false);
  assert.equal(first.position, 1);
  const replay = await storage.append({
    epoch: 0, expectedPosition: null, body: { n: 1 }, idempotency: { key: '__proto__', scope: 'content' },
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.position, 1);
  assert.equal(replay.digest, first.digest);
  await assert.rejects(
    storage.append({ epoch: 0, expectedPosition: null, body: { n: 2 }, idempotency: { key: '__proto__', scope: 'content' } }),
    isCode(STORAGE_ERRORS.IDEMPOTENCY_CONFLICT),
  );
  const ckpt = await storage.checkpoint({ runId: 'toString', position: pos(1), digest: 'd', epoch: 0 });
  assert.equal(ckpt.written, true);
  const ckptProto = await storage.checkpoint({ runId: '__proto__', position: pos(1), digest: 'd', epoch: 0 });
  assert.equal(ckptProto.written, true);

  // Reload keeps the reserved-key entries as own entries and still folds/compares them.
  const reopened = createNodeStorage({ file });
  const again = await reopened.append({
    epoch: 0, expectedPosition: null, body: { n: 1 }, idempotency: { key: '__proto__', scope: 'content' },
  });
  assert.equal(again.replayed, true);
  assert.equal(again.position, 1);
  assert.equal((await reopened.checkpoint({ runId: 'toString', position: pos(1), digest: 'd', epoch: 0 })).written, false);
  assert.equal((await reopened.checkpoint({ runId: '__proto__', position: pos(1), digest: 'd', epoch: 0 })).written, false);
});
