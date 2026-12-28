import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAK_ERRORS, OakError, EVALUATOR_RULES, createEvaluator, reconcile, assertEvaluatorPinned, summarize,
} from '../../dist/oak/index.js';

const isOakError = (code: string) => (caught: unknown): boolean => caught instanceof OakError && caught.code === code;

test('createEvaluator scores exact ordered ids and classifies every miss', () => {
  const evaluator = createEvaluator();
  assert.equal(evaluator.id, 'oak-evaluator/topk@1');
  assert.equal(evaluator.digest.length, 64);
  assert.deepEqual(evaluator.rules, EVALUATOR_RULES);
  assert.equal(Object.isFrozen(evaluator), true);

  const custom = createEvaluator({ id: 'oak-evaluator/custom@2' });
  assert.equal(custom.id, 'oak-evaluator/custom@2');
  assert.notEqual(custom.digest, evaluator.digest);

  assert.deepEqual(evaluator.score({ expected: ['a', 'b'] }, { ok: true, ids: ['a', 'b'] }),
    { score: 1, reason: 'pass', code: null });
  assert.deepEqual(evaluator.score({ expected: ['a', 'b'] }, { ok: true, ids: ['b', 'a'] }),
    { score: 0, reason: 'wrong', code: null, got: ['b', 'a'], want: ['a', 'b'] });
  assert.deepEqual(evaluator.score({ expected: ['a'] }, { ok: true, ids: ['a', 'b'] }),
    { score: 0, reason: 'wrong', code: null, got: ['a', 'b'], want: ['a'] });
  assert.deepEqual(evaluator.score({ expected: [] }, { ok: true }),
    { score: 1, reason: 'pass', code: null });
  assert.deepEqual(evaluator.score({ expected: ['a'] }, { ok: true, abstained: true, ids: ['a'] }),
    { score: 0, reason: 'abstain', code: null });
  assert.deepEqual(evaluator.score({ expected: ['a'] }, { ok: false, code: OAK_ERRORS.QUERY_INVALID }),
    { score: 0, reason: 'refused', code: OAK_ERRORS.QUERY_INVALID });
  assert.deepEqual(evaluator.score({ expected: ['a'] }, { ok: false }),
    { score: 0, reason: 'refused', code: null });
  assert.deepEqual(evaluator.score({ expected: ['a'] }, null),
    { score: 0, reason: 'refused', code: null });
  assert.deepEqual(evaluator.score({ expected: ['a'] }, undefined),
    { score: 0, reason: 'refused', code: null });
});

test('reconcile enforces a fixed denominator and unique instance ids', () => {
  const rows = [{ instanceId: 'i1' }, { instanceId: 'i2' }];
  assert.deepEqual(reconcile(rows, 2), { denominator: 2, unique: 2, ok: true });
  assert.deepEqual(reconcile([], 0), { denominator: 0, unique: 0, ok: true });
  assert.throws(() => reconcile([{ instanceId: 'i1' }, { instanceId: 'i1' }], 2),
    isOakError(OAK_ERRORS.DENOMINATOR_DRIFT));
  assert.throws(() => reconcile(rows, 3), isOakError(OAK_ERRORS.DENOMINATOR_DRIFT));
  assert.throws(() => reconcile(rows, 1), isOakError(OAK_ERRORS.DENOMINATOR_DRIFT));
});

test('assertEvaluatorPinned refuses an unpinned or swapped evaluator', () => {
  const evaluator = createEvaluator();
  assert.equal(assertEvaluatorPinned({ digest: evaluator.digest }, evaluator), evaluator.digest);
  assert.throws(() => assertEvaluatorPinned(null, evaluator),
    isOakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH));
  assert.throws(() => assertEvaluatorPinned(undefined, evaluator),
    isOakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH));
  assert.throws(() => assertEvaluatorPinned({}, evaluator),
    isOakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH));
  assert.throws(() => assertEvaluatorPinned({ digest: 'other' }, evaluator),
    isOakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH));
  const partial = { digest: undefined } as unknown as { digest?: string };
  assert.throws(() => assertEvaluatorPinned(partial, evaluator),
    isOakError(OAK_ERRORS.EVALUATOR_VERSION_MISMATCH));
});

test('summarize aggregates reason, code and family counts', () => {
  const empty = summarize([]);
  assert.deepEqual(empty, {
    total: 0, passed: 0, failed: 0, rate: 0, percent: 0,
    byReason: {}, byCode: {}, byFamily: {},
  });
  const summary = summarize([
    { instanceId: 'a', score: 1, reason: 'pass', code: null, family: 'alpha' },
    { instanceId: 'b', score: 0, reason: 'wrong', family: 'alpha' },
    { instanceId: 'c', score: 0, reason: 'refused', code: OAK_ERRORS.QUERY_INVALID },
    { instanceId: 'd', score: 1, reason: 'pass', code: OAK_ERRORS.QUERY_INVALID, family: 'beta' },
  ]);
  assert.equal(summary.total, 4);
  assert.equal(summary.passed, 2);
  assert.equal(summary.failed, 2);
  assert.equal(summary.rate, 0.5);
  assert.equal(summary.percent, 50);
  assert.deepEqual(summary.byReason, { pass: 2, wrong: 1, refused: 1 });
  assert.deepEqual(summary.byCode, { [OAK_ERRORS.QUERY_INVALID]: 2 });
  assert.deepEqual(summary.byFamily, {
    alpha: { total: 2, passed: 1 },
    default: { total: 1, passed: 0 },
    beta: { total: 1, passed: 1 },
  });
  const thirds = summarize([
    { instanceId: '1', score: 1, reason: 'pass' },
    { instanceId: '2', score: 0, reason: 'wrong' },
    { instanceId: '3', score: 0, reason: 'wrong' },
  ]);
  assert.equal(thirds.percent, 33.33);
});
