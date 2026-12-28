import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createNodeStorage } from '@agentix-e/operon-node';
import { workflow as __workflow } from '@agentix-e/operon-runtime';
const { createHostStateStore, HOST_STATE_SCHEMA, WORKFLOW_ERRORS, WorkflowError } = __workflow;
type HostRunSnapshot = __workflow.HostRunSnapshot;

import { createSiteFence, FEDERATION_ERRORS } from '../dist/index.js';

const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof WorkflowError && error.code === code;

function snapshotOf(overrides: Partial<HostRunSnapshot> = {}): HostRunSnapshot {
  return {
    schema: HOST_STATE_SCHEMA,
    runId: 'run-1',
    kind: 'arazzo',
    definitionDigest: 'digest-1',
    status: 'running',
    step: 1,
    state: { workflowId: 'order', stepIndex: 0 },
    output: null,
    ...overrides,
  };
}

test('federated homes hand workflow state across a promotion epoch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-federation-host-state-'));
  const fileA = join(dir, 'home-a.json');
  const fileB = join(dir, 'home-b.json');
  try {
    const siteA = createNodeStorage({ file: fileA });
    const siteB = createNodeStorage({ file: fileB });
    const fence = createSiteFence({ home: 'site-a', epoch: 0 });
    assert.deepEqual(fence.state(), { home: 'site-a', epoch: 0, promotions: 0 });
    assert.deepEqual(fence.admit({ home: 'site-a', epoch: 0 }), { home: 'site-a', epoch: 0 });

    const homeA = createHostStateStore(siteA, { owner: 'site-a' });
    const homeB = createHostStateStore(siteB, { owner: 'site-b' });
    assert.deepEqual(await homeA.fence(0), { owner: 'site-a', epoch: 0, fenced: false });
    const first = await homeA.save(snapshotOf({ step: 1 }), { epoch: 0, idempotencyKey: 'step-1' });
    assert.equal(first.position, 1);

    // Promotion moves authority to site-b at the next epoch.
    assert.deepEqual(fence.promote('site-b', 1), { home: 'site-b', epoch: 1, promotions: 1 });
    assert.throws(
      () => fence.admit({ home: 'site-a', epoch: 0 }),
      (error: unknown) => (error as { code?: string }).code === FEDERATION_ERRORS.NOT_HOME,
    );
    assert.deepEqual(fence.admit({ home: 'site-b', epoch: 1 }), { home: 'site-b', epoch: 1 });

    // The new home fences its own log at epoch 1 and seeds it with the state
    // recovered from the former home, then continues the run.
    assert.deepEqual(await homeB.fence(1), { owner: 'site-b', epoch: 1, fenced: true });
    const carried = await homeA.load('run-1');
    assert.equal(carried?.snapshot.step, 1);
    const seeded = await homeB.save(carried!.snapshot, { epoch: 1 });
    assert.equal(seeded.position, 1);
    const second = await homeB.save(snapshotOf({ step: 2, status: 'completed' }), {
      epoch: 1, expectedPosition: seeded.position,
    });
    assert.equal(second.position, 2);

    // A write stamped with the superseded epoch is refused on the new home.
    await assert.rejects(
      homeB.save(snapshotOf({ step: 3 }), { epoch: 0 }),
      isCode(WORKFLOW_ERRORS.EPOCH_FENCED),
    );
    // A restarted home recovers the promoted snapshot from real storage.
    const restarted = createHostStateStore(
      createNodeStorage({ file: fileB, readOnly: true }),
      { owner: 'site-b-restart' },
    );
    const latest = await restarted.load('run-1');
    assert.equal(latest?.position, 2);
    assert.equal(latest?.snapshot.step, 2);
    assert.equal(latest?.snapshot.status, 'completed');
    assert.deepEqual(latest?.snapshot.state, { workflowId: 'order', stepIndex: 0 });
    // The old home log is untouched by the promoted home's writes.
    assert.equal((await homeA.load('run-1'))?.position, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
