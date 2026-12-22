import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLUSTER_ERRORS, FENCING_TOKEN_HEADER, createCluster, createClusterFence,
  parseClusterFencingToken,
} from '../dist/index.js';
import type { ClusterOptions, ClusterResponse } from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;
const detailsOf = (err: unknown): Record<string, unknown> =>
  (err as { details?: Record<string, unknown> }).details ?? {};
const bodyOf = (response: ClusterResponse): Record<string, unknown> =>
  response.body as Record<string, unknown>;
const token = { authorization: 'Bearer ok' };
const verify = async (value: string) => {
  if (value !== 'ok') throw new Error('bad token');
  return { sub: 'u1', tenant: 'acme', scopes: ['read', 'admin'] };
};
const isCode = (code: string) => (err: unknown): boolean => codeOf(err) === code;

test('draft tokens parse from canonical strings and {term,index} objects', () => {
  assert.deepEqual(parseClusterFencingToken('3/10'), { term: 3, index: 10 });
  assert.deepEqual(parseClusterFencingToken({ term: 3, index: 10 }), { term: 3, index: 10 });
  for (const bad of ['x', '3/4/5', '03/1', '1/2 ', '', null, 7, [], { term: 1 }]) {
    assert.throws(() => parseClusterFencingToken(bad), isCode(CLUSTER_ERRORS.REQUEST_INVALID));
  }
  for (const bad of [{ term: -1, index: 0 }, { term: 1.5, index: 0 }, { term: 1, index: -2 }]) {
    assert.throws(() => parseClusterFencingToken(bad), isCode(CLUSTER_ERRORS.REQUEST_INVALID));
  }
});

test('createClusterFence validates options and seeds the highest accepted token', () => {
  assert.throws(() => createClusterFence(asValue(null)), isCode(CLUSTER_ERRORS.CONFIG));
  assert.throws(() => createClusterFence(asValue({ requireToken: 'yes' })), isCode(CLUSTER_ERRORS.CONFIG));
  assert.throws(() => createClusterFence({ initial: 'bad' }), isCode(CLUSTER_ERRORS.CONFIG));
  assert.throws(() => createClusterFence({ initial: { term: -1, index: 0 } }), isCode(CLUSTER_ERRORS.CONFIG));
  assert.throws(() => createClusterFence(asValue({ initial: {} })), isCode(CLUSTER_ERRORS.CONFIG));
  assert.equal(createClusterFence({ initial: undefined }).highest(), null);
  assert.deepEqual(createClusterFence({ initial: '2/5' }).highest(), { term: 2, index: 5 });
  assert.deepEqual(createClusterFence({ initial: { term: 4, index: 1 } }).highest(), { term: 4, index: 1 });
});

test('the fence is fail-closed on missing tokens, admits retries and refuses stale tokens', () => {
  const strict = createClusterFence();
  assert.throws(() => strict.admit(undefined, 'ctx'), (err) => codeOf(err) === 'E_NOT_LEADER'
    && detailsOf(err).reason === 'missing-token' && detailsOf(err).highest === null);
  assert.throws(() => strict.admit('', 'ctx'), isCode('E_NOT_LEADER'));
  assert.throws(() => strict.admit(null, 'ctx'), isCode('E_NOT_LEADER'));

  const seeded = createClusterFence({ initial: '2/3' });
  assert.throws(() => seeded.admit(null, 'ctx'), isCode('E_NOT_LEADER'));
  assert.deepEqual(seeded.admit('2/3', 'ctx'), {
    admitted: true, token: { term: 2, index: 3 }, highest: { term: 2, index: 3 },
  });
  assert.deepEqual(seeded.admit({ term: 3, index: 0 }, 'ctx').highest, { term: 3, index: 0 });
  assert.throws(() => seeded.admit('2/99', 'ctx'), (err) => codeOf(err) === 'E_NOT_LEADER'
    && detailsOf(err).reason === 'stale-token'
    && (detailsOf(err).highest as { term: number }).term === 3);
  assert.throws(() => seeded.admit('nope', 'ctx'), isCode(CLUSTER_ERRORS.REQUEST_INVALID));
  assert.throws(() => seeded.admit({ term: 1 }, 'ctx'), isCode(CLUSTER_ERRORS.REQUEST_INVALID));

  const optional = createClusterFence({ requireToken: false });
  assert.deepEqual(optional.admit(undefined, 'ctx'), { admitted: true, token: null, highest: null });
  assert.equal(optional.highest(), null);
  assert.deepEqual(optional.admit('1/2', 'ctx').token, { term: 1, index: 2 });
  assert.deepEqual(optional.admit('1/2', 'ctx').highest, { term: 1, index: 2 });
  assert.throws(() => optional.admit({ term: 1, index: 1 }, 'ctx'), isCode('E_NOT_LEADER'));
});

test('createCluster validates the fence option and guards writes only', async () => {
  assert.throws(() => createCluster(asValue<ClusterOptions>({ ports: {}, verify, fence: null })), isCode(CLUSTER_ERRORS.CONFIG));
  assert.throws(() => createCluster(asValue<ClusterOptions>({ ports: {}, verify, fence: {} })), isCode(CLUSTER_ERRORS.CONFIG));
  let calls = 0;
  const cluster = createCluster({
    ports: {
      workflows: { createRun: () => { calls += 1; return { ok: true }; }, getRun: () => ({ ok: true }) },
    },
    verify,
  });
  const write = (header?: string) => cluster.handle({
    method: 'POST',
    path: '/workflows/ns/name/ref/runs',
    headers: { ...token, 'Idempotency-Key': `k-${calls}-${header ?? ''}`, ...(header === undefined ? {} : { [FENCING_TOKEN_HEADER]: header }) },
    body: { expectedLsn: 0 },
  });
  assert.equal((await write('1/0')).status, 200);
  const stale = await write('0/9');
  assert.equal(stale.status, 409);
  assert.equal(bodyOf(stale).code, 'E_NOT_LEADER');
  assert.equal(bodyOf(stale).retryable, false);
  assert.equal(calls, 1);
  const malformed = await write('bad');
  assert.equal(malformed.status, 400);
  assert.equal(bodyOf(malformed).code, CLUSTER_ERRORS.REQUEST_INVALID);
  const read = await cluster.handle({
    method: 'GET',
    path: '/workflows/runs/r-1',
    headers: { ...token, [FENCING_TOKEN_HEADER]: '0/0' },
  });
  assert.equal(read.status, 200);
  assert.equal(calls, 1);
});

test('a strict fence refuses tokenless writes before idempotency or the port runs', async () => {
  let calls = 0;
  const cluster = createCluster({
    ports: { workflows: { createRun: () => { calls += 1; return { ok: true }; } } },
    verify,
    fence: createClusterFence({ requireToken: true, initial: '1/0' }),
  });
  const response = await cluster.handle({
    method: 'POST',
    path: '/workflows/ns/name/ref/runs',
    headers: { ...token, 'Idempotency-Key': 'k-1' },
    body: {},
  });
  assert.equal(response.status, 409);
  assert.equal(bodyOf(response).code, 'E_NOT_LEADER');
  assert.equal(calls, 0);
  const admitted = await cluster.handle({
    method: 'POST',
    path: '/workflows/ns/name/ref/runs',
    headers: { ...token, 'Idempotency-Key': 'k-2', [FENCING_TOKEN_HEADER]: '2/0' },
    body: {},
  });
  assert.equal(admitted.status, 200);
  assert.equal(calls, 1);
});
