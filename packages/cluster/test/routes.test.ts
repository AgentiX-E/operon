import test from 'node:test';
import assert from 'node:assert/strict';
import { CLUSTER_ERRORS, CLUSTER_ROUTES, resolveRoute, splitTarget } from '../dist/index.js';
import type { SplitTarget } from '../dist/index.js';

const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;

const samplePath = (path: string): string => path.replace(/\{[A-Za-z]+\}/g, 'sample');

test('the route table is frozen and every declared route resolves to itself', () => {
  assert.equal(Object.isFrozen(CLUSTER_ROUTES), true);
  assert.ok(CLUSTER_ROUTES.length >= 90);
  const seen = new Set<string>();
  for (const route of CLUSTER_ROUTES) {
    const key = `${route.method} ${route.operation}`;
    assert.equal(seen.has(key), false, `duplicate operation ${key}`);
    seen.add(key);
    assert.ok(['read', 'admin', 'audit', 'platform'].includes(route.scope), route.operation);
    const { route: resolved, params } = resolveRoute(route.method, samplePath(route.path));
    assert.equal(resolved.operation, route.operation, `${route.method} ${route.path}`);
    for (const name of route.path.match(/\{[A-Za-z]+\}/g) ?? []) {
      assert.equal(params[name.slice(1, -1)], 'sample');
    }
  }
});

test('static segments outrank parameters and methods share one path group', () => {
  const staticRun = resolveRoute('GET', '/workflows/runs/r-1');
  assert.equal(staticRun.route.operation, 'workflows.getRun');
  const dynamicDef = resolveRoute('GET', '/workflows/ns/name/ref');
  assert.equal(dynamicDef.route.operation, 'workflows.getDefinition');
  assert.deepEqual(dynamicDef.params, { ns: 'ns', name: 'name', ref: 'ref' });

  const suffixed = resolveRoute('POST', '/skills/abc123:register');
  assert.equal(suffixed.route.operation, 'skills.register');
  assert.deepEqual(suffixed.params, { digest: 'abc123' });
  const edit = resolveRoute('POST', '/skills/abc123/edits/e-9:evaluate');
  assert.equal(edit.route.operation, 'skills.evaluateEdit');
  assert.deepEqual(edit.params, { digest: 'abc123', editId: 'e-9' });
  const method = resolveRoute('POST', '/workflows/ns/name/ref');
  assert.equal(method.route.operation, 'workflows.registerDefinition');
});

test('unknown paths and unsupported methods are named refusals', () => {
  assert.throws(() => resolveRoute('GET', '/nope'), (err) => codeOf(err) === CLUSTER_ERRORS.ROUTE_UNKNOWN);
  assert.throws(() => resolveRoute('PATCH', '/workflows/ns/name/ref'), (err) => {
    const failure = err as { code?: unknown; details: { allow: string[] } };
    return failure.code === CLUSTER_ERRORS.METHOD_NOT_ALLOWED && failure.details.allow.join(',') === 'GET,POST';
  });
  assert.throws(() => resolveRoute('GET', '/skills/%ZZ'), (err) => codeOf(err) === CLUSTER_ERRORS.ROUTE_UNKNOWN);
  assert.throws(() => resolveRoute(null, '/skills/wiki'), (err) => codeOf(err) === CLUSTER_ERRORS.METHOD_NOT_ALLOWED);
});

test('splitTarget separates path and query string without decoding values twice', () => {
  assert.deepEqual(splitTarget('/skills/wiki'), { pathname: '/skills/wiki', query: {}, queryString: '' });
  const split = splitTarget('/skills/wiki?path=a%20b&q=two&q=last');
  assert.equal(split.pathname, '/skills/wiki');
  assert.deepEqual(split.query, { path: 'a b', q: 'last' });
  assert.equal(split.queryString, 'path=a%20b&q=two&q=last');
  assert.throws(() => splitTarget('relative'), (err) => codeOf(err) === CLUSTER_ERRORS.ROUTE_UNKNOWN);
  assert.throws(() => splitTarget(null), (err) => codeOf(err) === CLUSTER_ERRORS.ROUTE_UNKNOWN);
});

test('splitTarget keeps reserved query names as own data instead of prototype members', () => {
  const split: SplitTarget = splitTarget('/skills/wiki?__proto__=kept&toString=ts&constructor=ctor');
  assert.equal(Object.getPrototypeOf(split.query), Object.prototype);
  assert.equal(Object.hasOwn(split.query, '__proto__'), true);
  assert.equal(Object.getOwnPropertyDescriptor(split.query, '__proto__')?.value, 'kept');
  assert.equal(Object.getOwnPropertyDescriptor(split.query, 'toString')?.value, 'ts');
  assert.equal(Object.getOwnPropertyDescriptor(split.query, 'constructor')?.value, 'ctor');
  assert.deepEqual(Object.keys(split.query).sort(), ['__proto__', 'constructor', 'toString'].sort());
});
