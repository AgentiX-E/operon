import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  SandboxError, SANDBOX_ERRORS,
  SPEND_LEDGER_SCHEMA_VERSION, SPEND_LEDGER_DEFAULTS, SPEND_REVOCATION_MODES,
  SPEND_OPERATION_OUTCOMES, SPEND_OPERATION_STATES, FILE_SPEND_LEDGER_DEFAULTS,
  validateSpendLedgerState, createMemorySpendLedgerStore, createFileSpendLedgerStore,
  createSpendLedger, PERMIT_ERRORS,
} from '../../dist/sandbox/index.js';
import type { SpendLedgerState } from '../../dist/sandbox/index.js';

const BAD = PERMIT_ERRORS.MALFORMED;
const MISMATCH = PERMIT_ERRORS.MISMATCH;
const FORGED = PERMIT_ERRORS.FORGED;
const REPLAY = PERMIT_ERRORS.REPLAY;
const BUDGET = PERMIT_ERRORS.BUDGET;
const REVOKED = SANDBOX_ERRORS.APPROVAL_REVOKED;
const isCode = (code: string) => (error: unknown): boolean => (
  error instanceof SandboxError && error.code === code
);

const T0 = Date.parse('2026-12-27T00:00:00.000Z');

function makeLedger(overrides: Record<string, unknown> = {}) {
  let tick = 0;
  return createSpendLedger({ now: () => T0 + tick++ * 1_000, ...overrides } as never);
}

test('spend ledger validates options, registers capabilities idempotently and enforces the capability cap', () => {
  assert.equal(SPEND_LEDGER_SCHEMA_VERSION, 2);
  assert.deepEqual(SPEND_LEDGER_DEFAULTS, { maxCapabilities: 1024, maxOperations: 4096 });
  assert.deepEqual(SPEND_REVOCATION_MODES, ['direct', 'cascade']);
  assert.deepEqual(SPEND_OPERATION_OUTCOMES, ['executed', 'indeterminate', 'not-entered']);
  assert.deepEqual(SPEND_OPERATION_STATES, ['reserved', 'executed', 'indeterminate', 'not-entered']);
  assert.deepEqual(FILE_SPEND_LEDGER_DEFAULTS, { lockStaleMs: 30_000, lockTimeoutMs: 2_000 });

  for (const options of [null, [], 5, 'x'] as unknown[]) {
    assert.throws(() => createSpendLedger(options as never), isCode(BAD));
  }
  assert.throws(() => createSpendLedger({ store: null } as never), isCode(BAD));
  assert.throws(() => createSpendLedger({ store: {} } as never), isCode(BAD));
  assert.throws(() => createSpendLedger({ now: 5 } as never), isCode(BAD));
  for (const now of [() => Number.NaN, () => 'x'] as Array<() => unknown>) {
    const ledger = createSpendLedger({ now: now as never });
    ledger.register({ capabilityId: 'cap_a', total: 1 });
    assert.throws(() => ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op', amount: 1 }), isCode(BAD));
  }
  for (const bad of [0, -1, 1.5, '10', null]) {
    assert.throws(() => createSpendLedger({ maxCapabilities: bad } as never), isCode(BAD));
    assert.throws(() => createSpendLedger({ maxOperations: bad } as never), isCode(BAD));
  }

  const ledger = makeLedger();
  for (const bad of [
    null, [], 'x',
    { capabilityId: 7, total: 10 }, { capabilityId: '7bad', total: 10 }, { capabilityId: '', total: 10 },
    { capabilityId: 'cap_a', total: 0 }, { capabilityId: 'cap_a', total: -1 },
    { capabilityId: 'cap_a', total: 1.5 }, { capabilityId: 'cap_a', total: '10' },
    { capabilityId: 'cap_a', total: 10, parentId: 5 },
    { capabilityId: 'cap_a', total: 10, parentId: '7bad' },
  ]) {
    assert.throws(() => ledger.register(bad as never), isCode(BAD), JSON.stringify(bad));
  }

  const view = ledger.register({ capabilityId: 'cap_root', total: 100 });
  assert.equal(Object.isFrozen(view), true);
  const state = ledger.state();
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.capabilities.cap_root?.total, 100);
  state.capabilities.cap_root!.total = 1;
  assert.equal(ledger.state().capabilities.cap_root?.total, 100);
  assert.deepEqual(view, {
    capabilityId: 'cap_root', total: 100, consumed: 0, reserved: 0, allocated: 0,
    remaining: 100, parentId: null, revocationMode: 'direct', revoked: null,
  });
  const digest = ledger.digest();
  assert.equal(ledger.register({ capabilityId: 'cap_root', total: 100, parentId: null }).remaining, 100);
  assert.equal(ledger.digest(), digest);
  assert.throws(() => ledger.register({ capabilityId: 'cap_root', total: 101 }), isCode(MISMATCH));
  assert.throws(() => ledger.register({ capabilityId: 'cap_root', total: 100, parentId: 'cap_other' }),
    isCode(MISMATCH));

  assert.throws(() => ledger.register({ capabilityId: 'cap_orphan', total: 10, parentId: 'cap_missing' }),
    isCode(MISMATCH));
  const child = ledger.register({ capabilityId: 'cap_child', total: 40, parentId: 'cap_root' });
  assert.equal(child.parentId, 'cap_root');
  assert.equal(child.remaining, 40);
  assert.deepEqual(ledger.capability('cap_root'), {
    capabilityId: 'cap_root', total: 100, consumed: 0, reserved: 0, allocated: 40,
    remaining: 60, parentId: null, revocationMode: 'direct', revoked: null,
  });
  assert.throws(() => ledger.register({ capabilityId: 'cap_big', total: 61, parentId: 'cap_root' }),
    isCode(BUDGET));

  const capped = makeLedger({ maxCapabilities: 1 });
  capped.register({ capabilityId: 'cap_one', total: 10 });
  assert.throws(() => capped.register({ capabilityId: 'cap_two', total: 10 }), isCode(BUDGET));

  assert.equal(ledger.capability('cap_unknown'), null);
  assert.throws(() => ledger.capability('7bad'), isCode(BAD));
  assert.equal(ledger.operation('cap_unknown', 'op'), null);
  assert.equal(ledger.operation('cap_root', 'op_missing'), null);
  assert.throws(() => ledger.operation('7bad', 'op'), isCode(BAD));
  assert.throws(() => ledger.operation('cap_root', 'bad key'), isCode(BAD));
});

test('spend ledger reserves, fences with a token, commits outcomes and keeps replay tombstones', () => {
  const ledger = makeLedger();
  ledger.register({ capabilityId: 'cap_a', total: 100 });
  for (const bad of [
    null, [],
    { capabilityId: 'cap_a', operationKey: 'op_1', amount: 0 },
    { capabilityId: 'cap_a', operationKey: 'op_1', amount: -5 },
    { capabilityId: 'cap_a', operationKey: 'op_1', amount: 1.5 },
    { capabilityId: 'cap_a', operationKey: '', amount: 1 },
    { capabilityId: 'cap_a', operationKey: 'bad key', amount: 1 },
    { capabilityId: 'cap_a', operationKey: 'k'.repeat(129), amount: 1 },
    { capabilityId: '7bad', operationKey: 'op_1', amount: 1 },
  ]) {
    assert.throws(() => ledger.reserve(bad as never), isCode(BAD), JSON.stringify(bad));
  }
  assert.throws(() => ledger.reserve({ capabilityId: 'cap_missing', operationKey: 'op', amount: 1 }),
    isCode(MISMATCH));

  const first = ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op_1', amount: 30 });
  assert.equal(Object.isFrozen(first), true);
  assert.equal(first.remaining, 70);
  assert.match(first.token, /^[A-Za-z0-9_-]{16,}$/);
  assert.deepEqual(ledger.capability('cap_a'), {
    capabilityId: 'cap_a', total: 100, consumed: 0, reserved: 30, allocated: 0,
    remaining: 70, parentId: null, revocationMode: 'direct', revoked: null,
  });
  assert.equal(ledger.operation('cap_a', 'op_1')?.state, 'reserved');
  assert.equal(ledger.operation('cap_a', 'op_1')?.committedAt, null);
  assert.throws(() => ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op_1', amount: 1 }),
    isCode(REPLAY));
  assert.throws(() => ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op_2', amount: 71 }),
    isCode(BUDGET));

  for (const bad of [
    { capabilityId: 'cap_a', operationKey: 'op_1', token: first.token, outcome: 'done' },
    { capabilityId: 'cap_a', operationKey: 'op_1', token: 'short', outcome: 'executed' },
    { capabilityId: 'cap_a', operationKey: 'op_1', token: 'bad token value', outcome: 'executed' },
    { capabilityId: 'cap_a', operationKey: 'op_1', token: 5, outcome: 'executed' },
  ]) {
    assert.throws(() => ledger.commit(bad as never), isCode(BAD), JSON.stringify(bad));
  }
  assert.throws(() => ledger.commit(null as never), isCode(BAD));
  assert.throws(() => ledger.commit({
    capabilityId: 'cap_missing', operationKey: 'op_1', token: first.token, outcome: 'executed',
  }), isCode(MISMATCH));
  assert.throws(() => ledger.commit({
    capabilityId: 'cap_a', operationKey: 'op_missing', token: first.token, outcome: 'executed',
  }), isCode(MISMATCH));
  assert.throws(() => ledger.commit({
    capabilityId: 'cap_a', operationKey: 'op_1', token: 'A'.repeat(24), outcome: 'executed',
  }), isCode(FORGED));

  const released = ledger.commit({
    capabilityId: 'cap_a', operationKey: 'op_1', token: first.token, outcome: 'not-entered',
  });
  assert.equal(released.state, 'not-entered');
  assert.equal(released.committedAt, '2026-12-27T00:00:01.000Z');
  assert.equal(Object.isFrozen(released), true);
  assert.equal(ledger.capability('cap_a')?.remaining, 100);
  assert.throws(() => ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op_1', amount: 1 }),
    isCode(REPLAY));
  assert.throws(() => ledger.commit({
    capabilityId: 'cap_a', operationKey: 'op_1', token: first.token, outcome: 'executed',
  }), isCode(REPLAY));

  const second = ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op_2', amount: 40 });
  ledger.commit({ capabilityId: 'cap_a', operationKey: 'op_2', token: second.token, outcome: 'executed' });
  assert.deepEqual(ledger.capability('cap_a'), {
    capabilityId: 'cap_a', total: 100, consumed: 40, reserved: 0, allocated: 0,
    remaining: 60, parentId: null, revocationMode: 'direct', revoked: null,
  });
  const op2 = ledger.operation('cap_a', 'op_2');
  assert.equal(op2?.state, 'executed');
  assert.equal(op2?.amount, 40);

  const third = ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op_3', amount: 20 });
  ledger.commit({ capabilityId: 'cap_a', operationKey: 'op_3', token: third.token, outcome: 'indeterminate' });
  assert.deepEqual(ledger.capability('cap_a'), {
    capabilityId: 'cap_a', total: 100, consumed: 60, reserved: 0, allocated: 0,
    remaining: 40, parentId: null, revocationMode: 'direct', revoked: null,
  });
  assert.equal(ledger.operation('cap_a', 'op_3')?.state, 'indeterminate');

  const limited = makeLedger({ maxOperations: 1 });
  limited.register({ capabilityId: 'cap_a', total: 10 });
  limited.reserve({ capabilityId: 'cap_a', operationKey: 'op_1', amount: 1 });
  assert.throws(() => limited.reserve({ capabilityId: 'cap_a', operationKey: 'op_2', amount: 1 }),
    isCode(BUDGET));

  const proto = makeLedger();
  proto.register({ capabilityId: 'cap_proto', total: 10 });
  const reserved = proto.reserve({ capabilityId: 'cap_proto', operationKey: '__proto__', amount: 1 });
  assert.equal(proto.operation('cap_proto', '__proto__')?.state, 'reserved');
  assert.equal(Object.getPrototypeOf(proto.operation('cap_proto', '__proto__')), Object.prototype);
  proto.commit({
    capabilityId: 'cap_proto', operationKey: '__proto__', token: reserved.token, outcome: 'executed',
  });
  assert.equal(proto.operation('cap_proto', '__proto__')?.state, 'executed');
  assert.equal(proto.capability('cap_proto')?.consumed, 1);

  const protoCap = makeLedger();
  assert.equal(protoCap.register({ capabilityId: '__proto__', total: 10 }).total, 10);
  assert.equal(protoCap.capability('toString'), null);
  const protoCapReservation = protoCap.reserve({ capabilityId: '__proto__', operationKey: '__proto__', amount: 4 });
  protoCap.commit({
    capabilityId: '__proto__', operationKey: '__proto__', token: protoCapReservation.token, outcome: 'executed',
  });
  assert.equal(protoCap.capability('__proto__')?.consumed, 4);
  assert.equal(protoCap.operation('__proto__', '__proto__')?.state, 'executed');

  const wallClock = createSpendLedger();
  wallClock.register({ capabilityId: 'cap_wall', total: 5 });
  const wallReservation = wallClock.reserve({ capabilityId: 'cap_wall', operationKey: 'op_wall', amount: 5 });
  const wallOp = wallClock.operation('cap_wall', 'op_wall');
  assert.equal(Number.isNaN(Date.parse(wallOp?.createdAt ?? '')), false);
  wallClock.commit({
    capabilityId: 'cap_wall', operationKey: 'op_wall', token: wallReservation.token, outcome: 'executed',
  });
  assert.equal(wallClock.capability('cap_wall')?.remaining, 0);
});

test('spend ledger revokes direct and cascade lineages and transfers parent budget to children', () => {
  const ledger = makeLedger();
  ledger.register({ capabilityId: 'cap_root', total: 100 });
  ledger.register({ capabilityId: 'cap_mid', total: 60, parentId: 'cap_root' });
  ledger.register({ capabilityId: 'cap_leaf', total: 30, parentId: 'cap_mid' });
  ledger.register({ capabilityId: 'cap_sibling', total: 40, parentId: 'cap_root' });

  assert.throws(() => ledger.revoke(null as never), isCode(BAD));
  assert.throws(() => ledger.revoke({ capabilityId: '7bad', mode: 'direct' }), isCode(BAD));
  assert.throws(() => ledger.revoke({ capabilityId: 'cap_root', mode: 'partial' } as never), isCode(BAD));
  assert.throws(() => ledger.revoke({ capabilityId: 'cap_root', mode: null } as never), isCode(BAD));
  assert.throws(() => ledger.revoke({ capabilityId: 'cap_missing', mode: 'direct' }), isCode(MISMATCH));

  const directMid = ledger.revoke({ capabilityId: 'cap_mid', mode: 'direct' });
  assert.equal(directMid.revoked, 'direct');
  assert.equal(Object.isFrozen(directMid), true);
  const digest = ledger.digest();
  assert.equal(ledger.revoke({ capabilityId: 'cap_mid', mode: 'direct' }).revoked, 'direct');
  assert.equal(ledger.digest(), digest);
  assert.throws(() => ledger.revoke({ capabilityId: 'cap_mid', mode: 'cascade' }), isCode(MISMATCH));

  assert.throws(() => ledger.reserve({ capabilityId: 'cap_mid', operationKey: 'op_mid', amount: 1 }),
    isCode(REVOKED));
  assert.throws(() => ledger.register({ capabilityId: 'cap_child', total: 1, parentId: 'cap_mid' }),
    isCode(REVOKED));
  // A direct revocation does not withdraw authority already delegated to a child.
  const leafReservation = ledger.reserve({ capabilityId: 'cap_leaf', operationKey: 'op_leaf', amount: 5 });
  ledger.commit({
    capabilityId: 'cap_leaf', operationKey: 'op_leaf', token: leafReservation.token, outcome: 'executed',
  });
  assert.equal(ledger.capability('cap_leaf')?.consumed, 5);
  assert.equal(ledger.capability('cap_leaf')?.remaining, 25);

  // A direct ancestor does not block a descendant; only a cascade ancestor does.
  const other = makeLedger();
  other.register({ capabilityId: 'cap_root', total: 100 });
  other.register({ capabilityId: 'cap_mid', total: 50, parentId: 'cap_root' });
  other.register({ capabilityId: 'cap_leaf', total: 20, parentId: 'cap_mid' });
  other.revoke({ capabilityId: 'cap_root', mode: 'direct' });
  assert.throws(() => other.reserve({ capabilityId: 'cap_root', operationKey: 'op_root', amount: 1 }),
    isCode(REVOKED));
  assert.throws(() => other.register({ capabilityId: 'cap_extra', total: 1, parentId: 'cap_root' }),
    isCode(REVOKED));
  const delegated = other.reserve({ capabilityId: 'cap_leaf', operationKey: 'op_leaf', amount: 1 });
  assert.equal(delegated.amount, 1);

  const cascading = makeLedger();
  cascading.register({ capabilityId: 'cap_root', total: 100, revocationMode: 'cascade' });
  cascading.register({ capabilityId: 'cap_mid', total: 50, parentId: 'cap_root' });
  cascading.register({ capabilityId: 'cap_leaf', total: 20, parentId: 'cap_mid' });
  cascading.register({ capabilityId: 'cap_other', total: 10, parentId: 'cap_root' });
  cascading.revoke({ capabilityId: 'cap_root', mode: 'cascade' });
  assert.throws(() => cascading.reserve({ capabilityId: 'cap_root', operationKey: 'op_1', amount: 1 }),
    isCode(REVOKED));
  assert.throws(() => cascading.reserve({ capabilityId: 'cap_mid', operationKey: 'op_1', amount: 1 }),
    isCode(REVOKED));
  assert.throws(() => cascading.reserve({ capabilityId: 'cap_leaf', operationKey: 'op_1', amount: 1 }),
    isCode(REVOKED));
  assert.throws(() => cascading.reserve({ capabilityId: 'cap_other', operationKey: 'op_1', amount: 1 }),
    isCode(REVOKED));
  assert.throws(() => cascading.register({ capabilityId: 'cap_new', total: 1, parentId: 'cap_mid' }),
    isCode(REVOKED));
  // The cascade revocation never rewrites a descendant's own mode.
  assert.equal(cascading.capability('cap_leaf')?.revoked, null);
  assert.equal(cascading.revoke({ capabilityId: 'cap_leaf', mode: 'direct' }).revoked, 'direct');

  // A capability declares its revocation mode at registration and can only be
  // revoked with that signed policy; re-registration must repeat the policy.
  const declared = makeLedger();
  const cascadeCap = declared.register({ capabilityId: 'cap_policy', total: 10, revocationMode: 'cascade' });
  assert.equal(cascadeCap.revocationMode, 'cascade');
  assert.equal(cascadeCap.revoked, null);
  assert.throws(() => declared.register({ capabilityId: 'cap_policy', total: 10 }), isCode(MISMATCH));
  assert.throws(() => declared.register({ capabilityId: 'cap_policy', total: 10, revocationMode: 'direct' }),
    isCode(MISMATCH));
  assert.equal(declared.register({ capabilityId: 'cap_policy', total: 10, revocationMode: 'cascade' })
    .revocationMode, 'cascade');
  assert.throws(() => declared.revoke({ capabilityId: 'cap_policy', mode: 'direct' }), isCode(MISMATCH));
  assert.equal(declared.capability('cap_policy')?.revoked, null);
  assert.equal(declared.revoke({ capabilityId: 'cap_policy', mode: 'cascade' }).revoked, 'cascade');
  assert.equal(declared.revoke({ capabilityId: 'cap_policy', mode: 'cascade' }).revoked, 'cascade');
  assert.throws(() => declared.register({ capabilityId: 'cap_badmode', total: 10, revocationMode: 'partial' as never }),
    isCode(BAD));
});

test('spend ledger reconciles reserved and indeterminate operations idempotently', () => {
  const ledger = makeLedger();
  ledger.register({ capabilityId: 'cap_a', total: 100 });

  for (const bad of [
    null,
    { capabilityId: '7bad', operationKey: 'op', outcome: 'executed' },
    { capabilityId: 'cap_a', operationKey: 'bad key', outcome: 'executed' },
    { capabilityId: 'cap_a', operationKey: 'op', outcome: 'reserved' },
    { capabilityId: 'cap_a', operationKey: 'op', outcome: null },
  ]) {
    assert.throws(() => ledger.reconcile(bad as never), isCode(BAD), JSON.stringify(bad));
  }
  assert.throws(() => ledger.reconcile({
    capabilityId: 'cap_missing', operationKey: 'op', outcome: 'executed',
  }), isCode(MISMATCH));
  assert.throws(() => ledger.reconcile({
    capabilityId: 'cap_a', operationKey: 'op_missing', outcome: 'executed',
  }), isCode(MISMATCH));

  const r1 = ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op_1', amount: 10 });
  ledger.commit({ capabilityId: 'cap_a', operationKey: 'op_1', token: r1.token, outcome: 'executed' });
  assert.equal(ledger.reconcile({ capabilityId: 'cap_a', operationKey: 'op_1', outcome: 'executed' })
    .state, 'executed');
  assert.throws(() => ledger.reconcile({
    capabilityId: 'cap_a', operationKey: 'op_1', outcome: 'not-entered',
  }), isCode(REPLAY));

  const r2 = ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op_2', amount: 20 });
  const reconciledExecuted = ledger.reconcile({
    capabilityId: 'cap_a', operationKey: 'op_2', outcome: 'executed',
  });
  assert.equal(reconciledExecuted.state, 'executed');
  assert.equal(reconciledExecuted.committedAt, '2026-12-27T00:00:03.000Z');
  assert.equal(ledger.capability('cap_a')?.reserved, 0);
  assert.equal(ledger.capability('cap_a')?.consumed, 30);
  const digest = ledger.digest();
  assert.equal(ledger.reconcile({ capabilityId: 'cap_a', operationKey: 'op_2', outcome: 'executed' })
    .state, 'executed');
  assert.equal(ledger.digest(), digest);
  assert.throws(() => ledger.commit({
    capabilityId: 'cap_a', operationKey: 'op_2', token: r2.token, outcome: 'executed',
  }), isCode(REPLAY));
  assert.throws(() => ledger.reconcile({
    capabilityId: 'cap_a', operationKey: 'op_2', outcome: 'indeterminate',
  }), isCode(REPLAY));

  const r3 = ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op_3', amount: 15 });
  const reconciledReleased = ledger.reconcile({
    capabilityId: 'cap_a', operationKey: 'op_3', outcome: 'not-entered',
  });
  assert.equal(reconciledReleased.state, 'not-entered');
  assert.equal(r3.amount, 15);
  assert.equal(ledger.capability('cap_a')?.consumed, 30);
  assert.equal(ledger.capability('cap_a')?.reserved, 0);
  assert.equal(ledger.reconcile({ capabilityId: 'cap_a', operationKey: 'op_3', outcome: 'not-entered' })
    .state, 'not-entered');
  assert.throws(() => ledger.reconcile({
    capabilityId: 'cap_a', operationKey: 'op_3', outcome: 'executed',
  }), isCode(REPLAY));

  const r4 = ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op_4', amount: 25 });
  ledger.commit({ capabilityId: 'cap_a', operationKey: 'op_4', token: r4.token, outcome: 'indeterminate' });
  assert.equal(ledger.capability('cap_a')?.consumed, 55);
  assert.equal(ledger.reconcile({ capabilityId: 'cap_a', operationKey: 'op_4', outcome: 'indeterminate' })
    .state, 'indeterminate');
  assert.equal(ledger.reconcile({ capabilityId: 'cap_a', operationKey: 'op_4', outcome: 'executed' })
    .state, 'executed');
  assert.equal(ledger.capability('cap_a')?.consumed, 55);
  assert.throws(() => ledger.reconcile({
    capabilityId: 'cap_a', operationKey: 'op_4', outcome: 'not-entered',
  }), isCode(REPLAY));

  const r5 = ledger.reserve({ capabilityId: 'cap_a', operationKey: 'op_5', amount: 30 });
  ledger.commit({ capabilityId: 'cap_a', operationKey: 'op_5', token: r5.token, outcome: 'indeterminate' });
  assert.equal(ledger.capability('cap_a')?.consumed, 85);
  const restored = ledger.reconcile({
    capabilityId: 'cap_a', operationKey: 'op_5', outcome: 'not-entered',
  });
  assert.equal(restored.state, 'not-entered');
  assert.equal(ledger.capability('cap_a')?.consumed, 55);
  assert.equal(ledger.capability('cap_a')?.remaining, 45);
});

type ValidFixture = {
  readonly state: SpendLedgerState;
};

function validFixture(): ValidFixture {
  const store = createMemorySpendLedgerStore();
  const ledger = createSpendLedger({ store, now: () => T0 });
  ledger.register({ capabilityId: 'cap_root', total: 100 });
  ledger.register({ capabilityId: 'cap_child', total: 40, parentId: 'cap_root' });
  const a = ledger.reserve({ capabilityId: 'cap_root', operationKey: 'op_done', amount: 10 });
  ledger.commit({ capabilityId: 'cap_root', operationKey: 'op_done', token: a.token, outcome: 'executed' });
  ledger.reserve({ capabilityId: 'cap_root', operationKey: 'op_held', amount: 5 });
  const c = ledger.reserve({ capabilityId: 'cap_child', operationKey: 'op_child', amount: 7 });
  ledger.commit({ capabilityId: 'cap_child', operationKey: 'op_child', token: c.token, outcome: 'indeterminate' });
  return { state: store.read() };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

test('spend ledger state validation rejects every malformed or inconsistent field', () => {
  const fixture = validFixture();
  const valid = validateSpendLedgerState(fixture.state);
  assert.equal(valid.schemaVersion, SPEND_LEDGER_SCHEMA_VERSION);
  assert.equal(valid.capabilities.cap_root?.allocated, 40);
  assert.equal(valid.capabilities.cap_root?.consumed, 10);
  assert.equal(valid.capabilities.cap_root?.reserved, 5);
  assert.equal(valid.operations.cap_root?.op_done?.state, 'executed');

  for (const bad of [
    null, [], 'x', 5,
    { ...clone(fixture.state), schemaVersion: 3 },
    { ...clone(fixture.state), capabilities: [] },
    { ...clone(fixture.state), operations: null },
  ]) {
    assert.throws(() => validateSpendLedgerState(bad), isCode(BAD), JSON.stringify(bad));
  }

  const mutate = (label: string, fn: (state: SpendLedgerState) => void): void => {
    const state = clone(fixture.state);
    fn(state);
    assert.throws(() => validateSpendLedgerState(state), isCode(BAD), label);
  };

  mutate('bad capability id key', (s) => {
    s.capabilities['7bad'] = { ...s.capabilities.cap_child!, total: 1, allocated: 0, parentId: null };
  });
  mutate('capability not an object', (s) => { (s.capabilities as Record<string, unknown>).cap_child = 5; });
  mutate('capability null', (s) => { (s.capabilities as Record<string, unknown>).cap_child = null; });
  mutate('total zero', (s) => { s.capabilities.cap_child!.total = 0; });
  mutate('consumed negative', (s) => { s.capabilities.cap_child!.consumed = -1; });
  mutate('reserved string', (s) => { (s.capabilities.cap_child as unknown as Record<string, unknown>).reserved = '1'; });
  mutate('allocated fraction', (s) => { s.capabilities.cap_child!.allocated = 0.5; });
  mutate('counters exceed total', (s) => { s.capabilities.cap_child!.consumed = 41; });
  mutate('counters overflow safe integer', (s) => {
    s.capabilities.cap_root = {
      total: Number.MAX_SAFE_INTEGER, consumed: Number.MAX_SAFE_INTEGER, reserved: 1, allocated: 0,
      parentId: null, revocationMode: 'direct', revoked: null,
    };
    s.operations = { cap_root: s.operations.cap_root! };
    delete s.capabilities.cap_child;
  });
  mutate('parent id number', (s) => {
    (s.capabilities.cap_child as unknown as Record<string, unknown>).parentId = 5;
  });
  mutate('parent id invalid string', (s) => { s.capabilities.cap_child!.parentId = '7bad'; });
  mutate('parent id missing', (s) => { s.capabilities.cap_child!.parentId = 'cap_ghost'; });
  mutate('lineage cycle', (s) => {
    s.capabilities.cap_root!.parentId = 'cap_child';
  });
  mutate('revocationMode missing', (s) => {
    delete (s.capabilities.cap_child as unknown as Record<string, unknown>).revocationMode;
  });
  mutate('revocationMode invalid', (s) => {
    (s.capabilities.cap_child as unknown as Record<string, unknown>).revocationMode = 'partial';
  });
  mutate('revoked disagrees with declared mode', (s) => {
    s.capabilities.cap_child!.revoked = 'cascade';
  });
  mutate('revoked number', (s) => {
    (s.capabilities.cap_child as unknown as Record<string, unknown>).revoked = 5;
  });
  mutate('revoked unknown string', (s) => {
    (s.capabilities.cap_child as unknown as Record<string, unknown>).revoked = 'partial';
  });
  mutate('allocated mismatch', (s) => { s.capabilities.cap_root!.allocated = 41; });

  mutate('operations unknown capability', (s) => {
    s.operations.cap_ghost = { op_x: { ...s.operations.cap_child!.op_child! } };
  });
  mutate('operation bucket null', (s) => {
    (s.operations as Record<string, unknown>).cap_child = null;
  });
  mutate('operation key invalid', (s) => {
    s.operations.cap_child!['bad key'] = s.operations.cap_child!.op_child!;
  });
  mutate('operation not object', (s) => {
    (s.operations.cap_child as Record<string, unknown>).op_child = 5;
  });
  mutate('operation amount zero', (s) => { s.operations.cap_child!.op_child!.amount = 0; });
  mutate('operation state invalid', (s) => {
    (s.operations.cap_child!.op_child as unknown as Record<string, unknown>).state = 'open';
  });
  mutate('operation token digest invalid', (s) => { s.operations.cap_child!.op_child!.tokenDigest = 'xyz'; });
  mutate('operation createdAt invalid', (s) => { s.operations.cap_child!.op_child!.createdAt = 'not-a-date'; });
  mutate('operation committedAt invalid date', (s) => {
    s.operations.cap_child!.op_child!.committedAt = 'not-a-date';
  });
  mutate('reserved operation with committedAt', (s) => {
    s.operations.cap_root!.op_held!.committedAt = '2026-12-27T00:00:00.000Z';
  });
  mutate('terminal operation without committedAt', (s) => {
    s.operations.cap_child!.op_child!.committedAt = null;
  });
  mutate('reserved sum mismatch', (s) => { s.operations.cap_root!.op_held!.amount = 6; });
  mutate('consumed sum mismatch', (s) => { s.operations.cap_root!.op_done!.amount = 11; });
  mutate('empty operation bucket', (s) => { s.operations.cap_child = {}; });
  mutate('counters without operations', (s) => {
    delete s.operations.cap_root;
  });
  mutate('consumed without operations', (s) => {
    s.capabilities.cap_child!.consumed = 1;
    delete s.operations.cap_child;
  });
  mutate('reserved without operations', (s) => {
    s.capabilities.cap_child!.reserved = 1;
    delete s.operations.cap_child;
  });
});

test('spend ledger memory store clones state and validates initial state', () => {
  const fixture = validFixture();
  const store = createMemorySpendLedgerStore(fixture.state);
  const read = store.read();
  read.capabilities.cap_root!.total = 1;
  assert.equal(store.read().capabilities.cap_root?.total, 100);
  const updated = store.update((state) => {
    state.capabilities.cap_root!.revoked = 'direct';
    return state;
  });
  updated.capabilities.cap_root!.revoked = null;
  assert.equal(store.read().capabilities.cap_root?.revoked, 'direct');
  assert.throws(() => store.update((state) => ({ ...state, schemaVersion: 9 }) as never), isCode(BAD));
  assert.throws(() => createMemorySpendLedgerStore({ schemaVersion: 9 }), isCode(BAD));
});

test('spend ledger file store persists budget state across reopen and rejects damaged files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-spend-ledger-'));
  try {
    for (const bad of [
      null, [], {}, { path: '' }, { path: 'x', lockFile: '' }, { path: 'x', lockStaleMs: 0 },
      { path: 'x', lockTimeoutMs: -1 }, { path: 'x', now: 5 },
    ]) {
      assert.throws(() => createFileSpendLedgerStore(bad as never), isCode(BAD), JSON.stringify(bad));
    }
    const badClock = createFileSpendLedgerStore({ path: join(dir, 'bad-clock.json'), now: () => Number.NaN });
    assert.throws(() => badClock.update((state) => state), isCode(BAD));
    const path = join(dir, 'spend.json');
    const store = createFileSpendLedgerStore({ path });
    assert.deepEqual(store.read(), {
      schemaVersion: SPEND_LEDGER_SCHEMA_VERSION, capabilities: {}, operations: {},
    });
    const ledger = createSpendLedger({ store, now: () => T0 });
    ledger.register({ capabilityId: 'cap_file', total: 50 });
    const reservation = ledger.reserve({ capabilityId: 'cap_file', operationKey: 'op_file', amount: 20 });
    ledger.commit({
      capabilityId: 'cap_file', operationKey: 'op_file', token: reservation.token, outcome: 'executed',
    });
    const reopened = createSpendLedger({ store: createFileSpendLedgerStore({ path }), now: () => T0 });
    assert.equal(reopened.capability('cap_file')?.consumed, 20);
    assert.equal(reopened.capability('cap_file')?.remaining, 30);
    assert.equal(reopened.operation('cap_file', 'op_file')?.state, 'executed');
    assert.deepEqual(readdirSync(dir), ['spend.json']);

    writeFileSync(path, '{not json');
    assert.throws(() => store.read(), isCode(BAD));
    writeFileSync(path, JSON.stringify({ schemaVersion: 1 }));
    assert.throws(() => store.read(), isCode(BAD));
    assert.equal(existsSync(`${path}.lock`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const DIST_INDEX = new URL('../../dist/sandbox/index.js', import.meta.url).href;

function spawnNode(script: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
  });
}

test('spend ledger file store enforces one budget domain across independent processes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-spend-proc-'));
  try {
    const path = join(dir, 'shared.json');
    const script = join(dir, 'reserve.mjs');
    writeFileSync(script, [
      `import { createFileSpendLedgerStore, createSpendLedger } from ${JSON.stringify(DIST_INDEX)};`,
      'const [ledgerPath, worker] = process.argv.slice(2);',
      'const store = createFileSpendLedgerStore({ path: ledgerPath, lockTimeoutMs: 5000 });',
      'const ledger = createSpendLedger({ store, now: () => Date.parse("2026-12-27T00:00:00.000Z") });',
      'try {',
      '  ledger.register({ capabilityId: "cap_shared", total: 10 });',
      '  const result = ledger.reserve({ capabilityId: "cap_shared", operationKey: `op_${worker}`, amount: 3 });',
      '  ledger.commit({ capabilityId: "cap_shared", operationKey: `op_${worker}`,',
      '    token: result.token, outcome: "executed" });',
      '  console.log(JSON.stringify({ ok: true, remaining: result.remaining }));',
      '} catch (error) {',
      '  console.log(JSON.stringify({ ok: false, code: error && error.code ? error.code : String(error) }));',
      '}',
    ].join('\n'));
    const results = await Promise.all([
      spawnNode(script, [path, '0']),
      spawnNode(script, [path, '1']),
      spawnNode(script, [path, '2']),
      spawnNode(script, [path, '3']),
    ]);
    for (const result of results) assert.equal(result.code, 0, `${result.out} ${result.err}`);
    const parsed = results.map((result) => JSON.parse(result.out) as {
      ok: boolean; code?: string;
    }).sort((left, right) => Number(right.ok) - Number(left.ok));
    assert.deepEqual(parsed.slice(0, 3).map((entry) => entry.ok), [true, true, true]);
    assert.deepEqual(parsed.slice(3).map((entry) => entry.code), [BUDGET]);
    const reopened = createSpendLedger({
      store: createFileSpendLedgerStore({ path }),
      now: () => T0,
    });
    assert.equal(reopened.capability('cap_shared')?.consumed, 9);
    assert.equal(reopened.capability('cap_shared')?.remaining, 1);
    assert.deepEqual(readdirSync(dir).sort(), ['reserve.mjs', 'shared.json']);
    assert.equal(readFileSync(path, 'utf8').includes('tokenDigest'), true);
    assert.equal(readFileSync(path, 'utf8').includes('"token"'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
