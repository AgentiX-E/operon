import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ClusterError, CLUSTER_ERRORS, PROBLEM_STATUS, PROBLEM_CONTENT_TYPE, RETRYABLE_CODES, problemOf,
  ENVELOPE_KEYS, createEnvelope, isEnvelope, canonical, digestOf,
} from '../dist/index.js';

const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;

test('problem documents use the RFC 9457 shape with a closed status table', () => {
  const err = new ClusterError(CLUSTER_ERRORS.CAS_FORMAT, 'bad lsn', { value: -1 });
  assert.equal(err.name, 'ClusterError');
  assert.equal(err.code, 'E_CLUSTER_CAS_FORMAT');
  assert.deepEqual(err.details, { value: -1 });

  const problem = problemOf(err);
  assert.deepEqual(problem, {
    type: 'about:blank',
    title: 'E_CLUSTER_CAS_FORMAT',
    status: 400,
    code: 'E_CLUSTER_CAS_FORMAT',
    retryable: false,
    engineWriteDelta: 0,
  });
  assert.equal(Object.keys(PROBLEM_STATUS).length, Object.keys(CLUSTER_ERRORS).length);
  assert.equal(PROBLEM_CONTENT_TYPE, 'application/problem+json');
  assert.equal(problemOf(new ClusterError(CLUSTER_ERRORS.IDEMPOTENCY_INFLIGHT, 'busy')).retryable, true);
  assert.equal(RETRYABLE_CODES.has(CLUSTER_ERRORS.IDEMPOTENCY_INFLIGHT), true);
  assert.equal(RETRYABLE_CODES.has(CLUSTER_ERRORS.INTERNAL), false);
});

test('problemOf folds unknown or missing codes into the internal refusal', () => {
  assert.equal(problemOf({ code: 'E_SOMETHING_ELSE' }).code, CLUSTER_ERRORS.INTERNAL);
  assert.equal(problemOf({ code: 'E_SOMETHING_ELSE' }).status, 500);
  assert.equal(problemOf(null).code, CLUSTER_ERRORS.INTERNAL);
  assert.equal(problemOf({ code: '' }).code, CLUSTER_ERRORS.INTERNAL);
});

test('the envelope has exactly five keys and refuses anything else', () => {
  assert.deepEqual(ENVELOPE_KEYS, ['results', 'applied', 'degraded', 'checks', 'explain']);
  const env = createEnvelope({
    results: [{ id: 1 }],
    applied: 7,
    degraded: false,
    checks: { readBarrier: 'applied' },
    explain: { projection: 'runs' },
  });
  assert.deepEqual(env, {
    results: [{ id: 1 }],
    applied: 7,
    degraded: false,
    checks: { readBarrier: 'applied' },
    explain: { projection: 'runs' },
  });
  assert.equal(Object.isFrozen(env), true);
  assert.equal(isEnvelope(env), true);
  assert.equal(isEnvelope({ results: [] }), false);

  const base = { results: [], applied: -1, degraded: false, checks: {}, explain: {} };
  assert.throws(() => createEnvelope(null), (err) => codeOf(err) === CLUSTER_ERRORS.ENVELOPE_INVALID);
  assert.throws(() => createEnvelope([]), (err) => codeOf(err) === CLUSTER_ERRORS.ENVELOPE_INVALID);
  assert.throws(() => createEnvelope({ ...base, extra: 1 }), (err) => codeOf(err) === CLUSTER_ERRORS.ENVELOPE_INVALID);
  const { checks: _checks, ...missing } = base;
  assert.throws(() => createEnvelope(missing), (err) => codeOf(err) === CLUSTER_ERRORS.ENVELOPE_INVALID);
  assert.throws(() => createEnvelope({ ...base, results: 'no' }), (err) => codeOf(err) === CLUSTER_ERRORS.ENVELOPE_INVALID);
  assert.throws(() => createEnvelope({ ...base, applied: 1.5 }), (err) => codeOf(err) === CLUSTER_ERRORS.ENVELOPE_INVALID);
  assert.throws(() => createEnvelope({ ...base, applied: -2 }), (err) => codeOf(err) === CLUSTER_ERRORS.ENVELOPE_INVALID);
  assert.throws(() => createEnvelope({ ...base, degraded: 'no' }), (err) => codeOf(err) === CLUSTER_ERRORS.ENVELOPE_INVALID);
  assert.throws(() => createEnvelope({ ...base, checks: [] }), (err) => codeOf(err) === CLUSTER_ERRORS.ENVELOPE_INVALID);
  assert.throws(() => createEnvelope({ ...base, explain: 'no' }), (err) => codeOf(err) === CLUSTER_ERRORS.ENVELOPE_INVALID);
});

test('canonical JSON sorts keys at every level and digestOf is stable', () => {
  assert.equal(canonical({ b: 1, a: [true, null, { d: 4, c: 3 }] }), '{"a":[true,null,{"c":3,"d":4}],"b":1}');
  assert.equal(canonical('x'), '"x"');
  assert.equal(canonical(7), '7');
  assert.equal(digestOf({ b: 1, a: 2 }), digestOf({ a: 2, b: 1 }));
  assert.notEqual(digestOf({ a: 1 }), digestOf({ a: 2 }));
  assert.match(digestOf({ a: 1 }), /^[0-9a-f]{64}$/);
});

test('sandbox domain refusals cross the port boundary with their codes intact', () => {
  const cases: Array<[string, number]> = [
    ['E_SANDBOX_REQUEST_INVALID', 400],
    ['E_SANDBOX_TIER_NOT_PRODUCTION', 400],
    ['E_SANDBOX_PROVIDER_UNKNOWN', 404],
    ['E_REGISTRY_FROZEN', 409],
    ['E_SANDBOX_CRASH', 502],
    ['E_SANDBOX_UNAVAILABLE', 503],
    ['SB_DISABLED', 503],
  ];
  for (const [code, status] of cases) {
    const problem = problemOf({ code });
    assert.equal(problem.code, code);
    assert.equal(problem.status, status);
    assert.equal(problem.retryable, false);
  }
});
