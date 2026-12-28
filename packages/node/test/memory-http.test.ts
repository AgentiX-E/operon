import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { createMemoryRuntime } = __agent;
import {
  createBrowserMemoryProvider, createHttpMemoryRemote,
} from '@agentix-e/operon-browser';
import {
  createNodeMemoryHost, createNodeStorage, createNodeServer, NODE_ERRORS,
} from '../dist/index.js';
import type { NodeMemoryHost } from '../dist/index.js';

interface HttpResult {
  status: number | undefined;
  body: string;
  json: () => Record<string, unknown>;
}

const request = (url: string, method: string, body?: string, headers: Record<string, string> = {}): Promise<HttpResult> =>
  new Promise<HttpResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const req = http.request(url, { method, headers }, (res: IncomingMessage) => {
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: text, json: () => JSON.parse(text) as Record<string, unknown> });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });

const SESSION = { 'content-type': 'application/json', 'x-operon-session': 'sess-1' };

const post = (url: string, payload: unknown, headers: Record<string, string> = SESSION): Promise<HttpResult> =>
  request(url, 'POST', JSON.stringify(payload), headers);

const recallBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  contract: 'operon.memory.provider',
  schema: 'operon.memory.request/1',
  scope: 'remote',
  query: 'alpha',
  limit: 8,
  ticket: null,
  owner: null,
  deviceId: null,
  context: null,
  ...overrides,
});

const proposeBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  contract: 'operon.memory.provider',
  schema: 'operon.memory.request/1',
  entry: { id: null, text: 'alpha note' },
  owner: null,
  deviceId: null,
  context: null,
  ...overrides,
});

test('createNodeServer validates the memory host shape', () => {
  const storage = createNodeStorage();
  for (const memory of [{}, { provider: {} }, { provider: { recall: () => undefined, propose: () => undefined } },
    { issueTicket: () => undefined, provider: { recall: 'x', propose: () => undefined } },
    { issueTicket: () => undefined, provider: { recall: () => undefined, propose: 'x' } },
    'host']) {
    assert.throws(
      () => createNodeServer({ storage, memory } as never),
      (error: unknown) => (error as { code?: string }).code === NODE_ERRORS.CONFIG,
    );
  }
  const host = createNodeMemoryHost({ storage });
  assert.equal(typeof createNodeServer({ storage, memory: host }).listen, 'function');
});

test('memory routes are wired with closed validation, session checks and unwired refusals', async () => {
  const storage = createNodeStorage();
  const unwired = createNodeServer({ storage });
  const unwiredAddress = await unwired.listen();
  const host = createNodeMemoryHost({
    storage, deviceId: 'dev-1', now: () => 10, token: (() => { let n = 0; return () => `t-${++n}`; })(),
  });
  const wired = createNodeServer({ storage, memory: host });
  const wiredAddress = await wired.listen();
  try {
    const base = unwiredAddress.url;
    assert.equal((await request(`${base}/node/memory/recall`, 'GET')).status, 405);
    assert.deepEqual(
      (await post(`${base}/node/memory/recall`, recallBody())).json().code,
      NODE_ERRORS.MEMORY_UNWIRED,
    );
    assert.equal((await post(`${base}/node/memory/propose`, proposeBody())).status, 501);
    assert.equal((await post(`${base}/node/memory/tickets`, {})).status, 501);

    const live = wiredAddress.url;
    assert.equal((await request(`${live}/node/memory/tickets`, 'GET')).status, 405);
    assert.equal((await request(`${live}/node/memory/tickets`, 'POST', '{', SESSION)).status, 400);
    assert.equal((await request(`${live}/node/memory/tickets`, 'POST', '', SESSION)).json().code, NODE_ERRORS.MEMORY_INPUT);
    assert.deepEqual(
      (await post(`${live}/node/memory/tickets`, { query: 7 })).json().code,
      NODE_ERRORS.MEMORY_INPUT,
    );
    const noSession = await request(`${live}/node/memory/tickets`, 'POST', '{}', { 'content-type': 'application/json' });
    assert.equal(noSession.status, 400);
    assert.equal(noSession.json().code, NODE_ERRORS.MEMORY_INPUT);

    const invalidRecall = await post(`${live}/node/memory/recall`, recallBody({ scope: 'sideways' }));
    assert.equal(invalidRecall.status, 400);
    assert.equal(invalidRecall.json().code, NODE_ERRORS.MEMORY_INPUT);
    const invalidPropose = await post(`${live}/node/memory/propose`, proposeBody({ entry: { id: null, text: '' } }));
    assert.equal(invalidPropose.json().code, NODE_ERRORS.MEMORY_INPUT);
    const invalidTicket = await post(`${live}/node/memory/tickets`, { extra: true });
    assert.equal(invalidTicket.json().code, NODE_ERRORS.MEMORY_INPUT);

    const ticket = await post(`${live}/node/memory/tickets`, { query: 'alpha', deviceId: 'dev-1', expiresAt: 50 });
    assert.equal(ticket.status, 200);
    assert.deepEqual(ticket.json(), { ok: true, ticket: { schema: 'operon.memory.ticket/1', token: 't-1' } });
    const stored = await post(`${live}/node/memory/propose`, proposeBody({ entry: { id: null, text: 'alpha highway' } }));
    assert.equal(stored.status, 200);
    const storedBody = stored.json() as { admitted: boolean; id: string };
    assert.equal(storedBody.admitted, true);
    const listed = await post(`${live}/node/memory/recall`, recallBody());
    assert.equal(listed.status, 200);
    assert.deepEqual((listed.json() as { items: Array<{ id: string; text: string }> }).items.map((item) => item.id), [storedBody.id]);
    const localRecall = await post(`${live}/node/memory/recall`, recallBody({
      scope: 'local', ticket: { schema: 'operon.memory.ticket/1', token: 't-1' },
    }));
    assert.equal(localRecall.status, 200);
    assert.equal((localRecall.json() as { items: unknown[] }).items.length, 1);
    const replay = await post(`${live}/node/memory/recall`, recallBody({
      scope: 'local', ticket: { schema: 'operon.memory.ticket/1', token: 't-1' },
    }));
    assert.deepEqual(replay.json(), { skipped: { code: 'E_MEMORY_TICKET_REPLAYED' } });
    const skipped = await post(`${live}/node/memory/recall`, recallBody({ scope: 'local' }));
    assert.deepEqual(skipped.json(), { skipped: { code: 'E_MEMORY_TICKET_MISSING' } });
  } finally {
    await unwired.close();
    await wired.close();
  }
});

test('memory routes refuse malformed provider results and map provider throws to 502', async () => {
  const storage = createNodeStorage();
  let recallResult: unknown = { items: [] };
  let proposeResult: unknown = { admitted: true, id: 'x', reason: 'stored' };
  let ticketResult: unknown = { schema: 'operon.memory.ticket/1', token: 't' };
  let recallThrows = false;
  let proposeThrows = false;
  let ticketThrows = false;
  const fake: NodeMemoryHost = {
    provider: {
      name: 'fake',
      recall: async () => { if (recallThrows) throw new Error('recall boom'); return recallResult; },
      propose: async () => { if (proposeThrows) throw new Error('propose boom'); return proposeResult; },
      describe: () => ({ localRecall: false }),
      deviceId: () => null,
      ownerOf: () => null,
    },
    issueTicket: async () => { if (ticketThrows) throw new Error('ticket boom'); return ticketResult as never; },
  };
  const server = createNodeServer({ storage, memory: fake });
  const address = await server.listen();
  try {
    const base = address.url;
    const recallCases: Array<[unknown, string]> = [
      [null, 'non-object recall result'],
      ['x', 'non-object recall result'],
      [{ items: 'x' }, 'needs items or a known ticket failure code'],
      [{ items: [], skipped: { code: 'E_MEMORY_TICKET_MISSING' } }, 'not both'],
      [{ items: [null] }, 'memory item needs string id and text'],
      [{ items: [{ id: 1, text: 'a' }] }, 'memory item needs string id and text'],
      [{ skipped: { code: 'E_OTHER' } }, 'needs items or a known ticket failure code'],
      [{ skipped: 'x' }, 'needs items or a known ticket failure code'],
    ];
    for (const [result, message] of recallCases) {
      recallResult = result;
      const response = await post(`${base}/node/memory/recall`, recallBody());
      assert.equal(response.status, 502);
      assert.equal(response.json().code, NODE_ERRORS.MEMORY_FAILED);
      assert.match(String(response.json().message), new RegExp(message));
    }
    recallResult = { skipped: { code: 'E_MEMORY_TICKET_EXPIRED' } };
    assert.equal((await post(`${base}/node/memory/recall`, recallBody())).status, 200);
    recallThrows = true;
    const recallBoom = await post(`${base}/node/memory/recall`, recallBody());
    assert.equal(recallBoom.status, 502);
    assert.equal(recallBoom.json().message, 'the memory host raised');

    const proposeCases: Array<[unknown, string]> = [
      [null, 'non-object propose result'],
      [{}, 'boolean admitted'],
      [{ admitted: true, id: 7 }, 'id must be a string or null'],
      [{ admitted: true, reason: 7 }, 'reason must be a string or null'],
    ];
    for (const [result, message] of proposeCases) {
      proposeResult = result;
      const response = await post(`${base}/node/memory/propose`, proposeBody());
      assert.equal(response.status, 502);
      assert.match(String(response.json().message), new RegExp(message));
    }
    proposeResult = { admitted: false, id: null };
    assert.equal((await post(`${base}/node/memory/propose`, proposeBody())).status, 200);
    proposeThrows = true;
    assert.equal((await post(`${base}/node/memory/propose`, proposeBody())).json().message, 'the memory host raised');

    const ticketCases: Array<[unknown, string]> = [
      [null, 'non-object ticket'],
      [{ schema: 'x', token: 't' }, 'operon.memory.ticket/1'],
      [{ schema: 'operon.memory.ticket/1', token: '' }, 'non-empty token'],
    ];
    for (const [result, message] of ticketCases) {
      ticketResult = result;
      const response = await post(`${base}/node/memory/tickets`, {});
      assert.equal(response.status, 502);
      assert.match(String(response.json().message), new RegExp(message));
    }
    ticketThrows = true;
    assert.equal((await post(`${base}/node/memory/tickets`, {})).json().message, 'the memory host raised');
  } finally {
    await server.close();
  }
});

test('browser remote, runtime and node host compose the dual memory over real HTTP', async () => {
  const storage = createNodeStorage();
  let seq = 0;
  const host = createNodeMemoryHost({
    storage, deviceId: 'dev-1', owner: 'owner-1', now: () => 0, token: () => `t-${++seq}`,
  });
  const server = createNodeServer({ storage, memory: host });
  const address = await server.listen();
  let local: unknown = null;
  const store = {
    read: async () => local,
    write: async (_key: string, value: unknown) => { local = value; },
  };
  const remote = createHttpMemoryRemote({ baseUrl: address.url, session: 'sess-1' });
  const provider = createBrowserMemoryProvider({
    store, deviceId: 'dev-1', owner: 'owner-1', remote, share: true,
  });
  const runtime = createMemoryRuntime({ provider });
  try {
    const shared = await runtime.propose({ text: 'alpha shared memory' });
    assert.equal(shared.ok, true);
    if (!shared.ok) return;
    assert.equal(shared.admitted, true);
    // The shared proposal reached the node journal under the same id.
    const serverOnly = await post(`${address.url}/node/memory/propose`, proposeBody({
      entry: { id: 'srv-1', text: 'alpha server only' },
    }));
    assert.equal(serverOnly.json().admitted, true);

    const ticket = await post(`${address.url}/node/memory/tickets`, { query: 'alpha' });
    const token = ((ticket.json().ticket) as { token: string }).token;
    const merged = await runtime.recall({ query: 'alpha', ticket: { schema: 'operon.memory.ticket/1', token } });
    assert.equal(merged.ok, true);
    if (!merged.ok) return;
    assert.equal(merged.local.status, 'merged');
    assert.deepEqual(merged.items.map((item) => item.text), ['alpha shared memory', 'alpha server only']);
    assert.deepEqual(merged.items.map((item) => item.origin), ['local', 'remote']);
    assert.equal(merged.counts.duplicates, 1);
    assert.equal(merged.counts.total, 2);

    const skippedLocal = await runtime.recall({ query: 'alpha', ticket: null });
    assert.equal(skippedLocal.ok, true);
    if (!skippedLocal.ok) return;
    assert.equal(skippedLocal.local.status, 'skipped');
    assert.equal(skippedLocal.local.code, 'E_MEMORY_TICKET_MISSING');
    assert.equal(skippedLocal.items.length, 2);
    const malformedTicket = await runtime.recall({
      query: 'alpha', ticket: { schema: 'operon.memory.ticket/1', token: ' ' },
    });
    assert.equal(malformedTicket.ok, true);
    if (!malformedTicket.ok) return;
    assert.equal(malformedTicket.local.code, 'E_MEMORY_TICKET_INVALID');

    // A failed far side degrades the envelope instead of reading an empty far memory.
    await server.close();
    const degraded = await runtime.recall({ query: 'alpha', ticket: null });
    assert.equal(degraded.ok, false);
    if (degraded.ok) return;
    assert.equal(degraded.code, 'E_MEMORY_PROVIDER_FAILED');
  } finally {
    await server.close();
  }
});
