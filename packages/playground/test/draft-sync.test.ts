import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSyncedReviewDrafts as createSyncedReviewDraftsRaw,
  DRAFT_SYNC_PATH,
  DRAFT_SYNC_KEY_MAX,
  DRAFT_SYNC_VALUE_MAX,
  draftKey,
  replyDraftKey,
  threadDraftKey,
  pendingDraftKey,
  noteDraftKey,
  PLAYGROUND_ERRORS,
} from '../dist/index.js';
import type {
  DraftStorage,
  SyncedReviewDraftsOptions,
  TransportRequest,
} from '../dist/index.js';

const createSyncedReviewDrafts = (options: unknown) =>
  createSyncedReviewDraftsRaw(options as SyncedReviewDraftsOptions);

const isCode = (expected: unknown) => (err: unknown): boolean => {
  const error = err as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(error?.code, expected, `expected ${String(expected)}, got ${String(error?.code)}: ${String(error?.message)}`);
  return true;
};

function memoryStorage({ failGet = false, failSet = false, failRemove = false, hideGet = false }: {
  failGet?: boolean; failSet?: boolean; failRemove?: boolean; hideGet?: boolean;
} = {}): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string): string | null {
      if (failGet) throw new Error('storage denied read');
      if (hideGet) return undefined as unknown as null;
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      if (failSet) throw new Error('storage denied write');
      map.set(key, value);
    },
    removeItem(key: string): void {
      if (failRemove) throw new Error('storage denied removal');
      map.delete(key);
    },
  };
}

const callBody = (request: TransportRequest): Record<string, unknown> =>
  request.body as Record<string, unknown>;

const okTransport = (
  handler: (options: TransportRequest, count: number) => unknown = () => ({}),
): { calls: TransportRequest[]; request: (options: TransportRequest) => Promise<unknown> } => {
  const calls: TransportRequest[] = [];
  return {
    calls,
    request: async (options: TransportRequest) => {
      calls.push(options);
      return handler(options, calls.length);
    },
  };
};

const ref = { reviewId: 'rev-1', revision: 'r2', digest: 'd-abc' };
const pending = [{ file: 'src/a.mjs', line: 3, body: 'note' }];

test('synced drafts validate wiring and delegate reads to the local store', async () => {
  const transport = okTransport();
  for (const bad of [
    () => createSyncedReviewDrafts(null),
    () => createSyncedReviewDrafts({ transport }),
    () => createSyncedReviewDrafts({ storage: memoryStorage() }),
    () => createSyncedReviewDrafts({ storage: memoryStorage(), transport: null }),
    () => createSyncedReviewDrafts({ storage: memoryStorage(), transport: { request: null } }),
    () => createSyncedReviewDrafts({ storage: memoryStorage(), transport, onError: 'nope' }),
    () => createSyncedReviewDrafts({ storage: memoryStorage(), transport, journal: 'nope' }),
    () => createSyncedReviewDrafts({ storage: memoryStorage(), transport, journal: { getItem: null } }),
    () => createSyncedReviewDrafts({
      storage: memoryStorage(), transport, journal: { getItem() {}, setItem() {} },
    }),
  ]) assert.throws(bad, (err: unknown) => {
    const code = (err as { code?: unknown } | null)?.code;
    return code === PLAYGROUND_ERRORS.VIEW || code === PLAYGROUND_ERRORS.CONFIG;
  });

  const storage = memoryStorage();
  const sync = createSyncedReviewDrafts({ storage, transport });
  sync.save({ ...ref, draft: 'main' });
  sync.saveReply({ ...ref, threadId: 'th-1', draft: 'reply' });
  sync.saveThread({ ...ref, file: 'src/a.mjs', line: 3, draft: 'thread' });
  sync.savePending({ ...ref, items: pending });
  sync.saveNote({ ...ref, draft: 'decision note' });
  assert.equal(sync.load(ref), 'main');
  assert.equal(sync.loadReply(ref, 'th-1'), 'reply');
  assert.equal(sync.loadThread(ref, 'src/a.mjs', 3), 'thread');
  assert.deepEqual(sync.loadPending(ref), pending);
  assert.equal(sync.loadNote(ref), 'decision note');
  assert.equal(Object.isFrozen(sync), true);
  await sync.idle();
  assert.equal(transport.calls.length, 5);
  for (const call of transport.calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.path, DRAFT_SYNC_PATH);
    assert.equal(callBody(call).op, 'set');
  }
});

test('synced drafts mirror every save and discard in order with the serialized local value', async () => {
  const transport = okTransport();
  const storage = memoryStorage();
  const sync = createSyncedReviewDrafts({ storage, transport });

  const draft = { ...ref, draft: 'hello' };
  const reply = { ...ref, threadId: 'th-1', draft: 'reply' };
  const thread = { ...ref, file: 'src/a.mjs', line: 3, draft: 'inline' };
  sync.save(draft);
  sync.discard(ref);
  sync.saveReply(reply);
  sync.discardReply(ref, 'th-1');
  sync.saveThread(thread);
  sync.discardThread(ref, 'src/a.mjs', 3);
  sync.savePending({ ...ref, items: pending });
  sync.savePending({ ...ref, items: [] });
  sync.discardPending(ref);
  sync.saveNote({ ...ref, draft: 'reason' });
  sync.discardNote(ref);
  await sync.idle();

  const expected = [
    ['set', draftKey(ref), JSON.stringify({ version: 1, ...ref, draft: 'hello' })],
    ['delete', draftKey(ref), null],
    ['set', replyDraftKey(ref, 'th-1'), JSON.stringify({ version: 1, ...ref, threadId: 'th-1', draft: 'reply' })],
    ['delete', replyDraftKey(ref, 'th-1'), null],
    ['set', threadDraftKey(ref, 'src/a.mjs', 3), JSON.stringify({
      version: 1, ...ref, file: 'src/a.mjs', line: 3, draft: 'inline',
    })],
    ['delete', threadDraftKey(ref, 'src/a.mjs', 3), null],
    ['set', pendingDraftKey(ref), JSON.stringify({ version: 1, ...ref, items: pending })],
    ['delete', pendingDraftKey(ref), null],
    ['delete', pendingDraftKey(ref), null],
    ['set', noteDraftKey(ref), JSON.stringify({ version: 1, ...ref, draft: 'reason' })],
    ['delete', noteDraftKey(ref), null],
  ];
  assert.deepEqual(transport.calls.map((call) => {
    const body = callBody(call);
    return [body.op, body.key, body.value ?? null];
  }), expected);
  assert.deepEqual(Object.keys(storage.map), []);
});

test('synced drafts report serial push failures without stalling the queue', async () => {
  let mode = 'fail';
  const transport: { calls: TransportRequest[]; request: (options: TransportRequest) => Promise<unknown> } = {
    calls: [],
    async request(options: TransportRequest) {
      transport.calls.push(options);
      if (mode === 'fail') {
        mode = 'throw-reporter';
        throw Object.assign(new Error('boom'), { code: PLAYGROUND_ERRORS.NETWORK });
      }
      return {};
    },
  };
  const reporter: unknown[] = [];
  const sync = createSyncedReviewDrafts({
    storage: memoryStorage(),
    transport,
    onError: (error: unknown) => {
      reporter.push((error as { code?: unknown }).code);
      if (mode === 'throw-reporter') throw new Error('reporter failed');
    },
  });
  sync.save({ ...ref, draft: 'first' });
  sync.save({ ...ref, draft: 'second' });
  await sync.idle();
  assert.deepEqual(reporter, [PLAYGROUND_ERRORS.NETWORK]);
  assert.equal(transport.calls.length, 2);
  assert.equal(String(callBody(transport.calls[1]!).value).includes('second'), true);

  // Without a reporter the failure still resolves the queue.
  mode = 'fail';
  const quiet = createSyncedReviewDrafts({ storage: memoryStorage(), transport });
  quiet.save({ ...ref, draft: 'quiet' });
  await quiet.idle();
  assert.equal(transport.calls.length, 3);
});

test('synced drafts skip mirroring when the local read fails and delete when it is absent', async () => {
  const throwing = okTransport();
  const hidden = memoryStorage({ failGet: true });
  const skipped = createSyncedReviewDrafts({ storage: hidden, transport: throwing });
  skipped.save({ ...ref, draft: 'unreadable' });
  await skipped.idle();
  assert.equal(throwing.calls.length, 0);

  const absent = okTransport();
  const invisible = memoryStorage({ hideGet: true });
  const gone = createSyncedReviewDrafts({ storage: invisible, transport: absent });
  gone.save({ ...ref, draft: 'invisible' });
  await gone.idle();
  assert.deepEqual(absent.calls.map((call) => callBody(call)), [{ op: 'delete', key: draftKey(ref) }]);
});

test('synced drafts pull the server entries over local storage and validate the response', async () => {
  const storage = memoryStorage();
  const serverValue = JSON.stringify({ version: 1, ...ref, draft: 'from another session' });
  const transport = okTransport(() => ({
    revision: 1, entries: { [draftKey(ref)]: serverValue }, tombstones: {},
  }));
  const sync = createSyncedReviewDrafts({ storage, transport });
  sync.save({ ...ref, draft: 'stale local' });
  await sync.idle();
  transport.calls.length = 0;
  assert.equal(await sync.pull(), 1);
  assert.deepEqual(transport.calls, [{
    method: 'POST', path: DRAFT_SYNC_PATH, body: { op: 'list' },
  }]);
  assert.equal(sync.load(ref), 'from another session');
  assert.equal(storage.getItem(draftKey(ref)), serverValue);

  // An empty snapshot is a successful pull that changes nothing.
  const empty = okTransport(() => ({ revision: 0, entries: {}, tombstones: {} }));
  assert.equal(await createSyncedReviewDrafts({ storage: memoryStorage(), transport: empty }).pull(), 0);

  // A tombstone removes a stale local copy written by this profile, and a
  // local-only key that the server never saw stays untouched.
  const localOnly = draftKey({ ...ref, revision: 'r3' });
  const stale = memoryStorage();
  stale.setItem(draftKey(ref), serverValue);
  stale.setItem(localOnly, 'keep me');
  const removed = createSyncedReviewDrafts({
    storage: stale,
    transport: okTransport(() => ({
      revision: 2, entries: {}, tombstones: { [draftKey(ref)]: 2 },
    })),
  });
  assert.equal(await removed.pull(), 1);
  assert.equal(stale.getItem(draftKey(ref)), null);
  assert.equal(stale.getItem(localOnly), 'keep me');

  // Both live entries and tombstones count toward the applied total.
  const mixedStorage = memoryStorage();
  mixedStorage.setItem(draftKey(ref), serverValue);
  const mixed = createSyncedReviewDrafts({
    storage: mixedStorage,
    transport: okTransport(() => ({
      revision: 3,
      entries: { [replyDraftKey(ref, 'th-1')]: 'reply text' },
      tombstones: { [draftKey(ref)]: 2 },
    })),
  });
  assert.equal(await mixed.pull(), 2);
  assert.equal(mixedStorage.getItem(draftKey(ref)), null);
  assert.equal(mixedStorage.getItem(replyDraftKey(ref, 'th-1')), 'reply text');

  for (const bad of [
    () => okTransport(() => null),
    () => okTransport(() => ({ entries: [] })),
    () => okTransport(() => ({ revision: 0, entries: {}, tombstones: [] })),
    () => okTransport(() => ({ entries: {}, tombstones: {} })),
    () => okTransport(() => ({ revision: -1, entries: {}, tombstones: {} })),
    () => okTransport(() => ({ revision: 1.5, entries: {}, tombstones: {} })),
    () => okTransport(() => ({ revision: 0, entries: { 'not-a-draft-key': 'x' }, tombstones: {} })),
    () => okTransport(() => ({
      revision: 0,
      entries: { [`operon.review.draft.${'k'.repeat(DRAFT_SYNC_KEY_MAX)}`]: 'x' },
      tombstones: {},
    })),
    () => okTransport(() => ({ revision: 1, entries: { [draftKey(ref)]: 5 }, tombstones: {} })),
    () => okTransport(() => ({
      revision: 1,
      entries: { [draftKey(ref)]: 'x'.repeat(DRAFT_SYNC_VALUE_MAX + 1) },
      tombstones: {},
    })),
    () => okTransport(() => ({ revision: 1, entries: {}, tombstones: { 'not-a-draft-key': 1 } })),
    () => okTransport(() => ({ revision: 1, entries: {}, tombstones: { [draftKey(ref)]: 0 } })),
    () => okTransport(() => ({ revision: 1, entries: {}, tombstones: { [draftKey(ref)]: 1.5 } })),
    () => okTransport(() => ({ revision: 1, entries: {}, tombstones: { [draftKey(ref)]: 2 } })),
    () => okTransport(() => ({
      revision: 1,
      entries: { [draftKey(ref)]: 'v' },
      tombstones: { [draftKey(ref)]: 1 },
    })),
  ]) {
    const broken = createSyncedReviewDrafts({ storage: memoryStorage(), transport: bad() });
    await assert.rejects(broken.pull(), isCode(PLAYGROUND_ERRORS.RESPONSE));
  }

  // A malformed snapshot is rejected before any local entry changes.
  const untouched = memoryStorage();
  untouched.setItem(draftKey(ref), 'original');
  const partial = createSyncedReviewDrafts({
    storage: untouched,
    transport: okTransport(() => ({
      revision: 2,
      entries: { [draftKey(ref)]: 'would overwrite', 'bad key': 'x' },
      tombstones: {},
    })),
  });
  await assert.rejects(partial.pull(), isCode(PLAYGROUND_ERRORS.RESPONSE));
  assert.equal(untouched.getItem(draftKey(ref)), 'original');

  const denied = createSyncedReviewDrafts({
    storage: memoryStorage({ failSet: true }),
    transport: okTransport(() => ({
      revision: 1, entries: { [draftKey(ref)]: serverValue }, tombstones: {},
    })),
  });
  await assert.rejects(denied.pull(), isCode(PLAYGROUND_ERRORS.VIEW));

  const deniedRemove = createSyncedReviewDrafts({
    storage: memoryStorage({ failRemove: true }),
    transport: okTransport(() => ({
      revision: 1, entries: {}, tombstones: { [draftKey(ref)]: 1 },
    })),
  });
  await assert.rejects(deniedRemove.pull(), isCode(PLAYGROUND_ERRORS.VIEW));

  const refused = createSyncedReviewDrafts({
    storage: memoryStorage(),
    transport: okTransport(() => { throw Object.assign(new Error('no'), { code: PLAYGROUND_ERRORS.PROBLEM }); }),
  });
  await assert.rejects(refused.pull(), isCode(PLAYGROUND_ERRORS.PROBLEM));
});

test('synced drafts keep an unacknowledged save local across a reload and repair the server', async () => {
  const storage = memoryStorage();
  const journal = memoryStorage();
  const stale = JSON.stringify({ version: 1, ...ref, draft: 'older server copy' });
  const calls: TransportRequest[] = [];
  let offline = true;
  const transport: { calls: TransportRequest[]; request: (options: TransportRequest) => Promise<unknown> } = {
    calls,
    async request(options: TransportRequest) {
      calls.push(options);
      if (callBody(options).op === 'list') {
        return { revision: 1, entries: { [draftKey(ref)]: stale }, tombstones: {} };
      }
      if (offline) throw Object.assign(new Error('offline'), { code: PLAYGROUND_ERRORS.NETWORK });
      return { stored: true, key: callBody(options).key };
    },
  };
  const reported: unknown[] = [];
  const first = createSyncedReviewDrafts({
    storage,
    transport,
    journal,
    onError: (error: unknown) => reported.push((error as { code?: unknown }).code),
  });
  first.save({ ...ref, draft: 'newer local copy' });
  await first.idle();
  assert.deepEqual(reported, [PLAYGROUND_ERRORS.NETWORK]);
  assert.equal(JSON.parse(storage.getItem(draftKey(ref)) as string).draft, 'newer local copy');

  // A reload constructs a fresh sync over the same profile storage and
  // journal. The server still holds the older copy; the local write wins and
  // is mirrored again instead of being overwritten by the stale snapshot.
  offline = false;
  calls.length = 0;
  const second = createSyncedReviewDrafts({ storage, transport, journal });
  assert.equal(await second.pull(), 0);
  assert.equal(second.load(ref), 'newer local copy');
  await second.idle();
  assert.deepEqual(calls.map((call) => callBody(call).op), ['list', 'set']);
  assert.equal(JSON.parse(String(callBody(calls[1]!).value)).draft, 'newer local copy');
  assert.equal(journal.map.size, 0);

  // Once the repair is acknowledged the key is clean, so a newer server copy
  // wins on the next pull.
  const newer = JSON.stringify({ version: 1, ...ref, draft: 'server moved on' });
  const third = createSyncedReviewDrafts({
    storage,
    transport: okTransport(() => ({ revision: 2, entries: { [draftKey(ref)]: newer }, tombstones: {} })),
    journal,
  });
  assert.equal(await third.pull(), 1);
  assert.equal(third.load(ref), 'server moved on');
});

test('synced drafts keep a failed delete local and repair it instead of resurrecting a server copy', async () => {
  const storage = memoryStorage();
  const journal = memoryStorage();
  storage.setItem(draftKey(ref), JSON.stringify({ version: 1, ...ref, draft: 'old local' }));
  const calls: TransportRequest[] = [];
  let offline = true;
  const transport: { calls: TransportRequest[]; request: (options: TransportRequest) => Promise<unknown> } = {
    calls,
    async request(options: TransportRequest) {
      calls.push(options);
      if (callBody(options).op === 'list') {
        return {
          revision: 4,
          entries: { [draftKey(ref)]: JSON.stringify({ version: 1, ...ref, draft: 'old server' }) },
          tombstones: {},
        };
      }
      if (offline) throw Object.assign(new Error('offline'), { code: PLAYGROUND_ERRORS.NETWORK });
      return { deleted: true, key: callBody(options).key };
    },
  };
  const first = createSyncedReviewDrafts({ storage, transport, journal, onError: () => {} });
  first.discard(ref);
  await first.idle();
  assert.equal(storage.getItem(draftKey(ref)), null);

  offline = false;
  calls.length = 0;
  const second = createSyncedReviewDrafts({ storage, transport, journal });
  assert.equal(await second.pull(), 0);
  assert.equal(second.load(ref), null);
  assert.equal(storage.getItem(draftKey(ref)), null);
  await second.idle();
  assert.deepEqual(calls.map((call) => callBody(call).op), ['list', 'delete']);
});

test('synced drafts skip a server tombstone for an unacknowledged local save', async () => {
  const storage = memoryStorage();
  const journal = memoryStorage();
  let offline = true;
  const transport: { calls: TransportRequest[]; request: (options: TransportRequest) => Promise<unknown> } = {
    calls: [],
    async request(options: TransportRequest) {
      transport.calls.push(options);
      if (callBody(options).op === 'list') {
        return { revision: 5, entries: {}, tombstones: { [draftKey(ref)]: 5 } };
      }
      if (offline) throw Object.assign(new Error('offline'), { code: PLAYGROUND_ERRORS.NETWORK });
      return { stored: true };
    },
  };
  const first = createSyncedReviewDrafts({ storage, transport, journal });
  first.save({ ...ref, draft: 'keep local' });
  await first.idle();
  assert.ok(storage.getItem(draftKey(ref)) !== null);

  offline = false;
  transport.calls.length = 0;
  const second = createSyncedReviewDrafts({ storage, transport, journal });
  assert.equal(await second.pull(), 0);
  assert.equal(second.load(ref), 'keep local');
  await second.idle();
  assert.deepEqual(transport.calls.map((call) => callBody(call).op), ['list', 'set']);
  assert.equal(JSON.parse(String(callBody(transport.calls[1]!).value)).draft, 'keep local');
});

test('synced drafts drain pending mirrors before pulling the server snapshot', async () => {
  const storage = memoryStorage();
  const journal = memoryStorage();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const calls: TransportRequest[] = [];
  const transport: { calls: TransportRequest[]; request: (options: TransportRequest) => Promise<unknown> } = {
    calls,
    async request(options: TransportRequest) {
      calls.push(options);
      if (callBody(options).op === 'set') await gate;
      if (callBody(options).op === 'list') {
        return {
          revision: 2,
          entries: { [draftKey(ref)]: JSON.stringify({ version: 1, ...ref, draft: 'from server' }) },
          tombstones: {},
        };
      }
      return { stored: true };
    },
  };
  const sync = createSyncedReviewDrafts({ storage, transport, journal });
  sync.save({ ...ref, draft: 'local edit' });
  const pulled = sync.pull();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls.map((call) => callBody(call).op), ['set']);
  release();
  assert.equal(await pulled, 1);
  assert.equal(sync.load(ref), 'from server');
});

test('synced drafts tolerate a denied or corrupt journal while protecting dirty keys in memory', async () => {
  const denied = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
    removeItem() { throw new Error('denied'); },
  };
  const storage = memoryStorage();
  const stale = JSON.stringify({ version: 1, ...ref, draft: 'old server' });
  let offline = true;
  const calls: TransportRequest[] = [];
  const transport: { calls: TransportRequest[]; request: (options: TransportRequest) => Promise<unknown> } = {
    calls,
    async request(options: TransportRequest) {
      calls.push(options);
      if (callBody(options).op === 'list') {
        return { revision: 1, entries: { [draftKey(ref)]: stale }, tombstones: {} };
      }
      if (offline) throw Object.assign(new Error('offline'), { code: PLAYGROUND_ERRORS.NETWORK });
      return { stored: true };
    },
  };
  const sync = createSyncedReviewDrafts({ storage, transport, journal: denied });
  sync.save({ ...ref, draft: 'local survives' });
  await sync.idle();
  offline = false;
  calls.length = 0;
  assert.equal(await sync.pull(), 0);
  assert.equal(sync.load(ref), 'local survives');
  await sync.idle();
  assert.deepEqual(calls.map((call) => callBody(call).op), ['list', 'set']);

  const malformed: DraftStorage & { value: string | null } = {
    value: '{not json',
    getItem() { return this.value; },
    setItem(_key: string, value: string) { this.value = value; },
    removeItem() { this.value = null; },
  };
  const serverValue = JSON.stringify({ version: 1, ...ref, draft: 'server copy' });
  const freshStorage = memoryStorage();
  const fresh = createSyncedReviewDrafts({
    storage: freshStorage,
    transport: okTransport(() => ({
      revision: 1, entries: { [draftKey(ref)]: serverValue }, tombstones: {},
    })),
    journal: malformed,
  });
  assert.equal(await fresh.pull(), 1);
  assert.equal(freshStorage.getItem(draftKey(ref)), serverValue);

  const notAList: DraftStorage & { value: string | null } = {
    value: '{"dirty":true}',
    getItem() { return this.value; },
    setItem(_key: string, value: string) { this.value = value; },
    removeItem() { this.value = null; },
  };
  const ignored = createSyncedReviewDrafts({
    storage: memoryStorage(),
    transport: okTransport(() => ({ revision: 0, entries: {}, tombstones: {} })),
    journal: notAList,
  });
  assert.equal(await ignored.pull(), 0);

  const invalidEntries: DraftStorage & { value: string | null } = {
    value: JSON.stringify(['not-a-draft-key', 7]),
    getItem() { return this.value; },
    setItem(_key: string, value: string) { this.value = value; },
    removeItem() { this.value = null; },
  };
  const clean = createSyncedReviewDrafts({
    storage: memoryStorage(),
    transport: okTransport(() => ({ revision: 1, entries: {}, tombstones: {} })),
    journal: invalidEntries,
  });
  assert.equal(await clean.pull(), 0);
  clean.save({ ...ref, draft: 'written' });
  assert.equal((JSON.parse(invalidEntries.value as string) as unknown[])[0], draftKey(ref));
  await clean.idle();
  assert.equal(invalidEntries.value, null);
});
