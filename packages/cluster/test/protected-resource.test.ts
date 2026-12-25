import test from 'node:test';
import assert from 'node:assert/strict';
import { OAUTH_PROTECTED_RESOURCE_PATH } from '@agentix-e/operon-specs';
import {
  CLUSTER_ERRORS, SCOPE_CATALOG, SCOPES, createCluster, createClusterServer,
} from '../dist/index.js';

const verify = async () => ({ sub: 'u1', tenant: null, scopes: ['read'] });
const resource = 'https://cluster.example/operon';

test('the cluster scope catalogue lists every scope with its description and implications', () => {
  assert.equal(Object.isFrozen(SCOPE_CATALOG), true);
  assert.deepEqual(SCOPE_CATALOG.map((entry) => entry.scope), [...SCOPES]);
  assert.deepEqual(SCOPE_CATALOG.map((entry) => entry.implies), [[], ['read'], [], ['read', 'admin', 'audit']]);
  for (const entry of SCOPE_CATALOG) {
    assert.equal(Object.isFrozen(entry), true);
    assert.equal(typeof entry.description, 'string');
    assert.ok((entry.description as string).length > 0);
  }
});

test('a configured cluster serves the RFC 9728 discovery document without a token', async () => {
  const cluster = createCluster({ ports: {}, verify, protectedResource: { resource } });
  const response = await cluster.handle({ method: 'GET', path: OAUTH_PROTECTED_RESOURCE_PATH });
  assert.equal(response.status, 200);
  assert.deepEqual(response.headers, { 'content-type': 'application/json' });
  assert.deepEqual(response.body, {
    resource,
    scopes_supported: ['read', 'admin', 'audit', 'platform'],
    bearer_methods_supported: ['header'],
  });
  assert.equal(Object.isFrozen(response.body), true);
  const withQuery = await cluster.handle({ method: 'GET', path: `${OAUTH_PROTECTED_RESOURCE_PATH}?probe=1` });
  assert.equal(withQuery.status, 200);
  assert.equal((withQuery.body as { resource: string }).resource, resource);
});

test('explicit scopesSupported and optional fields pass through the discovery document', async () => {
  const cluster = createCluster({
    ports: {},
    verify,
    protectedResource: {
      resource,
      authorizationServers: ['https://auth.example'],
      scopesSupported: ['read'],
      resourceDocumentation: 'https://docs.example/cluster',
    },
  });
  const response = await cluster.handle({ method: 'GET', path: OAUTH_PROTECTED_RESOURCE_PATH });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    resource,
    authorization_servers: ['https://auth.example'],
    scopes_supported: ['read'],
    bearer_methods_supported: ['header'],
    resource_documentation: 'https://docs.example/cluster',
  });
});

test('malformed cluster protected resource configuration is refused at construction', () => {
  const configError = (error: unknown): boolean =>
    error instanceof Error && (error as { code?: string }).code === CLUSTER_ERRORS.CONFIG;
  const cases: unknown[] = [
    'https://cluster.example',
    [],
    { resource: 'not-a-url' },
    { resource, unknownField: true },
    { resource, scopesSupported: [] },
    { resource, scopesSupported: ['bad scope'] },
    { resource, authorizationServers: ['nope'] },
  ];
  for (const protectedResource of cases) {
    assert.throws(() => createCluster({ ports: {}, verify, protectedResource } as never), configError,
      JSON.stringify(protectedResource));
  }
});

test('an unconfigured or non-GET discovery path stays an unknown route', async () => {
  const plain = createCluster({ ports: {}, verify });
  const missing = await plain.handle({ method: 'GET', path: OAUTH_PROTECTED_RESOURCE_PATH });
  assert.equal(missing.status, 404);
  assert.equal((missing.body as { code: string }).code, CLUSTER_ERRORS.ROUTE_UNKNOWN);

  const configured = createCluster({ ports: {}, verify, protectedResource: { resource } });
  const posted = await configured.handle({ method: 'POST', path: OAUTH_PROTECTED_RESOURCE_PATH });
  assert.equal(posted.status, 404);
  assert.equal((posted.body as { code: string }).code, CLUSTER_ERRORS.ROUTE_UNKNOWN);
});

test('the cluster HTTP adapter serves the discovery document on the wire', async () => {
  const cluster = createCluster({ ports: {}, verify, protectedResource: { resource } });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const response = await fetch(`${address.url}${OAUTH_PROTECTED_RESOURCE_PATH}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.deepEqual(await response.json(), {
      resource,
      scopes_supported: ['read', 'admin', 'audit', 'platform'],
      bearer_methods_supported: ['header'],
    });
  } finally {
    await server.close();
  }
});
