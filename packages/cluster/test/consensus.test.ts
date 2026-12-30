import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ClusterError as RaftClusterError, ClusterErrorCode,
  DECISION_ENTRY_TYPE, DecisionRegister, encodeDecision,
} from '@agentix-e/db-cluster';
import type {
  ApplyEntry, DecisionProposal, DecisionReplicationPort, IShardReplica,
} from '@agentix-e/db-cluster';
import {
  CLUSTER_ERRORS, ClusterError, createClusterDecisionLog, createClusterDecisionReplica,
} from '../dist/index.js';
import type {
  ClusterDecisionLogOptions, ClusterDecisionReplicaOptions,
} from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const isCode = (code: string) => (err: unknown): boolean =>
  err instanceof ClusterError && err.code === code;

/** A deterministic one-member log over an apply callback supplied by the test. */
class OrderedPort implements DecisionReplicationPort {
  readonly proposals: DecisionProposal[] = [];
  applied = 0;
  leader = true;
  readonly #waiters: Array<{ index: number; resolve: () => void }> = [];
  readonly #apply: (entry: DecisionProposal, index: number) => Promise<void> | void;
  readonly #auto: boolean;

  constructor(apply: (entry: DecisionProposal, index: number) => Promise<void> | void, auto: boolean) {
    this.#apply = apply;
    this.#auto = auto;
  }

  async proposeAt(entry: DecisionProposal): Promise<{ index: number; term: number }> {
    this.proposals.push(entry);
    const index = this.proposals.length;
    if (this.#auto) await this.flushOne();
    return { index, term: 1 };
  }

  waitForApplied(index: number): Promise<void> {
    if (this.#appliedThrough() >= index) return Promise.resolve();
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

  async flushOne(): Promise<boolean> {
    if (this.applied >= this.proposals.length) return false;
    this.applied += 1;
    const entry = this.proposals[this.applied - 1]!;
    await this.#apply(entry, this.applied);
    for (const waiter of [...this.#waiters]) {
      if (waiter.index <= this.applied) {
        this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
    return true;
  }

  #appliedThrough(): number {
    return this.applied;
  }
}

function plainPort(auto = true): { port: OrderedPort; register: DecisionRegister } {
  const register = new DecisionRegister();
  const port = new OrderedPort((entry, index) => {
    register.absorb({ index, data: entry.data });
  }, auto);
  return { port, register };
}

function logOverPort(options: Omit<ClusterDecisionLogOptions, 'port'> = {}): {
  log: ReturnType<typeof createClusterDecisionLog>; port: OrderedPort;
} {
  let built: ReturnType<typeof createClusterDecisionLog> | null = null;
  const port = new OrderedPort((entry, index) => {
    if (built === null) throw new Error('log is not built yet');
    built.absorb({ index, data: entry.data });
  }, true);
  built = createClusterDecisionLog({ port, ...options });
  return { log: built, port };
}

class MemoryReplica implements IShardReplica {
  readonly entries: string[] = [];
  snapshotValue: string | null = null;
  restoreCount = 0;

  async apply(entry: ApplyEntry): Promise<void> {
    this.entries.push(String(entry.data));
  }

  async getAppliedIndex(): Promise<number> {
    return this.entries.length;
  }

  lastAppliedIndex(): number {
    return this.entries.length;
  }

  shardId(): number {
    return 7;
  }

  async snapshot(): Promise<Buffer> {
    return Buffer.from(JSON.stringify({ entries: this.entries }));
  }

  async restore(snapshot: Buffer): Promise<void> {
    const parsed = JSON.parse(snapshot.toString('utf8')) as { entries: string[] };
    this.entries.splice(0, this.entries.length, ...parsed.entries);
    this.restoreCount += 1;
  }

  async dataSize(): Promise<number> {
    return this.entries.join('').length;
  }
}

test('cluster decision log validates its port, timeout and replica seams', () => {
  const { port } = plainPort();
  for (const invalid of [null, [], 'x', 5]) {
    assert.throws(() => createClusterDecisionLog(asValue(invalid)), isCode(CLUSTER_ERRORS.CONFIG));
  }
  assert.throws(() => createClusterDecisionLog(asValue({})), isCode(CLUSTER_ERRORS.CONFIG));
  assert.throws(() => createClusterDecisionLog(asValue({ port: null })), isCode(CLUSTER_ERRORS.CONFIG));
  const methods = ['proposeAt', 'waitForApplied', 'isLeader', 'leaderId'] as const;
  const complete = {
    proposeAt: port.proposeAt.bind(port),
    waitForApplied: port.waitForApplied.bind(port),
    isLeader: port.isLeader.bind(port),
    leaderId: port.leaderId.bind(port),
  };
  for (const method of methods) {
    const missing = { ...complete } as Record<string, unknown>;
    delete missing[method];
    assert.throws(() => createClusterDecisionLog(asValue({ port: missing })), isCode(CLUSTER_ERRORS.CONFIG));
  }
  assert.throws(
    () => createClusterDecisionLog({ port: { ...complete, readBarrier: 'no' } as never }),
    isCode(CLUSTER_ERRORS.CONFIG),
  );
  const withBarrier = createClusterDecisionLog({
    port: { ...complete, readBarrier: async () => ({ proven: false, reason: 'no-lease' }) },
    timeoutMs: 250,
  });
  assert.equal(withBarrier.state().keys, 0);
  for (const timeoutMs of [0, 1.5, 3_600_001, '500', null]) {
    assert.throws(
      () => createClusterDecisionLog({ port, timeoutMs } as unknown as ClusterDecisionLogOptions),
      isCode(CLUSTER_ERRORS.CONFIG),
    );
  }
});

test('the cluster decision log orders reads, writes and register ingestion together', async () => {
  const { log, port } = logOverPort({ timeoutMs: 1_000 });
  assert.equal(await log.read<{ held: number }>('quota:cluster'), undefined);
  const first = await log.compareAndSet('quota:cluster', undefined, { held: 60 });
  assert.deepEqual(first, { applied: true, value: { held: 60 }, attempts: 1 });
  assert.deepEqual(await log.read<{ held: number }>('quota:cluster'), { held: 60 });
  const stale = await log.compareAndSet('quota:cluster', { held: 60 }, { held: 90 });
  assert.deepEqual(stale, { applied: true, value: { held: 90 }, attempts: 1 });
  const refused = await log.compareAndSet('quota:cluster', { held: 60 }, { held: 120 });
  assert.deepEqual(refused, { applied: false, value: { held: 90 }, attempts: 1 });

  // A host that drives the apply loop itself can feed decisions through either
  // form; decisions never confuse a non-decision entry.
  const decision = encodeDecision({
    id: 'manual-decision', op: 'cas', key: 'quota:manual', expectPresent: false, next: { held: 5 },
  });
  assert.equal(log.absorb({ index: 100, data: decision }), true);
  assert.equal(log.absorb({ index: 101, data: JSON.stringify({ command: 'write' }) }), false);
  const proposed = JSON.stringify({
    msgId: 'proposed-decision', command: DECISION_ENTRY_TYPE, type: DECISION_ENTRY_TYPE,
    data: encodeDecision({
      id: 'proposed-decision', op: 'cas', key: 'quota:proposed', expectPresent: false, next: { held: 7 },
    }),
  });
  assert.equal(log.absorbProposed(proposed, 102), true);
  assert.equal(log.absorbProposed(JSON.stringify({ command: 'write' }), 103), false);
  assert.equal(log.register.value('quota:manual') instanceof Object, true);
  assert.equal(port.leader, true);
  assert.equal(log.state().waiting, 0);
  assert.equal(log.state().discarded, 0);
});

test('the decorated replica keeps decisions out of the engine and carries the register in snapshots', async () => {
  let decisionReplica: ReturnType<typeof createClusterDecisionReplica>['replica'] | null = null;
  const inner = new MemoryReplica();
  const port = new OrderedPort(async (proposal, index) => {
    if (decisionReplica === null) throw new Error('replica is not attached yet');
    await decisionReplica.apply({
      index, term: 1, command: proposal.command, data: proposal.data,
    });
  }, true);
  const decision = createClusterDecisionReplica({ port, replica: inner, timeoutMs: 1_000 });
  decisionReplica = decision.replica;

  const first = await decision.log.compareAndSet('quota:replica', undefined, { held: 60 });
  assert.equal(first.applied, true);
  // The register consumed the decision; the engine's own state is untouched.
  assert.equal(inner.entries.length, 0);
  assert.equal(decision.log.register.value('quota:replica') instanceof Object, true);

  const ordinary: ApplyEntry = {
    index: 2, term: 1, command: 'write', data: Buffer.from('{"row":1}'),
  };
  await decision.replica.apply(ordinary);
  assert.deepEqual(inner.entries, ['{"row":1}']);
  assert.equal(decision.replica.shardId(), 7);
  assert.equal(decision.replica.lastAppliedIndex(), 2);
  assert.equal(await decision.replica.getAppliedIndex(), 2);
  assert.ok(await decision.replica.dataSize() >= 2);

  const snapshot = await decision.replica.snapshot(2);
  assert.equal(snapshot.subarray(0, 4).toString('utf8'), 'DBDQ');
  let restored: ReturnType<typeof createClusterDecisionReplica>['replica'] | null = null;
  const innerAgain = new MemoryReplica();
  const portAgain = new OrderedPort(async (proposal, index) => {
    if (restored === null) throw new Error('restored replica is not attached yet');
    await restored.apply({ index, term: 1, command: proposal.command, data: proposal.data });
  }, true);
  const second = createClusterDecisionReplica({ port: portAgain, replica: innerAgain });
  restored = second.replica;
  await second.replica.restore(snapshot);
  assert.equal(innerAgain.restoreCount, 1);
  assert.deepEqual(innerAgain.entries, ['{"row":1}']);
  assert.equal(second.log.register.value('quota:replica') instanceof Object, true);
  // A decision read through the restored wrapper sees the replicated value.
  assert.equal((await second.log.read<{ held: number }>('quota:replica'))?.held, 60);
  // An unframed snapshot still restores the engine bytes directly.
  const unframed = Buffer.from(JSON.stringify({ entries: ['plain'] }));
  await second.replica.restore(unframed);
  assert.deepEqual(innerAgain.entries, ['plain']);
});

test('cluster decision replica validates options and replica methods', () => {
  const { port } = plainPort();
  const inner = new MemoryReplica();
  assert.throws(
    () => createClusterDecisionReplica(asValue(null)),
    isCode(CLUSTER_ERRORS.CONFIG),
  );
  assert.throws(
    () => createClusterDecisionReplica(asValue({ port })),
    isCode(CLUSTER_ERRORS.CONFIG),
  );
  assert.throws(
    () => createClusterDecisionReplica(asValue({ port, replica: null })),
    isCode(CLUSTER_ERRORS.CONFIG),
  );
  const complete = {
    apply: inner.apply.bind(inner),
    getAppliedIndex: inner.getAppliedIndex.bind(inner),
    lastAppliedIndex: inner.lastAppliedIndex.bind(inner),
    shardId: inner.shardId.bind(inner),
    snapshot: inner.snapshot.bind(inner),
    restore: inner.restore.bind(inner),
    dataSize: inner.dataSize.bind(inner),
  };
  for (const method of ['apply', 'getAppliedIndex', 'lastAppliedIndex', 'shardId', 'snapshot', 'restore', 'dataSize']) {
    const copy = { ...complete } as Record<string, unknown>;
    delete copy[method];
    assert.throws(
      () => createClusterDecisionReplica(asValue({ port, replica: copy })),
      isCode(CLUSTER_ERRORS.CONFIG),
    );
  }
  const valid: ClusterDecisionReplicaOptions = { port, replica: inner };
  const assembled = createClusterDecisionReplica(valid);
  assert.equal(assembled.replica.shardId(), 7);
});

test('decision failures from the Raft adapter translate into retryable domain codes', async () => {
  const failingPort = (failure: unknown): DecisionReplicationPort => ({
    proposeAt: async () => { throw failure; },
    waitForApplied: async () => {},
    isLeader: async () => true,
    leaderId: async () => 1,
  });

  const notLeader = createClusterDecisionLog({
    port: failingPort(new RaftClusterError('Not the Raft leader for this shard', ClusterErrorCode.NOT_LEADER)),
  });
  await assert.rejects(notLeader.read('quota'), (error: unknown) => error instanceof ClusterError
    && error.code === 'E_NOT_ORDERED' && error.details.cause === ClusterErrorCode.NOT_LEADER);
  await assert.rejects(notLeader.compareAndSet('quota', undefined, 1), isCode('E_NOT_ORDERED'));

  const quorumFailed = createClusterDecisionLog({
    port: failingPort(new RaftClusterError('write refused: lost quorum', ClusterErrorCode.QUORUM_FAILED)),
  });
  await assert.rejects(quorumFailed.read('quota'), (error: unknown) => error instanceof ClusterError
    && error.code === 'E_DECISION_UNAVAILABLE' && error.details.cause === ClusterErrorCode.QUORUM_FAILED);
  await assert.rejects(quorumFailed.compareAndSet('quota', undefined, 1), isCode('E_DECISION_UNAVAILABLE'));

  const proposeFailed = createClusterDecisionLog({
    port: failingPort(new RaftClusterError('Raft propose failed: timeout', ClusterErrorCode.INTERNAL_ERROR)),
  });
  await assert.rejects(proposeFailed.compareAndSet('quota', undefined, 1), isCode('E_DECISION_UNAVAILABLE'));

  // Non-Raft errors and already-coded domain refusals pass through unchanged.
  const plain = createClusterDecisionLog({
    port: failingPort(new Error('transport closed')),
  });
  await assert.rejects(plain.read('quota'), (error: unknown) => error instanceof Error
    && !(error instanceof ClusterError) && error.message === 'transport closed');
  const coded = createClusterDecisionLog({
    port: failingPort(Object.assign(new Error('not ordered'), { code: 'E_NOT_ORDERED' })),
  });
  await assert.rejects(coded.read('quota'), (error: unknown) =>
    (error as { code?: unknown }).code === 'E_NOT_ORDERED');
});
