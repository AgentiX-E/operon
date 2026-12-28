import test from 'node:test';
import assert from 'node:assert/strict';
import { DecisionRegister, RaftDecisionLog } from '@agentix-e/db-cluster';
import type { DecisionProposal, DecisionReplicationPort } from '@agentix-e/db-cluster';
import {
  CONSENSUS_SPEND_DEFAULTS, CONSENSUS_SPEND_ERRORS, CONSENSUS_SPEND_MAX_ATTEMPTS,
  PERMIT_ERRORS, SandboxError, createConsensusSpendLedger,
} from '../../dist/sandbox/index.js';
import type { ConsensusDecisionLog, ConsensusSpendLedgerOptions } from '../../dist/sandbox/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const isCode = (code: string) => (err: unknown): boolean =>
  err instanceof SandboxError && err.code === code;
const T0 = Date.parse('2026-12-27T00:00:00.000Z');
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * A one-member replicated log whose entries are applied only when flushed.
 *
 * It is the same shape the db-cluster suite uses: proposals queue at positions,
 * `waitForApplied` stays pending until this member has consumed the position,
 * and `flushOne` feeds the real register exactly as an apply loop would. Tests
 * that need two decisions to race hold the queue open until both proposals have
 * landed, then apply them in log order.
 */
class FlushablePort implements DecisionReplicationPort {
  readonly proposals: DecisionProposal[] = [];
  readonly #waiters: Array<{ index: number; resolve: () => void }> = [];
  #applied = 0;
  leader = true;
  readonly #register: DecisionRegister;
  readonly #auto: boolean;

  constructor(register: DecisionRegister, auto: boolean) {
    this.#register = register;
    this.#auto = auto;
  }

  async proposeAt(entry: DecisionProposal): Promise<{ index: number; term: number }> {
    this.proposals.push(entry);
    const index = this.proposals.length;
    if (this.#auto) this.flushOne();
    return { index, term: 1 };
  }

  waitForApplied(index: number): Promise<void> {
    if (this.#auto) {
      while (this.flushOne()) { /* drain */ }
    }
    if (this.#applied >= index) return Promise.resolve();
    return new Promise((resolve) => {
      this.#waiters.push({ index, resolve });
    });
  }

  async isLeader(): Promise<boolean> {
    return this.leader;
  }

  async leaderId(): Promise<number | null> {
    return this.leader ? 1 : null;
  }

  flushOne(): boolean {
    if (this.#applied >= this.proposals.length) return false;
    this.#applied += 1;
    const proposal = this.proposals[this.#applied - 1]!;
    this.#register.absorb({ index: this.#applied, data: proposal.data });
    for (const waiter of [...this.#waiters]) {
      if (waiter.index <= this.#applied) {
        this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
    return true;
  }
}

function logFor(auto = true): { log: ConsensusDecisionLog; port: FlushablePort; register: DecisionRegister } {
  const register = new DecisionRegister();
  const port = new FlushablePort(register, auto);
  const log = new RaftDecisionLog({ port, register, timeoutMs: 2_000 });
  return { log, port, register };
}

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error('condition was not reached');
}

async function drive<T>(promise: Promise<T>, port: FlushablePort): Promise<T> {
  let settled = false;
  let value: T | undefined;
  let failure: unknown;
  promise.then(
    (result) => { settled = true; value = result; },
    (error: unknown) => { settled = true; failure = error; },
  );
  while (!settled) {
    if (!port.flushOne()) await tick();
  }
  if (failure !== undefined) throw failure;
  return value as T;
}

test('consensus spend options are closed and bounded', () => {
  assert.deepEqual(CONSENSUS_SPEND_DEFAULTS, {
    key: 'operon.sandbox.consensus-spend/v1', maxAttempts: 8,
  });
  assert.equal(CONSENSUS_SPEND_MAX_ATTEMPTS, 64);
  assert.deepEqual(CONSENSUS_SPEND_ERRORS, { CONTENDED: 'E_SANDBOX_CONSENSUS_CONTENDED' });
  const { log } = logFor();
  for (const invalid of [null, [], 'x', 5]) {
    assert.throws(() => createConsensusSpendLedger(asValue(invalid)), isCode(PERMIT_ERRORS.MALFORMED));
  }
  assert.throws(() => createConsensusSpendLedger(asValue({})), isCode(PERMIT_ERRORS.MALFORMED));
  assert.throws(() => createConsensusSpendLedger(asValue({ log: null })), isCode(PERMIT_ERRORS.MALFORMED));
  assert.throws(() => createConsensusSpendLedger(asValue({ log: {} })), isCode(PERMIT_ERRORS.MALFORMED));
  assert.throws(() => createConsensusSpendLedger(asValue({ log: { read() {} } })), isCode(PERMIT_ERRORS.MALFORMED));
  for (const key of ['', '   ', 'k'.repeat(257), 5, null]) {
    assert.throws(() => createConsensusSpendLedger(asValue({ log, key })), isCode(PERMIT_ERRORS.MALFORMED));
  }
  for (const maxAttempts of [0, 1.5, 65, '8']) {
    assert.throws(() => createConsensusSpendLedger(asValue({ log, maxAttempts })), isCode(PERMIT_ERRORS.MALFORMED));
  }
  assert.throws(() => createConsensusSpendLedger(asValue({ log, now: 5 })), isCode(PERMIT_ERRORS.MALFORMED));
  for (const maxCapabilities of [0, 1.5, '8']) {
    assert.throws(() => createConsensusSpendLedger(asValue({ log, maxCapabilities })), isCode(PERMIT_ERRORS.MALFORMED));
  }
  for (const maxOperations of [0, 1.5, '8']) {
    assert.throws(() => createConsensusSpendLedger(asValue({ log, maxOperations })), isCode(PERMIT_ERRORS.MALFORMED));
  }
  const options: ConsensusSpendLedgerOptions = { log };
  assert.equal(Object.isFrozen(createConsensusSpendLedger(options)), true);
});

test('the consensus ledger orders every spend transition and reads through the log', async () => {
  const { log, port } = logFor();
  const ledger = createConsensusSpendLedger({
    log, key: 'budget:cluster', now: () => T0, maxCapabilities: 32, maxOperations: 64,
  });
  assert.deepEqual(await ledger.state(), { schemaVersion: 2, capabilities: {}, operations: {} });
  assert.equal(await ledger.capability('cap_missing'), null);
  assert.equal(await ledger.operation('cap_missing', 'op_missing'), null);

  const registered = await ledger.register({
    capabilityId: 'cap_parent', total: 10, revocationMode: 'cascade',
  });
  assert.equal(registered.remaining, 10);
  const writes = port.proposals.length;
  // A duplicate registration is idempotent: it reads but orders no write.
  const repeated = await ledger.register({
    capabilityId: 'cap_parent', total: 10, revocationMode: 'cascade',
  });
  assert.equal(repeated.remaining, 10);
  assert.equal(port.proposals.length, writes + 1);
  await assert.rejects(
    ledger.register({ capabilityId: 'cap_parent', total: 11 }),
    isCode(PERMIT_ERRORS.MISMATCH),
  );

  const child = await ledger.register({ capabilityId: 'cap_child', total: 3, parentId: 'cap_parent' });
  assert.equal(child.remaining, 3);
  assert.equal((await ledger.capability('cap_parent'))?.allocated, 3);

  const reserved = await ledger.reserve({ capabilityId: 'cap_parent', operationKey: 'op_1', amount: 4 });
  assert.equal(reserved.remaining, 3);
  assert.match(reserved.token, /^[A-Za-z0-9_-]{16,128}$/);
  const operation = await ledger.operation('cap_parent', 'op_1');
  assert.equal(operation?.state, 'reserved');
  assert.equal(operation?.createdAt, new Date(T0).toISOString());
  await assert.rejects(
    ledger.reserve({ capabilityId: 'cap_parent', operationKey: 'op_1', amount: 1 }),
    isCode(PERMIT_ERRORS.REPLAY),
  );
  await assert.rejects(
    ledger.reserve({ capabilityId: 'cap_parent', operationKey: 'op_2', amount: 4 }),
    isCode(PERMIT_ERRORS.BUDGET),
  );

  const committed = await ledger.commit({
    capabilityId: 'cap_parent', operationKey: 'op_1', token: reserved.token, outcome: 'executed',
  });
  assert.equal(committed.state, 'executed');
  const afterCommit = await ledger.capability('cap_parent');
  assert.equal(afterCommit?.consumed, 4);
  assert.equal(afterCommit?.reserved, 0);
  assert.equal(afterCommit?.remaining, 3);

  const second = await ledger.reserve({ capabilityId: 'cap_parent', operationKey: 'op_2', amount: 2 });
  const reconciled = await ledger.reconcile({
    capabilityId: 'cap_parent', operationKey: 'op_2', outcome: 'not-entered',
  });
  assert.equal(reconciled.state, 'not-entered');
  assert.equal(second.amount, 2);
  assert.equal((await ledger.capability('cap_parent'))?.reserved, 0);

  const revoked = await ledger.revoke({ capabilityId: 'cap_parent', mode: 'cascade' });
  assert.equal(revoked.revoked, 'cascade');
  await assert.rejects(
    ledger.reserve({ capabilityId: 'cap_child', operationKey: 'op_3', amount: 1 }),
    isCode(PERMIT_ERRORS.REVOKED),
  );
  assert.match(await ledger.digest(), /^[0-9a-f]{64}$/);
  assert.equal((await ledger.state()).capabilities.cap_child?.parentId, 'cap_parent');
});

test('a malformed stored document fails closed instead of read as an empty ledger', async () => {
  const { log } = logFor();
  await log.compareAndSet('operon.sandbox.consensus-spend/v1', undefined, { broken: true });
  const ledger = createConsensusSpendLedger({ log });
  await assert.rejects(ledger.state(), isCode(PERMIT_ERRORS.MALFORMED));
  await assert.rejects(ledger.capability('cap_x'), isCode(PERMIT_ERRORS.MALFORMED));
});

test('two concurrent reservations on one capability both succeed only within the total', async () => {
  const { log, port } = logFor(false);
  const ledger = createConsensusSpendLedger({ log });
  await drive(ledger.register({ capabilityId: 'cap_race', total: 10 }), port);

  const first = ledger.reserve({ capabilityId: 'cap_race', operationKey: 'op_a', amount: 4 });
  const second = ledger.reserve({ capabilityId: 'cap_race', operationKey: 'op_b', amount: 4 });
  await until(() => port.proposals.length === 4);
  // Both reads observed the same empty operation state; release them together.
  port.flushOne();
  port.flushOne();
  await until(() => port.proposals.length === 6);
  // Both conditional writes were computed from that same read.
  port.flushOne();
  port.flushOne();
  // The loser reads the winner's state and reserves the remaining budget.
  await until(() => port.proposals.length === 7);
  port.flushOne();
  await until(() => port.proposals.length === 8);
  port.flushOne();

  const [a, b] = await Promise.all([first, second]);
  assert.notEqual(a.token, b.token);
  assert.deepEqual([a.remaining, b.remaining].sort((left, right) => right - left), [6, 2]);
  const capability = await drive(ledger.capability('cap_race'), port);
  assert.equal(capability?.reserved, 8);
  assert.equal(capability?.remaining, 2);
  const state = await drive(ledger.state(), port);
  assert.equal(state.operations.cap_race?.op_a?.amount, 4);
  assert.equal(state.operations.cap_race?.op_b?.amount, 4);
});

test('a lost compare never overspends and a single attempt surfaces contention', async () => {
  const { log, port } = logFor(false);
  const ledger = createConsensusSpendLedger({ log });
  await drive(ledger.register({ capabilityId: 'cap_tight', total: 10 }), port);

  const first = ledger.reserve({ capabilityId: 'cap_tight', operationKey: 'op_a', amount: 7 });
  const second = ledger.reserve({ capabilityId: 'cap_tight', operationKey: 'op_b', amount: 7 });
  await until(() => port.proposals.length === 4);
  port.flushOne();
  port.flushOne();
  await until(() => port.proposals.length === 6);
  port.flushOne();
  port.flushOne();
  await until(() => port.proposals.length === 7);
  port.flushOne();
  const results = await Promise.allSettled([first, second]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.equal((results[1] as PromiseRejectedResult).reason.code, PERMIT_ERRORS.BUDGET);
  const capability = await drive(ledger.capability('cap_tight'), port);
  assert.equal(capability?.reserved, 7);
  assert.equal(capability?.remaining, 3);
  assert.equal(await drive(ledger.operation('cap_tight', 'op_b'), port), null);

  const single = createConsensusSpendLedger({ log, maxAttempts: 1 });
  const third = single.reserve({ capabilityId: 'cap_tight', operationKey: 'op_c', amount: 3 });
  const fourth = single.reserve({ capabilityId: 'cap_tight', operationKey: 'op_d', amount: 3 });
  await until(() => port.proposals.length === 11);
  port.flushOne();
  port.flushOne();
  await until(() => port.proposals.length === 13);
  port.flushOne();
  port.flushOne();
  const exhausted = await Promise.allSettled([third, fourth]);
  assert.equal(exhausted[0].status, 'fulfilled');
  assert.equal(exhausted[1].status, 'rejected');
  assert.equal((exhausted[1] as PromiseRejectedResult).reason.code, CONSENSUS_SPEND_ERRORS.CONTENDED);
  const finalState = await drive(ledger.capability('cap_tight'), port);
  assert.equal(finalState?.reserved, 10);
  assert.equal(finalState?.remaining, 0);
});
