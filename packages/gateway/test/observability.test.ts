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

const page = {
  schema: 'operon.playground.observability.audit-page/v1',
  version: 2, total: 0, oldestSeq: 0, newestSeq: 0, nextCursor: null, audit: [],
};

const exported = {
  schema: 'operon.playground.observability.audit-export/v1',
  version: 2, format: 'csv', rows: 0, body: 'seq,at\n',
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

test('the observability port rejects optional methods that are not functions', () => {
  const alert = { snapshot: () => snapshot, page: 'nope' };
  const exportAlert = { snapshot: () => snapshot, exportAudit: 1 };
  assert.equal(isObservabilityPort(alert), false);
  assert.equal(isObservabilityPort(exportAlert), false);
  assert.throws(() => gatewayOf({ observability: alert }), isCode(STREAM_ERRORS.CONFIG));
  assert.throws(() => gatewayOf({ observability: exportAlert }), isCode(STREAM_ERRORS.CONFIG));
  const complete = { snapshot: () => snapshot, page: () => page, exportAudit: () => exported };
  assert.equal(isObservabilityPort(complete), true);
  assert.equal(gatewayOf({ observability: complete }).enabled, true);
});

test('the observability route normalises a query before the port and refuses bad queries', () => {
  const seenQueries: unknown[] = [];
  const port = {
    snapshot: () => snapshot,
    page(sessionId: string, query: unknown) {
      seenQueries.push({ sessionId, query });
      return page;
    },
  };
  const gateway = gatewayOf({ observability: port });
  gateway.openSession('sess-live');
  const headers = { 'x-operon-session': 'sess-live' };

  // An empty query object is the plain snapshot path, never a page.
  const empty = gateway.handle({ method: 'GET', path: OBSERVABILITY_ROUTE, headers, query: {} });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, snapshot);
  assert.equal(seenQueries.length, 0);

  const paged = gateway.handle({
    method: 'GET', path: OBSERVABILITY_ROUTE, headers,
    query: { limit: '2', decision: 'deny', status: '403' },
  });
  assert.equal(paged.status, 200);
  assert.deepEqual(paged.body, page);
  assert.deepEqual(seenQueries, [{
    sessionId: 'sess-live',
    query: { cursor: null, limit: 2, decision: 'deny', method: null, host: null, status: 403, format: null },
  }]);

  for (const query of [
    { limit: '999' }, { extra: '1' }, { limit: ['1', '2'] }, { format: 'csv', limit: '1' },
    { cursor: 'x' },
  ]) {
    const refused = gateway.handle({ method: 'GET', path: OBSERVABILITY_ROUTE, headers, query });
    assert.equal(refused.status, 400, JSON.stringify(query));
    assert.deepEqual(refused.body, { code: OBSERVABILITY_ERRORS.QUERY });
  }
  assert.equal(seenQueries.length, 1);
});

test('a paged or exported read against a snapshot-only port is an explicit unwired refusal', () => {
  const gateway = gatewayOf({ observability: { snapshot: () => snapshot } });
  gateway.openSession('sess-live');
  const headers = { 'x-operon-session': 'sess-live' };
  for (const query of [{ limit: '1' }, { format: 'csv' }]) {
    const refused = gateway.handle({ method: 'GET', path: OBSERVABILITY_ROUTE, headers, query });
    assert.equal(refused.status, 501);
    assert.deepEqual(refused.body, { code: OBSERVABILITY_ERRORS.QUERY_UNWIRED });
  }
});

test('the observability export route passes the normalised query and keeps the port as receiver', () => {
  const pages: unknown[] = [];
  const exports: unknown[] = [];
  const port = {
    tag: 'staff-proxy-port',
    snapshot() { return snapshot; },
    page(this: { tag: string }, sessionId: string, query: unknown) {
      pages.push([this.tag, sessionId, query]);
      return page;
    },
    exportAudit(this: { tag: string }, sessionId: string, query: unknown) {
      exports.push([this.tag, sessionId, query]);
      return exported;
    },
  };
  const gateway = gatewayOf({ observability: port });
  gateway.openSession('sess-live');
  const headers = { 'x-operon-session': 'sess-live' };
  const csv = gateway.handle({
    method: 'GET', path: OBSERVABILITY_ROUTE, headers, query: { format: 'csv', decision: 'allow' },
  });
  assert.equal(csv.status, 200);
  assert.deepEqual(csv.body, exported);
  assert.deepEqual(pages, []);
  assert.deepEqual(exports, [['staff-proxy-port', 'sess-live', {
    cursor: null, limit: 50, decision: 'allow', method: null, host: null, status: null, format: 'csv',
  }]]);

  const ndjson = gateway.handle({
    method: 'GET', path: OBSERVABILITY_ROUTE, headers, query: { format: 'ndjson', host: '[::1]' },
  });
  assert.equal(ndjson.status, 200);
  assert.equal((exports[1] as [string, string, { format: string; host: string }])[2].format, 'ndjson');
  assert.equal((exports[1] as [string, string, { format: string; host: string }])[2].host, '[::1]');

  const paged = gateway.handle({
    method: 'GET', path: OBSERVABILITY_ROUTE, headers, query: { cursor: '4', method: 'GET' },
  });
  assert.equal(paged.status, 200);
  assert.deepEqual(pages, [['staff-proxy-port', 'sess-live', {
    cursor: 4, limit: 50, decision: null, method: 'GET', host: null, status: null, format: null,
  }]]);
});

test('a throwing or non-object page and export answer is an internal refusal', () => {
  const headers = { 'x-operon-session': 'sess-live' };
  for (const query of [{ limit: '1' }, { format: 'csv' }]) {
    for (const broken of [
      { page: () => { throw new Error('locked'); }, exportAudit: () => null },
      { page: () => null, exportAudit: () => 'text' },
      { page: () => [page], exportAudit: () => 7 },
    ]) {
      const gateway = gatewayOf({ observability: { snapshot: () => snapshot, ...broken } });
      gateway.openSession('sess-live');
      const refused = gateway.handle({ method: 'GET', path: OBSERVABILITY_ROUTE, headers, query });
      assert.equal(refused.status, 500, JSON.stringify(query));
      assert.deepEqual(refused.body, { code: STREAM_ERRORS.INTERNAL });
    }
  }
});

test('the observability query crosses the real HTTP adapter and repeats or reserved keys are refused', async () => {
  const received: unknown[] = [];
  const gateway = gatewayOf({
    observability: {
      snapshot: () => snapshot,
      page: (sessionId: string, query: unknown) => {
        received.push({ sessionId, query });
        return page;
      },
      exportAudit: (_sessionId: string, query: unknown) => {
        received.push({ query });
        return exported;
      },
    },
  });
  gateway.openSession('sess-http');
  const server = createGatewayServer({ gateway });
  const url = (await server.listen()).url;
  try {
    const headers = { 'x-operon-session': 'sess-http' };
    const paged = await fetch(`${url}${OBSERVABILITY_ROUTE}?limit=2&decision=deny`, { headers });
    assert.equal(paged.status, 200);
    assert.deepEqual(await paged.json(), page);

    const last = received[received.length - 1] as { query: Record<string, unknown> };
    assert.equal(last.query.limit, 2);
    assert.equal(last.query.decision, 'deny');

    const exportedResponse = await fetch(`${url}${OBSERVABILITY_ROUTE}?format=ndjson&status=403`, { headers });
    assert.equal(exportedResponse.status, 200);
    assert.deepEqual(await exportedResponse.json(), exported);
    const exportCall = received[received.length - 1] as { query: Record<string, unknown> };
    assert.equal(exportCall.query.format, 'ndjson');
    assert.equal(exportCall.query.status, 403);

    const repeated = await fetch(
      `${url}${OBSERVABILITY_ROUTE}?limit=1&limit=2&limit=3`,
      { headers },
    );
    assert.equal(repeated.status, 400);
    assert.deepEqual(await repeated.json(), { code: OBSERVABILITY_ERRORS.QUERY });

    const reserved = await fetch(`${url}${OBSERVABILITY_ROUTE}?__proto__=1`, { headers });
    assert.equal(reserved.status, 400);
    assert.deepEqual(await reserved.json(), { code: OBSERVABILITY_ERRORS.QUERY });

    const plain = await fetch(`${url}${OBSERVABILITY_ROUTE}`, { headers });
    assert.equal(plain.status, 200);
    assert.deepEqual(await plain.json(), snapshot);
    assert.equal(received.length, 2);
  } finally {
    await server.closeNow();
  }
});
