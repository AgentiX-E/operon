import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSyncedReviewDrafts,
  DRAFT_SYNC_PATH,
  DRAFT_SYNC_KEY_MAX,
  DRAFT_SYNC_VALUE_MAX,
  draftKey,
  replyDraftKey,
  threadDraftKey,
  pendingDraftKey,
  PLAYGROUND_ERRORS,
} from '../src/index.mjs';

const isCode = (code) => (err) => {
  assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
  return true;
};

function memoryStorage({ failGet = false, failSet = false, failRemove = false, hideGet = false } = {}) {
  const map = new Map();
  return {
    map,
    getItem(key) {
      if (failGet) throw new Error('storage denied read');
      if (hideGet) return undefined;
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      if (failSet) throw new Error('storage denied write');
      map.set(key, value);
    },
    removeItem(key) {
      if (failRemove) throw new Error('storage denied removal');
      map.delete(key);
    },
  };
}

const okTransport = (handler = () => ({})) => {
  const calls = [];
  return {
    calls,
    request: async (options) => {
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
  ]) assert.throws(bad, (err) => err?.code === PLAYGROUND_ERRORS.VIEW || err?.code === PLAYGROUND_ERRORS.CONFIG);

  const storage = memoryStorage();
  const sync = createSyncedReviewDrafts({ storage, transport });
  sync.save({ ...ref, draft: 'main' });
  sync.saveReply({ ...ref, threadId: 'th-1', draft: 'reply' });
  sync.saveThread({ ...ref, file: 'src/a.mjs', line: 3, draft: 'thread' });
  sync.savePending({ ...ref, items: pending });
  assert.equal(sync.load(ref), 'main');
  assert.equal(sync.loadReply(ref, 'th-1'), 'reply');
  assert.equal(sync.loadThread(ref, 'src/a.mjs', 3), 'thread');
  assert.deepEqual(sync.loadPending(ref), pending);
  assert.equal(Object.isFrozen(sync), true);
  await sync.idle();
  assert.equal(transport.calls.length, 4);
  for (const call of transport.calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.path, DRAFT_SYNC_PATH);
    assert.equal(call.body.op, 'set');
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
  ];
  assert.deepEqual(transport.calls.map((call) => [call.body.op, call.body.key, call.body.value ?? null]), expected);
  assert.deepEqual(Object.keys(storage.map), []);
});

test('synced drafts report serial push failures without stalling the queue', async () => {
  const seen = [];
  let mode = 'fail';
  const transport = {
    calls: [],
    async request(options) {
      this.calls.push(options);
      if (mode === 'fail') {
        mode = 'throw-reporter';
        throw Object.assign(new Error('boom'), { code: PLAYGROUND_ERRORS.NETWORK });
      }
      return {};
    },
  };
  const reporter = [];
  const sync = createSyncedReviewDrafts({
    storage: memoryStorage(),
    transport,
    onError: (error) => {
      reporter.push(error.code);
      if (mode === 'throw-reporter') throw new Error('reporter failed');
    },
  });
  sync.save({ ...ref, draft: 'first' });
  sync.save({ ...ref, draft: 'second' });
  await sync.idle();
  assert.deepEqual(reporter, [PLAYGROUND_ERRORS.NETWORK]);
  assert.equal(transport.calls.length, 2);
  assert.equal(transport.calls[1].body.value.includes('second'), true);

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
  assert.deepEqual(absent.calls.map((call) => call.body), [{ op: 'delete', key: draftKey(ref) }]);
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
