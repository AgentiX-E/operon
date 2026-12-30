import test from 'node:test';
import assert from 'node:assert/strict';
import { validateTelemetryRecord } from '@agentix-e/operon-specs';
import type {
  PipelineHookEvent, TelemetryMetric, TelemetryPort, TelemetryRecord, TelemetrySpan,
} from '@agentix-e/operon-specs';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { ReviewStore } = __agent;
import { initialHarnessSearch, acceptHarnessRound } from '../../dist/agent/index.js';
import {
  createLearningRuntime, LearningError, LEARNING_RUNTIME_ERRORS,
} from '../../dist/learning/index.js';
import { createObservability, createPipelineHooks } from '../../dist/observability/index.js';
import {
  createChatClient, createChatPlanner, createOpenAICompatiblePlanner, planSkill,
  refineSkill, createSkillReview,
} from '../../dist/skills/index.js';
import {
  beginLlmCall, completeLlmCall, failLlmCall, rateLimitedLlmCall, refusalLlmCall, retryLlmCall,
} from '../../dist/skills/apiskill/llm-telemetry.js';
import type { Skill } from '../../dist/skills/types.js';

function recorder(): { port: TelemetryPort; records: TelemetryRecord[] } {
  const records: TelemetryRecord[] = [];
  return {
    records,
    port: { contract: 'operon.telemetry.port/1', emit(list) { records.push(...list); } },
  };
}

const metricsNamed = (records: readonly TelemetryRecord[], name: string): TelemetryMetric[] =>
  records.filter((record): record is TelemetryMetric => record.kind === 'metric' && record.name === name);

const assertAllValid = (records: readonly TelemetryRecord[]): void => {
  for (const record of records) assert.deepEqual(validateTelemetryRecord(record), { ok: true });
};

const chatReply = (content: string, usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } = {}) =>
  JSON.stringify({
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12, ...usage },
  });

const messages = [{ role: 'user', content: 'hello' }];

test('chat client emits gen_ai.chat span, token and request metrics, and purpose from the call', async () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  const obs = createObservability({ hooks, telemetry: rec.port });
  const client = createChatClient({
    provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://llm.example.test',
    observability: obs,
    fetchImpl: async () => new Response(chatReply('{"ok":true}'), { status: 200 }),
  });
  const result = await client.chat(messages, { purpose: 'repair' });
  assert.equal(result.usage.totalTokens, 12);
  const nodes = seen.map((event) => event.node);
  assert.deepEqual(nodes, ['agent.llm.before', 'agent.llm.after']);
  assert.equal(seen[0]!.attributes['operon.purpose'], 'repair');
  assert.deepEqual(seen[1]!.attributes, { 'operon.purpose': 'repair', 'operon.outcome': 'ok' });
  const spans = rec.records.filter((record): record is TelemetrySpan => record.kind === 'span');
  assert.equal(spans.length, 1);
  assert.equal(spans[0]!.name, 'gen_ai.chat');
  assert.equal(spans[0]!.status, 'ok');
  assert.equal(spans[0]!.attributes?.['gen_ai.provider.name'], 'deepseek');
  assert.equal(spans[0]!.attributes?.['gen_ai.usage.input_tokens'], 5);
  assert.equal(spans[0]!.attributes?.['gen_ai.response.finish_reasons'], 'stop');
  const tokenMetrics = metricsNamed(rec.records, 'gen_ai.client.token.usage');
  assert.equal(tokenMetrics.length, 2);
  assert.deepEqual(tokenMetrics.map((metric) => metric.attributes['gen_ai.token.type']), ['input', 'output']);
  assert.equal(metricsNamed(rec.records, 'operon.llm.requests').length, 1);
  assert.equal(metricsNamed(rec.records, 'gen_ai.client.operation.duration').length, 1);
  assertAllValid(rec.records);
});

test('chat client records retry reasons, rate limits and failure spans', async () => {
  const rec = recorder();
  const obs = createObservability({ telemetry: rec.port });
  let calls = 0;
  const limited = createChatClient({
    model: 'deepseek-chat', baseUrl: 'https://llm.example.test', observability: obs,
    maxRetries: 1, baseDelayMs: 0, sleep: () => undefined,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? new Response('{}', { status: 429, headers: { 'retry-after': '0' } })
        : new Response(chatReply('{}'), { status: 200 });
    },
  });
  await limited.chat(messages);
  assert.equal(metricsNamed(rec.records, 'operon.llm.rate_limited').length, 1);
  const retries = metricsNamed(rec.records, 'operon.llm.retries');
  assert.equal(retries.length, 1);
  assert.equal(retries[0]!.attributes['operon.reason'], '429');

  const serverError = createChatClient({
    model: 'deepseek-chat', baseUrl: 'https://llm.example.test', observability: obs,
    maxRetries: 0,
    fetchImpl: async () => new Response('{}', { status: 503 }),
  });
  await assert.rejects(serverError.chat(messages));
  const failedSpans = rec.records.filter((record): record is TelemetrySpan => record.kind === 'span' && record.status === 'error');
  assert.equal(failedSpans.length, 1);
  assert.equal(failedSpans[0]!.errorCode, 'E_APISKILL_PLANNER_HTTP');
  assert.equal(metricsNamed(rec.records, 'operon.llm.requests').filter((m) => m.attributes['operon.outcome'] === 'error').length, 1);

  const networkRetry = createChatClient({
    model: 'deepseek-chat', baseUrl: 'https://llm.example.test', observability: obs,
    maxRetries: 1, baseDelayMs: 0, sleep: () => undefined,
    fetchImpl: async () => { throw new Error('network down'); },
  });
  await assert.rejects(networkRetry.chat(messages));
  // A non-timeout transport error retries without a classified retry reason.
  assert.equal(metricsNamed(rec.records, 'operon.llm.retries').length, 1);

  const timeout = createChatClient({
    model: 'deepseek-chat', baseUrl: 'https://llm.example.test', observability: obs,
    timeoutMs: 5, maxRetries: 1, baseDelayMs: 0, sleep: () => undefined,
    fetchImpl: (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  await assert.rejects(timeout.chat(messages));
  const reasons = metricsNamed(rec.records, 'operon.llm.retries').map((metric) => metric.attributes['operon.reason']);
  assert.deepEqual(reasons, ['429', 'timeout']);
  assertAllValid(rec.records);
});

test('chat client honours the vetoable agent.llm.before node and reports budget exhaustion', async () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  const obs = createObservability({ hooks, telemetry: rec.port });
  let calls = 0;
  const client = createChatClient({
    model: 'deepseek-chat', baseUrl: 'https://llm.example.test', observability: obs, maxRequests: 1,
    fetchImpl: async () => { calls += 1; return new Response(chatReply('{}'), { status: 200 }); },
  });
  const stop = hooks.intercept('agent.llm.before', () => ({ allow: false, code: 'E_POLICY_BLOCK', reason: 'blocked' }));
  await assert.rejects(client.chat(messages), (error: unknown) => (
    error instanceof Error && (error as { code?: string }).code === 'E_POLICY_BLOCK'
  ));
  assert.equal(calls, 0);
  assert.equal(seen.at(-1)!.node, 'agent.llm.after');
  assert.equal(seen.at(-1)!.attributes['operon.outcome'], 'refused');
  stop();
  await client.chat(messages);
  await assert.rejects(client.chat(messages), (error: unknown) => (
    error instanceof Error && (error as { code?: string }).code === 'E_APISKILL_BUDGET'
  ));
  const budgetSpan = rec.records.filter((record): record is TelemetrySpan => record.kind === 'span' && record.status === 'error');
  assert.equal(budgetSpan.length, 1);
  assert.equal(budgetSpan[0]!.errorCode, 'E_APISKILL_BUDGET');

  assert.throws(() => createChatClient({
    model: 'm', baseUrl: 'https://llm.example.test', purpose: 'unknown-purpose',
  }), (error: unknown) => error instanceof Error);
  assert.throws(() => createChatClient({
    model: 'm', baseUrl: 'https://llm.example.test', observability: {},
  }), (error: unknown) => error instanceof Error);
  assertAllValid(rec.records);
});

test('http planner instruments propose and repair calls and honours the veto', async () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  const obs = createObservability({ hooks, telemetry: rec.port });
  const planner = createOpenAICompatiblePlanner({
    provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://llm.example.test',
    observability: obs, sleep: () => undefined, baseDelayMs: 0, maxRetries: 1,
    fetchImpl: async () => new Response(chatReply('{"steps":[]}', { prompt_tokens: 3, completion_tokens: 4 }), { status: 200 }),
  });
  const catalog = {
    schema: 'operon.apiskill.catalog/v1',
    operations: [{ operationId: 'GET_items', method: 'GET', pathTemplate: '/items', summary: 'list', parameters: [] }],
  };
  await planner.propose({ schema: 'x', task: 'list items', skillSchema: 'y', catalog } as never);
  await planner.repair({
    request: { task: 'list items' },
    previous: { steps: [] },
    errors: [{ code: 'E_X', message: 'bad' }],
  } as never);
  assert.deepEqual(
    seen.filter((event) => event.node === 'agent.llm.before').map((event) => event.attributes['operon.purpose']),
    ['planner', 'repair'],
  );
  const tokenMetrics = metricsNamed(rec.records, 'gen_ai.client.token.usage');
  assert.equal(tokenMetrics.length, 4);
  assert.equal(metricsNamed(rec.records, 'gen_ai.client.operation.duration').length, 2);
  assertAllValid(rec.records);

  const stop = hooks.intercept('agent.llm.before', () => ({ allow: false, code: 'E_LLM_BLOCKED' }));
  await assert.rejects(planner.propose({} as never), (error: unknown) => (
    error instanceof Error && (error as { code?: string }).code === 'E_LLM_BLOCKED'
  ));
  stop();

  const failing = createOpenAICompatiblePlanner({
    model: 'deepseek-chat', baseUrl: 'https://llm.example.test', observability: obs,
    sleep: () => undefined, baseDelayMs: 0, maxRetries: 0,
    fetchImpl: async () => new Response('nope', { status: 500 }),
  });
  await assert.rejects(failing.propose({ task: 'x' } as never));
  assert.ok(metricsNamed(rec.records, 'operon.llm.requests').some((m) => m.attributes['operon.outcome'] === 'error'));
  assert.throws(() => createOpenAICompatiblePlanner({
    model: 'm', baseUrl: 'https://llm.example.test', observability: 'bad',
  }), (error: unknown) => error instanceof Error);
});

test('planSkill counts planner repair failures through the observability facade', async () => {
  const rec = recorder();
  const obs = createObservability({ telemetry: rec.port });
  const catalog = {
    schema: 'operon.apiskill.catalog/v1',
    operations: [{ operationId: 'GET_items', method: 'GET', pathTemplate: '/items', summary: 'list', parameters: [] }],
  };
  const planner = {
    provider: 'test', model: 'm',
    propose: () => ({ schema: 'wrong' }),
    repair: () => { throw Object.assign(new Error('repair failed'), { code: 'E_BAD_REPAIR' }); },
  };
  const result = await planSkill({ catalog, task: 'list items', planner, maxRepairRounds: 1, observability: obs });
  assert.equal(result.ok, true);
  assert.ok(result.errors.length >= 2);
  const failures = metricsNamed(rec.records, 'operon.validation.failures');
  assert.ok(failures.length >= 2);
  assert.ok(failures.every((metric) => (
    metric.attributes['operon.validation.kind'] === 'planner_repair'
    && typeof metric.attributes['operon.validation.code'] === 'string'
  )));
  assert.ok(failures.some((metric) => metric.attributes['operon.validation.code'] === 'E_API_SKILL_INPUT'));
  assertAllValid(rec.records);
  await assert.rejects(planSkill({ catalog, task: 'list items', planner, observability: {} }));
});

test('createChatPlanner tags propose and repair purposes on the underlying client', async () => {
  const rec = recorder();
  const obs = createObservability({ telemetry: rec.port });
  const client = createChatClient({
    model: 'm', baseUrl: 'https://llm.example.test', observability: obs,
    fetchImpl: async () => new Response(chatReply('{"steps":[]}'), { status: 200 }),
  });
  const planner = createChatPlanner(client);
  await planner.propose({ task: 'x', skillSchema: 'y', catalog: {} });
  await planner.repair({ request: { task: 'x' }, previous: {}, errors: [{ code: 'E', message: 'm' }] });
  const before = rec.records.filter((record) => record.kind === 'metric' && record.name === 'operon.llm.requests');
  assert.equal(before.length, 2);
  const spans = rec.records.filter((record): record is TelemetrySpan => record.kind === 'span');
  assert.deepEqual(spans.map((span) => span.attributes?.['operon.purpose']), ['planner', 'repair']);
});

const skill = (): Skill => ({ path: ['refine'], name: 'refine.skill', steps: [{ op: 'fetch' }, { op: 'post' }] });

test('refineSkill emits refine events, outcome rounds and the refine span', () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  const obs = createObservability({ hooks, telemetry: rec.port });
  const result = refineSkill(skill(), {
    observability: obs,
    proposals: [
      { kind: 'delete', at: 1 },
      { kind: 'add', at: 2, step: { op: 'emit' } },
      { kind: 'delete', at: 1 },
    ],
    evaluate: (candidate: Skill) => (candidate.steps.length === 1 ? 0.9 : 0.5),
  });
  assert.ok(result.accepted.length >= 1);
  assert.deepEqual(seen.map((event) => event.node), ['skill.refine.before', 'skill.refine.after']);
  assert.equal(seen[1]!.attributes['operon.skill.outcome'], 'improved');
  const rounds = metricsNamed(rec.records, 'operon.skill.refine.rounds');
  assert.ok(rounds.length >= 1);
  assert.ok(rounds.every((metric) => ['improved', 'tie', 'rejected'].includes(String(metric.attributes['operon.skill.outcome']))));
  const spans = rec.records.filter((record): record is TelemetrySpan => record.kind === 'span');
  assert.equal(spans.length, 1);
  assert.equal(spans[0]!.name, 'operon.skill.refine');
  assertAllValid(rec.records);

  const tied = refineSkill(skill(), {
    observability: obs,
    proposals: [{ kind: 'delete', at: 1 }],
    evaluate: () => 0.5,
  });
  assert.ok(tied.accepted.length === 1, 'a shorter skill at tie is accepted');
  const afterRounds = metricsNamed(rec.records, 'operon.skill.refine.rounds');
  assert.ok(afterRounds.some((metric) => metric.attributes['operon.skill.outcome'] === 'tie'));

  const flat = refineSkill(skill(), {
    observability: obs,
    proposals: [{ kind: 'add', at: 2, step: { op: 'emit' } }],
    evaluate: (candidate: Skill) => (candidate.steps.length > 2 ? 0.4 : 0.5),
  });
  assert.equal(flat.accepted.length, 0);
  assert.ok(metricsNamed(rec.records, 'operon.skill.refine.rounds').some((metric) => (
    metric.attributes['operon.skill.outcome'] === 'rejected'
  )));
  assert.throws(() => refineSkill(skill(), {
    observability: {} as never, proposals: [], evaluate: () => 0.5,
  }), (error: unknown) => error instanceof Error);
});

const reviewCandidate = (): Skill => ({
  path: ['refund'],
  name: 'refund.skill',
  steps: [{ op: 'fetch', tool: 'orders.get' }, { op: 'post', tool: 'refunds.create' }],
});

test('skill review honours the vetoable skill.review.before node and reports outcomes', async () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  const obs = createObservability({ hooks, telemetry: rec.port });
  const store = new ReviewStore();
  const flow = createSkillReview({
    store,
    observability: obs,
    provider: { name: 'fake', review: async () => ({ findings: [], summary: 'clean' }) },
  });
  flow.submit(reviewCandidate(), { revision: 'rev-1' });
  const approved = await flow.review({ context: { task: 'refund' } });
  assert.equal(approved.ok, true);
  assert.deepEqual(seen.map((event) => event.node), ['skill.review.before', 'skill.review.after']);
  assert.equal(seen[1]!.attributes['operon.outcome'], 'ok');

  flow.submit(reviewCandidate(), { revision: 'rev-2' });
  const stop = hooks.intercept('skill.review.before', () => ({ allow: false, code: 'E_REVIEW_BLOCKED' }));
  const refused = await flow.review();
  assert.equal(refused.ok, false);
  assert.equal((refused as { code?: string }).code, 'E_REVIEW_BLOCKED');
  assert.equal(seen.at(-1)!.node, 'skill.review.after');
  assert.equal(seen.at(-1)!.attributes['operon.outcome'], 'refused');
  stop();

  const failingStore = new ReviewStore();
  const failing = createSkillReview({
    store: failingStore,
    observability: obs,
    provider: { name: 'fake', review: async () => { throw new Error('provider down'); } },
  });
  failing.submit(reviewCandidate(), { revision: 'rev-1' });
  const degraded = await failing.review();
  assert.equal(degraded.ok, false);
  assert.equal(seen.at(-1)!.attributes['operon.outcome'], 'error');

  assert.throws(() => createSkillReview({ store: new ReviewStore(), observability: 'bad' }));
  assertAllValid(rec.records);
});

test('acceptHarnessRound applies the vetoable skill.evolution.before node', () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  const obs = createObservability({ hooks, telemetry: rec.port });
  const state = initialHarnessSearch({ S_star: 0 });
  const accepted = acceptHarnessRound(state, { id: 'cand-1', score: 5000, cost: 1 }, { observability: obs });
  assert.equal(accepted.verdict, 'accept');
  assert.deepEqual(seen.map((event) => event.node), ['skill.evolution.before', 'skill.evolution.after']);
  assert.equal(seen[1]!.attributes['operon.outcome'], 'ok');

  const stopEvolution = hooks.intercept('skill.evolution.before', () => ({ allow: false, code: 'E_EVOLUTION_BLOCKED' }));
  const refused = acceptHarnessRound(accepted.state, { id: 'cand-2', score: 9000, cost: 1 }, { observability: obs });
  assert.equal(refused.verdict, 'reject');
  assert.equal(refused.reason, 'hook:E_EVOLUTION_BLOCKED');
  const refusedRound = acceptHarnessRound(accepted.state, { id: 'cand-3', score: 9000, cost: 1 }, { observability: obs, round: 4 });
  assert.equal(refusedRound.round, 4);
  assert.equal(seen.at(-1)!.attributes['operon.outcome'], 'refused');
  stopEvolution();
  const flatRound = acceptHarnessRound(accepted.state, { id: 'cand-4', score: 5000, cost: 1 }, { observability: obs });
  assert.equal(flatRound.verdict, 'reject');
  assert.equal(seen.at(-1)!.attributes['operon.outcome'], 'rejected');
  assert.throws(() => acceptHarnessRound(state, { id: 'c', score: 1, cost: 1 }, { observability: {} as never }));
  assertAllValid(rec.records);
});

test('learning runtime normalizes inputs, emits lifecycle events and degrades provider failures', async () => {
  const hooks = createPipelineHooks();
  const seen: PipelineHookEvent[] = [];
  hooks.observe('*', (event) => { seen.push(event); });
  const rec = recorder();
  const obs = createObservability({ hooks, telemetry: rec.port });
  let distilled = 0;
  const runtime = createLearningRuntime({
    observability: obs,
    port: {
      contract: 'operon.learning.port/1',
      recall: async () => [{ id: 'e1', text: 'note', score: 0.5 }],
      record: async () => {},
      distill: async () => { distilled += 1; return { learned: true }; },
    },
  });
  const recalled = await runtime.recall({ query: 'how to refund', taskId: 'task-1' });
  assert.equal(recalled.ok, true);
  assert.equal(recalled.ok && recalled.items.length, 1);
  const recorded = await runtime.record({ kind: 'rating', taskId: 'task-1', text: 'good', value: 5 });
  assert.deepEqual(recorded, { ok: true });
  const outcome = await runtime.distill({ taskId: 'task-1', examples: ['a'] });
  assert.equal(outcome.ok, true);
  assert.equal(distilled, 1);
  assert.deepEqual(runtime.stats(), { recalls: 1, records: 1, distills: 1, degraded: 0 });
  const nodes = seen.map((event) => event.node);
  assert.ok(nodes.includes('learning.recall.before') && nodes.includes('learning.feedback.before'));
  assert.ok(nodes.includes('learning.record.after'));
  assert.equal(metricsNamed(rec.records, 'operon.learning.operations').length, 3);

  const stop = hooks.intercept('learning.feedback.before', () => ({ allow: false, code: 'E_FEEDBACK_BLOCKED' }));
  const denied = await runtime.record({ kind: 'rating', taskId: 'task-1', value: 1 });
  assert.deepEqual(denied, {
    ok: false, degraded: true, code: 'E_FEEDBACK_BLOCKED', reason: 'hook-denied',
  });
  stop();

  const broken = createLearningRuntime({
    observability: obs,
    port: {
      contract: 'operon.learning.port/1',
      recall: () => { throw new Error('down'); },
      record: () => { throw new Error('down'); },
    },
  });
  const fallbackRecall = await broken.recall({ query: 'q' });
  assert.equal(fallbackRecall.ok, false);
  assert.equal((fallbackRecall as { code: string }).code, LEARNING_RUNTIME_ERRORS.PROVIDER_FAILED);
  const fallbackRecord = await broken.record({ kind: 'outcome', taskId: 'task-1' });
  assert.equal(fallbackRecord.ok, false);
  const noDistill = await broken.distill({ taskId: 'task-1' });
  assert.equal(noDistill.ok, false);
  assert.equal((noDistill as { code: string }).code, LEARNING_RUNTIME_ERRORS.UNAVAILABLE);

  const throwingDistill = createLearningRuntime({
    observability: obs,
    port: {
      contract: 'operon.learning.port/1',
      recall: async () => [],
      record: async () => {},
      distill: () => { throw new Error('boom'); },
    },
  });
  await assert.rejects(throwingDistill.recall(null as never), (error: unknown) => (
    error instanceof LearningError && error.code === 'E_LEARNING_QUERY'
  ));
  assert.equal((await throwingDistill.distill({ taskId: 'task-1' })).ok, false);

  const nonArray = createLearningRuntime({
    observability: obs,
    port: {
      contract: 'operon.learning.port/1',
      recall: async () => ({ not: 'an array' }) as never,
      record: async () => {},
    },
  });
  assert.equal((await nonArray.recall({ query: 'q' })).ok, false);
  await assert.rejects(runtime.record({ kind: 'wrong', taskId: 't' }));
  await assert.rejects(runtime.distill({ taskId: '' }));
  assertAllValid(rec.records);
});

test('learning runtime validates configuration and accepts a port without observability', async () => {
  const port = {
    contract: 'operon.learning.port/1',
    recall: () => [{ id: 'a', text: 'b' }],
    record: () => {},
  };
  const runtime = createLearningRuntime({ port });
  const outcome = await runtime.recall({ query: 'q' });
  assert.equal(outcome.ok, true);
  const bad: unknown[] = [
    null,
    { port: null },
    { port: { contract: 'wrong', recall: () => [], record: () => {} } },
    { port: { contract: 'operon.learning.port/1', recall: () => [] } },
    { port: { contract: 'operon.learning.port/1', recall: () => [], record: () => {}, distill: 'no' } },
    { port, observability: 'bad' },
  ];
  for (const options of bad) {
    assert.throws(
      () => createLearningRuntime(options as never),
      (error: unknown) => error instanceof LearningError && error.code === LEARNING_RUNTIME_ERRORS.CONFIG,
    );
  }
});

test('llm telemetry helpers are total without a facade and sanitise odd error codes', () => {
  const rec = recorder();
  const obs = createObservability({ telemetry: rec.port });
  const { trace, verdict } = beginLlmCall(null, {
    provider: 'p', model: 'm', purpose: 'chat', maxTokens: 1, temperature: 0,
  });
  assert.equal(verdict.allow, true);
  assert.equal(trace.startedAt, 0);
  refusalLlmCall(null, trace, 'E_X');
  retryLlmCall(null, trace, '429');
  rateLimitedLlmCall(null, trace);
  completeLlmCall(null, trace, { finishReason: null, promptTokens: 0, completionTokens: 0 });
  failLlmCall(null, trace, 'E_X');
  completeLlmCall(obs, trace, { finishReason: null, promptTokens: 0, completionTokens: 0 });
  const okSpan = rec.records.find((record) => record.kind === 'span');
  assert.equal(okSpan?.kind === 'span' ? okSpan.attributes?.['gen_ai.response.finish_reasons'] : 'set', undefined);
  failLlmCall(obs, trace, 'BAD-CODE');
  failLlmCall(obs, trace, 'BADCODE');
  const spans = rec.records.filter((record): record is TelemetrySpan => (
    record.kind === 'span' && record.status === 'error'
  ));
  assert.deepEqual(spans.map((span) => span.errorCode), ['E_LLM_REQUEST_FAILED', 'E_LLM_REQUEST_FAILED']);
  assertAllValid(rec.records);
});
