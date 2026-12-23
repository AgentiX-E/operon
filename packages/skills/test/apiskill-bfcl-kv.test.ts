import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  BFCL_MEMORY_KV_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH, BFCL_MEMORY_KV_MAX_ARCHIVAL_MEMORY_SIZE,
  BFCL_MEMORY_KV_MAX_CORE_MEMORY_ENTRY_LENGTH, BFCL_MEMORY_KV_MAX_CORE_MEMORY_SIZE,
  MemoryAPI_kv, createBfclWorld, dumpBfclKvCoreMemory,
} from '../dist/index.js';

interface KvSequence {
  calls: string[];
  results: string[];
  stepDigests: string[];
}

interface KvFixture {
  upstream: string;
  memoryKv: KvSequence[];
}

const fixture = JSON.parse(readFileSync(
  new URL('./fixtures/bfcl-kv-parity.json', import.meta.url),
  'utf8',
)) as KvFixture;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : 1));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

test('MemoryAPI_kv replays the pinned upstream oracle step for step', async () => {
  let stepsChecked = 0;
  for (const [index, sequence] of fixture.memoryKv.entries()) {
    const world = createBfclWorld({ involvedClasses: ['MemoryAPI_kv'] });
    for (const [step, call] of sequence.calls.entries()) {
      const actual = await world.executeOne(call);
      assert.equal(actual, sequence.results[step],
        `kv sequence ${index} step ${step}: ${call.slice(0, 80)}`);
      const state = world.state().MemoryAPI_kv;
      const digest = createHash('sha256').update(canonicalJson(state), 'utf8').digest('hex');
      assert.equal(digest, sequence.stepDigests[step],
        `kv sequence ${index} step ${step} state: ${call.slice(0, 80)}`);
      stepsChecked += 1;
    }
  }
  assert.ok(fixture.memoryKv.length >= 40, `expected 40 sequences, got ${fixture.memoryKv.length}`);
  assert.ok(stepsChecked >= 560, `expected 560 replayed steps, got ${stepsChecked}`);
});

test('MemoryAPI_kv exposes the upstream limits and state layout', async () => {
  assert.equal(BFCL_MEMORY_KV_MAX_CORE_MEMORY_SIZE, 7);
  assert.equal(BFCL_MEMORY_KV_MAX_CORE_MEMORY_ENTRY_LENGTH, 300);
  assert.equal(BFCL_MEMORY_KV_MAX_ARCHIVAL_MEMORY_SIZE, 50);
  assert.equal(BFCL_MEMORY_KV_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH, 2000);
  const world = createBfclWorld({
    involvedClasses: ['MemoryAPI_kv'],
    initialConfig: {
      MemoryAPI_kv: {
        core_memory: { user_name: 'Alice', count: 3 },
        archival_memory: 'not-a-map',
      },
    },
  });
  assert.deepEqual(world.state().MemoryAPI_kv, {
    core_memory: { user_name: 'Alice', count: '3' },
    archival_memory: {},
  });
  assert.equal(await world.executeOne("core_memory_retrieve('user_name')"), '{"value": "Alice"}');
  assert.equal(await world.executeOne('core_memory_retrieve_all()'),
    '{"user_name": "Alice", "count": "3"}');
});

test('MemoryAPI_kv enforces core memory limits, key format and uniqueness', async () => {
  const world = createBfclWorld({ involvedClasses: ['MemoryAPI_kv'] });
  assert.equal(await world.executeOne("core_memory_add('Name', 'Alice')"),
    '{"error": "Key must be in snake_case format and cannot contain spaces."}');
  assert.equal(await world.executeOne("core_memory_add('name', 1)"), '{"status": "Key-value pair added."}');
  assert.equal(await world.executeOne("core_memory_add('name', 'Bob')"), '{"error": "Key name must be unique."}');
  assert.equal(await world.executeOne(`core_memory_add('big', ${JSON.stringify('x'.repeat(301))})`),
    '{"error": "Entry is too long. Please shorten the entry to less than 300 characters."}');
  assert.equal(await world.executeOne(`core_memory_replace('name', ${JSON.stringify('x'.repeat(301))})`),
    '{"error": "Entry is too long. Please shorten the entry to less than 300 characters."}');
  assert.equal(await world.executeOne("core_memory_replace('missing', 'x')"), '{"error": "Key not found."}');
  assert.equal(await world.executeOne("core_memory_replace('name', 'Bob')"), '{"status": "Key replaced."}');
  assert.equal(await world.executeOne('core_memory_remove(123)'), '{"error": "Key not found."}');
  assert.equal(await world.executeOne("core_memory_remove('name')"), '{"status": "Key removed."}');
  assert.equal(await world.executeOne("core_memory_remove('name')"), '{"error": "Key not found."}');
  for (let index = 0; index < 7; index += 1) {
    await world.executeOne(`core_memory_add('k_${index}', 'v')`);
  }
  assert.equal(await world.executeOne("core_memory_add('k_7', 'v')"),
    '{"error": "Core memory is full. Please clear some entries."}');
  assert.deepEqual(JSON.parse(await world.executeOne('core_memory_list_keys()')).keys.length, 7);
  assert.equal(await world.executeOne('core_memory_clear()'), '{"status": "Short term memory cleared."}');
  assert.deepEqual(JSON.parse(await world.executeOne('core_memory_list_keys()')).keys, []);
});

test('MemoryAPI_kv enforces archival memory limits', async () => {
  const world = createBfclWorld({ involvedClasses: ['MemoryAPI_kv'] });
  assert.equal(await world.executeOne(`archival_memory_add('big', ${JSON.stringify('x'.repeat(2001))})`),
    '{"error": "Entry is too long. Please shorten the entry to less than 2000 characters."}');
  assert.equal(await world.executeOne("archival_memory_add('bad key', 'v')"),
    '{"error": "Key must be in snake_case format and cannot contain spaces."}');
  assert.equal(await world.executeOne("archival_memory_add('note', 'one')"), '{"status": "Key added."}');
  assert.equal(await world.executeOne("archival_memory_add('note', 'two')"), '{"error": "Key name must be unique."}');
  assert.equal(await world.executeOne(`archival_memory_replace('note', ${JSON.stringify('x'.repeat(2001))})`),
    '{"error": "Entry is too long. Please shorten the entry to less than 2000 characters."}');
  assert.equal(await world.executeOne("archival_memory_replace('missing', 'x')"), '{"error": "Key not found."}');
  assert.equal(await world.executeOne("archival_memory_replace('note', 'two')"), '{"status": "Key replaced."}');
  assert.equal(await world.executeOne("archival_memory_retrieve('note')"), '{"value": "two"}');
  assert.equal(await world.executeOne("archival_memory_retrieve('missing')"), '{"error": "Key not found."}');
  assert.equal(await world.executeOne('archival_memory_retrieve(7)'), '{"error": "Key not found."}');
  assert.equal(await world.executeOne("archival_memory_remove('note')"), '{"status": "Key removed."}');
  assert.equal(await world.executeOne("archival_memory_remove('note')"), '{"error": "Key not found."}');
  assert.equal(await world.executeOne("archival_memory_add('a_1', 'one')"), '{"status": "Key added."}');
  assert.deepEqual(JSON.parse(await world.executeOne('archival_memory_list_keys()')).keys, ['a_1']);
  assert.equal(await world.executeOne('archival_memory_clear()'), '{"status": "Long term memory cleared."}');
  assert.deepEqual(JSON.parse(await world.executeOne('archival_memory_list_keys()')).keys, []);
  for (let index = 0; index < 50; index += 1) {
    await world.executeOne(`archival_memory_add('key_${index}', 'v')`);
  }
  assert.equal(await world.executeOne("archival_memory_add('overflow', 'v')"),
    '{"error": "Long term memory is full. Please clear some entries."}');
});

test('MemoryAPI_kv key search ranks with BM25Plus and validates the slice bound', async () => {
  const world = createBfclWorld({ involvedClasses: ['MemoryAPI_kv'] });
  await world.executeOne("core_memory_add('user_name', 'v')");
  await world.executeOne("core_memory_add('user_city', 'v')");
  await world.executeOne("core_memory_add('hobby', 'v')");
  const ranked: unknown = JSON.parse(await world.executeOne("core_memory_key_search('user name', 2)"));
  assert.deepEqual((ranked as { ranked_results: unknown[] }).ranked_results.map((pair) => (pair as [number, string])[1]),
    ['user_name', 'user_city']);
  const defaultK: unknown = JSON.parse(await world.executeOne("core_memory_key_search('user')"));
  assert.equal((defaultK as { ranked_results: unknown[] }).ranked_results.length, 3);
  const negative: unknown = JSON.parse(await world.executeOne("core_memory_key_search('user', -1)"));
  assert.equal((negative as { ranked_results: unknown[] }).ranked_results.length, 2);
  assert.equal(await world.executeOne("core_memory_key_search('user', 1.5)"),
    'Error during execution: slice indices must be integers or None or have an __index__ method');
  await world.executeOne("archival_memory_add('ticket_42', 'v')");
  const archival: unknown = JSON.parse(await world.executeOne("archival_memory_key_search('ticket', 1)"));
  assert.deepEqual((archival as { ranked_results: unknown[] }).ranked_results.map((pair) => (pair as [number, string])[1]),
    ['ticket_42']);
  const emptyWorld = createBfclWorld({ involvedClasses: ['MemoryAPI_kv'] });
  assert.equal(await emptyWorld.executeOne("core_memory_key_search('x')"),
    'Error during execution: division by zero');
});

test('dumpBfclKvCoreMemory mirrors the upstream indented JSON dump', async () => {
  assert.equal(dumpBfclKvCoreMemory({}), 'There is no content in the core memory at this point.');
  assert.equal(MemoryAPI_kv.name, 'MemoryAPI_kv');
  assert.equal(dumpBfclKvCoreMemory({ user_name: 'Alice "A"', note: 'line\n😀' }),
    '{\n    "user_name": "Alice \\"A\\"",\n    "note": "line\\n\\ud83d\\ude00"\n}');
});
