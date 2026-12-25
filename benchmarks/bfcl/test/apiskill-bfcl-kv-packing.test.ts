import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BFCL_MANAGED_KV_ENTRY_LIMIT, BFCL_MANAGED_KV_KEYWORD_LIMIT, BFCL_MANAGED_KV_MIN_SPLIT_ROOM,
  MemoryAPI_kv, buildBfclKvEntryKey, createBfclManagedKvPacker,
} from '../dist/index.js';

const SNAKE_KEY = /^[a-z]+(_[a-z0-9]+)*$/;

function kvWith(entries: Record<string, string> = {}): MemoryAPI_kv {
  const api = new MemoryAPI_kv();
  api.archival_memory = { ...entries };
  return api;
}

test('buildBfclKvEntryKey picks content keywords in first-seen order', () => {
  assert.equal(
    buildBfclKvEntryKey(3, 'The student prefers coffee and tea, coffee every morning'),
    'turn_3_student_prefers_coffee_tea_every_morning',
  );
  assert.equal(buildBfclKvEntryKey(1, 'a bb the of'), 'turn_1_note');
  assert.equal(buildBfclKvEntryKey(2, '2024 plans'), 'turn_2_2024_plans');
  // Ten distinct tokens with a budget of eight sample evenly across the text.
  assert.equal(
    buildBfclKvEntryKey(4, 'alpha beta gamma delta epsilon zeta eta theta iota kappa'),
    'turn_4_alpha_beta_gamma_delta_zeta_eta_theta_iota',
  );
  assert.equal(BFCL_MANAGED_KV_KEYWORD_LIMIT, 8);
  assert.equal(buildBfclKvEntryKey(6, 'x'.repeat(40)), `turn_6_${'x'.repeat(24)}`);
  assert.match(buildBfclKvEntryKey(7, 'Meeting on 2024-11-03 with the advisor'), SNAKE_KEY);
  assert.equal(BFCL_MANAGED_KV_ENTRY_LIMIT, 2000);
  assert.equal(BFCL_MANAGED_KV_MIN_SPLIT_ROOM, 16);
});

test('managed kv packer validates its store and limits', () => {
  const api = kvWith();
  assert.throws(() => createBfclManagedKvPacker(null as never), /needs a store object/);
  assert.throws(() => createBfclManagedKvPacker({ store: {} } as never), /missing archival_memory_add/);
  const partial = {
    archival_memory: {},
    archival_memory_add: () => ({}),
    archival_memory_replace: () => ({}),
    archival_memory_remove: () => ({}),
  };
  assert.throws(() => createBfclManagedKvPacker({ store: partial as never }), /missing archival_memory_clear/);
  assert.throws(() => createBfclManagedKvPacker({ store: api, entryLimit: 1 }), /entryLimit/);
  assert.throws(() => createBfclManagedKvPacker({ store: api, entryLimit: 2.5 }), /entryLimit/);
  assert.throws(() => createBfclManagedKvPacker({ store: api, keywordLimit: 0 }), /keywordLimit/);
  assert.throws(() => createBfclManagedKvPacker({ store: api, keywordLimit: 1.5 }), /keywordLimit/);
});

test('managed kv packer appends messages to one running entry and renames its key', () => {
  const api = kvWith();
  const packer = createBfclManagedKvPacker({ store: api });
  assert.deepEqual(packer.active(), { key: null, length: 0 });
  assert.equal(packer.handle('archival_memory_add("note", "alpha beta")'), '{"status": "Key added."}');
  assert.deepEqual(Object.keys(api.archival_memory), ['turn_1_alpha_beta']);
  assert.equal(api.archival_memory['turn_1_alpha_beta'], 'alpha beta');
  assert.deepEqual(packer.active(), { key: 'turn_1_alpha_beta', length: 10 });
  assert.equal(packer.handle('archival_memory_add(key="note", value="gamma")'),
    '{"status": "Key replaced."}');
  // The key is regenerated from the new content words (same sequence, old key removed).
  assert.deepEqual(Object.keys(api.archival_memory), ['turn_1_alpha_beta_gamma']);
  assert.equal(api.archival_memory['turn_1_alpha_beta_gamma'], 'alpha beta\ngamma');
  assert.deepEqual(packer.active(), { key: 'turn_1_alpha_beta_gamma', length: 16 });

  // A later episode resumes the highest `turn_<n>_...` entry and keeps its sequence.
  const resumedApi = kvWith({
    'turn_2_old': 'old text', 'turn_5_newer': 'newer text', 'manual_key': 'x',
  });
  const resumed = createBfclManagedKvPacker({ store: resumedApi });
  assert.deepEqual(resumed.active(), { key: 'turn_5_newer', length: 10 });
  assert.equal(resumed.handle('archival_memory_add("note", "tail")'), '{"status": "Key replaced."}');
  assert.equal(resumedApi.archival_memory['turn_5_newer'], undefined);
  assert.equal(resumedApi.archival_memory['turn_5_newer_text_tail'], 'newer text\ntail');
  assert.equal(resumed.handle(`archival_memory_add("note", "${'z'.repeat(10)}")`),
    '{"status": "Key replaced."}');
  assert.equal(resumedApi.archival_memory['turn_5_newer_text_tail_zzzzzzzzzz'],
    `newer text\ntail\n${'z'.repeat(10)}`);

  // A snapshot without managed keys starts a fresh entry sequence.
  const fresh = createBfclManagedKvPacker({ store: kvWith({ manual_key: 'x' }) });
  assert.deepEqual(fresh.active(), { key: null, length: 0 });
  assert.equal(fresh.handle('archival_memory_add("note", "new words")'), '{"status": "Key added."}');
});

test('managed kv packer fills the running entry and splits at a word boundary', () => {
  const api = kvWith();
  const packer = createBfclManagedKvPacker({ store: api, entryLimit: 60 });
  assert.equal(packer.handle(`archival_memory_add("note", "${'a'.repeat(30)}")`),
    '{"status": "Key added."}');
  const firstKey = `turn_1_${'a'.repeat(24)}`;
  assert.deepEqual(packer.active(), { key: firstKey, length: 30 });

  // room = 60 - 30 - 1 = 29: the active entry takes 29 characters and the rest opens a new key.
  assert.equal(packer.handle(`archival_memory_add("note", "${'b'.repeat(40)}")`),
    '{"status": "Key added."}');
  const filledKey = `turn_1_${'a'.repeat(24)}_${'b'.repeat(24)}`;
  assert.equal(api.archival_memory[firstKey], undefined);
  assert.equal(api.archival_memory[filledKey], `${'a'.repeat(30)}\n${'b'.repeat(29)}`);
  const secondKey = `turn_2_${'b'.repeat(11)}`;
  assert.equal(api.archival_memory[secondKey], 'b'.repeat(11));
  assert.deepEqual(packer.active(), { key: secondKey, length: 11 });

  // The next message fits in the active entry and renames its key.
  assert.equal(packer.handle(`archival_memory_add("note", "${'c'.repeat(10)}")`),
    '{"status": "Key replaced."}');
  const grownKey = `turn_2_${'b'.repeat(11)}_${'c'.repeat(10)}`;
  assert.equal(api.archival_memory[secondKey], undefined);
  assert.equal(api.archival_memory[grownKey], `${'b'.repeat(11)}\n${'c'.repeat(10)}`);

  // A long message overflows into several new keys without dropping characters.
  assert.equal(packer.handle(`archival_memory_add("note", "${'d'.repeat(100)}")`),
    '{"status": "Key added."}');
  const overflowKey = `turn_2_${'b'.repeat(11)}_${'c'.repeat(10)}_${'d'.repeat(24)}`;
  assert.equal(api.archival_memory[grownKey], undefined);
  assert.equal(api.archival_memory[overflowKey],
    `${'b'.repeat(11)}\n${'c'.repeat(10)}\n${'d'.repeat(37)}`);
  assert.equal(api.archival_memory[`turn_3_${'d'.repeat(24)}`], 'd'.repeat(60));
  const fourthKey = 'turn_4_ddd';
  assert.equal(api.archival_memory[fourthKey], 'd'.repeat(3));
  assert.deepEqual(packer.active(), { key: fourthKey, length: 3 });
});

test('managed kv packer opens a new key when the running entry has no usable split room', () => {
  const api = kvWith();
  const packer = createBfclManagedKvPacker({ store: api, entryLimit: 60 });
  assert.equal(packer.handle(`archival_memory_add("note", "${'e'.repeat(50)}")`),
    '{"status": "Key added."}');
  const firstKey = `turn_1_${'e'.repeat(24)}`;
  // room = 60 - 50 - 1 = 9 < 16: the active entry is left untouched.
  assert.equal(packer.handle(`archival_memory_add("note", "${'f'.repeat(20)}")`),
    '{"status": "Key added."}');
  assert.equal(api.archival_memory[firstKey], 'e'.repeat(50));
  const secondKey = `turn_2_${'f'.repeat(20)}`;
  assert.equal(api.archival_memory[secondKey], 'f'.repeat(20));
  assert.deepEqual(packer.active(), { key: secondKey, length: 20 });
});

test('managed kv packer returns store errors verbatim and keeps the cursor', () => {
  const full: Record<string, string> = {};
  for (let at = 0; at < 50; at += 1) full[`slot_${at}`] = 'x';
  const fullPacker = createBfclManagedKvPacker({ store: kvWith(full) });
  assert.equal(fullPacker.handle('archival_memory_add("note", "hello world")'),
    '{"error": "Long term memory is full. Please clear some entries."}');
  assert.deepEqual(fullPacker.active(), { key: null, length: 0 });

  // A full store rejects the key rename, so the append falls back to an in-place
  // replace under the current key.
  const nearlyFull: Record<string, string> = {};
  for (let at = 0; at < 49; at += 1) nearlyFull[`slot_${at}`] = 'x';
  nearlyFull['turn_1_alpha'] = 'alpha';
  const nearlyFullApi = kvWith(nearlyFull);
  const nearlyFullPacker = createBfclManagedKvPacker({ store: nearlyFullApi });
  assert.equal(nearlyFullPacker.handle('archival_memory_add("note", "more")'),
    '{"status": "Key replaced."}');
  assert.equal(nearlyFullApi.archival_memory['turn_1_alpha'], 'alpha\nmore');
  assert.deepEqual(nearlyFullPacker.active(), { key: 'turn_1_alpha', length: 10 });

  // When both the rename and the in-place replace fail, the replace error is returned.
  const fullWithCursor: Record<string, string> = {};
  for (let at = 0; at < 50; at += 1) fullWithCursor[`slot_${at}`] = 'x';
  fullWithCursor['turn_1_alpha'] = 'alpha';
  const lostApi = kvWith(fullWithCursor);
  const lostPacker = createBfclManagedKvPacker({ store: lostApi });
  delete lostApi.archival_memory['turn_1_alpha'];
  assert.equal(lostPacker.handle('archival_memory_add("note", "more")'), '{"error": "Key not found."}');
  assert.deepEqual(lostPacker.active(), { key: 'turn_1_alpha', length: 5 });

  // A split whose continuation cannot be stored also returns the upstream error.
  const capped: Record<string, string> = {};
  for (let at = 0; at < 49; at += 1) capped[`slot_${at}`] = 'x';
  capped['turn_1_start'] = 'hello';
  const cappedApi = kvWith(capped);
  const cappedPacker = createBfclManagedKvPacker({ store: cappedApi, entryLimit: 20 });
  assert.equal(cappedPacker.handle(`archival_memory_add("note", "${'g'.repeat(30)}")`),
    '{"error": "Long term memory is full. Please clear some entries."}');
});

test('managed kv packer passes through archival replace, remove and clear', () => {
  const api = kvWith();
  const packer = createBfclManagedKvPacker({ store: api });
  packer.handle('archival_memory_add("note", "alpha beta")');
  assert.equal(packer.handle('archival_memory_replace("turn_1_alpha_beta", "short")'),
    '{"status": "Key replaced."}');
  assert.deepEqual(packer.active(), { key: 'turn_1_alpha_beta', length: 5 });
  assert.equal(packer.handle('archival_memory_replace("missing_key", "x")'), '{"error": "Key not found."}');
  assert.deepEqual(packer.active(), { key: 'turn_1_alpha_beta', length: 5 });

  // Replace on another key leaves the cursor untouched.
  api.archival_memory_add('other_key', 'other');
  assert.equal(packer.handle('archival_memory_replace(key="other_key", value="changed")'),
    '{"status": "Key replaced."}');
  assert.equal(api.archival_memory.other_key, 'changed');
  assert.deepEqual(packer.active(), { key: 'turn_1_alpha_beta', length: 5 });

  // Removing another key keeps the cursor; removing the active key resets it.
  assert.equal(packer.handle('archival_memory_remove("other_key")'), '{"status": "Key removed."}');
  assert.deepEqual(packer.active(), { key: 'turn_1_alpha_beta', length: 5 });
  assert.equal(packer.handle('archival_memory_remove("missing_key")'), '{"error": "Key not found."}');
  assert.equal(packer.handle('archival_memory_remove(key="turn_1_alpha_beta")'),
    '{"status": "Key removed."}');
  assert.deepEqual(packer.active(), { key: null, length: 0 });

  // Clear resets the cursor and reports the upstream status.
  packer.handle('archival_memory_add("note", "gamma delta")');
  assert.equal(packer.active().key, 'turn_2_gamma_delta');
  assert.equal(packer.handle('archival_memory_clear()'), '{"status": "Long term memory cleared."}');
  assert.deepEqual(packer.active(), { key: null, length: 0 });
  assert.deepEqual(api.archival_memory, {});
});

test('managed kv packer ignores calls it cannot handle', () => {
  const api = kvWith();
  const packer = createBfclManagedKvPacker({ store: api });
  const ignored: unknown[] = [
    null,
    'not a call',
    'archival_memory_retrieve("turn_1_alpha")',
    'archival_memory_key_search("alpha", 5)',
    'archival_memory_list_keys()',
    'core_memory_add("name", "x")',
    'archival_memory_add("onlykey")',
    'archival_memory_add(1, 2)',
    'archival_memory_add("note", 2)',
    'archival_memory_add(key="note")',
    'archival_memory_add("note", "value", "extra")',
    'archival_memory_add("note", value="value")',
    'archival_memory_replace("note")',
    'archival_memory_replace(key="note")',
    'archival_memory_replace("note", "value", "extra")',
    'archival_memory_replace("note", value="value")',
    'archival_memory_replace(1, "value")',
    'archival_memory_replace("note", 2)',
    'archival_memory_remove(1)',
    'archival_memory_remove()',
    'archival_memory_remove("a", "b")',
    'archival_memory_remove(key="a", other="b")',
    'archival_memory_clear("a")',
  ];
  for (const call of ignored) assert.equal(packer.handle(call), null, String(call));
  assert.deepEqual(api.archival_memory, {});
  assert.deepEqual(packer.active(), { key: null, length: 0 });
});


test('managed kv packer replaces in place when the keywords do not change', () => {
  const api = kvWith({ turn_1_alpha_beta: 'alpha beta' });
  const packer = createBfclManagedKvPacker({ store: api });
  assert.equal(packer.handle('archival_memory_add("note", "alpha")'), '{"status": "Key replaced."}');
  assert.deepEqual(Object.keys(api.archival_memory), ['turn_1_alpha_beta']);
  assert.equal(api.archival_memory['turn_1_alpha_beta'], 'alpha beta\nalpha');
  assert.deepEqual(packer.active(), { key: 'turn_1_alpha_beta', length: 16 });
});

test('managed kv packer reports the in-place replace error for a vanished running key', () => {
  const api = kvWith({ turn_1_alpha_beta: 'alpha beta' });
  const packer = createBfclManagedKvPacker({ store: api });
  delete api.archival_memory['turn_1_alpha_beta'];
  assert.equal(packer.handle('archival_memory_add("note", "alpha")'), '{"error": "Key not found."}');
  assert.deepEqual(packer.active(), { key: 'turn_1_alpha_beta', length: 10 });
});

test('managed kv packer writes an empty resumed entry without a leading newline', () => {
  const api = kvWith({ turn_1_empty: '' });
  const packer = createBfclManagedKvPacker({ store: api });
  assert.deepEqual(packer.active(), { key: 'turn_1_empty', length: 0 });
  assert.equal(packer.handle('archival_memory_add("note", "first words")'), '{"status": "Key replaced."}');
  assert.equal(api.archival_memory.turn_1_first_words, 'first words');
});

test('managed kv packer returns the replace error when the fill step cannot be stored', () => {
  const entries: Record<string, string> = {};
  for (let at = 0; at < 50; at += 1) entries[`slot_${at}`] = 'x';
  entries['turn_1_loss'] = 'a'.repeat(30);
  const api = kvWith(entries);
  const packer = createBfclManagedKvPacker({ store: api, entryLimit: 60 });
  delete api.archival_memory['turn_1_loss'];
  assert.equal(packer.handle(`archival_memory_add("note", "${'b'.repeat(40)}")`), '{"error": "Key not found."}');
  assert.deepEqual(packer.active(), { key: 'turn_1_loss', length: 30 });
});
