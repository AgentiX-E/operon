import test from 'node:test';
import assert from 'node:assert/strict';
import { BehaviorLog, EFFECT_ERRORS, createAgent } from '../../dist/agent/index.js';

function makeAgent(overrides: Record<string, unknown> = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const inspected: unknown[] = [];
  const sandbox = {
    run: async (request: Record<string, unknown>) => {
      calls.push(request);
      return { exitCode: 0, stdoutBytes: new Uint8Array(), stderrBytes: new Uint8Array() };
    },
  };
  const workflow = {
    start: async () => ({ runId: 'r-1', position: 0, digest: 'd' }),
    inspect: async (runId: unknown) => {
      inspected.push(runId);
      return { runId, state: 'running' };
    },
  };
  const agent = createAgent({
    workflow, sandbox, history: new BehaviorLog(),
    ...overrides,
  });
  return { agent, calls, inspected, sandbox, workflow };
}

test('executeEffect routes run effects through the sandbox port with the eleven-field request', async () => {
  const { agent, calls } = makeAgent();
  const execution = await agent.executeEffect({
    type: 'run', ref: 'job', command: ['echo', 'hi'], runtime: 'host',
    skillDigest: 'skill-1', limits: { timeoutMs: 500 },
  });
  assert.equal(execution.ok, true);
  assert.equal(execution.kind, 'sandbox');
  assert.deepEqual(calls, [{
    opId: calls[0]!.opId,
    command: ['echo', 'hi'],
    runtime: 'host',
    skillDigest: 'skill-1',
    limits: { timeoutMs: 500 },
  }]);
  assert.match(String(calls[0]!.opId), /^[0-9a-f]{64}$/);
});

test('executeEffect keeps callers opId and refuses a run without a command array', async () => {
  const { agent, calls } = makeAgent();
  const explicit = await agent.executeEffect({
    type: 'run', ref: 'job', opId: 'op-9', command: ['true'],
  });
  assert.equal(explicit.ok, true);
  assert.equal(calls[0]!.opId, 'op-9');

  const missing = await agent.executeEffect({ type: 'run', ref: 'job' });
  assert.deepEqual(missing, {
    ok: false, kind: 'sandbox', code: EFFECT_ERRORS.E_EFFECT_INVALID,
    message: 'run effect requires a non-empty string command array',
  });
  const empty = await agent.executeEffect({ type: 'run', command: [] });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, EFFECT_ERRORS.E_EFFECT_INVALID);
});

test('executeEffect maps sandbox failures to named refusals instead of throwing', async () => {
  const coded = makeAgent({ sandbox: { run: async () => { throw Object.assign(new Error('locked'), { code: 'E_SANDBOX_LOCKED' }); } } });
  const codedResult = await coded.agent.executeEffect({ type: 'run', command: ['true'] });
  assert.deepEqual(codedResult, {
    ok: false, kind: 'sandbox', code: 'E_SANDBOX_LOCKED', message: 'locked',
  });

  const bare = makeAgent({ sandbox: { run: async () => { throw new Error('boom'); } } });
  const bareResult = await bare.agent.executeEffect({ type: 'run', command: ['true'] });
  assert.equal(bareResult.ok, false);
  assert.equal(bareResult.code, EFFECT_ERRORS.E_SANDBOX_FAILED);
  assert.equal(bareResult.message, 'boom');
});

test('executeEffect inspects the workflow for wait and listen effects', async () => {
  const { agent, inspected } = makeAgent();
  const waiting = await agent.executeEffect({ type: 'wait', until: 'event' }, { runId: 'run-7' });
  assert.deepEqual(waiting, { ok: true, kind: 'workflow', state: { runId: 'run-7', state: 'running' } });
  assert.deepEqual(inspected, ['run-7']);

  const listening = await agent.executeEffect({ type: 'listen', to: 'approval' }, { runId: 'run-8' });
  assert.equal(listening.ok, true);
  assert.deepEqual(inspected, ['run-7', 'run-8']);

  const noRun = await agent.executeEffect({ type: 'wait' });
  assert.deepEqual(noRun, {
    ok: false, kind: 'workflow', code: EFFECT_ERRORS.E_EFFECT_RUN_ID_REQUIRED,
    message: 'wait and listen effects require a runId',
  });
});

test('executeEffect wraps workflow inspect failures', async () => {
  const coded = makeAgent({ workflow: { start: async () => ({}), inspect: async () => { throw Object.assign(new Error('gone'), { code: 'E_RUN_GONE' }); } } });
  const codedResult = await coded.agent.executeEffect({ type: 'wait' }, { runId: 'gone' });
  assert.deepEqual(codedResult, { ok: false, kind: 'workflow', code: 'E_RUN_GONE', message: 'gone' });

  const bare = makeAgent({ workflow: { start: async () => ({}), inspect: async () => { throw new Error('offline'); } } });
  const bareResult = await bare.agent.executeEffect({ type: 'listen' }, { runId: 'gone' });
  assert.equal(bareResult.code, EFFECT_ERRORS.E_WORKFLOW_FAILED);
  assert.equal(bareResult.message, 'offline');
});

test('executeEffect leaves pure effects alone and names effects that need a host executor', async () => {
  const { agent, calls } = makeAgent();
  assert.deepEqual(await agent.executeEffect({ type: 'set', id: 'a', value: 1 }), { ok: true, kind: 'none' });
  assert.deepEqual(await agent.executeEffect({ type: 'do', steps: [] }), { ok: true, kind: 'none' });
  const tool = await agent.executeEffect({ type: 'tool', tool: 'search', args: {} });
  assert.equal(tool.ok, false);
  assert.equal(tool.code, EFFECT_ERRORS.E_EFFECT_UNSUPPORTED);
  const invalid = await agent.executeEffect('not-an-effect');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, EFFECT_ERRORS.E_EFFECT_INVALID);
  const noType = await agent.executeEffect({});
  assert.equal(noType.code, EFFECT_ERRORS.E_EFFECT_INVALID);
  assert.equal(calls.length, 0);

  const hashed = await agent.executeEffect({ type: 'run', command: ['true'], opId: '' });
  assert.equal(hashed.ok, true);
  assert.match(String(calls[0]!.opId), /^[0-9a-f]{64}$/);
});

test('executeEffect uses fallback codes and messages when failures are message-less', async () => {
  const codedEmpty = makeAgent({ sandbox: { run: async () => { throw { code: 'E_X' }; } } });
  const codedResult = await codedEmpty.agent.executeEffect({ type: 'run', command: ['true'] });
  assert.equal(codedResult.code, 'E_X');
  assert.equal(codedResult.message, 'sandbox provider failed');

  const empty = makeAgent({ sandbox: { run: async () => { throw {}; } } });
  const emptyResult = await empty.agent.executeEffect({ type: 'run', command: ['true'] });
  assert.equal(emptyResult.code, EFFECT_ERRORS.E_SANDBOX_FAILED);
  assert.equal(emptyResult.message, 'sandbox provider failed');

  const workflowEmpty = makeAgent({ workflow: { start: async () => ({}), inspect: async () => { throw {}; } } });
  const workflowResult = await workflowEmpty.agent.executeEffect({ type: 'wait' }, { runId: 'r' });
  assert.equal(workflowResult.code, EFFECT_ERRORS.E_WORKFLOW_FAILED);
  assert.equal(workflowResult.message, 'workflow inspect failed');
});
