import test from 'node:test';
import assert from 'node:assert/strict';
import { PLAYGROUND_ERRORS, createTransport, createSessionStream } from '../dist/index.js';
import { startServer } from './server.ts';
import type { RecordedRequest, Reply } from './server.ts';

const bad = (value: unknown): never => value as never;

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};

interface SseReply extends Reply {
  problem?: Record<string, unknown>;
  raw?: string;
  status?: number;
}

const frame = ({ id, event, data }: { id?: unknown; event: string; data: unknown }): string =>
  `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function sseServer(handler: (req: RecordedRequest) => SseReply) {
  return startServer((req) => {
    if (req.path === '/gateway/stream') {
      const payload = handler(req);
      if (payload.problem !== undefined) return { status: payload.status ?? 404, body: payload.problem };
      return { status: 200, raw: payload.raw as string, headers: { 'content-type': 'text/event-stream' } };
    }
    return handler(req);
  });
}

test('stream client configuration is checked at construction', () => {
  assert.throws(() => createSessionStream(bad(null)), code(PLAYGROUND_ERRORS.CONFIG));
  const transport = createTransport({ baseUrl: 'http://x.test', fetchImpl: async () => new Response('{}') });
  assert.throws(() => createSessionStream({ transport, session: 'Bearer x' }), code(PLAYGROUND_ERRORS.TOKEN));
  assert.throws(() => createSessionStream({ transport, session: '' }), code(PLAYGROUND_ERRORS.SESSION));
});

test('a snapshot stream folds views, reports lsn and cursor, and emits events', async () => {
  const server = await sseServer(() => ({
    raw: `${frame({ id: 2, event: 'state_snapshot', data: { lsn: 2, views: { 'v-1': { kind: 'agent.run', lsn: 2, data: { ok: 1 } } }, digest: 'd' } })}${frame({ event: 'end', data: { asOfLsn: 2 } })}`,
  }));
  try {
    const transport = createTransport({ baseUrl: server.url, session: 'sess-1' });
    const client = createSessionStream({ transport, session: 'sess-1' });
    const seen: unknown[] = [];
    const result = await client.sync({ onEvent: (e) => seen.push(e.event) });
    assert.equal(result.resync, false);
    assert.equal(result.reason, null);
    assert.equal(result.lsn, 2);
    assert.equal(result.cursor, '2');
    assert.equal(result.ended, true);
    assert.equal(result.applied, 0);
    assert.equal((result.views['v-1'] as { data: { ok?: unknown } }).data.ok, 1);
    assert.deepEqual(seen, ['state_snapshot']);
    assert.equal(server.requests[0]!.headers['x-operon-session'], 'sess-1');
    assert.equal(server.requests[0]!.headers['last-event-id'], undefined);
  } finally {
    await server.close();
  }
});

test('an empty snapshot keeps a null cursor and folds an explicit delta that follows', async () => {
  const server = await sseServer(() => ({
    raw: `${frame({ event: 'state_snapshot', data: { lsn: 0, views: {}, digest: 'd' } })}${frame({ id: 1, event: 'state_delta', data: { seq: 1, type: 'ViewUpdated', viewId: 'v-1', payload: { kind: 'agent.run', lsn: 1, data: { a: 1 } } } })}${frame({ event: 'end', data: { asOfLsn: 1 } })}`,
  }));
  try {
    const client = createSessionStream({ transport: createTransport({ baseUrl: server.url, session: 's' }), session: 's' });
    const result = await client.sync();
    assert.equal(result.lsn, 1);
    assert.equal(result.cursor, '1');
    assert.equal(result.applied, 1);
    assert.deepEqual((result.views['v-1'] as { data?: unknown }).data, { a: 1 });

    const onlyEmpty = await sseServer(() => ({
      raw: `${frame({ event: 'state_snapshot', data: { lsn: 0, views: {}, digest: 'd' } })}${frame({ event: 'end', data: { asOfLsn: 0 } })}`,
    }));
    try {
      const empty = createSessionStream({ transport: createTransport({ baseUrl: onlyEmpty.url, session: 's' }), session: 's' });
      const emptyResult = await empty.sync({ lastEventId: '5' });
      assert.equal(emptyResult.lsn, 0);
      assert.equal(emptyResult.cursor, null);
      assert.equal(onlyEmpty.requests[0]!.headers['last-event-id'], '5');
    } finally {
      await onlyEmpty.close();
    }
  } finally {
    await server.close();
  }
});

test('a resume replays strictly after its cursor and skips a duplicate at the cursor', async () => {
  const server = await sseServer(() => ({
    raw: [
      frame({ id: 1, event: 'state_delta', data: { seq: 1, type: 'ViewUpdated', viewId: 'v-old', payload: { n: 1 } } }),
      frame({ id: 2, event: 'state_delta', data: { seq: 2, type: 'ViewUpdated', viewId: 'v-1', payload: { n: 2 } } }),
      frame({ id: 3, event: 'state_delta', data: { seq: 3, type: 'ViewUpdated', viewId: 'v-2', payload: { n: 3 } } }),
      frame({ event: 'end', data: { asOfLsn: 3 } }),
    ].join(''),
  }));
  try {
    const client = createSessionStream({ transport: createTransport({ baseUrl: server.url, session: 's' }), session: 's' });
    const result = await client.sync({ lastEventId: '1' });
    assert.equal(result.resync, false);
    assert.equal(result.applied, 2);
    assert.equal(result.views['v-old'], undefined, 'the duplicate at the cursor is not applied');
    assert.deepEqual(result.views['v-1'], { n: 2 });
    assert.deepEqual(result.views['v-2'], { n: 3 });
    assert.equal(result.cursor, '3');
    assert.equal(server.requests[0]!.headers['last-event-id'], '1');
  } finally {
    await server.close();
  }
});

test('gaps, mismatched frame ids and an end position disagreement ask for a resync', async () => {
  const snap = frame({ id: 1, event: 'state_snapshot', data: { lsn: 1, views: { a: 1 }, digest: 'd' } });
  const cases = {
    gap: `${snap}${frame({ id: 3, event: 'state_delta', data: { seq: 3, type: 'ViewUpdated', viewId: 'v', payload: {} } })}${frame({ event: 'end', data: { asOfLsn: 3 } })}`,
    snapshotId: `${frame({ id: 5, event: 'state_snapshot', data: { lsn: 2, views: {}, digest: 'd' } })}`,
    deltaId: `${snap}${frame({ id: 9, event: 'state_delta', data: { seq: 2, type: 'ViewUpdated', viewId: 'v', payload: {} } })}`,
    endMismatch: `${snap}${frame({ event: 'end', data: { asOfLsn: 4 } })}`,
  };
  for (const [name, raw] of Object.entries(cases)) {
    const one = await sseServer(() => ({ raw }));
    try {
      const oneClient = createSessionStream({ transport: createTransport({ baseUrl: one.url, session: 's' }), session: 's' });
      const result = await oneClient.sync();
      assert.equal(result.resync, true, name);
      assert.equal(result.reason, PLAYGROUND_ERRORS.RESYNC, name);
    } finally {
      await one.close();
    }
  }
});

test('a resumed delta without an id takes its seq as the cursor', async () => {
  const server = await sseServer(() => ({
    raw: `${frame({ event: 'state_delta', data: { seq: 1, type: 'ViewUpdated', viewId: 'v', payload: { a: 1 } } })}${frame({ event: 'end', data: { asOfLsn: 1 } })}`,
  }));
  try {
    const client = createSessionStream({ transport: createTransport({ baseUrl: server.url, session: 's' }), session: 's' });
    const result = await client.sync({ lastEventId: '0' });
    assert.equal(result.resync, false);
    assert.equal(result.cursor, '1');
    assert.equal(result.lsn, 1);
    assert.deepEqual(result.views.v, { a: 1 });
  } finally {
    await server.close();
  }
});

test('malformed frames are named SSE refusals', async () => {
  const bad = {
    unknownEvent: frame({ event: 'mystery', data: {} }),
    badJson: 'event: state_delta\ndata: {nope\n\n',
    snapshotNotObject: frame({ event: 'state_snapshot', data: [] }),
    snapshotBadLsn: frame({ event: 'state_snapshot', data: { lsn: -1, views: {} } }),
    snapshotBadViews: frame({ event: 'state_snapshot', data: { lsn: 1, views: [] } }),
    deltaNotObject: `${frame({ event: 'state_snapshot', data: { lsn: 0, views: {} } })}${frame({ event: 'state_delta', data: [] })}`,
    deltaBadSeq: `${frame({ event: 'state_snapshot', data: { lsn: 0, views: {} } })}${frame({ event: 'state_delta', data: { seq: 0, type: 'ViewUpdated', viewId: 'v', payload: 1 } })}`,
    deltaBadType: `${frame({ event: 'state_snapshot', data: { lsn: 0, views: {} } })}${frame({ event: 'state_delta', data: { seq: 1, type: 'Other', viewId: 'v', payload: 1 } })}`,
    deltaNoView: `${frame({ event: 'state_snapshot', data: { lsn: 0, views: {} } })}${frame({ event: 'state_delta', data: { seq: 1, type: 'ViewUpdated', viewId: '', payload: 1 } })}`,
    deltaNoPayload: `${frame({ event: 'state_snapshot', data: { lsn: 0, views: {} } })}${frame({ event: 'state_delta', data: { seq: 1, type: 'ViewUpdated', viewId: 'v' } })}`,
    endNotObject: `${frame({ event: 'state_snapshot', data: { lsn: 0, views: {} } })}${frame({ event: 'end', data: {} })}`,
  };
  for (const [name, raw] of Object.entries(bad)) {
    const server = await sseServer(() => ({ raw }));
    try {
      const client = createSessionStream({ transport: createTransport({ baseUrl: server.url, session: 's' }), session: 's' });
      await assert.rejects(client.sync(), code(PLAYGROUND_ERRORS.SSE), name);
    } finally {
      await server.close();
    }
  }
});

test('a bad cursor is refused before any socket opens, and a problem surfaces with its code', async () => {
  const server = await sseServer(() => ({ status: 404, problem: { code: 'E_GATEWAY_SESSION_UNKNOWN' } }));
  try {
    const client = createSessionStream({ transport: createTransport({ baseUrl: server.url, session: 's' }), session: 's' });
    await assert.rejects(client.sync({ lastEventId: 'abc' }), code(PLAYGROUND_ERRORS.CURSOR));
    assert.equal(server.requests.length, 0);
    await assert.rejects(client.sync(), code('E_GATEWAY_SESSION_UNKNOWN'));
  } finally {
    await server.close();
  }
});

test('fetchView, postAction and answerInterrupt speak the gateway and cluster routes', async () => {
  const server = await startServer((req) => {
    if (req.path === '/gateway/snapshot/v-1') {
      return { status: 200, body: { snapshot: { viewId: 'v-1', lsn: 4, payload: { kind: 'agent.run' }, digest: 'd' } } };
    }
    if (req.path === '/gateway/snapshot/broken') return { status: 200, body: { snapshot: { viewId: 'other' } } };
    if (req.path === '/gateway/snapshot/array') return { status: 200, body: [1, 2] };
    if (req.path === '/gateway/actions') return { status: 202, body: { forwarded: true, opId: 'op-1' } };
    if (req.path === '/runs/run-1/ask/q-1/answer') return { status: 200, body: { accepted: true } };
    return { status: 404, body: { code: 'E_CLUSTER_ROUTE_UNKNOWN' } };
  });
  try {
    const transport = createTransport({ baseUrl: server.url, session: 'sess-9' });
    const client = createSessionStream({ transport, session: 'sess-9' });
    const view = await client.fetchView({ viewId: 'v-1' });
    assert.equal(view.lsn, 4);
    await assert.rejects(client.fetchView({ viewId: 'broken' }), code(PLAYGROUND_ERRORS.VIEW));
    await assert.rejects(client.fetchView({ viewId: 'array' }), code(PLAYGROUND_ERRORS.VIEW));
    await assert.rejects(client.fetchView(bad({})), code(PLAYGROUND_ERRORS.VIEW));

    const action = await client.postAction({ actionId: 'view.select', resource: { type: 'view', id: 'v-1' }, args: { selection: { step: 1 } } }) as { forwarded?: unknown };
    assert.equal(action.forwarded, true);
    assert.equal((server.requests.at(-1)!.body as Record<string, unknown>).actionId, 'view.select');
    await assert.rejects(client.postAction({ actionId: '' }), code(PLAYGROUND_ERRORS.CONFIG));

    const answered = await client.answerInterrupt({ runId: 'run-1', interruptId: 'q-1', body: { answerId: 'ans-1', value: 1 } }) as { accepted?: unknown };
    assert.equal(answered.accepted, true);
    assert.equal((server.requests.at(-1)!.body as Record<string, unknown>).answerId, 'ans-1');
    await assert.rejects(client.answerInterrupt(bad({ runId: 'run-1', body: {} })), code(PLAYGROUND_ERRORS.ANSWER));
    await assert.rejects(client.answerInterrupt(bad({ runId: 'run-1', interruptId: 'q-1', body: null })), code(PLAYGROUND_ERRORS.ANSWER));
  } finally {
    await server.close();
  }
});
