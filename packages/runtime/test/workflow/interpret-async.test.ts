import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileDefinition, stepOnce, stepOnceAsync, runProgramAsync, initialState, WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';
import type { FunctionRegistry } from '../../dist/workflow/index.js';

const doc = { dsl: '1.1.0', namespace: 'acme', name: 'async', version: '1.0.0' };

test('runProgramAsync awaits async handlers and reports every terminal state', async () => {
  const callFlow = compileDefinition({
    document: { ...doc },
    do: [{ name: 'double', call: 'double', with: { n: '$.input.n' }, output: 'result' }],
  });
  const ok = await runProgramAsync(callFlow, { n: 4 }, { double: async (args) => (args.n as number) * 2 });
  assert.equal(ok.status, 'completed');
  assert.equal(ok.state.vars.result, 8);
  assert.equal(ok.state.output, 8);
  assert.ok(ok.trace.length >= 1);

  const failed = await runProgramAsync(callFlow, { n: 4 }, {
    double: async () => { throw new Error('async boom'); },
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.fault!.type, WORKFLOW_ERRORS.RUNTIME);
  assert.equal(failed.fault!.title, 'async boom');

  const caught = compileDefinition({
    document: { ...doc },
    do: [{ try: { do: [{ call: 'boom' }], catch: { set: { caught: '$.vars.__fault.type' } } } }],
  });
  const recovered = await runProgramAsync(caught, null, {
    boom: async () => { throw new Error('recoverable'); },
  });
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.state.vars.caught, WORKFLOW_ERRORS.RUNTIME);

  const missing = await runProgramAsync(callFlow, { n: 1 }, {});
  assert.equal(missing.status, 'failed');
  assert.equal(missing.fault!.type, WORKFLOW_ERRORS.TOOL_UNRESOLVED);

  const waiting = compileDefinition({
    document: { ...doc },
    do: [{ wait: { for: 'approval' } }],
  });
  const paused = await runProgramAsync(waiting, null);
  assert.equal(paused.status, 'waiting');
  assert.equal(paused.waiting!.key, 'approval');

  const loops = compileDefinition({
    document: { ...doc },
    do: [{ set: { a: 1 } }, { set: { b: 2 } }],
  });
  const limited = await runProgramAsync(loops, null, {}, { maxSteps: 1 });
  assert.equal(limited.status, 'failed');
  assert.equal(limited.fault!.type, WORKFLOW_ERRORS.STEP_LIMIT);
});

test('stepOnceAsync awaits child runs, descriptors and async failures', async () => {
  const childFlow = compileDefinition({
    document: { ...doc },
    do: [{
      name: 'child',
      run: { workflow: { namespace: 'acme', name: 'sub', version: '1' } },
      with: { a: '$.input.a' },
      output: 'out',
    }],
  });
  const key = 'run:acme/sub@1';
  const done = await runProgramAsync(childFlow, { a: 2 }, {
    [key]: async (args) => ({ status: 'completed', output: { doubled: (args.a as number) * 2 }, childRunId: 'c1' }),
  });
  assert.equal(done.status, 'completed');
  assert.deepEqual(done.state.vars.out, { doubled: 4 });

  const pending = await runProgramAsync(childFlow, { a: 2 }, {
    [key]: async () => ({ status: 'pending', childRunId: 'c2' }),
  });
  assert.equal(pending.status, 'waiting');
  assert.equal(pending.waiting!.kind, 'child');
  assert.equal(pending.waiting!.childRunId, 'c2');

  const outcomes = [
    ['failed', WORKFLOW_ERRORS.CHILD_FAILED],
    ['cancelled', WORKFLOW_ERRORS.CHILD_CANCELLED],
    ['timedOut', WORKFLOW_ERRORS.CHILD_TIMEOUT],
  ] as const;
  for (const [status, code] of outcomes) {
    const result = await runProgramAsync(childFlow, { a: 2 }, {
      [key]: async () => ({ status, childRunId: 'c3' }),
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.fault!.type, code);
  }
  const undeclared = await runProgramAsync(childFlow, { a: 2 }, {});
  assert.equal(undeclared.status, 'failed');
  assert.equal(undeclared.fault!.type, WORKFLOW_ERRORS.RUNTIME_UNDECLARED);

  const registry: FunctionRegistry = { later: { handler: async (args) => args.v } };
  const single = compileDefinition({ document: { ...doc }, do: [{ call: 'later', with: { v: 7 } }] });
  const fromDescriptor = await runProgramAsync(single, null, registry);
  assert.equal(fromDescriptor.status, 'completed');
  assert.equal(fromDescriptor.state.output, 7);

  // The synchronous interpreter still refuses thenables; the async one awaits them.
  const sync = stepOnce({
    program: callFlowProgram(),
    pc: 0,
    state: initialState({ n: 2 }),
    functions: { double: async () => 1 },
  });
  assert.equal(sync.fault?.type, WORKFLOW_ERRORS.ASYNC_UNSUPPORTED);
  const asyncStep = await stepOnceAsync({
    program: callFlowProgram(),
    pc: 0,
    state: initialState({ n: 2 }),
    functions: { double: async () => 1 },
  });
  assert.equal(asyncStep.fault, null);
  assert.equal(asyncStep.state.vars.result, 1);
});

function callFlowProgram() {
  return compileDefinition({
    document: { ...doc },
    do: [{ name: 'double', call: 'double', with: { n: '$.input.n' }, output: 'result' }],
  }).program;
}
