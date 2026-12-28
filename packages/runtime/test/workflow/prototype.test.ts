import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileDefinition, runProgram, evaluate, evaluationOrLiteral, projectRuns,
  WorkflowError, WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';

const doc = { dsl: '1.1.0', namespace: 'acme', name: 'keys', version: '1.0.0' };
const make = (tasks: unknown[]) => ({ document: { ...doc }, do: tasks });
// A definition parsed from JSON can carry an own `__proto__` key; an object
// literal would set the prototype instead of creating the field.
const parsed = (text: string): Record<string, unknown> => JSON.parse(text) as Record<string, unknown>;

test('step names that match reserved tokens keep their labels and jumps execute', () => {
  const compiled = compileDefinition(make([
    { name: 'route', switch: { cases: [{ when: 'true', then: '__proto__' }] } },
    parsed('{"name":"__proto__","set":{"via":"${ .input.via }"}}'),
    { name: 'after', set: { tail: true } },
  ]));
  assert.equal(Object.hasOwn(compiled.program.labels, '__proto__'), true);
  assert.equal(typeof compiled.program.labels['__proto__'], 'number');
  assert.equal(Object.getPrototypeOf(compiled.program.labels), null);

  const result = runProgram(compiled, { via: 'proto' }, {});
  assert.equal(result.status, 'completed');
  assert.equal(Object.hasOwn(result.state.vars, 'via'), true);
  assert.equal(result.state.vars.via, 'proto');
  assert.equal(result.state.vars.tail, true);
});

test('set bindings with an own __proto__ key stay own data and do not alter prototypes', () => {
  const compiled = compileDefinition(make([
    parsed('{"name":"seed","set":{"__proto__":"${ .input.payload }"}}'),
    { name: 'next', set: { kept: '${ .vars.__proto__ }' } },
  ]));
  const result = runProgram(compiled, { payload: { leaked: 'no' } }, {});
  assert.equal(result.status, 'completed');
  assert.equal(Object.getPrototypeOf(result.state.vars), Object.prototype);
  assert.equal(Object.hasOwn(result.state.vars, '__proto__'), true);
  assert.equal(result.state.vars.leaked, undefined);
  assert.deepEqual(result.state.vars['__proto__'], { leaked: 'no' });
  assert.deepEqual(result.state.vars.kept, { leaked: 'no' });
  assert.match(JSON.stringify(result.state.vars), /"__proto__":\{"leaked":"no"\}/);
});

test('call and child-run argument maps keep __proto__ as an own argument', () => {
  let seen: Record<string, unknown> = {};
  const functions = {
    capture: (args: Record<string, unknown>) => {
      seen = args;
      return { own: Object.hasOwn(args, '__proto__'), leaked: 'leaked' in args };
    },
    'run:acme/child@1.0.0': (args: Record<string, unknown>) => ({
      status: 'completed',
      output: { childOwn: Object.hasOwn(args, '__proto__'), childLeaked: 'leaked' in args },
    }),
  };
  const compiled = compileDefinition(make([
    parsed('{"name":"c","call":"capture","with":{"__proto__":"${ .input.payload }"},"output":"seen"}'),
    parsed('{"name":"r","run":{"workflow":{"namespace":"acme","name":"child","version":"1.0.0"}},"with":{"__proto__":"${ .input.payload }"},"output":"child"}'),
  ]), { functions });
  const result = runProgram(compiled, { payload: { leaked: 'ARG' } }, functions);
  assert.equal(result.status, 'completed');
  assert.equal(Object.getPrototypeOf(seen), Object.prototype);
  assert.equal(Object.hasOwn(seen, '__proto__'), true);
  assert.equal(seen.leaked, undefined);
  assert.deepEqual(result.state.vars.seen, { own: true, leaked: false });
  assert.deepEqual(result.state.vars.child, { childOwn: true, childLeaked: false });
});

test('literal trees and emitted event data keep reserved keys as own properties', () => {
  const ctx = { input: { v: 1 }, vars: {}, output: null };
  const tree = evaluationOrLiteral(parsed('{"__proto__":{"v":"${ .input.v }"},"ok":true}'), ctx) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(tree), Object.prototype);
  assert.equal(Object.hasOwn(tree, '__proto__'), true);
  assert.deepEqual(tree['__proto__'], { v: 1 });
  assert.equal(tree.ok, true);

  const event = parsed('{"type":"e","data":{"__proto__":{"v":"${ .input.v }"}}}');
  const compiled = compileDefinition(make([{ name: 'e', emit: { event } }]));
  const result = runProgram(compiled, { v: 7 }, {});
  const data = result.state.outbox[0]!.data as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(data), Object.prototype);
  assert.equal(Object.hasOwn(data, '__proto__'), true);
  assert.deepEqual(data['__proto__'], { v: 7 });
});

test('expression paths read own properties only and still index arrays', () => {
  const ctx = { input: { list: [1, 2] }, vars: {}, output: null };
  assert.equal(evaluate('$.input.list.length', ctx), 2);
  assert.equal(evaluate('$.input.list[1]', ctx), 2);
  for (const path of ['$.vars.toString', '$.vars.constructor', '$.input.hasOwnProperty']) {
    assert.throws(
      () => evaluate(path, ctx),
      (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.EXPRESSION_FAILED,
    );
  }
  assert.throws(
    () => evaluate('$.input.__proto__', ctx),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.EXPRESSION_FAILED,
  );
  const own = parsed('{"__proto__":{"tag":"own"}}');
  assert.deepEqual(evaluate('$.input.__proto__', { input: own, vars: {}, output: null }), { tag: 'own' });
});

test('run projections keep reserved run ids as own entries without touching built-ins', () => {
  const entries = [
    { lsn: 1, kind: 'RunStarted', runId: '__proto__' },
    { lsn: 2, kind: 'RunStarted', runId: 'toString' },
    { lsn: 3, kind: 'StepCheckpoint', runId: '__proto__' },
    { lsn: 4, kind: 'RunCompleted', runId: 'toString' },
    { lsn: 5, kind: 'RunStarted', runId: 'constructor' },
  ];
  const projected = projectRuns(entries);
  const runs = projected.runs as Record<string, { status: string; steps: number; lsn?: number }>;
  assert.equal(Object.getPrototypeOf(projected.runs), Object.prototype);
  assert.equal(Object.hasOwn(projected.runs, '__proto__'), true);
  assert.equal(Object.hasOwn(projected.runs, 'toString'), true);
  assert.equal(Object.hasOwn(projected.runs, 'constructor'), true);
  assert.equal(runs['__proto__']!.status, 'running');
  assert.equal(runs['__proto__']!.steps, 1);
  assert.equal(runs['toString']!.status, 'completed');
  assert.equal(runs['constructor']!.status, 'running');
  assert.equal((Object.prototype.toString as unknown as { lsn?: number }).lsn, undefined);
});
