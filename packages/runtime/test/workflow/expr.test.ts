import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluate, evaluateArg, evaluationOrLiteral, canonical, hash, WorkflowError, WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';

const ctx = {
  input: { n: 3, traceId: 't1' },
  vars: { a: 2, b: 2, list: ['x', 'y'], text: 'abc', flag: true },
  output: null,
};

test('expression literals, paths and comparisons evaluate deterministically', () => {
  assert.equal(evaluate(5, ctx), 5);
  assert.equal(evaluate('true', ctx), true);
  assert.equal(evaluate('false', ctx), false);
  assert.equal(evaluate('null', ctx), null);
  assert.equal(evaluate('12', ctx), 12);
  assert.equal(evaluate('plain', ctx), 'plain');
  assert.equal(evaluate('plain', ctx), 'plain');
  assert.equal(evaluate('$.vars.a', ctx), 2);
  assert.equal(evaluate('${ .vars.a }', ctx), 2);
  assert.equal(evaluate('.vars.list[1]', ctx), 'y');
  assert.equal(evaluate('$', ctx), ctx);
  assert.equal(evaluate('${null}', ctx), null);
  assert.equal(evaluate('${empty}', ctx), null);
  assert.equal(evaluate('eq($.vars.a, 2)', ctx), true);
  assert.equal(evaluate('ne($.vars.a, 3)', ctx), true);
  assert.equal(evaluate('lt($.vars.a, $.vars.list[0])', ctx), false);
  assert.equal(evaluate('gt($.vars.a, 1)', ctx), true);
  assert.equal(evaluate('and(true, $.vars.flag)', ctx), true);
  assert.equal(evaluate('not(false)', ctx), true);
  assert.equal(evaluate('len($.vars.list)', ctx), 2);
  assert.equal(evaluate(`len("abcd")`, ctx), 4);
  assert.equal(evaluate('len($.vars.a)', ctx), 0);
  assert.equal(evaluate('add(1, 2, 3)', ctx), 6);
  assert.equal(evaluate('coalesce($.vars.b, 7)', ctx), 2);
  assert.equal(evaluate('coalesce(null, 7)', ctx), 7);
  assert.equal(evaluate('coalesce(null, null)', ctx), null);
  assert.equal(evaluate('and()', ctx), true);
  assert.equal(evaluate('or(false, true)', ctx), true);
});

function withError(fn: () => unknown, code: string = WORKFLOW_ERRORS.EXPRESSION_FAILED): void {
  assert.throws(fn, (err) => err instanceof WorkflowError && err.code === code);
}

test('expression failures are named faults, never silent values', () => {
  withError(() => evaluate('or(false, $.vars.missing)', ctx));
  withError(() => evaluate('bogus(1)', ctx));
  withError(() => evaluate('${ unknown }', ctx));
  withError(() => evaluate('${ $..bad }', ctx));
  withError(() => evaluate('${}', ctx));
  withError(() => evaluate('.vars.list[5].x', ctx));
  withError(() => evaluate('$.vars.a.x', ctx));
  withError(() => evaluate('$.vars.text[0]', ctx));
  withError(() => evaluate('$.vars.list.x', ctx));
  withError(() => evaluate('coalesce($.vars.missing, 1)', ctx));
});

test('arguments and literal trees evaluate leaves and preserve structure', () => {
  assert.equal(evaluateArg("'abc'", ctx), 'abc');
  assert.equal(evaluateArg('"abc"', ctx), 'abc');
  assert.equal(evaluateArg('-12.5', ctx), -12.5);
  assert.equal(evaluateArg('true', ctx), true);
  assert.equal(evaluateArg('false', ctx), false);
  assert.equal(evaluateArg('null', ctx), null);
  assert.equal(evaluateArg('$.input.n', ctx), 3);
  assert.deepEqual(
    evaluationOrLiteral({ a: '$.input.traceId', b: ['$.vars.a', 2, null], c: { d: '${ .vars.text }' } }, ctx),
    { a: 't1', b: [2, 2, null], c: { d: 'abc' } },
  );
  assert.equal(evaluationOrLiteral(9, ctx), 9);
  assert.equal(evaluate('add(add(1, 2), 3)', ctx), 6);
  // splitArgs trims a trailing empty segment: `add(1, 2, )` keeps two args.
  assert.equal(evaluate('add(1, 2,)', ctx), 3);
});

test('canonical JSON and hash serialize non-object unknowns deterministically', () => {
  assert.equal(canonical(undefined), 'undefined');
  assert.equal(canonical(null), 'null');
  assert.equal(canonical({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonical([1, undefined, null]), '[1,undefined,null]');
  assert.equal(hash(undefined).length, 64);
});
