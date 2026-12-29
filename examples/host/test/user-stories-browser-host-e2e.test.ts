// Browser host user stories for the operon example host.
//
// Story: a user opens Operon in an ordinary browser tab (no CDP session, no
// bearer token) while the server-side node journal and gateway run as separate
// listeners. The browser runtime runs local steps, delegates tool steps through
// the gateway over real HTTP, keeps dual-end memory (local Web Storage plus the
// far node memory host), and the optional page-control capability drives an
// external browser through CDP or W3C WebDriver. Every refusal is a named code.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BROWSER_ERRORS, BROWSER_LIMITS, BROWSER_SCREENSHOT_SCHEMA, BROWSER_SNAPSHOT_SCHEMA,
  MEMORY_PROVIDER_CONTRACT, MEMORY_SCHEMA_VERSIONS,
} from '@agentix-e/operon-specs';
import {
  BrowserError, createBrowserAgentRuntime, createWebStorageStore, createBrowserMemoryProvider,
  createHttpMemoryRemote, createGatewayDelegateTransport, createBrowserOakKernelPort,
  BROWSER_CORTEX_OAK_DEFAULTS,
} from '@agentix-e/operon-browser';
import {
  createBrowserRuntime, browserObservationDigest, verifyBrowserTrace, BROWSER_TRACE_GENESIS,
  createWebDriverBrowserProvider, WEBDRIVER_SNAPSHOT_SCRIPT, browserArgs, findBrowserExecutable,
  findWebDriverExecutable, WEBDRIVER_DRIVER_NAMES, handleCdpMessage, createCdpClient,
  buildObservationNodes, createCdpBrowserProvider,
} from '@agentix-e/operon-browser/page-control';
import { createNodeMemoryHost, createNodeServer, createNodeStorage } from '@agentix-e/operon-node';
import { gateway as __gateway } from '@agentix-e/operon-runtime';

const { Gateway, ViewRegistry, LinkageBus, createGatewayServer } = __gateway;

const tmp = (label: string): string => mkdtempSync(join(tmpdir(), `operon-browser-${label}-`));
const journal = (): string => join(tmp('journal'), 'journal.json');
const codeOf = (error: unknown): string | undefined => (error as { code?: string } | undefined)?.code;

interface Reply {
  readonly status: number | undefined;
  readonly headers: http.IncomingHttpHeaders;
  readonly text: string;
  json<T = Record<string, unknown>>(): T;
}

const request = (url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const { method = 'GET', headers = {}, body } = options;
    const req = http.request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json<T = Record<string, unknown>>() { return JSON.parse(text) as T; } });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });

const post = (url: string, payload: unknown, headers: Record<string, string> = {}): Promise<Reply> =>
  request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) });

interface WebStore {
  readonly data: Map<string, string>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const webStorage = (initial: Record<string, string> = {}): WebStore => {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key)! : null),
    setItem: (key, value) => { data.set(key, value); },
  };
};

const memoryStore = () => {
  let raw: unknown = null;
  return {
    get raw() { return raw; },
    read: () => raw,
    write: (_key: string, value: unknown) => { raw = value; },
  };
};

const mkTicket = (token = 't-1') => ({ schema: 'operon.memory.ticket/1', token });

const recallRequest = (overrides: Record<string, unknown> = {}): any => ({
  contract: MEMORY_PROVIDER_CONTRACT,
  schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
  scope: 'local',
  query: 'alpha',
  limit: 5,
  ticket: mkTicket(),
  owner: null,
  deviceId: null,
  context: null,
  ...overrides,
});

const proposeRequest = (entry: unknown, overrides: Record<string, unknown> = {}): any => ({
  contract: MEMORY_PROVIDER_CONTRACT,
  schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
  entry,
  owner: null,
  deviceId: null,
  context: null,
  ...overrides,
});

const makeHost = (label = 'memory', tokenPrefix = 't') => {
  const storage = createNodeStorage({ file: journal() });
  let n = 0;
  const host = createNodeMemoryHost({
    storage, deviceId: 'dev-1', now: () => 1000,
    token: () => `${tokenPrefix}-${++n}`,
  });
  const server = createNodeServer({ storage, memory: host });
  void host;
  return { server, label };
};

// ── Part one: dual-end memory over real HTTP ─────────────────────────────

test('browser memory remote posts recall and receives server items over HTTP', async () => {
  const { server } = makeHost();
  const address = await server.listen();
  const headers = { 'x-operon-session': 'sess-1' };
  try {
    const stored = await post(`${address.url}/node/memory/propose`, {
      ...proposeRequest({ id: null, text: 'alpha highway note' }),
    }, headers);
    assert.equal(stored.status, 200);
    const remote = createHttpMemoryRemote({ baseUrl: `${address.url}/`, session: 'sess-1' });
    const recalled = await remote.recall(recallRequest({ scope: 'remote', ticket: null })) as { items: Array<{ text: string }> };
    assert.equal(recalled.items.length, 1);
    assert.equal(recalled.items[0]!.text, 'alpha highway note');
    const issued = (await post(`${address.url}/node/memory/tickets`, { query: 'alpha' }, headers))
      .json<{ ticket: { schema: 'operon.memory.ticket/1'; token: string } }>().ticket;
    const local = await remote.recall(recallRequest({ scope: 'local', ticket: issued })) as { items: unknown[] };
    assert.equal(local.items.length, 1);
    const replayed = await remote.recall(recallRequest({ scope: 'local', ticket: issued }));
    assert.deepEqual(replayed, { skipped: { code: 'E_MEMORY_TICKET_REPLAYED' } });
  } finally {
    await server.close();
  }
});

test('browser memory remote posts a shared proposal and the node host admits it idempotently', async () => {
  const { server } = makeHost();
  const address = await server.listen();
  try {
    const remote = createHttpMemoryRemote({ baseUrl: address.url, session: 'sess-1' });
    const first = await remote.propose(proposeRequest({ id: 'near-1', text: 'alpha shared note' })) as Record<string, unknown>;
    assert.equal(first.admitted, true);
    assert.equal(first.id, 'near-1');
    const again = await remote.propose(proposeRequest({ id: 'near-1', text: 'alpha shared note' })) as Record<string, unknown>;
    assert.equal(again.admitted, false);
    assert.equal(again.id, 'near-1');
  } finally {
    await server.close();
  }
});

test('http memory remote maps refusals, transport faults and malformed envelopes to its named error', async () => {
  const remote = createHttpMemoryRemote({
    baseUrl: 'http://127.0.0.1:1', session: 's', fetch: async () => { throw new Error('down'); },
  });
  await assert.rejects(remote.recall(recallRequest()), (e) => codeOf(e) === BROWSER_ERRORS.MEMORY_TRANSPORT);
  const refused = createHttpMemoryRemote({ baseUrl: 'http://x', session: 's', fetch: async () => ({ ok: false, json: async () => ({}) }) });
  await assert.rejects(refused.propose(proposeRequest({ id: null, text: 'x' })), (e) => codeOf(e) === BROWSER_ERRORS.MEMORY_TRANSPORT);
  const malformed = createHttpMemoryRemote({
    baseUrl: 'http://x', session: 's', fetch: async () => ({ ok: true, json: async () => { throw new Error('bad'); } }),
  });
  await assert.rejects(malformed.recall(recallRequest()), (e) => codeOf(e) === BROWSER_ERRORS.MEMORY_TRANSPORT);
  const nonObject = createHttpMemoryRemote({ baseUrl: 'http://x', session: 's', fetch: async () => ({ ok: true, json: async () => [] }) });
  await assert.rejects(nonObject.recall(recallRequest()), (e) => codeOf(e) === BROWSER_ERRORS.MEMORY_TRANSPORT);
});

test('browser memory provider merges local near entries with server far entries', async () => {
  const { server } = makeHost();
  const address = await server.listen();
  try {
    await post(`${address.url}/node/memory/propose`, {
      ...proposeRequest({ id: null, text: 'alpha server note' }),
    }, { 'x-operon-session': 'sess-1' });
    const ticketReply = await post(`${address.url}/node/memory/tickets`, { query: 'alpha' }, { 'x-operon-session': 'sess-1' });
    const issued = ticketReply.json<{ ticket: { schema: 'operon.memory.ticket/1'; token: string } }>().ticket;
    const local = createWebStorageStore(webStorage(), 'near');
    const remote = createHttpMemoryRemote({ baseUrl: address.url, session: 'sess-1' });
    const provider = createBrowserMemoryProvider({ store: local, remote, share: true, deviceId: 'dev-1' });
    const proposed = await provider.propose!(proposeRequest({ id: null, text: 'alpha browser note' })) as Record<string, unknown>;
    assert.equal(proposed.admitted, true);
    const localRecall = await provider.recall(recallRequest({ scope: 'local', ticket: issued, query: 'alpha' })) as { items: Array<{ text: string }> };
    assert.equal(localRecall.items.length, 1);
    const farRecall = await provider.recall(recallRequest({ scope: 'remote', ticket: null, query: 'alpha' })) as { items: Array<{ text: string }> };
    assert.ok(farRecall.items.length >= 2);
  } finally {
    await server.close();
  }
});

test('browser runtime proposes a shared note and recalls both ends through a real node listener', async () => {
  const { server } = makeHost();
  const address = await server.listen();
  try {
    await post(`${address.url}/node/memory/propose`, {
      ...proposeRequest({ id: 'srv-1', text: 'alpha server note' }),
    }, { 'x-operon-session': 'sess-1' });
    const issued = (await post(`${address.url}/node/memory/tickets`, { query: 'alpha' }, { 'x-operon-session': 'sess-1' }))
      .json<{ ticket: { schema: 'operon.memory.ticket/1'; token: string } }>().ticket;
    const remote = createHttpMemoryRemote({ baseUrl: address.url, session: 'sess-1' });
    const runtime = createBrowserAgentRuntime({
      runId: 'dual-memory',
      program: { dsl: 'm', digest: 'm-1', instructions: [{ pc: 0, id: 's0', kind: 'set', value: 1 }] },
      delegate: async () => ({ ok: true }),
      memory: { store: createWebStorageStore(webStorage(), 'dual'), remote, share: true, deviceId: 'dev-1', owner: 'owner-1' },
    });
    assert.equal(runtime.hasMemory, true);
    const proposed = await runtime.propose({ text: 'alpha browser note' });
    assert.equal(proposed?.ok, true);
    const recalled = await runtime.recall({ query: 'alpha', ticket: issued });
    assert.equal(recalled?.ok, true);
    const envelope = recalled as unknown as { items: Array<{ origin?: string; text: string }>; counts: Record<string, number> };
    assert.ok(envelope.items.some((item) => item.text === 'alpha server note'));
    assert.ok(envelope.items.some((item) => item.text === 'alpha browser note'));
  } finally {
    await server.close();
  }
});

// ── Part two: browser runtime over a real gateway listener ───────────────

const makeGateway = (delegate: (request: unknown, session: string) => unknown) => {
  const views = new ViewRegistry();
  views.register({ viewId: 'run.state', project: () => ({ ok: true }) });
  const gateway = new Gateway({
    views,
    bus: new LinkageBus({ capacity: 8 }),
    agentDelegate: { delegate: delegate as never },
  });
  gateway.openSession('sess-live');
  return createGatewayServer({ gateway, host: '127.0.0.1', port: 0 });
};

const toolProgram = () => ({
  dsl: 'gateway', digest: 'gateway-1',
  instructions: [
    { pc: 0, id: 's0', kind: 'set', value: 'local-before' },
    { pc: 1, id: 's1', kind: 'call', tool: 'add', args: { a: 1, b: 2 } },
    { pc: 2, id: 's2', kind: 'set', value: 'local-after' },
  ],
});

test('browser runtime delegates tool steps through a real gateway listener and journals the loop', async () => {
  const seen: Array<{ session: string; runId: string }> = [];
  let position = 0;
  const server = makeGateway((request, session) => {
    seen.push({ session, runId: (request as { runId: string }).runId });
    position += 4;
    return { ok: true, value: { sum: 3 }, authority: { position, digest: `srv-${position}` } };
  });
  const address = await server.listen();
  try {
    const runtime = createBrowserAgentRuntime({
      runId: 'run-gateway',
      program: toolProgram(),
      transport: { endpoint: `${address.url}/gateway/agent/delegate`, session: 'sess-live' },
    });
    const outcome = await runtime.run();
    assert.equal(outcome.ok, true);
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.counts.delegated, 1);
    assert.equal(outcome.counts.commits, 3);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.session, 'sess-live');
    assert.equal(seen[0]!.runId, 'run-gateway');
    assert.equal(outcome.journal.position, 5);
    assert.deepEqual(outcome.trace[1]!.authority, { position: 4, digest: 'srv-4' });
  } finally {
    await server.closeNow();
  }
});

test('browser runtime replay memoizes delegation and keeps the same journal', async () => {
  let calls = 0;
  const server = makeGateway(() => {
    calls += 1;
    return { ok: true, value: { ok: true }, authority: { position: 2, digest: 'srv-2' } };
  });
  const address = await server.listen();
  try {
    const runtime = createBrowserAgentRuntime({
      runId: 'run-replay',
      program: toolProgram(),
      transport: { endpoint: `${address.url}/gateway/agent/delegate`, session: 'sess-live' },
    });
    const first = await runtime.run();
    const second = await runtime.run();
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(calls, 1);
    assert.deepEqual(second.journal, first.journal);
  } finally {
    await server.closeNow();
  }
});

test('browser runtime surfaces a gateway delegate refusal code in its outcome', async () => {
  const server = makeGateway(() => ({ ok: false, code: 'E_REMOTE_DENIED' }));
  const address = await server.listen();
  try {
    const runtime = createBrowserAgentRuntime({
      runId: 'run-refused',
      program: toolProgram(),
      transport: { endpoint: `${address.url}/gateway/agent/delegate`, session: 'sess-live' },
    });
    const outcome = await runtime.run();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, 'E_REMOTE_DENIED');
    assert.equal(outcome.counts.delegated, 1);
  } finally {
    await server.closeNow();
  }
});

test('browser runtime fails closed when the gateway session is unknown', async () => {
  const server = makeGateway(() => ({ ok: true, value: 1, authority: { position: 1, digest: 'd1' } }));
  const address = await server.listen();
  try {
    const runtime = createBrowserAgentRuntime({
      runId: 'run-unknown-session',
      program: toolProgram(),
      transport: { endpoint: `${address.url}/gateway/agent/delegate`, session: 'sess-missing' },
    });
    const outcome = await runtime.run();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, 'E_BROWSER_AGENT_TRANSPORT');
  } finally {
    await server.closeNow();
  }
});

test('browser runtime traces a parallel fork with one local and one remote branch over real HTTP', async () => {
  const delegated: string[] = [];
  const server = makeGateway((request) => {
    delegated.push((request as { opId: string }).opId.slice(0, 8));
    return { ok: true, value: { remote: true }, authority: { position: delegated.length, digest: `p${delegated.length}` } };
  });
  const address = await server.listen();
  try {
    const runtime = createBrowserAgentRuntime({
      runId: 'run-fork',
      program: {
        dsl: 'fork', digest: 'fork-1',
        instructions: [{
          pc: 0, id: 'fork-1', kind: 'fork', mode: 'parallel',
          branches: [
            { id: 'local-branch', side: 'local', steps: [{ pc: 0, id: 'lv', kind: 'set', value: 'local' }] },
            { id: 'remote-branch', side: 'remote', effect: { type: 'tool', tool: 'lookup', args: { q: 'alpha' } } },
          ],
        }],
      },
      transport: { endpoint: `${address.url}/gateway/agent/delegate`, session: 'sess-live' },
    });
    const outcome = await runtime.run();
    assert.equal(outcome.status, 'completed');
    assert.equal(delegated.length, 1);
    const aggregate = outcome.trace.find((entry) => entry.route === 'fork') as unknown as {
      value?: { branches?: Array<{ id: string; side: string }> };
    };
    assert.deepEqual((aggregate.value?.branches ?? []).map((b) => `${b.id}:${b.side}`), ['local-branch:local', 'remote-branch:remote']);
  } finally {
    await server.closeNow();
  }
});

test('browser runtime refuses a fork memory query when no memory is configured', async () => {
  const runtime = createBrowserAgentRuntime({
    runId: 'fork-memory',
    delegate: async () => ({ ok: true }),
    program: {
      dsl: 'fork-mem', digest: 'fork-mem-1',
      instructions: [{
        pc: 0, id: 'fork-mem', kind: 'fork', mode: 'parallel',
        branches: [{ id: 'local', side: 'local', steps: [{ pc: 0, id: 's', kind: 'set', value: 1 }] }],
        memory: { query: 'alpha' },
      }],
    },
  });
  const outcome = await runtime.run();
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'E_AGENT_HOST_FORK_MEMORY');
});

test('browser runtime enforces the delegation budget and policy gates before transport', async () => {
  let calls = 0;
  const server = makeGateway(() => {
    calls += 1;
    return { ok: true, value: 1, authority: { position: 1, digest: 'd1' } };
  });
  const address = await server.listen();
  try {
    const budgeted = createBrowserAgentRuntime({
      runId: 'budget', program: toolProgram(), limits: { maxDelegations: 0 },
      transport: { endpoint: `${address.url}/gateway/agent/delegate`, session: 'sess-live' },
    });
    const budgetOutcome = await budgeted.run();
    assert.equal(budgetOutcome.ok, false);
    assert.equal(budgetOutcome.code, 'E_AGENT_HOST_DELEGATION_BUDGET');
    const denied = createBrowserAgentRuntime({
      runId: 'denied', program: toolProgram(), policy: { allow: () => false },
      transport: { endpoint: `${address.url}/gateway/agent/delegate`, session: 'sess-live' },
    });
    const deniedOutcome = await denied.run();
    assert.equal(deniedOutcome.ok, false);
    assert.equal(deniedOutcome.code, 'E_GATE_POLICY');
    assert.equal(calls, 0);
  } finally {
    await server.closeNow();
  }
});

test('browser runtime without memory answers recall and propose with null', async () => {
  const runtime = createBrowserAgentRuntime({ runId: 'no-mem', delegate: async () => ({ ok: true }) });
  assert.equal(runtime.hasMemory, false);
  assert.equal(runtime.memory, null);
  assert.equal(await runtime.recall({ query: 'x' }), null);
  assert.equal(await runtime.propose({ text: 'x' }), null);
});

// ── Part three: browser memory provider contract ─────────────────────────

test('web storage store adapts localStorage and tolerates corrupt entries', () => {
  for (const bad of [null, {}, { getItem: 1, setItem: () => {} }, { getItem: () => null }]) {
    assert.throws(() => createWebStorageStore(bad), (e) => codeOf(e) === BROWSER_ERRORS.AGENT_CONFIG);
  }
  assert.throws(() => createWebStorageStore(webStorage(), ''), (e) => codeOf(e) === BROWSER_ERRORS.AGENT_CONFIG);
  const web = webStorage({ 'app.entries': 'not-json' });
  const store = createWebStorageStore(web, 'app');
  assert.equal(store.read('missing'), null);
  assert.equal(store.read('entries'), null);
  store.write('entries', [{ id: 'a', text: 'alpha' }]);
  assert.deepEqual(store.read('entries'), [{ id: 'a', text: 'alpha' }]);
});

test('browser memory provider validates its closed configuration', () => {
  const store = memoryStore();
  const bads: unknown[] = [
    null, 'x', 7, [], { store, extra: 1 }, {}, { store: { read: () => null } },
    { store: { read: 'x', write: () => {} } }, { store, name: '' }, { store, name: 7 },
    { store, deviceId: 7 }, { store, deviceId: '   ' }, { store, owner: 7 }, { store, remote: 'x' },
    { store, remote: {} }, { store, remote: { recall: () => ({ items: [] }), propose: 7 } },
    { store, share: 'yes' }, { store, embedder: { embed: 7 } },
  ];
  for (const bad of bads) {
    assert.throws(() => createBrowserMemoryProvider(bad), (e) => codeOf(e) === BROWSER_ERRORS.AGENT_CONFIG);
  }
  const provider = createBrowserMemoryProvider({ store, deviceId: 'dev-1', owner: 'owner-1' });
  assert.equal(provider.name, 'browser-local');
  assert.equal(provider.deviceId?.(), 'dev-1');
  assert.equal(provider.ownerOf?.(), 'owner-1');
  assert.equal(createBrowserMemoryProvider({ store }).deviceId?.(), null);
});

test('browser memory provider skips local recall without a ticket and ranks entries after one', async () => {
  const store = memoryStore();
  const provider = createBrowserMemoryProvider({ store, deviceId: 'dev-1' });
  assert.deepEqual(await provider.recall(recallRequest({ ticket: null })), { skipped: { code: 'E_MEMORY_TICKET_MISSING' } });
  store.write('entries', [
    7, { id: 'missing-text' },
    { id: 'b', text: 'alpha beta' }, { id: 'a', text: 'alpha beta two' }, { id: 'c', text: 'alpha only' },
  ]);
  const broad = await provider.recall(recallRequest({ query: 'alpha beta' })) as { items: Array<{ id: string }> };
  assert.deepEqual(broad.items.map((i) => i.id), ['b', 'a', 'c']);
  const limited = await provider.recall(recallRequest({ query: 'alpha beta', limit: 1 })) as { items: Array<{ id: string }> };
  assert.deepEqual(limited.items.map((i) => i.id), ['b']);
});

test('browser memory provider dedupes by text and keeps private proposals local', async () => {
  const store = memoryStore();
  let forwarded = 0;
  const remote = { recall: async () => ({ items: [] }), propose: async () => { forwarded += 1; return { admitted: true, id: 'far' }; } };
  const provider = createBrowserMemoryProvider({ store, remote, share: false });
  const first = await provider.propose!(proposeRequest({ id: null, text: 'alpha note' })) as Record<string, unknown>;
  assert.equal(first.admitted, true);
  assert.equal(first.reason, 'stored-local');
  assert.ok(typeof first.id === 'string');
  const dup = await provider.propose!(proposeRequest({ id: null, text: 'alpha note' })) as Record<string, unknown>;
  assert.equal(dup.admitted, false);
  assert.equal(dup.id, first.id);
  assert.equal(forwarded, 0);
});

test('browser memory provider forwards a shared proposal with its near id and recall to the remote', async () => {
  const store = memoryStore();
  const seen: unknown[] = [];
  const remote = {
    recall: async (request: unknown) => { seen.push(request); return { items: [{ id: 'far-1', text: 'alpha far', score: 1, state: 'active' }] }; },
    propose: async (request: unknown) => { seen.push(request); return { admitted: true, id: 'far-2', reason: 'stored' }; },
  };
  const provider = createBrowserMemoryProvider({ store, remote, share: true, deviceId: 'dev-1' });
  const proposed = await provider.propose!(proposeRequest({ id: null, text: 'alpha shared' })) as Record<string, unknown>;
  assert.equal(proposed.id, 'far-2');
  const nearId = (seen[0] as { entry: { id: string } }).entry.id;
  assert.equal(typeof nearId, 'string');
  const recalled = await provider.recall(recallRequest({ scope: 'remote', ticket: null })) as { items: Array<{ id: string }> };
  assert.equal(recalled.items[0]!.id, 'far-1');
});

test('browser memory provider forwards recall to the remote and returns no far items without one', async () => {
  const without = createBrowserMemoryProvider({ store: memoryStore() });
  assert.deepEqual(await without.recall(recallRequest({ scope: 'remote', ticket: null })), { items: [] });
  const seen: unknown[] = [];
  const provider = createBrowserMemoryProvider({
    store: memoryStore(),
    remote: { recall: async (request: unknown) => { seen.push(request); return { items: [] }; } },
  });
  await provider.recall(recallRequest({ scope: 'remote', ticket: null }));
  assert.equal(seen.length, 1);
});

test('browser memory provider ranks local entries with an injected embedder', async () => {
  const store = memoryStore();
  const provider = createBrowserMemoryProvider({
    store,
    embedder: {
      embed: async (texts: readonly string[]) => texts.map((text) => {
        if (text.includes('shipping')) return [1, 0];
        if (text.includes('billing')) return [0.6, 0.8];
        return [0.8, 0.6];
      }),
    },
  });
  store.write('entries', [
    { id: 'a', text: 'alpha shipping note with many extra words to dilute the match' },
    { id: 'b', text: 'alpha billing' },
  ]);
  const recalled = await provider.recall(recallRequest({ query: 'alpha', limit: 2 })) as { items: Array<{ id: string }> };
  assert.equal(recalled.items.length, 2);
  assert.equal(recalled.items[0]!.id, 'b');
});

// ── Part four: browser delegate transport contract ───────────────────────

test('gateway delegate transport validates its configuration', () => {
  const bads: unknown[] = [
    null, 'x', 7, [], { endpoint: '', session: 's' }, { endpoint: 'http://x' },
    { endpoint: 'http://x', session: '' }, { endpoint: 'http://x', session: 's', extra: 1 },
    { endpoint: 'http://x', session: 's', fetch: 7 }, { endpoint: 7, session: 's' },
  ];
  for (const bad of bads) {
    assert.throws(() => createGatewayDelegateTransport(bad), (e) => codeOf(e) === BROWSER_ERRORS.AGENT_CONFIG);
  }
  const delegate = createGatewayDelegateTransport({ endpoint: 'http://x', session: 's', fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }) });
  assert.equal(typeof delegate, 'function');
});

test('gateway delegate transport fails closed on network, status and envelope faults', async () => {
  const request = { opId: 'a'.repeat(64), runId: 'r', pc: 1, step: {}, effect: { type: 'tool' } } as never;
  const throwing = createGatewayDelegateTransport({ endpoint: 'http://x', session: 's', fetch: async () => { throw new Error('down'); } });
  assert.deepEqual(await throwing(request), { ok: false, code: BROWSER_ERRORS.AGENT_TRANSPORT });
  const refused = createGatewayDelegateTransport({ endpoint: 'http://x', session: 's', fetch: async () => ({ ok: false, json: async () => ({}) }) });
  assert.deepEqual(await refused(request), { ok: false, code: BROWSER_ERRORS.AGENT_TRANSPORT });
  const malformed = createGatewayDelegateTransport({
    endpoint: 'http://x', session: 's', fetch: async () => ({ ok: true, json: async () => { throw new Error('bad'); } }),
  });
  assert.deepEqual(await malformed(request), { ok: false, code: BROWSER_ERRORS.AGENT_TRANSPORT });
  const nonEnvelope = createGatewayDelegateTransport({ endpoint: 'http://x', session: 's', fetch: async () => ({ ok: true, json: async () => ({ value: 1 }) }) });
  assert.deepEqual(await nonEnvelope(request), { ok: false, code: BROWSER_ERRORS.AGENT_TRANSPORT });
});

test('gateway delegate transport posts the request with the session handle and returns the payload', async () => {
  const seen: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const delegate = createGatewayDelegateTransport({
    endpoint: 'http://gateway.test/delegate', session: 'sess-browser',
    fetch: async (url: string, init: { headers?: unknown; body?: unknown }) => {
      seen.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      return { ok: true, json: async () => ({ ok: true, value: { answer: 4 }, authority: { position: 1, digest: 'd' } }) };
    },
  });
  const result = await delegate({ opId: 'op', runId: 'r', pc: 0, step: {}, effect: { type: 'tool' } } as never);
  assert.equal(seen[0]!.url, 'http://gateway.test/delegate');
  assert.equal(seen[0]!.headers['x-operon-session'], 'sess-browser');
  assert.equal(JSON.parse(seen[0]!.body).runId, 'r');
  assert.equal((result as { ok: boolean }).ok, true);
});

test('browser agent runtime rejects unknown fields and requires exactly one delegate source', () => {
  const delegate = async () => ({ ok: true });
  for (const bad of [
    null, 'x', [], { runId: 'r', delegate, extra: 1 }, { runId: 'r' },
    { runId: 'r', delegate, transport: { endpoint: 'http://x', session: 's' } },
    { runId: 'r', delegate: 'x' }, { runId: 'r', delegate, memory: { store: 'x' } },
  ]) {
    assert.throws(() => createBrowserAgentRuntime(bad), (e) => codeOf(e) === BROWSER_ERRORS.AGENT_CONFIG);
  }
});

// ── Part five: page-control runtime with a scripted provider ─────────────

const baseObservation = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: BROWSER_SNAPSHOT_SCHEMA,
  url: 'https://example.test/',
  title: 'Example',
  nodes: [
    { ref: 'e1', depth: 0, role: 'link', name: 'Next' },
    { ref: 'e2', depth: 0, role: 'textbox', name: 'Search' },
  ],
  text: 'Example page',
  truncated: false,
  ...overrides,
});

function fixture(overrides: {
  observation?: () => unknown;
  act?: (action: unknown) => unknown;
  open?: (options: unknown) => unknown;
  screenshot?: () => unknown;
  close?: () => void;
} = {}) {
  const actions: unknown[] = [];
  const opens: unknown[] = [];
  let closes = 0;
  const session = {
    async act(action: unknown): Promise<unknown> {
      actions.push(action);
      return overrides.act === undefined ? baseObservation() : overrides.act(action);
    },
    async observe(): Promise<unknown> {
      return overrides.observation === undefined ? baseObservation() : overrides.observation();
    },
    ...(overrides.screenshot === undefined ? {} : { async screenshot(): Promise<unknown> { return overrides.screenshot!(); } }),
    async close(): Promise<void> {
      closes += 1;
      overrides.close?.();
    },
  };
  const provider = {
    async open(options: unknown): Promise<unknown> {
      opens.push(options);
      return overrides.open === undefined ? session : overrides.open(options);
    },
  };
  return {
    provider: provider as never,
    actions,
    opens,
    get closes() { return closes; },
  };
}

test('createBrowserRuntime validates provider, origins, secrets, booleans and numeric bounds', () => {
  const provider = fixture().provider;
  assert.throws(() => createBrowserRuntime(null as never), /options must be an object/);
  assert.throws(() => createBrowserRuntime({ provider: null } as never), /needs a provider/);
  assert.throws(() => createBrowserRuntime({ provider, allowedOrigins: 'x' } as never), /allowedOrigins must be an array/);
  assert.throws(() => createBrowserRuntime({ provider, allowedOrigins: ['ftp://x'] }), /not an http\(s\) origin/);
  assert.throws(() => createBrowserRuntime({ provider, secrets: ['x'] } as never), /secrets must be a plain object/);
  assert.throws(() => createBrowserRuntime({ provider, secrets: { '1bad': 'x' } }), /secret name/);
  assert.throws(() => createBrowserRuntime({ provider, secrets: { token: '' } }), /must be a non-empty string/);
  assert.throws(() => createBrowserRuntime({ provider, secrets: { token: 'x'.repeat(1001) } }), /at most 1000/);
  assert.throws(() => createBrowserRuntime({ provider, healSelectors: 'yes' } as never), /healSelectors must be a boolean/);
  for (const field of ['maxActions', 'maxNodes', 'maxTextChars', 'actionTimeoutMs'] as const) {
    assert.throws(() => createBrowserRuntime({ provider, [field]: 0 }), new RegExp(`${field} must be an integer`));
  }
});

test('browser runtime open validates viewport bounds and maps provider faults', async () => {
  const runtime = createBrowserRuntime({ provider: fixture().provider, maxNodes: 12, maxTextChars: 34, maxActions: 7, actionTimeoutMs: 50 });
  const runner = await runtime.open({ viewport: { width: 800, height: 600 } });
  await runner.close();
  await assert.rejects(runtime.open({ viewport: { width: 100, height: 600 } }), /viewport width must be an integer 320..1920/);
  await assert.rejects(runtime.open(null as never), /open options must be an object/);
  const invalid = createBrowserRuntime({ provider: fixture({ open: () => null }).provider });
  await assert.rejects(invalid.open(), (e) => codeOf(e) === BROWSER_ERRORS.PROVIDER_FAILED);
  const slow = createBrowserRuntime({ provider: { open: () => new Promise(() => {}) }, actionTimeoutMs: 10 });
  await assert.rejects(slow.open(), (e) => codeOf(e) === BROWSER_ERRORS.TIMEOUT);
});

test('browser runtime observe returns a canonical digest and redacts secrets', async () => {
  const runtime = createBrowserRuntime({
    provider: fixture({
      observation: () => baseObservation({
        title: 'Login s3cr3t-token',
        text: 'typed s3cr3t-token here',
        nodes: [{ ref: 'e1', depth: 0, role: 'textbox', name: 'token s3cr3t-token' }],
      }),
    }).provider,
    secrets: { token: 's3cr3t-token' },
  });
  const runner = await runtime.open();
  const observed = await runner.observe();
  assert.equal(observed.observation.title, 'Login <secret:token>');
  assert.equal(observed.observation.text, 'typed <secret:token> here');
  assert.equal(observed.observation.nodes[0]!.name, 'token <secret:token>');
  assert.equal(observed.digest, browserObservationDigest(observed.observation));
  assert.equal(observed.observation.truncated, false);
});

test('browser runtime normalizes long observations to configured bounds', async () => {
  const runtime = createBrowserRuntime({
    provider: fixture({
      observation: () => baseObservation({
        title: 't'.repeat(300),
        text: 'x'.repeat(100),
        nodes: Array.from({ length: 5 }, (_, i) => ({ ref: `e${i + 1}`, depth: 0, role: 'link', name: `n${i}` })),
      }),
    }).provider,
    maxNodes: 2, maxTextChars: 10,
  });
  const runner = await runtime.open();
  const observed = await runner.observe();
  assert.equal(observed.observation.nodes.length, 2);
  assert.equal(observed.observation.text.length, 10);
  assert.equal(observed.observation.truncated, true);
  assert.equal(observed.observation.title.length, BROWSER_LIMITS.maxNameChars);
});

test('browser runtime respects allowed origins on navigate and tab open', async () => {
  const fx = fixture();
  const runtime = createBrowserRuntime({ provider: fx.provider, allowedOrigins: ['https://example.test'] });
  const runner = await runtime.open();
  await runner.observe();
  await runner.act({ kind: 'navigate', url: 'https://example.test/page' });
  assert.deepEqual(fx.actions.at(-1), { kind: 'navigate', url: 'https://example.test/page' });
  await assert.rejects(runner.act({ kind: 'navigate', url: 'https://evil.test/' }),
    (e) => codeOf(e) === BROWSER_ERRORS.ORIGIN_NOT_ALLOWED);
  await assert.rejects(runner.act({ kind: 'tab', op: 'open', url: 'https://evil.test/' }),
    (e) => codeOf(e) === BROWSER_ERRORS.ORIGIN_NOT_ALLOWED);
});

test('browser runtime dispatches each supported action and summarizes trace entries', async () => {
  const fx = fixture();
  const runtime = createBrowserRuntime({ provider: fx.provider });
  const runner = await runtime.open();
  await runner.observe();
  await runner.act({ kind: 'click', ref: 'e1' });
  await runner.act({ kind: 'type', ref: 'e2', text: 'hello' });
  await runner.act({ kind: 'press', key: 'Enter' });
  await runner.act({ kind: 'scroll', direction: 'down', amount: 300 });
  await runner.act({ kind: 'tab', op: 'open', url: 'https://example.test/b' });
  await runner.act({ kind: 'tab', op: 'switch', index: 1 });
  await runner.act({ kind: 'back' });
  assert.deepEqual(fx.actions.map((a) => (a as { kind: string }).kind), [
    'click', 'type', 'press', 'scroll', 'tab', 'tab', 'back',
  ]);
  const summaries = runner.trace().map((entry) => entry.action);
  assert.ok(summaries.includes('click e1'));
  assert.ok(summaries.includes('type e2 text(5)'));
  assert.ok(summaries.includes('press Enter'));
  assert.ok(summaries.includes('scroll down 300'));
  assert.equal(runner.stats().actions, 7);
  assert.equal(runner.verifyTrace().ok, true);
});

test('browser runtime refuses malformed actions, forbidden schemes and credentials in URLs', async () => {
  const runtime = createBrowserRuntime({ provider: fixture().provider });
  const runner = await runtime.open();
  await runner.observe();
  for (const bad of [
    null, 'x', {}, { kind: 'bogus' }, { kind: 'click' }, { kind: 'click', ref: 'e1', extra: 1 },
    { kind: 'navigate', url: 'file:///etc/passwd' }, { kind: 'navigate', url: 'https://user:pass@example.test/' },
    { kind: 'type', ref: 'e2', text: 'x', secret: 'token' }, { kind: 'press', key: 'F13' },
    { kind: 'scroll', direction: 'left' }, { kind: 'tab', op: 'switch', index: 99 },
  ]) {
    await assert.rejects(runner.act(bad), (e) => codeOf(e) === BROWSER_ERRORS.ACTION_INVALID, JSON.stringify(bad));
  }
  assert.equal(runner.stats().failures, 0, 'rejected malformed actions do not count as provider failures');
});

test('browser runtime requires an observation before acting on an element reference', async () => {
  const runtime = createBrowserRuntime({ provider: fixture().provider });
  const runner = await runtime.open();
  await assert.rejects(runner.act({ kind: 'click', ref: 'e1' }), (e) => codeOf(e) === BROWSER_ERRORS.REF_STALE);
  await runner.observe();
  await runner.act({ kind: 'click', ref: 'e1' });
});

test('browser runtime types a named secret, counts it and keeps it out of the trace', async () => {
  const fx = fixture();
  const runtime = createBrowserRuntime({ provider: fx.provider, secrets: { token: 'super-secret-value' } });
  const runner = await runtime.open();
  await runner.observe();
  await runner.act({ kind: 'type', ref: 'e2', secret: 'token' });
  assert.deepEqual(fx.actions.at(-1), { kind: 'type', ref: 'e2', text: 'super-secret-value' });
  assert.equal(runner.stats().secretsTyped, 1);
  assert.equal(runner.trace().at(-1)!.action, 'type e2 secret:token(18)');
  assert.equal(JSON.stringify(runner.trace()).includes('super-secret-value'), false);
  await assert.rejects(runner.act({ kind: 'type', ref: 'e2', secret: 'unknown' }),
    (e) => codeOf(e) === BROWSER_ERRORS.SECRET_UNKNOWN);
});

test('browser runtime enforces the action limit and records provider failures', async () => {
  let calls = 0;
  const failing = fixture({ act: () => { calls += 1; if (calls === 1) throw new Error('provider died'); return baseObservation(); } });
  const runtime = createBrowserRuntime({ provider: failing.provider, maxActions: 2 });
  const runner = await runtime.open();
  await runner.observe();
  await assert.rejects(runner.act({ kind: 'press', key: 'Tab' }), (e) => codeOf(e) === BROWSER_ERRORS.PROVIDER_FAILED);
  await runner.act({ kind: 'press', key: 'Tab' });
  await assert.rejects(runner.act({ kind: 'press', key: 'Tab' }), (e) => codeOf(e) === BROWSER_ERRORS.ACTION_LIMIT);
  assert.equal(runner.stats().failures, 1);
  assert.equal(runner.verifyTrace().ok, true);
});

test('browser runtime heals a stale element reference once by its descriptor', async () => {
  let observations = 0;
  const fx = fixture({
    observation: () => {
      observations += 1;
      if (observations === 1) return baseObservation();
      return baseObservation({ nodes: [{ ref: 'e9', depth: 0, role: 'link', name: 'Next' }] });
    },
    act: (action) => {
      const ref = (action as { ref?: string }).ref;
      if (ref === 'e1') throw new BrowserError(BROWSER_ERRORS.NOT_INTERACTABLE, 'detached');
      return baseObservation({ nodes: [{ ref: 'e9', depth: 0, role: 'link', name: 'Next' }] });
    },
  });
  const runtime = createBrowserRuntime({ provider: fx.provider });
  const runner = await runtime.open();
  await runner.observe();
  const acted = await runner.act({ kind: 'click', ref: 'e1' });
  assert.equal(acted.index, 0);
  assert.equal(fx.actions.length, 2);
  assert.equal(runner.stats().healed, 1);
  assert.equal(runner.trace()[0]!.healed, 'e9');
});

test('browser runtime reports the original failure when a heal cannot resolve uniquely', async () => {
  const fx = fixture({
    observation: () => baseObservation({ nodes: [
      { ref: 'e1', depth: 0, role: 'link', name: 'Next' },
      { ref: 'e5', depth: 0, role: 'link', name: 'Next' },
    ] }),
    act: () => { throw new BrowserError(BROWSER_ERRORS.ELEMENT_MISSING, 'gone'); },
  });
  const runtime = createBrowserRuntime({ provider: fx.provider });
  const runner = await runtime.open();
  await runner.observe();
  await assert.rejects(runner.act({ kind: 'click', ref: 'e1' }), (e) => codeOf(e) === BROWSER_ERRORS.ELEMENT_MISSING);
  assert.equal(runner.stats().healed, 0);
});

test('browser runtime validates and records screenshots and rejects unsupported providers', async () => {
  const shot = { schema: BROWSER_SCREENSHOT_SCHEMA, mime: 'image/png', width: 800, height: 600, bytes: 1, data: 'AA==' };
  const runtime = createBrowserRuntime({ provider: fixture({ screenshot: () => shot }).provider });
  const runner = await runtime.open();
  const acted = await runner.act({ kind: 'screenshot' });
  assert.deepEqual(acted.screenshot, shot);
  assert.equal(runner.trace()[0]!.action, 'screenshot 800x600 image/png 1b');
  const unsupported = createBrowserRuntime({ provider: fixture().provider });
  const bare = await unsupported.open();
  await assert.rejects(bare.act({ kind: 'screenshot' }), (e) => codeOf(e) === BROWSER_ERRORS.SCREENSHOT_UNSUPPORTED);
  const invalid = createBrowserRuntime({ provider: fixture({ screenshot: () => ({ ...shot, bytes: 9 }) }).provider });
  const broken = await invalid.open();
  await assert.rejects(broken.act({ kind: 'screenshot' }), (e) => codeOf(e) === BROWSER_ERRORS.PROVIDER_FAILED);
});

test('browser runtime trace verification detects a tampered chain at the broken index', async () => {
  const runtime = createBrowserRuntime({ provider: fixture().provider });
  const runner = await runtime.open();
  await runner.observe();
  await runner.act({ kind: 'press', key: 'Tab' });
  await runner.act({ kind: 'press', key: 'Enter' });
  const trace = runner.trace();
  assert.equal(trace[0]!.prevDigest, BROWSER_TRACE_GENESIS);
  assert.equal(runner.verifyTrace().head, trace.at(-1)!.digest);
  const tampered = trace.map((entry, index) => (index === 1 ? { ...entry, ok: !entry.ok } : entry));
  const report = verifyBrowserTrace(tampered);
  assert.equal(report.ok, false);
  assert.equal(report.brokenIndex, 1);
  assert.equal(verifyBrowserTrace([]).ok, true);
});

test('browser runtime maps action timeouts, closes idempotently and refuses post-close calls', async () => {
  const runtime = createBrowserRuntime({
    provider: fixture({ act: () => new Promise(() => {}) }).provider,
    actionTimeoutMs: 15,
  });
  const runner = await runtime.open();
  await assert.rejects(runner.act({ kind: 'press', key: 'Tab' }), (e) => codeOf(e) === BROWSER_ERRORS.TIMEOUT);
  await runner.close();
  await runner.close();
  await assert.rejects(runner.observe(), (e) => codeOf(e) === BROWSER_ERRORS.SESSION_CLOSED);
  await assert.rejects(runner.act({ kind: 'press', key: 'Tab' }), (e) => codeOf(e) === BROWSER_ERRORS.SESSION_CLOSED);
  const fx = fixture();
  const tracked = createBrowserRuntime({ provider: fx.provider });
  const trackedRunner = await tracked.open();
  await trackedRunner.close();
  assert.equal(fx.closes, 1);
});

// ── Part six: CDP, WebDriver, launch helpers and OaK port ────────────────

test('handleCdpMessage routes results and errors and ignores events and malformed frames', () => {
  const pending = new Map<number, { method: string; clear(): void; resolve(r: Record<string, unknown>): void; reject(e: BrowserError): void }>();
  const slot = (id: number, method: string) => {
    const state: { resolved?: unknown; rejected?: BrowserError; cleared: number } = { cleared: 0 };
    pending.set(id, {
      method,
      clear() { state.cleared += 1; },
      resolve(result) { state.resolved = result; },
      reject(error) { state.rejected = error; },
    });
    return state;
  };
  const ok = slot(1, 'Runtime.evaluate');
  handleCdpMessage('not json', pending);
  handleCdpMessage('{"method":"Page.loadEventFired"}', pending);
  handleCdpMessage('{"id":"1","result":{}}', pending);
  handleCdpMessage('{"id":99,"result":{}}', pending);
  assert.equal(ok.cleared, 0);
  handleCdpMessage('{"id":1,"result":{"value":7}}', pending);
  assert.deepEqual(ok.resolved, { value: 7 });
  assert.equal(ok.cleared, 1);
  const failed = slot(2, 'Page.navigate');
  handleCdpMessage('{"id":2,"error":{"code":-32000,"message":"nope"}}', pending);
  assert.equal(failed.rejected?.code, BROWSER_ERRORS.CDP_ERROR);
  assert.match(failed.rejected?.message ?? '', /nope/);
});

test('createCdpClient serializes frames, rejects when closed and cancels on disconnect', async () => {
  assert.throws(() => createCdpClient({ isOpen: () => true, send: () => {}, close: () => {}, onMessage: () => {}, onClose: () => {} }, 0),
    /timeoutMs must be a positive integer/);
  const sent: Array<Record<string, unknown>> = [];
  let handler: ((data: string) => void) | null = null;
  let closeHandler: (() => void) | null = null;
  let open = true;
  const transport = {
    isOpen: () => open,
    send: (data: string) => { sent.push(JSON.parse(data) as Record<string, unknown>); },
    close: () => { open = false; },
    onMessage: (h: (data: string) => void) => { handler = h; },
    onClose: (h: () => void) => { closeHandler = h; },
  };
  const client = createCdpClient(transport, 1000);
  const reply = client.send('Browser.getVersion', { a: 1 }, 'S1');
  assert.deepEqual(sent[0], { id: 1, method: 'Browser.getVersion', params: { a: 1 }, sessionId: 'S1' });
  handler!('{"id":1,"result":{"product":"Chrome"}}');
  assert.deepEqual(await reply, { product: 'Chrome' });
  const inflight = client.send('Page.navigate');
  closeHandler!();
  await assert.rejects(inflight, (e) => codeOf(e) === BROWSER_ERRORS.CONNECT_FAILED);
  client.close();
  await assert.rejects(client.send('Page.navigate'), (e) => codeOf(e) === BROWSER_ERRORS.CONNECT_FAILED);
});

test('buildObservationNodes walks the accessibility tree in document order and bounds nodes', () => {
  const raw = [
    { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '3'], backendDOMNodeId: 1 },
    { nodeId: '2', role: { value: 'link' }, name: { value: 'Next' }, backendDOMNodeId: 2, childIds: [] },
    { nodeId: '3', role: { value: 'textbox' }, name: { value: 'Search' }, value: { value: 'abc' },
      backendDOMNodeId: 3, properties: [{ name: 'disabled', value: { value: true } }] },
    { nodeId: '4', role: { value: 'generic' }, backendDOMNodeId: 4 },
  ];
  const built = buildObservationNodes(raw, 10);
  assert.deepEqual(built.nodes.map((n) => `${n.ref}:${n.role}:${n.name}`), ['e1:link:Next', 'e2:textbox:Search']);
  assert.equal(built.nodes[1]!.value, 'abc');
  assert.equal(built.nodes[1]!.disabled, true);
  assert.equal(built.refs.get('e2'), 3);
  assert.equal(built.truncated, false);
  const truncated = buildObservationNodes(raw, 1);
  assert.equal(truncated.nodes.length, 1);
  assert.equal(truncated.truncated, true);
  assert.throws(() => buildObservationNodes('x', 1), /must be an array/);
  assert.throws(() => buildObservationNodes([], 0), /maxNodes/);
});

test('CDP and WebDriver provider configurations are validated before use', async () => {
  assert.throws(() => createCdpBrowserProvider({ endpoint: '' }), /CDP endpoint/);
  assert.throws(() => createCdpBrowserProvider({ endpoint: 'ws://x', timeoutMs: 0 }), /timeoutMs/);
  const provider = createCdpBrowserProvider({ endpoint: 'ws://127.0.0.1:1/devtools/browser/x' });
  await provider.dispose();
  await assert.rejects(provider.open({}), (e) => codeOf(e) === BROWSER_ERRORS.SESSION_CLOSED);
  assert.equal(provider.contract, 'operon.browser.provider/1');
  assert.throws(() => createWebDriverBrowserProvider(null as never), /options must be an object/);
  assert.throws(() => createWebDriverBrowserProvider({ endpoint: '' }), /WebDriver endpoint/);
  assert.throws(() => createWebDriverBrowserProvider({ endpoint: 'http://x', browserName: '' }), /browserName/);
  assert.throws(() => createWebDriverBrowserProvider({ endpoint: 'http://x', capabilities: [] as never }), /capabilities/);
  assert.throws(() => createWebDriverBrowserProvider({ endpoint: 'http://x', timeoutMs: 0 }), /timeoutMs/);
  assert.match(WEBDRIVER_SNAPSHOT_SCRIPT, /__operonRefs/);
  const wd = createWebDriverBrowserProvider({ endpoint: 'http://127.0.0.1:1/' });
  await wd.dispose();
  await assert.rejects(wd.open(), (e) => codeOf(e) === BROWSER_ERRORS.SESSION_CLOSED);
});

test('launch helpers build deterministic arguments and locate executables', () => {
  const args = browserArgs({ userDataDir: '/tmp/ud' });
  assert.ok(args.includes('--user-data-dir=/tmp/ud'));
  assert.ok(args.includes('--window-size=1280,800'));
  assert.equal(args.at(-1), 'about:blank');
  assert.equal(args.includes('--no-sandbox'), false);
  const sandboxed = browserArgs({ userDataDir: '/tmp/ud', noSandbox: true, extraArgs: ['--lang=en'], viewport: { width: 800, height: 600 } });
  assert.ok(sandboxed.includes('--no-sandbox'));
  assert.ok(sandboxed.includes('--lang=en'));
  assert.ok(sandboxed.includes('--window-size=800,600'));

  const dir = tmp('bin');
  const exe = join(dir, 'custom-browser');
  writeFileSync(exe, '#!/bin/sh\nexit 0\n');
  chmodSync(exe, 0o755);
  assert.equal(findBrowserExecutable({ env: { OPERON_BROWSER_BIN: exe } }), exe);
  assert.equal(findBrowserExecutable({ env: { OPERON_BROWSER_BIN: join(dir, 'missing') }, names: ['definitely-missing-browser'] }), null);
  const driver = join(dir, 'custom-driver');
  writeFileSync(driver, '#!/bin/sh\nexit 0\n');
  chmodSync(driver, 0o755);
  assert.equal(findWebDriverExecutable({ env: { OPERON_WEBDRIVER_BIN: driver } }), driver);
  assert.equal(findWebDriverExecutable({ browser: 'firefox', env: { OPERON_WEBDRIVER_BIN: join(dir, 'missing') }, names: ['nope'] }), null);
  assert.ok(Array.isArray(WEBDRIVER_DRIVER_NAMES.chrome));
});

test('browser OaK kernel port compiles the injected cortex ontology and distinguishes unknown tools', () => {
  assert.equal(BROWSER_CORTEX_OAK_DEFAULTS.evaluatorId, 'browser:cortex-ontology');
  const seen: unknown[] = [];
  const ontology = {
    id: 'urn:test:stay', classes: [{ id: 'Stay', label: 'Stay' }],
    properties: [
      { id: 'id', kind: 'datatype', domain: 'Stay', range: 'http://www.w3.org/2001/XMLSchema#string', required: true, primaryKey: true },
      { id: 'name', kind: 'datatype', domain: 'Stay', range: 'http://www.w3.org/2001/XMLSchema#string' },
    ],
  };
  const port = createBrowserOakKernelPort({
    cortex: { compileOntology: (doc: unknown) => { seen.push(doc); return { fingerprint: 'fp-1' }; } },
    ontology,
    records: [{ __type: 'Stay', id: 's1' }],
  });
  assert.equal(port.contract, 'operon.oak.port/1');
  assert.equal(seen.length, 1);
  assert.deepEqual(port.list(), []);
  const unknown = port.execute('missing', null);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'E_OAK_TOOL_UNKNOWN');
  for (const bad of [null, { cortex: {}, ontology, records: [] }, { cortex: { compileOntology: () => ({}) }, ontology, records: [] }]) {
    assert.throws(() => createBrowserOakKernelPort(bad), (e) => codeOf(e) === BROWSER_ERRORS.AGENT_CONFIG);
  }
});

