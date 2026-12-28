import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, createHashedEmbedding } = __skills;
import {
  RRF_K, reciprocalRankFusion, rankCatalogOperationsHybrid,
  evaluateRestBenchHybridRecall,
} from '../dist/index.js';

const isCode = (code: string) => (err: unknown): boolean => (err as { code?: string }).code === code;

const CATALOG = {
  operations: [
    {
      operationId: 'op1', method: 'GET', pathTemplate: '/movies', summary: 'List movies',
      description: 'List every movie', tags: ['movies'],
      semantics: { entity: 'movie', action: 'list', consumes: [], produces: ['movie'] },
    },
    {
      operationId: 'op2', method: 'POST', pathTemplate: '/movies', summary: 'Create movie',
      semantics: { entity: 'movie', action: 'create', produces: ['movie'] },
    },
    {
      operationId: 'op3', method: 'GET', pathTemplate: '/people/{personId}', summary: 'Read a person',
      semantics: { entity: 'person', action: 'read' },
    },
  ],
};

const EMBED = async (texts: string[]): Promise<number[][]> => texts.map((text) => {
  if (text === 'list movies') return [1, 0, 0];
  if (text === 'read a person') return [0, 1, 0];
  if (text.startsWith('op1 ')) return [0.9, 0.1, 0];
  if (text.startsWith('op2 ')) return [0.2, 0.9, 0];
  if (text.startsWith('op3 ')) return [0.1, 0.9, 0];
  return [0, 0, 1];
});

test('reciprocalRankFusion validates rankings, k, limit and entries', () => {
  assert.throws(() => (reciprocalRankFusion as unknown as () => unknown)(), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion([]), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion('x'), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion([[]], null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion([[]], { k: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion([[]], { k: Number.NaN }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion([[]], { k: '1' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion([[]], { limit: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion([null]), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion([['']]), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion([[{ operationId: '  ' }]]), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion([[{}]]), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => reciprocalRankFusion([[7]]), isCode(API_SKILL_ERRORS.INPUT));
});

test('reciprocalRankFusion sums rank contributions, ignores duplicates and breaks ties by id', () => {
  const fused = reciprocalRankFusion([['a', 'b', 'a'], [{ operationId: 'b' }, 'c']], { k: 10 });
  assert.equal(RRF_K, 60);
  assert.deepEqual(fused.map((entry) => entry.operationId), ['b', 'a', 'c']);
  assert.ok(Math.abs(fused[0]!.score - (1 / 12 + 1 / 11)) < 1e-12);
  assert.ok(Math.abs(fused[1]!.score - 1 / 11) < 1e-12);
  assert.ok(Math.abs(fused[2]!.score - 1 / 12) < 1e-12);
  assert.ok(Object.isFrozen(fused) && Object.isFrozen(fused[0]));
  assert.deepEqual(reciprocalRankFusion([['b'], ['a']]), [
    { operationId: 'a', score: 1 / 61 }, { operationId: 'b', score: 1 / 61 },
  ]);
  assert.deepEqual(reciprocalRankFusion([['b'], ['a']], { limit: 1 }).map((entry) => entry.operationId), ['a']);
  assert.equal(reciprocalRankFusion([[{ operationId: 'x' }], ['x']])[0]!.score, 2 / 61);
});

test('rankCatalogOperationsHybrid validates options, catalog, instruction and embed output', async () => {
  await assert.rejects(rankCatalogOperationsHybrid(CATALOG, 'list movies', null), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(rankCatalogOperationsHybrid(CATALOG, 'list movies', {}), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(
    rankCatalogOperationsHybrid(CATALOG, 'list movies', { embed: EMBED, scoring: 'tfidf' }),
    isCode(API_SKILL_ERRORS.INPUT),
  );
  await assert.rejects(
    rankCatalogOperationsHybrid(CATALOG, ' ', { embed: EMBED }), isCode(API_SKILL_ERRORS.INPUT),
  );
  await assert.rejects(
    rankCatalogOperationsHybrid({}, 'list movies', { embed: EMBED }), isCode(API_SKILL_ERRORS.INPUT),
  );

  const badOutputs = [
    () => 'nope',
    () => [[1]],
    () => [[1], [1, 2], [1, 2], [1, 2]],
    () => [[], [0], [0], [0]],
    () => [[0], ['x'], [0], [0]],
    () => [[0], [0], [0], [1, 2]],
    () => [null, [0], [0], [0]],
  ];
  for (const bad of badOutputs) {
    await assert.rejects(
      rankCatalogOperationsHybrid(CATALOG, 'list movies', { embed: async () => bad() }),
      isCode(API_SKILL_ERRORS.EMBEDDING_RESPONSE),
    );
  }
});

test('rankCatalogOperationsHybrid skips unusable catalog rows and tolerates sparse metadata', async () => {
  let seenInputs: string[] | null = null;
  const sparse = {
    operations: [
      null,
      { operationId: '' },
      { operationId: 'bare', method: 5, pathTemplate: '/x', summary: 'Bare', description: 7, tags: 'nope',
        semantics: { entity: 'thing', action: 9, consumes: 'no', produces: ['id'] } },
      { operationId: 'nopath', method: 'GET', pathTemplate: 9 },
      { operationId: 'bare', method: 'GET', pathTemplate: '/duplicate' },
      { operationId: 'plain', method: 'GET', pathTemplate: '/plain', summary: 'Plain thing' },
    ],
  };
  const out = await rankCatalogOperationsHybrid(sparse, 'bare thing', {
    embed: async (texts: string[]) => {
      seenInputs = texts;
      return texts.map(() => [1, 0]);
    },
    scoring: 'lexical',
  });
  assert.equal(seenInputs!.length, 4);
  assert.equal(seenInputs![1], 'bare /x Bare thing id');
  assert.equal(seenInputs![2], 'nopath GET');
  assert.equal(seenInputs![3]!.startsWith('plain GET /plain Plain thing'), true);
  assert.deepEqual(out.map((entry) => entry.operationId).slice(0, 2), ['bare', 'plain']);
  assert.ok(out.some((entry) => entry.operationId === 'nopath'));
});

test('rankCatalogOperationsHybrid fuses lexical and embedding rankings through RRF', async () => {
  const fused = await rankCatalogOperationsHybrid(CATALOG, 'list movies', { embed: EMBED });
  assert.deepEqual(fused.map((entry) => entry.operationId), ['op1', 'op2', 'op3']);
  assert.ok(Math.abs(fused[0]!.score - 2 / 61) < 1e-12);
  assert.ok(Math.abs(fused[1]!.score - 2 / 62) < 1e-12);
  assert.ok(Math.abs(fused[2]!.score - 2 / 63) < 1e-12);
  assert.ok(Object.isFrozen(fused) && Object.isFrozen(fused[0]));

  const limited = await rankCatalogOperationsHybrid(CATALOG, 'list movies', {
    embed: EMBED, k: 1, limit: 2, scoring: 'lexical',
  });
  assert.deepEqual(limited.map((entry) => entry.operationId), ['op1', 'op2']);
  assert.ok(Math.abs(limited[0]!.score - 1) < 1e-12);
  assert.ok(Math.abs(limited[1]!.score - 2 / 3) < 1e-12);

  const zeroEmbedding = await rankCatalogOperationsHybrid(CATALOG, 'list movies', {
    embed: async (texts: string[]) => texts.map(() => [0, 0]),
  });
  assert.deepEqual(zeroEmbedding.map((entry) => entry.operationId), ['op1', 'op2', 'op3']);

  const hashed = createHashedEmbedding({ dimensions: 32 });
  const offline = await rankCatalogOperationsHybrid(CATALOG, 'list movies', { embed: hashed.embed });
  assert.equal(offline[0]!.operationId, 'op1');
});

test('evaluateRestBenchHybridRecall validates its inputs', async () => {
  const base = { catalog: CATALOG, tasks: [{ id: 't', instruction: 'list movies', solution: 'GET /movies' }], embed: EMBED };
  await assert.rejects(evaluateRestBenchHybridRecall(null), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(evaluateRestBenchHybridRecall({ ...base, catalog: {} }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(evaluateRestBenchHybridRecall({ ...base, catalog: null }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(evaluateRestBenchHybridRecall({ ...base, tasks: [] }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(evaluateRestBenchHybridRecall({ ...base, embed: null }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(evaluateRestBenchHybridRecall({ ...base, topK: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(evaluateRestBenchHybridRecall({ ...base, k: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(evaluateRestBenchHybridRecall({ ...base, scoring: 'x' }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(
    evaluateRestBenchHybridRecall({ ...base, tasks: [{ instruction: 'list movies', solution: 'GET /movies' }] }),
    isCode(API_SKILL_ERRORS.INPUT),
  );
  await assert.rejects(
    evaluateRestBenchHybridRecall({
      ...base, tasks: [
        { id: 't', instruction: 'list movies', solution: 'GET /movies' },
        { id: 't', instruction: 'list movies', solution: 'GET /movies' },
      ],
    }),
    isCode(API_SKILL_ERRORS.INPUT),
  );
  await assert.rejects(
    evaluateRestBenchHybridRecall({ ...base, tasks: [{ id: 't', instruction: ' ', solution: 'GET /movies' }] }),
    isCode(API_SKILL_ERRORS.INPUT),
  );
});

test('evaluateRestBenchHybridRecall computes recall, all-gold rate and MRR', async () => {
  const catalog = {
    operations: [
      ...CATALOG.operations,
      null,
      { operationId: '', method: 'GET', pathTemplate: '/none' },
      { operationId: 'no-method', pathTemplate: '/x' },
      { operationId: 'no-path', method: 'GET' },
      { operationId: 'bad-path', method: 'GET', pathTemplate: 'x' },
    ],
  };
  const tasks = [
    { id: 't1', instruction: 'list movies', solution: 'GET /movies' },
    { id: 't2', instruction: 'read a person', solution: 'GET /people/{personId}' },
    { id: 't3', instruction: 'list movies', solution: 'DELETE /movies/{id}' },
  ];
  const report = await evaluateRestBenchHybridRecall({ catalog, tasks, embed: EMBED, topK: 3, k: 60 });
  assert.equal(report.total, 3);
  assert.equal(report.topK, 3);
  assert.equal(report.scoring, 'hybrid');
  assert.equal(report.baseScoring, 'bm25');
  const lexical = await evaluateRestBenchHybridRecall({ catalog, tasks, embed: EMBED, topK: 3, k: 60, scoring: 'lexical' });
  assert.equal(lexical.baseScoring, 'lexical');
  assert.equal(report.fusion, 'rrf');
  assert.equal(report.k, 60);
  assert.equal(report.embeddedTexts, 8);
  assert.ok(Math.abs(report.meanRecallAtK - 2 / 3) < 1e-12);
  assert.ok(Math.abs(report.allGoldAtKRate - 2 / 3) < 1e-12);
  assert.ok(Math.abs(report.mrr - 2 / 3) < 1e-12);
  assert.deepEqual(report.tasks[0], {
    id: 't1', matchedGold: 1, hitAtK: 1, recallAtK: 1, firstGoldRank: 1,
    allGoldAtK: true, ranked: ['op1', 'op2', 'op3'],
  });
  assert.equal(report.tasks[1]!.ranked[0], 'op3');
  assert.deepEqual(report.tasks[2], {
    id: 't3', matchedGold: 0, hitAtK: 0, recallAtK: 0, firstGoldRank: null,
    allGoldAtK: false, ranked: ['op1', 'op2', 'op3'],
  });
  assert.ok(Object.isFrozen(report) && Object.isFrozen(report.tasks[0]));
});

test('hybrid ranking breaks equal embedding scores by operation id', async () => {
  const catalog = {
    operations: [
      { operationId: 'zeta', method: 'GET', pathTemplate: '/zeta', summary: 'Zip', semantics: { entity: 'z' } },
      { operationId: 'alpha', method: 'GET', pathTemplate: '/alpha', summary: 'Zip', semantics: { entity: 'z' } },
    ],
  };
  const out = await rankCatalogOperationsHybrid(catalog, 'zip', {
    embed: async (texts: string[]) => texts.map(() => [1, 0]),
  });
  assert.deepEqual(out.map((entry) => entry.operationId), ['alpha', 'zeta']);
  assert.ok(Math.abs(out[0]!.score - 2 / 61) < 1e-12);
  assert.ok(Math.abs(out[1]!.score - 2 / 62) < 1e-12);
});

test('evaluateRestBenchHybridRecall rejects non-object tasks and empty ids, and handles unclosed braces', async () => {
  const base = { catalog: CATALOG, embed: EMBED };
  await assert.rejects(
    evaluateRestBenchHybridRecall({ ...base, tasks: [null] }), isCode(API_SKILL_ERRORS.INPUT),
  );
  await assert.rejects(
    evaluateRestBenchHybridRecall({ ...base, tasks: [{ id: '', instruction: 'list movies', solution: 'GET /movies' }] }),
    isCode(API_SKILL_ERRORS.INPUT),
  );
  const weird = {
    operations: [{ operationId: 'weird', method: 'GET', pathTemplate: '/weird/{open', summary: 'List movies' }],
  };
  const report = await evaluateRestBenchHybridRecall({
    catalog: weird,
    tasks: [{ id: 'w', instruction: 'list movies', solution: 'GET /weird/{open' }],
    embed: async (texts: string[]) => texts.map(() => [1]),
    topK: 1,
  });
  assert.equal(report.tasks[0]!.matchedGold, 1);
  assert.equal(report.tasks[0]!.hitAtK, 1);
  assert.equal(report.scoring, 'hybrid');
});

test('hybrid ranking handles catalogs whose operations carry no recall tokens', async () => {
  const empty = {
    operations: [{ semantics: { entity: '', action: '', consumes: [], produces: [] } }],
  };
  const out = await rankCatalogOperationsHybrid(empty, 'anything', {
    embed: async (texts: string[]) => texts.map(() => [1]),
  });
  assert.deepEqual(out, []);
});

test('evaluateRestBenchHybridRecall embeds each distinct text once across tasks', async () => {
  const catalog = {
    operations: [
      {
        operationId: 'dupA', method: 'GET', pathTemplate: '/dup', summary: 'Same thing',
        semantics: { entity: 'thing', action: 'list' },
      },
      {
        operationId: 'dupB', method: 'GET', pathTemplate: '/dup', summary: 'Same thing',
        semantics: { entity: 'thing', action: 'list' },
      },
    ],
  };
  const seen: string[][] = [];
  const report = await evaluateRestBenchHybridRecall({
    catalog,
    tasks: [
      { id: 't1', instruction: 'list things', solution: 'GET /dup' },
      { id: 't2', instruction: 'list things', solution: 'GET /dup' },
    ],
    embed: async (texts: string[]) => {
      seen.push([...texts]);
      return texts.map(() => [1, 0]);
    },
    topK: 2,
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.length, 3);
  assert.equal(seen[0]![0], 'list things');
  assert.equal(report.embeddedTexts, 3);
  assert.equal(report.total, 2);
  assert.equal(report.tasks[0]!.matchedGold, 1);
  assert.equal(report.tasks[0]!.hitAtK, 1);
  assert.equal(report.tasks[1]!.hitAtK, 1);
});

test('evaluateRestBenchHybridRecall rejects truncated or malformed embed output', async () => {
  const tasks = [{ id: 't', instruction: 'list movies', solution: 'GET /movies' }];
  type BadCaseEmbed = (texts: string[]) => Promise<unknown>;
  const badCases: Array<[BadCaseEmbed, RegExp]> = [
    [async () => 'nope', /one vector per input/],
    [async () => [[1], [1]], /one vector per input/],
    [async (texts) => texts.map((_text, index) => (index === 1 ? [1, 2] : [1])), /non-empty equal-length numeric vectors/],
  ];
  for (const [embed, message] of badCases) {
    await assert.rejects(
      evaluateRestBenchHybridRecall({ catalog: CATALOG, tasks, embed }),
      (error: unknown) => {
        const err = error as { code?: string; message: string };
        assert.equal(err.code, API_SKILL_ERRORS.EMBEDDING_RESPONSE);
        assert.match(err.message, message);
        return true;
      },
    );
  }
});
