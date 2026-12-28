import test from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_ERRORS } from '@agentix-e/operon-specs';
import { agent as __agent } from '@agentix-e/operon-runtime';
type MemoryProposeRequest = __agent.MemoryProposeRequest;
type MemoryRecallRequest = __agent.MemoryRecallRequest;
import { BrowserError, createHttpMemoryRemote } from '../dist/index.js';
import type { FetchLike } from '../dist/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectConfig = (fn: () => unknown): void => {
  assert.throws(fn, (error) => error instanceof BrowserError && codeOf(error) === BROWSER_ERRORS.AGENT_CONFIG);
};

const recallRequest = {
  contract: 'operon.memory.provider', schema: 'operon.memory.request/1', scope: 'remote',
  query: 'alpha', limit: 4, ticket: null, owner: null, deviceId: null, context: null,
} as MemoryRecallRequest;
const proposeRequest = {
  contract: 'operon.memory.provider', schema: 'operon.memory.request/1',
  entry: { id: null, text: 'alpha' }, owner: null, deviceId: null, context: null,
} as MemoryProposeRequest;

test('createHttpMemoryRemote validates its configuration', () => {
  for (const bad of [null, 'x', [], 7]) expectConfig(() => createHttpMemoryRemote(bad));
  expectConfig(() => createHttpMemoryRemote({ baseUrl: 'http://h', session: 's', extra: 1 }));
  for (const baseUrl of [7, '', '   ', '///']) {
    expectConfig(() => createHttpMemoryRemote({ baseUrl, session: 's' }));
  }
  for (const session of [7, '', '   ']) {
    expectConfig(() => createHttpMemoryRemote({ baseUrl: 'http://h', session }));
  }
  expectConfig(() => createHttpMemoryRemote({ baseUrl: 'http://h', session: 's', fetch: 7 }));
  const remote = createHttpMemoryRemote({ baseUrl: 'http://h', session: 's', fetch: async () => ({ ok: true, json: async () => ({}) }) });
  assert.equal(typeof remote.recall, 'function');
  assert.equal(typeof remote.propose, 'function');
});

test('http memory remote posts closed envelopes with the session header and returns the payload', async () => {
  const calls: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
  let reply: unknown = { items: [{ id: 'r1', text: 'alpha far' }] };
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => reply };
  };
  const remote = createHttpMemoryRemote({ baseUrl: 'http://127.0.0.1:9///', session: 'sess-1', fetch });
  assert.deepEqual(await remote.recall(recallRequest), reply);
  assert.equal(calls[0]!.url, 'http://127.0.0.1:9/node/memory/recall');
  assert.deepEqual(calls[0]!.init, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-operon-session': 'sess-1' },
    body: JSON.stringify(recallRequest),
  });
  reply = { admitted: true, id: 'mem-1', reason: 'stored' };
  assert.deepEqual(await remote.propose(proposeRequest), reply);
  assert.equal(calls[1]!.url, 'http://127.0.0.1:9/node/memory/propose');
  assert.equal(calls[1]!.init.body, JSON.stringify(proposeRequest));
  assert.equal(JSON.stringify(calls[1]!.init).includes('Bearer'), false);
});

test('http memory remote fails closed on transport, status, JSON and envelope failures', async () => {
  const remoteWith = (fetch: FetchLike) =>
    createHttpMemoryRemote({ baseUrl: 'http://127.0.0.1:9', session: 'sess-1', fetch });

  const refused = remoteWith(async () => ({ ok: false, json: async () => ({}) }));
  await assert.rejects(async () => await refused.recall(recallRequest), (error: unknown) =>
    expectTransportCode(error));

  const throws = remoteWith(async () => { throw new Error('boom'); });
  await assert.rejects(async () => await throws.recall(recallRequest), (error: unknown) => {
    expectTransportCode(error);
    assert.match((error as Error).message, /memory transport failed: boom/);
    return true;
  });

  const garbage = remoteWith(async () => ({ ok: true, json: async () => { throw new Error('bad json'); } }));
  await assert.rejects(async () => await garbage.propose(proposeRequest), (error: unknown) => {
    expectTransportCode(error);
    assert.match((error as Error).message, /malformed JSON/);
    return true;
  });

  for (const payload of [null, 'x', 7, []]) {
    const odd = remoteWith(async () => ({ ok: true, json: async () => payload }));
    await assert.rejects(async () => await odd.recall(recallRequest), (error: unknown) => {
      expectTransportCode(error);
      assert.match((error as Error).message, /non-object envelope/);
      return true;
    });
  }
});

function expectTransportCode(error: unknown): boolean {
  assert.equal(codeOf(error), BROWSER_ERRORS.MEMORY_TRANSPORT);
  return true;
}

test('http memory remote falls back to the global fetch when none is injected', async () => {
  const original = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    seen.push(String(url));
    return { ok: true, json: async () => ({ items: [] }) };
  }) as typeof globalThis.fetch;
  try {
    const remote = createHttpMemoryRemote({ baseUrl: 'http://127.0.0.1:9', session: 'sess-2' });
    assert.deepEqual(await remote.recall(recallRequest), { items: [] });
    assert.deepEqual(seen, ['http://127.0.0.1:9/node/memory/recall']);
  } finally {
    globalThis.fetch = original;
  }
});
