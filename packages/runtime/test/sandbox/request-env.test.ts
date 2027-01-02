import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RUN_REQUEST_FIELDS, validateRunRequest, SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';

const isRequestInvalid = (err: unknown): boolean =>
  err instanceof SandboxError && err.code === SANDBOX_ERRORS.REQUEST_INVALID;

const KEY = 'ab'.repeat(32);

test('the sandbox request is a closed twelve-field shape with environment last', () => {
  assert.equal(Object.isFrozen(RUN_REQUEST_FIELDS), true);
  assert.deepEqual([...RUN_REQUEST_FIELDS], [
    'opId', 'skillDigest', 'runtime', 'intent', 'capabilities', 'command',
    'stdinBytes', 'mounts', 'limits', 'network', 'closureEpoch', 'environment',
  ]);
  assert.equal(RUN_REQUEST_FIELDS.length, 12);
});

test('a request without an environment normalizes to null and keeps every default', () => {
  const absent = validateRunRequest({ opId: 'op', command: ['echo', 'hi'] });
  assert.equal(absent.environment, null);
  assert.equal(absent.runtime, 'host');
  assert.equal(absent.network, 'none');
  assert.equal(absent.closureEpoch, 0);
  assert.equal(absent.skillDigest, null);
  assert.equal(absent.intent, null);
  assert.equal(absent.stdinBytes, null);
  assert.deepEqual([...(absent.capabilities as string[])], []);
  assert.deepEqual([...(absent.mounts as unknown[])], []);

  const explicitNull = validateRunRequest({ opId: 'op', command: ['true'], environment: null });
  assert.equal(explicitNull.environment, null);
});

test('a valid environment key is kept frozen as the only field', () => {
  const request = validateRunRequest({ opId: 'op', command: ['python', 'x.py'], environment: { key: KEY } });
  assert.deepEqual(request.environment, { key: KEY });
  assert.equal(Object.isFrozen(request.environment), true);
  assert.equal(request.skillDigest, null);
  assert.equal(Object.isFrozen(request), true);
});

test('malformed environment envelopes are refused before any provider runs', () => {
  const bad: unknown[] = [
    'not-an-object',
    ['env'],
    {},
    { key: '' },
    { key: KEY.toUpperCase() },
    { key: KEY.slice(0, 63) },
    { key: `${KEY}0` },
    { key: 42 },
    { key: KEY, cwd: '/tmp' },
    { key: KEY, env: { PATH: '/usr/bin' } },
  ];
  for (const environment of bad) {
    assert.throws(
      () => validateRunRequest({ opId: 'op', command: ['echo'], environment }),
      isRequestInvalid,
      `environment ${JSON.stringify(environment)} must be refused`,
    );
  }
});

test('request-level env and cwd freedom stays refused at the top level', () => {
  for (const field of ['env', 'cwd', 'environmentKey']) {
    assert.throws(
      () => validateRunRequest({ opId: 'op', command: ['echo'], [field]: '/tmp' }),
      isRequestInvalid,
      `${field} must not be a request field`,
    );
  }
});
