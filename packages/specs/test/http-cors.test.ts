import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CORS_CONTRACT, CORS_DEFAULTS, CORS_ERRORS, corsDecision, normalizeCorsPolicy,
} from '../dist/index.js';

const PAGE = 'http://page.test:8080';
const OTHER = 'https://other.test';
const policy = normalizeCorsPolicy({ origins: [PAGE, OTHER] });

test('cors: contract vocabulary is frozen and the policy accepts exact origins only', () => {
  assert.equal(CORS_CONTRACT, 'operon.http.cors/1');
  assert.deepEqual(CORS_DEFAULTS.allowMethods, ['GET', 'POST']);
  assert.deepEqual(CORS_DEFAULTS.allowHeaders, ['content-type', 'x-operon-session']);
  assert.equal(Object.isFrozen(CORS_DEFAULTS), true);
  assert.equal(Object.isFrozen(CORS_DEFAULTS.allowMethods), true);
  assert.equal(Object.isFrozen(CORS_DEFAULTS.allowHeaders), true);
  assert.equal(Object.isFrozen(CORS_ERRORS), true);
  assert.equal(policy?.origins.length, 2);
  assert.equal(Object.isFrozen(policy), true);
  assert.equal(Object.isFrozen(policy?.origins), true);
  assert.equal(normalizeCorsPolicy(undefined), null);
  assert.equal(normalizeCorsPolicy(null), null);
  assert.deepEqual(normalizeCorsPolicy({ origins: ['http://localhost:3000'] })?.origins, ['http://localhost:3000']);
  assert.deepEqual(normalizeCorsPolicy({ origins: ['http://127.0.0.1:5173'] })?.origins, ['http://127.0.0.1:5173']);
});

const configRefusals: Array<[string, unknown]> = [
  ['not an object', 'http://page.test'],
  ['an array', ['http://page.test']],
  ['an unknown key', { origins: [PAGE], allowAll: true }],
  ['missing origins', {}],
  ['origins not an array', { origins: PAGE }],
  ['empty origins', { origins: [] }],
  ['too many origins', { origins: Array.from({ length: 65 }, (_, index) => `http://h${index}.test`) }],
  ['a wildcard', { origins: ['*'] }],
  ['a non-string origin', { origins: [7] }],
  ['an empty origin', { origins: [''] }],
  ['a path', { origins: ['http://page.test/app'] }],
  ['a query', { origins: ['http://page.test?x=1'] }],
  ['credentials', { origins: ['http://user:pass@page.test'] }],
  ['an unsupported scheme', { origins: ['ws://page.test'] }],
  ['an uppercase scheme', { origins: ['HTTP://page.test'] }],
  ['an origin longer than 256 characters', { origins: [`http://${'a'.repeat(250)}.test`] }],
  ['a port above 65535', { origins: ['http://page.test:70000'] }],
  ['a port of zero', { origins: ['http://page.test:0'] }],
  ['a repeated origin', { origins: [PAGE, PAGE] }],
];

for (const [label, value] of configRefusals) {
  test(`cors: a policy with ${label} is refused as a configuration error`, () => {
    assert.throws(() => normalizeCorsPolicy(value), { code: CORS_ERRORS.CONFIG });
  });
}

test('cors: no policy means no decision and no header', () => {
  assert.deepEqual(corsDecision(null, { method: 'POST', origin: PAGE }), { kind: 'none' });
  assert.deepEqual(corsDecision(null, {
    method: 'OPTIONS', origin: PAGE, requestMethod: 'POST', requestHeaders: 'content-type',
  }), { kind: 'none' });
});

test('cors: an allowed simple request names its exact origin and varies on it', () => {
  const decision = corsDecision(policy, { method: 'POST', origin: PAGE });
  assert.equal(decision.kind, 'cors');
  if (decision.kind !== 'cors') return;
  assert.deepEqual(decision.headers, { 'access-control-allow-origin': PAGE, vary: 'Origin' });
  assert.equal(Object.isFrozen(decision.headers), true);
});

test('cors: a missing or unlisted origin on a simple request proceeds without a header', () => {
  assert.deepEqual(corsDecision(policy, { method: 'GET' }), { kind: 'none' });
  assert.deepEqual(corsDecision(policy, { method: 'GET', origin: '   ' }), { kind: 'none' });
  assert.deepEqual(corsDecision(policy, { method: 'GET', origin: 'http://elsewhere.test' }), { kind: 'none' });
  const bareOptions = corsDecision(policy, { method: 'OPTIONS', origin: PAGE });
  assert.equal(bareOptions.kind, 'cors', 'an OPTIONS without a requested method is not a preflight');
});

test('cors: a preflight from an allowed origin for the contract method and headers is granted', () => {
  const decision = corsDecision(policy, {
    method: 'OPTIONS',
    origin: PAGE,
    requestMethod: 'post',
    requestHeaders: 'Content-Type, X-Operon-Session',
  });
  assert.equal(decision.kind, 'preflight');
  if (decision.kind !== 'preflight') return;
  assert.equal(decision.status, 204);
  assert.deepEqual(decision.headers, {
    'access-control-allow-origin': PAGE,
    'access-control-allow-methods': 'GET, POST',
    'access-control-allow-headers': 'content-type, x-operon-session',
    'access-control-max-age': '600',
    vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
  });
  const bare = corsDecision(policy, { method: 'OPTIONS', origin: OTHER, requestMethod: 'get' });
  assert.equal(bare.kind, 'preflight');
});

test('cors: a preflight with a bad method, a bad header or no origin is refused with a code', () => {
  const badMethod = corsDecision(policy, { method: 'OPTIONS', origin: PAGE, requestMethod: 'DELETE' });
  assert.equal(badMethod.kind, 'refuse');
  if (badMethod.kind === 'refuse') {
    assert.equal(badMethod.status, 403);
    assert.equal(badMethod.code, CORS_ERRORS.PREFLIGHT);
    assert.match(badMethod.message, /method DELETE/);
    assert.deepEqual(badMethod.headers, { vary: 'Origin' });
  }
  const badHeader = corsDecision(policy, {
    method: 'OPTIONS', origin: PAGE, requestMethod: 'POST', requestHeaders: 'content-type, authorization',
  });
  assert.equal(badHeader.kind, 'refuse');
  if (badHeader.kind === 'refuse') {
    assert.equal(badHeader.code, CORS_ERRORS.PREFLIGHT);
    assert.match(badHeader.message, /header authorization/);
  }
  const unlisted = corsDecision(policy, { method: 'OPTIONS', origin: 'http://elsewhere.test', requestMethod: 'POST' });
  assert.equal(unlisted.kind, 'refuse');
  if (unlisted.kind === 'refuse') {
    assert.equal(unlisted.code, CORS_ERRORS.ORIGIN);
    assert.match(unlisted.message, /not in the allowlist/);
  }
  const originless = corsDecision(policy, { method: 'OPTIONS', requestMethod: 'POST' });
  assert.equal(originless.kind, 'refuse');
  if (originless.kind === 'refuse') assert.equal(originless.code, CORS_ERRORS.ORIGIN);
});
