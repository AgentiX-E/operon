// One host driving a model tool turn end to end over real HTTP.
//
// The host wraps the product tool-call client behind the composition adapter
// and runs the product tool loop against a local OpenAI-compatible server:
// the model asks for one tool, the host executes it, the model answers from
// the tool result. The test pins the whole wire path: the tool descriptor and
// tool choice sent upstream, the assistant tool call and tool result replayed
// on the second request, the loop metrics and hook events, and the API key
// staying out of the loop result and the telemetry payloads.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TelemetryMetric, TelemetryPort, TelemetryRecord, TelemetrySpan } from '@agentix-e/operon-specs';
import { agent as __agent, observability as __observability, skills as __skills } from '@agentix-e/operon-runtime';
import { createToolCallCompleter } from '@agentix-e/operon-runtime';
import type { PipelineHookEvent } from '@agentix-e/operon-specs';

const CANARY_API_KEY = 'sk-canary-tool-loop-0123456789abcdef';

interface ChatRequest {
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown>;
}

async function startLlm(responses: readonly Record<string, unknown>[]): Promise<{
  url: string;
  requests: ChatRequest[];
  close(): Promise<void>;
}> {
  const requests: ChatRequest[] = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += String(chunk); });
    request.on('end', () => {
      requests.push({
        authorization: request.headers.authorization,
        body: JSON.parse(raw) as Record<string, unknown>,
      });
      const payload = responses[Math.min(requests.length - 1, responses.length - 1)] ?? {};
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

const streamUsage = { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 };

test('a host runs a model tool turn through the product loop with real HTTP transport', async () => {
  const llm = await startLlm([
    {
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: streamUsage,
    },
    {
      choices: [{ message: { role: 'assistant', content: '{"answer":"sunny"}' }, finish_reason: 'stop' }],
      usage: streamUsage,
    },
  ]);
  try {
    const records: TelemetryRecord[] = [];
    const port: TelemetryPort = {
      contract: 'operon.telemetry.port/1',
      emit(list) { records.push(...list); },
    };
    const hooks = __observability.createPipelineHooks();
    const seen: string[] = [];
    hooks.observe('*', (event: PipelineHookEvent) => { seen.push(event.node); });
    const obs = __observability.createObservability({ hooks, telemetry: port });
    const client = __skills.createToolCallClient({
      provider: 'deepseek',
      model: 'deepseek-chat',
      baseUrl: llm.url,
      path: '/chat/completions',
      apiKey: CANARY_API_KEY,
      timeoutMs: 2000,
      maxRetries: 0,
      maxTokens: 256,
    });
    const tools = [{
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Look up a city forecast',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    }];
    const executed: unknown[] = [];
    const loop = __agent.createToolLoop({
      complete: createToolCallCompleter(client),
      execute: (call) => {
        executed.push(call);
        return { city: call.arguments.city, forecast: 'sunny' };
      },
      tools,
      limits: { maxSteps: 4 },
      observability: obs,
      ids: { runId: 'run-9', traceId: 'b'.repeat(32) },
    });
    const result = await loop.run({ messages: [{ role: 'user', content: 'weather in Paris?' }] });
    assert.equal(result.endedBy, 'answer');
    assert.equal(result.answer, '{"answer":"sunny"}');
    assert.equal(result.steps, 2);
    assert.equal(result.toolCalls, 1);
    assert.equal(result.rounds, 1);
    assert.equal(result.invalid, 0);
    assert.equal(result.blocked, 0);
    assert.deepEqual(executed, [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Paris' } }]);
    assert.deepEqual(loop.stats(), {
      runs: 1, requests: 2, toolCalls: 1, rounds: 1, blocked: 0, invalid: 0, failed: 0, repaired: 0,
      claimNudges: 0, unsupportedClaims: 0,
    });

    assert.equal(llm.requests.length, 2);
    assert.equal(llm.requests[0]!.authorization, `Bearer ${CANARY_API_KEY}`);
    const firstBody = llm.requests[0]!.body;
    assert.equal(firstBody.tool_choice, 'auto');
    assert.equal((firstBody.tools as unknown[]).length, 1);
    const firstMessages = firstBody.messages as Array<Record<string, unknown>>;
    assert.equal(firstMessages[0]!.role, 'system');
    assert.match(String(firstMessages[0]!.content), /Tool-use rules for every turn/);
    assert.deepEqual(firstMessages[1], { role: 'user', content: 'weather in Paris?' });

    const secondMessages = llm.requests[1]!.body.messages as Array<Record<string, unknown>>;
    const assistant = secondMessages[2]!;
    assert.equal(assistant.role, 'assistant');
    assert.deepEqual(assistant.tool_calls, [{
      id: 'call_1',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
    }]);
    assert.deepEqual(secondMessages[3], {
      role: 'tool',
      content: '{"ok":true,"content":{"city":"Paris","forecast":"sunny"}}',
      tool_call_id: 'call_1',
    });

    assert.deepEqual(seen, ['agent.tool.before', 'agent.tool.after']);
    const metrics = records.filter((record): record is TelemetryMetric => record.kind === 'metric');
    const calls = metrics.filter((metric) => metric.name === 'operon.tool.calls');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.attributes, { 'operon.tool.source': 'gateway', 'operon.outcome': 'ok' });
    assert.equal(metrics.filter((metric) => metric.name === 'operon.tool.duration').length, 1);
    const spans = records.filter((record): record is TelemetrySpan => record.kind === 'span');
    assert.equal(spans.length, 0);
    assert.equal(JSON.stringify(result).includes(CANARY_API_KEY), false);
    assert.equal(JSON.stringify(records).includes(CANARY_API_KEY), false);
  } finally {
    await llm.close();
  }
});
