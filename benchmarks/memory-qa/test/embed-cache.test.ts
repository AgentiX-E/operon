import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MEMORY_QA_EMBEDDING_STORE_MAX_ENTRIES, MEMORY_QA_EMBEDDING_STORE_SCHEMA,
  createMemoryQaEmbeddingCache,
} from '../dist/index.js';
import type { MemoryQaEmbedder } from '../dist/index.js';

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'NO_THROW';
};

const asyncCodeOf = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'NO_THROW';
};

interface RecordingEmbedder extends MemoryQaEmbedder {
  readonly batches: readonly (readonly string[])[];
}

function recordingEmbedder(
  produce: (texts: readonly string[]) => unknown = (texts) => texts.map((text) => [text.length, 0.1]),
): RecordingEmbedder {
  const batches: (readonly string[])[] = [];
  return {
    batches,
    async embed(texts) {
      batches.push(texts);
      return produce(texts) as readonly (readonly number[])[];
    },
  };
}

function tempStore(): string {
  return join(mkdtempSync(join(tmpdir(), 'operon-embed-cache-')), 'nested', 'store.json');
}

test('embedding cache validates its options and embedder contract', () => {
  const embedder = recordingEmbedder();
  const storePath = tempStore();
  assert.equal(codeOf(() => createMemoryQaEmbeddingCache(null as never)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => createMemoryQaEmbeddingCache([] as never)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => createMemoryQaEmbeddingCache({
    embedder: null, storePath, model: 'embedding-3',
  } as never)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => createMemoryQaEmbeddingCache({
    embedder: { embed: 1 }, storePath, model: 'embedding-3',
  } as never)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => createMemoryQaEmbeddingCache({
    embedder, storePath: 5, model: 'embedding-3',
  } as never)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => createMemoryQaEmbeddingCache({
    embedder, storePath: '   ', model: 'embedding-3',
  } as never)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => createMemoryQaEmbeddingCache({
    embedder, storePath, model: '',
  } as never)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => createMemoryQaEmbeddingCache({
    embedder, storePath, model: 'embedding-3', maxEntries: 0,
  } as never)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => createMemoryQaEmbeddingCache({
    embedder, storePath, model: 'embedding-3', maxEntries: 1.5,
  } as never)), 'E_MEMORY_QA_INPUT');
  assert.equal(codeOf(() => createMemoryQaEmbeddingCache({
    embedder, storePath, model: 'embedding-3', maxEntries: MEMORY_QA_EMBEDDING_STORE_MAX_ENTRIES + 1,
  } as never)), 'E_MEMORY_QA_INPUT');
});

test('embedding cache embeds misses once, serves hits frozen and counts every request', async () => {
  const embedder = recordingEmbedder();
  const storePath = tempStore();
  const cache = createMemoryQaEmbeddingCache({ embedder, storePath, model: 'embedding-3' });
  assert.equal(existsSync(storePath), false);
  assert.deepEqual(await cache.embedder.embed([]), []);
  assert.deepEqual(cache.stats(), {
    calls: 1, textsRequested: 0, hits: 0, misses: 0, innerCalls: 0, stored: 0, capped: 0,
  });
  assert.equal(embedder.batches.length, 0);

  const first = await cache.embedder.embed(['alpha', 'beta', 'alpha']);
  assert.equal(embedder.batches.length, 1);
  assert.deepEqual([...embedder.batches[0]!], ['alpha', 'beta']);
  assert.deepEqual(first, [[5, 0.1], [4, 0.1], [5, 0.1]]);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first[0]), true);
  assert.equal(Object.isFrozen(embedder.batches[0]), true);

  const second = await cache.embedder.embed(['beta', 'gamma']);
  assert.equal(embedder.batches.length, 2);
  assert.deepEqual([...embedder.batches[1]!], ['gamma']);
  assert.deepEqual(second, [[4, 0.1], [5, 0.1]]);
  assert.deepEqual(cache.stats(), {
    calls: 3, textsRequested: 5, hits: 2, misses: 3, innerCalls: 2, stored: 3, capped: 0,
  });
});

test('embedding cache rejects malformed embed inputs without touching the inner embedder', async () => {
  const embedder = recordingEmbedder();
  const cache = createMemoryQaEmbeddingCache({ embedder, storePath: tempStore(), model: 'embedding-3' });
  assert.equal(await asyncCodeOf(() => cache.embedder.embed('alpha' as never)), 'E_MEMORY_QA_INPUT');
  assert.equal(await asyncCodeOf(() => cache.embedder.embed(['alpha', 7] as never)), 'E_MEMORY_QA_INPUT');
  assert.equal(embedder.batches.length, 0);
  assert.equal(cache.stats().calls, 0);
});

test('embedding cache validates inner vectors for shape, finiteness and dimension', async () => {
  const malformed: unknown[] = [
    'not-an-array',
    [['one']],
    [[]],
    [[1, 'two']],
    [[1, Number.NaN]],
    [[1, Number.POSITIVE_INFINITY]],
  ];
  for (const produced of malformed) {
    const cache = createMemoryQaEmbeddingCache({
      embedder: recordingEmbedder(() => produced), storePath: tempStore(), model: 'embedding-3',
    });
    assert.equal(await asyncCodeOf(() => cache.embedder.embed(['alpha'])), 'E_MEMORY_QA_INPUT');
    assert.equal(cache.stats().stored, 0);
  }
  const mismatched = createMemoryQaEmbeddingCache({
    embedder: recordingEmbedder((texts) => texts.map((_, index) => (index === 0 ? [1, 2] : [1, 2, 3]))),
    storePath: tempStore(),
    model: 'embedding-3',
  });
  assert.equal(await asyncCodeOf(() => mismatched.embedder.embed(['a', 'b'])), 'E_MEMORY_QA_INPUT');
  assert.equal(mismatched.stats().stored, 0);

  const growing = createMemoryQaEmbeddingCache({
    embedder: recordingEmbedder((texts) => texts.map((text) => (text === 'wide' ? [1, 2, 3] : [1, 2]))),
    storePath: tempStore(),
    model: 'embedding-3',
  });
  assert.deepEqual(await growing.embedder.embed(['narrow']), [[1, 2]]);
  assert.equal(await asyncCodeOf(() => growing.embedder.embed(['wide'])), 'E_MEMORY_QA_INPUT');
});

test('embedding cache flush writes lossless little-endian vectors and reloads without calls', async () => {
  const storePath = tempStore();
  const special = [0.1, 0.2, 1 / 3, -0, 1e-300, 123456789.125];
  const embedder = recordingEmbedder((texts) => texts.map(
    (text) => (text === 'exact' ? special : [text.length, 0, 0, 0, 0, 0]),
  ));
  const cache = createMemoryQaEmbeddingCache({ embedder, storePath, model: 'embedding-3' });
  assert.deepEqual(cache.flush(), { written: false, entries: 0, bytes: 0 });
  const cold = await cache.embedder.embed(['exact', 'other', 'exact']);
  const flushed = cache.flush();
  assert.equal(flushed.written, true);
  assert.equal(flushed.entries, 2);
  assert.ok(flushed.bytes > 0);
  assert.equal(existsSync(storePath), true);
  assert.deepEqual(cache.flush(), { written: false, entries: 2, bytes: 0 });

  const raw = JSON.parse(readFileSync(storePath, 'utf8'));
  assert.equal(raw.schema, MEMORY_QA_EMBEDDING_STORE_SCHEMA);
  assert.equal(raw.model, 'embedding-3');
  assert.equal(raw.dimension, 6);
  assert.deepEqual(Object.keys(raw.vectors), [...Object.keys(raw.vectors)].sort());

  const warmEmbedder = recordingEmbedder(() => {
    throw new Error('warm cache must not call the provider');
  });
  const warm = createMemoryQaEmbeddingCache({ embedder: warmEmbedder, storePath, model: 'embedding-3' });
  const warmed = await warm.embedder.embed(['other', 'exact']);
  assert.equal(warmEmbedder.batches.length, 0);
  assert.deepEqual(warmed, [[5, 0, 0, 0, 0, 0], cold[0]]);
  assert.deepEqual(Object.keys(warm.stats()).length, 7);
  assert.equal(warm.stats().stored, 2);
  assert.equal(warm.stats().hits, 2);
  assert.equal(warm.stats().misses, 0);
});

test('embedding cache caps persisted vectors and still returns capped misses', async () => {
  const storePath = tempStore();
  const embedder = recordingEmbedder();
  const cache = createMemoryQaEmbeddingCache({
    embedder, storePath, model: 'embedding-3', maxEntries: 2,
  });
  const values = await cache.embedder.embed(['aa', 'bbb', 'cccc']);
  assert.deepEqual(values, [[2, 0.1], [3, 0.1], [4, 0.1]]);
  assert.equal(cache.stats().capped, 1);
  assert.equal(cache.stats().stored, 2);
  assert.equal(cache.flush().entries, 2);
  const again = await cache.embedder.embed(['cccc']);
  assert.equal(embedder.batches.length, 2);
  assert.deepEqual(again, [[4, 0.1]]);
  assert.equal(cache.stats().misses, 4);
  assert.equal(cache.stats().hits, 0);
});

test('embedding cache refuses corrupt or mismatched store files', () => {
  const embedder = recordingEmbedder();
  const base = join(mkdtempSync(join(tmpdir(), 'operon-embed-store-')), 'store.json');
  const write = (payload: unknown): void => writeFileSync(base, typeof payload === 'string' ? payload : JSON.stringify(payload));
  const open = (model = 'embedding-3'): unknown =>
    createMemoryQaEmbeddingCache({ embedder, storePath: base, model });

  write('{not json');
  assert.equal(codeOf(() => open()), 'E_MEMORY_QA_INPUT');
  write([]);
  assert.equal(codeOf(() => open()), 'E_MEMORY_QA_INPUT');
  write({ schema: 'other/v1', model: 'embedding-3', dimension: 2, vectors: {} });
  assert.equal(codeOf(() => open()), 'E_MEMORY_QA_INPUT');
  write({ schema: MEMORY_QA_EMBEDDING_STORE_SCHEMA, model: 'other-model', dimension: 2, vectors: {} });
  assert.equal(codeOf(() => open()), 'E_MEMORY_QA_INPUT');
  write({ schema: MEMORY_QA_EMBEDDING_STORE_SCHEMA, model: 'embedding-3', dimension: 0, vectors: {} });
  assert.equal(codeOf(() => open()), 'E_MEMORY_QA_INPUT');
  write({ schema: MEMORY_QA_EMBEDDING_STORE_SCHEMA, model: 'embedding-3', dimension: '2', vectors: {} });
  assert.equal(codeOf(() => open()), 'E_MEMORY_QA_INPUT');
  write({ schema: MEMORY_QA_EMBEDDING_STORE_SCHEMA, model: 'embedding-3', dimension: 2, vectors: [] });
  assert.equal(codeOf(() => open()), 'E_MEMORY_QA_INPUT');
  write({
    schema: MEMORY_QA_EMBEDDING_STORE_SCHEMA, model: 'embedding-3', dimension: 1,
    vectors: { short: 'AAAA' },
  });
  assert.equal(codeOf(() => open()), 'E_MEMORY_QA_INPUT');
  write({
    schema: MEMORY_QA_EMBEDDING_STORE_SCHEMA, model: 'embedding-3', dimension: 1,
    vectors: { ['a'.repeat(64)]: 5 },
  });
  assert.equal(codeOf(() => open()), 'E_MEMORY_QA_INPUT');
  write({
    schema: MEMORY_QA_EMBEDDING_STORE_SCHEMA, model: 'embedding-3', dimension: 1,
    vectors: { ['a'.repeat(64)]: 'AAAA' },
  });
  assert.equal(codeOf(() => open()), 'E_MEMORY_QA_INPUT');
  const nonFinite = Buffer.alloc(8);
  new DataView(nonFinite.buffer).setFloat64(0, Number.NaN, true);
  write({
    schema: MEMORY_QA_EMBEDDING_STORE_SCHEMA, model: 'embedding-3', dimension: 1,
    vectors: { ['b'.repeat(64)]: nonFinite.toString('base64') },
  });
  assert.equal(codeOf(() => open()), 'E_MEMORY_QA_INPUT');

  const valid = join(mkdtempSync(join(tmpdir(), 'operon-embed-valid-')), 'sub', 'store.json');
  mkdirSync(join(valid, '..'), { recursive: true });
  writeFileSync(valid, JSON.stringify({
    schema: MEMORY_QA_EMBEDDING_STORE_SCHEMA,
    model: 'embedding-3',
    dimension: 1,
    vectors: {},
  }));
  const emptyStore = createMemoryQaEmbeddingCache({ embedder, storePath: valid, model: 'embedding-3' });
  assert.equal(emptyStore.stats().stored, 0);
  assert.equal(emptyStore.flush().written, false);
});
