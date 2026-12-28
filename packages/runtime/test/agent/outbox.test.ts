import test from 'node:test';
import assert from 'node:assert/strict';
import { createOutboxEntry, dispatchOutbox, planOutbox, OUTBOX_ERRORS } from '../../dist/agent/outbox.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;

test('createOutboxEntry freezes a deterministic entry and keys it by instance, pointer, attempt and payload digest', () => {
  const a = createOutboxEntry({ instanceId: 'run-1', taskPointer: 'step-2', attempt: 0, payload: { tool: 'read', args: { p: 'a' } } });
  const b = createOutboxEntry({ instanceId: 'run-1', taskPointer: 'step-2', attempt: 0, payload: { args: { p: 'a' }, tool: 'read' } });
  assert.equal(Object.isFrozen(a), true);
  assert.equal(a.idempotencyKey, b.idempotencyKey);
  assert.match(a.idempotencyKey, /^run-1:step-2:0:[0-9a-f]{16}$/);
  assert.equal(a.digest, b.digest);
  const otherAttempt = createOutboxEntry({ instanceId: 'run-1', taskPointer: 'step-2', attempt: 1, payload: { tool: 'read' } });
  assert.notEqual(otherAttempt.idempotencyKey, a.idempotencyKey);
  const otherPayload = createOutboxEntry({ instanceId: 'run-1', taskPointer: 'step-2', attempt: 0, payload: { tool: 'write' } });
  assert.notEqual(otherPayload.idempotencyKey, a.idempotencyKey);
});

test('createOutboxEntry rejects malformed identity fields with a named error', () => {
  const bad = [
    null,
    {},
    { instanceId: '', taskPointer: 'p' },
    { instanceId: 'r', taskPointer: '' },
    { instanceId: 'r', taskPointer: 'p', attempt: -1 },
    { instanceId: 'r', taskPointer: 'p', attempt: 1.5 },
  ];
  for (const input of bad) {
    assert.throws(() => createOutboxEntry(input), (err) => codeOf(err) === OUTBOX_ERRORS.ENTRY_INVALID);
  }
});

test('planOutbox orders entries, folds duplicate keys, and reports exhausted attempts without dropping them', () => {
  const e1 = createOutboxEntry({ instanceId: 'r', taskPointer: 'a', attempt: 0, payload: { n: 1 } });
  const e2 = createOutboxEntry({ instanceId: 'r', taskPointer: 'b', attempt: 0, payload: { n: 2 } });
  const dup = createOutboxEntry({ instanceId: 'r', taskPointer: 'a', attempt: 0, payload: { n: 1 } });
  const old = createOutboxEntry({ instanceId: 'r', taskPointer: 'c', attempt: 5, payload: { n: 3 } });

  const plan = planOutbox([e1, dup, e2, old], { maxAttempts: 5 });
  assert.equal(Object.isFrozen(plan), true);
  assert.deepEqual(plan.entries.map((e) => e.taskPointer), ['a', 'b']);
  assert.equal(plan.folded, 1);
  assert.equal(plan.exhausted, 1);
  assert.deepEqual(plan.foldedKeys, [dup.idempotencyKey]);

  assert.throws(() => planOutbox('nope'), (err) => codeOf(err) === OUTBOX_ERRORS.ENTRY_INVALID);
  assert.throws(() => planOutbox([e1], { maxAttempts: 0 }), (err) => codeOf(err) === OUTBOX_ERRORS.ENTRY_INVALID);
  assert.throws(() => planOutbox([{ idempotencyKey: 'forged' }]), (err) => codeOf(err) === OUTBOX_ERRORS.ENTRY_INVALID);
});

test('dispatchOutbox delivers in order, stops at the first failure with its code, and counts attempts', async () => {
  const e1 = createOutboxEntry({ instanceId: 'r', taskPointer: 'a', payload: { n: 1 } });
  const e2 = createOutboxEntry({ instanceId: 'r', taskPointer: 'b', payload: { n: 2 } });
  const e3 = createOutboxEntry({ instanceId: 'r', taskPointer: 'c', payload: { n: 3 } });
  const seen: string[] = [];
  const failed = await dispatchOutbox([e1, e2, e3], {
    deliver: async (entry) => {
      seen.push(entry.taskPointer);
      if (entry.taskPointer === 'b') {
        const err = new Error('sink down') as Error & { code?: string };
        err.code = 'E_SINK';
        throw err;
      }
    },
  });
  assert.deepEqual(seen, ['a', 'b']);
  assert.equal(failed.delivered, 1);
  assert.equal(failed.folded, 0);
  assert.equal(failed.ackedKey, e1.idempotencyKey);
  assert.equal(failed.failedKey, e2.idempotencyKey);
  assert.equal(failed.attempts, 1);
  assert.equal(failed.pending, 2);
  assert.equal(failed.exhausted, false);
  assert.equal(failed.code, 'E_SINK');
  assert.equal(Object.isFrozen(failed), true);

  const ok = await dispatchOutbox([e1, e1, e2], { deliver: () => true });
  assert.equal(ok.delivered, 2);
  assert.equal(ok.folded, 1);
  assert.equal(ok.ackedKey, e2.idempotencyKey);
  assert.equal(ok.pending, 0);
  assert.equal(ok.code, null);
});

test('dispatchOutbox reports exhausted and wraps a code-less failure as a named delivery error', async () => {
  const e1 = createOutboxEntry({ instanceId: 'r', taskPointer: 'a', payload: {} });
  const implicit = await dispatchOutbox([e1], { deliver: () => { throw new Error('boom'); } });
  assert.equal(implicit.code, OUTBOX_ERRORS.DELIVERY);
  assert.equal(implicit.exhausted, false);

  const retry = createOutboxEntry({ instanceId: 'r', taskPointer: 'a', attempt: 2, payload: {} });
  const exhausted = await dispatchOutbox([retry], { deliver: () => { throw new Error('still down'); }, maxAttempts: 2 });
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.attempts, 3);
  assert.equal(exhausted.pending, 1);

  await assert.rejects(() => dispatchOutbox('nope', { deliver: () => true }), (err) => codeOf(err) === OUTBOX_ERRORS.ENTRY_INVALID);
  await assert.rejects(() => dispatchOutbox([e1], { deliver: 'not-a-function' } as unknown as Parameters<typeof dispatchOutbox>[1]), (err) => codeOf(err) === OUTBOX_ERRORS.SINK_CONTRACT);
  await assert.rejects(() => dispatchOutbox([e1], { deliver: () => true, maxAttempts: 0 }), (err) => codeOf(err) === OUTBOX_ERRORS.ENTRY_INVALID);
});
