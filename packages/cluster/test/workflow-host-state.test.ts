import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createNodeStorage } from '@agentix-e/operon-node';
import { workflow as __workflow } from '@agentix-e/operon-runtime';
const { createHostStateStore, HOST_STATE_SCHEMA, WORKFLOW_ERRORS, WorkflowError } = __workflow;
type HostRunSnapshot = __workflow.HostRunSnapshot;

import { createClusterFence } from '../dist/index.js';

const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof WorkflowError && error.code === code;

function snapshotOf(overrides: Partial<HostRunSnapshot> = {}): HostRunSnapshot {
  return {
    schema: HOST_STATE_SCHEMA,
    runId: 'run-1',
    kind: 'program',
    definitionDigest: 'digest-1',
    status: 'running',
    step: 2,
    state: { pc: 3, vars: { a: 1 } },
    output: null,
    ...overrides,
  };
}

test('cluster leaders push workflow state through shared storage under term fencing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-cluster-host-state-'));
  const file = join(dir, 'cluster-storage.json');
  try {
    const storage = createNodeStorage({ file });
    const fence = createClusterFence({ initial: '1/0' });
    assert.deepEqual(fence.admit('1/0', 'leader-a'), {
      admitted: true, token: { term: 1, index: 0 }, highest: { term: 1, index: 0 },
    });

    const hostA = createHostStateStore(storage, { owner: 'cluster-a' });
    const hostB = createHostStateStore(storage, { owner: 'cluster-b' });

    // Term 1: leader A fences the shared log to epoch 1 and pushes state.
    assert.deepEqual(await hostA.fence(1), { owner: 'cluster-a', epoch: 1, fenced: true });
    const first = await hostA.save(snapshotOf({ step: 2 }), { epoch: 1, idempotencyKey: 'step-2' });
    assert.equal(first.position, 1);
    assert.equal(first.replayed, false);

    // Term 2: the cluster fence elects leader B and refuses A's stale token.
    assert.equal(fence.admit('2/0', 'leader-b').admitted, true);
    assert.throws(
      () => fence.admit('1/0', 'leader-a'),
      (error: unknown) => (error as { code?: string }).code === 'E_NOT_LEADER',
    );
    assert.deepEqual(await hostB.fence(2), { owner: 'cluster-b', epoch: 2, fenced: true });

    // The deposed leader cannot append with its old epoch any more.
    await assert.rejects(
      hostA.save(snapshotOf({ step: 3 }), { epoch: 1 }),
      isCode(WORKFLOW_ERRORS.EPOCH_FENCED),
    );
    const second = await hostB.save(snapshotOf({ step: 3, status: 'completed' }), {
      epoch: 2, expectedPosition: first.position,
    });
    assert.equal(second.position, 2);

    // A fresh replica over the same file recovers the newest snapshot.
    const replica = createHostStateStore(
      createNodeStorage({ file, readOnly: true }),
      { owner: 'cluster-c' },
    );
    const latest = await replica.load('run-1');
    assert.equal(latest?.position, 2);
    assert.equal(latest?.snapshot.step, 3);
    assert.equal(latest?.snapshot.status, 'completed');
    assert.deepEqual(latest?.snapshot.state, { pc: 3, vars: { a: 1 } });
    assert.deepEqual(await hostB.position(), {
      position: 2, committedPosition: 2, appliedPosition: 2, epoch: 2,
    });
    // The former leader still observes the new leader's committed snapshot.
    assert.equal((await hostA.load('run-1'))?.position, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
