import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ViewRegistry, LinkageBus, Gateway, STREAM_ERRORS,
  OBSERVABILITY_ROUTE, OBSERVABILITY_ERRORS, isObservabilityPort,
  createGatewayServer,
} from '../dist/index.js';
import type { GatewayResponse } from '../dist/index.js';

const isCode = (code: string) => (err: unknown): boolean =>
  Boolean(err) && (err as { code?: string }).code === code;

const snapshot = {
  schema: 'operon.playground.observability/v1',
  version: 2,
  metrics: { calls: 1 },
  credentials: [],
  audit: [],
};

function gatewayOf(options: Record<string, unknown> = {}): Gateway {
  const views = new ViewRegistry();
  return new Gateway({ views, bus: new LinkageBus({ capacity: 8 }), ...options });
}

test('the observability port shape is validated at wiring and refused when partial', () => {
  assert.equal(OBSERVABILITY_ROUTE, '/gateway/observability');
  assert.equal(OBSERVABILITY_ERRORS.UNWIRED, 'E_GATEWAY_OBSERVABILITY_UNWIRED');
  for (const good of [{ snapshot: () => snapshot }, { snapshot: () => null, extra: true }]) {
    assert.equal(isObservabilityPort(good), true);
  }
  assert.equal(isObservabilityPort(undefined), false);
  for (const bad of ['x', 5, [], {}, { snapshot: 'no' }, { snap: () => snapshot }]) {
    assert.equal(isObservabilityPort(bad), false);
    assert.throws(() => gatewayOf({ observability: bad }), isCode(STREAM_ERRORS.CONFIG));
  }
  assert.equal(gatewayOf({}).enabled, true);
  assert.equal(gatewayOf({ observability: null }).enabled, true);
  assert.equal(gatewayOf({ observability: { snapshot: () => snapshot } }).enabled, true);
});

test('the observability route requires a live session and a wired port', () => {
  const seen: string[] = [];
  const gateway = gatewayOf({ observability: { snapshot: (sessionId: string) => { seen.push(sessionId); return snapshot; } } });
  gateway.openSession('sess-live');

  const token = gateway.handle({
    method: 'GET', path: OBSERVABILITY_ROUTE, headers: { authorization: 'Bearer abc' },
  });
  assert.equal(token.status, 401);
  assert.equal((token.body as { code?: string }).code, STREAM_ERRORS.TOKEN);

  const noSession = gateway.handle({ method: 'GET', path: OBSERVABILITY_ROUTE });
  assert.equal(noSession.status, 400);
  assert.equal((noSession.body as { code?: string }).code, STREAM_ERRORS.SESSION);

  const unknown = gateway.handle({
    method: 'GET', path: OBSERVABILITY_ROUTE, headers: { 'x-operon-session': 'sess-gone' },
  });
  assert.equal(unknown.status, 404);
  assert.equal((unknown.body as { code?: string }).code, STREAM_ERRORS.SESSION_UNKNOWN);

  const ok = gateway.handle({
    method: 'GET', path: OBSERVABILITY_ROUTE, headers: { 'x-operon-session': 'sess-live' },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, snapshot);
  assert.deepEqual(seen, ['sess-live']);

  // Other methods on the path are not a read route.
  const post = gateway.handle({
    method: 'POST', path: OBSERVABILITY_ROUTE, headers: { 'x-operon-session': 'sess-live' },
  });
  assert.equal(post.status, 404);
  assert.equal((post.body as { code?: string }).code, STREAM_ERRORS.ROUTE);
  assert.deepEqual(seen, ['sess-live']);

  // A disabled gateway is indistinguishable from an absent one.
  const off = gatewayOf({ enabled: false, observability: { snapshot: () => snapshot } });
  assert.equal(off.handle({ method: 'GET', path: OBSERVABILITY_ROUTE }).status, 404);
  assert.equal((off.handle({ method: 'GET', path: OBSERVABILITY_ROUTE }).body as { code?: string }).code, STREAM_ERRORS.DISABLED);

  // A live session without a wired port is an explicit unwired refusal, not 404.
  const unwired = gatewayOf();
  unwired.openSession('sess-live');
  const refused = unwired.handle({
    method: 'GET', path: OBSERVABILITY_ROUTE, headers: { 'x-operon-session': 'sess-live' },
  });
  assert.equal(refused.status, 501);
  assert.deepEqual(refused.body, { code: OBSERVABILITY_ERRORS.UNWIRED });
});

test('a sessions port decides liveness before the observability snapshot is produced', () => {
  let live = true;
  let calls = 0;
  const gateway = gatewayOf({
    sessions: { get: (handle: string) => (live && handle === 'sess-port' ? { sub: 'u1' } : null) },
    observability: { snapshot: () => { calls += 1; return snapshot; } },
  });
  const headers = { 'x-operon-session': 'sess-port' };
  assert.equal(gateway.handle({ method: 'GET', path: OBSERVABILITY_ROUTE, headers }).status, 200);
  live = false;
  const revoked = gateway.handle({ method: 'GET', path: OBSERVABILITY_ROUTE, headers });
  assert.equal(revoked.status, 404);
  assert.equal((revoked.body as { code?: string }).code, STREAM_ERRORS.SESSION_UNKNOWN);
  assert.equal(calls, 1);
});

test('a throwing or non-object snapshot is an internal refusal, never a partial success', () => {
  const headers = { 'x-operon-session': 'sess-live' };
  for (const port of [
    { snapshot: () => { throw new Error('store locked'); } },
    { snapshot: () => null },
    { snapshot: () => 'text' },
    { snapshot: () => [snapshot] },
    { snapshot: () => 7 },
  ]) {
    const gateway = gatewayOf({ observability: port });
    gateway.openSession('sess-live');
    const response: GatewayResponse = gateway.handle({ method: 'GET', path: OBSERVABILITY_ROUTE, headers });
    assert.equal(response.status, 500);
    assert.deepEqual(response.body, { code: STREAM_ERRORS.INTERNAL });
  }
});

test('the observability snapshot crosses the real HTTP adapter with the session header', async () => {
  let live = true;
  const gateway = gatewayOf({
    sessions: { get: (handle: string) => (live && handle === 'sess-http' ? { sub: 'u1' } : null) },
    observability: { snapshot: (sessionId: string) => ({ ...snapshot, sessionId }) },
  });
  const server = createGatewayServer({ gateway });
  const url = (await server.listen()).url;
  try {
    const ok = await fetch(`${url}${OBSERVABILITY_ROUTE}`, { headers: { 'x-operon-session': 'sess-http' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'application/json');
    assert.deepEqual(await ok.json(), { ...snapshot, sessionId: 'sess-http' });

    const missing = await fetch(`${url}${OBSERVABILITY_ROUTE}`);
    assert.equal(missing.status, 400);
    assert.deepEqual(await missing.json(), { code: STREAM_ERRORS.SESSION });

    live = false;
    const revoked = await fetch(`${url}${OBSERVABILITY_ROUTE}`, { headers: { 'x-operon-session': 'sess-http' } });
    assert.equal(revoked.status, 404);
    assert.deepEqual(await revoked.json(), { code: STREAM_ERRORS.SESSION_UNKNOWN });
  } finally {
    await server.closeNow();
  }
});
