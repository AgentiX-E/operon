import test from 'node:test';
import assert from 'node:assert/strict';
import { OAUTH_PROTECTED_RESOURCE_PATH } from '@agentix-e/operon-specs';
import {
  FEDERATION_ERRORS, FEDERATION_HTTP_ROUTES, createFederationServer, createSite,
} from '../dist/index.js';
import type { FederationServerOptions } from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const json = async (response: Response) => asValue<Record<string, unknown>>(await response.json());
const resource = 'https://west.example/operon';
const serverOf = (options: unknown) => createFederationServer(asValue<FederationServerOptions>(options));

test('federation discovery routing is separate from the data-plane route table', () => {
  assert.equal(FEDERATION_HTTP_ROUTES.includes('GET /.well-known/oauth-protected-resource'), false);
  const configError = (error: unknown): boolean =>
    error instanceof Error && (error as { code?: string }).code === FEDERATION_ERRORS.CONFIG;
  const site = createSite({ epoch: 1 });
  const cases: unknown[] = [
    'https://west.example',
    [],
    { resource: 'not-a-url' },
    { resource, unknownField: 1 },
    { resource, scopesSupported: [] },
    { resource, scopesSupported: ['bad scope'] },
  ];
  for (const protectedResource of cases) {
    assert.throws(() => serverOf({ site, protectedResource }), configError, JSON.stringify(protectedResource));
  }
});

test('an unconfigured federation server keeps the discovery path unknown', async () => {
  const server = serverOf({ site: createSite({ epoch: 1 }) });
  const address = await server.listen();
  try {
    const response = await fetch(`${address.url}${OAUTH_PROTECTED_RESOURCE_PATH}`);
    assert.equal(response.status, 404);
    assert.equal((await json(response)).code, FEDERATION_ERRORS.ROUTE_UNKNOWN);
  } finally {
    await server.close();
  }
});

test('a configured federation server serves the RFC 9728 document on GET only', async () => {
  const server = serverOf({
    site: createSite({ epoch: 1 }),
    protectedResource: {
      resource,
      authorizationServers: ['https://auth.example'],
      scopesSupported: ['read', 'admin'],
    },
  });
  const address = await server.listen();
  try {
    const response = await fetch(`${address.url}${OAUTH_PROTECTED_RESOURCE_PATH}?probe=1`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.deepEqual(await json(response), {
      resource,
      authorization_servers: ['https://auth.example'],
      scopes_supported: ['read', 'admin'],
      bearer_methods_supported: ['header'],
    });
    const posted = await fetch(`${address.url}${OAUTH_PROTECTED_RESOURCE_PATH}`, { method: 'POST' });
    assert.equal(posted.status, 405);
    assert.equal((await json(posted)).code, FEDERATION_ERRORS.METHOD_NOT_ALLOWED);
    const site = await fetch(`${address.url}/federation/site`);
    assert.equal(site.status, 200);
    assert.equal((await json(site)).ok, true);
  } finally {
    await server.close();
  }
});
