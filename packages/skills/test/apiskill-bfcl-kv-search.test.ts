import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryAPI_kv, createBfclKvSearchValues } from '../dist/index.js';

function kvWith(entries: Record<string, string> = {}): MemoryAPI_kv {
  const api = new MemoryAPI_kv();
  api.archival_memory = { ...entries };
  return api;
}

test('kv search values enricher validates its store', () => {
  assert.throws(() => createBfclKvSearchValues(null as never), /needs a store object/);
  assert.throws(() => createBfclKvSearchValues({ store: 5 } as never), /needs a store object/);
  assert.throws(() => createBfclKvSearchValues({ store: {} } as never), /missing archival_memory_key_search/);
  assert.throws(
    () => createBfclKvSearchValues({
      store: { archival_memory_key_search: () => ({ ranked_results: [] }) },
    } as never),
    /missing archival_memory/,
  );
  const api = kvWith({ turn_1_alpha: 'alpha' });
  assert.throws(() => createBfclKvSearchValues({ store: api, rank: 'hybrid' } as never), /rank must be key or value/);
});

test('kv search values enricher returns the ranked keys together with their stored values', () => {
  const api = kvWith({
    turn_1_alpha_beta: 'alpha beta gamma',
    turn_2_delta_alpha: 'delta alpha',
    turn_3_other: 'unrelated text',
  });
  const enricher = createBfclKvSearchValues({ store: api });
  const ranked = JSON.parse(enricher.handle('archival_memory_key_search("alpha beta", 2)')!) as {
    ranked_results: Array<[number, string]>;
    results: Array<{ key: string; value: string }>;
  };
  assert.deepEqual(ranked.ranked_results.map(([, key]) => key), ['turn_1_alpha_beta', 'turn_2_delta_alpha']);
  assert.deepEqual(ranked.results, [
    { key: 'turn_1_alpha_beta', value: 'alpha beta gamma' },
    { key: 'turn_2_delta_alpha', value: 'delta alpha' },
  ]);

  const keywordCall = JSON.parse(enricher.handle('archival_memory_key_search(query="delta", k=1)')!) as {
    results: Array<{ key: string; value: string }>;
  };
  assert.deepEqual(keywordCall.results, [{ key: 'turn_2_delta_alpha', value: 'delta alpha' }]);

  const defaultK = JSON.parse(enricher.handle('archival_memory_key_search("alpha")')!) as {
    results: Array<{ key: string; value: string }>;
  };
  assert.equal(defaultK.results.length, 3);

  const keywordQueryOnly = JSON.parse(enricher.handle('archival_memory_key_search(query="alpha")')!) as {
    results: Array<{ key: string; value: string }>;
  };
  assert.equal(keywordQueryOnly.results.length, 3);
});

test('kv search values enricher leaves malformed and unrelated calls to the upstream executor', () => {
  const api = kvWith({ turn_1_alpha: 'alpha' });
  const enricher = createBfclKvSearchValues({ store: api });
  const ignored: unknown[] = [
    null,
    'not a call',
    'archival_memory_retrieve("turn_1_alpha")',
    'core_memory_key_search("alpha", 2)',
    'archival_memory_key_search()',
    'archival_memory_key_search(1)',
    'archival_memory_key_search("alpha", 2, "extra")',
    'archival_memory_key_search("alpha", k=2)',
    'archival_memory_key_search(query="alpha", other=2)',
    'archival_memory_key_search("alpha", k=1.5)',
    'archival_memory_key_search("alpha", k="two")',
    'archival_memory_key_search("alpha", 1.5)',
    'archival_memory_key_search("alpha", "two")',
  ];
  for (const call of ignored) assert.equal(enricher.handle(call), null, String(call));
});

test('kv search values enricher ranks every stored entry by key and value tokens when rank is value', () => {
  const api = kvWith({
    turn_1_notes: 'alpha beta gamma',
    turn_2_notes: 'delta alpha',
    turn_3_notes: 'unrelated text',
  });
  const keyEnricher = createBfclKvSearchValues({ store: api });
  const keyRanked = JSON.parse(keyEnricher.handle('archival_memory_key_search("delta", 2)')!) as {
    ranked_results: Array<[number, string]>;
    results: Array<{ key: string; value: string }>;
  };
  // No key contains "delta", so every key-only score is zero and insertion order wins.
  assert.deepEqual(keyRanked.results.map((entry) => entry.key), ['turn_1_notes', 'turn_2_notes']);

  const valueEnricher = createBfclKvSearchValues({ store: api, rank: 'value' });
  const valueRanked = JSON.parse(valueEnricher.handle('archival_memory_key_search("delta", 2)')!) as {
    ranked_results: Array<[number, string]>;
    results: Array<{ key: string; value: string }>;
  };
  assert.deepEqual(valueRanked.results, [
    { key: 'turn_2_notes', value: 'delta alpha' },
    { key: 'turn_1_notes', value: 'alpha beta gamma' },
  ]);
  assert.equal(typeof valueRanked.ranked_results[0]![0], 'number');
  assert.ok(valueRanked.ranked_results[0]![0] > valueRanked.ranked_results[1]![0]);
});

test('kv search values value ranking matches key tokens and Python k slicing', () => {
  const entries: Record<string, string> = {};
  for (let seq = 1; seq <= 7; seq += 1) entries[`turn_${seq}_note`] = 'alpha shared';
  const enricher = createBfclKvSearchValues({ store: kvWith(entries), rank: 'value' });

  const defaultK = JSON.parse(enricher.handle('archival_memory_key_search("alpha")')!) as {
    results: Array<{ key: string; value: string }>;
  };
  assert.deepEqual(defaultK.results.map((entry) => entry.key), [
    'turn_1_note', 'turn_2_note', 'turn_3_note', 'turn_4_note', 'turn_5_note',
  ]);

  const keyword = JSON.parse(enricher.handle('archival_memory_key_search(query="note", k=2)')!) as {
    results: Array<{ key: string; value: string }>;
  };
  assert.deepEqual(keyword.results.map((entry) => entry.key), ['turn_1_note', 'turn_2_note']);

  const negative = JSON.parse(enricher.handle('archival_memory_key_search("alpha", -2)')!) as {
    results: Array<{ key: string; value: string }>;
  };
  assert.deepEqual(negative.results.map((entry) => entry.key), [
    'turn_1_note', 'turn_2_note', 'turn_3_note', 'turn_4_note', 'turn_5_note',
  ]);

  const zero = JSON.parse(enricher.handle('archival_memory_key_search("alpha", 0)')!) as {
    ranked_results: Array<[number, string]>;
    results: Array<{ key: string; value: string }>;
  };
  assert.deepEqual(zero.ranked_results, []);
  assert.deepEqual(zero.results, []);
});

test('kv search values value ranking rejects malformed calls and an empty store', () => {
  const enricher = createBfclKvSearchValues({ store: kvWith({ turn_1_alpha: 'alpha' }), rank: 'value' });
  const ignored: unknown[] = [
    'archival_memory_key_search("alpha", k=1.5)',
    'archival_memory_key_search("alpha", 1.5)',
    'archival_memory_key_search(5)',
    'archival_memory_key_search(query="alpha", other=2)',
  ];
  for (const call of ignored) assert.equal(enricher.handle(call), null, String(call));

  const empty = createBfclKvSearchValues({ store: kvWith({}), rank: 'value' });
  assert.throws(() => empty.handle('archival_memory_key_search("alpha", 3)'), /division by zero/);
});
