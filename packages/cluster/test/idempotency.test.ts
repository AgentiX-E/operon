import test from 'node:test';
import assert from 'node:assert/strict';
import { CLUSTER_ERRORS, createIdempotencyStore } from '../dist/index.js';
import type { IdempotencyStoreOptions, StoredReply } from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;

test('idempotency store replays a completed key and refuses a different payload under the same key', () => {
  let clock = 0;
  const store = createIdempotencyStore({ ttl: 10, now: () => clock });
  assert.throws(() => store.enter({ key: '', digest: 'd' }), (err) => codeOf(err) === CLUSTER_ERRORS.IDEMPOTENCY_REQUIRED);
  assert.throws(() => store.enter({ key: 'k', digest: '' }), (err) => codeOf(err) === CLUSTER_ERRORS.IDEMPOTENCY_REQUIRED);

  const first = store.enter({ key: 'k1', digest: 'd1' });
  assert.deepEqual(first, { replay: null, entered: true });
  assert.equal(store.size, 1);
  assert.throws(() => store.enter({ key: 'k1', digest: 'd1' }),
    (err) => codeOf(err) === CLUSTER_ERRORS.IDEMPOTENCY_INFLIGHT
      && (err as { details: { key: string } }).details.key === 'k1');
  const stored = asValue<StoredReply>({ status: 200, body: { ok: true } });
  assert.equal(store.complete('k1', stored), stored);
  assert.deepEqual(store.enter({ key: 'k1', digest: 'd1' }), { replay: stored, entered: false });
  assert.throws(() => store.enter({ key: 'k1', digest: 'd2' }),
    (err) => codeOf(err) === CLUSTER_ERRORS.IDEMPOTENCY_CONFLICT);
  assert.throws(() => store.complete('missing', stored), (err) => codeOf(err) === CLUSTER_ERRORS.CONFIG);
  assert.throws(() => store.complete('k1', stored), (err) => codeOf(err) === CLUSTER_ERRORS.CONFIG);
});

test('idempotency entries expire on the injected clock and abort only removes a pending entry', () => {
  let clock = 100;
  const store = createIdempotencyStore({ ttl: 5, now: () => clock });
  store.enter({ key: 'pending', digest: 'd' });
  assert.equal(store.abort('pending'), true);
  assert.equal(store.abort('pending'), false);
  assert.equal(store.abort('missing'), false);
  store.enter({ key: 'done', digest: 'd' });
  store.complete('done', asValue<StoredReply>({ status: 200 }));
  assert.equal(store.abort('done'), false);

  store.enter({ key: 'fresh', digest: 'd' });
  clock = 106;
  assert.equal(store.size, 2);
  assert.deepEqual(store.enter({ key: 'fresh', digest: 'other' }), { replay: null, entered: true });
  assert.throws(() => createIdempotencyStore({ ttl: 0 }), (err) => codeOf(err) === CLUSTER_ERRORS.CONFIG);
  assert.throws(() => createIdempotencyStore(asValue<IdempotencyStoreOptions>({ now: 7 })), (err) => codeOf(err) === CLUSTER_ERRORS.CONFIG);
});
