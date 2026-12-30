import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BFCL_MANAGED_REC_SUM_LIMIT, BFCL_MANAGED_REC_SUM_STATUS, BFCL_MANAGED_REC_SUM_TARGET,
  BFCL_MEMORY_REC_SUM_MANAGED_PROMPT, BFCL_REC_SUM_COMPACT_INSTRUCTIONS, MemoryAPI_rec_sum,
  buildBfclRecSumCompactPrompt, createBfclManagedRecSumWriter, resolveBfclSystemPrompt,
} from '../dist/index.js';

function storeWith(memory = ''): { memory: string } {
  const api = new MemoryAPI_rec_sum();
  api.memory = memory;
  return api;
}

test('buildBfclRecSumCompactPrompt carries the instructions, the budget and the transcript', () => {
  const prompt = buildBfclRecSumCompactPrompt('The user is a student in Seattle.', 900);
  assert.ok(prompt.startsWith(`${BFCL_REC_SUM_COMPACT_INSTRUCTIONS}\n`));
  assert.ok(prompt.includes('at most 900 characters'));
  assert.ok(prompt.includes('TRANSCRIPT:\nThe user is a student in Seattle.'));
  assert.throws(() => buildBfclRecSumCompactPrompt(5 as never, 100), /transcript/);
  assert.throws(() => buildBfclRecSumCompactPrompt('x', 0), /targetChars/);
  assert.throws(() => buildBfclRecSumCompactPrompt('x', 1.5), /targetChars/);
});

test('managed rec-sum writer validates its options', () => {
  const store = storeWith();
  assert.throws(() => createBfclManagedRecSumWriter(null as never), /needs a store object/);
  assert.throws(() => createBfclManagedRecSumWriter({ store: {} } as never), /memory string/);
  assert.throws(() => createBfclManagedRecSumWriter({ store, limit: 1 }), /limit/);
  assert.throws(() => createBfclManagedRecSumWriter({ store, limit: 10, targetChars: 11 }), /targetChars/);
  assert.throws(() => createBfclManagedRecSumWriter({ store, limit: 10, targetChars: 0 }), /targetChars/);
  assert.throws(() => createBfclManagedRecSumWriter({ store, compact: 'no' as never }), /compact/);
  const writer = createBfclManagedRecSumWriter({ store });
  assert.equal(writer.memory(), '');
  assert.equal(BFCL_MANAGED_REC_SUM_LIMIT, 10000);
  assert.equal(BFCL_MANAGED_REC_SUM_TARGET, 9000);
});

test('managed rec-sum writer appends every user message verbatim while it fits', async () => {
  const store = storeWith();
  const writer = createBfclManagedRecSumWriter({ store, compact: null });
  await writer.absorb('');
  await writer.absorb('My name is Michael.');
  await writer.absorb('I live in Seattle.');
  assert.equal(store.memory, 'My name is Michael.\nI live in Seattle.');
  assert.equal(writer.memory(), store.memory);
  await writer.absorb(42);
  assert.equal(store.memory, 'My name is Michael.\nI live in Seattle.\n42');
});

test('managed rec-sum writer compacts the whole transcript when an append would overflow', async () => {
  const store = storeWith('a'.repeat(20));
  const calls: Array<{ text: string; target: number }> = [];
  const writer = createBfclManagedRecSumWriter({
    store,
    limit: 20,
    targetChars: 12,
    compact: async (text, target) => {
      calls.push({ text, target });
      return '  compact ledger  ';
    },
  });
  await writer.absorb('bbbb');
  assert.equal(store.memory, 'compact ledger');
  assert.deepEqual(calls, [{ text: `${'a'.repeat(20)}\nbbbb`, target: 12 }]);
});

test('managed rec-sum writer falls back to the newest tail when compaction fails or does not fit', async () => {
  // No compactor: keep the newest tail of the old memory plus the new message.
  const noCompact = storeWith('12345');
  const writer = createBfclManagedRecSumWriter({ store: noCompact, limit: 10, compact: null });
  await writer.absorb('abcdef');
  assert.equal(noCompact.memory, '345\nabcdef');

  // Compactor throws: same fallback.
  const throwing = storeWith('12345678');
  const w1 = createBfclManagedRecSumWriter({
    store: throwing, limit: 10, compact: async () => { throw new Error('compactor down'); },
  });
  await w1.absorb('abcdef');
  assert.equal(throwing.memory, '678\nabcdef');

  // Compactor returns whitespace or an overlong ledger: same fallback.
  for (const bad of ['   ', 'z'.repeat(11)]) {
    const store = storeWith('12345678');
    const w = createBfclManagedRecSumWriter({
      store, limit: 10, compact: async () => bad,
    });
    await w.absorb('abcdef');
    assert.equal(store.memory, '678\nabcdef');
  }

  // A message that fills the cap leaves no room for older text.
  const tightStore = storeWith('abc');
  const w4 = createBfclManagedRecSumWriter({ store: tightStore, limit: 10, compact: null });
  await w4.absorb('123456789');
  assert.equal(tightStore.memory, '123456789');

  // A message longer than the cap keeps its last code points.
  const huge = storeWith();
  const w2 = createBfclManagedRecSumWriter({ store: huge, limit: 4, compact: null });
  await w2.absorb('abcdef');
  assert.equal(huge.memory, 'cdef');
  const longMessage = storeWith('12345678');
  const w5 = createBfclManagedRecSumWriter({ store: longMessage, limit: 10, compact: null });
  await w5.absorb('new message');
  assert.equal(longMessage.memory, 'ew message');
});

test('managed rec-sum writer ignores model edits and leaves memory_retrieve to the store', () => {
  const store = storeWith('host memory');
  const writer = createBfclManagedRecSumWriter({ store });
  const expected = `{"status": "${BFCL_MANAGED_REC_SUM_STATUS}"}`;
  assert.equal(writer.handle('memory_append("anything")'), expected);
  assert.equal(writer.handle('memory_update(text="anything")'), expected);
  assert.equal(writer.handle('memory_replace(old_text="a", new_text="b")'), expected);
  assert.equal(writer.handle('memory_clear()'), expected);
  assert.equal(store.memory, 'host memory');
  // Retrieval, other tools and malformed calls pass through to the executor.
  assert.equal(writer.handle('memory_retrieve()'), null);
  assert.equal(writer.handle('core_memory_add(key="name", value="Michael")'), null);
  assert.equal(writer.handle('not a call string'), null);
});

test('the managed rec-sum preset resolves and is distinct from the protocol prompt', () => {
  assert.equal(resolveBfclSystemPrompt('@memory_rec_sum_managed'), BFCL_MEMORY_REC_SUM_MANAGED_PROMPT);
  assert.ok(BFCL_MEMORY_REC_SUM_MANAGED_PROMPT.includes('host-managed writer'));
  assert.ok(BFCL_MEMORY_REC_SUM_MANAGED_PROMPT.includes('Never call memory_append'));
  assert.ok(BFCL_MEMORY_REC_SUM_MANAGED_PROMPT.includes('call memory_retrieve once'));
});
