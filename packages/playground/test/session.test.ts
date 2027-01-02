import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS, SESSION_ENTRY_PATHS, createSessionEntry, createTransport,
} from '../dist/index.js';
import { startHost, ok, problem } from './server.ts';
import type { Handler, Reply, TestServer } from './server.ts';

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};

const digest = (letter: string): string => letter.repeat(64);

const TURN = {
  schema: 'operon.session.turn/1',
  sessionId: 'session-1',
  ordinal: 0,
  role: 'user',
  text: 'hello session',
  at: 100,
  digest: digest('a'),
};

const FULL_TURN = {
  ...TURN,
  ordinal: 1,
  role: 'assistant',
  text: 'hi back',
  at: 150,
  digest: digest('b'),
  origin: 'browser',
  skillRef: { skillId: 'skill-1', op: 'read' },
  meta: { agentId: 'agent-1', model: 'deepseek-chat' },
};

const SUMMARY = {
  sessionId: 'session-1',
  turns: 2,
  pending: 1,
  nextOrdinal: 2,
  lastDigest: digest('c'),
  lastAt: 150,
};

const EMPTY_SUMMARY = {
  sessionId: 'session-1',
  turns: 0,
  pending: 0,
  nextOrdinal: 0,
  lastDigest: null,
  lastAt: null,
};

const CONTEXT = { sessionId: 'session-1', scope: 'all', beforeTurn: 2 };

const RECALL = {
  sessionId: 'session-1',
  context: CONTEXT,
  recalled: { items: [{ id: 'm1', text: 'remembered' }] },
};

const liveTransport = () => ({ requestEnvelope: async () => ok(TURN) }) as never;

type Routes = Record<string, Reply | Handler>;

async function withEntry(
  fn: (ctx: { entry: ReturnType<typeof createSessionEntry>; host: TestServer & { serve(handler: Handler): void } }) => Promise<void>,
  routes: Routes = {},
): Promise<void> {
  const host = await startHost();
  const table: Routes = {
    'POST /sessions/turns': ok(TURN),
    'GET /sessions/turns': ok({ sessionId: 'session-1', turns: [TURN] }),
    'GET /sessions/summary': ok(SUMMARY),
    'POST /sessions/recall': ok(RECALL),
    ...routes,
  };
  host.serve((req) => {
    const key = `${req.method} ${req.path}`;
    const route = table[key];
    if (route === undefined) return { status: 404, body: { code: 'E_CLUSTER_ROUTE_UNKNOWN' } };
    return typeof route === 'function' ? route(req) : route;
  });
  try {
    const transport = createTransport({ baseUrl: host.url, session: 'sess-1' });
    await fn({ entry: createSessionEntry({ transport, sessionId: 'session-1' }), host });
  } finally {
    await host.close();
  }
}

test('the session entry validates closed options and starts empty', () => {
  for (const bad of [null, undefined, 5, 'x', {}, { transport: {} }, { transport: liveTransport(), extra: 1 }]) {
    assert.throws(() => createSessionEntry(bad as never), code(PLAYGROUND_ERRORS.CONFIG));
  }
  for (const badId of [undefined, '', 'bad id', 'x'.repeat(129), 'user@example.com', 'sk-secretvalue', 7]) {
    assert.throws(
      () => createSessionEntry({ transport: liveTransport(), sessionId: badId as never }),
      code(PLAYGROUND_ERRORS.SESSION),
    );
  }
  const entry = createSessionEntry({ transport: liveTransport(), sessionId: 'session-1' });
  assert.equal(entry.sessionId, 'session-1');
  assert.deepEqual(entry.getState(), { sessionId: 'session-1', turns: [], summary: null, recall: null });
  assert.ok(Object.isFrozen(entry));
  assert.ok(Object.isFrozen(entry.getState()));
  assert.deepEqual(SESSION_ENTRY_PATHS, {
    turns: '/sessions/turns', summary: '/sessions/summary', recall: '/sessions/recall',
  });
});

test('appendTurn passes the session id explicitly, validates input and reply shapes', async () => {
  await withEntry(async ({ entry, host }) => {
    const seen: Array<Record<string, unknown>> = [];
    host.serve((req) => {
      if (req.method === 'POST' && req.path === '/sessions/turns') {
        seen.push(req.body as Record<string, unknown>);
        const body = req.body as { sessionId?: string } | null;
        if (body?.sessionId === 'session-2') {
          return ok({ ...TURN, sessionId: 'session-2', ordinal: 0, text: 'second session' });
        }
        return ok(seen.length === 1 ? FULL_TURN : TURN);
      }
      return { status: 404, body: { code: 'E_CLUSTER_ROUTE_UNKNOWN' } };
    });

    const first = await entry.appendTurn({
      role: 'assistant',
      text: 'hi back',
      origin: 'browser',
      skillRef: { skillId: 'skill-1', op: 'read' },
      meta: { agentId: 'agent-1', model: 'deepseek-chat' },
    });
    assert.deepEqual(first, FULL_TURN);
    assert.ok(Object.isFrozen(first));
    assert.deepEqual(seen[0], {
      sessionId: 'session-1',
      role: 'assistant',
      text: 'hi back',
      origin: 'browser',
      skillRef: { skillId: 'skill-1', op: 'read' },
      meta: { agentId: 'agent-1', model: 'deepseek-chat' },
    });
    assert.equal(entry.getState().turns.length, 1);
    assert.equal(entry.getState().turns[0]?.ordinal, 1);

    const plain = await entry.appendTurn({ role: 'user', text: 'hello session' });
    assert.deepEqual(plain, TURN);
    assert.equal('origin' in plain, false);
    assert.equal('skillRef' in plain, false);
    assert.equal('meta' in plain, false);
    assert.deepEqual(seen[1], { sessionId: 'session-1', role: 'user', text: 'hello session' });
    assert.equal(entry.getState().turns.length, 2);

    const other = await entry.appendTurn({ sessionId: 'session-2', role: 'user', text: 'second session' });
    assert.equal(other.sessionId, 'session-2');
    assert.deepEqual(seen[2], { sessionId: 'session-2', role: 'user', text: 'second session' });
    assert.equal(entry.getState().sessionId, 'session-2');
    assert.deepEqual(entry.getState().turns, [other]);

    const before = seen.length;
    for (const bad of [null, 'x', [], { role: 'user', text: 't', extra: 1 },
      { role: 'user', text: '' }, { role: 'ghost', text: 't' }, { role: 'user' },
      { sessionId: 'bad id', role: 'user', text: 't' }, { role: 'user', text: 't', origin: 'cloud' },
      { role: 'user', text: 't', skillRef: 'x' },
      { role: 'user', text: 't', skillRef: { skillId: 's', op: 'write' } },
      { role: 'user', text: 't', skillRef: { skillId: '', op: 'read' } },
      { role: 'user', text: 't', skillRef: { skillId: 's', op: 'read', extra: 1 } },
      { role: 'user', text: 't', meta: 'x' },
      { role: 'user', text: 't', meta: { extra: 1 } },
      { role: 'user', text: 't', meta: { model: 5 } },
    ]) {
      const expected = (bad as { sessionId?: unknown } | null)?.sessionId === 'bad id'
        ? PLAYGROUND_ERRORS.SESSION
        : PLAYGROUND_ERRORS.ENTRY;
      await assert.rejects(entry.appendTurn(bad as never), code(expected));
    }
    assert.equal(seen.length, before);

    const replies: unknown[] = [
      5,
      { ...TURN, extra: 1 },
      { ...TURN, schema: 'operon.session.turn/0' },
      { ...TURN, sessionId: 'session-2' },
      { ...TURN, ordinal: -1 },
      { ...TURN, ordinal: 1.5 },
      { ...TURN, role: 'ghost' },
      { ...TURN, text: '' },
      { ...TURN, at: -1 },
      { ...TURN, digest: 'abc' },
      { ...TURN, origin: 'cloud' },
      { ...TURN, skillRef: 'x' },
      { ...TURN, skillRef: { skillId: 's', op: 'write' } },
      { ...TURN, skillRef: { skillId: 's', op: 'read', extra: 1 } },
      { ...TURN, meta: 5 },
      { ...TURN, meta: { extra: 1 } },
      { ...TURN, meta: { model: 5 } },
    ];
    for (const reply of replies) {
      host.serve(() => ok(reply));
      await assert.rejects(entry.appendTurn({ role: 'user', text: 't' }), code(PLAYGROUND_ERRORS.ENTRY));
    }
  });
});

test('listTurns builds the explicit query and demands strictly increasing ordinals', async () => {
  await withEntry(async ({ entry, host }) => {
    const seen: Array<{ query: Record<string, string> }> = [];
    host.serve((req) => {
      seen.push({ query: req.query });
      if (req.query.sessionId === 'session-2') {
        return ok({ sessionId: 'session-2', turns: [{ ...TURN, sessionId: 'session-2', ordinal: 0 }] });
      }
      return ok({ sessionId: 'session-1', turns: [TURN, FULL_TURN] });
    });
    const list = await entry.listTurns();
    assert.deepEqual(list, [TURN, FULL_TURN]);
    assert.deepEqual(seen[0]?.query, { sessionId: 'session-1' });
    assert.equal(entry.getState().turns.length, 2);

    const other = await entry.listTurns('session-2');
    assert.equal(other.length, 1);
    assert.equal(other[0]?.sessionId, 'session-2');
    assert.deepEqual(seen[1]?.query, { sessionId: 'session-2' });
    assert.equal(entry.getState().sessionId, 'session-2');
    assert.equal(entry.getState().turns.length, 1);

    await assert.rejects(entry.listTurns('bad id'), code(PLAYGROUND_ERRORS.SESSION));
    assert.equal(seen.length, 2);

    const replies: unknown[] = [
      5,
      { sessionId: 'session-1', turns: [], extra: 1 },
      { sessionId: 'session-2', turns: [] },
      { sessionId: 'session-1' },
      { sessionId: 'session-1', turns: 'x' },
      { sessionId: 'session-1', turns: [TURN, TURN] },
      { sessionId: 'session-1', turns: [FULL_TURN, TURN] },
      { sessionId: 'session-1', turns: [{ ...TURN, ordinal: -1 }] },
    ];
    for (const reply of replies) {
      host.serve(() => ok(reply));
      await assert.rejects(entry.listTurns(), code(PLAYGROUND_ERRORS.ENTRY));
    }
  });
});

test('summary reports null digests and validates every field', async () => {
  await withEntry(async ({ entry, host }) => {
    const queries: Array<Record<string, string>> = [];
    host.serve((req) => {
      queries.push(req.query);
      if (req.query.sessionId === 'session-2') return ok({ ...EMPTY_SUMMARY, sessionId: 'session-2' });
      return ok(SUMMARY);
    });
    const first = await entry.summary();
    assert.deepEqual(first, SUMMARY);
    assert.equal(entry.getState().summary?.turns, 2);
    const empty = await entry.summary('session-2');
    assert.deepEqual(empty, { ...EMPTY_SUMMARY, sessionId: 'session-2' });
    assert.deepEqual(queries, [{ sessionId: 'session-1' }, { sessionId: 'session-2' }]);
    assert.equal(entry.getState().sessionId, 'session-2');

    await assert.rejects(entry.summary('bad id'), code(PLAYGROUND_ERRORS.SESSION));
    assert.equal(queries.length, 2);

    const replies: unknown[] = [
      5,
      { ...SUMMARY, extra: 1 },
      { ...SUMMARY, sessionId: 'session-2' },
      { ...SUMMARY, turns: -1 },
      { ...SUMMARY, pending: -1 },
      { ...SUMMARY, turns: 1, pending: 2 },
      { ...SUMMARY, nextOrdinal: -1 },
      { ...SUMMARY, lastDigest: undefined },
      { ...SUMMARY, lastDigest: 'xyz' },
      { ...SUMMARY, lastAt: undefined },
      { ...SUMMARY, lastAt: -1 },
    ];
    for (const reply of replies) {
      host.serve(() => ok(reply));
      await assert.rejects(entry.summary(), code(PLAYGROUND_ERRORS.ENTRY));
    }
  });
});

test('recall sends the closed body and validates context and recalled', async () => {
  await withEntry(async ({ entry, host }) => {
    const bodies: Array<Record<string, unknown>> = [];
    host.serve((req) => {
      bodies.push(req.body as Record<string, unknown>);
      const body = req.body as { scope?: string };
      if (body?.scope === 'session') {
        return ok({
          ...RECALL,
          context: { sessionId: 'session-1', scope: 'session', beforeTurn: 2, turn: 2 },
        });
      }
      return ok(RECALL);
    });
    const minimal = await entry.recall({ query: 'hello' });
    assert.deepEqual(minimal, RECALL);
    assert.equal(entry.getState().recall?.context.beforeTurn, 2);
    assert.ok(Object.isFrozen(minimal));
    assert.deepEqual(bodies[0], { sessionId: 'session-1', query: 'hello' });

    const full = await entry.recall({
      sessionId: 'session-1',
      query: 'hello',
      scope: 'session',
      limit: 4,
      ticket: { schema: 'operon.memory.ticket/1', token: 't1' },
    });
    assert.equal(full.context.scope, 'session');
    assert.equal(full.context.turn, 2);
    assert.deepEqual(bodies[1], {
      sessionId: 'session-1',
      query: 'hello',
      scope: 'session',
      limit: 4,
      ticket: { schema: 'operon.memory.ticket/1', token: 't1' },
    });

    const before = bodies.length;
    for (const bad of [null, 'x', { query: 'q', extra: 1 }, { query: '' }, { query: 'x'.repeat(513) },
      { query: 'q', scope: 'global' }, { query: 'q', limit: 0 }, { query: 'q', limit: 65 },
      { query: 'q', limit: 1.5 }, { query: 'q', ticket: 'x' }, { query: 'q', ticket: { extra: 1 } },
      { query: 'q', ticket: { schema: 's' } }, { query: 'q', ticket: { schema: '', token: 't' } },
      { query: 'q', ticket: { schema: 's', token: '' } },
    ]) {
      await assert.rejects(entry.recall(bad as never), code(PLAYGROUND_ERRORS.ENTRY));
    }
    await assert.rejects(
      entry.recall({ sessionId: 'bad id', query: 'q' }),
      code(PLAYGROUND_ERRORS.SESSION),
    );
    assert.equal(bodies.length, before);

    const replies: unknown[] = [
      5,
      { ...RECALL, extra: 1 },
      { ...RECALL, sessionId: 'session-2' },
      { ...RECALL, context: 'x' },
      { ...RECALL, context: { ...CONTEXT, extra: 1 } },
      { ...RECALL, context: { ...CONTEXT, sessionId: 'session-2' } },
      { ...RECALL, context: { ...CONTEXT, scope: 'global' } },
      { ...RECALL, context: { ...CONTEXT, beforeTurn: undefined } },
      { ...RECALL, context: { ...CONTEXT, beforeTurn: -1 } },
      { ...RECALL, context: { ...CONTEXT, turn: -1 } },
      { ...RECALL, recalled: 'x' },
      { ...RECALL, recalled: [] },
    ];
    for (const reply of replies) {
      host.serve(() => ok(reply));
      await assert.rejects(entry.recall({ query: 'hello' }), code(PLAYGROUND_ERRORS.ENTRY));
    }
  });
});

test('the session entry speaks to a real socket with the transport session header', async () => {
  let failing = false;
  const host = await startHost();
  host.serve((req) => {
    if (req.method === 'GET' && req.path === '/sessions/summary') {
      if (req.query.sessionId === 'session-1') return ok(SUMMARY);
      return { status: 400, body: { code: 'E_HOST_INPUT', message: 'bad session' } };
    }
    if (req.method === 'POST' && req.path === '/sessions/turns') return ok(TURN);
    if (req.method === 'POST' && req.path === '/sessions/recall') {
      if (failing) return problem('E_HOST_SESSION_UNWIRED', 501);
      return ok(RECALL);
    }
    return { status: 404, body: { code: 'E_CLUSTER_ROUTE_UNKNOWN' } };
  });
  try {
    const transport = createTransport({ baseUrl: host.url, session: 'sess-1' });
    const entry = createSessionEntry({ transport, sessionId: 'session-1' });
    await entry.appendTurn({ role: 'user', text: 'hello session' });
    const summary = await entry.summary();
    assert.equal(summary.nextOrdinal, 2);
    await entry.recall({ query: 'hello' });
    assert.equal(host.requests[0]?.method, 'POST');
    assert.equal(host.requests[0]?.path, '/sessions/turns');
    assert.equal(host.requests[0]?.headers['x-operon-session'], 'sess-1');
    assert.equal(host.requests[1]?.path, '/sessions/summary');
    assert.deepEqual(host.requests[1]?.query, { sessionId: 'session-1' });
    assert.equal(host.requests[2]?.path, '/sessions/recall');
    failing = true;
    await assert.rejects(entry.recall({ query: 'hello' }), code('E_HOST_SESSION_UNWIRED'));
    await assert.rejects(entry.summary('session-unknown'), code('E_HOST_INPUT'));
  } finally {
    await host.close();
  }
});
