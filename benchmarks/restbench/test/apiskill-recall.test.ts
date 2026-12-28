import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, ingestApiSkill } = __skills;
import { rankCatalogOperations, evaluateRestBenchRecall } from '../dist/index.js';

type ErrorShape = { code?: string };
const codeOf = (error: unknown): string | undefined => (error as ErrorShape).code;
const isCode = (code: string) => (err: unknown): boolean => codeOf(err) === code;

const CATALOG = ingestApiSkill({
  openapi: [{
    openapi: '3.0.3',
    info: { title: 'Movies API' },
    servers: [{ url: 'https://api.example.com' }],
    paths: {
      '/people/{personId}/movies': {
        get: {
          operationId: 'listMoviesByPerson',
          summary: 'List movies directed by a person',
          parameters: [{ name: 'personId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'ok' } },
        },
      },
      '/movies': {
        post: {
          operationId: 'createMovie',
          summary: 'Create a movie record',
          requestBody: { content: { 'application/json': { example: { title: 'x' } } } },
          responses: { 201: { description: 'created' } },
        },
      },
      '/movies/{movieId}': {
        get: {
          operationId: 'getMovie',
          summary: 'Get the movie detail',
          parameters: [{ name: 'movieId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'ok' } },
        },
      },
      '/people/{personId}': {
        get: {
          operationId: 'getPerson',
          summary: 'Get a person profile',
          parameters: [{ name: 'personId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'ok' } },
        },
      },
      '/playlists/{playlistId}/tracks': {
        get: {
          operationId: 'listPlaylistTracks',
          summary: 'List the songs in a playlist',
          parameters: [{ name: 'playlistId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'ok' } },
        },
      },
    },
  }],
});

test('RECALL_ranking_prefers_semantic_synonym_matches_and_is_deterministic', () => {
  const ranked = rankCatalogOperations(CATALOG, 'find films directed by a person');
  assert.equal(ranked[0]!.operationId, 'listMoviesByPerson');
  assert.ok(ranked[0]!.score > 0);
  assert.deepEqual(ranked.map((entry) => entry.operationId).includes('listMoviesByPerson'), true);
  assert.equal(Object.isFrozen(ranked), true);
  assert.equal(Object.isFrozen(ranked[0]!), true);
  const limited = rankCatalogOperations(CATALOG, 'find films directed by a person', { limit: 1 });
  assert.equal(limited.length, 1);
  assert.equal(limited[0]!.operationId, 'listMoviesByPerson');
  const none = rankCatalogOperations(CATALOG, 'xylophonic zzz');
  assert.deepEqual(none, []);
  // Operations without an id still rank deterministically (empty id sorts first on ties).
  const synthetic = {
    operations: [
      { operationId: 'createMovie', method: 'POST', pathTemplate: '/movies', summary: 'Create a movie' },
      { operationId: '', method: 'GET', pathTemplate: '/movies', summary: 'Create a movie' },
      null,
    ],
  };
  const ties = rankCatalogOperations(synthetic, 'create a movie');
  assert.equal(ties[0]!.operationId, 'createMovie');
  assert.equal(ties[1]!.operationId, '');
  assert.deepEqual(rankCatalogOperations(synthetic, 'create a movie'), ties);

  // A semantic object without consumes/produces arrays still ranks.
  const partialSemantics = {
    operations: [{
      operationId: 'findMovie', method: 'GET', pathTemplate: '/movies',
      summary: 'find movie', semantics: { entity: 'movie', action: 'list' },
    }],
  };
  const partialRanked = rankCatalogOperations(partialSemantics, 'find movie');
  assert.equal(partialRanked[0]!.operationId, 'findMovie');

  for (const value of [null, {}, []]) {
    assert.throws(() => rankCatalogOperations(value, 'task'), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const instruction of ['', '   ', 5, null]) {
    assert.throws(() => rankCatalogOperations(CATALOG, instruction), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => rankCatalogOperations(CATALOG, 'task', null), isCode(API_SKILL_ERRORS.INPUT));
  for (const limit of [0, -1, 1.5, '2']) {
    assert.throws(() => rankCatalogOperations(CATALOG, 'task', { limit }), isCode(API_SKILL_ERRORS.INPUT));
  }
});

test('RECALL_bm25_length_normalizes_and_expands_synonyms', () => {
  const synthetic = {
    operations: [
      { operationId: 'zeta', method: 'GET', pathTemplate: '/z', summary: 'movie' },
      { operationId: 'alpha', method: 'GET', pathTemplate: '/a', summary: 'movie extra extra extra' },
    ],
  };
  assert.equal(rankCatalogOperations(synthetic, 'movie')[0]!.operationId, 'alpha');
  const bm25 = rankCatalogOperations(synthetic, 'movie', { scoring: 'bm25' });
  assert.equal(bm25[0]!.operationId, 'zeta');
  assert.ok(bm25[0]!.score > 0);
  assert.deepEqual(rankCatalogOperations(synthetic, 'movie', { scoring: 'bm25' }), bm25);
  assert.equal(Object.isFrozen(bm25), true);
  assert.equal(rankCatalogOperations(synthetic, 'movie', { scoring: 'bm25', limit: 1 }).length, 1);

  const ranked = rankCatalogOperations(CATALOG, 'find films directed by a person', { scoring: 'bm25', limit: 3 });
  assert.equal(ranked[0]!.operationId, 'listMoviesByPerson');
  assert.equal(ranked.length <= 3, true);

  // A query of only stop words and an empty catalog both produce no matches.
  assert.deepEqual(rankCatalogOperations(CATALOG, 'the of and', { scoring: 'bm25' }), []);
  assert.deepEqual(rankCatalogOperations({ operations: [] }, 'movie', { scoring: 'bm25' }), []);
  // Null operations contribute no tokens; a zero average document length is safe.
  assert.deepEqual(rankCatalogOperations({ operations: [null] }, 'movie', { scoring: 'bm25' }), []);

  for (const scoring of ['tfidf', '', null, 5]) {
    assert.throws(() => rankCatalogOperations(CATALOG, 'task', { scoring }), isCode(API_SKILL_ERRORS.INPUT));
  }
  const bm25Report = evaluateRestBenchRecall({
    catalog: CATALOG, topK: 5, scoring: 'bm25',
    tasks: [{ id: 'b', instruction: 'find films directed by a person', solution: 'GET /people/{}/movies' }],
  });
  assert.equal(bm25Report.scoring, 'bm25');
  assert.equal(bm25Report.meanRecallAtK, 1);
  assert.throws(() => evaluateRestBenchRecall({
    catalog: CATALOG, scoring: 'tfidf', tasks: [{ id: 'x', instruction: 'movie', solution: 'GET /movies' }],
  }), isCode(API_SKILL_ERRORS.INPUT));
});

test('RECALL_evaluates_restbench_recall_at_k_and_mrr', () => {
  const tasks = [
    { id: 'tmdb-1', instruction: 'find movies directed by a person', solution: 'GET /people/{}/movies' },
    { id: 'tmdb-2', instruction: 'get the movie detail', solution: ['GET /movies/{}'] },
    { id: 'spotify-1', instruction: 'list songs in a playlist', solution: ['GET /playlists/{}/tracks'] },
  ];
  const report = evaluateRestBenchRecall({ catalog: CATALOG, tasks, topK: 5 });
  assert.equal(report.total, 3);
  assert.equal(report.topK, 5);
  assert.equal(report.meanRecallAtK, 1);
  assert.equal(report.allGoldAtKRate, 1);
  assert.equal(report.mrr > 0 && report.mrr <= 1, true);
  assert.equal(report.tasks[0]!.matchedGold, 1);
  assert.equal(report.tasks[0]!.hitAtK, 1);
  assert.equal(report.tasks[0]!.allGoldAtK, true);
  assert.equal(report.tasks[0]!.firstGoldRank! >= 1, true);
  assert.equal(Object.isFrozen(report), true);

  // topK=1 and unsolvable tasks produce partial recall, a miss and zero mrr.
  const partial = evaluateRestBenchRecall({
    catalog: CATALOG,
    topK: 1,
    tasks: [
      { id: 'miss', instruction: 'xylophonic zzz', solution: ['GET /movies/{}'] },
      { id: 'unknown-gold', instruction: 'create a movie', solution: ['DELETE /unknown'] },
      { id: 'multi', instruction: 'get a movie and create a movie', solution: ['GET /movies/{}', 'POST /movies'] },
    ],
  });
  assert.equal(partial.tasks[0]!.recallAtK, 0);
  assert.equal(partial.tasks[0]!.firstGoldRank, null);
  assert.equal(partial.tasks[1]!.matchedGold, 0);
  assert.equal(partial.tasks[1]!.recallAtK, 0);
  assert.equal(partial.tasks[1]!.allGoldAtK, false);
  assert.equal(partial.tasks[2]!.matchedGold, 2);
  assert.equal(partial.tasks[2]!.recallAtK, 0.5);
  assert.equal(partial.tasks[2]!.allGoldAtK, false);

  // Operations with missing fields are skipped in the shape index.
  const sparse = {
    operations: [
      null, { operationId: '' },
      { operationId: 'm', pathTemplate: '/x' },
      { operationId: 'p', method: 'GET' },
      { operationId: 'x', method: 'GET', pathTemplate: 'bad' },
    ],
  };
  const sparseReport = evaluateRestBenchRecall({
    catalog: sparse, topK: 2, tasks: [{ id: 's', instruction: 'get x', solution: 'GET /x' }],
  });
  assert.equal(sparseReport.tasks[0]!.matchedGold, 0);
  assert.equal(sparseReport.tasks[0]!.recallAtK, 0);

  // Numeric ids are accepted and stringified; other id shapes are refused.
  const numeric = evaluateRestBenchRecall({
    catalog: CATALOG, topK: 5, tasks: [{ id: 7, instruction: 'get the movie detail', solution: 'GET /movies/{}' }],
  });
  assert.equal(numeric.total, 1);
  assert.equal(numeric.tasks[0]!.id, '7');
  assert.throws(() => evaluateRestBenchRecall({
    catalog: CATALOG, tasks: [{ id: {}, instruction: 'x', solution: 'GET /movies' }],
  }), isCode(API_SKILL_ERRORS.INPUT));

  for (const value of [null, [], {}]) {
    assert.throws(() => evaluateRestBenchRecall(value), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => evaluateRestBenchRecall({ catalog: null, tasks }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateRestBenchRecall({ catalog: {}, tasks }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateRestBenchRecall({ catalog: CATALOG, tasks: [] }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateRestBenchRecall({
    catalog: CATALOG, tasks, topK: 0,
  }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateRestBenchRecall({
    catalog: CATALOG, tasks: [null],
  }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateRestBenchRecall({
    catalog: CATALOG, tasks: [{ id: '', instruction: 'x', solution: 'GET /movies' }],
  }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateRestBenchRecall({
    catalog: CATALOG,
    tasks: [
      { id: 'd', instruction: 'x', solution: 'GET /movies' },
      { id: 'd', instruction: 'y', solution: 'GET /movies' },
    ],
  }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => evaluateRestBenchRecall({
    catalog: CATALOG, tasks: [{ id: 'a', instruction: '', solution: 'GET /movies' }],
  }), isCode(API_SKILL_ERRORS.INPUT));
});
