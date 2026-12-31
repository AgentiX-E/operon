// Host-side microglia evaluator adapter: structural scoring and comparison
// seats with fail-closed validation. The real evaluator functions are
// exercised by `scripts/microglia-learning-evidence.mjs`; these tests pin the
// mapping, frozen outputs and every rejection branch.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOST_ERRORS, HostError, MICROGLIA_EVALUATOR_ADAPTER, createMicrogliaEvaluator,
} from '../dist/index.js';

function evaluatorError(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => (
    error instanceof HostError && error.code === HOST_ERRORS.MICROGLIA_EVALUATOR
  ));
}

interface FakeEvaluator {
  readonly scoreEvaluatorProgram: (program: unknown, observations: unknown) => unknown;
  readonly compareCandidates: (scores: readonly unknown[], tolerance?: number) => unknown;
}

const project = (skill: unknown): unknown => ({
  sheet: { lang: 'en' },
  observations: [{ field: 'accuracy', value: skill }],
});

function result(scores: unknown): unknown {
  return { ok: true, scores };
}

test('microglia evaluator validates its options', () => {
  evaluatorError(() => createMicrogliaEvaluator(null as never));
  evaluatorError(() => createMicrogliaEvaluator({ program: {}, evaluator: {}, project } as never));
  evaluatorError(() => createMicrogliaEvaluator({
    program: {}, evaluator: { scoreEvaluatorProgram: 1, compareCandidates: () => ({}) }, project,
  } as never));
  evaluatorError(() => createMicrogliaEvaluator({
    program: {}, evaluator: { scoreEvaluatorProgram: () => ({}), compareCandidates: 'no' }, project,
  } as never));
  evaluatorError(() => createMicrogliaEvaluator({
    program: {}, evaluator: { scoreEvaluatorProgram: () => ({}), compareCandidates: () => ({}) }, project: 5,
  } as never));
  const good = {
    scoreEvaluatorProgram: () => result([]),
    compareCandidates: () => ({ winner: null, margin: 0, tie: true }),
  };
  evaluatorError(() => createMicrogliaEvaluator({ program: {}, evaluator: good, project, tieTolerance: -1 }));
  evaluatorError(() => createMicrogliaEvaluator({ program: {}, evaluator: good, project, tieTolerance: '0' }));
  evaluatorError(() => createMicrogliaEvaluator({
    program: {}, evaluator: good, project, tieTolerance: Number.NaN,
  }));
  const seat = createMicrogliaEvaluator({ program: { id: 'p' }, evaluator: good, project });
  assert.equal(seat.adapter, MICROGLIA_EVALUATOR_ADAPTER);
  assert.equal(seat.tieTolerance, 0);
  assert.equal(Object.isFrozen(seat), true);
  assert.equal(createMicrogliaEvaluator({ program: {}, evaluator: good, project, tieTolerance: 0.5 }).tieTolerance, 0.5);
});

test('evaluate scores one projected candidate and names the criterion', () => {
  const calls: unknown[] = [];
  const responses: unknown[] = [
    result([{ candidate: 'candidate', total: 12, decisive: 0, additive: 3 }]),
    result([{ candidate: 'candidate', total: -987, decisive: -1000, additive: 13 }]),
    result([{ candidate: 'candidate', total: 0, decisive: 0, additive: 0 }]),
  ];
  const evaluator: FakeEvaluator = {
    scoreEvaluatorProgram: (program, observations) => {
      calls.push([program, observations]);
      return responses.shift();
    },
    compareCandidates: () => ({ winner: null, margin: 0, tie: true }),
  };
  const seat = createMicrogliaEvaluator({ program: { id: 'p' }, evaluator, project });
  const additive = seat.evaluate('high');
  assert.deepEqual(additive, { score: 12, criterion: 'additive', decisive: 0, additive: 3 });
  assert.equal(Object.isFrozen(additive), true);
  const observations = (calls[0] as [unknown, unknown[]])[1];
  assert.deepEqual(observations, [{
    candidate: 'candidate', sheet: { lang: 'en' }, observations: [{ field: 'accuracy', value: 'high' }],
  }]);
  assert.equal(Object.isFrozen(observations[0]), true);
  assert.deepEqual((calls[0] as [unknown])[0], { id: 'p' });
  assert.equal(seat.evaluate('low').criterion, 'decisive');
  assert.equal(seat.evaluate('none').criterion, 'neutral');
});

test('evaluate rejects malformed projections and scores', () => {
  const good: FakeEvaluator = {
    scoreEvaluatorProgram: () => result([{ candidate: 'candidate', total: 1, decisive: 0, additive: 0 }]),
    compareCandidates: () => ({ winner: null, margin: 0, tie: true }),
  };
  for (const badProject of [() => null, () => ({ sheet: null, observations: [] }),
    () => ({ sheet: {}, observations: 'no' }), () => 'x']) {
    evaluatorError(() => createMicrogliaEvaluator({
      program: {}, evaluator: good, project: badProject,
    }).evaluate('skill'));
  }
  const badResults: unknown[] = [
    null,
    { ok: false, code: 'MG_E_EVAL_PROGRAM', detail: 'bad' },
    { ok: false },
    { ok: true, scores: 'no' },
  ];
  for (const bad of badResults) {
    const evaluator = { ...good, scoreEvaluatorProgram: () => bad };
    evaluatorError(() => createMicrogliaEvaluator({ program: {}, evaluator, project }).evaluate('s'));
  }
  const badScoreLists: unknown[] = [[], [{}, {}]];
  for (const scores of badScoreLists) {
    const evaluator = { ...good, scoreEvaluatorProgram: () => result(scores) };
    evaluatorError(() => createMicrogliaEvaluator({ program: {}, evaluator, project }).evaluate('s'));
  }
  const badEntries: unknown[] = [
    [null],
    [{ total: 'x', decisive: 0, additive: 0 }],
    [{ total: Number.NaN, decisive: 0, additive: 0 }],
    [{ total: 1, decisive: 'x', additive: 0 }],
    [{ total: 1, decisive: 0, additive: 'x' }],
  ];
  for (const scores of badEntries) {
    const evaluator = { ...good, scoreEvaluatorProgram: () => result(scores) };
    evaluatorError(() => createMicrogliaEvaluator({ program: {}, evaluator, project }).evaluate('s'));
  }
});

test('compare scores both candidates and maps the winner', () => {
  const calls: unknown[] = [];
  const comparisons: unknown[] = [
    { winner: 'b', margin: 0.5, tie: false },
    { winner: 'a', margin: 0, tie: false },
    { winner: null, margin: 0, tie: true },
  ];
  const evaluator: FakeEvaluator = {
    scoreEvaluatorProgram: (_program, observations) => {
      calls.push(observations);
      return result([
        { candidate: 'a', total: 1, decisive: 0, additive: 0 },
        { candidate: 'b', total: 2, decisive: 0, additive: 0 },
      ]);
    },
    compareCandidates: (scores, tolerance) => {
      calls.push([scores, tolerance]);
      return comparisons.shift();
    },
  };
  const seat = createMicrogliaEvaluator({
    program: { id: 'p' }, evaluator, project, tieTolerance: 0.25,
  });
  assert.deepEqual(seat.compare('left', 'right'), { winner: 'b', margin: 0.5, tie: false });
  const observations = calls[0] as { candidate: string }[];
  assert.deepEqual(observations.map((item) => item.candidate), ['a', 'b']);
  assert.deepEqual(observations[0], {
    candidate: 'a', sheet: { lang: 'en' }, observations: [{ field: 'accuracy', value: 'left' }],
  });
  assert.equal((calls[1] as [unknown, unknown])[1], 0.25);
  const reversed = seat.compare('left', 'right');
  assert.deepEqual(reversed, { winner: 'a', margin: 0, tie: false });
  assert.equal(Object.isFrozen(reversed), true);
  assert.deepEqual(seat.compare('left', 'right'), { winner: null, margin: 0, tie: true });

  evaluatorError(() => createMicrogliaEvaluator({
    program: {}, evaluator: { ...evaluator, scoreEvaluatorProgram: () => result([]) }, project,
  }).compare('l', 'r'));
  evaluatorError(() => createMicrogliaEvaluator({
    program: {}, evaluator: { ...evaluator, scoreEvaluatorProgram: () => result([{}, {}, {}]) }, project,
  }).compare('l', 'r'));

  const badComparisons: unknown[] = [
    null,
    { margin: 'x', tie: false, winner: 'a' },
    { margin: Number.NaN, tie: false, winner: 'a' },
    { margin: 1, tie: 'no', winner: 'a' },
    { margin: 1, tie: false, winner: 'c' },
    { margin: 1, tie: false, winner: null },
    { margin: 1, tie: true, winner: 'a' },
  ];
  for (const bad of badComparisons) {
    const malformed = { ...evaluator, compareCandidates: () => bad };
    evaluatorError(() => createMicrogliaEvaluator({ program: {}, evaluator: malformed, project }).compare('l', 'r'));
  }
});
