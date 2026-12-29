import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileDefinition, createLeaseRegistry, createRuntime, createWorker, createWorkflowClient,
  runProgram, runProgramAsync, stepOnce, stepOnceAsync, initialState, WORKFLOW_ERRORS,
  ISOLATED_EXECUTOR_KEY, ISOLATED_EXECUTOR_PREFIX,
} from '../../dist/workflow/index.js';
import type { FunctionRegistry } from '../../dist/workflow/index.js';

const doc = { dsl: '1.1.0', namespace: 'acme', name: 'flow', version: '1.0.0' };
const definition = (tasks: unknown[]) => ({ document: { ...doc }, do: tasks });
const compile = (tasks: unknown[], functions: FunctionRegistry = {}) => compileDefinition(definition(tasks), { functions });

const shellTask = (overrides: Record<string, unknown> = {}) => ({
  run: { shell: { command: ['/bin/echo', 'hi'] } },
  ...overrides,
});

test('runIsolated needs an executor in both interpreters and names the async requirement when one exists', () => {
  const compiled = compile([{ name: 'job', ...shellTask({ with: { msg: '$.input.msg' } }) }]);
  assert.equal(compiled.program.code.some((instruction) => instruction.op === 'runIsolated'), true);

  const missing = runProgram(compiled, { msg: 'x' });
  assert.equal(missing.status, 'failed');
  assert.equal(missing.fault!.type, WORKFLOW_ERRORS.SANDBOX_DISABLED);

  const executor = () => ({ exitCode: 0 });
  const present = runProgram(compiled, { msg: 'x' }, { isolated: executor });
  assert.equal(present.status, 'failed');
  assert.equal(present.fault!.type, WORKFLOW_ERRORS.ASYNC_UNSUPPORTED);
  assert.equal(present.fault!.handler, undefined);

  const named = runProgram(compiled, { msg: 'x' }, { [`${ISOLATED_EXECUTOR_PREFIX}job`]: executor });
  assert.equal(named.status, 'failed');
  assert.equal(named.fault!.type, WORKFLOW_ERRORS.ASYNC_UNSUPPORTED);
  assert.equal(ISOLATED_EXECUTOR_KEY, 'isolated');
});

test('stepOnceAsync runs an unnamed task with the default executor and skips the out binding', async () => {
  const compiled = compile([{ ...shellTask() }]);
  const calls: Array<Record<string, unknown>> = [];
  const functions = {
    isolated: async (args: Record<string, unknown>) => {
      calls.push(args);
      return { exitCode: 0, stdout: 'ok' };
    },
  };
  const program = compiled.program;
  const state = initialState({ msg: 'ignored' });
  const result = await stepOnceAsync({ program, pc: 0, state, functions });
  assert.equal(result.pc, 1);
  assert.equal(result.done, false);
  assert.equal(result.fault, null);
  assert.equal(result.state.output, null);
  assert.deepEqual(result.state.vars, {});
  assert.equal(result.effect!.kind, 'isolated');
  assert.equal(result.effect!.name, null);
  assert.equal(result.effect!.out, null);
  assert.deepEqual(calls, [{ name: null, form: { shell: { command: ['/bin/echo', 'hi'] } }, input: {} }]);
});

test('stepOnceAsync prefers a named executor, falls back to the default and binds out', async () => {
  const compiled = compile([{
    name: 'job', ...shellTask({ with: { shout: '$.input.msg' }, output: 'res' }),
  }]);
  const sawNamed: Array<Record<string, unknown>> = [];
  const named = await runProgramAsync(compiled, { msg: 'hi' }, {
    isolated: async () => ({ exitCode: 1, stdout: 'fallback' }),
    [`${ISOLATED_EXECUTOR_PREFIX}job`]: async (args: Record<string, unknown>) => {
      sawNamed.push(args);
      return { exitCode: 0, stdout: 'named' };
    },
  });
  assert.equal(named.status, 'completed');
  assert.deepEqual(named.state.output, { exitCode: 0, stdout: 'named' });
  assert.deepEqual(named.state.vars.res, { exitCode: 0, stdout: 'named' });
  assert.deepEqual(sawNamed, [{
    name: 'job',
    form: { shell: { command: ['/bin/echo', 'hi'] } },
    input: { shout: 'hi' },
  }]);
  const isolatedEffect = named.trace.find((entry) => entry.kind === 'isolated');
  assert.equal(isolatedEffect!.name, 'job');
  assert.equal(isolatedEffect!.out, 'res');
  assert.equal(typeof isolatedEffect!.resultDigest, 'string');

  const fallback = await runProgramAsync(compiled, { msg: 'hi' }, {
    isolated: async () => ({ exitCode: 0, stdout: 'default' }),
  });
  assert.equal(fallback.status, 'completed');
  assert.deepEqual(fallback.state.output, { exitCode: 0, stdout: 'default' });
});

test('stepOnceAsync reports a missing executor as SB_DISABLED and routes executor faults through catch', async () => {
  const compiled = compile([{ ...shellTask() }]);
  const program = compiled.program;
  const missing = await stepOnceAsync({ program, pc: 0, state: initialState(null), functions: {} });
  assert.equal(missing.fault!.type, WORKFLOW_ERRORS.SANDBOX_DISABLED);

  const catching = compile([{
    try: {
      do: [{ name: 'job', ...shellTask() }],
      catch: { set: { handled: '$.vars.__fault.type' } },
    },
  }]);
  const failed = await runProgramAsync(catching, null, {
    isolated: async () => {
      const err = new Error('provider exploded') as Error & { code?: string };
      err.code = 'E_ISOLATED_BOOM';
      throw err;
    },
  });
  assert.equal(failed.status, 'completed');
  assert.equal(failed.state.vars.handled, 'E_ISOLATED_BOOM');
});

test('stepOnceAsync still delegates non-isolated instructions to the synchronous interpreter', async () => {
  const compiled = compile([{ set: { a: 1 } }, { raise: { type: 'Boom' } }]);
  const first = await stepOnceAsync({ program: compiled.program, pc: 0, state: initialState(null), functions: {} });
  assert.deepEqual(first.state.vars, { a: 1 });
  const failed = await runProgramAsync(compiled, null);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.fault!.type, 'Boom');
  const sync = stepOnce({ program: compiled.program, pc: 0, state: initialState(null), functions: {} });
  assert.deepEqual(sync.state.vars, { a: 1 });
});

test('worker.advanceAsync and client.driveAsync settle isolated runs and honour leases, limits and missing runs', async () => {
  const runtime = createRuntime();
  const compiled = compile([
    { ...shellTask({ with: { msg: '$.input.msg' }, output: 'first' }) },
    { set: { echoed: '$.vars.first.stdout' } },
  ]);
  const functions: FunctionRegistry = {
    isolated: async () => ({ exitCode: 0, stdout: 'hello' }),
  };
  const leases = createLeaseRegistry();
  const worker = createWorker({ runtime, functions, leases });
  const worker2 = createWorker({ runtime, functions, leases, workerId: 'worker-2' });
  const client = createWorkflowClient({ runtime, worker, functions });
  const handle = client.start(compiled, { msg: 'hi' });

  await assert.rejects(
    worker.advanceAsync(handle.runId, 0),
    (err: unknown) => (err as { code?: string }).code === WORKFLOW_ERRORS.LEASE_EXPIRED,
  );

  worker2.lease(handle.runId, 0);
  await assert.rejects(
    client.driveAsync(handle.runId, { tick: 0 }),
    (err: unknown) => (err as { code?: string }).code === WORKFLOW_ERRORS.LEASE_EXPIRED,
  );
  worker2.release(handle.runId);

  await assert.rejects(
    client.driveAsync(handle.runId, { tick: 0, maxSteps: 1 }),
    (err: unknown) => (err as { code?: string }).code === WORKFLOW_ERRORS.STEP_LIMIT,
  );
  const run = await client.driveAsync(handle.runId, { tick: 1 });
  assert.equal(run.status, 'completed');
  assert.deepEqual(run.state.vars.echoed, 'hello');
  assert.deepEqual(run.output, { exitCode: 0, stdout: 'hello' });

  const settled = await worker.advanceAsync(handle.runId, 1);
  assert.equal(settled.status, 'completed');
  assert.deepEqual(settled.output, { exitCode: 0, stdout: 'hello' });

  const second = client.start(compiled, { msg: 'second' });
  worker2.lease(second.runId, 2);
  await assert.rejects(
    client.driveAsync(second.runId, { tick: 2 }),
    (err: unknown) => (err as { code?: string }).code === WORKFLOW_ERRORS.LEASE_EXPIRED,
  );
  await assert.rejects(
    client.driveAsync('missing-run', { tick: 3 }),
    (err: unknown) => (err as { code?: string }).code === WORKFLOW_ERRORS.NOT_FOUND,
  );
});
