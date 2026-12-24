import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BFCL_LEXICAL_RERANK_CANDIDATES, MemoryAPI_vector, PyFloat, createBfclLexicalReranker,
} from '../dist/index.js';

interface Entry {
  id: number;
  text: string;
  score: number;
}

function fakeStore(entries: Entry[], calls: Array<{ method: string; query: unknown; topK: unknown }> = []) {
  const respond = async (method: string, query: unknown, topK: unknown) => {
    calls.push({ method, query, topK });
    return {
      result: entries.map((entry) => ({
        id: entry.id, similarity_score: new PyFloat(entry.score), text: entry.text,
      })),
    };
  };
  return {
    core_memory_retrieve: (query: unknown, topK?: unknown) => respond('core', query, topK),
    archival_memory_retrieve: (query: unknown, topK?: unknown) => respond('archival', query, topK),
  };
}

function idsFrom(output: string | null): number[] {
  assert.notEqual(output, null);
  const parsed = JSON.parse(output!) as { result: Array<{ id: number }> };
  return parsed.result.map((entry) => entry.id);
}

test('createBfclLexicalReranker validates its store and candidate limit', () => {
  assert.throws(() => createBfclLexicalReranker(null as never), TypeError);
  assert.throws(
    () => createBfclLexicalReranker({ store: { core_memory_retrieve: async () => ({ result: [] }) } } as never),
    /archival_memory_retrieve/,
  );
  assert.throws(
    () => createBfclLexicalReranker({ store: { archival_memory_retrieve: async () => ({ result: [] }) } } as never),
    /core_memory_retrieve/,
  );
  const store = fakeStore([]);
  assert.throws(() => createBfclLexicalReranker({ store, candidateLimit: 0 }), TypeError);
  assert.throws(() => createBfclLexicalReranker({ store, candidateLimit: 1.5 }), TypeError);
  assert.equal(BFCL_LEXICAL_RERANK_CANDIDATES, 25);
});

test('lexical rerank leaves non-retrieve and malformed calls to the upstream executor', async () => {
  const calls: Array<{ method: string; query: unknown; topK: unknown }> = [];
  const reranker = createBfclLexicalReranker({ store: fakeStore([], calls) });
  assert.equal(await reranker.handle('not a call'), null);
  assert.equal(await reranker.handle('archival_memory_add("alpha")'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve()'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve(12)'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve("alpha", 2, 3)'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve(query="alpha", nope=2)'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve("alpha", query="beta")'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve(query=5)'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve("alpha", 2, top_k=1)'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve("alpha", top_k=0)'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve(query="alpha", top_k=0)'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve("alpha", 0)'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve("alpha", -1)'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve("alpha", 1.5)'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve("alpha", "x")'), null);
  assert.equal(await reranker.handle('archival_memory_retrieve("alpha", True)'), null);
  assert.equal(calls.length, 0);
});

test('lexical rerank promotes entries that contain the query content words', async () => {
  const calls: Array<{ method: string; query: unknown; topK: unknown }> = [];
  const store = fakeStore([
    { id: 0, text: 'the cat sat on the mat', score: 0.9 },
    { id: 1, text: 'the PROJECT deadline is Friday', score: 0.3 },
    { id: 2, text: 'a project plan without the word', score: 0.1 },
  ], calls);
  const reranker = createBfclLexicalReranker({ store });
  const output = await reranker.handle(
    'archival_memory_retrieve(query="When is the project deadline?", top_k=2)',
  );
  assert.deepEqual(calls, [{ method: 'archival', query: 'When is the project deadline?', topK: 25 }]);
  const parsed = JSON.parse(output!) as { result: Array<{ id: number; similarity_score: number }> };
  assert.deepEqual(parsed.result.map((entry) => entry.id), [1, 2]);
  assert.equal(parsed.result[0]!.similarity_score, 0.3);
});

test('lexical rerank breaks ties by vector similarity then by ascending id', async () => {
  const store = fakeStore([
    { id: 3, text: 'alpha notes', score: 0.5 },
    { id: 1, text: 'alpha notes', score: 0.5 },
    { id: 2, text: 'alpha notes', score: 0.7 },
    { id: 0, text: 'alpha beta notes', score: 0.1 },
  ]);
  const reranker = createBfclLexicalReranker({ store });
  // `alpha` and `beta` are the only content words; entry 0 covers both.
  const output = await reranker.handle("core_memory_retrieve('alpha beta', 10)");
  assert.deepEqual(idsFrom(output), [0, 2, 1, 3]);
});

test('lexical rerank honours a top_k above the candidate limit and slices the output', async () => {
  const calls: Array<{ method: string; query: unknown; topK: unknown }> = [];
  const entries: Entry[] = [];
  for (let id = 0; id < 40; id += 1) {
    entries.push({ id, text: id === 39 ? 'needle haystack' : `filler ${id}`, score: 1 - id / 100 });
  }
  const reranker = createBfclLexicalReranker({ store: fakeStore(entries, calls) });
  const output = await reranker.handle('archival_memory_retrieve("needle", 30)');
  assert.equal(calls[0]!.topK, 30);
  const ranked = idsFrom(output);
  assert.equal(ranked.length, 30);
  assert.equal(ranked[0], 39);

  const defaults = createBfclLexicalReranker({ store: fakeStore(entries, calls) });
  const capped = await defaults.handle('archival_memory_retrieve("filler")');
  assert.equal(calls[1]!.topK, 25);
  assert.equal(idsFrom(capped).length, 5);
});

test('lexical rerank treats stopword-only queries as pure similarity order and passes empty results through', async () => {
  const store = fakeStore([
    { id: 0, text: 'one', score: 0.2 },
    { id: 1, text: 'two', score: 0.8 },
  ]);
  const reranker = createBfclLexicalReranker({ store });
  assert.deepEqual(idsFrom(await reranker.handle('archival_memory_retrieve("when is the", 5)')), [1, 0]);
  assert.deepEqual(idsFrom(await reranker.handle('archival_memory_retrieve("when is the", 1)')), [1]);

  const empty = createBfclLexicalReranker({ store: fakeStore([]) });
  assert.equal(await empty.handle('archival_memory_retrieve("alpha")'), '{"result": []}');
});

test('lexical rerank counts distinct query terms and matches whole lowercased tokens', async () => {
  const store = fakeStore([
    { id: 0, text: 'ALPHA, only one of them', score: 0.4 },
    { id: 1, text: 'alpha and beta', score: 0.1 },
    { id: 2, text: 'alphabet soup', score: 0.9 },
  ]);
  const reranker = createBfclLexicalReranker({ store });
  // Distinct terms: alpha, beta. Entry 1 covers both; entry 0 covers half;
  // entry 2 has a prefix match only (`alphabet` is not `alpha`).
  assert.deepEqual(idsFrom(await reranker.handle('archival_memory_retrieve("alpha beta alpha", 3)')), [1, 0, 2]);
});

test('lexical rerank runs against the reference vector store and preserves response shape', async () => {
  const api = new MemoryAPI_vector();
  const embed = async (texts: readonly string[]) =>
    texts.map((text) => (text.includes('vector') ? [1, 0] : [0, 1]));
  const store = {
    core_memory_retrieve: (query: unknown, topK?: unknown) => api.core_memory_retrieve(query, topK),
    archival_memory_retrieve: (query: unknown, topK?: unknown) => api.archival_memory_retrieve(query, topK),
  };
  api.archival_memory.setEmbedder(embed);
  await api.archival_memory.add('alpha vector note');
  await api.archival_memory.add('beta target note');
  const reranker = createBfclLexicalReranker({ store });
  const output = await reranker.handle('archival_memory_retrieve("target", 1)');
  assert.match(output!, /^\{"result": \[\{"id": 1, "similarity_score": 1\.0, "text": "beta target note"\}\]\}$/);
});

test('lexical rerank validates its scoring mode and bm25-rrf passes empty results through', async () => {
  const store = fakeStore([]);
  assert.throws(() => createBfclLexicalReranker({ store, mode: 'nope' as never }), TypeError);
  const reranker = createBfclLexicalReranker({ store, mode: 'bm25-rrf' });
  assert.equal(await reranker.handle('archival_memory_retrieve("alpha")'), '{"result": []}');
});

test('bm25-rrf mode fuses a BM25 lexical ranking with the dense ranking', async () => {
  const entries: Entry[] = [
    { id: 0, text: 'noise noise alpha beta gamma delta epsilon', score: 0.9 },
    { id: 1, text: 'tau', score: 0.5 },
    { id: 2, text: 'noise', score: 0.4 },
    { id: 3, text: 'noise alpha', score: 0.3 },
  ];
  const fused = createBfclLexicalReranker({ store: fakeStore(entries), mode: 'bm25-rrf' });
  // Dense order would be 0,1,2,3 and coverage also picks 0 first; BM25 puts
  // the rare term first and the fusion promotes id 1 (rank 2 dense, rank 1 lexical).
  assert.deepEqual(idsFrom(await fused.handle('archival_memory_retrieve("tau noise", 4)')), [1, 0, 2, 3]);
  const coverage = createBfclLexicalReranker({ store: fakeStore(entries), mode: 'coverage' });
  assert.deepEqual(idsFrom(await coverage.handle('archival_memory_retrieve("tau noise", 4)')), [0, 1, 2, 3]);
});

test('bm25-rrf mode keeps dense order and id tie-breaks when no term matches', async () => {
  const entries: Entry[] = [
    { id: 0, text: 'alpha', score: 0.1 },
    { id: 1, text: 'beta', score: 0.9 },
  ];
  const reranker = createBfclLexicalReranker({ store: fakeStore(entries), mode: 'bm25-rrf' });
  assert.deepEqual(idsFrom(await reranker.handle('archival_memory_retrieve("the of", 2)')), [1, 0]);

  const twins: Entry[] = [
    { id: 1, text: 'target', score: 0.5 },
    { id: 0, text: 'filler filler target', score: 0.5 },
  ];
  const tied = createBfclLexicalReranker({ store: fakeStore(twins), mode: 'bm25-rrf' });
  // Dense order ties and breaks by id (0, 1); BM25 prefers the shorter entry
  // (1, 0); both fusion scores and similarities tie, so the id tie-break applies.
  assert.deepEqual(idsFrom(await tied.handle('archival_memory_retrieve("target", 2)')), [0, 1]);
});
