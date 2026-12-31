// One host composition, observed end to end.
//
// The host injects a hook registry and an OTLP/HTTP telemetry port into
// `createRuntimeHost`, drives sandbox, host tools, oak tools, workflow nodes,
// a fake OpenAI-compatible LLM and a degraded learning operation through the
// composed runtime, then inspects the payloads a local collector received.
// The test pins three properties at once: all three OTLP signals arrive with
// the runtime's own attributes, host hooks both observe and veto, and two
// credential canaries that really cross the LLM transport never appear in any
// telemetry record, hook event or agent history entry.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { OAK_KERNEL_PORT } from '@agentix-e/operon-specs';
import type { PipelineHookEvent } from '@agentix-e/operon-specs';
import { learning as __learning, observability as __observability, skills as __skills } from '@agentix-e/operon-runtime';
import { createHostOtlpTelemetry, createRuntimeHost } from '../dist/index.js';

const CANARY_API_KEY = 'sk-canary-host-composition-0123456789abcdef';
const CANARY_PROXY = 'proxy-canary-fedcba9876543210';

const opId = (seed: string): string => createHash('sha256').update(seed).digest('hex');

interface CollectedRequest {
  readonly url: string;
  readonly raw: string;
  readonly body: Record<string, unknown>;
}

interface FakeServer {
  readonly url: string;
  close(): Promise<void>;
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function startCollector(): Promise<FakeServer & { readonly requests: CollectedRequest[] }> {
  const requests: CollectedRequest[] = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += String(chunk); });
    request.on('end', () => {
      requests.push({ url: request.url ?? '', raw, body: JSON.parse(raw) as Record<string, unknown> });
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  const url = await listen(server);
  return {
    url,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

interface LlmRequest {
  readonly authorization: string | undefined;
  readonly proxy: string | undefined;
  readonly body: Record<string, unknown>;
}

async function startLlm(): Promise<FakeServer & { readonly requests: LlmRequest[] }> {
  const requests: LlmRequest[] = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += String(chunk); });
    request.on('end', () => {
      requests.push({
        authorization: request.headers.authorization,
        proxy: typeof request.headers['x-staff-proxy-authorization'] === 'string'
          ? request.headers['x-staff-proxy-authorization'] : undefined,
        body: JSON.parse(raw) as Record<string, unknown>,
      });
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      }));
    });
  });
  const url = await listen(server);
  return {
    url,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

async function waitForRequests(requests: readonly CollectedRequest[], count: number): Promise<void> {
  const deadline = Date.now() + 3000;
  while (requests.length < count) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${count} requests, saw ${requests.length}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function otlpValue(value: Record<string, unknown>): unknown {
  if ('stringValue' in value) return value.stringValue;
  if ('boolValue' in value) return value.boolValue;
  if ('intValue' in value) return Number(value.intValue);
  if ('doubleValue' in value) return value.doubleValue;
  return undefined;
}

function attributesOf(list: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue;
    const kv = entry as { key?: unknown; value?: unknown };
    if (typeof kv.key !== 'string' || kv.value === null || typeof kv.value !== 'object') continue;
    out[kv.key] = otlpValue(kv.value as Record<string, unknown>);
  }
  return out;
}

interface OtlpSpan {
  readonly name: string;
  readonly attributes?: unknown;
  readonly status?: { readonly code?: number; readonly message?: string };
}

function spansOf(body: Record<string, unknown>): OtlpSpan[] {
  const resourceSpans = (body.resourceSpans ?? []) as Array<{
    scopeSpans?: Array<{ spans?: OtlpSpan[] }>;
  }>;
  return resourceSpans.flatMap((entry) => (entry.scopeSpans ?? []).flatMap((scope) => scope.spans ?? []));
}

function metricNamesOf(body: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  const resourceMetrics = (body.resourceMetrics ?? []) as Array<{
    scopeMetrics?: Array<{ metrics?: Array<{ name?: string }> }>;
  }>;
  for (const resource of resourceMetrics) {
    for (const scope of resource.scopeMetrics ?? []) {
      for (const metric of scope.metrics ?? []) {
        if (typeof metric.name === 'string') names.add(metric.name);
      }
    }
  }
  return names;
}

interface OtlpLogRecord {
  readonly severityText?: string;
  readonly body?: { readonly stringValue?: string };
}

function logsOf(body: Record<string, unknown>): OtlpLogRecord[] {
  const resourceLogs = (body.resourceLogs ?? []) as Array<{
    scopeLogs?: Array<{ logRecords?: OtlpLogRecord[] }>;
  }>;
  return resourceLogs.flatMap((entry) => (entry.scopeLogs ?? []).flatMap((scope) => scope.logRecords ?? []));
}

test('host composition delivers OTLP traces, metrics and logs from one wired runtime with vetoing hooks and zero credential leakage', async () => {
  const collector = await startCollector();
  const llm = await startLlm();
  try {
    const telemetry = createHostOtlpTelemetry({
      url: collector.url,
      serviceName: 'operon-host-composition',
      serviceVersion: '0.1.0',
      flushIntervalMs: 0,
      maxAttempts: 1,
      timeoutMs: 2000,
    });
    const hooks = __observability.createPipelineHooks();
    const events: PipelineHookEvent[] = [];
    hooks.observe('*', (event) => { events.push(event); });
    // Host policy vetoes one named tool; every other vetoable node stays open.
    hooks.intercept('agent.tool.before', (event) => (
      event.attributes['operon.tool.name'] === 'blocked'
        ? { allow: false, code: 'E_HOST_POLICY', reason: 'tool blocked by host policy' }
        : { allow: true }
    ));

    const sandboxCalls: string[][] = [];
    let blockedReachedKernel = 0;
    const host = createRuntimeHost({
      providerId: 'echo-sandbox',
      provider: {
        run: async (request: unknown) => {
          const { command } = request as { command: string[] };
          sandboxCalls.push(command);
          return { exitCode: 0, stdout: new TextEncoder().encode(command.join(' ')), artifacts: [] };
        },
      },
      tools: { add: (args) => Number(args.a) + Number(args.b) },
      oak: {
        contract: OAK_KERNEL_PORT,
        list: () => [],
        execute: (name: string, input: unknown) => {
          if (name === 'blocked') blockedReachedKernel += 1;
          return { ok: true, value: { name, input } };
        },
      },
      hooks,
      telemetry: telemetry.port,
    });
    await host.assembly.ready();

    // 1. The node delegate executes a `run` effect through the sandbox port.
    const runReceipt = await host.agentDelegate.delegate({
      opId: opId('run-1'), runId: 'run-1', pc: 0, step: {},
      effect: { type: 'run', command: ['/bin/echo', 'hello'] },
    }, 'sess-1');
    assert.equal(runReceipt.ok, true);
    assert.deepEqual(sandboxCalls, [['/bin/echo', 'hello']]);

    // 2. A host tool runs from the closed host table without touching the sandbox.
    const toolReceipt = await host.agentDelegate.delegate({
      opId: opId('tool-1'), runId: 'run-1', pc: 1, step: {},
      effect: { type: 'tool', tool: 'add', args: { a: 2, b: 5 } },
    }, 'sess-1');
    assert.equal(toolReceipt.ok, true);
    assert.equal(toolReceipt.value, 7);
    assert.equal(sandboxCalls.length, 1);

    // 3. Oak tool effects pass the vetoable node: allowed runs execute, the
    // policy-blocked name never reaches the kernel.
    const allowed = await host.runtime.agent.executeEffect({ type: 'tool', tool: 'sum', args: { a: 1 } });
    assert.equal(allowed.ok, true);
    const blocked = await host.runtime.agent.executeEffect({ type: 'tool', tool: 'blocked' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'E_HOST_POLICY');
    assert.equal(blockedReachedKernel, 0);

    // 4. Verdict parsing emits events and validation failures on invalid input.
    assert.equal(host.runtime.agent.judge('{"status":"pass","score":0.75,"reason":"ok"}').ok, true);
    assert.equal(host.runtime.agent.judge('not json').ok, false);

    // 5. Workflow nodes commit through the composed worker.
    const submission = await host.runtime.submitPlan({
      goal: 'host composition flow',
      steps: [
        { id: 'init', kind: 'set', value: { ok: true } },
        { id: 'done', kind: 'set', value: 'done' },
      ],
    });
    assert.equal(submission.run.status, 'completed');

    // 6. The LLM client emits a client span and GenAI metrics while the
    // credential canaries stay in transport headers only.
    const chat = __skills.createChatClient({
      provider: 'deepseek',
      model: 'deepseek-chat',
      baseUrl: llm.url,
      apiKey: CANARY_API_KEY,
      headers: { 'x-staff-proxy-authorization': `Bearer ${CANARY_PROXY}` },
      observability: host.runtime.observability,
      responseFormat: false,
      maxRetries: 0,
      timeoutMs: 2000,
    });
    const reply = await chat.chat([{ role: 'user', content: 'summarize the run' }], { purpose: 'chat' });
    assert.equal(reply.content, '{"ok":true}');
    assert.equal(reply.usage.promptTokens, 11);
    assert.equal(reply.usage.completionTokens, 7);
    assert.equal(llm.requests.length, 1);
    assert.equal(llm.requests[0]?.authorization, `Bearer ${CANARY_API_KEY}`);
    assert.equal(llm.requests[0]?.proxy, `Bearer ${CANARY_PROXY}`);

    // 7. A degraded learning call emits the log signal through the same facade.
    const learning = __learning.createLearningRuntime({
      port: {
        contract: 'operon.learning.port/1',
        recall: () => { throw new Error('store offline'); },
        record: () => undefined,
      },
      observability: host.runtime.observability,
    });
    const recalled = await learning.recall({ query: 'refund window' });
    assert.equal(recalled.ok, false);
    assert.equal(recalled.degraded, true);
    assert.equal(recalled.code, 'E_LEARNING_PROVIDER_FAILED');
    const recorded = await learning.record({ kind: 'rating', taskId: 'ops.triage', value: 1 });
    assert.equal(recorded.ok, true);

    await telemetry.flush();
    await waitForRequests(collector.requests, 3);
    assert.deepEqual(
      collector.requests.map((request) => request.url).sort(),
      ['/v1/logs', '/v1/metrics', '/v1/traces'],
    );

    // ── Traces: the `gen_ai.chat` client span carries model, purpose and tokens.
    const traces = collector.requests.find((request) => request.url === '/v1/traces');
    assert.ok(traces);
    const chatSpan = spansOf(traces.body).find((span) => span.name === 'gen_ai.chat');
    assert.ok(chatSpan);
    const chatAttributes = attributesOf(chatSpan.attributes);
    assert.equal(chatAttributes['gen_ai.operation.name'], 'chat');
    assert.equal(chatAttributes['gen_ai.provider.name'], 'deepseek');
    assert.equal(chatAttributes['gen_ai.request.model'], 'deepseek-chat');
    assert.equal(chatAttributes['operon.purpose'], 'chat');
    assert.equal(chatAttributes['gen_ai.usage.input_tokens'], 11);
    assert.equal(chatAttributes['gen_ai.usage.output_tokens'], 7);
    assert.equal(chatAttributes['gen_ai.response.finish_reasons'], 'stop');
    assert.equal(chatSpan.status?.code, 1);

    // ── Metrics: sandbox, tool, workflow, LLM, learning and validation series.
    const metrics = collector.requests.find((request) => request.url === '/v1/metrics');
    assert.ok(metrics);
    const metricNames = metricNamesOf(metrics.body);
    for (const expected of [
      'operon.sandbox.runs', 'operon.tool.calls', 'operon.tool.duration', 'operon.workflow.nodes',
      'operon.validation.failures', 'operon.llm.requests', 'gen_ai.client.operation.duration',
      'gen_ai.client.token.usage', 'operon.learning.operations',
    ]) {
      assert.equal(metricNames.has(expected), true, `missing metric ${expected}`);
    }

    // ── Logs: the degraded learning recall produced the warning record.
    const logs = collector.requests.find((request) => request.url === '/v1/logs');
    assert.ok(logs);
    const warnLogs = logsOf(logs.body).filter((record) => record.severityText === 'WARN');
    const recallLog = warnLogs.find((record) => record.body?.stringValue === 'learning recall failed');
    assert.ok(recallLog);

    // ── Hooks: every wired engine emitted its nodes and the veto was observed.
    const nodes = events.map((event) => event.node);
    for (const expected of [
      'sandbox.run.before', 'sandbox.run.after', 'agent.tool.before', 'agent.tool.after',
      'verdict.parsed', 'agent.llm.before', 'agent.llm.after', 'workflow.node.before',
      'workflow.node.after', 'workflow.commit.before', 'workflow.commit.after',
      'learning.recall.before', 'learning.recall.after', 'learning.record.before',
      'learning.feedback.before', 'learning.feedback.after',
    ]) {
      assert.equal(nodes.includes(expected as PipelineHookEvent['node']), true, `missing hook node ${expected}`);
    }
    const deniedEvent = events.find((event) => (
      event.node === 'agent.tool.after' && event.attributes['operon.error_code'] === 'E_HOST_POLICY'
    ));
    assert.ok(deniedEvent);
    assert.deepEqual(hooks.stats().denied, 1);

    // ── Credential canaries never reach telemetry, hook events or agent history.
    for (const request of collector.requests) {
      assert.equal(request.raw.includes(CANARY_API_KEY), false, `api key leaked to ${request.url}`);
      assert.equal(request.raw.includes(CANARY_PROXY), false, `proxy credential leaked to ${request.url}`);
    }
    const hookDump = JSON.stringify(events);
    assert.equal(hookDump.includes(CANARY_API_KEY), false);
    assert.equal(hookDump.includes(CANARY_PROXY), false);
    const historyDump = JSON.stringify(host.runtime.agent.history.read());
    assert.equal(historyDump.includes(CANARY_API_KEY), false);
    assert.equal(historyDump.includes(CANARY_PROXY), false);

    // The runtime emitted straight into the exporter port, so the exporter's
    // own counters (not the wrapper's manual-emit counters) carry the totals.
    assert.equal(telemetry.stats().failed, 0);
    const exporterStats = (telemetry.port as unknown as {
      stats(): { exported: number; droppedInvalid: number; droppedRedacted: number; droppedExport: number };
    }).stats();
    assert.ok(exporterStats.exported > 0);
    assert.equal(exporterStats.droppedInvalid, 0);
    assert.equal(exporterStats.droppedRedacted, 0);
    assert.equal(exporterStats.droppedExport, 0);
    await telemetry.shutdown();
  } finally {
    await llm.close();
    await collector.close();
  }
});

test('createRuntimeHost forwards hooks and telemetry and rejects malformed observability like the runtime does', () => {
  assert.throws(
    () => createRuntimeHost({
      providerId: 'echo', provider: { run: async () => ({ exitCode: 0 }) },
      hooks: {} as never,
    }),
    (error: unknown) => (error as { code?: string }).code === 'E_COMPOSE_ENVIRONMENT_INVALID',
  );
  assert.throws(
    () => createRuntimeHost({
      providerId: 'echo', provider: { run: async () => ({ exitCode: 0 }) },
      telemetry: 'not-a-port' as never,
    }),
    (error: unknown) => (error as { code?: string }).code === 'E_COMPOSE_ENVIRONMENT_INVALID',
  );
  const host = createRuntimeHost({
    providerId: 'echo', provider: { run: async () => ({ exitCode: 0 }) },
    hooks: null, telemetry: null,
  });
  assert.equal(typeof host.runtime.observability.event, 'function');
});
