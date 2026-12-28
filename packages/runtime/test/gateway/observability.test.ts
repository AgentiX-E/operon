import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ViewRegistry, LinkageBus, Gateway, STREAM_ERRORS,
  OBSERVABILITY_ROUTE, OBSERVABILITY_STREAM_ROUTE, OBSERVABILITY_ERRORS, isObservabilityPort,
  isObservabilityStreamUpdate, isObservabilityWatch, encodeStreamUpdate,
  createGatewayServer,
} from '../../dist/gateway/index.js';
import type { GatewayResponse } from '../../dist/gateway/index.js';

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

const streamUpdate = (event: string, data: unknown, id?: string): Record<string, unknown> =>
  ({ event, data, ...(id === undefined ? {} : { id }) });

const asyncWatch = (
  updates: readonly unknown[],
  hooks: { throwClose?: boolean } = {},
) => {
  const state = { iterators: 0, closes: 0 };
  const watch = {
    close: () => {
      state.closes += 1;
      if (hooks.throwClose === true) throw new Error('close failed');
    },
    [Symbol.asyncIterator]: () => {
      state.iterators += 1;
      return (async function* () {
        for (const update of updates) yield update;
      })();
    },
  };
  return { watch, state };
};

test('observability stream route, update and watch guards stay closed', () => {
  assert.equal(OBSERVABILITY_STREAM_ROUTE, '/gateway/observability/stream');
  assert.equal(OBSERVABILITY_ERRORS.STREAM_UNWIRED, 'E_GATEWAY_OBSERVABILITY_STREAM_UNWIRED');
  assert.equal(isObservabilityPort({ snapshot: () => snapshot, watch: () => null }), true);
  assert.equal(isObservabilityPort({ snapshot: () => snapshot, watch: 'no' }), false);
  assert.throws(() => gatewayOf({ observability: { snapshot: () => snapshot, watch: 1 } }), isCode(STREAM_ERRORS.CONFIG));

  for (const good of [
    { event: 'audit_page', data: {} },
    { event: 'reset', data: 1, id: '7' },
    { event: 'audit_page', data: null, id: '0' },
  ]) {
    assert.equal(isObservabilityStreamUpdate(good), true, JSON.stringify(good));
  }
  for (const bad of [
    null, 'x', 5, [], {}, { event: 'end', data: {} }, { event: 'other', data: {} },
    { event: 'audit_page' }, { event: 'audit_page', data: undefined },
    { event: 'audit_page', data: {}, id: '07' }, { event: 'audit_page', data: {}, id: 7 },
  ]) {
    assert.equal(isObservabilityStreamUpdate(bad), false, JSON.stringify(bad));
  }
  const watch = { [Symbol.asyncIterator]: () => ({}), close: () => {} };
  assert.equal(isObservabilityWatch(watch), true);
  for (const bad of [null, 'x', 5, [], {}, { close: () => {} }, { [Symbol.asyncIterator]: () => ({}) }]) {
    assert.equal(isObservabilityWatch(bad), false, JSON.stringify(bad));
  }
  assert.equal(encodeStreamUpdate({ event: 'audit_page', data: { a: 1 } }), 'event: audit_page\ndata: {"a":1}\n\n');
  assert.equal(encodeStreamUpdate({ event: 'reset', data: null, id: '3' }), 'id: 3\nevent: reset\ndata: null\n\n');
});

test('the observability stream route gates session, port, query and watch wiring', () => {
  const seen: Array<{ sessionId: string; query: unknown }> = [];
  const port = {
    snapshot: () => snapshot,
    watch(this: { tag: string }, sessionId: string, query: unknown) {
      seen.push({ sessionId, query });
      return asyncWatch([]).watch;
    },
    tag: 'stream-port',
  };
  const gateway = gatewayOf({ observability: port });
  gateway.openSession('sess-live');
  const headers = { 'x-operon-session': 'sess-live' };

  const noSession = gateway.handle({ method: 'GET', path: OBSERVABILITY_STREAM_ROUTE });
  assert.equal(noSession.status, 400);
  assert.equal(noSession.body.code, STREAM_ERRORS.SESSION);

  const token = gateway.handle({
    method: 'GET', path: OBSERVABILITY_STREAM_ROUTE, headers: { authorization: 'Bearer abc' },
  });
  assert.equal(token.status, 401);
  assert.equal(token.body.code, STREAM_ERRORS.TOKEN);

  const unknown = gateway.handle({
    method: 'GET', path: OBSERVABILITY_STREAM_ROUTE, headers: { 'x-operon-session': 'gone' },
  });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, STREAM_ERRORS.SESSION_UNKNOWN);

  const off = gatewayOf({ enabled: false, observability: port }).handle({
    method: 'GET', path: OBSERVABILITY_STREAM_ROUTE,
  });
  assert.equal(off.status, 404);
  assert.equal(off.body.code, STREAM_ERRORS.DISABLED);

  const unwired = gatewayOf();
  unwired.openSession('sess-live');
  const noPort = unwired.handle({ method: 'GET', path: OBSERVABILITY_STREAM_ROUTE, headers });
  assert.equal(noPort.status, 501);
  assert.deepEqual(noPort.body, { code: OBSERVABILITY_ERRORS.UNWIRED });

  const snapshotOnly = gatewayOf({ observability: { snapshot: () => snapshot } });
  snapshotOnly.openSession('sess-live');
  const noWatch = snapshotOnly.handle({ method: 'GET', path: OBSERVABILITY_STREAM_ROUTE, headers });
  assert.equal(noWatch.status, 501);
  assert.deepEqual(noWatch.body, { code: OBSERVABILITY_ERRORS.STREAM_UNWIRED });

  const ok = gateway.handle({
    method: 'GET', path: OBSERVABILITY_STREAM_ROUTE, headers, query: { limit: '4', decision: 'deny' },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { schema: 'operon.playground.observability.audit-stream/v1' });
  assert.deepEqual(ok.headers, { 'content-type': 'text/event-stream' });
  assert.equal(typeof ok.live?.frames, 'function');
  assert.equal(typeof ok.live?.close, 'function');
  assert.deepEqual(seen, [{
    sessionId: 'sess-live',
    query: { cursor: null, limit: 4, decision: 'deny', method: null, host: null, status: null, format: null },
  }]);

  // An empty query is a stream from the retained start.
  const fresh = gateway.handle({ method: 'GET', path: OBSERVABILITY_STREAM_ROUTE, headers });
  assert.equal(fresh.status, 200);
  assert.equal((seen[1]!.query as { cursor: number | null }).cursor, null);

  // Last-Event-ID supplies the cursor; both sources must agree.
  const resumed = gateway.handle({
    method: 'GET', path: OBSERVABILITY_STREAM_ROUTE, headers: { ...headers, 'last-event-id': '9' },
  });
  assert.equal(resumed.status, 200);
  assert.equal((seen[2]!.query as { cursor: number | null }).cursor, 9);
  const agreed = gateway.handle({
    method: 'GET', path: OBSERVABILITY_STREAM_ROUTE,
    headers: { ...headers, 'last-event-id': '9' }, query: { cursor: '9' },
  });
  assert.equal(agreed.status, 200);
  assert.equal((seen[3]!.query as { cursor: number | null }).cursor, 9);
  const conflict = gateway.handle({
    method: 'GET', path: OBSERVABILITY_STREAM_ROUTE,
    headers: { ...headers, 'last-event-id': '9' }, query: { cursor: '8' },
  });
  assert.equal(conflict.status, 400);
  assert.deepEqual(conflict.body, { code: OBSERVABILITY_ERRORS.QUERY });

  // An empty Last-Event-ID is absent, as the SSE standard treats it.
  const emptyHeader = gateway.handle({
    method: 'GET', path: OBSERVABILITY_STREAM_ROUTE,
    headers: { ...headers, 'last-event-id': '' }, query: { limit: '2' },
  });
  assert.equal(emptyHeader.status, 200);
  assert.equal((seen[4]!.query as { cursor: number | null }).cursor, null);

  for (const probe of [
    { headers: { ...headers, 'last-event-id': 'x' }, query: {} },
    { headers: { ...headers, 'last-event-id': '01' }, query: {} },
    { headers, query: { format: 'csv' } },
    { headers, query: { limit: ['1', '2'] } },
    { headers, query: { extra: '1' } },
  ]) {
    const refused = gateway.handle({
      method: 'GET', path: OBSERVABILITY_STREAM_ROUTE, ...probe,
    });
    assert.equal(refused.status, 400, JSON.stringify(probe));
    assert.deepEqual(refused.body, { code: OBSERVABILITY_ERRORS.QUERY });
  }
  assert.equal(seen.length, 5);

  for (const badWatch of [
    () => { throw new Error('locked'); },
    () => null,
    () => 'text',
    () => [{ close: () => {} }],
  ]) {
    const broken = gatewayOf({ observability: { snapshot: () => snapshot, watch: badWatch } });
    broken.openSession('sess-live');
    const refused = broken.handle({ method: 'GET', path: OBSERVABILITY_STREAM_ROUTE, headers });
    assert.equal(refused.status, 500);
    assert.deepEqual(refused.body, { code: STREAM_ERRORS.INTERNAL });
  }
});

test('the live observability stream yields validated frames and closes through the port', async () => {
  const updates = [streamUpdate('audit_page', page, '2'), streamUpdate('reset', { schema: 'x' })];
  const { watch, state } = asyncWatch(updates);
  const observed: unknown[] = [];
  const port = {
    tag: 'port-a',
    snapshot: () => snapshot,
    watch(this: { tag: string }, sessionId: string, query: unknown) {
      observed.push([this.tag, sessionId, query]);
      return watch;
    },
  };
  const gateway = gatewayOf({ observability: port });
  gateway.openSession('sess-live');
  const response = gateway.handle({
    method: 'GET', path: OBSERVABILITY_STREAM_ROUTE, headers: { 'x-operon-session': 'sess-live' },
  });
  const collected: unknown[] = [];
  for await (const update of response.live!.frames()) collected.push(update);
  assert.deepEqual(collected, updates);
  response.live!.close();
  assert.equal(state.closes, 1);
  assert.deepEqual(observed, [['port-a', 'sess-live', {
    cursor: null, limit: 50, decision: null, method: null, host: null, status: null, format: null,
  }]]);

  // An update outside the closed port vocabulary breaks the iteration.
  for (const badUpdate of [
    { event: 'end', data: {} }, { event: 'audit_page', data: null, id: '01' }, null, 'text',
  ]) {
    const broken = gatewayOf({
      observability: {
        snapshot: () => snapshot,
        watch: () => ({
          [Symbol.asyncIterator]: async function* () {
            yield { event: 'audit_page', data: page };
            yield badUpdate;
          },
          close: () => {},
        }),
      },
    });
    broken.openSession('sess-live');
    const opened = broken.handle({
      method: 'GET', path: OBSERVABILITY_STREAM_ROUTE, headers: { 'x-operon-session': 'sess-live' },
    });
    const got: unknown[] = [];
    await assert.rejects(async () => {
      for await (const update of opened.live!.frames()) got.push(update);
    }, isCode(STREAM_ERRORS.INTERNAL));
    assert.equal(got.length, 1);
  }
});

test('the live observability stream crosses the real HTTP adapter as SSE frames', async () => {
  const { watch } = asyncWatch([
    streamUpdate('audit_page', page, '2'),
    streamUpdate('reset', {
      schema: 'operon.playground.observability.audit-stream/v1', reason: 'CURSOR_GAP', oldestSeq: 5, newestSeq: 6,
    }),
  ]);
  const gateway = gatewayOf({ observability: { snapshot: () => snapshot, watch: () => watch } });
  gateway.openSession('sess-http');
  const server = createGatewayServer({ gateway });
  const { url } = await server.listen();
  try {
    const response = await fetch(`${url}${OBSERVABILITY_STREAM_ROUTE}?limit=1`, {
      headers: { 'x-operon-session': 'sess-http' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    const text = await response.text();
    assert.equal(text, 'retry: 3000\n\n'
      + 'id: 2\nevent: audit_page\ndata: {"schema":"operon.playground.observability.audit-page/v1","version":2,"total":0,"oldestSeq":0,"newestSeq":0,"nextCursor":null,"audit":[]}\n\n'
      + 'event: reset\ndata: {"schema":"operon.playground.observability.audit-stream/v1","reason":"CURSOR_GAP","oldestSeq":5,"newestSeq":6}\n\n'
      + 'event: end\ndata: {"schema":"operon.playground.observability.audit-stream/v1"}\n\n');

    const unknown = await fetch(`${url}${OBSERVABILITY_STREAM_ROUTE}?format=csv`, {
      headers: { 'x-operon-session': 'sess-http' },
    });
    assert.equal(unknown.status, 400);
    assert.deepEqual(await unknown.json(), { code: OBSERVABILITY_ERRORS.QUERY });
  } finally {
    await server.close();
  }
});

test('a live observability stream sends heartbeats and ends gracefully when the server closes', async () => {
  let closes = 0;
  const port = {
    snapshot: () => snapshot,
    watch: () => ({
      [Symbol.asyncIterator]: async function* () {
        yield { event: 'audit_page', data: page };
        await new Promise<void>(() => {});
      },
      close: () => { closes += 1; },
    }),
  };
  const gateway = gatewayOf({ observability: port });
  gateway.openSession('sess-hb');
  const server = createGatewayServer({ gateway, streamHeartbeatMs: 10 });
  const { url } = await server.listen();
  let shutdown = false;
  try {
    const response = await fetch(`${url}${OBSERVABILITY_STREAM_ROUTE}`, {
      headers: { 'x-operon-session': 'sess-hb' },
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const deadline = Date.now() + 2000;
    while (!text.includes(': keepalive') && Date.now() < deadline) {
      const step = await reader.read();
      assert.equal(step.done, false);
      text += decoder.decode(step.value, { stream: true });
    }
    assert.match(text, /^retry: 3000\n\nevent: audit_page\ndata: /);
    assert.match(text, /: keepalive\n\n/);

    const closing = server.close();
    shutdown = true;
    let tail = '';
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      tail += decoder.decode(step.value, { stream: true });
    }
    await closing;
    assert.match(tail, /event: end\ndata: \{"schema":"operon\.playground\.observability\.audit-stream\/v1"\}\n\n$/);
    assert.equal(closes, 1);
  } finally {
    if (!shutdown) await server.close();
  }
});

test('a disconnecting client closes the host watch and releases the stream', async () => {
  let closes = 0;
  const port = {
    snapshot: () => snapshot,
    watch: () => ({
      [Symbol.asyncIterator]: async function* () {
        yield { event: 'audit_page', data: page };
        await new Promise<void>(() => {});
      },
      close: () => { closes += 1; },
    }),
  };
  const gateway = gatewayOf({ observability: port });
  gateway.openSession('sess-abort');
  const server = createGatewayServer({ gateway, streamHeartbeatMs: 30 });
  const { url } = await server.listen();
  try {
    const controller = new AbortController();
    const response = await fetch(`${url}${OBSERVABILITY_STREAM_ROUTE}`, {
      headers: { 'x-operon-session': 'sess-abort' }, signal: controller.signal,
    });
    const reader = response.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    controller.abort();
    await assert.rejects(reader.read());
    const deadline = Date.now() + 2000;
    while (closes === 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
    }
    assert.equal(closes, 1);
  } finally {
    await server.close();
  }
});

test('a broken observability port ends the stream without a fabricated end frame', async () => {
  const cases = [
    {
      iterator: async function* () { yield { event: 'end', data: {} }; },
      includesPage: false,
    },
    {
      iterator: async function* () {
        yield { event: 'audit_page', data: page };
        throw new Error('port died');
      },
      includesPage: true,
    },
  ];
  for (const { iterator, includesPage } of cases) {
    let closes = 0;
    const gateway = gatewayOf({
      observability: {
        snapshot: () => snapshot,
        watch: () => ({
          [Symbol.asyncIterator]: iterator,
          close: () => { closes += 1; throw new Error('close failed'); },
        }),
      },
    });
    gateway.openSession('sess-broken');
    const server = createGatewayServer({ gateway });
    const { url } = await server.listen();
    try {
      const response = await fetch(`${url}${OBSERVABILITY_STREAM_ROUTE}`, {
        headers: { 'x-operon-session': 'sess-broken' },
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.equal(text.startsWith('retry: 3000\n\n'), true);
      assert.equal(text.includes('event: audit_page'), includesPage);
      assert.equal(text.includes('event: end'), false);
    } finally {
      await server.close();
    }
    assert.equal(closes, 1);
  }
});

test('the HTTP adapter validates live-stream options', () => {
  const gateway = gatewayOf();
  for (const options of [
    { streamHeartbeatMs: 0 }, { streamHeartbeatMs: 1.5 }, { streamHeartbeatMs: 'x' },
    { streamHeartbeatMs: 3600001 },
    { maxStreamBacklogBytes: 0 }, { maxStreamBacklogBytes: '10' }, { maxStreamBacklogBytes: 1073741825 },
  ]) {
    assert.throws(() => createGatewayServer({ gateway, ...options }), isCode(STREAM_ERRORS.CONFIG), JSON.stringify(options));
  }
  assert.equal(createGatewayServer({ gateway, streamHeartbeatMs: 1, maxStreamBacklogBytes: 1 }).server !== undefined, true);
});

test('a slow consumer is cut off at the backlog bound instead of buffering without limit', async () => {
  let yielded = 0;
  const payload = 'x'.repeat(1024 * 1024);
  const gateway = gatewayOf({
    observability: {
      snapshot: () => snapshot,
      watch: () => ({
        [Symbol.asyncIterator]: async function* () {
          for (let seq = 1; seq <= 16; seq += 1) {
            yielded += 1;
            yield { event: 'audit_page', data: payload, id: String(seq) };
          }
        },
        close: () => {},
      }),
    },
  });
  gateway.openSession('sess-slow');
  const server = createGatewayServer({ gateway, maxStreamBacklogBytes: 1024 });
  const { url } = await server.listen();
  try {
    const response = await fetch(`${url}${OBSERVABILITY_STREAM_ROUTE}`, {
      headers: { 'x-operon-session': 'sess-slow' },
    });
    assert.equal(response.status, 200);
    // Leave the body unread so the socket backlog builds and trips the bound.
    await new Promise<void>((resolve) => { setTimeout(resolve, 150); });
    const text = await response.text();
    const frames = text.split('event: audit_page').length - 1;
    assert.equal(frames >= 1, true);
    assert.equal(frames < 16, true);
    assert.equal(text.includes('event: end'), false);
    assert.equal(frames <= yielded, true);
  } finally {
    await server.close();
  }
});
