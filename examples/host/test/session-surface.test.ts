import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOST_ERRORS, SESSION_SURFACE_PATHS, createSessionSurfaceHost,
} from '../dist/index.js';

const obj = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;
const first = (reply: { body: unknown }): Record<string, unknown> => obj(obj(obj(reply.body).results as unknown[])[0]);

const expectInput = (error: unknown): boolean => {
  assert.equal((error as { code?: unknown }).code, HOST_ERRORS.INPUT);
  return true;
};

const recordingMemory = (impl?: (request: Record<string, unknown>) => unknown) => {
  const requests: Record<string, unknown>[] = [];
  const memory = {
    provider: {
      recall: async (request: Record<string, unknown>) => {
        requests.push(request);
        if (impl !== undefined) return impl(request);
        return { items: [{ id: 'm1', text: 'remembered' }] };
      },
    },
  };
  return { memory, requests };
};

test('session surface options and route table are closed', () => {
  assert.deepEqual(SESSION_SURFACE_PATHS, {
    turns: '/sessions/turns', summary: '/sessions/summary', recall: '/sessions/recall',
  });
  assert.throws(() => createSessionSurfaceHost(null as never), expectInput);
  assert.throws(() => createSessionSurfaceHost([] as never), expectInput);
  assert.throws(() => createSessionSurfaceHost({ extra: 1 } as never), expectInput);
  assert.throws(() => createSessionSurfaceHost({ memory: 5 } as never), expectInput);
  assert.throws(() => createSessionSurfaceHost({ memory: { provider: {} } } as never), expectInput);
  assert.ok(createSessionSurfaceHost());
  assert.ok(createSessionSurfaceHost({ memory: null }));
  const { memory } = recordingMemory();
  assert.ok(createSessionSurfaceHost({ memory: memory as never }));
  const exploding = { get provider(): never { throw 'provider is not an error'; } };
  assert.throws(() => createSessionSurfaceHost({ memory: exploding as never }), expectInput);
});

test('surface defaults a missing method and names a turn failure without a node code', async () => {
  const host = createSessionSurfaceHost();
  const summary = await host.handle({ path: '/sessions/summary', query: { sessionId: 'session-9' } });
  assert.equal(summary.status, 200);
  assert.equal(first(summary).sessionId, 'session-9');

  const trap = {
    sessionId: 'session-1',
    role: 'user',
    get text(): string { throw new Error('field exploded'); },
  };
  const failed = await host.handle({ method: 'POST', path: '/sessions/turns', body: trap });
  assert.equal(failed.status, 502);
  assert.equal(obj(failed.body).code, HOST_ERRORS.SESSION_FAILED);
  assert.equal(obj(failed.body).message, 'field exploded');
});

test('turns, listing and summary share one ledger across sessions', async () => {
  const host = createSessionSurfaceHost();
  const firstTurn = await host.handle({
    method: 'POST', path: '/sessions/turns', body: { sessionId: 'session-1', role: 'user', text: 'hello' },
  });
  assert.equal(firstTurn.status, 200);
  const turn = first(firstTurn);
  assert.equal(turn.schema, 'operon.session.turn/1');
  assert.equal(turn.sessionId, 'session-1');
  assert.equal(turn.ordinal, 0);
  assert.equal(turn.role, 'user');
  assert.equal(turn.text, 'hello');
  assert.equal(typeof turn.at, 'number');
  assert.match(String(turn.digest), /^[0-9a-f]{64}$/);

  const second = await host.handle({
    method: 'POST',
    path: '/sessions/turns',
    body: {
      sessionId: 'session-1',
      role: 'assistant',
      text: 'hi back',
      at: 42,
      origin: 'browser',
      skillRef: { skillId: 'skill-1', op: 'read' },
      meta: { agentId: 'agent-1', model: 'deepseek-chat' },
    },
  });
  assert.equal(second.status, 200);
  assert.equal(first(second).ordinal, 1);
  assert.equal(first(second).at, 42);

  const listed = await host.handle({
    method: 'GET', path: '/sessions/turns', query: { sessionId: 'session-1' },
  });
  assert.equal(listed.status, 200);
  const turns = first(listed).turns as Record<string, unknown>[];
  assert.equal(turns.length, 2);
  assert.deepEqual(turns.map((item) => item.ordinal), [0, 1]);

  const summary = await host.handle({
    method: 'GET', path: '/sessions/summary?ignored=1', query: { sessionId: 'session-1' },
  });
  assert.equal(summary.status, 200);
  const state = first(summary);
  assert.equal(state.sessionId, 'session-1');
  assert.equal(state.turns, 2);
  assert.equal(state.pending, 2);
  assert.equal(state.nextOrdinal, 2);
  assert.equal(state.lastDigest, turns[1]?.digest);
  assert.equal(state.lastAt, 42);

  await host.handle({
    method: 'POST', path: '/sessions/turns', body: { sessionId: 'session-2', role: 'system', text: 'other' },
  });
  const other = first(await host.handle({
    method: 'GET', path: '/sessions/summary', query: { sessionId: 'session-2' },
  }));
  assert.equal(other.turns, 1);
  assert.equal(other.nextOrdinal, 1);
  const unknown = first(await host.handle({
    method: 'GET', path: '/sessions/summary', query: { sessionId: 'session-unknown' },
  }));
  assert.deepEqual(unknown, {
    sessionId: 'session-unknown', turns: 0, pending: 0, nextOrdinal: 0, lastDigest: null, lastAt: null,
  });
  const untouched = first(await host.handle({
    method: 'GET', path: '/sessions/turns', query: { sessionId: 'session-1' },
  }));
  assert.equal((untouched.turns as unknown[]).length, 2);

  for (const query of [undefined, null, [], {}, { sessionId: 'session-1', extra: '1' }, { sessionId: 7 },
    { sessionId: '' }, { sessionId: 'bad id' }]) {
    await assert.rejects(host.handle({ method: 'GET', path: '/sessions/turns', query: query as never }), expectInput);
    await assert.rejects(host.handle({ method: 'GET', path: '/sessions/summary', query: query as never }), expectInput);
  }
  for (const body of [null, 'x', [], { sessionId: 'session-1', role: 'user', text: 't', extra: 1 },
    { role: 'user', text: 't' }, { sessionId: 'session-1', role: 'ghost', text: 't' },
    { sessionId: 'session-1', role: 'user' }, { sessionId: 'bad id', role: 'user', text: 't' }]) {
    await assert.rejects(host.handle({ method: 'POST', path: '/sessions/turns', body }), expectInput);
  }
  for (const request of [
    { method: 'GET', path: '/sessions/recall' },
    { method: 'POST', path: '/sessions/summary' },
    { method: 'GET', path: '/unknown' },
    { method: 'DELETE', path: '/sessions/turns', query: { sessionId: 'session-1' } },
  ]) {
    const reply = await host.handle(request as never);
    assert.equal(reply.status, 404);
    assert.equal(obj(reply.body).code, HOST_ERRORS.INPUT);
  }
});

test('recall is refused as unwired without a memory host and validates input first', async () => {
  const host = createSessionSurfaceHost();
  await host.handle({
    method: 'POST', path: '/sessions/turns', body: { sessionId: 'session-1', role: 'user', text: 'hello' },
  });
  const unwired = await host.handle({
    method: 'POST', path: '/sessions/recall', body: { sessionId: 'session-1', query: 'hello' },
  });
  assert.equal(unwired.status, 501);
  assert.equal(obj(unwired.body).code, HOST_ERRORS.SESSION_UNWIRED);
  assert.equal(obj(unwired.body).retryable, false);
  assert.equal(typeof obj(unwired.body).message, 'string');

  for (const body of [null, 'x', [], { sessionId: 'session-1', query: 'hello', extra: 1 },
    { query: 'hello' }, { sessionId: '', query: 'hello' }, { sessionId: 'session-1' },
    { sessionId: 'session-1', query: '   ' }]) {
    await assert.rejects(host.handle({ method: 'POST', path: '/sessions/recall', body }), expectInput);
  }
});

test('recall forwards the closed context and maps memory failures', async () => {
  const { memory, requests } = recordingMemory();
  const host = createSessionSurfaceHost({ memory: memory as never });
  await host.handle({
    method: 'POST', path: '/sessions/turns', body: { sessionId: 'session-1', role: 'user', text: 'hello' },
  });
  const full = await host.handle({
    method: 'POST',
    path: '/sessions/recall',
    body: {
      sessionId: 'session-1',
      query: 'hello',
      scope: 'session',
      limit: 3,
      ticket: { schema: 'operon.memory.ticket/1', token: 't1' },
    },
  });
  assert.equal(full.status, 200);
  const result = first(full);
  assert.equal(result.sessionId, 'session-1');
  assert.deepEqual(result.context, { sessionId: 'session-1', scope: 'session', beforeTurn: 1 });
  assert.deepEqual(result.recalled, { items: [{ id: 'm1', text: 'remembered' }] });
  const forwarded = requests[0]!;
  assert.equal(forwarded.contract, 'operon.memory.provider');
  assert.equal(forwarded.scope, 'remote');
  assert.equal(forwarded.query, 'hello');
  assert.equal(forwarded.limit, 3);
  assert.deepEqual(forwarded.ticket, { schema: 'operon.memory.ticket/1', token: 't1' });
  assert.equal(forwarded.owner, null);
  assert.equal(forwarded.deviceId, null);
  assert.deepEqual(forwarded.context, { sessionId: 'session-1', scope: 'session', beforeTurn: 1 });

  const minimal = await host.handle({
    method: 'POST', path: '/sessions/recall', body: { sessionId: 'session-1', query: 'hello' },
  });
  assert.equal(minimal.status, 200);
  assert.deepEqual(first(minimal).context, { sessionId: 'session-1', scope: 'all', beforeTurn: 1 });
  assert.equal(requests[1]?.limit, 8);
  assert.equal(requests[1]?.ticket, null);

  for (const body of [
    { sessionId: 'session-1', query: 'q', scope: 'global' },
    { sessionId: 'session-1', query: 'q', limit: 0 },
    { sessionId: 'session-1', query: 'q', ticket: 'x' },
    { sessionId: 'bad id', query: 'q' },
  ]) {
    await assert.rejects(host.handle({ method: 'POST', path: '/sessions/recall', body }), expectInput);
  }

  const throwing = createSessionSurfaceHost({
    memory: recordingMemory(() => { throw new Error('memory down'); }).memory as never,
  });
  await throwing.handle({
    method: 'POST', path: '/sessions/turns', body: { sessionId: 'session-1', role: 'user', text: 'hello' },
  });
  const failed = await throwing.handle({
    method: 'POST', path: '/sessions/recall', body: { sessionId: 'session-1', query: 'hello' },
  });
  assert.equal(failed.status, 502);
  assert.equal(obj(failed.body).code, HOST_ERRORS.SESSION_FAILED);

  const malformed = createSessionSurfaceHost({
    memory: recordingMemory(() => 'not-an-object').memory as never,
  });
  const bad = await malformed.handle({
    method: 'POST', path: '/sessions/recall', body: { sessionId: 'session-1', query: 'hello' },
  });
  assert.equal(bad.status, 502);
  assert.equal(obj(bad.body).code, HOST_ERRORS.SESSION_FAILED);
});
