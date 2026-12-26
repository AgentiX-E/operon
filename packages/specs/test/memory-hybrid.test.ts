import test from 'node:test';
import assert from 'node:assert/strict';
import * as specs from '../dist/index.js';

type Embedder = specs.MemoryEmbedder;

function rejectsTypeError(action: () => unknown, pattern: RegExp): void {
  assert.throws(action, (error: unknown) => error instanceof TypeError && pattern.test(error.message));
}

async function rejectsAsyncTypeError(action: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(action, (error: unknown) => error instanceof TypeError && pattern.test(error.message));
}

test('memoryVectorSimilarity validates vectors and computes cosine similarity', () => {
  assert.equal(specs.memoryVectorSimilarity([1, 0], [1, 0]), 1);
  assert.equal(specs.memoryVectorSimilarity([1, 0], [0, 1]), 0);
  assert.equal(specs.memoryVectorSimilarity([1, 0], [-1, 0]), -1);
  assert.equal(specs.memoryVectorSimilarity([0, 0], [1, 2]), 0);
  assert.equal(specs.MEMORY_RRF_K, 60);

  for (const bad of [[], [1, 'x'], [Number.NaN], [Number.POSITIVE_INFINITY], 'nope', null, [1]]) {
    rejectsTypeError(
      () => specs.memoryVectorSimilarity(bad as never, [1, 0]),
      /equal-length non-empty finite numeric vectors/,
    );
  }
  rejectsTypeError(
    () => specs.memoryVectorSimilarity([1, 0], [1, 0, 0]),
    /equal-length non-empty finite numeric vectors/,
  );
});

test('rankMemoryEntriesBySimilarity ranks positive cosine matches and skips invalid vectors', () => {
  const entries = [
    { id: 'near', text: 'a' },
    { id: 'far', text: 'b' },
    { id: 'negative', text: 'c' },
    { id: 'orthogonal', text: 'd' },
    { id: 'missing', text: 'e' },
    { id: 'dimension', text: 'f' },
    { id: 'zero', text: 'g' },
    { id: 'malformed', text: 'h' },
  ];
  const vectors = new Map<string, readonly number[]>([
    ['near', [1, 0]],
    ['far', [0.2, 0.8]],
    ['negative', [-1, 0]],
    ['orthogonal', [0, 1]],
    ['dimension', [1, 0, 0]],
    ['zero', [0, 0]],
    ['malformed', []],
  ]);
  const ranked = specs.rankMemoryEntriesBySimilarity(entries, vectors, [1, 0], 8);
  assert.deepEqual(ranked.map((row) => row.entry.id), ['near', 'far']);
  assert.equal(Object.isFrozen(ranked), true);
  assert.equal(Object.isFrozen(ranked[0]), true);
  assert.ok(Math.abs(ranked[0]!.score - 1) < 1e-12);
  assert.ok(ranked[1]!.score > 0 && ranked[1]!.score < 1);

  // Limit truncates; ties break on ascending id.
  assert.deepEqual(specs.rankMemoryEntriesBySimilarity(entries, vectors, [1, 0], 1).map((row) => row.entry.id), ['near']);
  const tied = specs.rankMemoryEntriesBySimilarity([
    { id: 'b', text: 'b' },
    { id: 'a', text: 'a' },
  ], new Map([['a', [1, 0]], ['b', [1, 0]]]), [1, 0], 2);
  assert.deepEqual(tied.map((row) => row.entry.id), ['a', 'b']);
  assert.equal(tied[0]!.score, tied[1]!.score);
  // Duplicate ids with the same score exercise the generator-equal branch.
  const twins = specs.rankMemoryEntriesBySimilarity([
    { id: 'twin', text: 'a' },
    { id: 'twin', text: 'b' },
  ], new Map([['twin', [1, 0]]]), [1, 0], 2);
  assert.deepEqual(twins.map((row) => row.entry.id), ['twin', 'twin']);
  assert.equal(twins[0]!.score, twins[1]!.score);
  // Already-ordered ties exercise the descending-id comparator branch.
  const ascending = specs.rankMemoryEntriesBySimilarity([
    { id: 'a', text: 'a' },
    { id: 'b', text: 'b' },
    { id: 'c', text: 'c' },
  ], new Map([['a', [1, 0]], ['b', [1, 0]], ['c', [1, 0]]]), [1, 0], 3);
  assert.deepEqual(ascending.map((row) => row.entry.id), ['a', 'b', 'c']);

  assert.deepEqual(specs.rankMemoryEntriesBySimilarity([], vectors, [1, 0], 3), []);
  assert.deepEqual(specs.rankMemoryEntriesBySimilarity(entries, vectors, [1, 0], 0), []);
  for (const bad of [[], [Number.NaN], null, 'x']) {
    rejectsTypeError(
      () => specs.rankMemoryEntriesBySimilarity(entries, vectors, bad as never, 3),
      /non-empty finite query vector/,
    );
  }
});

test('rankMemoryEntriesHybrid fuses BM25 and cosine ranks through RRF', () => {
  const entries = [
    { id: 'both', text: 'alpha' },
    { id: 'lexical', text: 'alpha' },
    { id: 'semantic', text: 'omega' },
    { id: 'neither', text: 'gamma' },
  ];
  // `both` matches lexically (tied with `lexical`) and semantically (best);
  // `semantic` has an unrelated token but the closest vector.
  const vectors = new Map<string, readonly number[]>([
    ['both', [1, 0]],
    ['lexical', [0, 1]],
    ['semantic', [0.9, 0.1]],
  ]);
  const ranked = specs.rankMemoryEntriesHybrid(entries, 'alpha', vectors, [1, 0], 10);
  assert.deepEqual(ranked.map((row) => row.entry.id), ['both', 'lexical', 'semantic']);
  assert.equal(Object.isFrozen(ranked), true);
  assert.equal(Object.isFrozen(ranked[0]), true);
  // `both` is rank 1 in both lists; `lexical` and `semantic` each appear at
  // rank 2 of one list, so they tie on 1/62 and order by ascending id.
  assert.ok(Math.abs(ranked[0]!.score - 2 / 61) < 1e-12);
  assert.ok(Math.abs(ranked[1]!.score - 1 / 62) < 1e-12);
  assert.equal(ranked[1]!.score, ranked[2]!.score);
  assert.equal(ranked.some((row) => row.entry.id === 'neither'), false);

  const custom = specs.rankMemoryEntriesHybrid(entries, 'alpha', vectors, [1, 0], 10, 1);
  assert.ok(Math.abs(custom[0]!.score - 1) < 1e-12);

  // A lexical-only ranking still yields strict lexical order.
  const lexicalOnly = specs.rankMemoryEntriesHybrid(entries, 'alpha', new Map(), [1, 0], 10);
  assert.deepEqual(lexicalOnly.map((row) => row.entry.id), ['both', 'lexical']);

  // Ties on equal fused scores break by ascending id.
  const tied = specs.rankMemoryEntriesHybrid([
    { id: 'b', text: 'alpha' },
    { id: 'a', text: 'alpha' },
  ], 'alpha', new Map(), [1, 0], 2);
  assert.deepEqual(tied.map((row) => row.entry.id), ['a', 'b']);

  // The same id paired with equal fused scores keeps both entries and breaks
  // the tie through the generator-equal comparator branch.
  const twinTie = specs.rankMemoryEntriesHybrid([
    { id: 'twin', text: 'alpha beta' },
    { id: 'twin', text: 'alpha alpha alpha' },
  ], 'alpha', new Map([['twin', [1, 0]]]), [1, 0], 2);
  assert.equal(twinTie.length, 2);
  assert.deepEqual(twinTie.map((row) => row.entry.id), ['twin', 'twin']);
  assert.equal(twinTie[0]!.score, twinTie[1]!.score);

  // `a` is rank 2 lexically and rank 1 semantically, `b` the reverse, so both
  // fuse to the same score and the ascending-id comparator branch runs.
  const swapped = specs.rankMemoryEntriesHybrid([
    { id: 'b', text: 'alpha' },
    { id: 'a', text: 'alpha beta' },
  ], 'alpha', new Map([['a', [1, 0]], ['b', [0.2, 0.8]]]), [1, 0], 2);
  assert.deepEqual(swapped.map((row) => row.entry.id), ['a', 'b']);
  assert.equal(swapped[0]!.score, swapped[1]!.score);

  assert.deepEqual(specs.rankMemoryEntriesHybrid(entries, 'alpha', vectors, [1, 0], 1).map((row) => row.entry.id), ['both']);
  assert.deepEqual(specs.rankMemoryEntriesHybrid([], 'alpha', vectors, [1, 0], 5), []);
  assert.deepEqual(specs.rankMemoryEntriesHybrid(entries, 'alpha', vectors, [1, 0], 0), []);
  for (const badK of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '60']) {
    rejectsTypeError(
      () => specs.rankMemoryEntriesHybrid(entries, 'alpha', vectors, [1, 0], 5, badK as never),
      /rrfK must be a positive finite number/,
    );
  }
  rejectsTypeError(
    () => specs.rankMemoryEntriesHybrid(entries, 'alpha', vectors, [] as never, 5),
    /non-empty finite query vector/,
  );
});

function vectorFor(text: string): readonly number[] {
  if (text.includes('dinner') || text.includes('meal')) return [1, 0];
  if (text.includes('dance') || text.includes('party')) return [0, 1];
  return [0.5, 0.5];
}

function countingEmbedder(): { embedder: Embedder; calls: string[][] } {
  const calls: string[][] = [];
  const embedder: Embedder = {
    async embed(texts) {
      calls.push([...texts]);
      return texts.map((text) => vectorFor(text));
    },
  };
  return { embedder, calls };
}

test('createMemoryRecallRanker validates options and defaults to lexical mode', async () => {
  for (const bad of [null, 5, 'x', []]) {
    rejectsTypeError(() => specs.createMemoryRecallRanker(bad), /options must be an object/);
  }
  rejectsTypeError(
    () => specs.createMemoryRecallRanker({ extra: true }),
    /unknown fields: extra/,
  );
  for (const bad of [5, 'embed', [], {}, { embed: 1 }]) {
    rejectsTypeError(
      () => specs.createMemoryRecallRanker({ embedder: bad }),
      /embedder must provide embed\(texts\)/,
    );
  }

  const lexical = specs.createMemoryRecallRanker();
  assert.equal(lexical.mode, 'lexical');
  const entries = [
    { id: 'a', text: 'alpha beta' },
    { id: 'b', text: 'alpha' },
    { id: 'c', text: 'gamma' },
  ];
  const ranked = await lexical.recall(entries, 'alpha', 2);
  assert.deepEqual(ranked, specs.rankMemoryEntries(entries, 'alpha', 2));
  assert.equal((specs.createMemoryRecallRanker({ embedder: null })).mode, 'lexical');
});

test('createMemoryRecallRanker embeds once per text, caches vectors and fuses recall ranks', async () => {
  const { embedder, calls } = countingEmbedder();
  const ranker = specs.createMemoryRecallRanker({ embedder });
  assert.equal(ranker.mode, 'hybrid');
  const entries = [
    { id: 'meal', text: 'We had dinner together' },
    { id: 'party', text: 'The dance party was loud' },
    { id: 'other', text: 'The weather is nice' },
  ];
  assert.deepEqual(await ranker.recall(entries, 'who was at the dinner?', 0), []);
  assert.deepEqual(await ranker.recall([], 'who was at the dinner?', 3), []);
  assert.equal(calls.length, 0);

  const first = await ranker.recall(entries, 'who was at the dinner?', 3);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['who was at the dinner?', 'We had dinner together', 'The dance party was loud', 'The weather is nice']);
  // `party` has no lexical overlap but the closest non-dinner vector and is
  // recalled through the semantic ranking; `meal` outranks it.
  assert.equal(first[0]!.entry.id, 'meal');
  assert.equal(first.some((row) => row.entry.id === 'party' || row.entry.id === 'other'), true);
  assert.equal(Object.isFrozen(first), true);

  // A repeated recall over the same entries + query reuses every cached vector.
  const second = await ranker.recall(entries, 'who was at the dinner?', 3);
  assert.equal(calls.length, 1);
  assert.deepEqual(second, first);

  // One new entry only embeds that entry's text.
  const extended = [...entries, { id: 'dance', text: 'Dance all night' }];
  await ranker.recall(extended, 'who was at the dinner?', 4);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ['Dance all night']);

  // A new query embeds only the query text.
  await ranker.recall(extended, 'where was the party?', 4);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], ['where was the party?']);
});

test('createMemoryRecallRanker refuses malformed embedder responses', async () => {
  const entries = [{ id: 'a', text: 'beta' }];
  const badResponses: unknown[] = [
    null,
    'nope',
    [],
    [[1, 0]],
    [[]],
    [[1, 'x']],
    [[Number.NaN]],
    [5],
  ];
  for (const response of badResponses) {
    const embedder = { embed: async () => response } as unknown as Embedder;
    const ranker = specs.createMemoryRecallRanker({ embedder });
    await rejectsAsyncTypeError(
      () => ranker.recall(entries, 'alpha', 2),
      /memory embedder must return/,
    );
  }
  // Right vector count, malformed vectors: each element is rejected.
  for (const vector of [[], [1, 'x'], [Number.NaN], [Number.POSITIVE_INFINITY], 5, null]) {
    const embedder = { embed: async () => [[1, 0], vector] } as unknown as Embedder;
    const ranker = specs.createMemoryRecallRanker({ embedder });
    await rejectsAsyncTypeError(
      () => ranker.recall(entries, 'alpha', 2),
      /non-empty finite numeric vectors/,
    );
  }

  const growing = {
    calls: 0,
    async embed(texts: readonly string[]) {
      this.calls += 1;
      return texts.map(() => (this.calls === 1 ? [1, 0] : [1, 0, 0]));
    },
  };
  const ranker = specs.createMemoryRecallRanker({ embedder: growing });
  await ranker.recall(entries, 'alpha', 2);
  await rejectsAsyncTypeError(
    () => ranker.recall([...entries, { id: 'b', text: 'gamma' }], 'alpha', 2),
    /must share one dimension/,
  );
});
