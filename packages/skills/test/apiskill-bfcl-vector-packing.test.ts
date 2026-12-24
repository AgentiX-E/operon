import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BFCL_MANAGED_ARCHIVAL_ENTRY_LIMIT, BFCL_MANAGED_ARCHIVAL_MIN_SPLIT_ROOM, MemoryAPI_vector, PyFloat,
  createBfclManagedArchivalPacker, splitBfclArchivalText,
} from '../dist/index.js';

function vectorWith(entries: ReadonlyArray<readonly [number, string]> = []) {
  const api = new MemoryAPI_vector();
  const store: Record<string, string> = {};
  let nextId = 0;
  for (const [id, text] of entries) {
    store[String(id)] = text;
    nextId = Math.max(nextId, id + 1);
  }
  api.archival_memory.loadFromSnapshot({ next_id: nextId, store });
  return api;
}

function archivalEntries(api: MemoryAPI_vector): Record<string, string> {
  return api._exportMemoryState().archival_memory.store;
}

test('splitBfclArchivalText prefers the last whitespace inside the budget', () => {
  assert.deepEqual(splitBfclArchivalText('hello world foo', 11),
    { head: 'hello', tail: 'world foo' });
  assert.deepEqual(splitBfclArchivalText('hello world', 11), { head: 'hello world', tail: '' });
  assert.deepEqual(splitBfclArchivalText('abcdefgh', 3), { head: 'abc', tail: 'defgh' });
  assert.deepEqual(splitBfclArchivalText('abcdefgh', 0), { head: '', tail: 'abcdefgh' });
  assert.deepEqual(splitBfclArchivalText(' x', 1), { head: ' ', tail: 'x' });
  // A whitespace at index 0 never produces an empty head (hard cut at the budget).
  assert.deepEqual(splitBfclArchivalText(' ab', 1), { head: ' ', tail: 'ab' });
  assert.deepEqual(splitBfclArchivalText('a b', 2), { head: 'a', tail: 'b' });
});

test('managed packer appends messages to one running entry and resumes it across episodes', async () => {
  const api = vectorWith();
  const packer = createBfclManagedArchivalPacker({ store: api });
  assert.deepEqual(packer.active(), { id: null, length: 0 });
  assert.equal(await packer.handle('archival_memory_add("alpha beta")'), '{"id": 0}');
  assert.deepEqual(packer.active(), { id: 0, length: 10 });
  assert.equal(await packer.handle('archival_memory_add(text="gamma")'), '{"id": 0}');
  assert.deepEqual(archivalEntries(api), { 0: 'alpha beta\ngamma' });
  assert.equal(await packer.handle('archival_memory_add("delta")'), '{"id": 0}');
  assert.deepEqual(archivalEntries(api), { 0: 'alpha beta\ngamma\ndelta' });

  // A new episode sees only the snapshot; the highest-id entry is resumed.
  const api2 = vectorWith([[0, 'z'.repeat(10)], [4, 'w'.repeat(20)]]);
  const resumed = createBfclManagedArchivalPacker({ store: api2, entries: [[0, 'z'.repeat(10)], [4, 'w'.repeat(20)]] });
  assert.deepEqual(resumed.active(), { id: 4, length: 20 });
  assert.equal(await resumed.handle('archival_memory_add("tail")'), '{"id": 4}');
  assert.deepEqual(archivalEntries(api2), {
    0: 'z'.repeat(10), 4: `${'w'.repeat(20)}\ntail`,
  });
});

test('managed packer fills the running entry and splits a message at a word boundary', async () => {
  const api = vectorWith();
  const packer = createBfclManagedArchivalPacker({ store: api, entryLimit: 80 });
  const first = 'a'.repeat(30);
  const second = 'b'.repeat(30);
  assert.equal(await packer.handle(`archival_memory_add(${JSON.stringify(first)})`), '{"id": 0}');
  assert.equal(await packer.handle(`archival_memory_add(${JSON.stringify(second)})`), '{"id": 0}');
  assert.equal(packer.active().length, 61);
  const message = 'one two three four five six';
  assert.equal(await packer.handle(`archival_memory_add(${JSON.stringify(message)})`), '{"id": 1}');
  const head = 'one two three';
  const tail = 'four five six';
  assert.equal(packer.active().id, 1);
  assert.deepEqual(archivalEntries(api), {
    0: `${first}\n${second}\n${head}`,
    1: tail,
  });
  assert.equal(archivalEntries(api)[0]!.length <= 80, true);
  assert.equal(`${head} ${tail}`, message);
});

test('managed packer splits a single oversized message into several entries without losing words', async () => {
  const api = vectorWith();
  const packer = createBfclManagedArchivalPacker({ store: api, entryLimit: 40 });
  const words = Array.from({ length: 30 }, (_, index) => `w${index}${'x'.repeat(index % 5)}`);
  const message = words.join(' ');
  const result = await packer.handle(`archival_memory_add(${JSON.stringify(message)})`);
  const entries = archivalEntries(api);
  const ids = Object.keys(entries).map(Number).sort((a, b) => a - b);
  assert.equal(ids.length >= 4, true);
  assert.deepEqual(ids, ids.map((_, index) => index));
  for (const id of ids) assert.equal(entries[String(id)]!.length <= 40, true);
  assert.equal(ids.map((id) => entries[String(id)]).join(' '), message);
  assert.equal(result, `{"id": ${ids.length - 1}}`);
  assert.deepEqual(packer.active(), { id: ids.length - 1, length: entries[String(ids.length - 1)]!.length });
});

test('managed packer returns the upstream JSON error when the store is full', async () => {
  const fullStore = {
    archival_memory_add: async () => ({ error: 'Memory size exceeds maximum size of 50 entries.' }),
    archival_memory_update: async () => ({ status: 'ID 0 updated.' }),
    archival_memory_remove: () => ({ status: 'ID 0 removed from store.' }),
    archival_memory_clear: () => ({ status: 'Memory cleared.' }),
  };
  const packer = createBfclManagedArchivalPacker({ store: fullStore });
  assert.equal(
    await packer.handle('archival_memory_add("hello")'),
    '{"error": "Memory size exceeds maximum size of 50 entries."}',
  );
  assert.deepEqual(packer.active(), { id: null, length: 0 });
});

test('managed packer passes update, remove and clear through and keeps the cursor consistent', async () => {
  const api = vectorWith([[0, 'alpha'], [1, 'beta']]);
  const packer = createBfclManagedArchivalPacker({ store: api, entries: [[0, 'alpha'], [1, 'beta']] });
  assert.deepEqual(packer.active(), { id: 1, length: 4 });
  assert.equal(await packer.handle('archival_memory_update(0, "other")'), '{"status": "ID 0 updated."}');
  assert.deepEqual(packer.active(), { id: 1, length: 4 });
  assert.equal(await packer.handle('archival_memory_add("gamma")'), '{"id": 1}');
  assert.deepEqual(archivalEntries(api), { 0: 'other', 1: 'beta\ngamma' });
  assert.equal(await packer.handle('archival_memory_update(vec_id=1, new_text="beta gamma delta")'),
    '{"status": "ID 1 updated."}');
  assert.deepEqual(packer.active(), { id: 1, length: 16 });
  assert.equal(await packer.handle('archival_memory_update(1, new_text="beta gamma")'),
    '{"status": "ID 1 updated."}');
  assert.deepEqual(packer.active(), { id: 1, length: 10 });
  assert.equal(await packer.handle('archival_memory_add("eps")'), '{"id": 1}');
  assert.deepEqual(archivalEntries(api), { 0: 'other', 1: 'beta gamma\neps' });
  assert.equal(await packer.handle('archival_memory_remove(0)'), '{"status": "ID 0 removed from store."}');
  assert.equal(packer.active().id, 1);
  assert.equal(await packer.handle('archival_memory_remove(1)'), '{"status": "ID 1 removed from store."}');
  assert.deepEqual(packer.active(), { id: null, length: 0 });
  assert.equal(await packer.handle('archival_memory_add("fresh")'), '{"id": 2}');
  assert.deepEqual(archivalEntries(api), { 2: 'fresh' });
  assert.equal(await packer.handle('archival_memory_clear()'), '{"status": "Memory cleared."}');
  assert.deepEqual(packer.active(), { id: null, length: 0 });
  assert.deepEqual(archivalEntries(api), {});
});

test('managed packer ignores calls it does not own and malformed shapes', async () => {
  const api = vectorWith();
  const packer = createBfclManagedArchivalPacker({ store: api });
  assert.equal(await packer.handle('core_memory_add("x")'), null);
  assert.equal(await packer.handle('archival_memory_retrieve("x", 3)'), null);
  assert.equal(await packer.handle('not a call string'), null);
  assert.equal(await packer.handle('archival_memory_add()'), null);
  assert.equal(await packer.handle('archival_memory_add("a", "b")'), null);
  assert.equal(await packer.handle('archival_memory_add(text="a", extra=1)'), null);
  assert.equal(await packer.handle('archival_memory_add(5)'), null);
  assert.equal(await packer.handle('archival_memory_update(0)'), null);
  assert.equal(await packer.handle('archival_memory_update(vec_id=0, new_text=5)'), null);
  assert.equal(await packer.handle('archival_memory_clear(1)'), null);
  assert.deepEqual(archivalEntries(api), {});
});

test('managed packer rejects a malformed store or entry limit', () => {
  assert.throws(() => createBfclManagedArchivalPacker(null as never), TypeError);
  assert.throws(() => createBfclManagedArchivalPacker({ store: {} } as never), TypeError);
  const api = vectorWith();
  assert.throws(() => createBfclManagedArchivalPacker({ store: api, entryLimit: 1 }), TypeError);
  assert.throws(() => createBfclManagedArchivalPacker({ store: api, entryLimit: 2.5 }), TypeError);
});

test('managed packer honours the default 2000 code-point budget and Unicode code points', async () => {
  assert.equal(BFCL_MANAGED_ARCHIVAL_ENTRY_LIMIT, 2000);
  assert.equal(BFCL_MANAGED_ARCHIVAL_MIN_SPLIT_ROOM, 16);
  const api = vectorWith();
  const packer = createBfclManagedArchivalPacker({ store: api });
  const message = `${'😀'.repeat(1500)} tail`;
  await packer.handle(`archival_memory_add(${JSON.stringify(message)})`);
  await packer.handle('archival_memory_add("after")');
  const entries = archivalEntries(api);
  for (const text of Object.values(entries)) {
    assert.equal([...text].length <= 2000, true);
  }
  const joined = Object.keys(entries).sort((a, b) => Number(a) - Number(b))
    .map((id) => entries[id]).join(' ');
  assert.equal(joined.replace(/\s+/g, ' '), message.replace(/\s+/g, ' ') + ' after');
});

test('managed packer covers whitespace boundaries and the minimal split-room fallback', () => {
  assert.deepEqual(splitBfclArchivalText('a\nbc', 2), { head: 'a', tail: 'bc' });
  assert.deepEqual(splitBfclArchivalText('a\tb c', 3), { head: 'a', tail: 'b c' });
});

test('managed packer starts a fresh entry when the running entry has less than the split floor left', async () => {
  const api = vectorWith();
  const packer = createBfclManagedArchivalPacker({ store: api, entryLimit: 40 });
  const text = 'a'.repeat(30);
  await packer.handle(`archival_memory_add(${JSON.stringify(text)})`);
  assert.equal(await packer.handle(`archival_memory_add(text=${JSON.stringify(text)})`), '{"id": 1}');
  assert.deepEqual(archivalEntries(api), { 0: text, 1: text });
});

test('managed packer fills an empty resumed entry without a leading newline and picks the highest snapshot id', async () => {
  const api = vectorWith([[0, '']]);
  const packer = createBfclManagedArchivalPacker({ store: api, entries: [[0, '']] });
  assert.deepEqual(packer.active(), { id: 0, length: 0 });
  assert.equal(await packer.handle('archival_memory_add("hi")'), '{"id": 0}');
  assert.deepEqual(archivalEntries(api), { 0: 'hi' });

  const unordered = vectorWith([[2, 'two'], [0, 'zero'], [1, 'one']]);
  const unorderedPacker = createBfclManagedArchivalPacker({
    store: unordered, entries: [[2, 'two'], [0, 'zero'], [1, 'one']],
  });
  assert.deepEqual(unorderedPacker.active(), { id: 2, length: 3 });
});

test('managed packer mirrors Python id equivalence for update and remove and keeps the cursor on errors', async () => {
  const api = vectorWith();
  const packer = createBfclManagedArchivalPacker({ store: api });
  await packer.handle('archival_memory_add("seed")');
  assert.deepEqual(packer.active(), { id: 0, length: 4 });

  // 0.0 (PyFloat) and False resolve to id 0 and resync the cursor.
  assert.equal(await packer.handle('archival_memory_update(0.0, "float")'),
    '{"status": "ID 0.0 updated."}');
  assert.deepEqual(packer.active(), { id: 0, length: 5 });
  assert.equal(await packer.handle('archival_memory_update(False, "bool")'),
    '{"status": "ID False updated."}');
  assert.deepEqual(packer.active(), { id: 0, length: 4 });
  // 1.0, True, 1.5 and a string do not touch the cursor.
  for (const raw of ['1.0', 'True', '1.5', '"a"']) {
    await packer.handle(`archival_memory_update(${raw}, "ignored")`);
  }
  assert.deepEqual(packer.active(), { id: 0, length: 4 });
  // An error outcome on the active id leaves the cursor alone.
  const tooLong = 'y'.repeat(2001);
  assert.equal(await packer.handle(`archival_memory_update(0, ${JSON.stringify(tooLong)})`),
    '{"error": "Entry length exceeds maximum length of 2000 characters."}');
  assert.deepEqual(packer.active(), { id: 0, length: 4 });
  // An error outcome on another id leaves the cursor alone too.
  assert.equal(await packer.handle('archival_memory_remove(99)'),
    '{"error": "ID 99 not present in store."}');
  assert.deepEqual(packer.active(), { id: 0, length: 4 });

  // A fresh packer has no active entry; update/remove outcomes still pass through.
  const fresh = createBfclManagedArchivalPacker({ store: vectorWith() });
  assert.equal(await fresh.handle('archival_memory_update(0, "x")'),
    '{"error": "ID 0 not present in store."}');
  assert.equal(await fresh.handle('archival_memory_remove(0)'),
    '{"error": "ID 0 not present in store."}');
  assert.deepEqual(fresh.active(), { id: null, length: 0 });
});

test('managed packer normalizes non-integer ids returned by a store', async () => {
  const outcomes: Array<Record<string, unknown>> = [{ id: 'weird' }, { id: 0.5 }, { id: new PyFloat(3) }, { id: false }];
  let index = 0;
  const store = {
    archival_memory_add: async () => outcomes[index++]!,
    archival_memory_update: async () => ({ status: 'ok' }),
    archival_memory_remove: () => ({ status: 'ok' }),
    archival_memory_clear: () => ({ status: 'ok' }),
  };
  const packer = createBfclManagedArchivalPacker({ store });
  assert.equal(await packer.handle('archival_memory_add("one")'), '{"id": null}');
  assert.equal(await packer.handle('archival_memory_add("two")'), '{"id": null}');
  assert.equal(await packer.handle('archival_memory_add("three")'), '{"id": null}');
  assert.equal(await packer.handle('archival_memory_add("four")'), '{"id": null}');
  assert.deepEqual(packer.active(), { id: null, length: 4 });
});

test('managed packer propagates update errors while appending and splitting without touching the cursor', async () => {
  const updateCalls: Array<[unknown, unknown]> = [];
  const addResult = { id: 0 };
  const store = {
    archival_memory_add: async () => addResult,
    archival_memory_update: async (vecId: unknown, newText: unknown) => {
      updateCalls.push([vecId, newText]);
      return { error: 'Entry length exceeds maximum length of 2000 characters.' };
    },
    archival_memory_remove: () => ({ status: 'ok' }),
    archival_memory_clear: () => ({ status: 'ok' }),
  };
  // 30 chars in a 40-char entry: a 5-char message fits, longer ones split.
  const packer = createBfclManagedArchivalPacker({ store, entryLimit: 40 });
  await packer.handle('archival_memory_add("x")');
  assert.deepEqual(packer.active(), { id: 0, length: 1 });
  assert.equal(await packer.handle('archival_memory_add("fits")'),
    '{"error": "Entry length exceeds maximum length of 2000 characters."}');
  assert.deepEqual(packer.active(), { id: 0, length: 1 });
  assert.deepEqual(updateCalls.at(-1), [0, 'x\nfits']);

  const overflow = 'word '.repeat(10).trim();
  assert.equal(await packer.handle(`archival_memory_add(${JSON.stringify(overflow)})`),
    '{"error": "Entry length exceeds maximum length of 2000 characters."}');
  assert.deepEqual(packer.active(), { id: 0, length: 1 });
  const splitCall = updateCalls.at(-1);
  assert.equal(splitCall?.[0], 0);
  assert.equal(String(splitCall?.[1]).startsWith('x\n'), true);
  assert.equal(String(splitCall?.[1]).length <= 40, true);
});

test('managed packer rejects malformed argument shapes that the upstream binder owns', async () => {
  const api = vectorWith();
  const packer = createBfclManagedArchivalPacker({ store: api });
  assert.equal(await packer.handle('archival_memory_add(other="x")'), null);
  assert.equal(await packer.handle('archival_memory_add("a", b=1)'), null);
  assert.equal(await packer.handle('archival_memory_remove()'), null);
  assert.equal(await packer.handle('archival_memory_update(foo=0, bar=1)'), null);
  assert.equal(await packer.handle('archival_memory_update(0, other=1)'), null);
  assert.equal(await packer.handle('archival_memory_update(vec_id=0, other=1)'), null);
  assert.equal(await packer.handle('archival_memory_update(foo=0, new_text="x")'), null);
  assert.equal(await packer.handle('archival_memory_update(0, new_text="x", extra=1)'), null);
  assert.throws(() => createBfclManagedArchivalPacker({ store: null } as never), TypeError);
});
