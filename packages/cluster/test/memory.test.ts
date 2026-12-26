import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLUSTER_CORTEX_DEFAULTS, CLUSTER_ERRORS, CLUSTER_MEMORY_DEFAULTS, CLUSTER_MEMORY_VISIBILITIES,
  ClusterError, PROBLEM_CONTENT_TYPE, createCluster, createClusterCortexMemoryBackend,
  createClusterMemoryPorts, createClusterServer,
} from '../dist/index.js';
import type {
  ClusterCortexScope, ClusterMemoryBackend, ClusterMemoryBackendPropose,
  ClusterMemoryPorts, PortContext, PortHandler,
} from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;

const verify = async (token: string) => {
  if (token === 'read') return { sub: 'reader', tenant: 't1', scopes: ['read'] };
  if (token === 'other') return { sub: 'other', tenant: 't2', scopes: ['read', 'admin'] };
  if (token === 'sibling') return { sub: 'sibling', tenant: 't1', scopes: ['read', 'admin'] };
  if (token === 'untenanted') return { sub: 'untenanted', tenant: null, scopes: ['read', 'admin'] };
  return { sub: 'admin', tenant: 't1', scopes: ['read', 'admin'] };
};
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const admin = (token = 'admin') => bearer(token);

interface ProblemBody {
  readonly code: string;
  readonly status: number;
}

const handle = (
  cluster: ReturnType<typeof createCluster>, method: string, path: string, token: string, body?: unknown,
) => cluster.handle({
  method,
  path,
  headers: admin(token),
  ...(body === undefined ? {} : { body }),
});
const resultOf = (response: { body: unknown }): unknown =>
  (response.body as { results: readonly unknown[] }).results[0];
const problemOf = (response: { body: unknown }): string =>
  (response.body as ProblemBody).code;

/** Minimal deterministic session memory with the ingest/search contract shape. */
function sessionStore() {
  const sessions = new Map<string, string>();
  let ingestCalls = 0;
  const ingest = (list: readonly { readonly id: string; readonly turns: readonly { readonly content: string }[] }[]) => {
    ingestCalls += 1;
    let duplicates = 0;
    let replaced = 0;
    const skipped: string[] = [];
    let turns = 0;
    for (const session of list) {
      turns += session.turns.length;
      const text = session.turns.map((turn) => turn.content).join('\n');
      if (text.trim().length === 0) {
        skipped.push(session.id);
        continue;
      }
      const previous = sessions.get(session.id);
      if (previous === undefined) sessions.set(session.id, text);
      else if (previous === text) duplicates += 1;
      else {
        sessions.set(session.id, text);
        replaced += 1;
      }
    }
    return { sessions: list.length, turns, skipped, duplicates, replaced };
  };
  const search = (query: string, options: { readonly limit: number }) => {
    const terms = query.toLowerCase().split(/\s+/).filter((term) => term.length > 0);
    const hits: Array<{ readonly text: string; readonly score?: number }> = [];
    for (const [, text] of sessions) {
      if (terms.some((term) => text.toLowerCase().includes(term))) hits.push({ text });
    }
    return hits.slice(0, options.limit);
  };
  return {
    ingest,
    search,
    ingestCalls: () => ingestCalls,
    size: () => sessions.size,
  };
}
function contextOf(overrides: Partial<PortContext> = {}): PortContext {
  return {
    route: {
      method: 'POST', path: '/agents/{id}/memory', operation: 'memory.write',
      scope: 'admin', write: true, idempotent: false, tenantScoped: true,
    },
    params: { id: 'agent-1' },
    query: {},
    body: { entry: { text: 'hello' } },
    headers: {},
    principal: { sub: 'u1', tenant: 't1', scopes: ['read', 'admin'] },
    expectedLsn: null,
    idempotencyKey: null,
    ...overrides,
  };
}

async function callPort(ports: ClusterMemoryPorts, name: 'write' | 'query' | 'erase', context: PortContext): Promise<unknown> {
  return (ports.memory as Record<string, PortHandler>)[name]!(context);
}

test('cluster memory options validate their closed backend seam', () => {
  assert.deepEqual(CLUSTER_MEMORY_DEFAULTS, {
    defaultLimit: 8, maxLimit: 16, defaultVisibility: 'shared', source: 'cluster',
  });
  assert.deepEqual([...CLUSTER_MEMORY_VISIBILITIES], ['private', 'shared']);
  const invalid: unknown[] = [
    null, [], 'x', { extra: true }, { backend: null }, { backend: {} },
    { backend: { recall: () => [] } },
    { backend: { recall: () => [], propose: () => null, erase: 'no' } },
  ];
  for (const options of invalid) {
    assert.throws(() => createClusterMemoryPorts(options), (error: unknown) =>
      (error as { code?: string }).code === CLUSTER_ERRORS.CONFIG);
  }
  const ports = createClusterMemoryPorts();
  assert.equal(Object.isFrozen(ports), true);
  assert.equal(Object.isFrozen(ports.memory), true);
  const explicit = createClusterMemoryPorts({ backend: undefined });
  assert.equal(typeof explicit.memory.write, 'function');
  let seen: unknown = null;
  const backend: ClusterMemoryBackend = {
    recall: () => Object.freeze([]),
    propose: () => Object.freeze({ admitted: true, id: 'b1', reason: 'stored' }),
  };
  const withBackend = createClusterMemoryPorts({
    backend: {
      ...backend,
      propose: (request: ClusterMemoryBackendPropose) => { seen = request; return backend.propose(request); },
    },
  });
  assert.equal(typeof withBackend.memory.write, 'function');
  assert.equal(seen, null);
});

test('memory write, query and erase run through the cluster pipeline with tenant and agent isolation', async () => {
  const cluster = createCluster({ ports: createClusterMemoryPorts(), verify });
  const path = '/agents/agent-1/memory';
  // A read-scoped caller cannot write or erase; the read route stays open.
  const denied = await handle(cluster, 'POST', path, 'read', { entry: { text: 'alpha beta' } });
  assert.equal(denied.status, 403);
  assert.equal(problemOf(denied), CLUSTER_ERRORS.FORBIDDEN);
  assert.equal((await handle(cluster, 'GET', `${path}?q=alpha`, 'read')).status, 200);

  const stored = await handle(cluster, 'POST', path, 'admin', { entry: { text: 'alpha beta' } });
  assert.equal(stored.status, 200);
  const decision = resultOf(stored) as { admitted: boolean; id: string; reason: string };
  assert.deepEqual(Object.keys(decision).sort(), ['admitted', 'id', 'reason']);
  assert.equal(decision.admitted, true);
  assert.equal(decision.reason, 'stored');
  assert.match(decision.id, /^mem-[0-9a-f]{16}$/);
  assert.equal(Object.isFrozen(decision), true);

  const duplicateText = await handle(cluster, 'POST', path, 'admin', { entry: { text: 'alpha beta' } });
  assert.deepEqual(resultOf(duplicateText), { admitted: false, id: decision.id, reason: 'duplicate' });
  const explicit = await handle(cluster, 'POST', path, 'admin', { entry: { id: 'gamma-1', text: 'gamma delta' } });
  assert.deepEqual(resultOf(explicit), { admitted: true, id: 'gamma-1', reason: 'stored' });
  const duplicateId = await handle(cluster, 'POST', path, 'admin', { entry: { id: 'gamma-1', text: 'fresh text' } });
  assert.deepEqual(resultOf(duplicateId), { admitted: false, id: 'gamma-1', reason: 'duplicate' });
  const third = await handle(cluster, 'POST', path, 'admin', { entry: { id: 'a-2', text: 'alpha only' } });
  assert.equal((resultOf(third) as { admitted: boolean }).admitted, true);
  const fourth = await handle(cluster, 'POST', path, 'admin', { entry: { id: 'y-1', text: 'zeta one' } });
  const fifth = await handle(cluster, 'POST', path, 'admin', { entry: { id: 'y-2', text: 'zeta two' } });
  assert.equal((resultOf(fourth) as { admitted: boolean }).admitted, true);
  assert.equal((resultOf(fifth) as { admitted: boolean }).admitted, true);

  const queried = await handle(cluster, 'GET', `${path}?q=alpha%20beta`, 'read');
  assert.equal(queried.status, 200);
  const result = resultOf(queried) as {
    items: Array<{ id: string; text: string; score: number; state: string }>;
    disclosure: { source: string; entries: Array<{ id: string; score: number; state: string }>; digest: string };
  };
  assert.deepEqual(result.items.map((item) => item.text), ['alpha beta', 'alpha only']);
  assert.ok(result.items[0]!.score > result.items[1]!.score);
  assert.ok(result.items[1]!.score > 0);
  assert.deepEqual(result.items[0], {
    id: decision.id, text: 'alpha beta', score: result.items[0]!.score, state: 'active',
  });
  assert.equal(Object.isFrozen(result.items[0]), true);
  assert.equal(Object.isFrozen(result.items), true);
  assert.equal(result.disclosure.source, CLUSTER_MEMORY_DEFAULTS.source);
  assert.deepEqual(result.disclosure.entries.map((entry) => entry.id), [decision.id, 'a-2']);
  assert.match(result.disclosure.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(result.disclosure.entries), true);
  const limited = await handle(cluster, 'GET', `${path}?q=alpha%20beta&limit=1&visibility=shared`, 'read');
  const tied = await handle(cluster, 'GET', `${path}?q=alpha`, 'read');
  const tiedItems = (resultOf(tied) as { items: Array<{ id: string; score: number }> }).items;
  // The one-term entry outranks the two-term entry under length normalization.
  assert.deepEqual(tiedItems.map((item) => item.id), ['a-2', decision.id]);
  assert.ok(tiedItems[0]!.score > tiedItems[1]!.score);
  const zeta = await handle(cluster, 'GET', `${path}?q=zeta`, 'read');
  assert.deepEqual((resultOf(zeta) as { items: Array<{ id: string }> }).items.map((item) => item.id), ['y-1', 'y-2']);
  assert.equal((resultOf(limited) as { items: unknown[] }).items.length, 1);

  // Private entries are hidden from shared and all-visibility queries alike.
  const privateWrite = await handle(cluster, 'POST', path, 'admin', {
    entry: { id: 'p1', text: 'hidden token' }, visibility: 'private',
  });
  assert.equal((resultOf(privateWrite) as { admitted: boolean }).admitted, true);
  const sharedQuery = await handle(cluster, 'GET', `${path}?q=hidden&visibility=shared`, 'read');
  assert.deepEqual((resultOf(sharedQuery) as { items: unknown[] }).items, []);
  const privateQuery = await handle(cluster, 'GET', `${path}?q=hidden&visibility=private`, 'read');
  assert.deepEqual(
    (resultOf(privateQuery) as { items: Array<{ id: string }> }).items.map((item) => item.id),
    ['p1'],
  );
  const anyQuery = await handle(cluster, 'GET', `${path}?q=hidden`, 'read');
  assert.equal((resultOf(anyQuery) as { items: unknown[] }).items.length, 1);

  // Another agent, another tenant, and the same tenant's sibling scope never see it.
  const agent2 = await handle(cluster, 'POST', '/agents/agent-2/memory', 'admin', { entry: { text: 'alpha beta' } });
  assert.equal((resultOf(agent2) as { admitted: boolean }).admitted, true);
  assert.notEqual((resultOf(agent2) as { id: string }).id, decision.id, 'the id derives from tenant, agent and text');
  const otherTenant = await handle(cluster, 'POST', path, 'other', { entry: { text: 'alpha beta' } });
  assert.equal((resultOf(otherTenant) as { id: string }).id !== decision.id, true);
  const siblingQuery = await handle(cluster, 'GET', `${path}?q=alpha%20beta`, 'sibling');
  assert.equal((resultOf(siblingQuery) as { items: unknown[] }).items.length, 2);
  const tenant2Query = await handle(cluster, 'GET', `${path}?q=alpha%20beta`, 'other');
  assert.deepEqual(
    (resultOf(tenant2Query) as { items: Array<{ text: string }> }).items.map((item) => item.text),
    ['alpha beta'],
  );

  // A tenant-less principal keeps its own ledger scope.
  const untenantedWrite = await handle(cluster, 'POST', path, 'untenanted', { entry: { text: 'alpha beta' } });
  assert.equal((resultOf(untenantedWrite) as { admitted: boolean }).admitted, true);
  const untenantedQuery = await handle(cluster, 'GET', `${path}?q=alpha%20beta`, 'untenanted');
  assert.equal((resultOf(untenantedQuery) as { items: unknown[] }).items.length, 1);
  const untenantedErase = await handle(cluster, 'POST', `${path}/erase`, 'untenanted', { token: 'untenanted-erase' });
  assert.deepEqual(resultOf(untenantedErase), { erased: 1, replayed: false });

  const erased = await handle(cluster, 'POST', `${path}/erase`, 'admin', { token: 'erase-1', ids: ['gamma-1'] });
  assert.deepEqual(resultOf(erased), { erased: 1, replayed: false });
  const replay = await handle(cluster, 'POST', `${path}/erase`, 'admin', { token: 'erase-1', ids: ['gamma-1'] });
  assert.deepEqual(resultOf(replay), { erased: 0, replayed: true });
  const afterErase = await handle(cluster, 'GET', `${path}?q=gamma`, 'read');
  assert.deepEqual((resultOf(afterErase) as { items: unknown[] }).items, []);
  const eraseAll = await handle(cluster, 'POST', `${path}/erase`, 'admin', { token: 'erase-all' });
  assert.deepEqual(resultOf(eraseAll), { erased: 5, replayed: false });
  const empty = await handle(cluster, 'GET', `${path}?q=alpha`, 'read');
  assert.deepEqual((resultOf(empty) as { items: unknown[] }).items, []);

  // The agent id in the route must be bounded.
  const invalidPath = await cluster.handle({ method: 'GET', path: '/agents/%20/memory?q=x', headers: admin() });
  assert.equal(invalidPath.status, 400);
  assert.equal(problemOf(invalidPath), CLUSTER_ERRORS.MEMORY_INPUT);
});

test('cluster memory request validation rejects every closed-shape violation', async () => {
  const cluster = createCluster({ ports: createClusterMemoryPorts(), verify });
  const path = '/agents/agent-1/memory';
  const writes: unknown[] = [
    null, [], 'x', {}, { entry: { text: 'x' }, extra: 1 }, { entry: null }, { entry: [] },
    { entry: { text: 'x', extra: 1 } }, {},
    { entry: { id: 5, text: 'x' } }, { entry: { id: '', text: 'x' } },
    { entry: { id: 'i'.repeat(257), text: 'x' } }, { entry: { id: 'ok', text: '' } },
    { entry: { id: 'ok', text: '   ' } }, { entry: { id: 'ok', text: 't'.repeat(2001) } },
    { entry: { text: 'x' }, visibility: 'hidden' },
  ];
  for (const body of writes) {
    const response = await handle(cluster, 'POST', path, 'admin', body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(problemOf(response), CLUSTER_ERRORS.MEMORY_INPUT);
    assert.equal((response.body as { status: number }).status, 400);
    assert.match((response.headers['content-type'] ?? ''), /application\/problem\+json/);
  }
  const queries: string[] = [
    '', '?q=', '?q=%20', `?q=${'q'.repeat(501)}`, '?q=x&extra=1', '?q=x&limit=0',
    '?q=x&limit=17', '?q=x&limit=abc', '?q=x&limit=1.5', '?q=x&visibility=secret',
  ];
  for (const query of queries) {
    const response = await handle(cluster, 'GET', `${path}${query}`, 'read');
    assert.equal(response.status, 400, query);
    assert.equal(problemOf(response), CLUSTER_ERRORS.MEMORY_INPUT);
  }
  const erases: unknown[] = [
    null, [], {}, { token: 't', extra: 1 }, { token: '' }, { token: '   ' },
    { token: 't'.repeat(257) }, { token: 't', ids: 'x' }, { token: 't', ids: [] },
    { token: 't', ids: Array.from({ length: 17 }, (_, index) => `id-${index}`) },
    { token: 't', ids: ['a', 'a'] }, { token: 't', ids: [''] }, { token: 't', ids: [5] },
  ];
  for (const body of erases) {
    const response = await handle(cluster, 'POST', `${path}/erase`, 'admin', body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(problemOf(response), CLUSTER_ERRORS.MEMORY_INPUT);
  }
  const validLimit = await handle(cluster, 'GET', `${path}?q=x&limit=16`, 'read');
  assert.equal(validLimit.status, 200);
  const validIds = await handle(cluster, 'POST', `${path}/erase`, 'admin', { token: 'ok', ids: ['a', 'b'] });
  assert.deepEqual(resultOf(validIds), { erased: 0, replayed: false });
  const ports = createClusterMemoryPorts();
  await assert.rejects(() => callPort(ports, 'write', contextOf({ params: {} })),
    (error: unknown) => (error as { code?: string }).code === CLUSTER_ERRORS.MEMORY_INPUT);
  await assert.rejects(() => callPort(ports, 'query', contextOf({ query: null as unknown as Record<string, string> })),
    (error: unknown) => (error as { code?: string }).code === CLUSTER_ERRORS.MEMORY_INPUT);
});

test('memory backend faults and contract violations map to named refusals', async () => {
  const path = '/agents/agent-1/memory';
  const writeContext = contextOf({ body: { entry: { text: 'x' } } });
  const queryContext = contextOf({ query: { q: 'alpha' } });
  const eraseContext = contextOf({ body: { token: 't' } });
  const expectCode = async (
    ports: ClusterMemoryPorts, name: 'write' | 'query' | 'erase', code: string,
  ) => {
    const context = name === 'write' ? writeContext : name === 'query' ? queryContext : eraseContext;
    await assert.rejects(() => callPort(ports, name, context), (error: unknown) =>
      (error as { code?: string }).code === code);
  };
  // Throwing backends surface as E_CLUSTER_MEMORY_FAILED.
  await expectCode(createClusterMemoryPorts({
    backend: { recall: () => { throw new Error('failed'); }, propose: () => { throw new Error('failed'); } },
  }), 'query', CLUSTER_ERRORS.MEMORY_FAILED);
  await expectCode(createClusterMemoryPorts({
    backend: { recall: () => [], propose: () => { throw new Error('failed'); } },
  }), 'write', CLUSTER_ERRORS.MEMORY_FAILED);
  await expectCode(createClusterMemoryPorts({
    backend: { recall: () => [], propose: () => ({ admitted: true, id: null, reason: 'stored' }), erase: () => { throw new Error('failed'); } },
  }), 'erase', CLUSTER_ERRORS.MEMORY_FAILED);
  // An explicit cluster error from a backend keeps its own code.
  await expectCode(createClusterMemoryPorts({
    backend: { recall: () => { throw new ClusterError('E_CUSTOM', 'custom'); }, propose: () => ({ admitted: true, id: null, reason: 'stored' }) },
  }), 'query', 'E_CUSTOM');
  await expectCode(createClusterMemoryPorts({
    backend: { recall: () => [], propose: () => { throw new ClusterError('E_CUSTOM_WRITE', 'custom'); } },
  }), 'write', 'E_CUSTOM_WRITE');
  await expectCode(createClusterMemoryPorts({
    backend: {
      recall: () => [],
      propose: () => ({ admitted: true, id: null, reason: 'stored' }),
      erase: () => { throw new ClusterError('E_CUSTOM_ERASE', 'custom'); },
    },
  }), 'erase', 'E_CUSTOM_ERASE');

  // Malformed backend results are E_CLUSTER_MEMORY_BACKEND.
  const badDecisions: unknown[] = [
    null, 'x', { admitted: 'yes', id: null, reason: 'r' }, { admitted: true, id: 5, reason: 'r' },
    { admitted: true, id: null, reason: 5 },
  ];
  for (const decision of badDecisions) {
    await expectCode(createClusterMemoryPorts({
      backend: { recall: () => [], propose: () => asValue(decision) },
    }), 'write', CLUSTER_ERRORS.MEMORY_BACKEND);
  }
  const badRecalls: unknown[] = [
    null, 'x', {}, [null], [{ id: 1, text: 'a', score: 1, state: 'active' }],
    [{ id: 'a', text: 1, score: 1, state: 'active' }],
    [{ id: 'a', text: 'a', score: '1', state: 'active' }],
    [{ id: 'a', text: 'a', score: Number.NaN, state: 'active' }],
    [{ id: 'a', text: 'a', score: 1, state: 'archived' }],
  ];
  for (const items of badRecalls) {
    await expectCode(createClusterMemoryPorts({
      backend: { recall: () => asValue(items), propose: () => ({ admitted: true, id: null, reason: 'stored' }) },
    }), 'query', CLUSTER_ERRORS.MEMORY_BACKEND);
  }
  const badErases: unknown[] = [
    null, {}, { erased: -1, replayed: false }, { erased: 1.5, replayed: false },
    { erased: 1, replayed: 'no' },
  ];
  for (const outcome of badErases) {
    await expectCode(createClusterMemoryPorts({
      backend: { recall: () => [], propose: () => ({ admitted: true, id: null, reason: 'stored' }), erase: () => asValue(outcome) },
    }), 'erase', CLUSTER_ERRORS.MEMORY_BACKEND);
  }
  const noErase = createCluster({ ports: createClusterMemoryPorts({
    backend: { recall: () => [], propose: () => ({ admitted: true, id: null, reason: 'stored' }) },
  }), verify });
  const unsupported = await handle(noErase, 'POST', `${path}/erase`, 'admin', { token: 't' });
  assert.equal(unsupported.status, 501);
  assert.equal(problemOf(unsupported), CLUSTER_ERRORS.MEMORY_ERASE_UNSUPPORTED);
  const failed = createCluster({ ports: createClusterMemoryPorts({
    backend: { recall: () => { throw new Error('down'); }, propose: () => { throw new Error('down'); } },
  }), verify });
  const unavailable = await handle(failed, 'POST', path, 'admin', { entry: { text: 'x' } });
  assert.equal(unavailable.status, 502);
  assert.equal(problemOf(unavailable), CLUSTER_ERRORS.MEMORY_FAILED);
  assert.equal(unavailable.headers['www-authenticate'], undefined);

  // A backend returning more items than the limit is truncated by the port.
  const many = createClusterMemoryPorts({
    backend: {
      recall: () => Array.from({ length: 4 }, (_, index) => ({
        id: `m${index}`, text: 'alpha', score: 1, state: 'active' as const,
      })),
      propose: () => ({ admitted: true, id: null, reason: 'stored' }),
    },
  });
  const limited = await callPort(many, 'query', contextOf({ query: { q: 'alpha', limit: '2' } }));
  assert.equal((limited as { items: unknown[] }).items.length, 2);
});

test('the cortex cluster backend validates options and maps sessions per scope', async () => {
  assert.deepEqual(CLUSTER_CORTEX_DEFAULTS, { idPrefix: 'cortex', maxPrefixChars: 64 });
  const isConfig = (error: unknown): boolean => (error as { code?: string }).code === CLUSTER_ERRORS.CONFIG;
  for (const options of [
    null, [], 'x', { extra: 1 }, { cortex: null }, { cortex: {} },
    { cortex: sessionStore(), idPrefix: '' }, { cortex: sessionStore(), idPrefix: 'p'.repeat(65) },
    { cortex: sessionStore(), idPrefix: 5 }, { cortex: sessionStore(), now: 'no' },
  ]) {
    assert.throws(() => createClusterCortexMemoryBackend(options), isConfig);
  }
  const store = sessionStore();
  const shared = createClusterCortexMemoryBackend({ cortex: store, now: () => 1234 });
  const scoped = { tenant: 't1', agentId: 'a1' };
  const stored = await shared.propose({ ...scoped, id: null, text: 'alpha beta', visibility: 'shared' });
  assert.equal(stored.admitted, true);
  assert.equal(stored.reason, 'stored');
  assert.match(stored.id ?? '', /^cortex-[0-9a-f]{16}$/);
  const duplicate = await shared.propose({ ...scoped, id: stored.id, text: 'alpha beta', visibility: 'shared' });
  assert.deepEqual(duplicate, { admitted: false, id: stored.id, reason: 'duplicate' });
  const replaced = await shared.propose({ ...scoped, id: stored.id, text: 'alpha gamma', visibility: 'shared' });
  assert.deepEqual(replaced, { admitted: false, id: stored.id, reason: 'replaced' });
  const rejected = await shared.propose({ ...scoped, id: 'empty', text: '   ', visibility: 'shared' });
  assert.deepEqual(rejected, { admitted: false, id: 'empty', reason: 'rejected' });
  const recalled = await shared.recall({ ...scoped, query: 'gamma', limit: 5, visibility: null });
  assert.deepEqual(recalled, [{ id: 'cortex:0', text: 'alpha gamma', score: 0, state: 'active' }]);
  assert.equal(shared.erase, undefined);

  // A factory resolves one session store per (tenant, agent) and caches it.
  const created: Array<{ readonly tenant: string | null; readonly agentId: string }> = [];
  const factory = createClusterCortexMemoryBackend({
    cortex: (scope: ClusterCortexScope) => {
      created.push(scope);
      return sessionStore();
    },
  });
  await factory.propose({ tenant: 't1', agentId: 'a1', id: null, text: 'first tenant', visibility: 'shared' });
  await factory.propose({ tenant: 't1', agentId: 'a1', id: 's1', text: 'first tenant', visibility: 'shared' });
  await factory.propose({ tenant: 't1', agentId: 'a1', id: 's1', text: 'second text', visibility: 'shared' });
  await factory.propose({ tenant: 't2', agentId: 'a1', id: 's1', text: 'other tenant', visibility: 'shared' });
  await factory.propose({ tenant: null, agentId: 'a1', id: 's1', text: 'no tenant', visibility: 'shared' });
  assert.equal(created.length, 3);
  assert.deepEqual(created[0], { tenant: 't1', agentId: 'a1' });
  assert.deepEqual(created[2], { tenant: null, agentId: 'a1' });
  const isolated = await factory.recall({ tenant: 't2', agentId: 'a1', query: 'tenant', limit: 4, visibility: null });
  assert.deepEqual(isolated.map((item) => item.text), ['other tenant']);
  const first = await factory.recall({ tenant: 't1', agentId: 'a1', query: 'text', limit: 4, visibility: null });
  assert.deepEqual(first.map((item) => item.text), ['second text']);
  const factoryDigest = await factory.propose({ tenant: 't1', agentId: 'a1', id: null, text: 'fresh', visibility: 'shared' });
  assert.match(factoryDigest.id ?? '', /^cortex-[0-9a-f]{16}$/);

  // A factory returning a malformed store is a backend contract violation.
  const broken = createClusterCortexMemoryBackend({ cortex: () => ({}) as never });
  let brokenError: unknown = null;
  try {
    await broken.recall({ tenant: 't1', agentId: 'a1', query: 'x', limit: 1, visibility: null });
  } catch (error) {
    brokenError = error;
  }
  assert.equal((brokenError as { code?: string }).code, CLUSTER_ERRORS.MEMORY_BACKEND);

  // A cortex-backed cluster port erases through the unsupported path.
  const viaCluster = createCluster({ ports: createClusterMemoryPorts({ backend: shared }), verify });
  const erased = await handle(viaCluster, 'POST', '/agents/agent-1/memory/erase', 'admin', { token: 't' });
  assert.equal(erased.status, 501);
  assert.equal(problemOf(erased), CLUSTER_ERRORS.MEMORY_ERASE_UNSUPPORTED);
  const written = await handle(viaCluster, 'POST', '/agents/agent-1/memory', 'admin', { entry: { text: 'via http' } });
  assert.equal((resultOf(written) as { admitted: boolean }).admitted, true);
  const readBack = await handle(viaCluster, 'GET', '/agents/agent-1/memory?q=http', 'read');
  assert.equal((resultOf(readBack) as { items: Array<{ text: string }> }).items[0]?.text, 'via http');
});

test('memory routes answer over a real loopback HTTP cluster listener', async () => {
  const cluster = createCluster({ ports: createClusterMemoryPorts(), verify });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const base = `${address.url}/agents/agent-http/memory`;
    const unauthorized = await fetch(base, { method: 'POST' });
    assert.equal(unauthorized.status, 401);
    const write = await fetch(base, {
      method: 'POST',
      headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
      body: JSON.stringify({ entry: { id: 'http-1', text: 'over the wire' } }),
    });
    assert.equal(write.status, 200);
    const written = await write.json() as { results: Array<{ admitted: boolean; id: string }> };
    assert.deepEqual(written.results[0], {
      admitted: true, id: 'http-1', reason: 'stored',
    });
    const query = await fetch(`${base}?q=wire`, { headers: { authorization: 'Bearer read' } });
    assert.equal(query.status, 200);
    const readBody = await query.json() as {
      results: Array<{ items: Array<{ id: string }>; disclosure: { digest: string } }>;
    };
    assert.equal(readBody.results[0]!.items[0]!.id, 'http-1');
    assert.match(readBody.results[0]!.disclosure.digest, /^[0-9a-f]{64}$/);
    const erase = await fetch(`${base}/erase`, {
      method: 'POST',
      headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'wire-erase' }),
    });
    const erased = await erase.json() as { results: Array<{ erased: number }> };
    assert.equal(erased.results[0]!.erased, 1);
    const refused = await fetch(`${base}?q=`, { headers: { authorization: 'Bearer read' } });
    assert.equal(refused.status, 400);
    assert.equal(refused.headers.get('content-type'), PROBLEM_CONTENT_TYPE);
  } finally {
    await server.closeNow();
  }
});

test('cluster memory ports fuse an injected embedder with BM25 and refuse bad option seams', async () => {
  const backend: ClusterMemoryBackend = {
    recall: () => Object.freeze([]),
    propose: () => Object.freeze({ admitted: true, id: 'b', reason: 'stored' }),
  };
  for (const options of [
    { embedder: {} },
    { embedder: 'x' },
    { backend, embedder: { embed: async () => [] } },
  ]) {
    assert.throws(
      () => createClusterMemoryPorts(options),
      (error: unknown) => (error as { code?: string }).code === CLUSTER_ERRORS.CONFIG,
    );
  }
  assert.equal(typeof createClusterMemoryPorts({ backend, embedder: null }).memory.query, 'function');
  assert.equal(typeof createClusterMemoryPorts({ embedder: null }).memory.query, 'function');
  let calls = 0;
  const embedder = {
    async embed(texts: readonly string[]) {
      calls += 1;
      return texts.map((text) => (text.includes('dinner') || text === 'meal' ? [1, 0] : [0.6, 0.8]));
    },
  };
  const cluster = createCluster({ ports: createClusterMemoryPorts({ embedder }), verify });
  const path = '/agents/agent-1/memory';
  await handle(cluster, 'POST', path, 'admin', { entry: { id: 'meal', text: 'we had dinner together' } });
  await handle(cluster, 'POST', path, 'admin', { entry: { id: 'party', text: 'the dance was loud' } });
  const queried = await handle(cluster, 'GET', `${path}?q=meal`, 'read');
  assert.equal(queried.status, 200);
  const result = resultOf(queried) as { items: Array<{ id: string; score: number }> };
  assert.equal(result.items[0]!.id, 'meal');
  assert.equal(result.items.some((item) => item.id === 'party'), true);
  assert.equal(calls, 1);
  const failed = createCluster({
    ports: createClusterMemoryPorts({
      embedder: { embed: async () => { throw new Error('down'); } },
    }),
    verify,
  });
  await handle(failed, 'POST', path, 'admin', { entry: { id: 'meal', text: 'we had dinner together' } });
  const unavailable = await handle(failed, 'GET', `${path}?q=meal`, 'read');
  assert.equal(unavailable.status, 502);
  assert.equal(problemOf(unavailable), CLUSTER_ERRORS.MEMORY_FAILED);
});
