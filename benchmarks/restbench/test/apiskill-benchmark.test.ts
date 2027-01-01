import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, ApiSkillError } = __skills;
import {
  RESTBENCH_BENCHMARK_SCHEMA,
  scoreRestBenchTask, restBenchRecordsToTasks, summarizeRestBench, skillSolutionPaths, bootstrapPairedDelta,
} from '../dist/index.js';

const isCode = (code: string) => (err: unknown) => err instanceof ApiSkillError && err.code === code;

const TASKS = [
  { id: 't1', instruction: 'trending director', solution: ['GET /trending/{media_type}/{time_window}', 'GET /movie/{movie_id}/credits'] },
  { id: 't2', instruction: 'search a person', solution: ['GET /search/person'] },
  { id: 't3', instruction: 'three steps', solution: ['GET /a', 'POST /b', 'GET /c'] },
  { id: 't4', instruction: 'four steps', solution: ['GET /a', 'GET /b', 'GET /c', 'GET /d'] },
  { id: 't5', instruction: 'missing prediction', solution: ['GET /only'] },
];

test('scoreRestBenchTask separates template, shape and sequence F1', () => {
  const exact = scoreRestBenchTask({
    solution: ['GET /search/person', 'GET /movie/{movie_id}/credits'],
    prediction: ['1. GET /search/person', '2. GET /movie/{id}/credits'],
  });
  assert.equal(exact.goldSteps, 2);
  assert.equal(exact.predictedSteps, 2);
  assert.equal(exact.exactTemplate, false);
  assert.equal(exact.exactShape, true);
  assert.equal(exact.sequenceF1, 1);
  assert.deepEqual(exact.goldShapes, ['GET /search/person', 'GET /movie/{}/credits']);

  const template = scoreRestBenchTask({
    solution: ['GET /search/person', 'GET /movie/{movie_id}/credits'],
    prediction: ['GET /search/person?query=x', 'GET /movie/{movie_id}/credits/'],
  });
  assert.equal(template.exactTemplate, true);
  assert.equal(template.exactShape, true);

  const partial = scoreRestBenchTask({
    solution: ['GET /a', 'POST /b', 'GET /c'],
    prediction: ['POST /b'],
  });
  assert.equal(partial.predictedSteps, 1);
  assert.equal(partial.exactShape, false);
  assert.equal(partial.sequenceF1, 0.5);

  const reversed = scoreRestBenchTask({
    solution: ['GET /a', 'POST /b'],
    prediction: ['POST /b', 'GET /a'],
  });
  assert.equal(reversed.exactShape, false);
  assert.equal(reversed.sequenceF1, 0.5);

  for (const empty of [undefined, null, '', '   ', []]) {
    const zero = scoreRestBenchTask({ solution: 'GET /x', prediction: empty });
    assert.equal(zero.predictedSteps, 0);
    assert.equal(zero.exactShape, false);
    assert.equal(zero.sequenceF1, 0);
  }
  const fromString = scoreRestBenchTask({ solution: 'GET /x\nPOST /y', prediction: 'GET /x\nPOST /y' });
  assert.equal(fromString.exactShape, true);
  assert.equal(fromString.sequenceF1, 1);

  assert.throws(() => scoreRestBenchTask({ solution: [] }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => scoreRestBenchTask({ solution: 5 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => scoreRestBenchTask({ solution: 'GET /a', prediction: 'GETONLY' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => scoreRestBenchTask({ solution: 'GET /a', prediction: 'FOO /b' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => scoreRestBenchTask({ solution: 'GET /a', prediction: ['GET notpath'] }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => scoreRestBenchTask({ solution: 'GET /a', prediction: [{ method: 'GET', path: 5 }] }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => scoreRestBenchTask({ solution: 'GET /a', prediction: [{ method: 'NOPE', path: '/a' }] }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => scoreRestBenchTask({ solution: 'GET /a', prediction: [5] }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => scoreRestBenchTask({ solution: 'GET /a', prediction: [{ path: '/a' }] }),
    isCode(API_SKILL_ERRORS.INPUT));
  const unclosed = scoreRestBenchTask({ solution: 'GET /a/{unclosed', prediction: 'GET /a/{unclosed' });
  assert.equal(unclosed.exactShape, true);
  const objectEntries = scoreRestBenchTask({
    solution: [{ method: 'get', path: '/a/' }],
    prediction: [{ method: 'get', path: '/a' }],
  });
  assert.equal(objectEntries.exactTemplate, true);
  assert.equal(scoreRestBenchTask({ solution: ['GET /a/{id}'], prediction: ['GET /a/{x}'] }).exactTemplate,
    false);
  assert.equal(scoreRestBenchTask({ solution: ['GET /a/{id}'], prediction: ['GET /a/{x}'] }).exactShape, true);
  assert.equal(scoreRestBenchTask({ solution: ['GET /a'], prediction: ['GET /b', 'GET /c'] }).sequenceF1, 0);
  assert.equal(scoreRestBenchTask({ solution: ['GET /a'], prediction: ['GET /a', 'GET /b'] }).exactShape, false);
  // RESTBench's official Correct Path metric: gold must be a subsequence of the prediction.
  assert.equal(scoreRestBenchTask({ solution: ['GET /a'], prediction: ['GET /x', 'GET /a', 'GET /b'] }).correctPath, true);
  assert.equal(scoreRestBenchTask({ solution: ['GET /a', 'POST /b'], prediction: ['POST /b', 'GET /a'] }).correctPath, false);
  assert.equal(scoreRestBenchTask({ solution: ['GET /a', 'POST /b'], prediction: ['GET /a'] }).correctPath, false);
  assert.throws(() => scoreRestBenchTask(null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => scoreRestBenchTask({ solution: 5 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => scoreRestBenchTask({ solution: 'GET /x', prediction: 5 }), isCode(API_SKILL_ERRORS.INPUT));
});

test('restBenchRecordsToTasks normalizes public dataset records and validates ids', () => {
  const raw = [
    { query: 'first', solution: ['GET /a'] },
    { query: 'second', solution: 'GET /b\nPOST /c', idx: 7 },
    { instruction: 'third', solution: ['DELETE /c/{id}'], idx: 'x-3' },
  ];
  const tasks = restBenchRecordsToTasks(raw);
  assert.equal(Object.isFrozen(tasks), true);
  assert.equal(Object.isFrozen(tasks[0]), true);
  assert.deepEqual(tasks.map((t) => t.id), ['1', '7', 'x-3']);
  assert.equal(tasks[0]!.instruction, 'first');
  assert.equal(tasks[1]!.instruction, 'second');
  assert.equal(tasks[2]!.instruction, 'third');
  assert.equal(tasks[1]!.solution, 'GET /b\nPOST /c');

  for (const bad of [null, [], 'x']) {
    assert.throws(() => restBenchRecordsToTasks(bad), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => restBenchRecordsToTasks([null]), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => restBenchRecordsToTasks([{ solution: ['GET /a'] }]), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => restBenchRecordsToTasks([{ query: '  ', solution: ['GET /a'] }]), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => restBenchRecordsToTasks([
    { query: 'a', solution: ['GET /a'], idx: 1 }, { query: 'b', solution: ['GET /b'], idx: 1 },
  ]), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => restBenchRecordsToTasks([{ query: 'a', solution: [] }]), isCode(API_SKILL_ERRORS.INPUT));
});

test('summarizeRestBench aggregates rates, F1 and gold-length strata', () => {
  const predictions = {
    t1: ['GET /trending/{media_type}/{time_window}', 'GET /movie/{id}/credits'],
    t2: ['GET /search/person'],
    t3: ['GET /a', 'POST /x', 'GET /c'],
    t4: ['GET /a'],
  };
  const report = summarizeRestBench({ tasks: TASKS, predictions });
  assert.equal(Object.isFrozen(report), true);
  assert.equal(report.schema, RESTBENCH_BENCHMARK_SCHEMA);
  assert.equal(report.total, 5);
  assert.equal(report.exactShape, 2);
  assert.equal(report.correctPath, 2);
  assert.equal(report.correctPathRate, 0.4);
  assert.equal(report.exactTemplate, 1);
  assert.equal(report.exactShapeRate, 0.4);
  assert.equal(report.exactTemplateRate, 0.2);
  assert.equal(report.meanSequenceF1, (1 + 1 + (2 * 2) / 6 + 0.4 + 0) / 5);
  assert.equal(report.avgPredictedSteps, (2 + 1 + 3 + 1 + 0) / 5);
  assert.equal(report.avgGoldSteps, (2 + 1 + 3 + 4 + 1) / 5);
  assert.equal(report.byGoldLength['1']!.n, 2);
  assert.equal(report.byGoldLength['1']!.exactShape, 1);
  assert.equal(report.byGoldLength['1']!.correctPath, 1);
  assert.equal(report.byGoldLength['1']!.correctPathRate, 0.5);
  assert.equal(report.byGoldLength['3']!.correctPath, 0);
  assert.equal(report.byGoldLength['1']!.exactTemplate, 1);
  assert.equal(report.byGoldLength['2']!.exactShape, 1);
  assert.equal(report.byGoldLength['3']!.n, 1);
  assert.equal(report.byGoldLength['3']!.exactShape, 0);
  assert.equal(report.byGoldLength['4+']!.n, 1);
  assert.equal(report.byGoldLength['4+']!.meanSequenceF1, 0.4);
  assert.equal(report.tasks.length, 5);
  assert.equal(report.tasks[4]!.predictedSteps, 0);
  assert.equal(report.tasks[4]!.correctPath, false);
  assert.equal(report.tasks[0]!.correctPath, true);

  const numericIds = summarizeRestBench({
    tasks: [{ id: 9, instruction: 'numeric', solution: ['GET /n'] }],
    predictions: { 9: 'GET /n' },
  });
  assert.equal(numericIds.exactShape, 1);

  const defaultPredictions = summarizeRestBench({ tasks: TASKS });
  assert.equal(defaultPredictions.exactShape, 0);

  for (const bad of [null, []]) {
    assert.throws(() => summarizeRestBench(bad), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => summarizeRestBench({ tasks: [] }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => summarizeRestBench({ tasks: TASKS, predictions: [] }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => summarizeRestBench({ tasks: [{ instruction: 'x', solution: ['GET /a'] }] }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => summarizeRestBench({
    tasks: [{ id: 'a', instruction: 'x', solution: ['GET /a'] }, { id: 'a', instruction: 'y', solution: ['GET /b'] }],
  }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => summarizeRestBench({ tasks: [{ id: 'a', instruction: ' ', solution: ['GET /a'] }] }),
    isCode(API_SKILL_ERRORS.INPUT));
});

test('skillSolutionPaths maps skill steps through catalog operations', () => {
  const catalog = {
    operations: [
      { operationId: 'createOrder', method: 'post', pathTemplate: '/orders' },
      { operationId: 'getOrder', method: 'GET', pathTemplate: '/orders/{id}' },
      { operationId: 'broken' },
      null,
    ],
  };
  const skill = { steps: [{ operationId: 'createOrder' }, { operationId: 'getOrder' }] };
  assert.deepEqual(skillSolutionPaths(skill, catalog), ['POST /orders', 'GET /orders/{id}']);
  assert.throws(() => skillSolutionPaths({ steps: [{ operationId: 'missing' }] }, catalog),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => skillSolutionPaths({ steps: [{ operationId: 'broken' }] }, catalog),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => skillSolutionPaths({ steps: [null] }, catalog), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => skillSolutionPaths({ steps: [] }, catalog), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => skillSolutionPaths(null, catalog), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => skillSolutionPaths(skill, null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => skillSolutionPaths(skill, { operations: 'nope' }), isCode(API_SKILL_ERRORS.INPUT));
});

test('bootstrapPairedDelta is deterministic, seeded and validates its inputs', () => {
  const deltas = [0, 1, 0, 1, 0, 1, 0, 0];
  const first = bootstrapPairedDelta(deltas, { resamples: 500, seed: 'restbench-tmdb' });
  const second = bootstrapPairedDelta(deltas, { resamples: 500, seed: 'restbench-tmdb' });
  assert.deepEqual(first, second);
  assert.equal(first.schema, RESTBENCH_BENCHMARK_SCHEMA);
  assert.equal(first.n, 8);
  assert.equal(first.mean, 0.375);
  assert.equal(first.resamples, 500);
  assert.equal(first.seed, 'restbench-tmdb');
  assert.equal(first.alpha, 0.05);
  assert.ok(first.ci[0] <= first.ci[1]);
  assert.ok(first.ci[0] >= 0 && first.ci[1] <= 1);
  assert.ok(first.ci[0] <= first.mean && first.mean <= first.ci[1]);
  assert.ok(first.p > 0 && first.p <= 1);

  const other = bootstrapPairedDelta(deltas, { resamples: 500, seed: 'restbench-spotify' });
  assert.notDeepEqual(other.ci, first.ci);

  const positive = bootstrapPairedDelta([1, 1, 1], { resamples: 200 });
  assert.equal(positive.p, 0);
  assert.equal(positive.ci[0], 1);
  assert.equal(positive.ci[1], 1);

  const single = bootstrapPairedDelta([0.5], { resamples: 3, alpha: 0.2 });
  assert.equal(single.ci[0], 0.5);
  assert.equal(single.ci[1], 0.5);

  const oneSample = bootstrapPairedDelta([0.5], { resamples: 1 });
  assert.equal(oneSample.ci[0], 0.5);
  assert.equal(oneSample.ci[1], 0.5);

  const integerQuantiles = bootstrapPairedDelta([0, 1, 0, 1, 1], { resamples: 5, alpha: 0.5 });
  assert.ok(Number.isFinite(integerQuantiles.ci[0]));

  const mixed = bootstrapPairedDelta([-1, 1, 0, 1], { resamples: 300, alpha: 0.1 });
  assert.ok(mixed.ci[0] < mixed.ci[1]);
  assert.ok(mixed.p > 0 && mixed.p <= 1);

  for (const bad of [null, [], [1, NaN], ['x']]) {
    assert.throws(() => bootstrapPairedDelta(bad), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => bootstrapPairedDelta([1], null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => bootstrapPairedDelta([1], { resamples: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => bootstrapPairedDelta([1], { resamples: 1.5 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => bootstrapPairedDelta([1], { seed: '' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => bootstrapPairedDelta([1], { alpha: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => bootstrapPairedDelta([1], { alpha: 1 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => bootstrapPairedDelta([1], { alpha: 'x' }), isCode(API_SKILL_ERRORS.INPUT));
});

test('summarizeRestBench reports judgeDigest and per-source counts', () => {
  const tasks = [
    { id: 'a', instruction: 'one', solution: ['GET /a'] },
    { id: 'b', instruction: 'two', solution: ['GET /b'] },
    { id: 'c', instruction: 'three', solution: ['GET /c'] },
  ];
  const base = summarizeRestBench({ tasks, predictions: { a: ['GET /a'], b: ['GET /b'] } });
  assert.equal(base.judgeDigest, null);
  assert.deepEqual(base.sourceCounts, { deterministic: 0, judge: 0, none: 0, unspecified: 3 });

  const digest = 'a'.repeat(64);
  const report = summarizeRestBench({
    tasks,
    predictions: { a: ['GET /a'], b: ['GET /b'] },
    judgeDigest: digest,
    sources: { a: 'deterministic', b: 'judge', extra: 'deterministic' },
  });
  assert.equal(report.judgeDigest, digest);
  assert.deepEqual(report.sourceCounts, { deterministic: 1, judge: 1, none: 0, unspecified: 1 });
  const noneReport = summarizeRestBench({ tasks, sources: { c: 'none' } });
  assert.equal(noneReport.sourceCounts.none, 1);
  assert.equal(noneReport.sourceCounts.unspecified, 2);

  for (const sources of [null, 5, [], { a: 'bogus' }, { a: 7 }]) {
    assert.throws(() => summarizeRestBench({ tasks, sources }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const judgeDigest of [5, '', '   ']) {
    assert.throws(() => summarizeRestBench({ tasks, judgeDigest }), isCode(API_SKILL_ERRORS.INPUT));
  }
});
