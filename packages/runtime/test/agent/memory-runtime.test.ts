import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMemoryRuntime,
  createReferenceMemoryProvider,
  fromAnswer,
  MemoryError,
} from '../../dist/agent/memory.js';
import type {
  MemoryAguiOutcome,
  MemoryAguiTriggered,
  MemoryDegraded,
  MemoryEnrichOutcome,
  MemoryEnvelope,
  MemoryItem,
  MemoryProposeOutcome,
  MemoryProposeRequest,
  MemoryProvider,
  MemoryRecallOutcome,
  MemoryRecallRequest,
} from '../../dist/agent/memory.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const ticketRef = (token: string): { schema: 'operon.memory.ticket/1'; token: string } =>
  ({ schema: 'operon.memory.ticket/1', token });
const expectSync = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error) => error instanceof MemoryError && codeOf(error) === code);
};
const expectAsync = async (fn: () => Promise<unknown>, code: string): Promise<void> => {
  await assert.rejects(fn, (error) => error instanceof MemoryError && codeOf(error) === code);
};
const asEnvelope = (outcome: MemoryRecallOutcome): MemoryEnvelope => {
  assert.equal(outcome.ok, true);
  return outcome as MemoryEnvelope;
};
const asDegraded = (outcome: MemoryRecallOutcome | MemoryEnrichOutcome | MemoryProposeOutcome): MemoryDegraded => {
  assert.equal(outcome.ok, false);
  return outcome as MemoryDegraded;
};
const item = (id: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, text, ...extra,
});
const baseProvider = (overrides: Record<string, unknown> = {}): MemoryProvider => ({
  name: 'test-provider',
  recall: () => ({ items: [] }),
  ...overrides,
}) as unknown as MemoryProvider;

test('runtime validates options, provider shape and maxItems', () => {
  for (const bad of [null, 'x', 7, [], true]) {
    expectSync(() => createMemoryRuntime(bad), 'E_MEMORY_PROVIDER_INVALID');
  }
  expectSync(() => createMemoryRuntime({ provider: baseProvider(), extra: true }), 'E_MEMORY_PROVIDER_INVALID');
  for (const provider of [null, 'p', 7, []]) {
    expectSync(() => createMemoryRuntime({ provider }), 'E_MEMORY_PROVIDER_INVALID');
  }
  expectSync(() => createMemoryRuntime({ provider: { name: 'p' } }), 'E_MEMORY_PROVIDER_MISSING_METHOD');
  expectSync(() => createMemoryRuntime({ provider: { name: 'p', recall: undefined } }), 'E_MEMORY_PROVIDER_MISSING_METHOD');
  expectSync(() => createMemoryRuntime({ provider: { name: 'p', recall: 7 } }), 'E_MEMORY_PROVIDER_INVALID');
  for (const name of ['', '   ', 7, undefined]) {
    expectSync(() => createMemoryRuntime({ provider: { name, recall: () => ({ items: [] }) } }), 'E_MEMORY_PROVIDER_INVALID');
  }
  expectSync(
    () => createMemoryRuntime({ provider: baseProvider({ extra: 1 }) }),
    'E_MEMORY_PROVIDER_INVALID',
  );
  for (const method of ['describe', 'deviceId', 'ownerOf', 'propose']) {
    expectSync(
      () => createMemoryRuntime({ provider: baseProvider({ [method]: 7 }) }),
      'E_MEMORY_PROVIDER_INVALID',
    );
  }
  for (const maxItems of [0, 65, 1.5, '2', null]) {
    if (maxItems === null) continue;
    expectSync(() => createMemoryRuntime({ provider: baseProvider(), maxItems }), 'E_MEMORY_PROVIDER_INVALID');
  }
  const runtime = createMemoryRuntime({ provider: baseProvider(), maxItems: 3 });
  assert.equal(runtime.contract, 'operon.memory.provider');
  assert.equal(runtime.providerName, 'test-provider');
  assert.equal(runtime.maxItems, 3);
  assert.equal(createMemoryRuntime({ provider: baseProvider() }).maxItems, 8);
  assert.equal(Object.isFrozen(runtime), true);

  const error = new MemoryError('E_MEMORY_REQUEST_INVALID', 'bad', { field: 'x' });
  assert.equal(error.name, 'MemoryError');
  assert.equal(error.code, 'E_MEMORY_REQUEST_INVALID');
  assert.deepEqual(error.details, { field: 'x' });
});

test('recall validates request and context', async () => {
  const runtime = createMemoryRuntime({ provider: baseProvider() });
  for (const bad of [null, 'x', 7, []]) {
    await expectAsync(() => runtime.recall(bad), 'E_MEMORY_REQUEST_INVALID');
  }
  await expectAsync(() => runtime.recall({ query: 'q', extra: 1 }), 'E_MEMORY_REQUEST_INVALID');
  for (const query of [undefined, null, 7, '', '   ', 'x'.repeat(501)]) {
    await expectAsync(() => runtime.recall({ query }), 'E_MEMORY_REQUEST_INVALID');
  }
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  await expectAsync(() => runtime.recall({ query: 'q', context: circular }), 'E_MEMORY_REQUEST_INVALID');
});

test('remote recall normalizes, filters, orders, caps and digests deterministically', async () => {
  let captured: MemoryRecallRequest | null = null;
  const remote = [
    item('b', 'beta', { score: 2, origin: 'local' }),
    item('a', 'alpha'),
    item('c', 'gamma', { state: 'active', score: 5 }),
    item('d', 'delta', { state: 'superseded' }),
    item('e', 'epsilon', { state: 'archived' }),
    item('  ', 'blank id'),
    item('x'.repeat(257), 'long id'),
    item('f', '   '),
    item('g', 'x'.repeat(2001)),
  ];
  const provider = baseProvider({
    recall: (request: MemoryRecallRequest) => {
      captured = request;
      return { items: remote };
    },
  });
  const runtime = createMemoryRuntime({ provider });
  const context = { tenantHint: { nested: [1, 2] } };
  const outcome = asEnvelope(await runtime.recall({ query: 'refund policy', context }));
  const request = captured as unknown as MemoryRecallRequest;
  assert.equal(request.contract, 'operon.memory.provider');
  assert.equal(request.schema, 'operon.memory.request/1');
  assert.equal(request.scope, 'remote');
  assert.equal(request.query, 'refund policy');
  assert.equal(request.limit, 8);
  assert.equal(request.ticket, null);
  assert.equal(request.owner, null);
  assert.equal(request.deviceId, null);
  assert.deepEqual(request.context, context);
  assert.equal(Object.isFrozen(request), true);
  assert.equal(Object.isFrozen(request.context), true);

  assert.equal(outcome.schema, 'operon.memory.envelope/1');
  assert.equal(outcome.query, 'refund policy');
  assert.deepEqual(outcome.items.map((entry) => [entry.id, entry.score, entry.origin]),
    [['c', 5, 'remote'], ['b', 2, 'remote'], ['a', 0, 'remote']]);
  assert.deepEqual(outcome.items[0], { id: 'c', text: 'gamma', origin: 'remote', score: 5, state: 'active' });
  assert.deepEqual(outcome.local, { status: 'disabled', code: null });
  assert.deepEqual(outcome.counts, { local: 0, remote: 3, total: 3, unusable: 6, duplicates: 0, truncated: 0 });
  assert.match(outcome.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(outcome), true);
  assert.equal(Object.isFrozen(outcome.items), true);
  assert.equal(Object.isFrozen(outcome.items[0]), true);
  assert.equal(Object.isFrozen(outcome.counts), true);

  const again = asEnvelope(await runtime.recall({ query: 'refund policy', context }));
  assert.equal(again.digest, outcome.digest);
  assert.deepEqual(again.items, outcome.items);
});

test('ordering, provenance tie-breaks, deduplication and item cap are deterministic', async () => {
  const remote = [
    item('shared', 'remote-shared', { score: 1 }),
    item('same', 'same', { score: 1 }),
    item('same', 'same', { score: 1 }),
    item('only-remote', 'r', { score: 4 }),
    item('dup-by-score', 'remote-lower', { score: 1 }),
  ];
  const local = [
    item('shared', 'local-shared', { score: 1 }),
    item('same', 'aaa', { score: 1 }),
    item('same', 'zzz', { score: 1 }),
    item('dup-by-score', 'local-higher', { score: 2 }),
  ];
  const provider = baseProvider({
    deviceId: () => 'device-1',
    ownerOf: () => 'owner-1',
    describe: () => ({ localRecall: true }),
    recall: (request: MemoryRecallRequest) => {
      if (request.scope === 'remote') return { items: remote };
      assert.equal(Object.isFrozen(request), true);
      assert.deepEqual(request.ticket, ticketRef('ticket-1'));
      assert.equal(request.deviceId, 'device-1');
      assert.equal(request.owner, 'owner-1');
      return { items: local };
    },
  });
  const runtime = createMemoryRuntime({ provider, maxItems: 2 });
  const outcome = asEnvelope(await runtime.recall({ query: 'q', ticket: ticketRef('ticket-1') }));
  // Higher score wins across near/far; equal score prefers local; equal
  // (score, origin, id) prefers the lexicographically smaller text.
  assert.deepEqual(outcome.items.map((entry) => [entry.id, entry.text, entry.origin]),
    [['only-remote', 'r', 'remote'], ['dup-by-score', 'local-higher', 'local']]);
  assert.deepEqual(outcome.local, { status: 'merged', code: null });
  assert.deepEqual(outcome.counts, {
    local: 1, remote: 1, total: 2, unusable: 0, duplicates: 5, truncated: 2,
  });

  const mirror = createMemoryRuntime({ provider, maxItems: 2 });
  const second = asEnvelope(await mirror.recall({ query: 'q', ticket: ticketRef('ticket-1') }));
  assert.equal(second.digest, outcome.digest);
  assert.deepEqual(second.items, outcome.items);
});

test('dual-mode: disabled local recall is never called and is not an error', async () => {
  const calls: string[] = [];
  const provider = baseProvider({
    describe: () => ({ localRecall: false }),
    deviceId: () => 'device-1',
    recall: (request: MemoryRecallRequest) => {
      calls.push(request.scope);
      return { items: request.scope === 'remote' ? [item('r', 'remote')] : [item('l', 'local')] };
    },
  });
  const runtime = createMemoryRuntime({ provider });
  const first = asEnvelope(await runtime.recall({ query: 'q', ticket: ticketRef('ticket-1') }));
  assert.deepEqual(calls, ['remote']);
  assert.deepEqual(first.local, { status: 'disabled', code: null });
  assert.deepEqual(first.items.map((entry) => entry.id), ['r']);

  calls.length = 0;
  const noDescribe = createMemoryRuntime({ provider: baseProvider({
    deviceId: () => 'device-1',
    recall: (request: MemoryRecallRequest) => {
      calls.push(request.scope);
      return { items: [] };
    },
  }) });
  const second = asEnvelope(await noDescribe.recall({ query: 'q' }));
  assert.deepEqual(calls, ['remote']);
  assert.deepEqual(second.local, { status: 'disabled', code: null });

  calls.length = 0;
  const noDevice = createMemoryRuntime({ provider: baseProvider({
    describe: () => ({ localRecall: true }),
    deviceId: () => null,
    recall: (request: MemoryRecallRequest) => {
      calls.push(request.scope);
      return { items: [] };
    },
  }) });
  const third = asEnvelope(await noDevice.recall({ query: 'q', ticket: ticketRef('ticket-1') }));
  assert.deepEqual(calls, ['remote']);
  assert.deepEqual(third.local, { status: 'disabled', code: null });

  const describeUndefined = createMemoryRuntime({ provider: baseProvider({
    describe: () => ({}),
    deviceId: () => 'device-1',
    recall: () => ({ items: [] }),
  }) });
  assert.deepEqual(asEnvelope(await describeUndefined.recall({ query: 'q' })).local, { status: 'disabled', code: null });

  const identitiesUndefined = createMemoryRuntime({ provider: baseProvider({
    describe: () => ({ localRecall: true }),
    deviceId: () => undefined,
    ownerOf: () => undefined,
    recall: () => ({ items: [] }),
  }) });
  const undefinedIdentity = asEnvelope(await identitiesUndefined.recall({ query: 'q' }));
  assert.deepEqual(undefinedIdentity.local, { status: 'disabled', code: null });

  const blankIdentity = createMemoryRuntime({ provider: baseProvider({
    describe: () => ({ localRecall: true }),
    deviceId: () => '   ',
    ownerOf: () => '   ',
    recall: () => ({ items: [] }),
  }) });
  const blank = asEnvelope(await blankIdentity.recall({ query: 'q' }));
  assert.deepEqual(blank.local, { status: 'disabled', code: null });
});

test('comparator covers every tie-break direction', async () => {
  const remote = [
    item('k', 'b', { score: 7 }),
    item('k', 'a', { score: 7 }),
    item('k', 'c', { score: 7 }),
    item('n', 'x', { score: 7 }),
    item('m', 'x', { score: 7 }),
    item('l', 'x', { score: 7 }),
    item('b', 'b', { score: 1 }),
    item('a', 'a', { score: 1 }),
  ];
  const provider = baseProvider({ recall: () => ({ items: remote }) });
  const runtime = createMemoryRuntime({ provider });
  const outcome = asEnvelope(await runtime.recall({ query: 'q' }));
  assert.deepEqual(outcome.items.map((entry) => entry.id), ['k', 'l', 'm', 'n', 'a', 'b']);
  assert.equal(outcome.items[0]!.text, 'a');
});

test('enabled local recall skips missing or invalid tickets with typed codes without calling local recall', async () => {
  const scopes: string[] = [];
  const provider = baseProvider({
    describe: () => ({ localRecall: true }),
    deviceId: () => 'device-1',
    recall: (request: MemoryRecallRequest) => {
      scopes.push(request.scope);
      return { items: request.scope === 'remote' ? [item('r', 'remote')] : [item('l', 'local')] };
    },
  });
  const runtime = createMemoryRuntime({ provider });
  const missing = asEnvelope(await runtime.recall({ query: 'q' }));
  assert.deepEqual(scopes, ['remote']);
  assert.deepEqual(missing.local, { status: 'skipped', code: 'E_MEMORY_TICKET_MISSING' });
  assert.deepEqual(missing.items.map((entry) => entry.id), ['r']);

  const nullTicket = asEnvelope(await runtime.recall({ query: 'q', ticket: null }));
  assert.deepEqual(nullTicket.local, { status: 'skipped', code: 'E_MEMORY_TICKET_MISSING' });

  const invalidTickets: unknown[] = [
    'opaque-string', 7, [], {}, { schema: 'operon.memory.ticket/1', token: 't', extra: true },
    { schema: 'operon.memory.ticket/2', token: 't' },
    { schema: 'operon.memory.ticket/1', token: 7 },
    { schema: 'operon.memory.ticket/1', token: '   ' },
    { schema: 'operon.memory.ticket/1', token: 'x'.repeat(4097) },
  ];
  scopes.length = 0;
  for (const ticket of invalidTickets) {
    const outcome = asEnvelope(await runtime.recall({ query: 'q', ticket }));
    assert.deepEqual(outcome.local, { status: 'skipped', code: 'E_MEMORY_TICKET_INVALID' });
    assert.deepEqual(outcome.items.map((entry) => entry.id), ['r']);
  }
  assert.deepEqual(scopes, invalidTickets.map(() => 'remote'));
});

test('provider-reported ticket outcomes skip local items while keeping remote items', async () => {
  for (const code of [
    'E_MEMORY_TICKET_MISSING', 'E_MEMORY_TICKET_INVALID',
    'E_MEMORY_TICKET_EXPIRED', 'E_MEMORY_TICKET_REPLAYED',
  ]) {
    const provider = baseProvider({
      describe: () => ({ localRecall: true }),
      deviceId: () => 'device-1',
      recall: (request: MemoryRecallRequest) => {
        if (request.scope === 'remote') return { items: [item('r', 'remote')] };
        return { skipped: { code, cause: 'host said so' } };
      },
    });
    const runtime = createMemoryRuntime({ provider });
    const outcome = asEnvelope(await runtime.recall({ query: 'q', ticket: ticketRef('ticket-1') }));
    assert.deepEqual(outcome.local, { status: 'skipped', code });
    assert.deepEqual(outcome.items.map((entry) => entry.id), ['r']);
    assert.equal(outcome.counts.local, 0);
  }
});

test('reference provider redeems single-use tickets and skips replay, expiry and mismatch', async () => {
  const provider = createReferenceMemoryProvider({
    name: 'ref',
    owner: 'owner-1',
    deviceId: 'device-1',
    localRecall: true,
    now: 100,
    remote: [item('shared', 'remote-shared', { score: 2 }), item('far', 'far-item', { score: 1 })],
    local: [item('shared', 'local-shared', { score: 2 }), item('near', 'near-item', { score: 3 })],
    tickets: [
      { token: 'valid', query: 'refund', deviceId: 'device-1' },
      { token: 'expired', expiresAt: 100 },
      { token: 'used', used: true },
      { token: 'other-device', deviceId: 'device-2' },
    ],
  });
  const runtime = createMemoryRuntime({ provider });
  assert.equal(runtime.providerName, 'ref');

  const first = asEnvelope(await runtime.recall({ query: 'refund', ticket: ticketRef('valid') }));
  assert.deepEqual(first.local, { status: 'merged', code: null });
  assert.deepEqual(first.items.map((entry) => [entry.id, entry.origin]),
    [['near', 'local'], ['shared', 'local'], ['far', 'remote']]);
  assert.deepEqual(first.counts, { local: 2, remote: 1, total: 3, unusable: 0, duplicates: 1, truncated: 0 });

  const replay = asEnvelope(await runtime.recall({ query: 'refund', ticket: ticketRef('valid') }));
  assert.deepEqual(replay.local, { status: 'skipped', code: 'E_MEMORY_TICKET_REPLAYED' });
  assert.deepEqual(replay.items.map((entry) => entry.id), ['shared', 'far']);

  const expired = asEnvelope(await runtime.recall({ query: 'refund', ticket: ticketRef('expired') }));
  assert.deepEqual(expired.local, { status: 'skipped', code: 'E_MEMORY_TICKET_EXPIRED' });

  const queryMismatch = asEnvelope(await runtime.recall({ query: 'other', ticket: ticketRef('valid') }));
  assert.deepEqual(queryMismatch.local, { status: 'skipped', code: 'E_MEMORY_TICKET_INVALID' });

  const deviceMismatch = asEnvelope(await runtime.recall({ query: 'refund', ticket: ticketRef('other-device') }));
  assert.deepEqual(deviceMismatch.local, { status: 'skipped', code: 'E_MEMORY_TICKET_INVALID' });

  const alreadyUsed = asEnvelope(await runtime.recall({ query: 'refund', ticket: ticketRef('used') }));
  assert.deepEqual(alreadyUsed.local, { status: 'skipped', code: 'E_MEMORY_TICKET_REPLAYED' });

  const unknown = asEnvelope(await runtime.recall({ query: 'refund', ticket: ticketRef('nope') }));
  assert.deepEqual(unknown.local, { status: 'skipped', code: 'E_MEMORY_TICKET_INVALID' });
});

test('provider failures fail closed with typed codes and no partial items', async () => {
  const failing = async (provider: MemoryProvider): Promise<MemoryDegraded> => {
    const runtime = createMemoryRuntime({ provider });
    const outcome = await runtime.recall({ query: 'q', ticket: ticketRef('ticket-1') });
    return asDegraded(outcome);
  };

  const cases: Array<[MemoryProvider, string]> = [
    [baseProvider({ describe: () => { throw new Error('describe down'); } }), 'describe down'],
    [baseProvider({ describe: () => null }), 'describe must return an object'],
    [baseProvider({ describe: () => ({ localRecall: 'yes' }) }), 'describe().localRecall must be a boolean'],
    [baseProvider({ ownerOf: () => { throw new Error('owner down'); } }), 'owner down'],
    [baseProvider({ ownerOf: () => 7 }), 'ownerOf must return a string or null'],
    [baseProvider({ deviceId: () => { throw 'device down'; } }), 'device down'],
    [baseProvider({ deviceId: () => 7 }), 'deviceId must return a string or null'],
    [baseProvider({ recall: () => { throw new Error('recall down'); } }), 'recall down'],
    [baseProvider({ recall: () => { throw 'plain failure'; } }), 'plain failure'],
    [baseProvider({ recall: async () => { throw new Error('async down'); } }), 'async down'],
    [baseProvider({ recall: () => null }), 'provider recall result must be an object'],
    [baseProvider({ recall: () => [] }), 'provider recall result must be an object'],
    [baseProvider({ recall: () => ({}) }), 'provider recall result needs exactly one of items or skipped'],
    [baseProvider({ recall: () => ({ items: [], skipped: { code: 'E_MEMORY_TICKET_INVALID' } }) }),
      'provider recall result needs exactly one of items or skipped'],
    [baseProvider({ recall: () => ({ skipped: { code: 'E_MEMORY_TICKET_INVALID' } }) }), 'remote recall cannot skip items'],
    [baseProvider({ recall: () => ({ items: 'nope' }) }), 'provider recall items must be an array'],
    [baseProvider({ recall: () => ({ items: [null] }) }), 'provider memory item must be an object'],
    [baseProvider({ recall: () => ({ items: [{ id: 7, text: 'x' }] }) }), 'provider memory item id must be a string'],
    [baseProvider({ recall: () => ({ items: [{ id: 'a', text: 7 }] }) }), 'provider memory item text must be a string'],
    [baseProvider({ recall: () => ({ items: [{ id: 'a', text: 'x', state: 7 }] }) }), 'provider memory item state must be a string'],
    [baseProvider({ recall: () => ({ items: [{ id: 'a', text: 'x', score: '1' }] }) }), 'provider memory item score must be a finite number'],
    [baseProvider({ recall: () => ({ items: [{ id: 'a', text: 'x', score: Number.NaN }] }) }), 'provider memory item score must be a finite number'],
    [baseProvider({
      recall: () => Object.defineProperty({}, 'items', {
        enumerable: true,
        get() { throw new Error('getter boom'); },
      }),
    }), 'getter boom'],
  ] as unknown as Array<[MemoryProvider, string]>;
  for (const [provider, expected] of cases) {
    const outcome = await failing(provider);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.degraded, true);
    assert.equal(outcome.code, 'E_MEMORY_PROVIDER_FAILED');
    assert.equal(outcome.cause, expected);
    assert.equal(Object.isFrozen(outcome), true);
  }

  const localFails: Array<[string, unknown]> = [
    ['throws', () => { throw new Error('local down'); }],
    ['null', () => null],
    ['both', () => ({ items: [], skipped: { code: 'E_MEMORY_TICKET_INVALID' } })],
    ['skipped-null', () => ({ skipped: null })],
    ['skipped-extra', () => ({ skipped: { code: 'E_MEMORY_TICKET_INVALID', extra: 1 } })],
    ['skipped-code', () => ({ skipped: { code: 'E_MEMORY_TICKET_BOGUS' } })],
    ['skipped-code-type', () => ({ skipped: { code: 7 } })],
    ['skipped-cause', () => ({ skipped: { code: 'E_MEMORY_TICKET_INVALID', cause: 7 } })],
  ];
  let call = 0;
  for (const [, implementation] of localFails) {
    call += 1;
    const provider = baseProvider({
      describe: () => ({ localRecall: true }),
      deviceId: () => 'device-1',
      recall: (request: MemoryRecallRequest) => {
        if (request.scope === 'remote') return { items: [item('r', 'remote')] };
        return (implementation as () => unknown)();
      },
    });
    const outcome = await failing(provider);
    assert.equal(outcome.code, 'E_MEMORY_PROVIDER_FAILED');
    assert.equal(outcome.cause !== null, true);
  }
  assert.equal(call, localFails.length);
});

test('enrichRequest merges memory, exposes audit counts and digest, and refuses client identity or memory', async () => {
  const provider = createReferenceMemoryProvider({
    localRecall: true,
    deviceId: 'device-1',
    owner: 'owner-1',
    remote: [item('far', 'far-text', { score: 2 })],
    local: [item('near', 'near-text', { score: 1 })],
    tickets: [{ token: 'ticket-1', query: 'refund' }],
  });
  const runtime = createMemoryRuntime({ provider });
  const request = { path: '/api/orders', nested: { page: 2 } };
  const enriched = await runtime.enrichRequest({
    request,
    query: 'refund',
    ticket: ticketRef('ticket-1'),
    context: { source: 'api' },
  });
  assert.equal(enriched.ok, true);
  const success = enriched as Extract<MemoryEnrichOutcome, { ok: true }>;
  assert.deepEqual(request, { path: '/api/orders', nested: { page: 2 } });
  assert.deepEqual(success.request.path, '/api/orders');
  assert.equal(Object.isFrozen(success.request), true);
  assert.equal(Object.isFrozen(success.request.nested), true);
  const memory = success.request.memory as { schema: string; items: MemoryItem[]; digest: string };
  assert.equal(memory.schema, 'operon.memory.envelope/1');
  assert.deepEqual(memory.items.map((entry) => [entry.id, entry.origin]), [['far', 'remote'], ['near', 'local']]);
  assert.equal(memory.digest, success.memory.digest);
  assert.deepEqual(success.audit, { counts: success.memory.counts, digest: success.memory.digest });
  assert.deepEqual(Object.keys(success.audit).sort(), ['counts', 'digest']);
  assert.equal(JSON.stringify(success.audit).includes('far-text'), false);
  assert.equal(Object.isFrozen(success.audit), true);

  for (const field of [
    'memory', 'memories', 'items', 'owner', 'ownerId', 'subject', 'identity',
    'userId', 'user', 'tenant', 'tenantId', 'device', 'deviceId',
  ]) {
    await assert.rejects(
      () => runtime.enrichRequest({ request: { [field]: 'forged' }, query: 'refund' }),
      (error) => error instanceof MemoryError && codeOf(error) === 'E_MEMORY_REQUEST_INVALID'
        && Array.isArray((error as MemoryError).details.fields)
        && ((error as MemoryError).details.fields as string[]).includes(field),
    );
  }
  for (const bad of [null, [], 'x']) {
    await expectAsync(() => runtime.enrichRequest(bad), 'E_MEMORY_REQUEST_INVALID');
  }
  await expectAsync(() => runtime.enrichRequest({ request: {}, query: 'q', extra: 1 }), 'E_MEMORY_REQUEST_INVALID');
  await expectAsync(() => runtime.enrichRequest({ request: [], query: 'q' }), 'E_MEMORY_REQUEST_INVALID');
  await expectAsync(() => runtime.enrichRequest({ request: {}, query: '' }), 'E_MEMORY_REQUEST_INVALID');

  const circular: Record<string, unknown> = { path: '/a' };
  circular.self = circular;
  await expectAsync(
    () => runtime.enrichRequest({ request: circular, query: 'refund' }),
    'E_MEMORY_REQUEST_INVALID',
  );

  const failing = createMemoryRuntime({ provider: baseProvider({ recall: () => { throw new Error('down'); } }) });
  const degradedOutcome = await failing.enrichRequest({ request: { path: '/a' }, query: 'q' });
  assert.equal(degradedOutcome.ok, false);
  assert.equal(asDegraded(degradedOutcome).code, 'E_MEMORY_PROVIDER_FAILED');
});

test('propose normalizes entries and handles missing, failing and malformed providers', async () => {
  const runtime = createMemoryRuntime({ provider: baseProvider() });
  for (const bad of [null, 'x', []]) {
    await expectAsync(() => runtime.propose(bad), 'E_MEMORY_REQUEST_INVALID');
  }
  await expectAsync(() => runtime.propose({ text: 'x', extra: 1 }), 'E_MEMORY_REQUEST_INVALID');
  for (const text of [undefined, null, 7, '', '   ', 'x'.repeat(2001)]) {
    await expectAsync(() => runtime.propose({ text }), 'E_MEMORY_REQUEST_INVALID');
  }
  for (const id of [7, '', '   ', 'x'.repeat(257)]) {
    await expectAsync(() => runtime.propose({ text: 'note', id }), 'E_MEMORY_REQUEST_INVALID');
  }
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  await expectAsync(() => runtime.propose({ text: 'note', context: circular }), 'E_MEMORY_REQUEST_INVALID');

  const missingMethod = asDegraded(await runtime.propose({ text: 'note' }));
  assert.equal(missingMethod.code, 'E_MEMORY_PROVIDER_MISSING_METHOD');
  assert.equal(missingMethod.cause, 'memory provider has no propose method');

  let captured: MemoryProposeRequest | null = null;
  let next: () => unknown = () => ({ admitted: true, id: 'id-1', reason: 'fresh' });
  const provider = baseProvider({
    ownerOf: () => 'owner-1',
    deviceId: () => 'device-1',
    propose: (request: MemoryProposeRequest) => {
      captured = request;
      return next();
    },
  });
  const proposing = createMemoryRuntime({ provider });
  const accepted = await proposing.propose({ text: 'remember this', id: 'mine', context: { a: 1 } });
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted, { ok: true, admitted: true, id: 'id-1', reason: 'fresh' });
  assert.equal(Object.isFrozen(accepted), true);
  const request = captured as unknown as MemoryProposeRequest;
  assert.equal(request.contract, 'operon.memory.provider');
  assert.equal(request.schema, 'operon.memory.request/1');
  assert.deepEqual(request.entry, { id: 'mine', text: 'remember this' });
  assert.equal(request.owner, 'owner-1');
  assert.equal(request.deviceId, 'device-1');
  assert.deepEqual(request.context, { a: 1 });
  assert.equal(Object.isFrozen(request), true);
  assert.equal(Object.isFrozen(request.entry), true);

  next = () => ({ admitted: false });
  const defaulted = await proposing.propose({ text: 'no id', id: null });
  assert.deepEqual(defaulted, { ok: true, admitted: false, id: null, reason: null });
  next = () => ({ admitted: true, id: undefined, reason: undefined });
  const undefinedFields = await proposing.propose({ text: 'undefined fields' });
  assert.deepEqual(undefinedFields, { ok: true, admitted: true, id: null, reason: null });

  const malformedResults: unknown[] = [
    null, [], {}, { admitted: 'yes' }, { admitted: true, extra: 1 },
    { admitted: true, id: 7 }, { admitted: true, reason: 7 },
  ];
  for (const malformed of malformedResults) {
    next = () => malformed;
    const outcome = asDegraded(await proposing.propose({ text: 'note' }));
    assert.equal(outcome.code, 'E_MEMORY_PROVIDER_FAILED');
    assert.equal(outcome.cause !== null, true);
  }
  const failures: MemoryProvider[] = [
    baseProvider({ propose: () => { throw new Error('propose down'); } }),
    baseProvider({ ownerOf: () => { throw new Error('owner down'); }, propose: () => ({ admitted: true }) }),
    baseProvider({ deviceId: () => { throw new Error('device down'); }, propose: () => ({ admitted: true }) }),
  ];
  for (const failingProvider of failures) {
    const failing = createMemoryRuntime({ provider: failingProvider });
    const outcome = asDegraded(await failing.propose({ text: 'note' }));
    assert.equal(outcome.code, 'E_MEMORY_PROVIDER_FAILED');
  }
});

test('AG-UI events: trigger vocabulary, idempotency, ignored types and answer frames', async () => {
  const calls: MemoryRecallRequest[] = [];
  const provider = baseProvider({
    deviceId: () => 'device-1',
    ownerOf: () => 'owner-1',
    describe: () => ({ localRecall: true }),
    recall: (request: MemoryRecallRequest) => {
      calls.push(request);
      if (request.scope === 'remote') return { items: [item('far', 'far-text', { score: 2 })] };
      return { items: [item('near', 'near-text', { score: 1 })] };
    },
  });
  const runtime = createMemoryRuntime({ provider });

  for (const bad of [null, 'x', [], {}, { type: 'NOPE' }, { type: 7 }]) {
    await expectAsync(() => runtime.handleAguiEvent(bad, {}), 'E_MEMORY_EVENT_INVALID');
  }
  const ignoredEvents: unknown[] = [
    { type: 'RUN_STARTED', runId: 'r1' },
    { type: 'STATE_SNAPSHOT', runId: 'r1', snapshot: {} },
    { type: 'STATE_DELTA', runId: 'r1', delta: [] },
    { type: 'TEXT_MESSAGE_CONTENT', runId: 'r1', messageId: 'm', delta: 'hi' },
    { type: 'RUN_INTERRUPTED', runId: 'r1', value: {} },
    { type: 'RUN_FINISHED', runId: 'r1', status: 'done' },
    { type: 'CUSTOM', runId: 'r1', name: 'on_answer', value: { answerId: 'a' } },
  ];
  for (const event of ignoredEvents) {
    const outcome = await runtime.handleAguiEvent(event, { subject: 'orders', answerId: 'a1' });
    assert.equal(outcome.ok, true);
    const ignored = outcome as Extract<MemoryAguiOutcome, { triggered: false }>;
    assert.equal(ignored.triggered, false);
    assert.equal(ignored.reason, 'ignored-event');
    assert.match(ignored.eventId, /^[0-9a-f]{24}$/);
  }
  assert.equal(calls.length, 0);

  for (const value of [null, 'x', [], {}, { query: '' }, { query: '   ' }, { query: 7 }, { query: 'x'.repeat(501) }]) {
    await expectAsync(
      () => runtime.handleAguiEvent({ type: 'CUSTOM', name: 'on_interrupt', value }, { subject: 's', answerId: 'a' }),
      'E_MEMORY_EVENT_INVALID',
    );
  }
  const event = { type: 'CUSTOM', runId: 'r1', name: 'on_interrupt', value: { query: 'refund' } };
  for (const badOptions of [null, [], 'x']) {
    await expectAsync(() => runtime.handleAguiEvent(event, badOptions), 'E_MEMORY_REQUEST_INVALID');
  }
  await expectAsync(
    () => runtime.handleAguiEvent(event, { subject: 's', answerId: 'a', extra: 1 }),
    'E_MEMORY_REQUEST_INVALID',
  );
  for (const subject of [undefined, 7, '', '   ']) {
    await expectAsync(
      () => runtime.handleAguiEvent(event, { subject, answerId: 'a' }),
      'E_MEMORY_REQUEST_INVALID',
    );
  }
  for (const answerId of [undefined, 7, '', '   ']) {
    await expectAsync(
      () => runtime.handleAguiEvent(event, { subject: 's', answerId }),
      'E_MEMORY_REQUEST_INVALID',
    );
  }

  const triggered = await runtime.handleAguiEvent(event, {
    subject: 'orders', answerId: 'a1', answer: { choice: 'yes' }, ticket: ticketRef('t1'), context: { requestId: 'rq1' },
  });
  assert.equal(triggered.ok, true);
  const success = triggered as MemoryAguiTriggered;
  assert.equal(success.triggered, true);
  assert.equal(success.query, 'refund');
  assert.match(success.eventId, /^[0-9a-f]{24}$/);
  assert.deepEqual(success.memory.local, { status: 'merged', code: null });
  assert.deepEqual(success.memory.items.map((entry) => [entry.id, entry.origin]), [['far', 'remote'], ['near', 'local']]);
  assert.equal(Object.isFrozen(success), true);
  assert.equal(Object.isFrozen(success.frame), true);
  const frame = success.frame as unknown as {
    type: string;
    subject: string;
    data: { schema: string; answerId: string; answer: unknown; memory: { schema: string; items: MemoryItem[]; digest: string } };
  };
  assert.equal(frame.type, 'cloud.event');
  assert.equal(frame.subject, 'orders');
  assert.equal(frame.data.schema, 'operon.memory.answer/1');
  assert.equal(frame.data.answerId, 'a1');
  assert.deepEqual(frame.data.answer, { choice: 'yes' });
  assert.equal(frame.data.memory.schema, 'operon.memory.envelope/1');
  assert.deepEqual(frame.data.memory.items, success.memory.items);
  assert.equal(frame.data.memory.digest, success.memory.digest);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]!.context, { requestId: 'rq1' });
  assert.equal(calls[0]!.ticket, null);
  assert.deepEqual(calls[1]!.ticket, ticketRef('t1'));

  const duplicate = await runtime.handleAguiEvent(event, { subject: 'orders', answerId: 'a1' });
  assert.equal(duplicate.ok, true);
  assert.equal((duplicate as { triggered: false }).triggered, false);
  assert.equal((duplicate as { reason: string }).reason, 'duplicate');
  assert.equal(calls.length, 2);

  const otherRun = await runtime.handleAguiEvent(
    { ...event, runId: 'r2' },
    { subject: 'orders', answerId: 'a2', ticket: ticketRef('t1') },
  );
  assert.equal(otherRun.ok, true);
  assert.equal((otherRun as MemoryAguiTriggered).triggered, true);
  assert.notEqual((otherRun as MemoryAguiTriggered).eventId, success.eventId);
  assert.equal((otherRun as MemoryAguiTriggered).frame.data.answer, null);
  assert.equal(calls.length, 4);
  assert.deepEqual((otherRun as MemoryAguiTriggered).memory.local, { status: 'merged', code: null });

  const stable = createMemoryRuntime({ provider });
  const same = await stable.handleAguiEvent(event, { subject: 'orders', answerId: 'a1' });
  assert.equal((same as MemoryAguiTriggered).eventId, success.eventId);

  const failingCalls: string[] = [];
  const failing = createMemoryRuntime({ provider: baseProvider({
    recall: (request: MemoryRecallRequest) => {
      failingCalls.push(request.scope);
      throw new Error('provider offline');
    },
  }) });
  const degradedEvent = await failing.handleAguiEvent(
    { type: 'CUSTOM', runId: 'r3', name: 'on_interrupt', value: { query: 'q' } },
    { subject: 's', answerId: 'a' },
  );
  assert.equal(degradedEvent.ok, false);
  const degraded = asDegraded(degradedEvent as MemoryRecallOutcome);
  assert.equal(degraded.code, 'E_MEMORY_PROVIDER_FAILED');
  assert.equal(degraded.cause, 'provider offline');
  assert.match((degradedEvent as unknown as { eventId: string }).eventId, /^[0-9a-f]{24}$/);
  const repeatedDegraded = await failing.handleAguiEvent(
    { type: 'CUSTOM', runId: 'r3', name: 'on_interrupt', value: { query: 'q' } },
    { subject: 's', answerId: 'a' },
  );
  assert.equal((repeatedDegraded as { reason?: string }).reason, 'duplicate');
  assert.deepEqual(failingCalls, ['remote']);
});

test('fromAnswer builds the cloud.event frame and rejects malformed input', () => {
  const memory = {
    ok: true,
    schema: 'operon.memory.envelope/1',
    query: 'q',
    items: [{ id: 'a', text: 'alpha', origin: 'remote', score: 1, state: 'active' }],
    local: { status: 'disabled', code: null },
    counts: { local: 0, remote: 1, total: 1, unusable: 0, duplicates: 0, truncated: 0 },
    digest: 'd'.repeat(64),
  };
  const frame = fromAnswer({ subject: 'orders', answerId: 'a1', answer: { ok: true }, memory });
  assert.equal(frame.type, 'cloud.event');
  assert.equal(frame.subject, 'orders');
  assert.equal(frame.data.schema, 'operon.memory.answer/1');
  assert.equal(frame.data.answerId, 'a1');
  assert.deepEqual(frame.data.answer, { ok: true });
  assert.equal(frame.data.memory.digest, 'd'.repeat(64));
  assert.equal(Object.isFrozen(frame), true);
  assert.equal(Object.isFrozen(frame.data), true);
  assert.equal(Object.isFrozen(frame.data.memory.items), true);

  const noAnswer = fromAnswer({ subject: 's', answerId: 'a', memory });
  assert.equal(noAnswer.data.answer, null);

  const invalid: unknown[] = [
    null, 'x', [], {},
    { subject: 's', answerId: 'a', memory, extra: 1 },
    { subject: '', answerId: 'a', memory },
    { subject: 7, answerId: 'a', memory },
    { subject: 's', answerId: '', memory },
    { subject: 's', answerId: 7, memory },
    { subject: 's', answerId: 'a', memory: null },
    { subject: 's', answerId: 'a', memory: { ...memory, schema: 'operon.memory.envelope/2' } },
    { subject: 's', answerId: 'a', memory: { ...memory, digest: '' } },
    { subject: 's', answerId: 'a', memory: { ...memory, digest: 7 } },
    { subject: 's', answerId: 'a', memory: { ...memory, items: 'nope' } },
    { subject: 's', answerId: 'a', memory: { ...memory, items: [null] } },
    { subject: 's', answerId: 'a', memory: { ...memory, items: [{ id: 'a', text: 't' }] } },
    { subject: 's', answerId: 'a', memory: { ...memory, items: [{ id: 'a', text: 7, origin: 'remote', score: 1, state: 'active' }] } },
    { subject: 's', answerId: 'a', memory: { ...memory, items: [{ id: 'a', text: 't', origin: 'other', score: 1, state: 'active' }] } },
    { subject: 's', answerId: 'a', memory: { ...memory, items: [{ id: 'a', text: 't', origin: 'remote', score: '1', state: 'active' }] } },
    { subject: 's', answerId: 'a', memory: { ...memory, items: [{ id: 'a', text: 't', origin: 'remote', score: 1, state: 'archived' }] } },
  ];
  for (const bad of invalid) {
    expectSync(() => fromAnswer(bad), 'E_MEMORY_ANSWER_INVALID');
  }
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  expectSync(() => fromAnswer({ subject: 's', answerId: 'a', answer: circular, memory }), 'E_MEMORY_ANSWER_INVALID');
});

test('reference provider validates options and supports direct conformance calls', async () => {
  const invalidOptions: unknown[] = [
    null, [], 'x',
    { extra: 1 },
    { name: '' }, { name: '   ' }, { name: 7 },
    { remote: 'x' }, { local: 'x' },
    { localRecall: 'yes' },
    { deviceId: 7 }, { owner: 7 },
    { now: 'x' }, { now: Number.NaN },
    { tickets: 'x' },
    { tickets: [null] },
    { tickets: [{}] },
    { tickets: [{ token: '  ' }] },
    { tickets: [{ token: 't', query: 7 }] },
    { tickets: [{ token: 't', expiresAt: 'x' }] },
    { tickets: [{ token: 't', expiresAt: Number.POSITIVE_INFINITY }] },
    { tickets: [{ token: 't', used: 'yes' }] },
    { tickets: [{ token: 't', deviceId: '' }] },
    { tickets: [{ token: 't', deviceId: 7 }] },
  ];
  for (const options of invalidOptions) {
    expectSync(() => createReferenceMemoryProvider(options), 'E_MEMORY_PROVIDER_INVALID');
  }
  const reference = createReferenceMemoryProvider();
  assert.equal(reference.name, 'reference-memory');
  const runtime = createMemoryRuntime({ provider: reference });
  assert.equal(runtime.providerName, 'reference-memory');
  const empty = asEnvelope(await runtime.recall({ query: 'q' }));
  assert.deepEqual(empty.items, []);
  const proposed = await runtime.propose({ text: 'first' });
  assert.deepEqual(proposed, { ok: true, admitted: true, id: 'reference-memory-1', reason: null });
  const proposedAgain = await runtime.propose({ text: 'second', id: null });
  assert.deepEqual(proposedAgain, { ok: true, admitted: true, id: 'reference-memory-2', reason: null });
  const explicitId = await runtime.propose({ text: 'third', id: 'custom-id' });
  assert.deepEqual(explicitId, { ok: true, admitted: true, id: 'custom-id', reason: null });

  const provider = reference as unknown as {
    recall(request: unknown): { items?: unknown[]; skipped?: { code: string } };
    propose(request: unknown): { admitted: boolean };
    describe(): unknown;
    deviceId(): unknown;
    ownerOf(): unknown;
  };
  assert.deepEqual(provider.describe(), { localRecall: false });
  assert.equal(provider.deviceId(), null);
  assert.equal(provider.ownerOf(), null);
  assert.equal(provider.recall(null).skipped?.code, 'E_MEMORY_TICKET_INVALID');
  assert.equal(provider.recall({ scope: 'weird' }).skipped?.code, 'E_MEMORY_TICKET_INVALID');
  assert.equal(provider.recall({ scope: 'local', ticket: null }).skipped?.code, 'E_MEMORY_TICKET_MISSING');
  assert.equal(provider.recall({ scope: 'local', ticket: {} }).skipped?.code, 'E_MEMORY_TICKET_INVALID');
  assert.equal(provider.recall({ scope: 'local', ticket: { token: '' } }).skipped?.code, 'E_MEMORY_TICKET_INVALID');
  assert.equal(provider.recall({ scope: 'local', ticket: { token: 'missing-token' } }).skipped?.code, 'E_MEMORY_TICKET_INVALID');
  assert.deepEqual(provider.recall({ scope: 'remote' }), { items: [] });
  assert.equal(provider.propose(null).admitted, false);
  assert.equal(provider.propose({}).admitted, false);
  assert.equal(provider.propose({ entry: {} }).admitted, false);

  const minimal = createReferenceMemoryProvider({ tickets: [{ token: 't' }], remote: [item('r', 'r')], local: [item('l', 'l')] });
  const minimalRuntime = createMemoryRuntime({ provider: minimal });
  const skippedDisabled = asEnvelope(await minimalRuntime.recall({ query: 'q', ticket: ticketRef('t') }));
  assert.deepEqual(skippedDisabled.local, { status: 'disabled', code: null });
});
