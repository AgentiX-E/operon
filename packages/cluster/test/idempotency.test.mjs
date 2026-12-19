import test from 'node:test';
import assert from 'node:assert/strict';
import { CLUSTER_ERRORS, createIdempotencyStore } from '../src/index.mjs';

test('idempotency store replays a completed key and refuses a different payload under the same key', () => {
  let clock = 0;
  const store = createIdempotencyStore({ ttl: 10, now: () => clock });
  assert.throws(() => store.enter({ key: '', digest: 'd' }), (err) => err.code === CLUSTER_ERRORS.IDEMPOTENCY_REQUIRED);
  assert.throws(() => store.enter({ key: 'k', digest: '' }), (err) => err.code === CLUSTER_ERRORS.IDEMPOTENCY_REQUIRED);

  const first = store.enter({ key: 'k1', digest: 'd1' });
  assert.deepEqual(first, { replay: null, entered: true });
  assert.equal(store.size, 1);
  assert.throws(() => store.enter({ key: 'k1', digest: 'd1' }),
    (err) => err.code === CLUSTER_ERRORS.IDEMPOTENCY_INFLIGHT && err.details.key === 'k1');
  const stored = { status: 200, body: { ok: true } };
  assert.equal(store.complete('k1', stored), stored);
  assert.deepEqual(store.enter({ key: 'k1', digest: 'd1' }), { replay: stored, entered: false });
  assert.throws(() => store.enter({ key: 'k1', digest: 'd2' }),
    (err) => err.code === CLUSTER_ERRORS.IDEMPOTENCY_CONFLICT);
  assert.throws(() => store.complete('missing', stored), (err) => err.code === CLUSTER_ERRORS.CONFIG);
  assert.throws(() => store.complete('k1', stored), (err) => err.code === CLUSTER_ERRORS.CONFIG);
});

test('idempotency entries expire on the injected clock and abort only removes a pending entry', () => {
  let clock = 100;
  const store = createIdempotencyStore({ ttl: 5, now: () => clock });
  store.enter({ key: 'pending', digest: 'd' });
  assert.equal(store.abort('pending'), true);
  assert.equal(store.abort('pending'), false);
  assert.equal(store.abort('missing'), false);
  store.enter({ key: 'done', digest: 'd' });
  store.complete('done', { status: 200 });
  assert.equal(store.abort('done'), false);

  store.enter({ key: 'fresh', digest: 'd' });
  clock = 106;
  assert.equal(store.size, 2);
  assert.deepEqual(store.enter({ key: 'fresh', digest: 'other' }), { replay: null, entered: true });
  assert.throws(() => createIdempotencyStore({ ttl: 0 }), (err) => err.code === CLUSTER_ERRORS.CONFIG);
  assert.throws(() => createIdempotencyStore({ now: 7 }), (err) => err.code === CLUSTER_ERRORS.CONFIG);
});
