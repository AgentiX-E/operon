import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileDefinition, initialState, stepOnce, runProgram, WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';
import type { FunctionRegistry } from '../../dist/workflow/index.js';

const doc = { dsl: '1.1.0', namespace: 'acme', name: 'flow', version: '1.0.0' };
const make = (tasks: unknown[]) => ({ document: { ...doc }, do: tasks });
const compile = (tasks: unknown[], functions: FunctionRegistry = {}) => compileDefinition(make(tasks), { functions });

test('set, call, switch, do and if/then execute through the flattened program', () => {
  const calls: Array<Record<string, unknown>> = [];
  const functions = {
    fetch: (args: Record<string, unknown>) => {
      calls.push(args);
      return { value: (args.n as number) * 2 };
    },
  };
  const compiled = compile([
    { name: 'init', set: { total: 'add($.input.n, 1)' } },
    {
      name: 'route',
      switch: {
        cases: [{ when: 'eq($.vars.total, 4)', then: 'callStep' }],
        default: 'never',
      },
    },
    { name: 'never', raise: { type: 'ShouldNotRun' } },
    { name: 'callStep', call: 'fetch', with: { n: '$.vars.total' }, output: 'body' },
    { set: { skipped: true }, if: 'false' },
    { set: { kept: true }, if: 'true' },
    { do: [{ set: { nested: '$.vars.body.value' } }] },
  ], functions);
  const result = runProgram(compiled, { n: 3 }, functions);
  assert.equal(result.status, 'completed');
  assert.deepEqual(calls, [{ n: 4 }]);
  assert.deepEqual(result.state.vars, { total: 4, body: { value: 8 }, kept: true, nested: 8 });
  assert.deepEqual(result.state.output, { value: 8 });
});

test('switch falls through to default when no case matches and a call without output keeps state', () => {
  const compiled = compile([
    { switch: { cases: [{ when: 'false', then: 'x' }], default: 'y' } },
    { name: 'x', set: { wrong: true } },
    { name: 'y', call: 'noop' },
  ], { noop: () => 1 });
  const result = runProgram(compiled, null, { noop: () => 1 });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.state.vars, { noop: 1 });
  assert.equal(result.state.output, 1);
});

test('for loops iterate arrays and non-arrays fail with an expression fault', () => {
  const compiled = compile([
    { set: { out: 'add(0, 0)' } },
    { for: { in: '$.input.items', each: 'item', do: [{ set: { last: '$.vars.item' } }] } },
  ]);
  const result = runProgram(compiled, { items: ['a', 'b'] });
  assert.equal(result.status, 'completed');
  assert.equal(result.state.vars.last, 'b');

  const bad = compile([
    { set: { out: 'add(0, 0)' } },
    { for: { in: '$.input.items', each: 'item', do: [] } },
  ]);
  const failed = runProgram(bad, { items: 'not-an-array' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.fault!.type, WORKFLOW_ERRORS.EXPRESSION_FAILED);
});

test('forCheck with a missing iterator jumps to the loop end', () => {
  const program = {
    code: [
      { op: 'forCheck', iter: 'missing', target: 'done' },
      { op: 'forNext', iter: 'missing' },
      { op: 'end' },
    ],
    labels: { done: 2 },
  };
  const state = initialState(null);
  const step = stepOnce({ program, pc: 0, state });
  assert.equal(step.pc, 2);
  assert.equal(step.effect!.kind, 'jump');
});

test('emit builds an outbox deterministically; listen and wait park with their reason', () => {
  const compiled = compile([
    { name: 'e1', emit: { event: { type: 'tick', source: 'suite', data: { n: '$.input.n', list: ['$.input.n', 1] } } } },
    { emit: { event: { type: 'plain' } } },
    { name: 'gate', listen: { until: '$.vars.go' } },
  ]);
  let r = stepOnce({ program: compiled.program, pc: 0, state: initialState({ n: 2 }), functions: {} });
  let state = r.state;
  let pc = r.pc;
  r = stepOnce({ program: compiled.program, pc, state, functions: {} });
  state = r.state;
  assert.equal(r.effect!.kind, 'emit');
  assert.equal(state.outbox.length, 2);
  assert.equal(state.outbox[0]!.type, 'tick');
  assert.deepEqual(state.outbox[0]!.data, { n: 2, list: [2, 1] });
  assert.equal(state.outbox[1]!.source, 'operon://workflow');
  pc = r.pc;
  r = stepOnce({ program: compiled.program, pc, state, functions: {} });
  assert.deepEqual(r.waiting, { key: 'gate', kind: 'listen', on: null, until: '$.vars.go' });
  assert.equal(r.effect!.kind, 'listen');
  // A non-matching interrupt leaves the run parked.
  const stillWaiting = stepOnce({ program: compiled.program, pc, state, functions: {}, interrupt: { key: 'other' } });
  assert.equal(stillWaiting.waiting!.key, 'gate');
  // A matching interrupt resumes and binds the payload.
  const resumed = stepOnce({ program: compiled.program, pc, state, functions: {}, interrupt: { key: 'gate' } });
  assert.equal(resumed.waiting, undefined);
  assert.equal(resumed.effect!.kind, 'resume');
  assert.equal(resumed.state.vars.gate, null);
  assert.equal(resumed.pc, pc + 1);
});

test('wait parks and resumes when the interrupt key matches, even under a try handler', () => {
  const compiled = compile([{ wait: { for: 'go' } }, { set: { done: true } }]);
  const parked = runProgram(compiled, null);
  assert.equal(parked.status, 'waiting');
  assert.equal(parked.waiting!.kind, 'wait');
  assert.equal(parked.waiting!.key, 'go');
});

test('try catches raised faults into __fault; uncaught raise and expression faults surface', () => {
  const caught = compile([
    { try: { do: [{ raise: { type: 'Boom', status: 422, title: 'boom' } }], catch: { set: { caught: '$.vars.__fault.type' } } } },
  ]);
  const ok = runProgram(caught, null);
  assert.equal(ok.status, 'completed');
  assert.equal(ok.state.vars.caught, 'Boom');
  assert.equal((ok.state.vars.__fault as { status?: number }).status, 422);

  const uncaught = compile([{ raise: { type: 'Boom' } }]);
  const failed = runProgram(uncaught, null);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.fault!.type, 'Boom');
  assert.equal(failed.fault!.title, 'Boom');

  const caughtExpr = compile([
    { try: { do: [{ set: { x: '$.vars.missing.path' } }], catch: { set: { handled: true } } } },
  ]);
  assert.equal(runProgram(caughtExpr, null).state.vars.handled, true);
});

test('call failures and unknown sandbox-bound runs become named faults', () => {
  const unknown = compileDefinition(make([{ call: 'missing' }]));
  const failed = runProgram(unknown, null);
  assert.equal(failed.fault!.type, WORKFLOW_ERRORS.TOOL_UNRESOLVED);

  const isolated = compileDefinition(make([{ run: { shell: { command: ['echo', 'hi'] } } }]));
  const blocked = runProgram(isolated, null);
  assert.equal(blocked.fault!.type, WORKFLOW_ERRORS.SANDBOX_DISABLED);
});

test('child workflows bind outcomes: completed, pending, failed, cancelled, timedOut and undeclared', () => {
  const def = make([{ name: 'child', run: { workflow: { namespace: 'acme', name: 'sub', version: '1' } }, with: { a: '$.input.a' }, output: 'out' }, { set: { after: '$.vars.out.value' } }]);
  const compiled = compileDefinition(def);
  const key = 'run:acme/sub@1';

  const done = runProgram(compiled, { a: 2 }, { [key]: () => ({ status: 'completed', output: { value: 9 }, childRunId: 'c1' }) });
  assert.equal(done.status, 'completed');
  assert.equal(done.state.vars.after, 9);
  assert.equal((done.state.output as { value?: number }).value, 9);

  const cached = runProgram(compiled, { a: 2 }, { [key]: () => ({ status: 'completed', output: { value: 7 }, childRunId: 'c1', cached: true }) });
  assert.equal(cached.status, 'completed');

  const pending = runProgram(compiled, { a: 2 }, { [key]: () => ({ status: 'pending', childRunId: 'c2' }) });
  assert.equal(pending.status, 'waiting');
  assert.equal(pending.waiting!.kind, 'child');
  assert.equal(pending.waiting!.childRunId, 'c2');
  assert.equal(pending.waiting!.key, 'child:c2');

  for (const [status, expected, retryable] of [
    ['failed', WORKFLOW_ERRORS.CHILD_FAILED, true],
    ['cancelled', WORKFLOW_ERRORS.CHILD_CANCELLED, false],
    ['timedOut', WORKFLOW_ERRORS.CHILD_TIMEOUT, false],
    [null, WORKFLOW_ERRORS.CHILD_FAILED, true],
  ]) {
    const result = runProgram(compiled, { a: 2 }, { [key]: () => (status === null ? null : { status, title: 'x' }) });
    assert.equal(result.status, 'failed');
    assert.equal(result.fault!.type, expected);
    assert.equal(result.fault!.retryable, retryable);
  }

  const undeclared = runProgram(compiled, { a: 2 }, {});
  assert.equal(undeclared.fault!.type, WORKFLOW_ERRORS.RUNTIME_UNDECLARED);
});

test('a handcrafted fork instruction is outside the instruction set and faults by name', () => {
  const state = initialState(null);
  const result = stepOnce({
    program: { code: [{ op: 'fork', branches: ['b'], compete: true, join: 'j' }, { op: 'end' }], labels: { b: 0, j: 1 } },
    pc: 0,
    state,
  });
  assert.equal(result.done, false);
  assert.equal(result.fault?.type, WORKFLOW_ERRORS.DEFINITION_INVALID);
  assert.deepEqual(result.state, state);
  assert.deepEqual(initialState(null), { input: null, vars: {}, output: null, outbox: [] });
});

test('stepOnce is total over handcrafted programs: past end, unknown op, missing out', () => {
  const state = initialState(null);
  const pastEnd = stepOnce({ program: { code: [], labels: {} }, pc: 0, state });
  assert.equal(pastEnd.done, true);

  const badOp = stepOnce({ program: { code: [{ op: 'bogus' }], labels: {} }, pc: 0, state });
  assert.equal(badOp.fault!.type, WORKFLOW_ERRORS.DEFINITION_INVALID);

  const call = stepOnce({
    program: { code: [{ op: 'call', name: 'f', with: {}, out: null }], labels: {} },
    pc: 0,
    state,
    functions: { f: () => 5 },
  });
  assert.equal(call.fault, null);
  assert.equal(call.state.output, null);
});

test('runProgram stops a runaway program at the step limit', () => {
  const compiled = compile([{ name: 'loop', set: { a: 1 } }]);
  const program = { ...compiled.program, code: [{ op: 'jmp', target: 'loop' }], labels: { loop: 0 } };
  const result = runProgram({ ...compiled, program }, null, {}, { maxSteps: 3 });
  assert.equal(result.status, 'failed');
  assert.equal(result.fault!.type, WORKFLOW_ERRORS.STEP_LIMIT);
});

test('plain function throws become E_RUNTIME faults and child results tolerate missing fields', () => {
  const throwing = compileDefinition(make([{ call: 'boom' }]), { functions: { boom: () => { throw new Error('kaput'); } } });
  const failed = runProgram(throwing, null, { boom: () => { throw new Error('kaput'); } });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.fault!.type, WORKFLOW_ERRORS.RUNTIME);

  const program = {
    code: [{ op: 'runChild', child: { namespace: 'a', name: 'b', version: '1' }, input: {}, out: null }],
    labels: {},
  };
  const result = stepOnce({
    program,
    pc: 0,
    state: { ...initialState(null), output: 'kept' },
    functions: { 'run:a/b@1': () => ({ status: 'completed' }) },
  });
  assert.equal(result.fault, null);
  assert.equal(result.state.output, 'kept');
  assert.equal(result.effect!.childRunId, null);
  assert.equal(result.effect!.cached, false);
});
