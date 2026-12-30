import test from 'node:test';
import assert from 'node:assert/strict';
import { OAK_KERNEL_PORT, validateTelemetryRecord } from '@agentix-e/operon-specs';
import type {
  OakKernelToolResult, PipelineHookEvent, TelemetryMetric, TelemetryPort, TelemetryRecord,
} from '@agentix-e/operon-specs';
import { BehaviorLog, createAgent } from '../../dist/agent/index.js';
import { COMPOSE_ERRORS, ComposeError, createOperonRuntime } from '../../dist/compose/index.js';
import { createObservability, createPipelineHooks } from '../../dist/observability/index.js';
import { SandboxError, createProviderRegistry } from '../../dist/sandbox/index.js';
import { WorkflowError, compileDefinition, createRuntime, createWorker } from '../../dist/workflow/index.js';
import type { DurableRuntime } from '../../dist/workflow/index.js';

function recorder(): { port: TelemetryPort; records: TelemetryRecord[] } {
  const records: TelemetryRecord[] = [];
  return {
    records,
    port: { contract: 'operon.telemetry.port/1', emit(list) { records.push(...list); } },
  };
}

const metricsNamed = (records: readonly TelemetryRecord[], name: string): TelemetryMetric[] =>
  records.filter((record): record is TelemetryMetric => record.kind === 'metric' && record.name === name);

const registryWith = (run?: (request: unknown) => Promise<Record<string, unknown>>) => {
  const registry = createProviderRegistry();
  registry.register('host-tool', {
    run: run ?? (async (request: unknown) => {
      const { command } = request as { command: string[] };
      return { exitCode: 0, stdout: new TextEncoder().encode(command.join(' ')), artifacts: [] };
    }),
  });
  registry.freeze();
  return registry;
};

const sandboxEnvironment = (registry = registryWith()) => ({
  sandbox: { registry, providerId: 'host-tool', declaredTier: 'J+D', available: ['J+D'], profile: 'development' as const },
});

const oakPort = (execute: (
  tool: string, args: unknown, options?: { readonly slots?: Record<string, unknown> },
) => OakKernelToolResult) => ({
  contract: OAK_KERNEL_PORT,
  list: () => [],
  execute,
});

const doc = { dsl: '1.1.0', namespace: 'acme', name: 'flow', version: '1.0.0' };
const make = (tasks: unknown[]) => ({ document: { ...doc }, do: tasks });

test('compose runtime validates observability inputs, exposes the facade and accepts null entries', () => {
  const bad: Array<Record<string, unknown>> = [
    { ...sandboxEnvironment(), hooks: {} },
    { ...sandboxEnvironment(), hooks: [] },
    { ...sandboxEnvironment(), telemetry: 'port' },
    { ...sandboxEnvironment(), telemetry: {} },
  ];
  for (const environment of bad) {
    assert.throws(
      () => createOperonRuntime(environment as never),
      (error: unknown) => error instanceof ComposeError && error.code === COMPOSE_ERRORS.E_COMPOSE_ENVIRONMENT_INVALID,
    );
  }
  const runtime = createOperonRuntime({ ...sandboxEnvironment(), hooks: null, telemetry: null });
  assert.equal(typeof runtime.observability.metric, 'function');
  const hooks = createPipelineHooks();
  const rec = recorder();
  const withObservability = createOperonRuntime({ ...sandboxEnvironment(), hooks, telemetry: rec.port });
  assert.equal(withObservability.observability.hooks, hooks);
});

test('compose sandbox port emits sandbox run events and metrics for ok, error and denied runs', async () => {
  const seen: PipelineHookEvent[] = [];
  const hooks = createPipelineHooks();
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  let calls = 0;
  const registry = registryWith(async (request) => {
    calls += 1;
    const { command } = request as { command: string[] };
    return { exitCode: 0, stdout: new TextEncoder().encode(command.join(' ')), artifacts: [] };
  });
  const runtime = createOperonRuntime({ ...sandboxEnvironment(registry), hooks, telemetry: rec.port });
  const result = await runtime.sandbox.run({ opId: 'op-1', command: ['/bin/echo', 'hi'] });
  assert.equal(result.exitCode, 0);
  const nodes = seen.map((event) => event.node);
  assert.deepEqual(nodes, ['sandbox.run.before', 'sandbox.run.after']);
  assert.deepEqual(seen[0]!.attributes, { 'operon.provider': 'host-tool' });
  assert.equal(seen[1]!.attributes['operon.outcome'], 'ok');
  assert.equal(calls, 1);
  assert.equal(metricsNamed(rec.records, 'operon.sandbox.runs').length, 1);
  assert.ok(metricsNamed(rec.records, 'operon.tool.calls').every((metric) => (
    metric.attributes['operon.tool.source'] === 'sandbox' && metric.attributes['operon.outcome'] === 'ok'
  )));
  assert.equal(metricsNamed(rec.records, 'operon.tool.duration').length, 1);
  for (const record of rec.records) assert.deepEqual(validateTelemetryRecord(record), { ok: true });

  const stop = hooks.intercept('sandbox.run.before', () => ({ allow: false, code: 'E_POLICY_BLOCK', reason: 'blocked' }));
  const before = calls;
  await assert.rejects(
    runtime.sandbox.run({ opId: 'op-2', command: ['/bin/echo', 'no'] }),
    (error: unknown) => error instanceof SandboxError && error.code === 'E_POLICY_BLOCK',
  );
  assert.equal(calls, before);
  const afterVeto = seen[seen.length - 1]!;
  assert.equal(afterVeto.node, 'sandbox.run.after');
  assert.deepEqual(afterVeto.attributes, {
    'operon.provider': 'host-tool', 'operon.outcome': 'error', 'operon.error_code': 'E_POLICY_BLOCK',
  });
  stop();
  hooks.intercept('sandbox.run.before', () => ({ allow: false, code: 'E_POLICY_SILENT' }));
  await assert.rejects(
    runtime.sandbox.run({ opId: 'op-3', command: ['/bin/echo', 'no'] }),
    (error: unknown) => error instanceof SandboxError && error.code === 'E_POLICY_SILENT',
  );
  const errorRuns = metricsNamed(rec.records, 'operon.sandbox.runs').filter((metric) => (
    metric.attributes['operon.outcome'] === 'error'
  ));
  assert.equal(errorRuns.length, 2);
});

test('compose sandbox port records provider failures and rethrows the sandbox error', async () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('sandbox.run.after', (event) => { seen.push(event); });
  const rec = recorder();
  const registry = registryWith(async () => { throw new Error('provider exploded'); });
  const runtime = createOperonRuntime({ ...sandboxEnvironment(registry), hooks, telemetry: rec.port });
  await assert.rejects(
    runtime.sandbox.run({ opId: 'op-1', command: ['/bin/echo', 'hi'] }),
    (error: unknown) => error instanceof SandboxError,
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.attributes['operon.error_code'], 'E_SANDBOX_CRASH');
  assert.equal(seen[0]!.attributes['operon.outcome'], 'error');
  const runs = metricsNamed(rec.records, 'operon.sandbox.runs');
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.attributes['operon.outcome'], 'error');
});

test('agent judge emits verdict events and validation failure metrics', () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('verdict.parsed', (event) => { seen.push(event); });
  const rec = recorder();
  const runtime = createOperonRuntime({ ...sandboxEnvironment(), hooks, telemetry: rec.port });
  const ok = runtime.agent.judge('{"status":"pass","score":0.9,"reason":"ok"}');
  assert.equal(ok.ok, true);
  assert.deepEqual(seen[0]!.attributes, { 'operon.verdict.status': 'pass', 'operon.verdict.score': 0.9 });
  const bad = runtime.agent.judge('not json');
  assert.equal(bad.ok, false);
  assert.equal(seen[1]!.attributes['operon.validation.code'], 'E_VERDICT_NOT_JSON');
  const failures = metricsNamed(rec.records, 'operon.validation.failures');
  assert.equal(failures.length, 1);
  assert.deepEqual(failures[0]!.attributes, {
    'operon.validation.kind': 'verdict_parse', 'operon.validation.code': 'E_VERDICT_NOT_JSON',
  });
});

test('agent oak tool effects emit vetoable tool events and tool metrics', async () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  let executeCalls = 0;
  const oak = oakPort(() => {
    executeCalls += 1;
    return { ok: true };
  });
  const runtime = createOperonRuntime({ ...sandboxEnvironment(), hooks, telemetry: rec.port, oak });
  const ok = await runtime.agent.executeEffect({ type: 'tool', tool: 'sum', args: { a: 1 } });
  assert.equal(ok.ok, true);
  assert.deepEqual(seen.map((event) => event.node), ['agent.tool.before', 'agent.tool.after']);
  assert.deepEqual(seen[0]!.attributes, { 'operon.tool.name': 'sum', 'operon.tool.source': 'oak' });
  assert.deepEqual(seen[1]!.attributes, {
    'operon.tool.name': 'sum', 'operon.tool.source': 'oak', 'operon.outcome': 'ok',
  });
  assert.equal(metricsNamed(rec.records, 'operon.tool.calls').length, 1);
  assert.equal(metricsNamed(rec.records, 'operon.tool.duration').length, 1);

  // A rejected result keeps the raw code on the execution and a safe code on the event.
  const rejecting = createOperonRuntime({
    ...sandboxEnvironment(),
    telemetry: rec.port,
    oak: oakPort(() => ({ ok: false, code: 'E_OAK_DENIED', message: 'no' })),
  });
  const rejected = await rejecting.agent.executeEffect({ type: 'tool', tool: 'sum' }, { runId: 'r-1' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'E_OAK_DENIED');

  // A throwing kernel port returns the fallback code and records an error outcome.
  const throwing = createOperonRuntime({
    ...sandboxEnvironment(),
    telemetry: rec.port,
    oak: oakPort(() => { throw new Error('kernel down'); }),
  });
  const thrown = await throwing.agent.executeEffect({ type: 'tool', tool: 'sum' });
  assert.equal(thrown.code, 'E_OAK_TOOL_FAILED');

  // A vetoed tool call never reaches the kernel port.
  hooks.intercept('agent.tool.before', () => ({ allow: false, code: 'E_POLICY_BLOCK', reason: 'blocked' }));
  const before = executeCalls;
  const denied = await runtime.agent.executeEffect({ type: 'tool', tool: 'sum' });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'E_POLICY_BLOCK');
  assert.equal(executeCalls, before);
  const deniedAfter = seen.find((event) => (
    event.node === 'agent.tool.after' && event.attributes['operon.error_code'] === 'E_POLICY_BLOCK'
  ));
  assert.ok(deniedAfter);
  const unnamed = await runtime.agent.executeEffect(
    { type: 'tool', tool: 'bad name!' },
    { ids: { runId: 'r-2' } },
  );
  assert.equal(unnamed.ok, false);
  const unknownTool = seen.find((event) => (
    event.node === 'agent.tool.before' && event.attributes['operon.tool.name'] === 'unknown'
  ));
  assert.ok(unknownTool);
  assert.equal(unknownTool.runId, 'r-2');
  const toolErrors = metricsNamed(rec.records, 'operon.tool.calls').filter((metric) => (
    metric.attributes['operon.outcome'] === 'error'
  ));
  assert.ok(toolErrors.length >= 3);
  for (const record of rec.records) assert.deepEqual(validateTelemetryRecord(record), { ok: true });
});

test('agent rejects a malformed observability facade at assembly time', () => {
  const base = {
    workflow: { start() {}, inspect() {} },
    sandbox: { run() {} },
    history: new BehaviorLog(),
  };
  assert.throws(
    () => createAgent({ ...base, observability: {} }),
    (error: unknown) => (error as { code?: string }).code === 'E_AGENT_CONFIG',
  );
  const agent = createAgent({ ...base, observability: createObservability() });
  assert.equal(typeof agent.executeEffect, 'function');
});

test('workflow worker emits node and commit events, vetoes nodes and reports faults', async () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  const obs = createObservability({ hooks, telemetry: rec.port });
  const functions = { twice: () => 2 };
  const runtime = createRuntime();
  const worker = createWorker({ runtime, functions, observability: obs });
  worker.addRun('r1', compileDefinition(make([
    { set: { a: 1 } },
    { call: 'twice', with: { n: '$.vars.a' }, output: 'out' },
  ]), { functions }), null);
  worker.lease('r1', 0);
  const first = worker.advance('r1', 0);
  assert.equal(first.effect?.kind, 'set');
  assert.deepEqual(seen.map((event) => event.node), [
    'workflow.node.before', 'workflow.commit.before', 'workflow.commit.after', 'workflow.node.after',
  ]);
  assert.deepEqual(seen[0]!.attributes, { 'operon.workflow.pc': 0, 'operon.workflow.op': 'set' });
  assert.equal(seen[0]!.runId, 'r1');
  assert.equal(seen[2]!.attributes['operon.outcome'], 'ok');
  assert.equal(seen[3]!.attributes['operon.outcome'], 'ok');
  const nodes = metricsNamed(rec.records, 'operon.workflow.nodes');
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0]!.attributes['operon.workflow.outcome'], 'ok');

  const second = await worker.advanceAsync('r1', 0);
  assert.equal(second.effect?.kind, 'call');
  assert.equal(metricsNamed(rec.records, 'operon.workflow.nodes').length, 2);
  const finished = worker.advance('r1', 0);
  assert.equal(finished.status, 'completed');
  assert.equal(seen[seen.length - 1]!.attributes['operon.workflow.op'], 'end');
  const settled = await worker.advanceAsync('r1', 0);
  assert.equal(settled.status, 'completed');

  // Vetoed node: no commit, named error and an error outcome.
  const vetoed = createPipelineHooks();
  const denied: PipelineHookEvent[] = [];
  vetoed.observe('workflow.node.after', (event) => { denied.push(event); });
  vetoed.intercept('workflow.node.before', () => ({ allow: false, code: 'E_NODE_BLOCKED', reason: 'no' }));
  const vetoWorker = createWorker({
    runtime: createRuntime(), functions,
    observability: createObservability({ hooks: vetoed, telemetry: rec.port }),
  });
  vetoWorker.addRun('r2', compileDefinition(make([{ set: { a: 1 } }]), { functions }), null);
  vetoWorker.lease('r2', 0);
  assert.throws(
    () => vetoWorker.advance('r2', 0),
    (error: unknown) => error instanceof WorkflowError && error.code === 'E_NODE_BLOCKED',
  );
  assert.equal(denied.length, 1);
  assert.equal(denied[0]!.attributes['operon.outcome'], 'error');
  assert.equal(denied[0]!.attributes['operon.error_code'], 'E_NODE_BLOCKED');

  // Fault: node after is an error without a fault code.
  const faultSeen: PipelineHookEvent[] = [];
  const faultHooks = createPipelineHooks();
  faultHooks.observe('workflow.node.after', (event) => { faultSeen.push(event); });
  const faultWorker = createWorker({
    runtime: createRuntime(),
    observability: createObservability({ hooks: faultHooks, telemetry: rec.port }),
  });
  faultWorker.addRun('r3', compileDefinition(make([{ raise: { type: 'Bad' } }])), null);
  faultWorker.lease('r3', 0);
  const faulted = faultWorker.advance('r3', 0);
  assert.equal(faulted.status, 'failed');
  assert.equal(faultSeen[0]!.attributes['operon.outcome'], 'error');
  assert.equal(faultSeen[0]!.attributes['operon.error_code'], undefined);
  for (const record of rec.records) assert.deepEqual(validateTelemetryRecord(record), { ok: true });
});

test('workflow worker reports a refused commit as an error node and rethrows the commit code', () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  const failing = {
    position: () => ({ epoch: 0, committedPosition: 0 }),
    commitCAS: () => ({ ok: false, code: 'E_COMMIT_CONFLICT', error: 'stale' }),
    checkpoint: () => { throw new Error('unreachable'); },
  } as unknown as DurableRuntime;
  const worker = createWorker({
    runtime: failing,
    observability: createObservability({ hooks, telemetry: rec.port }),
  });
  worker.addRun('r1', compileDefinition(make([{ set: { a: 1 } }])), null);
  worker.lease('r1', 0);
  assert.throws(
    () => worker.advance('r1', 0),
    (error: unknown) => error instanceof WorkflowError && error.code === 'E_COMMIT_CONFLICT',
  );
  assert.deepEqual(seen.map((event) => event.node), [
    'workflow.node.before', 'workflow.commit.before', 'workflow.commit.after', 'workflow.node.after',
  ]);
  assert.equal(seen[2]!.attributes['operon.outcome'], 'error');
  assert.equal(seen[2]!.attributes['operon.error_code'], 'E_COMMIT_CONFLICT');
  assert.equal(seen[3]!.attributes['operon.outcome'], 'error');
  assert.equal(seen[3]!.attributes['operon.error_code'], 'E_WORKFLOW_COMMIT_FAILED');
  const nodes = metricsNamed(rec.records, 'operon.workflow.nodes');
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0]!.attributes['operon.workflow.outcome'], 'error');
});
