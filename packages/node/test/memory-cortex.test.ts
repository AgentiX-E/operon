import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import {
  createCortexMemoryBackend, createNodeMemoryHost, createNodeStorage, createNodeServer,
  CORTEX_MEMORY_DEFAULTS, NODE_ERRORS, NodeError,
} from '../dist/index.js';
import type {
  CortexMemoryHit, CortexMemoryIngestReport, CortexMemorySession, CortexMemorySessionLike,
  NodeMemoryBackend,
} from '../dist/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;

/**
 * A deterministic session memory with the same semantics as cortex's
 * `CortexSessionProvider`: sessions keyed by id, identical replays counted as
 * duplicates, changed content replacing in place, lexical ranking on search.
 */
class SessionMemory implements CortexMemorySessionLike {
  readonly #sessions = new Map<string, { readonly at: number; readonly turns: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[] }>();
  readonly #order: string[] = [];

  ingest(sessions: readonly CortexMemorySession[]): CortexMemoryIngestReport {
    let duplicates = 0;
    let replaced = 0;
    const skipped: string[] = [];
    for (const session of sessions) {
      const text = session.turns.map((turn) => turn.content).join('').trim();
      if (text.length === 0) {
        skipped.push(`empty:${session.id}`);
        continue;
      }
      const held = this.#sessions.get(session.id);
      if (held === undefined) {
        this.#order.push(session.id);
      } else if (held.turns.length === session.turns.length
        && held.turns.every((turn, index) => turn.role === session.turns[index]!.role
          && turn.content === session.turns[index]!.content)) {
        duplicates += 1;
        continue;
      } else {
        replaced += 1;
      }
      this.#sessions.set(session.id, { at: session.at, turns: session.turns });
    }
    let turns = 0;
    for (const held of this.#sessions.values()) turns += held.turns.length;
    return { sessions: this.#sessions.size, turns, skipped, duplicates, replaced };
  }

  search(query: string, options: { readonly limit: number }): readonly CortexMemoryHit[] {
    const terms = query.toLowerCase().split(/\s+/).filter((term) => term.length > 0);
    const hits: CortexMemoryHit[] = [];
    for (const id of this.#order) {
      const held = this.#sessions.get(id)!;
      const text = held.turns.map((turn) => turn.content).join('\n');
      let score = 0;
      for (const term of terms) if (text.toLowerCase().includes(term)) score += 1;
      if (score > 0) hits.push({ text, score, at: held.at });
    }
    hits.sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
    return hits.slice(0, options.limit);
  }
}

const propose = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  contract: 'operon.memory.provider',
  schema: 'operon.memory.request/1',
  entry: { id: null, text: 'alpha note' },
  owner: null,
  deviceId: null,
  context: null,
  ...overrides,
});

const recall = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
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

test('createCortexMemoryBackend validates every option', () => {
  const configError = (fn: () => unknown): boolean => {
    assert.throws(fn, (error) => error instanceof NodeError && error.code === NODE_ERRORS.CONFIG);
    return true;
  };
  const cortex = new SessionMemory();
  assert.equal(CORTEX_MEMORY_DEFAULTS.idPrefix, 'cortex');
  assert.ok(configError(() => createCortexMemoryBackend(null)));
  assert.ok(configError(() => createCortexMemoryBackend([])));
  assert.ok(configError(() => createCortexMemoryBackend({ cortex, extra: 1 })));
  for (const bad of [undefined, null, {}, { ingest: () => undefined }, { search: () => undefined }, 'memory']) {
    assert.ok(configError(() => createCortexMemoryBackend({ cortex: bad })));
  }
  for (const idPrefix of [7, '', '   ', 'p'.repeat(65)]) {
    assert.ok(configError(() => createCortexMemoryBackend({ cortex, idPrefix })));
  }
  assert.ok(configError(() => createCortexMemoryBackend({ cortex, now: 7 })));
  const backend = createCortexMemoryBackend({ cortex, idPrefix: 'ctx', now: () => 42 });
  assert.equal(typeof backend.recall, 'function');
  assert.equal(typeof backend.propose, 'function');
});

test('the cortex backend maps session ingest and ranked search to the host decision shape', async () => {
  const cortex = new SessionMemory();
  const backend = createCortexMemoryBackend({ cortex, idPrefix: 'ctx', now: () => 1234 });

  const stored = await backend.propose({ id: null, text: 'alpha beta', owner: null, deviceId: null, context: null });
  assert.equal(stored.admitted, true);
  assert.equal(stored.reason, 'stored');
  assert.match(stored.id!, /^ctx-[0-9a-f]{16}$/);
  assert.equal(cortex.search('alpha', { limit: 1 })[0]!.at, 1234);

  assert.deepEqual(
    await backend.propose({ id: stored.id, text: 'alpha beta', owner: null, deviceId: null, context: null }),
    { admitted: false, id: stored.id, reason: 'duplicate' },
  );
  assert.deepEqual(
    await backend.propose({ id: 'named', text: 'alpha gamma', owner: null, deviceId: null, context: null }),
    { admitted: true, id: 'named', reason: 'stored' },
  );
  assert.deepEqual(
    await backend.propose({ id: 'named', text: 'alpha delta', owner: null, deviceId: null, context: null }),
    { admitted: false, id: 'named', reason: 'replaced' },
  );
  // A session memory that skips a blank session maps to a rejected decision.
  const rejecting = createCortexMemoryBackend({ cortex, now: () => 9 });
  assert.deepEqual(
    await rejecting.propose({ id: 'blank', text: '   ', owner: null, deviceId: null, context: null }),
    { admitted: false, id: 'blank', reason: 'rejected' },
  );

  const ranked = await backend.recall({ query: 'alpha beta', limit: 1, owner: null, deviceId: null, context: null });
  assert.deepEqual(ranked, [{ id: 'ctx:0', text: 'alpha beta', score: 2, state: 'active' }]);
  // A hit without a numeric score reports zero; ids follow the returned order.
  const unscored: CortexMemorySessionLike = {
    ingest: () => ({ sessions: 0, turns: 0, skipped: [], duplicates: 0, replaced: 0 }),
    search: () => [{ text: 'one' }, { text: 'two', score: 0.5 }],
  };
  const bare = createCortexMemoryBackend({ cortex: unscored, now: () => 0 });
  assert.deepEqual(
    await bare.recall({ query: 'any', limit: 4, owner: null, deviceId: null, context: null }),
    [
      { id: 'cortex:0', text: 'one', score: 0, state: 'active' },
      { id: 'cortex:1', text: 'two', score: 0.5, state: 'active' },
    ],
  );
  // Default options read the wall clock when a proposal carries no timestamp.
  const timed = createCortexMemoryBackend({ cortex });
  const before = Date.now();
  await timed.propose({ id: 'clock', text: 'timed entry', owner: null, deviceId: null, context: null });
  const at = (cortex.search('timed', { limit: 1 })[0] as { at?: number } | undefined)?.at ?? 0;
  assert.equal(at >= before, true);
});

interface HttpResult {
  readonly status: number | undefined;
  readonly json: () => Record<string, unknown>;
}

const post = (url: string, payload: unknown): Promise<HttpResult> => new Promise<HttpResult>((resolve, reject) => {
  const body = JSON.stringify(payload);
  const req = http.request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-operon-session': 'sess-1' },
  }, (res: IncomingMessage) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: res.statusCode, json: () => JSON.parse(text) as Record<string, unknown> });
    });
  });
  req.on('error', reject);
  req.end(body);
});

test('a cortex-backed node host serves propose, remote recall and ticketed local recall over HTTP', async () => {
  const storage = createNodeStorage();
  const cortex = new SessionMemory();
  const backend = createCortexMemoryBackend({ cortex, now: () => 500 });
  const memory = createNodeMemoryHost({
    storage, backend, deviceId: 'dev-1', now: () => 100, token: (() => { let n = 0; return () => `t-${++n}`; })(),
  });
  const server = createNodeServer({ storage, memory });
  const address = await server.listen();
  try {
    const base = address.url;
    const first = await post(`${base}/node/memory/propose`, propose({ entry: { id: null, text: 'alpha highway' } }));
    assert.equal(first.status, 200);
    const firstBody = first.json() as { admitted: boolean; id: string; reason: string };
    assert.equal(firstBody.admitted, true);
    assert.equal(firstBody.reason, 'stored');

    const remote = await post(`${base}/node/memory/recall`, recall({ query: 'highway' }));
    assert.deepEqual(remote.json(), {
      items: [{ id: 'cortex:0', text: 'alpha highway', score: 1, state: 'active' }],
    });
    // The duplicate is refused by cortex's ingest receipt, not by the host journal.
    const repeated = await post(`${base}/node/memory/propose`, propose({ entry: { id: firstBody.id, text: 'alpha highway' } }));
    assert.deepEqual(repeated.json(), { admitted: false, id: firstBody.id, reason: 'duplicate' });

    const ticket = await post(`${base}/node/memory/tickets`, { query: 'highway', deviceId: 'dev-1', expiresAt: 150 });
    const token = (ticket.json() as { ticket: { token: string } }).ticket.token;
    const local = await post(`${base}/node/memory/recall`, recall({
      scope: 'local', query: 'highway', ticket: { schema: 'operon.memory.ticket/1', token },
    }));
    assert.deepEqual(local.json(), {
      items: [{ id: 'cortex:0', text: 'alpha highway', score: 1, state: 'active' }],
    });
    const replayed = await post(`${base}/node/memory/recall`, recall({
      scope: 'local', query: 'highway', ticket: { schema: 'operon.memory.ticket/1', token },
    }));
    assert.deepEqual(replayed.json(), { skipped: { code: 'E_MEMORY_TICKET_REPLAYED' } });
  } finally {
    await server.close();
  }
});

test('the host validates the backend and reports provider failures as named outcomes', async () => {
  const storage = createNodeStorage();
  for (const backend of [{}, { recall: 'x', propose: () => undefined }, { recall: () => undefined, propose: 'x' }, 'backend']) {
    assert.throws(
      () => createNodeMemoryHost({ storage, backend } as never),
      (error: unknown) => codeOf(error) === NODE_ERRORS.CONFIG,
    );
  }
  const failing: NodeMemoryBackend = {
    recall: () => { throw new Error('recall down'); },
    propose: () => Promise.reject(new Error('propose down')),
  };
  const host = createNodeMemoryHost({ storage, backend: failing });
  assert.deepEqual(await host.provider.recall(recall()), {
    skipped: { code: 'E_MEMORY_PROVIDER_FAILED' },
  });
  assert.deepEqual(await host.provider.propose(propose({ entry: { id: 'e-1', text: 'alpha' } })), {
    admitted: false, id: 'e-1', reason: 'provider-failed',
  });
  assert.deepEqual(await host.provider.propose(propose({ entry: { id: null, text: 'alpha' } })), {
    admitted: false, id: null, reason: 'provider-failed',
  });
  assert.deepEqual(await host.provider.propose(null), {
    admitted: false, id: null, reason: 'invalid-entry',
  });
  // A local ticket is still redeemed before the failing backend is consulted.
  const ticket = await host.issueTicket();
  assert.deepEqual(await host.provider.recall(recall({
    scope: 'local', ticket,
  })), { skipped: { code: 'E_MEMORY_PROVIDER_FAILED' } });
});
