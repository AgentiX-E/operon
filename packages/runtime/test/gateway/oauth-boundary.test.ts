import test from 'node:test';
import assert from 'node:assert/strict';
import { OAUTH_PROTECTED_RESOURCE_PATH } from '@agentix-e/operon-specs';
import {
  ViewRegistry, LinkageBus, Gateway, STREAM_ERRORS, GATEWAY_ROUTES, ACTION_ERRORS,
  createActionPath, createGatewayServer,
} from '../../dist/gateway/index.js';
import type { ActionPath, Decision, GatewayOptions } from '../../dist/gateway/index.js';

const isCode = (code: string) => (err: unknown): boolean =>
  Boolean(err) && (err as { code?: string }).code === code;

function gatewayOf(options: GatewayOptions = {}): Gateway {
  const views = new ViewRegistry();
  views.register({
    viewId: 'run.account',
    project: ({ state, lsn }: { state: { tenant: string }; lsn: number }) => ({ tenant: state.tenant, lsn }),
  });
  return new Gateway({
    views, bus: new LinkageBus({ capacity: 8 }), state: { tenant: 't1' }, ...options,
  });
}

function actionPathOf(decision: Record<string, unknown>): ActionPath {
  return createActionPath({
    sessions: new Map([['sess-1', { sub: 'u-1' }]]),
    pep: { authorize: ({ action }) => ({ action, ...decision } as Decision) },
    decisions: { put: () => true },
    dispatcher: { dispatch: () => ({}) },
  });
}

const METADATA = Object.freeze({ resource: 'https://gw.example/operon', scopesSupported: ['orders:read'] });
const METADATA_URL = 'https://gw.example/.well-known/oauth-protected-resource/operon';

test('gateway configuration validates the protected resource document', () => {
  const views = new ViewRegistry();
  const bus = new LinkageBus();
  for (const bad of [
    'https://gw.example', [], {}, { resource: 'nope' }, { resource: 'https://gw.example', extra: 1 },
    { resource: 'https://gw.example', scopesSupported: [] },
  ]) {
    assert.throws(() => new Gateway({ views, bus, protectedResource: bad as never }), isCode(STREAM_ERRORS.CONFIG));
  }
  const configured = new Gateway({ views, bus, protectedResource: METADATA });
  assert.deepEqual(configured.protectedResource, {
    resource: 'https://gw.example/operon',
    scopes_supported: ['orders:read'],
    bearer_methods_supported: ['header'],
  });
  assert.equal(configured.resourceMetadataUrl, METADATA_URL);
  const bare = new Gateway({ views, bus });
  assert.equal(bare.protectedResource, null);
  assert.equal(bare.resourceMetadataUrl, null);
});

test('gateway serves RFC 9728 protected resource metadata and lists the route', () => {
  const bare = gatewayOf();
  const missing = bare.handle({ method: 'GET', path: OAUTH_PROTECTED_RESOURCE_PATH });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, STREAM_ERRORS.ROUTE);
  const off = gatewayOf({ enabled: false, protectedResource: METADATA });
  assert.equal(off.handle({ method: 'GET', path: OAUTH_PROTECTED_RESOURCE_PATH }).status, 404);
  const configured = gatewayOf({ protectedResource: METADATA });
  const document = configured.handle({ method: 'GET', path: OAUTH_PROTECTED_RESOURCE_PATH });
  assert.equal(document.status, 200);
  assert.deepEqual(document.body, configured.protectedResource);
  assert.equal(
    GATEWAY_ROUTES.some((route) => route.method === 'GET' && route.path === OAUTH_PROTECTED_RESOURCE_PATH),
    true,
  );
  assert.equal(
    configured.handle({ method: 'POST', path: OAUTH_PROTECTED_RESOURCE_PATH }).body.code,
    STREAM_ERRORS.ROUTE,
  );
});

test('gateway 401 refusals carry an RFC 6750 bearer challenge anchored to the metadata', async () => {
  const bare = gatewayOf();
  const refused = bare.handle({
    method: 'GET', path: '/gateway/stream', headers: { authorization: 'Bearer host-token' },
  });
  assert.equal(refused.status, 401);
  assert.equal(
    refused.headers?.['www-authenticate'],
    'Bearer realm="operon-gateway", error="invalid_token", '
      + 'error_description="the gateway takes a session handle, never a token"',
  );
  const delegate = await bare.handleAsync({
    method: 'POST', path: '/gateway/agent/delegate', headers: { authorization: 'Bearer host-token' },
  });
  assert.equal(delegate.status, 401);
  assert.match(delegate.headers?.['www-authenticate'] ?? '', /^Bearer realm="operon-gateway", error="invalid_token"/);

  const anchored = gatewayOf({ protectedResource: METADATA });
  const anchoredRefusal = anchored.handle({
    method: 'GET', path: '/gateway/stream', headers: { Authorization: 'Bearer host-token' },
  });
  assert.equal(
    anchoredRefusal.headers?.['www-authenticate'],
    'Bearer realm="operon-gateway", error="invalid_token", '
      + 'error_description="the gateway takes a session handle, never a token", '
      + `resource_metadata="${METADATA_URL}"`,
  );
});

test('a non-permit decision with requiredScopes answers 403 insufficient_scope', () => {
  const actionPath = actionPathOf({
    effect: 'deny', reason: 'needs-write', requiredScopes: ['orders:write', 'orders:read'],
  });
  const gateway = gatewayOf({ actions: actionPath, protectedResource: METADATA });
  const denied = gateway.handle({
    method: 'POST',
    path: '/gateway/actions',
    headers: { 'x-operon-session': 'sess-1' },
    body: { actionId: 'approve' },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, ACTION_ERRORS.DENIED);
  assert.deepEqual(denied.body.requiredScopes, ['orders:write', 'orders:read']);
  assert.equal(Object.isFrozen(denied.body.requiredScopes), true);
  assert.equal(
    denied.headers?.['www-authenticate'],
    'Bearer realm="operon-gateway", error="insufficient_scope", '
      + `scope="orders:write orders:read", resource_metadata="${METADATA_URL}"`,
  );

  const plain = gatewayOf({ actions: actionPathOf({ effect: 'deny', reason: 'no', requiredScopes: undefined }) });
  const plainDenied = plain.handle({
    method: 'POST',
    path: '/gateway/actions',
    headers: { 'x-operon-session': 'sess-1' },
    body: { actionId: 'approve' },
  });
  assert.equal(plainDenied.status, 403);
  assert.equal(plainDenied.body.requiredScopes, undefined);
  assert.equal(plainDenied.headers, undefined);

  for (const requiredScopes of ['orders:write', [], ['has space'], ['read', 'read']]) {
    const bad = actionPathOf({ effect: 'deny', requiredScopes });
    assert.throws(
      () => bad.post({ headers: { 'x-operon-session': 'sess-1' }, body: { actionId: 'approve' } }),
      isCode(ACTION_ERRORS.INPUT),
    );
  }
});

test('gateway validates action-path challenges and forwards 401 challenges', () => {
  const malformed = {
    frames: [],
    post: () => ({ status: 403, body: { code: ACTION_ERRORS.DENIED, requiredScopes: 'bad' } }),
  } as unknown as ActionPath;
  const guarded = gatewayOf({ actions: malformed });
  const unchecked = guarded.handle({
    method: 'POST', path: '/gateway/actions', headers: {}, body: { actionId: 'approve' },
  });
  assert.equal(unchecked.status, 403);
  assert.equal(unchecked.headers, undefined);

  const tokenRefusal = {
    frames: [],
    post: () => ({ status: 401, body: { code: ACTION_ERRORS.TOKEN } }),
  } as unknown as ActionPath;
  const tokenGateway = gatewayOf({ actions: tokenRefusal });
  const refused = tokenGateway.handle({
    method: 'POST', path: '/gateway/actions', headers: {}, body: { actionId: 'approve' },
  });
  assert.equal(refused.status, 401);
  assert.match(refused.headers?.['www-authenticate'] ?? '', /^Bearer realm="operon-gateway", error="invalid_token"/);

  const accepted = {
    frames: [],
    post: () => ({ status: 202, body: { forwarded: true } }),
  } as unknown as ActionPath;
  const ok = gatewayOf({ actions: accepted }).handle({
    method: 'POST', path: '/gateway/actions', headers: {}, body: { actionId: 'approve' },
  });
  assert.equal(ok.status, 202);
  assert.equal(ok.headers, undefined);
});

test('the HTTP adapter writes the discovery document and challenge headers on the wire', async () => {
  const gateway = gatewayOf({
    protectedResource: { resource: 'https://gw.example/operon', authorizationServers: ['https://auth.example'] },
  });
  const server = createGatewayServer({ gateway });
  const address = await server.listen();
  try {
    const document = await fetch(`${address.url}${OAUTH_PROTECTED_RESOURCE_PATH}`);
    assert.equal(document.status, 200);
    assert.deepEqual(await document.json(), {
      resource: 'https://gw.example/operon',
      authorization_servers: ['https://auth.example'],
      bearer_methods_supported: ['header'],
    });
    const refused = await fetch(`${address.url}/gateway/stream`, {
      headers: { authorization: 'Bearer host-token' },
    });
    assert.equal(refused.status, 401);
    assert.equal(
      refused.headers.get('www-authenticate'),
      'Bearer realm="operon-gateway", error="invalid_token", '
        + 'error_description="the gateway takes a session handle, never a token", '
        + `resource_metadata="${METADATA_URL}"`,
    );
  } finally {
    await server.close();
  }
});
