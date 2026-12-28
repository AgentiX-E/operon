import test from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_ERRORS } from '@agentix-e/operon-specs';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { createMemoryRuntime } = __agent;
type MemoryRecallRequest = __agent.MemoryRecallRequest;
type MemoryProposeRequest = __agent.MemoryProposeRequest;

import {
  BrowserError, createWebStorageStore, createBrowserMemoryProvider,
} from '../dist/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectConfig = (fn: () => unknown): void => {
  assert.throws(fn, (error) => error instanceof BrowserError && codeOf(error) === BROWSER_ERRORS.AGENT_CONFIG);
};

interface Store {
  readonly data: Map<string, string>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function storage(initial: Record<string, string> = {}): Store {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key)! : null),
    setItem: (key, value) => { data.set(key, value); },
  };
}

const memoryStore = () => {
  let raw: unknown = null;
  return {
    get raw() { return raw; },
    read: () => raw,
    write: (_key: string, value: unknown) => { raw = value; },
  };
};

const ticket = { schema: 'operon.memory.ticket/1' as const, token: 'ticket-1' };

test('createWebStorageStore adapts Web Storage and tolerates missing or corrupt entries', () => {
  for (const bad of [null, {}, { getItem: 1, setItem: () => undefined }, { getItem: () => null }]) {
    expectConfig(() => createWebStorageStore(bad));
  }
  expectConfig(() => createWebStorageStore(storage(), ''));
  expectConfig(() => createWebStorageStore(storage(), '   '));
  const web = storage({ 'app.entries': 'not json' });
  const store = createWebStorageStore(web, 'app');
  assert.equal(store.read('missing'), null);
  assert.equal(store.read('entries'), null);
  store.write('entries', [{ id: 'a', text: 'alpha' }]);
  assert.deepEqual(store.read('entries'), [{ id: 'a', text: 'alpha' }]);
  assert.equal(web.data.get('app.entries'), '[{"id":"a","text":"alpha"}]');
});

test('createBrowserMemoryProvider validates its configuration', () => {
  const store = memoryStore();
  for (const bad of [null, 'x', 7, []]) expectConfig(() => createBrowserMemoryProvider(bad));
  expectConfig(() => createBrowserMemoryProvider({ store, extra: 1 }));
  expectConfig(() => createBrowserMemoryProvider({}));
  expectConfig(() => createBrowserMemoryProvider({ store: { read: () => null } }));
  expectConfig(() => createBrowserMemoryProvider({ store: { read: 'x', write: () => undefined } }));
  expectConfig(() => createBrowserMemoryProvider({ store, name: '' }));
  expectConfig(() => createBrowserMemoryProvider({ store, name: 7 }));
  expectConfig(() => createBrowserMemoryProvider({ store, deviceId: 7 }));
  expectConfig(() => createBrowserMemoryProvider({ store, deviceId: '   ' }));
  expectConfig(() => createBrowserMemoryProvider({ store, owner: 7 }));
  expectConfig(() => createBrowserMemoryProvider({ store, remote: 'x' }));
  expectConfig(() => createBrowserMemoryProvider({ store, remote: {} }));
  expectConfig(() => createBrowserMemoryProvider({ store, remote: { recall: () => ({ items: [] }), propose: 7 } }));
  expectConfig(() => createBrowserMemoryProvider({ store, share: 'yes' }));
  const provider = createBrowserMemoryProvider({ store, deviceId: 'dev-1', owner: 'owner-1' });
  assert.equal(provider.name, 'browser-local');
  assert.deepEqual(provider.describe?.(), { localRecall: true });
  assert.equal(provider.deviceId?.(), 'dev-1');
  assert.equal(provider.ownerOf?.(), 'owner-1');
  const bare = createBrowserMemoryProvider({ store });
  assert.equal(bare.deviceId?.(), null);
  assert.equal(bare.ownerOf?.(), null);
});

test('local recall ranks by BM25 lexical relevance, skips malformed entries and honours ticket and limit rules', async () => {
  const store = memoryStore();
  const provider = createBrowserMemoryProvider({ store, deviceId: 'dev-1' });
  const request = (overrides: Record<string, unknown> = {}): MemoryRecallRequest => ({
    contract: 'operon.memory.provider',
    schema: 'operon.memory.request/1',
    scope: 'local',
    query: 'alpha beta',
    limit: 5,
    ticket: { schema: 'operon.memory.ticket/1', token: 't1' },
    owner: null,
    deviceId: 'dev-1',
    context: null,
    ...overrides,
  }) as MemoryRecallRequest;

  assert.deepEqual(await provider.recall(request({ ticket: null })), { skipped: { code: 'E_MEMORY_TICKET_MISSING' } });
  store.write('entries', 'not-an-array');
  assert.deepEqual(await provider.recall(request()), { items: [] });
  store.write('entries', [
    7,
    { id: 'missing-text' },
    { id: 'b', text: 'alpha beta' },
    { id: 'a', text: 'alpha beta two' },
    { id: 'c', text: 'alpha only' },
    { id: 'z', text: 'unrelated' },
  ]);
  const broad = await provider.recall(request()) as { items: Array<{ id: string; score: number }> };
  // The shorter match ranks first; the document matching one query term ranks last.
  assert.deepEqual(broad.items.map((item) => item.id), ['b', 'a', 'c']);
  assert.ok(broad.items[0]!.score > broad.items[1]!.score);
  assert.ok(broad.items[1]!.score > broad.items[2]!.score);
  assert.ok(broad.items[2]!.score > 0);
  const limited = await provider.recall(request({ limit: 1 })) as { items: Array<{ id: string }> };
  assert.deepEqual(limited.items.map((item) => item.id), ['b']);
  const single = await provider.recall(request({ query: '  alpha  ' })) as
    { items: Array<{ id: string; text: string; score: number; state: string }> };
  // Length normalization ranks the one-term documents above the three-term one.
  assert.deepEqual(single.items.map((item) => item.id), ['c', 'b', 'a']);
  assert.ok(single.items[0]!.score > single.items[1]!.score);
  assert.ok(single.items[1]!.score > single.items[2]!.score);
  assert.deepEqual(single.items[0], {
    id: 'c', text: 'alpha only', score: single.items[0]!.score, state: 'active',
  });
});

test('propose stays private by default and shares only when the host opted in', async () => {
  const store = memoryStore();
  const calls: MemoryProposeRequest[] = [];
  const remote = {
    recall: () => ({ items: [] }),
    propose: (req: MemoryProposeRequest) => {
      calls.push(req);
      return { admitted: true, id: req.entry.id, reason: 'stored-remote' };
    },
  };
  const privateProvider = createBrowserMemoryProvider({ store, remote });
  const first = await privateProvider.propose!({ entry: { id: null, text: 'alpha note' } } as MemoryProposeRequest);
  assert.equal((first as { admitted: boolean }).admitted, true);
  assert.equal((first as { reason: string }).reason, 'stored-local');
  assert.equal((first as { id: string }).id.startsWith('mem-'), true);
  assert.equal(calls.length, 0);
  const duplicate = await privateProvider.propose!({ entry: { id: null, text: 'alpha note' } } as MemoryProposeRequest);
  assert.deepEqual(duplicate, { admitted: false, id: (first as { id: string }).id, reason: 'duplicate' });
  const explicit = await privateProvider.propose!({ entry: { id: 'custom-id', text: 'beta note' } } as MemoryProposeRequest);
  assert.deepEqual(explicit, { admitted: true, id: 'custom-id', reason: 'stored-local' });

  const sharing = createBrowserMemoryProvider({ store: memoryStore(), remote, share: true });
  const shared = await sharing.propose!({ entry: { id: null, text: 'gamma note' } } as MemoryProposeRequest) as
    { admitted: boolean; id: string; reason: string };
  assert.equal(shared.admitted, true);
  assert.equal(shared.reason, 'stored-remote');
  assert.match(shared.id, /^mem-/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.entry, { id: shared.id, text: 'gamma note' });
  const localOnly = createBrowserMemoryProvider({ store: memoryStore(), remote: { recall: () => ({ items: [] }) }, share: true });
  const kept = await localOnly.propose!({ entry: { id: null, text: 'delta note' } } as MemoryProposeRequest);
  assert.equal((kept as { reason: string }).reason, 'stored-local');
});

test('remote scope forwards to the injected far port and stays empty without one', async () => {
  const seen: MemoryRecallRequest[] = [];
  const provider = createBrowserMemoryProvider({
    store: memoryStore(),
    remote: { recall: (req: MemoryRecallRequest) => { seen.push(req); return { items: [{ id: 'r1', text: 'far' }] }; } },
  });
  const request = {
    contract: 'operon.memory.provider', schema: 'operon.memory.request/1', scope: 'remote',
    query: 'q', limit: 3, ticket: null, owner: null, deviceId: null, context: null,
  } as MemoryRecallRequest;
  assert.deepEqual(await provider.recall(request), { items: [{ id: 'r1', text: 'far' }] });
  assert.equal(seen.length, 1);
  const isolated = createBrowserMemoryProvider({ store: memoryStore() });
  assert.deepEqual(await isolated.recall(request), { items: [] });
});

test('the memory runtime merges browser-local and far memory deterministically', async () => {
  const store = memoryStore();
  const provider = createBrowserMemoryProvider({
    store,
    deviceId: 'dev-9',
    owner: 'owner-9',
    remote: { recall: () => ({ items: [{ id: 'r1', text: 'alpha far', score: 3 }] }) },
  });
  const runtime = createMemoryRuntime({ provider });
  await runtime.propose({ text: 'alpha near' });
  const recalled = await runtime.recall({ query: 'alpha', ticket });
  assert.equal(recalled.ok, true);
  if (!recalled.ok) return;
  assert.deepEqual(recalled.items.map((item) => item.origin), ['remote', 'local']);
  assert.deepEqual(recalled.counts, { local: 1, remote: 1, total: 2, unusable: 0, duplicates: 0, truncated: 0 });
  assert.equal(recalled.local.status, 'merged');
  const degraded = await runtime.recall({ query: 'alpha', ticket: null });
  assert.equal(degraded.ok, true);
  if (!degraded.ok) return;
  assert.equal(degraded.local.status, 'skipped');
  assert.equal(degraded.counts.total, 1);
});

test('browser memory provider recalls semantically through an injected embedder', async () => {
  expectConfig(() => createBrowserMemoryProvider({ store: memoryStore(), embedder: {} }));
  expectConfig(() => createBrowserMemoryProvider({ store: memoryStore(), embedder: 'x' }));
  let calls = 0;
  const embedder = {
    async embed(texts: readonly string[]) {
      calls += 1;
      return texts.map((text) => (text.includes('dinner') || text === 'meal' ? [1, 0] : [0.6, 0.8]));
    },
  };
  const provider = createBrowserMemoryProvider({ store: memoryStore(), embedder });
  const base = {
    contract: 'operon.memory.provider' as const,
    schema: 'operon.memory.request/1' as const,
    query: 'meal',
    limit: 8,
    ticket: null,
    owner: null,
    deviceId: null,
    context: null,
  };
  await provider.propose!({ ...base, scope: 'local', entry: { id: 'meal', text: 'we had dinner together' } } as never);
  await provider.propose!({ ...base, scope: 'local', entry: { id: 'party', text: 'the dance was loud' } } as never);
  const localRequest = { ...base, scope: 'local', ticket } as MemoryRecallRequest;
  const recalled = await provider.recall(localRequest) as { items: Array<{ id: string; score: number }> };
  assert.equal(recalled.items[0]!.id, 'meal');
  assert.equal(recalled.items.some((item) => item.id === 'party'), true);
  assert.equal(calls, 1);
  assert.equal(typeof createBrowserMemoryProvider({ store: memoryStore(), embedder: null }).recall, 'function');
});
