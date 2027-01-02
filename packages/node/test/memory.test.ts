import test from 'node:test';
import assert from 'node:assert/strict';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { createMemoryRuntime } = __agent;
import {
  createNodeMemoryHost, createNodeStorage, nodeMemoryProposeRequestInvalid,
  nodeMemoryRecallRequestInvalid, nodeMemoryTicketRequestInvalid, NODE_ERRORS, NODE_MEMORY_KINDS, NodeError,
} from '../dist/index.js';
import type { NodeMemoryHost, NodeMemoryRecallRequest } from '../dist/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;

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

const propose = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  contract: 'operon.memory.provider',
  schema: 'operon.memory.request/1',
  entry: { id: null, text: 'alpha note' },
  owner: null,
  deviceId: null,
  context: null,
  ...overrides,
});

const ticketRequest = (input: unknown): string | null => nodeMemoryTicketRequestInvalid(input);

test('memory request validators accept closed envelopes and name the first invalid field', () => {
  assert.equal(nodeMemoryRecallRequestInvalid(recall()), null);
  assert.equal(nodeMemoryRecallRequestInvalid(recall({ scope: 'local' })), null);
  assert.equal(nodeMemoryRecallRequestInvalid(recall({
    ticket: { schema: 'operon.memory.ticket/1', token: 't1' },
  })), null);
  assert.equal(nodeMemoryRecallRequestInvalid(null), 'memory recall request must be an object');
  assert.match(nodeMemoryRecallRequestInvalid(recall({ extra: 1 }))!, /carries contract/);
  assert.match(nodeMemoryRecallRequestInvalid(recall({ query: 'alpha', extra: undefined }))!, /carries contract/);
  assert.match(nodeMemoryRecallRequestInvalid(recall({ contract: 'other' }))!, /contract/);
  assert.match(nodeMemoryRecallRequestInvalid(recall({ schema: 'other' }))!, /schema/);
  assert.match(nodeMemoryRecallRequestInvalid(recall({ scope: 'sideways' }))!, /scope/);
  for (const query of [7, '', '   ', 'a'.repeat(501)]) {
    assert.match(nodeMemoryRecallRequestInvalid(recall({ query }))!, /query/);
  }
  for (const limit of ['8', 1.5, 0, 33]) {
    assert.match(nodeMemoryRecallRequestInvalid(recall({ limit }))!, /limit/);
  }
  assert.match(nodeMemoryRecallRequestInvalid(recall({ owner: 7 }))!, /owner/);
  assert.match(nodeMemoryRecallRequestInvalid(recall({ owner: '  ' }))!, /owner/);
  assert.equal(nodeMemoryRecallRequestInvalid(recall({ owner: 'owner-1' })), null);
  assert.match(nodeMemoryRecallRequestInvalid(recall({ deviceId: 7 }))!, /deviceId/);
  assert.match(nodeMemoryRecallRequestInvalid(recall({ deviceId: '' }))!, /deviceId/);
  assert.equal(nodeMemoryRecallRequestInvalid(recall({ deviceId: 'dev-1' })), null);
  for (const ticket of [
    't1',
    { schema: 'operon.memory.ticket/1', token: 't1', extra: 1 },
    { schema: 'other', token: 't1' },
    { schema: 'operon.memory.ticket/1', token: '  ' },
    { schema: 'operon.memory.ticket/1', token: 7 },
    { schema: 'operon.memory.ticket/1', token: 't'.repeat(4097) },
  ]) {
    assert.match(nodeMemoryRecallRequestInvalid(recall({ ticket }))!, /ticket/);
  }

  assert.equal(nodeMemoryProposeRequestInvalid(propose()), null);
  assert.equal(nodeMemoryProposeRequestInvalid(propose({ entry: { id: 'id-1', text: 'alpha' } })), null);
  assert.equal(nodeMemoryProposeRequestInvalid('x'), 'memory propose request must be an object');
  assert.match(nodeMemoryProposeRequestInvalid(propose({ extra: 1 }))!, /carries contract/);
  assert.match(nodeMemoryProposeRequestInvalid(propose({ contract: 'x' }))!, /contract/);
  assert.match(nodeMemoryProposeRequestInvalid(propose({ schema: 'x' }))!, /schema/);
  for (const entry of ['x', { id: null }, { id: null, text: 'x', extra: 1 }]) {
    assert.match(nodeMemoryProposeRequestInvalid(propose({ entry }))!, /entry carries id and text/);
  }
  for (const id of [7, '', '   ', 'i'.repeat(257)]) {
    assert.match(nodeMemoryProposeRequestInvalid(propose({ entry: { id, text: 'alpha' } }))!, /id/);
  }
  for (const text of [7, '', '   ', 't'.repeat(2001)]) {
    assert.match(nodeMemoryProposeRequestInvalid(propose({ entry: { id: null, text } }))!, /text/);
  }
  assert.match(nodeMemoryProposeRequestInvalid(propose({ owner: '' }))!, /owner/);
  assert.match(nodeMemoryProposeRequestInvalid(propose({ deviceId: 7 }))!, /deviceId/);

  assert.equal(ticketRequest({}), null);
  assert.equal(ticketRequest({ query: 'alpha', deviceId: 'dev-1', expiresAt: 10 }), null);
  assert.equal(ticketRequest(null), 'memory ticket request must be an object');
  assert.match(ticketRequest({ extra: 1 })!, /only carries/);
  for (const query of [7, '', 'a'.repeat(501)]) assert.match(ticketRequest({ query })!, /query/);
  for (const deviceId of [7, '', 'd'.repeat(1025)]) assert.match(ticketRequest({ deviceId })!, /deviceId/);
  for (const expiresAt of ['x', Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.match(ticketRequest({ expiresAt })!, /expiresAt/);
  }
});

test('createNodeMemoryHost validates every option and exposes the provider contract', async () => {
  const storage = createNodeStorage();
  const configError = (fn: () => unknown): boolean => {
    assert.throws(fn, (error) => error instanceof NodeError && error.code === NODE_ERRORS.CONFIG);
    return true;
  };
  assert.ok(configError(() => createNodeMemoryHost(null)));
  assert.ok(configError(() => createNodeMemoryHost({ storage, extra: 1 })));
  assert.ok(configError(() => createNodeMemoryHost({})));
  assert.ok(configError(() => createNodeMemoryHost({ storage: { append: () => undefined } })));
  assert.ok(configError(() => createNodeMemoryHost({ storage: { append: 'x', read: () => undefined } })));
  for (const epoch of ['0', 0.5, -1]) assert.ok(configError(() => createNodeMemoryHost({ storage, epoch })));
  for (const name of [7, '', '   ', 'n'.repeat(129)]) {
    assert.ok(configError(() => createNodeMemoryHost({ storage, name })));
  }
  for (const owner of [7, '', '   ']) assert.ok(configError(() => createNodeMemoryHost({ storage, owner })));
  for (const deviceId of [7, '', '   ']) assert.ok(configError(() => createNodeMemoryHost({ storage, deviceId })));
  assert.ok(configError(() => createNodeMemoryHost({ storage, now: 7 })));
  assert.ok(configError(() => createNodeMemoryHost({ storage, token: 7 })));

  const host = createNodeMemoryHost({
    storage, epoch: 2, name: 'server-memory', owner: 'owner-1', deviceId: 'dev-1',
    now: () => 5, token: () => 'fixed-token',
  });
  assert.equal(host.provider.name, 'server-memory');
  assert.deepEqual(host.provider.describe(), { localRecall: true });
  assert.equal(host.provider.deviceId(), 'dev-1');
  assert.equal(host.provider.ownerOf(), 'owner-1');

  const bare = createNodeMemoryHost({ storage });
  assert.equal(bare.provider.name, 'node-memory');
  assert.equal(bare.provider.deviceId(), null);
  assert.equal(bare.provider.ownerOf(), null);
  // Defaults issue unpredictable tkt- tokens and read the wall clock on redemption.
  const issued = await bare.issueTicket();
  assert.equal(issued.schema, 'operon.memory.ticket/1');
  assert.match(issued.token, /^tkt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const local = await bare.provider.recall(recall({ scope: 'local', ticket: issued }));
  assert.deepEqual(local, { items: [] });
  // A ticket with an expiry forces the wall-clock default to run.
  const expiring = await bare.issueTicket({ expiresAt: Date.now() + 60000 });
  assert.deepEqual(await bare.provider.recall(recall({ scope: 'local', ticket: expiring })), { items: [] });
});

test('the provider stores entries durably, ranks lexically and dedupes by text or id', async () => {
  const storage = createNodeStorage();
  const host = createNodeMemoryHost({ storage, now: () => 0, token: () => 't1' });
  const provider = host.provider;

  assert.deepEqual(await provider.recall(recall()), { items: [] });
  assert.deepEqual(await provider.recall(null), { skipped: { code: 'E_MEMORY_TICKET_INVALID' } });

  const stored = await provider.propose(propose({ entry: { id: null, text: 'alpha beta' } })) as
    { admitted: boolean; id: string; reason: string };
  assert.equal(stored.admitted, true);
  assert.equal(stored.reason, 'stored');
  assert.match(stored.id, /^mem-[0-9a-f]{16}$/);
  assert.deepEqual(await provider.propose(propose({ entry: { id: null, text: 'alpha beta' } })), {
    admitted: false, id: stored.id, reason: 'duplicate',
  });
  assert.deepEqual(await provider.propose(propose({ entry: { id: 'custom', text: 'alpha gamma' } })), {
    admitted: true, id: 'custom', reason: 'stored',
  });
  assert.deepEqual(await provider.propose(propose({ entry: { id: 'custom', text: 'beta delta' } })), {
    admitted: false, id: 'custom', reason: 'duplicate',
  });
  assert.deepEqual(await provider.propose(null), { admitted: false, id: null, reason: 'invalid-entry' });

  // A fresh host over the same journal observes every committed entry.
  const reopened = createNodeMemoryHost({ storage });
  const ranked = await reopened.provider.recall(recall({ query: '  alpha   beta ' })) as
    { items: Array<{ id: string; text: string; score: number; state: string }> };
  assert.deepEqual(ranked.items.map((item) => item.id), [stored.id, 'custom']);
  assert.ok(ranked.items[0]!.score > ranked.items[1]!.score);
  assert.ok(ranked.items[1]!.score > 0);
  // Equal scores order by id, so the custom id comes before the mem- id on a one-term query.
  const tieOrder = await reopened.provider.recall(recall({ query: 'alpha' })) as { items: Array<{ id: string }> };
  assert.deepEqual(tieOrder.items.map((item) => item.id), ['custom', stored.id]);
  assert.equal(ranked.items[0]!.state, 'active');
  const limited = await reopened.provider.recall(recall({ query: 'alpha beta', limit: 1 })) as
    { items: Array<{ id: string }> };
  assert.deepEqual(limited.items.map((item) => item.id), [stored.id]);
  assert.deepEqual(await reopened.provider.recall(recall({ query: 'omega' })), { items: [] });

  // Equal scores order by id; both sides of the comparator run when scores tie.
  const tie = createNodeMemoryHost({ storage: createNodeStorage() });
  for (const id of ['b', 'a', 'c']) {
    await tie.provider.propose(propose({ entry: { id, text: `tie ${id}` } }));
  }
  const ties = await tie.provider.recall(recall({ query: 'tie' })) as { items: Array<{ id: string }> };
  assert.deepEqual(ties.items.map((item) => item.id), ['a', 'b', 'c']);

  // An idempotency record without an entry replays and is reported as a duplicate.
  const replayStorage = createNodeStorage();
  const replayHost = createNodeMemoryHost({ storage: replayStorage });
  await replayStorage.append({
    epoch: 0, expectedPosition: null,
    idempotency: { key: 'memory.entry:x-1', scope: 'intent' },
    body: { kind: 'other' },
  });
  assert.deepEqual(await replayHost.provider.propose(propose({ entry: { id: 'x-1', text: 'alpha' } })), {
    admitted: false, id: 'x-1', reason: 'duplicate',
  });
});

test('tickets bind query, device and expiry, redeem once and replay under concurrent calls', async () => {
  let clock = 100;
  let seq = 0;
  const storage = createNodeStorage();
  const host = createNodeMemoryHost({
    storage, deviceId: 'dev-1', now: () => clock, token: () => `t-${++seq}`,
  });
  await host.provider.propose(propose({ entry: { id: 'a', text: 'alpha local' } }));

  const minted = await host.issueTicket();
  assert.deepEqual(minted, { schema: 'operon.memory.ticket/1', token: 't-1' });
  const bound = await host.issueTicket({ query: 'alpha', deviceId: 'dev-1', expiresAt: 150 });
  assert.deepEqual(bound, { schema: 'operon.memory.ticket/1', token: 't-2' });
  const wrongDevice = await host.issueTicket({ deviceId: 'dev-2' });
  const wrongQuery = await host.issueTicket({ query: 'beta' });
  const expiring = await host.issueTicket({ expiresAt: 100 });
  const nullBindings = await host.issueTicket({ query: 'alpha', deviceId: 'dev-1', expiresAt: 120 });
  assert.equal(minted.token, 't-1');

  await assert.rejects(
    async () => await host.issueTicket({ extra: 1 }),
    (error: unknown) => codeOf(error) === NODE_ERRORS.MEMORY_INPUT,
  );
  await assert.rejects(
    async () => await host.issueTicket(null),
    (error: unknown) => codeOf(error) === NODE_ERRORS.MEMORY_INPUT,
  );

  const recallTicket = (token: string | null, overrides: Record<string, unknown> = {}) =>
    host.provider.recall(recall({ scope: 'local', ticket: token === null ? null : { schema: 'operon.memory.ticket/1', token }, ...overrides }));

  assert.deepEqual(await recallTicket(null), { skipped: { code: 'E_MEMORY_TICKET_MISSING' } });
  assert.deepEqual(await recallTicket('unknown'), { skipped: { code: 'E_MEMORY_TICKET_INVALID' } });
  assert.deepEqual(await recallTicket('t-9'), { skipped: { code: 'E_MEMORY_TICKET_INVALID' } });
  assert.equal(wrongDevice.schema, 'operon.memory.ticket/1');
  assert.equal(wrongQuery.schema, 'operon.memory.ticket/1');
  assert.equal(expiring.schema, 'operon.memory.ticket/1');
  assert.equal(nullBindings.schema, 'operon.memory.ticket/1');

  // t-3 is bound to dev-2; the host is dev-1.
  assert.deepEqual(await recallTicket(wrongDevice.token), { skipped: { code: 'E_MEMORY_TICKET_INVALID' } });
  // t-4 is bound to query beta; the request asks alpha.
  assert.deepEqual(await recallTicket(wrongQuery.token), { skipped: { code: 'E_MEMORY_TICKET_INVALID' } });
  // t-5 expires at the current instant.
  assert.deepEqual(await recallTicket(expiring.token), { skipped: { code: 'E_MEMORY_TICKET_EXPIRED' } });
  // t-6 binds query, device and expiry with clock still before expiry.
  const ok = await recallTicket(nullBindings.token) as { items: Array<{ id: string }> };
  assert.deepEqual(ok.items.map((item) => item.id), ['a']);
  assert.deepEqual(await recallTicket(nullBindings.token), { skipped: { code: 'E_MEMORY_TICKET_REPLAYED' } });

  // Redemption is durable across hosts sharing the journal.
  const second = createNodeMemoryHost({ storage, deviceId: 'dev-1', now: () => clock });
  assert.deepEqual(await second.provider.recall(recall({ scope: 'local', ticket: { schema: 'operon.memory.ticket/1', token: nullBindings.token } })), { skipped: { code: 'E_MEMORY_TICKET_REPLAYED' } });

  // A journal without a redemption record still replays when the append hits an idempotency record.
  const replayStorage = createNodeStorage();
  const replayHost = createNodeMemoryHost({
    storage: replayStorage, token: () => 't-replay', now: () => 0,
  });
  await replayHost.issueTicket({ expiresAt: 10 });
  await replayStorage.append({
    epoch: 0, expectedPosition: null,
    idempotency: { key: `${NODE_MEMORY_KINDS.REDEEM}:t-replay`, scope: 'intent' },
    body: { kind: 'other' },
  });
  assert.deepEqual(
    await replayHost.provider.recall(recall({ scope: 'local', ticket: { schema: 'operon.memory.ticket/1', token: 't-replay' } })),
    { skipped: { code: 'E_MEMORY_TICKET_REPLAYED' } },
  );

  // A ticket without bindings redeems once; clock beyond expiry rejects a bound one.
  clock = 200;
  const late = await host.issueTicket({ query: 'alpha', expiresAt: 150 });
  assert.deepEqual(await recallTicket(late.token), { skipped: { code: 'E_MEMORY_TICKET_EXPIRED' } });
  const free = await recallTicket(minted.token);
  assert.deepEqual((free as { items: Array<{ text: string }> }).items.map((item) => item.text), ['alpha local']);

  // Concurrent redemption of one ticket lets exactly one caller read the local scope.
  const racing = await host.issueTicket();
  const [left, right] = await Promise.all([recallTicket(racing.token), recallTicket(racing.token)]);
  const outcomes = [left, right].map((outcome) => (outcome as { skipped?: { code: string } }).skipped?.code ?? 'items');
  assert.deepEqual(outcomes.sort(), ['E_MEMORY_TICKET_REPLAYED', 'items']);
});

test('ticket issuance rejects an empty token from the factory', async () => {
  const host = createNodeMemoryHost({ storage: createNodeStorage(), token: () => '' });
  await assert.rejects(
    async () => await host.issueTicket({}),
    (error: unknown) => error instanceof NodeError && error.code === NODE_ERRORS.CONFIG,
  );
});

test('malformed and foreign journal records are ignored while valid ones load', async () => {
  const storage = createNodeStorage();
  const append = (body: unknown) => storage.append({ epoch: 0, expectedPosition: null, body: body as never });
  await append(null);
  await append({ kind: 'other' });
  await append({ kind: 'memory.entry', id: 7, text: 'bad' });
  await append({ kind: 'memory.entry', id: 'bad-text', text: 7 });
  await append({ kind: 'memory.ticket', token: 7 });
  await append({ kind: 'memory.ticket', token: 't-typed', query: 7, deviceId: 8, expiresAt: 'x' });
  await append({ kind: 'memory.ticket.redeem', token: 7 });
  await append({ kind: NODE_MEMORY_KINDS.ENTRY, id: 'good', text: 'alpha good' });
  await append({ kind: NODE_MEMORY_KINDS.TICKET, token: 't-null', query: null, deviceId: null, expiresAt: null });
  const host = createNodeMemoryHost({ storage, token: () => 'unused', now: () => 0 });
  const listed = await host.provider.recall(recall()) as { items: Array<{ id: string }> };
  assert.deepEqual(listed.items.map((item) => item.id), ['good']);
  const local = await host.provider.recall(recall({
    scope: 'local', ticket: { schema: 'operon.memory.ticket/1', token: 't-null' },
  })) as { items: Array<{ id: string }> };
  assert.deepEqual(local.items.map((item) => item.id), ['good']);
  // t-typed bound nothing because its bindings were malformed and read as null.
  const typed = await host.provider.recall(recall({
    scope: 'local', ticket: { schema: 'operon.memory.ticket/1', token: 't-typed' },
  })) as { items: Array<{ id: string }> };
  assert.deepEqual(typed.items.map((item) => item.id), ['good']);
});

test('the provider satisfies createMemoryRuntime end to end', async () => {
  const storage = createNodeStorage();
  const host = createNodeMemoryHost({ storage, deviceId: 'dev-1', owner: 'owner-1', token: () => 't-runtime', now: () => 0 });
  const runtime = createMemoryRuntime({ provider: host.provider as never });
  const stored = await runtime.propose({ text: 'alpha runtime memory' });
  assert.equal(stored.ok, true);
  const ticket = await host.issueTicket({ query: 'alpha' });
  const recalled = await runtime.recall({ query: 'alpha', ticket });
  assert.equal(recalled.ok, true);
  if (!recalled.ok) return;
  // The same journal backs remote and local scopes, so the merged envelope keeps one copy.
  assert.equal(recalled.items.length, 1);
  assert.equal(recalled.items[0]!.text, 'alpha runtime memory');
  assert.equal(recalled.local.status, 'merged');
  const skipped = await runtime.recall({ query: 'alpha', ticket: null });
  assert.equal(skipped.ok, true);
  if (!skipped.ok) return;
  assert.equal(skipped.local.status, 'skipped');
  assert.equal(skipped.local.code, 'E_MEMORY_TICKET_MISSING');
});

test('recall request typing stays exported for host adapters', () => {
  const request: NodeMemoryRecallRequest = recall() as unknown as NodeMemoryRecallRequest;
  assert.equal(request.contract, 'operon.memory.provider');
  const host: NodeMemoryHost = createNodeMemoryHost({ storage: createNodeStorage() });
  assert.equal(typeof host.issueTicket, 'function');
});

test('node memory host hybrid recall embeds through an injected embedder', async () => {
  const storage = createNodeStorage();
  for (const bad of [{ embedder: {} }, { embedder: 'x' }]) {
    assert.throws(
      () => createNodeMemoryHost({ storage, ...bad }),
      (error: unknown) => codeOf(error) === NODE_ERRORS.CONFIG,
    );
  }
  const backend = { recall: () => [], propose: () => ({ admitted: true, id: 'b', reason: 'stored' }) };
  assert.throws(
    () => createNodeMemoryHost({ storage, backend, embedder: { embed: async () => [] } }),
    (error: unknown) => codeOf(error) === NODE_ERRORS.CONFIG,
  );
  assert.equal(typeof createNodeMemoryHost({ storage, backend, embedder: null }).provider.recall, 'function');
  assert.equal(typeof createNodeMemoryHost({ storage, embedder: null }).provider.recall, 'function');
  let calls = 0;
  const embedder = {
    async embed(texts: readonly string[]) {
      calls += 1;
      return texts.map((text) => (text.includes('dinner') || text === 'meal' ? [1, 0] : [0.6, 0.8]));
    },
  };
  const host = createNodeMemoryHost({ storage, embedder });
  await host.provider.propose(propose({ entry: { id: 'meal', text: 'we had dinner together' } }));
  await host.provider.propose(propose({ entry: { id: 'party', text: 'the dance was loud' } }));
  const recalled = await host.provider.recall(recall({ query: 'meal' })) as {
    items: Array<{ id: string }>;
  };
  assert.equal(recalled.items[0]!.id, 'meal');
  assert.equal(recalled.items.some((item) => item.id === 'party'), true);
  assert.equal(calls, 1);
  const broken = createNodeMemoryHost({
    storage,
    embedder: { embed: async () => { throw new Error('down'); } },
  });
  assert.deepEqual(await broken.provider.recall(recall({ query: 'meal' })), {
    skipped: { code: 'E_MEMORY_PROVIDER_FAILED' },
  });
});
