import test from 'node:test';
import assert from 'node:assert/strict';
import { validateTelemetryRecord } from '@agentix-e/operon-specs';
import type {
  PipelineHookEvent, TelemetryLog, TelemetryMetric, TelemetryPort, TelemetryRecord, TelemetrySpan,
} from '@agentix-e/operon-specs';
import {
  createAgentHost, createMemoryRuntime, createReferenceMemoryProvider, HOST_ERRORS,
} from '../../dist/agent/index.js';
import type {
  AgentHostDelegateResult, AgentHostRuntime, CompiledProgram,
} from '../../dist/agent/index.js';
import { observability } from '../../dist/index.js';
import type { PipelineHooks } from '../../dist/observability/index.js';

const { createPipelineHooks } = observability;

const program = (instructions: readonly Record<string, unknown>[], digest = 'obs-digest'): CompiledProgram =>
  ({ dsl: 'obs-test', digest, instructions: instructions as unknown as CompiledProgram['instructions'] });

const allowAll = (): AgentHostDelegateResult => ({ ok: true, value: { answer: 1 } });

function recorder(): { port: TelemetryPort; records: TelemetryRecord[] } {
  const records: TelemetryRecord[] = [];
  return {
    records,
    port: { contract: 'operon.telemetry.port/1', emit(list) { records.push(...list); } },
  };
}

const assertValid = (records: readonly TelemetryRecord[]): void => {
  for (const record of records) assert.deepEqual(validateTelemetryRecord(record), { ok: true });
};

const metricsNamed = (records: readonly TelemetryRecord[], name: string): TelemetryMetric[] =>
  records.filter((record): record is TelemetryMetric => record.kind === 'metric' && record.name === name);

test('host observability options are validated and accepted', () => {
  const expectConfig = (options: Record<string, unknown>): void => {
    assert.throws(() => createAgentHost(options), (error: unknown) => (
      (error as { code?: string }).code === HOST_ERRORS.CONFIG
    ));
  };
  expectConfig({ runId: 'r', delegate: allowAll, hooks: {} });
  expectConfig({ runId: 'r', delegate: allowAll, hooks: { emit() {} } });
  expectConfig({ runId: 'r', delegate: allowAll, telemetry: {} });
  expectConfig({ runId: 'r', delegate: allowAll, telemetry: 'port' });
  const hooks = createPipelineHooks();
  const { port } = recorder();
  const host = createAgentHost({ runId: 'r', delegate: allowAll, hooks, telemetry: port });
  assert.equal(host.contract, 'operon.agent.host');
});

test('a completed local run emits step and gate events, the run span and the steps histogram', async () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  const host = createAgentHost({
    runId: 'run-obs',
    program: program([
      { pc: 0, id: 's0', kind: 'set', value: { a: 1 } },
      { pc: 1, id: 's1', kind: 'emit', event: 'tick' },
    ]),
    delegate: allowAll,
    hooks,
    telemetry: rec.port,
  });
  const out = await host.run();
  assert.equal(out.status, 'completed');
  assert.deepEqual(seen.map((event) => event.node), [
    'agent.run.before',
    'agent.step.before', 'agent.gate.before', 'agent.gate.after', 'agent.step.after',
    'agent.step.before', 'agent.gate.before', 'agent.gate.after', 'agent.step.after',
    'agent.run.after',
  ]);
  for (const event of seen) {
    assert.equal(event.runId, 'run-obs');
    assert.match(event.traceId ?? '', /^[0-9a-f]{32}$/);
    assert.match(event.spanId ?? '', /^[0-9a-f]{16}$/);
  }
  const first = seen[0]!;
  assert.deepEqual(first.attributes, { 'operon.run.kind': 'agent.host' });
  const stepBefore = seen[1]!;
  assert.deepEqual(stepBefore.attributes, { 'operon.step.index': 0, 'operon.step.kind': 'set' });
  assert.equal(seen[2]!.attributes['operon.step.kind'], 'set');
  assert.deepEqual(seen[3]!.attributes, { 'operon.step.index': 0, 'operon.step.kind': 'set', 'operon.outcome': 'ok' });
  assert.deepEqual(seen[4]!.attributes, { 'operon.step.index': 0, 'operon.step.kind': 'set', 'operon.outcome': 'done' });
  assert.deepEqual(seen[9]!.attributes, { 'operon.agent.outcome': 'done' });

  assertValid(rec.records);
  const steps = metricsNamed(rec.records, 'operon.agent.steps');
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.value, 2);
  assert.deepEqual(steps[0]!.attributes, { 'operon.agent.outcome': 'done' });
  const spans = rec.records.filter((record): record is TelemetrySpan => record.kind === 'span');
  assert.equal(spans.length, 1);
  assert.equal(spans[0]!.name, 'operon.run');
  assert.equal(spans[0]!.status, 'ok');
  assert.equal(spans[0]!.traceId, seen[0]!.traceId);
  assert.equal(spans[0]!.spanId, seen[0]!.spanId);
  assert.equal(spans[0]!.attributes?.['operon.surface'], 'agent');
});

test('gate refusals and step faults are named on metrics and events', async () => {
  const runWith = async (
    options: Record<string, unknown>,
  ): Promise<{ seen: PipelineHookEvent[]; records: TelemetryRecord[]; out: Awaited<ReturnType<AgentHostRuntime['run']>> }> => {
    const hooks = createPipelineHooks();
    const seen: PipelineHookEvent[] = [];
    hooks.observe('*', (event) => { seen.push(event); });
    const rec = recorder();
    const host = createAgentHost({ runId: 'run-gate', delegate: allowAll, hooks, telemetry: rec.port, ...options });
    const out = await host.run();
    assertValid(rec.records);
    return { seen, records: rec.records, out };
  };

  const policyDenied = await runWith({
    program: program([{ pc: 0, id: 's0', kind: 'set', value: 1 }]),
    policy: { allow: () => false },
  });
  assert.equal(policyDenied.out.status, 'refused');
  assert.equal(policyDenied.out.code, 'E_GATE_POLICY');
  const refusal = metricsNamed(policyDenied.records, 'operon.agent.gate.refusals');
  assert.equal(refusal.length, 1);
  assert.deepEqual(refusal[0]!.attributes, { 'operon.gate': 'step', 'operon.error_code': 'E_GATE_POLICY' });
  assert.deepEqual(metricsNamed(policyDenied.records, 'operon.agent.steps')[0]!.attributes, {
    'operon.agent.outcome': 'refused',
  });
  assert.equal(policyDenied.seen.some((event) => event.node === 'agent.gate.after'
    && event.attributes['operon.outcome'] === 'refused'), true);
  assert.equal(policyDenied.seen.some((event) => event.node === 'agent.step.after'
    && event.attributes['operon.error_code'] === 'E_GATE_POLICY'), true);
  const refusedSpan = policyDenied.records.find((record): record is TelemetrySpan => record.kind === 'span');
  assert.equal(refusedSpan?.status, 'error');
  assert.equal(refusedSpan?.errorCode, 'E_GATE_POLICY');

  const toolDenied = await runWith({
    program: program([{ pc: 0, id: 's0', kind: 'call', tool: 'lookup' }]),
    policy: { allow: () => false },
  });
  assert.deepEqual(metricsNamed(toolDenied.records, 'operon.agent.gate.refusals')[0]!.attributes, {
    'operon.gate': 'tool', 'operon.error_code': 'E_GATE_POLICY',
  });

  const budget = await runWith({
    program: program([{ pc: 0, id: 's0', kind: 'set', value: 1 }]),
    limits: { maxSteps: 0 },
  });
  assert.equal(budget.out.code, 'E_GATE_BUDGET');
  assert.deepEqual(metricsNamed(budget.records, 'operon.agent.gate.refusals')[0]!.attributes, {
    'operon.gate': 'budget', 'operon.error_code': 'E_GATE_BUDGET',
  });

  const fault = await runWith({ program: program([{ pc: 0, id: 's0', kind: 'bad kind' }]) });
  assert.equal(fault.out.status, 'failed');
  assert.equal(fault.out.code, 'E_STEP_UNSUPPORTED');
  const faultStep = fault.seen.find((event) => event.node === 'agent.step.after')!;
  assert.deepEqual(faultStep.attributes, {
    'operon.step.index': 0, 'operon.step.kind': 'unknown', 'operon.outcome': 'error',
    'operon.error_code': 'E_STEP_UNSUPPORTED',
  });
  assert.deepEqual(metricsNamed(fault.records, 'operon.agent.steps')[0]!.attributes, {
    'operon.agent.outcome': 'error',
  });
  const faultSpan = fault.records.find((record): record is TelemetrySpan => record.kind === 'span');
  assert.equal(faultSpan?.errorCode, 'E_STEP_UNSUPPORTED');
});

test('delegated tools are vetoable and produce named tool metrics', async () => {
  const events = async (options: Record<string, unknown>): Promise<{
    seen: PipelineHookEvent[]; records: TelemetryRecord[]; out: Awaited<ReturnType<AgentHostRuntime['run']>>;
  }> => {
    const hooks = createPipelineHooks();
    const seen: PipelineHookEvent[] = [];
    hooks.observe('*', (event) => { seen.push(event); });
    const rec = recorder();
    const host = createAgentHost({ runId: 'run-tool', delegate: allowAll, hooks, telemetry: rec.port, ...options });
    const out = await host.run();
    assertValid(rec.records);
    return { seen, records: rec.records, out };
  };

  const allowed = await events({ program: program([{ pc: 0, id: 's0', kind: 'call', tool: 'search' }]) });
  assert.equal(allowed.out.status, 'completed');
  const veto = allowed.seen.filter((event) => event.node === 'agent.tool.before');
  assert.equal(veto.length, 1);
  assert.deepEqual(veto[0]!.attributes, { 'operon.tool.name': 'search', 'operon.tool.source': 'gateway' });
  const after = allowed.seen.find((event) => event.node === 'agent.tool.after')!;
  assert.deepEqual(after.attributes, {
    'operon.tool.name': 'search', 'operon.tool.source': 'gateway', 'operon.outcome': 'ok',
  });
  assert.deepEqual(metricsNamed(allowed.records, 'operon.tool.calls')[0]!.attributes, {
    'operon.tool.source': 'gateway', 'operon.outcome': 'ok',
  });
  const durations = metricsNamed(allowed.records, 'operon.tool.duration');
  assert.equal(durations.length, 1);
  assert.equal(durations[0]!.value >= 0, true);
  assert.equal(durations[0]!.type, 'histogram');

  const unnamed = await events({ program: program([{ pc: 0, id: 's0', kind: 'call' }]) });
  assert.equal(unnamed.seen.find((event) => event.node === 'agent.tool.before')!.attributes['operon.tool.name'], 'unknown');

  const runEffect = await events({ program: program([{ pc: 0, id: 's0', kind: 'run', ref: 'shell', command: ['echo'] }]) });
  assert.equal(runEffect.seen.find((event) => event.node === 'agent.tool.before')!.attributes['operon.tool.name'], 'shell');

  const failed = await events({
    program: program([{ pc: 0, id: 's0', kind: 'call', tool: 'search' }]),
    delegate: () => ({ ok: false, code: 'CustomCode' }),
  });
  assert.equal(failed.out.status, 'failed');
  assert.equal(failed.out.code, 'CustomCode');
  assert.deepEqual(failed.seen.find((event) => event.node === 'agent.tool.after')!.attributes, {
    'operon.tool.name': 'search', 'operon.tool.source': 'gateway', 'operon.outcome': 'error',
    'operon.error_code': 'CustomCode',
  });
  assert.deepEqual(metricsNamed(failed.records, 'operon.tool.calls')[0]!.attributes, {
    'operon.tool.source': 'gateway', 'operon.outcome': 'error',
  });
  const failedSpan = failed.records.find((record): record is TelemetrySpan => record.kind === 'span');
  assert.equal(failedSpan?.errorCode, 'E_RUN_FAILED');

  const malformed = await events({
    program: program([{ pc: 0, id: 's0', kind: 'call', tool: 'search' }]),
    delegate: () => ({ ok: false, code: 'not a code!' }),
  });
  assert.equal(malformed.out.code, 'not a code!');
  assert.deepEqual(malformed.seen.find((event) => event.node === 'agent.tool.after')!.attributes, {
    'operon.tool.name': 'search', 'operon.tool.source': 'gateway', 'operon.outcome': 'error',
  });
  assert.deepEqual(malformed.seen.find((event) => event.node === 'agent.step.after')!.attributes, {
    'operon.step.index': 0, 'operon.step.kind': 'call', 'operon.outcome': 'error',
    'operon.error_code': HOST_ERRORS.DELEGATE_FAILED,
  });

  const hooks = createPipelineHooks();
  hooks.intercept('agent.tool.before', () => ({ allow: false, code: 'E_POLICY_BLOCK', reason: 'blocked' }));
  let calls = 0;
  const rec = recorder();
  const denied = await createAgentHost({
    runId: 'run-deny',
    program: program([{ pc: 0, id: 's0', kind: 'call', tool: 'search' }]),
    delegate: () => { calls += 1; return allowAll(); },
    hooks,
    telemetry: rec.port,
  }).run();
  assert.equal(denied.status, 'refused');
  assert.equal(denied.code, 'E_POLICY_BLOCK');
  assert.equal(calls, 0);
  assert.deepEqual(metricsNamed(rec.records, 'operon.agent.gate.refusals')[0]!.attributes, {
    'operon.gate': 'tool', 'operon.error_code': 'E_POLICY_BLOCK',
  });
  assertValid(rec.records);

  const brokenRec = recorder();
  const broken = { emit() {}, decide() { throw new Error('registry down'); } };
  const failClosed = await createAgentHost({
    runId: 'run-broken',
    program: program([{ pc: 0, id: 's0', kind: 'call', tool: 'search' }]),
    delegate: allowAll,
    hooks: broken as unknown as PipelineHooks,
    telemetry: brokenRec.port,
  }).run();
  assert.equal(failClosed.status, 'refused');
  assert.equal(failClosed.code, 'E_HOOK_THREW');
  assert.equal(metricsNamed(brokenRec.records, 'operon.hooks.errors').length, 1);
  assertValid(brokenRec.records);

  const delegation = await events({
    program: program([{ pc: 0, id: 's0', kind: 'call', tool: 'search' }]),
    limits: { maxDelegations: 0 },
  });
  assert.equal(delegation.out.code, HOST_ERRORS.DELEGATION_BUDGET);
  assert.deepEqual(metricsNamed(delegation.records, 'operon.agent.gate.refusals')[0]!.attributes, {
    'operon.gate': 'delegation', 'operon.error_code': HOST_ERRORS.DELEGATION_BUDGET,
  });
});

test('fork steps report completion, delegation budget and policy refusals', async () => {
  const forkProgram = (branches: unknown, extra: Record<string, unknown> = {}): CompiledProgram => program([
    { pc: 0, id: 'f0', kind: 'fork', branches, ...extra },
  ]);
  const runWith = async (options: Record<string, unknown>): Promise<{
    seen: PipelineHookEvent[]; records: TelemetryRecord[]; out: Awaited<ReturnType<AgentHostRuntime['run']>>;
  }> => {
    const hooks = createPipelineHooks();
    const seen: PipelineHookEvent[] = [];
    hooks.observe('*', (event) => { seen.push(event); });
    const rec = recorder();
    const host = createAgentHost({ runId: 'run-fork', delegate: allowAll, hooks, telemetry: rec.port, ...options });
    const out = await host.run();
    assertValid(rec.records);
    return { seen, records: rec.records, out };
  };

  const branches = [
    { id: 'a', side: 'local', steps: [{ kind: 'set', value: 1 }] },
    { id: 'b', side: 'remote', effect: { type: 'tool', tool: 'lookup', args: {} } },
  ];
  const completed = await runWith({
    program: forkProgram(branches),
    delegate: (request: { step: Record<string, unknown> }) => ({
      ok: true, value: String(request.step.branch), authority: { position: 1, digest: 'd1' },
    }),
  });
  assert.equal(completed.out.status, 'completed');
  assert.deepEqual(completed.seen.find((event) => event.node === 'agent.step.after')!.attributes, {
    'operon.step.index': 0, 'operon.step.kind': 'fork', 'operon.outcome': 'done',
  });

  const delegation = await runWith({ program: forkProgram(branches), limits: { maxDelegations: 0 } });
  assert.equal(delegation.out.code, HOST_ERRORS.DELEGATION_BUDGET);
  assert.deepEqual(metricsNamed(delegation.records, 'operon.agent.gate.refusals')[0]!.attributes, {
    'operon.gate': 'delegation', 'operon.error_code': HOST_ERRORS.DELEGATION_BUDGET,
  });

  const nestedBranches = [
    { id: 'outer', side: 'local', steps: [{ kind: 'fork', branches: [branches[1]] }] },
  ];
  const denied = await runWith({
    program: forkProgram(nestedBranches),
    policy: {
      allow: (effect: unknown): boolean => {
        const list = (effect as { branches?: Array<{ steps?: Array<{ kind?: string }> }> }).branches ?? [];
        return list.some((branch) => Array.isArray(branch.steps) && branch.steps.some((step) => step.kind === 'fork'));
      },
    },
  });
  assert.equal(denied.out.code, 'E_GATE_POLICY');
  assert.deepEqual(metricsNamed(denied.records, 'operon.agent.gate.refusals')[0]!.attributes, {
    'operon.gate': 'step', 'operon.error_code': 'E_GATE_POLICY',
  });

  const receiptFailure = await runWith({
    program: forkProgram([branches[1]]),
    delegate: () => ({ ok: false, code: 'bad code!' }),
  });
  assert.equal(receiptFailure.out.code, 'bad code!');
  assert.deepEqual(receiptFailure.seen.find((event) => event.node === 'agent.step.after')!.attributes, {
    'operon.step.index': 0, 'operon.step.kind': 'fork', 'operon.outcome': 'error',
    'operon.error_code': HOST_ERRORS.DELEGATE_FAILED,
  });

  const stale = await runWith({
    program: forkProgram([branches[1]]),
    delegate: () => ({ ok: true, value: 1, authority: { position: 0, digest: 'zero' } }),
  });
  assert.equal(stale.out.code, HOST_ERRORS.AUTHORITY_STALE);
  assert.deepEqual(stale.seen.find((event) => event.node === 'agent.step.after')!.attributes, {
    'operon.step.index': 0, 'operon.step.kind': 'fork', 'operon.outcome': 'error',
    'operon.error_code': HOST_ERRORS.AUTHORITY_STALE,
  });
});

test('memory recall and propose are observable and propose is vetoable', async () => {
  const provider = createReferenceMemoryProvider({
    remote: [{ id: 'r1', text: 'remote runbook', score: 1 }],
    local: [{ id: 'l1', text: 'local runbook', score: 2 }],
    localRecall: true,
    deviceId: 'dev-1',
    owner: 'owner-1',
    tickets: [{ token: 'ticket-1' }],
  });
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  const host = createAgentHost({
    runId: 'run-memory',
    delegate: allowAll,
    memory: createMemoryRuntime({ provider }),
    hooks,
    telemetry: rec.port,
  });
  const recalled = await host.recall({ query: 'runbook', ticket: { schema: 'operon.memory.ticket/1', token: 'ticket-1' } });
  assert.equal(recalled?.ok, true);
  assert.deepEqual(seen.map((event) => event.node), ['memory.recall.before', 'memory.recall.after']);
  assert.deepEqual(seen[1]!.attributes, { 'operon.memory.op': 'recall', 'operon.outcome': 'ok' });
  assert.deepEqual(metricsNamed(rec.records, 'operon.memory.operations')[0]!.attributes, {
    'operon.memory.op': 'recall', 'operon.outcome': 'ok',
  });

  const proposed = await host.propose({ text: 'a new memory' });
  assert.equal(proposed?.ok, true);
  assert.deepEqual(seen.slice(2).map((event) => event.node), ['memory.propose.before', 'memory.propose.after']);
  assert.deepEqual(seen[3]!.attributes, { 'operon.memory.op': 'propose', 'operon.outcome': 'ok' });
  assert.deepEqual(metricsNamed(rec.records, 'operon.memory.operations').map((m) => m.attributes), [
    { 'operon.memory.op': 'recall', 'operon.outcome': 'ok' },
    { 'operon.memory.op': 'propose', 'operon.outcome': 'ok' },
  ]);
  assertValid(rec.records);

  // Degraded outcomes (the runtime degraded instead of throwing) count as errors.
  const unstable = createMemoryRuntime({
    provider: {
      name: 'unstable',
      recall() { throw new Error('read failed'); },
      propose() { throw new Error('write failed'); },
    },
  });
  const degradedRec = recorder();
  const degradedHost = createAgentHost({
    runId: 'run-degraded',
    delegate: allowAll,
    memory: unstable,
    hooks,
    telemetry: degradedRec.port,
  });
  const degradedRecall = await degradedHost.recall({ query: 'q' });
  assert.equal(degradedRecall?.ok, false);
  const degradedPropose = await degradedHost.propose({ text: 't' });
  assert.equal(degradedPropose?.ok, false);
  assert.deepEqual(metricsNamed(degradedRec.records, 'operon.memory.operations').map((m) => m.attributes), [
    { 'operon.memory.op': 'recall', 'operon.outcome': 'error' },
    { 'operon.memory.op': 'propose', 'operon.outcome': 'error' },
  ]);
  assert.deepEqual(seen.slice(-4).map((event) => event.node), [
    'memory.recall.before', 'memory.recall.after', 'memory.propose.before', 'memory.propose.after',
  ]);
  assertValid(degradedRec.records);

  // A throwing memory runtime is counted and re-shown to the caller.
  const stub = {
    contract: 'operon.memory.provider' as const,
    providerName: 'stub',
    maxItems: 5,
    recall: async () => { throw new Error('read failed'); },
    enrichRequest: async () => { throw new Error('unused'); },
    propose: async () => { throw new Error('write failed'); },
    handleAguiEvent: async () => { throw new Error('unused'); },
  };
  const failingRec = recorder();
  const failing = createAgentHost({ runId: 'run-failing', delegate: allowAll, memory: stub, telemetry: failingRec.port });
  await assert.rejects(failing.recall({ query: 'q' }), /read failed/);
  await assert.rejects(failing.propose({ text: 't' }), /write failed/);
  assert.deepEqual(metricsNamed(failingRec.records, 'operon.memory.operations').map((m) => m.attributes), [
    { 'operon.memory.op': 'recall', 'operon.outcome': 'error' },
    { 'operon.memory.op': 'propose', 'operon.outcome': 'error' },
  ]);
  assertValid(failingRec.records);

  // A propose interceptor vetoes before the runtime is called.
  const vetoHooks = createPipelineHooks();
  vetoHooks.intercept('memory.propose.before', () => ({ allow: false, code: 'E_MEMORY_HELD', reason: 'held' }));
  let proposeCalls = 0;
  const vetoRec = recorder();
  const vetoed = createAgentHost({
    runId: 'run-veto',
    delegate: allowAll,
    memory: {
      ...stub,
      propose: async () => { proposeCalls += 1; return { ok: true as const, admitted: true, id: 'm1', reason: null }; },
    },
    hooks: vetoHooks,
    telemetry: vetoRec.port,
  });
  const refused = await vetoed.propose({ text: 't' });
  assert.deepEqual(refused, { ok: false, degraded: true, code: 'E_MEMORY_HELD', cause: 'hook-denied' });
  assert.equal(proposeCalls, 0);
  assert.deepEqual(metricsNamed(vetoRec.records, 'operon.memory.operations')[0]!.attributes, {
    'operon.memory.op': 'propose', 'operon.outcome': 'error',
  });
  assertValid(vetoRec.records);
});

test('fork memory recall failures degrade through the observability path', async () => {
  const stub = {
    contract: 'operon.memory.provider' as const,
    providerName: 'stub',
    maxItems: 5,
    recall: async () => { throw new Error('read failed'); },
    enrichRequest: async () => { throw new Error('unused'); },
    propose: async () => { throw new Error('unused'); },
    handleAguiEvent: async () => { throw new Error('unused'); },
  };
  const rec = recorder();
  const host = createAgentHost({
    runId: 'run-fork-memory',
    program: program([{
      pc: 0,
      id: 'f0',
      kind: 'fork',
      branches: [{ id: 'a', side: 'local', steps: [{ kind: 'set', value: 1 }] }],
      memory: { query: 'runbook' },
    }]),
    delegate: allowAll,
    memory: stub,
    telemetry: rec.port,
  });
  const out = await host.run();
  assert.equal(out.ok, true);
  const aggregate = out.state.values['step.0'] as { memory?: { ok?: boolean } };
  assert.equal(aggregate.memory?.ok, false);
  assert.deepEqual(metricsNamed(rec.records, 'operon.memory.operations')[0]!.attributes, {
    'operon.memory.op': 'recall', 'operon.outcome': 'error',
  });
  assertValid(rec.records);
  const logs = rec.records.filter((record): record is TelemetryLog => record.kind === 'log');
  assert.equal(logs.length, 0);
});
