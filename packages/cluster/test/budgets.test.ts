import test from 'node:test';
import assert from 'node:assert/strict';
import type { DecisionProposal, DecisionReplicationPort } from '@agentix-e/db-cluster';
import {
  CLUSTER_ERRORS, createCluster, createClusterBudgetPorts, createClusterDecisionLog, problemOf,
  resolveRoute,
} from '../dist/index.js';
import type { Cluster, ClusterBudgetPorts, ClusterResponse } from '../dist/index.js';
import type { PortContext } from '../dist/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createConsensusSpendLedger, createSpendLedger } = __sandbox;

interface EnvelopeBody {
  readonly results: readonly unknown[];
  readonly applied: number;
  readonly degraded: boolean;
  readonly checks: Record<string, unknown>;
  readonly explain: Record<string, unknown>;
}

interface ProblemBody {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
}

const envelopeOf = (response: ClusterResponse): EnvelopeBody =>
  response.body as EnvelopeBody;
const problemOfResponse = (response: ClusterResponse): ProblemBody =>
  response.body as ProblemBody;

function orderedLedger(): ReturnType<typeof createConsensusSpendLedger> {
  const proposals: DecisionProposal[] = [];
  let applied = 0;
  let log: ReturnType<typeof createClusterDecisionLog> | null = null;
  const port: DecisionReplicationPort = {
    async proposeAt(entry) {
      proposals.push(entry);
      const index = proposals.length;
      if (log === null) throw new Error('decision log is not attached');
      log.absorb({ index, data: entry.data });
      applied = index;
      return { index, term: 1 };
    },
    async waitForApplied(index) {
      assert.ok(index <= applied);
    },
    async isLeader() {
      return true;
    },
    async leaderId() {
      return 1;
    },
  };
  log = createClusterDecisionLog({ port, timeoutMs: 1_000 });
  return createConsensusSpendLedger({ log });
}

function clusterOver(ledger: ReturnType<typeof createConsensusSpendLedger>): Cluster {
  return createCluster({
    verify: (token) => {
      if (token === 'admin-token') return { sub: 'admin', scopes: ['admin'] };
      if (token === 'read-token') return { sub: 'reader', scopes: ['read'] };
      if (token === 'audit-token') return { sub: 'auditor', scopes: ['audit'] };
      return null;
    },
    ports: createClusterBudgetPorts({ ledger }),
  });
}

let idempotency = 0;
interface CallOptions {
  readonly token?: string | null;
  readonly body?: unknown;
  readonly idem?: string;
}
async function call(
  cluster: Cluster, method: string, path: string, { token = 'admin-token', body, idem }: CallOptions = {},
): Promise<ClusterResponse> {
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET') {
    idempotency += 1;
    headers['idempotency-key'] = idem ?? `idem-${idempotency}`;
  }
  return cluster.handle({
    method,
    path,
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

const BAD_BODY: readonly unknown[] = [null, [], 'text', 7];
const LEDGER_METHODS = [
  'register', 'revoke', 'reserve', 'commit', 'reconcile', 'capability', 'operation', 'state', 'digest',
] as const;

test('budget routes are frozen, scoped and resolve to the budgets group', () => {
  const expected: ReadonlyArray<readonly [string, string, string, string, string]> = [
    ['GET', '/control/budgets/state', 'budgets.state', 'read', 'sample'],
    ['GET', '/control/budgets/digest', 'budgets.digest', 'read', 'sample'],
    ['POST', '/control/budgets/capabilities', 'budgets.register', 'admin', 'sample'],
    ['GET', '/control/budgets/capabilities/sample', 'budgets.capability', 'read', 'sample'],
    ['POST', '/control/budgets/capabilities/sample/revoke', 'budgets.revoke', 'admin', 'sample'],
    ['POST', '/control/budgets/capabilities/sample/reserve', 'budgets.reserve', 'admin', 'sample'],
    ['GET', '/control/budgets/capabilities/sample/operations/sample', 'budgets.operation', 'read', 'sample'],
    ['POST', '/control/budgets/capabilities/sample/operations/sample/commit', 'budgets.commit', 'admin', 'sample'],
    ['POST', '/control/budgets/capabilities/sample/operations/sample/reconcile', 'budgets.reconcile', 'admin', 'sample'],
  ];
  for (const [method, path, operation, scope] of expected) {
    const resolved = resolveRoute(method, path);
    assert.equal(resolved.route.operation, operation);
    assert.equal(resolved.route.scope, scope);
    assert.equal(resolved.route.idempotent, method !== 'GET');
  }
  const operation = resolveRoute(
    'POST', '/control/budgets/capabilities/cap-a/operations/op-1/commit',
  );
  assert.deepEqual(operation.params, { capabilityId: 'cap-a', operationKey: 'op-1' });
});

test('budget ports validate the ledger seam and closed options at assembly time', () => {
  const ledger = orderedLedger();
  assert.throws(
    () => createClusterBudgetPorts(null as unknown as { ledger: typeof ledger }),
    (error: unknown) => (error as { code?: unknown }).code === CLUSTER_ERRORS.CONFIG,
  );
  assert.throws(
    () => createClusterBudgetPorts([] as unknown as { ledger: typeof ledger }),
    (error: unknown) => (error as { code?: unknown }).code === CLUSTER_ERRORS.CONFIG,
  );
  assert.throws(
    () => createClusterBudgetPorts({ ledger: null } as unknown as { ledger: typeof ledger }),
    (error: unknown) => (error as { code?: unknown }).code === CLUSTER_ERRORS.CONFIG,
  );
  assert.throws(
    () => createClusterBudgetPorts({ ledger, extra: true } as unknown as { ledger: typeof ledger }),
    (error: unknown) => (error as { code?: unknown }).code === CLUSTER_ERRORS.CONFIG,
  );
  for (const method of LEDGER_METHODS) {
    const broken: Record<string, unknown> = { ...ledger };
    delete broken[method];
    assert.throws(
      () => createClusterBudgetPorts({ ledger: broken as unknown as typeof ledger }),
      (error: unknown) => (error as { code?: unknown }).code === CLUSTER_ERRORS.CONFIG,
    );
  }
  const ports = createClusterBudgetPorts({ ledger });
  assert.equal(Object.isFrozen(ports), true);
  assert.equal(Object.isFrozen(ports.budgets), true);
  assert.deepEqual(Object.keys(ports.budgets).sort(), LEDGER_METHODS.slice().sort());
});

test('the budget lifecycle runs through real cluster envelopes and the consensus ledger', async () => {
  const ledger = orderedLedger();
  const cluster = clusterOver(ledger);

  // Authentication and authorization stay at the cluster edge.
  const anonymous = await call(cluster, 'GET', '/control/budgets/digest', { token: null });
  assert.equal(anonymous.status, 401);
  assert.equal(problemOfResponse(anonymous).code, CLUSTER_ERRORS.UNAUTHENTICATED);
  const forged = await call(cluster, 'GET', '/control/budgets/digest', { token: 'nope' });
  assert.equal(forged.status, 401);
  assert.equal(problemOfResponse(forged).code, CLUSTER_ERRORS.TOKEN_INVALID);
  const forbidden = await call(
    cluster, 'POST', '/control/budgets/capabilities', { token: 'read-token', body: { capabilityId: 'x', total: 1 } },
  );
  assert.equal(forbidden.status, 403);
  assert.equal(problemOfResponse(forbidden).code, CLUSTER_ERRORS.FORBIDDEN);
  const auditForbidden = await call(
    cluster, 'POST', '/control/budgets/capabilities', { token: 'audit-token', body: { capabilityId: 'x', total: 1 } },
  );
  assert.equal(auditForbidden.status, 403);

  // An empty ledger has a stable digest and state.
  const emptyDigest = await call(cluster, 'GET', '/control/budgets/digest', { token: 'read-token' });
  assert.equal(emptyDigest.status, 200);
  assert.match(String(envelopeOf(emptyDigest).results[0]), /^[0-9a-f]{64}$/);
  const emptyState = await call(cluster, 'GET', '/control/budgets/state', { token: 'read-token' });
  assert.deepEqual(envelopeOf(emptyState).results[0], {
    schemaVersion: 2, capabilities: {}, operations: {},
  });

  // Register minimal, explicit-null-parent and child capabilities.
  const root = await call(cluster, 'POST', '/control/budgets/capabilities', {
    body: { capabilityId: 'root', total: 20 }, idem: 'register-root',
  });
  assert.equal(root.status, 200);
  assert.deepEqual(envelopeOf(root).results[0], {
    capabilityId: 'root', total: 20, consumed: 0, reserved: 0, allocated: 0, remaining: 20,
    parentId: null, revocationMode: 'direct', revoked: null,
  });
  const replay = await call(cluster, 'POST', '/control/budgets/capabilities', {
    body: { capabilityId: 'root', total: 20 }, idem: 'register-root',
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers['idempotent-replayed'], 'true');
  assert.deepEqual(envelopeOf(replay).results, envelopeOf(root).results);

  const standalone = await call(cluster, 'POST', '/control/budgets/capabilities', {
    body: { capabilityId: 'standalone', total: 3, parentId: null },
  });
  assert.equal(envelopeOf(standalone).results[0] !== null, true);
  const child = await call(cluster, 'POST', '/control/budgets/capabilities', {
    body: { capabilityId: 'child', total: 5, parentId: 'root', revocationMode: 'cascade' },
  });
  assert.equal(child.status, 200);
  assert.deepEqual(envelopeOf(child).results[0], {
    capabilityId: 'child', total: 5, consumed: 0, reserved: 0, allocated: 0, remaining: 5,
    parentId: 'root', revocationMode: 'cascade', revoked: null,
  });

  const rootView = await call(cluster, 'GET', '/control/budgets/capabilities/root');
  assert.equal((envelopeOf(rootView).results[0] as { remaining: number }).remaining, 15);
  const missingCapability = await call(cluster, 'GET', '/control/budgets/capabilities/none');
  assert.deepEqual(envelopeOf(missingCapability).results, [null]);

  // Reserve, inspect and commit an operation.
  const reserved = await call(cluster, 'POST', '/control/budgets/capabilities/child/reserve', {
    body: { operationKey: 'op-1', amount: 2 },
  });
  assert.equal(reserved.status, 200);
  const reservation = envelopeOf(reserved).results[0] as {
    capabilityId: string; operationKey: string; amount: number; token: string; remaining: number;
  };
  assert.equal(reservation.capabilityId, 'child');
  assert.equal(reservation.operationKey, 'op-1');
  assert.equal(reservation.amount, 2);
  assert.equal(reservation.remaining, 3);
  assert.match(reservation.token, /^[A-Za-z0-9_-]{16,128}$/);

  const operation = await call(cluster, 'GET', '/control/budgets/capabilities/child/operations/op-1');
  const operationView = envelopeOf(operation).results[0] as { state: string; amount: number };
  assert.equal(operationView.state, 'reserved');
  assert.equal(operationView.amount, 2);
  const missingOperation = await call(
    cluster, 'GET', '/control/budgets/capabilities/child/operations/none',
  );
  assert.deepEqual(envelopeOf(missingOperation).results, [null]);

  const forgedCommit = await call(
    cluster, 'POST', '/control/budgets/capabilities/child/operations/op-1/commit',
    { body: { token: 'A'.repeat(24), outcome: 'executed' } },
  );
  assert.equal(forgedCommit.status, 403);
  assert.equal(problemOfResponse(forgedCommit).code, 'E_APPROVAL_FORGED');
  const committed = await call(
    cluster, 'POST', '/control/budgets/capabilities/child/operations/op-1/commit',
    { body: { token: reservation.token, outcome: 'executed' } },
  );
  assert.equal(committed.status, 200);
  assert.equal((envelopeOf(committed).results[0] as { state: string }).state, 'executed');
  const replayedCommit = await call(
    cluster, 'POST', '/control/budgets/capabilities/child/operations/op-1/commit',
    { body: { token: reservation.token, outcome: 'executed' } },
  );
  assert.equal(replayedCommit.status, 409);
  assert.equal(problemOfResponse(replayedCommit).code, 'E_APPROVAL_REPLAY');

  // A reserved operation can be reconciled before its token is presented.
  const second = await call(cluster, 'POST', '/control/budgets/capabilities/child/reserve', {
    body: { operationKey: 'op-2', amount: 1 },
  });
  assert.equal(second.status, 200);
  const reconciled = await call(
    cluster, 'POST', '/control/budgets/capabilities/child/operations/op-2/reconcile',
    { body: { outcome: 'not-entered' } },
  );
  assert.equal(reconciled.status, 200);
  assert.equal((envelopeOf(reconciled).results[0] as { state: string }).state, 'not-entered');
  const idempotentReconcile = await call(
    cluster, 'POST', '/control/budgets/capabilities/child/operations/op-2/reconcile',
    { body: { outcome: 'not-entered' } },
  );
  assert.equal((envelopeOf(idempotentReconcile).results[0] as { state: string }).state, 'not-entered');

  // Replay of an operation key and budget exhaustion are named domain refusals.
  const duplicate = await call(cluster, 'POST', '/control/budgets/capabilities/child/reserve', {
    body: { operationKey: 'op-1', amount: 1 },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(problemOfResponse(duplicate).code, 'E_APPROVAL_REPLAY');
  const overspend = await call(cluster, 'POST', '/control/budgets/capabilities/child/reserve', {
    body: { operationKey: 'op-big', amount: 99 },
  });
  assert.equal(overspend.status, 409);
  assert.equal(problemOfResponse(overspend).code, 'E_GATE_BUDGET');

  // Revocation mode is declared at registration and binds every revoke call.
  const wrongMode = await call(cluster, 'POST', '/control/budgets/capabilities/child/revoke', {
    body: { mode: 'direct' },
  });
  assert.equal(wrongMode.status, 403);
  assert.equal(problemOfResponse(wrongMode).code, 'E_APPROVAL_MISMATCH');
  const revoked = await call(cluster, 'POST', '/control/budgets/capabilities/child/revoke', {
    body: { mode: 'cascade' },
  });
  assert.equal(revoked.status, 200);
  assert.equal((envelopeOf(revoked).results[0] as { revoked: string }).revoked, 'cascade');
  const afterRevoke = await call(cluster, 'POST', '/control/budgets/capabilities/child/reserve', {
    body: { operationKey: 'op-3', amount: 1 },
  });
  assert.equal(afterRevoke.status, 403);
  assert.equal(problemOfResponse(afterRevoke).code, 'E_APPROVAL_REVOKED');

  const state = await call(cluster, 'GET', '/control/budgets/state');
  const stateValue = envelopeOf(state).results[0] as {
    capabilities: Record<string, { consumed: number; reserved: number; allocated: number; remaining: number }>;
    operations: Record<string, Record<string, { state: string }>>;
  };
  assert.equal(stateValue.capabilities.child!.consumed, 2);
  assert.equal(stateValue.capabilities.child!.reserved, 0);
  assert.equal(stateValue.capabilities.root!.allocated, 5);
  assert.equal(stateValue.operations.child!['op-2']!.state, 'not-entered');

  // Domain refusals keep their codes across the cluster problem mapping.
  assert.equal(problemOf({ code: 'E_NOT_ORDERED' }).status, 409);
  assert.equal(problemOf({ code: 'E_NOT_ORDERED' }).retryable, true);
  assert.equal(problemOf({ code: 'E_DECISION_TIMEOUT' }).status, 504);
  assert.equal(problemOf({ code: 'E_DECISION_TIMEOUT' }).retryable, false);
  assert.equal(problemOf({ code: 'E_DECISION_UNAVAILABLE' }).status, 503);
  assert.equal(problemOf({ code: 'E_DECISION_UNAVAILABLE' }).retryable, true);
  assert.equal(problemOf({ code: 'E_SANDBOX_CONSENSUS_CONTENDED' }).status, 409);
  assert.equal(problemOf({ code: 'E_SANDBOX_CONSENSUS_CONTENDED' }).retryable, true);
  assert.equal(problemOf({ code: 'E_APPROVAL_REVOKED' }).status, 403);
});

test('budget request bodies and parameters reject malformed or unexpected shapes', async () => {
  const ledger = orderedLedger();
  const ports = createClusterBudgetPorts({ ledger });
  const cluster = clusterOver(ledger);
  const expectInput = (response: ClusterResponse, label: string): void => {
    assert.equal(response.status, 400, label);
    assert.equal(problemOfResponse(response).code, CLUSTER_ERRORS.BUDGET_INPUT, label);
  };

  for (const body of BAD_BODY) {
    expectInput(await call(cluster, 'POST', '/control/budgets/capabilities', { body }), 'register shape');
  }
  expectInput(
    await call(cluster, 'POST', '/control/budgets/capabilities', {
      body: { capabilityId: 'x', total: 1, extra: true },
    }),
    'unknown field',
  );
  expectInput(
    await call(cluster, 'POST', '/control/budgets/capabilities', { body: { capabilityId: 'x' } }),
    'missing total',
  );
  expectInput(
    await call(cluster, 'POST', '/control/budgets/capabilities', { body: { capabilityId: 7, total: 1 } }),
    'capabilityId type',
  );
  expectInput(
    await call(cluster, 'POST', '/control/budgets/capabilities', { body: { capabilityId: 'x', total: '1' } }),
    'total type',
  );
  expectInput(
    await call(cluster, 'POST', '/control/budgets/capabilities', {
      body: { capabilityId: 'x', total: Number.NaN },
    }),
    'total finite',
  );
  expectInput(
    await call(cluster, 'POST', '/control/budgets/capabilities', {
      body: { capabilityId: 'x', total: 1, parentId: 7 },
    }),
    'parent type',
  );
  expectInput(
    await call(cluster, 'POST', '/control/budgets/capabilities', {
      body: { capabilityId: 'x', total: 1, revocationMode: 7 },
    }),
    'revocationMode type',
  );
  expectInput(
    await call(cluster, 'POST', '/control/budgets/capabilities', {
      body: { capabilityId: 'x', total: 1, revocationMode: 'deep' },
    }),
    'revocationMode value',
  );

  for (const bad of [{}, { mode: 'direct', extra: true }, { mode: 7 }, { mode: 'deep' }]) {
    expectInput(
      await call(cluster, 'POST', '/control/budgets/capabilities/x/revoke', { body: bad }),
      'revoke body',
    );
  }
  for (const bad of [
    {}, { operationKey: 'op', amount: 1, extra: true }, { amount: 1 },
    { operationKey: 'op' }, { operationKey: 7, amount: 1 },
    { operationKey: 'op', amount: '1' }, { operationKey: 'op', amount: Number.POSITIVE_INFINITY },
  ]) {
    expectInput(
      await call(cluster, 'POST', '/control/budgets/capabilities/x/reserve', { body: bad }),
      'reserve body',
    );
  }
  for (const bad of [
    {}, { token: 't', outcome: 'executed', extra: true }, { outcome: 'executed' },
    { token: 7, outcome: 'executed' }, { token: 't' }, { token: 't', outcome: 7 },
    { token: 't', outcome: 'maybe' },
  ]) {
    expectInput(
      await call(cluster, 'POST', '/control/budgets/capabilities/x/operations/op/commit', { body: bad }),
      'commit body',
    );
  }
  for (const bad of [{}, { outcome: 'executed', extra: true }, { outcome: 7 }, { outcome: 'maybe' }]) {
    expectInput(
      await call(cluster, 'POST', '/control/budgets/capabilities/x/operations/op/reconcile', { body: bad }),
      'reconcile body',
    );
  }

  expectInput(await call(cluster, 'GET', '/control/budgets/digest?extra=1'), 'query refusal');
  expectInput(
    await call(cluster, 'POST', '/control/budgets/capabilities?extra=1', {
      body: { capabilityId: 'x', total: 1 },
    }),
    'write query refusal',
  );

  // Route parameters arrive from path segments; a direct call with missing or
  // empty names is refused by the same closed-shape rule.
  const handler = ports.budgets.capability!;
  const context = (params: Record<string, string>): PortContext => ({
    route: resolveRoute('GET', '/control/budgets/capabilities/sample').route,
    params,
    query: {},
    body: null,
    headers: {},
    principal: { sub: 't', tenant: null, scopes: ['read'] },
    expectedLsn: null,
    idempotencyKey: null,
  });
  assert.throws(
    () => handler(context({})),
    (error: unknown) => (error as { code?: unknown }).code === CLUSTER_ERRORS.BUDGET_INPUT,
  );
  assert.throws(
    () => handler(context({ capabilityId: '' })),
    (error: unknown) => (error as { code?: unknown }).code === CLUSTER_ERRORS.BUDGET_INPUT,
  );
});

test('budget ports accept a ledger that answers synchronously', () => {
  const calls: string[] = [];
  const ledger = {
    register: (input: unknown) => { calls.push('register'); return input; },
    revoke: (input: unknown) => { calls.push('revoke'); return input; },
    reserve: (input: unknown) => { calls.push('reserve'); return input; },
    commit: (input: unknown) => { calls.push('commit'); return input; },
    reconcile: (input: unknown) => { calls.push('reconcile'); return input; },
    capability: (id: string) => { calls.push(`capability:${id}`); return id; },
    operation: (id: string, key: string) => { calls.push(`operation:${id}/${key}`); return key; },
    state: () => { calls.push('state'); return { empty: true }; },
    digest: () => { calls.push('digest'); return 'digest'; },
  };
  const ports: ClusterBudgetPorts = createClusterBudgetPorts({ ledger });
  const context = (params: Record<string, string>, body: unknown): PortContext => ({
    route: resolveRoute('POST', '/control/budgets/capabilities').route,
    params,
    query: {},
    body,
    headers: {},
    principal: { sub: 't', tenant: null, scopes: ['admin'] },
    expectedLsn: null,
    idempotencyKey: null,
  });
  assert.deepEqual(ports.budgets.register!(context({}, { capabilityId: 'c', total: 2 })), {
    capabilityId: 'c', total: 2,
  });
  assert.deepEqual(
    ports.budgets.revoke!(context({ capabilityId: 'c' }, { mode: 'direct' })),
    { capabilityId: 'c', mode: 'direct' },
  );
  assert.deepEqual(
    ports.budgets.reserve!(context({ capabilityId: 'c' }, { operationKey: 'o', amount: 2 })),
    { capabilityId: 'c', operationKey: 'o', amount: 2 },
  );
  assert.deepEqual(
    ports.budgets.commit!(context(
      { capabilityId: 'c', operationKey: 'o' }, { token: 't', outcome: 'executed' },
    )),
    { capabilityId: 'c', operationKey: 'o', token: 't', outcome: 'executed' },
  );
  assert.deepEqual(
    ports.budgets.reconcile!(context({ capabilityId: 'c', operationKey: 'o' }, { outcome: 'not-entered' })),
    { capabilityId: 'c', operationKey: 'o', outcome: 'not-entered' },
  );
  assert.equal(ports.budgets.capability!(context({ capabilityId: 'c' }, null)), 'c');
  assert.equal(
    ports.budgets.operation!(context({ capabilityId: 'c', operationKey: 'o' }, null)), 'o',
  );
  assert.deepEqual(ports.budgets.state!(context({}, null)), { empty: true });
  assert.equal(ports.budgets.digest!(context({}, null)), 'digest');
  assert.deepEqual(calls, [
    'register', 'revoke', 'reserve', 'commit', 'reconcile',
    'capability:c', 'operation:c/o', 'state', 'digest',
  ]);
});


test('the budget port group runs over the runtime spend ledger without a consensus log', async () => {
  const ledger = createSpendLedger();
  const cluster = createCluster({
    verify: (token) => {
      if (token === 'admin-token') return { sub: 'admin', scopes: ['admin'] };
      if (token === 'read-token') return { sub: 'reader', scopes: ['read'] };
      return null;
    },
    ports: createClusterBudgetPorts({ ledger: ledger as never }),
  });
  const registered = await call(cluster, 'POST', '/control/budgets/capabilities', {
    body: { capabilityId: 'local', total: 9 },
  });
  assert.equal(registered.status, 200);
  assert.deepEqual(envelopeOf(registered).results[0], {
    capabilityId: 'local', total: 9, consumed: 0, reserved: 0, allocated: 0, remaining: 9,
    parentId: null, revocationMode: 'direct', revoked: null,
  });
  const reserved = await call(cluster, 'POST', '/control/budgets/capabilities/local/reserve', {
    body: { operationKey: 'op', amount: 4 },
  });
  const reservation = envelopeOf(reserved).results[0] as { token: string; remaining: number };
  assert.equal(reservation.remaining, 5);
  const committed = await call(cluster, 'POST', '/control/budgets/capabilities/local/operations/op/commit', {
    body: { token: reservation.token, outcome: 'executed' },
  });
  assert.equal((envelopeOf(committed).results[0] as { state: string }).state, 'executed');
  const state = await call(cluster, 'GET', '/control/budgets/state');
  assert.equal((envelopeOf(state).results[0] as { capabilities: { local: { consumed: number } } })
    .capabilities.local.consumed, 4);
  const digest = await call(cluster, 'GET', '/control/budgets/digest');
  assert.match(String(envelopeOf(digest).results[0]), /^[0-9a-f]{64}$/);
});
