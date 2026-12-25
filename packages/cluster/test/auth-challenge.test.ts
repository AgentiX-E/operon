import test from 'node:test';
import assert from 'node:assert/strict';
import { CLUSTER_ERRORS, PROBLEM_CONTENT_TYPE, ClusterError, createCluster, createClusterServer } from '../dist/index.js';
import type { PortHandler } from '../dist/index.js';

const verify = async (value: string) => {
  if (value === 'bad') throw new Error('bad token');
  if (value === 'read-only') return { sub: 'u1', tenant: null, scopes: ['read'] };
  return { sub: 'u1', tenant: null, scopes: ['read', 'admin'] };
};
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const portsOf = (handler: PortHandler = () => ({})) => ({
  workflows: { getRun: handler, createRun: handler, cancelRun: handler },
  control: { config: handler },
});

test('cluster authentication and scope refusals carry RFC 6750 bearer challenges', async () => {
  const cluster = createCluster({ ports: portsOf(), verify });
  const missing = await cluster.handle({ method: 'GET', path: '/workflows/runs/r-1' });
  assert.equal(missing.status, 401);
  assert.equal(missing.headers['content-type'], PROBLEM_CONTENT_TYPE);
  assert.equal(missing.headers['www-authenticate'], 'Bearer realm="operon-cluster"');

  const scheme = await cluster.handle({
    method: 'GET', path: '/workflows/runs/r-1', headers: { authorization: 'Basic x' },
  });
  assert.equal(scheme.status, 401);
  assert.equal(
    scheme.headers['www-authenticate'],
    'Bearer realm="operon-cluster", error="invalid_request", '
      + 'error_description="authorization must use the Bearer scheme"',
  );

  const invalid = await cluster.handle({
    method: 'GET', path: '/workflows/runs/r-1', headers: bearer('bad'),
  });
  assert.equal(invalid.status, 401);
  assert.equal(
    invalid.headers['www-authenticate'],
    'Bearer realm="operon-cluster", error="invalid_token", '
      + 'error_description="token verification failed"',
  );

  const forbidden = await cluster.handle({
    method: 'POST', path: '/workflows/runs/r-1/cancel', headers: bearer('read-only'),
  });
  assert.equal(forbidden.status, 403);
  assert.equal((forbidden.body as { code: string }).code, CLUSTER_ERRORS.FORBIDDEN);
  assert.equal(
    forbidden.headers['www-authenticate'],
    'Bearer realm="operon-cluster", error="insufficient_scope", scope="admin"',
  );
});

test('tenant scope refusals and non-auth failures carry no bearer challenge', async () => {
  const verifyTenant = async () => ({ sub: 'u1', tenant: 'acme', scopes: ['read'] });
  const tenant = createCluster({ ports: portsOf(), verify: verifyTenant, multiTenant: true });
  const noTenant = await tenant.handle({
    method: 'GET', path: '/workflows/runs/r-1', headers: bearer('ok'),
  });
  assert.equal(noTenant.status, 403);
  assert.equal((noTenant.body as { code: string }).code, CLUSTER_ERRORS.TENANT_SCOPE);
  assert.equal(noTenant.headers['www-authenticate'], undefined);

  const empty = createCluster({ ports: {}, verify });
  const notWired = await empty.handle({ method: 'GET', path: '/workflows/runs/r-1', headers: bearer('ok') });
  assert.equal(notWired.status, 500);
  assert.equal((notWired.body as { code: string }).code, CLUSTER_ERRORS.NOT_WIRED);
  assert.equal(notWired.headers['www-authenticate'], undefined);

  const throwing = createCluster({
    ports: portsOf(() => { throw new Error('boom'); }), verify,
  });
  const internal = await throwing.handle({
    method: 'GET', path: '/workflows/runs/r-1', headers: bearer('ok'),
  });
  assert.equal(internal.status, 500);
  assert.equal(internal.headers['www-authenticate'], undefined);
});

test('a forbidden refusal without a valid scope token still challenges without a scope attribute', async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ scope: 'admin' }, 'Bearer realm="operon-cluster", error="insufficient_scope", scope="admin"'],
    [{ scope: 'bad scope' }, 'Bearer realm="operon-cluster", error="insufficient_scope"'],
    [{ scope: 7 }, 'Bearer realm="operon-cluster", error="insufficient_scope"'],
    [{}, 'Bearer realm="operon-cluster", error="insufficient_scope"'],
  ];
  for (const [details, expected] of cases) {
    const cluster = createCluster({
      ports: portsOf(() => { throw new ClusterError(CLUSTER_ERRORS.FORBIDDEN, 'denied', details); }),
      verify,
    });
    const denied = await cluster.handle({
      method: 'GET', path: '/workflows/runs/r-1', headers: bearer('ok'),
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers['www-authenticate'], expected, JSON.stringify(details));
  }
});

test('the cluster HTTP adapter writes the challenge header on the wire', async () => {
  const cluster = createCluster({ ports: portsOf(), verify });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const denied = await fetch(`${address.url}/workflows/runs/r-1`);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('www-authenticate'), 'Bearer realm="operon-cluster"');
    const scoped = await fetch(`${address.url}/workflows/runs/r-1/cancel`, {
      method: 'POST', headers: bearer('read-only'),
    });
    assert.equal(scoped.status, 403);
    assert.equal(
      scoped.headers.get('www-authenticate'),
      'Bearer realm="operon-cluster", error="insufficient_scope", scope="admin"',
    );
  } finally {
    await server.close();
  }
});
