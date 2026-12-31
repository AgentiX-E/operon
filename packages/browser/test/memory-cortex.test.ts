// Browser cortex memory adapter: structural ingest/search store mapped to the
// browser memory provider protocol through the shared session backend.

import test from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_ERRORS, MEMORY_ERRORS } from '@agentix-e/operon-specs';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { createMemoryRuntime } = __agent;
type MemoryRecallRequest = __agent.MemoryRecallRequest;
type MemoryProposeRequest = __agent.MemoryProposeRequest;
type MemoryProvider = __agent.MemoryProvider;

import {
  BROWSER_CORTEX_DEFAULTS, BrowserError, createBrowserCortexMemoryBackend,
} from '../dist/index.js';

const expectConfig = (fn: () => unknown): void => {
  assert.throws(fn, (error) => error instanceof BrowserError
    && (error as { code?: string }).code === BROWSER_ERRORS.AGENT_CONFIG);
};

interface SessionLike {
  readonly id: string;
  readonly at: number;
  readonly turns: readonly { readonly role: string; readonly content: string }[];
}

function cortexStub(): {
  store: {
    ingest(sessions: readonly SessionLike[]): Record<string, unknown>;
    search(query: string, options: { readonly limit: number }): readonly { text: string; score?: number }[];
  };
  ingests: SessionLike[];
  searches: { query: string; limit: number }[];
  sessions: Map<string, string>;
  hits: { text: string; score?: number }[];
} {
  const sessions = new Map<string, string>();
  const ingests: SessionLike[] = [];
  const searches: { query: string; limit: number }[] = [];
  const state = {
    sessions,
    ingests,
    searches,
    hits: [] as { text: string; score?: number }[],
    store: {
      ingest(list: readonly SessionLike[]) {
        ingests.push(...list);
        let duplicates = 0;
        let replaced = 0;
        const skipped: string[] = [];
        for (const session of list) {
          const text = session.turns.map((turn) => turn.content).join('\n');
          if (text.trim().length === 0) {
            skipped.push(session.id);
            continue;
          }
          const existing = sessions.get(session.id);
          if (existing === undefined) sessions.set(session.id, text);
          else if (existing === text) duplicates += 1;
          else {
            replaced += 1;
            sessions.set(session.id, text);
          }
        }
        return {
          sessions: list.length, turns: list.length, skipped, duplicates, replaced,
        };
      },
      search(query: string, options: { readonly limit: number }) {
        searches.push({ query, limit: options.limit });
        return state.hits.slice(0, options.limit);
      },
    },
  };
  return state;
}

const ticket = { schema: 'operon.memory.ticket/1' as const, token: 'ticket-1' };

function recallRequest(overrides: Partial<Record<string, unknown>> = {}): MemoryRecallRequest {
  return {
    contract: 'operon.memory.provider',
    schema: 'operon.memory.request/1',
    scope: 'local',
    query: 'alpha',
    limit: 5,
    ticket,
    owner: null,
    deviceId: null,
    context: null,
    ...overrides,
  } as MemoryRecallRequest;
}

function proposeRequest(entry: { id: string | null; text: string }): MemoryProposeRequest {
  return {
    contract: 'operon.memory.provider',
    schema: 'operon.memory.request/1',
    entry,
    owner: null,
    deviceId: null,
    context: null,
  } as MemoryProposeRequest;
}

test('createBrowserCortexMemoryBackend validates options and identity', () => {
  const valid = cortexStub().store;
  for (const bad of [null, 'x', 7, [], { cortex: valid, extra: 1 }]) {
    expectConfig(() => createBrowserCortexMemoryBackend(bad));
  }
  expectConfig(() => createBrowserCortexMemoryBackend({}));
  expectConfig(() => createBrowserCortexMemoryBackend({ cortex: {} }));
  expectConfig(() => createBrowserCortexMemoryBackend({ cortex: { ingest: () => ({}), search: 'x' } }));
  expectConfig(() => createBrowserCortexMemoryBackend({ cortex: valid, name: '' }));
  expectConfig(() => createBrowserCortexMemoryBackend({ cortex: valid, deviceId: '' }));
  expectConfig(() => createBrowserCortexMemoryBackend({ cortex: valid, owner: 7 }));
  expectConfig(() => createBrowserCortexMemoryBackend({ cortex: valid, idPrefix: '' }));
  expectConfig(() => createBrowserCortexMemoryBackend({ cortex: valid, idPrefix: 'p'.repeat(65) }));
  expectConfig(() => createBrowserCortexMemoryBackend({ cortex: valid, now: 'soon' }));

  const provider = createBrowserCortexMemoryBackend({ cortex: valid });
  assert.equal(provider.name, BROWSER_CORTEX_DEFAULTS.name);
  assert.deepEqual(provider.describe?.(), { localRecall: true });
  assert.equal(provider.deviceId?.(), null);
  assert.equal(provider.ownerOf?.(), null);
  assert.equal(Object.isFrozen(provider), true);
  const named = createBrowserCortexMemoryBackend({
    cortex: valid, name: 'tab-cortex', deviceId: 'tab-1', owner: 'alice',
  });
  assert.equal(named.name, 'tab-cortex');
  assert.equal(named.deviceId?.(), 'tab-1');
  assert.equal(named.ownerOf?.(), 'alice');
});

test('browser cortex memory maps recall scopes and ticks', async () => {
  const cortex = cortexStub();
  cortex.hits = [
    { text: 'alpha first', score: 0.9 },
    { text: 'alpha second' },
    { text: 'alpha third', score: 0.1 },
  ];
  const provider = createBrowserCortexMemoryBackend({ cortex: cortex.store, now: () => 42 }) as MemoryProvider;

  const unticketed = await provider.recall(recallRequest({ ticket: null }));
  assert.deepEqual(unticketed, { skipped: { code: MEMORY_ERRORS.TICKET_MISSING } });
  assert.equal(cortex.searches.length, 0);

  const local = await provider.recall(recallRequest({ limit: 2 }));
  assert.deepEqual(cortex.searches, [{ query: 'alpha', limit: 2 }]);
  assert.deepEqual(local, {
    items: [
      { id: 'cortex:0', text: 'alpha first', score: 0.9, state: 'active' },
      { id: 'cortex:1', text: 'alpha second', score: 0, state: 'active' },
    ],
  });

  const remote = await provider.recall(recallRequest({ scope: 'remote' }));
  assert.deepEqual(remote, { items: [] });
  assert.equal(cortex.searches.length, 1);
});

test('browser cortex memory maps proposals to ingest decisions', async () => {
  const cortex = cortexStub();
  const provider = createBrowserCortexMemoryBackend({
    cortex: cortex.store, idPrefix: 'web', now: () => 1700,
  }) as MemoryProvider & { propose(request: MemoryProposeRequest): Promise<unknown> };

  const stored = await provider.propose(proposeRequest({ id: null, text: 'alpha route' }));
  assert.equal((stored as { admitted: boolean }).admitted, true);
  assert.equal((stored as { reason: string }).reason, 'stored');
  assert.match((stored as { id: string }).id, /^web-/);
  assert.equal(cortex.ingests.length, 1);
  assert.deepEqual(cortex.ingests[0], {
    id: (stored as { id: string }).id,
    at: 1700,
    turns: [{ role: 'user', content: 'alpha route' }],
  });

  const duplicate = await provider.propose(proposeRequest({ id: (stored as { id: string }).id, text: 'alpha route' }));
  assert.deepEqual(duplicate, { admitted: false, id: (stored as { id: string }).id, reason: 'duplicate' });

  const replaced = await provider.propose(proposeRequest({ id: (stored as { id: string }).id, text: 'alpha updated' }));
  assert.deepEqual(replaced, { admitted: false, id: (stored as { id: string }).id, reason: 'replaced' });

  const rejected = await provider.propose(proposeRequest({ id: 'blank', text: '   ' }));
  assert.deepEqual(rejected, { admitted: false, id: 'blank', reason: 'rejected' });
  assert.equal(cortex.sessions.get('blank'), undefined);
});

test('browser cortex memory works under the browser memory runtime', async () => {
  const cortex = cortexStub();
  cortex.hits = [{ text: 'alpha route', score: 0.8 }];
  const provider = createBrowserCortexMemoryBackend({ cortex: cortex.store, deviceId: 'tab-1' });
  const runtime = createMemoryRuntime({ provider });
  const proposed = await runtime.propose({ text: 'alpha route' });
  assert.equal(proposed.ok, true);
  const recalled = await runtime.recall({ query: 'alpha', ticket });
  assert.equal(recalled.ok, true);
  if (!recalled.ok) return;
  assert.deepEqual(recalled.items.map((item) => ({ text: item.text, origin: item.origin })), [
    { text: 'alpha route', origin: 'local' },
  ]);
  assert.equal(recalled.local.status, 'merged');
  const degraded = await runtime.recall({ query: 'alpha', ticket: null });
  assert.equal(degraded.ok, true);
  if (!degraded.ok) return;
  assert.equal(degraded.local.status, 'skipped');
  assert.equal(degraded.items.length, 0);
});
