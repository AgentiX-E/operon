// One host agent turn end to end over real HTTP.
//
// The host builds an agent with one call (`createHostAgent`): a tool-call
// client configuration, one host tool, and the product catalogue. The test
// drives the whole wire path against a local OpenAI-compatible server -- the
// offered tool list, a host tool round, a model question that suspends on the
// host ask port until a human answers, and the final answer that reads both
// tool results. Closing a host-owned ask port is the host agent's business;
// a port the host supplied stays open.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PipelineHookEvent, TelemetryPort, TelemetryRecord } from '@agentix-e/operon-specs';
import { agent as __agent, observability as __observability } from '@agentix-e/operon-runtime';
const { validateAskEnvelope } = __agent;
import { createHostAgent, createHostAskPort } from '../dist/index.js';

const CANARY_API_KEY = 'sk-canary-host-agent-0123456789abcdef';

const WEATHER_TOOL = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Look up the current weather for a city.',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
  },
};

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

const usage = { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 };

const toolCall = (id: string, name: string, args: unknown) => ({
  choices: [{
    message: {
      role: 'assistant',
      content: null,
      tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    },
    finish_reason: 'tool_calls',
  }],
  usage,
});

const final = (content: string) => ({
  choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage,
});

const clientOptions = (url: string) => ({
  provider: 'deepseek',
  model: 'deepseek-chat',
  baseUrl: url,
  path: '/chat/completions',
  apiKey: CANARY_API_KEY,
  timeoutMs: 2000,
  maxRetries: 0,
  maxTokens: 256,
});

async function until<T>(read: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for the host ask port');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('a host agent runs a host tool and a model question in one turn over real HTTP', async () => {
  const askArgs = {
    question: 'Which environment should I deploy to?',
    options: [
      { label: 'staging', value: 'staging' },
      { label: 'production', value: 'production', recommended: true },
    ],
    metadata: { trace: 'tr-292' },
  };
  const llm = await startLlm([
    toolCall('call_w', 'get_weather', { city: 'Paris' }),
    toolCall('call_ask', 'operon_ask_user', askArgs),
    final('Paris is 21C; deploying to staging.'),
  ]);
  try {
    const hostCalls: unknown[] = [];
    const agent = createHostAgent({
      client: clientOptions(llm.url),
      tools: [{
        descriptor: WEATHER_TOOL,
        run: (args) => {
          hostCalls.push(args);
          return { city: args.city, celsius: 21 };
        },
      }],
      askContext: { source: 'operon://host/agent-e2e' },
    });
    assert.deepEqual(agent.offeredTools.map((tool) => (tool as { function: { name: string } }).function.name),
      ['operon_ask_user', 'get_weather']);

    const running = agent.run([{ role: 'user', content: 'Check Paris weather and deploy.' }]);

    const question = await until(() => agent.ask!.pending()[0]);
    assert.equal(question.title, askArgs.question);
    assert.equal(validateAskEnvelope(question.envelope).ok, true);
    assert.equal(question.envelope.source, 'operon://host/agent-e2e');
    assert.deepEqual(question.envelope.metadata, { trace: 'tr-292' });
    assert.equal(agent.ask!.answer(question.questionId, { optionValue: 'staging' }).ok, true);

    const result = await running;
    assert.equal(result.endedBy, 'answer');
    assert.equal(result.answer, 'Paris is 21C; deploying to staging.');
    assert.equal(result.toolCalls, 2);
    assert.equal(result.failed, 0);
    assert.equal(result.rounds, 2);
    assert.deepEqual(hostCalls, [{ city: 'Paris' }]);

    // The first request offered the product catalogue with the host tool.
    assert.equal(llm.requests.length, 3);
    const offered = (llm.requests[0]!.body.tools as Array<{ function: { name: string } }>)
      .map((tool) => tool.function.name);
    assert.deepEqual(offered, ['operon_ask_user', 'get_weather']);
    assert.equal(llm.requests[0]!.body.tool_choice, 'auto');

    // Both tool results were replayed to the model on the following rounds.
    const afterWeather = (llm.requests[1]!.body.messages as Array<Record<string, unknown>>)
      .filter((message) => message.role === 'tool');
    assert.equal(afterWeather.length, 1);
    assert.match(String(afterWeather[0]!.content), /"celsius":21/);
    const afterAsk = (llm.requests[2]!.body.messages as Array<Record<string, unknown>>)
      .filter((message) => message.role === 'tool');
    assert.equal(afterAsk.length, 2);
    assert.match(String(afterAsk[1]!.content), /"asked":true/);
    assert.match(String(afterAsk[1]!.content), /staging/);

    // The credential stayed on the wire and out of the loop result.
    assert.equal(llm.requests[0]!.authorization, `Bearer ${CANARY_API_KEY}`);
    assert.equal(JSON.stringify(result).includes(CANARY_API_KEY), false);
    agent.close();
  } finally {
    await llm.close();
  }
});

test('a host agent forwards every policy option it is given', async () => {
  const llm = await startLlm([final('policies woven')]);
  try {
    const agent = createHostAgent({
      client: clientOptions(llm.url),
      tools: [{ descriptor: WEATHER_TOOL, run: () => ({ city: 'Paris', celsius: 21 }) }],
      askContext: { source: 'operon://host/policy-e2e' },
      limits: { maxSteps: 3, reserveSteps: 1 },
      turnPolicy: 'first_step_required',
      guard: false,
      fidelity: false,
      guidance: 'none',
      observability: null,
      ids: { runId: 'run-policy', traceId: 'trace-policy', spanId: 'span-policy' },
    });
    const result = await agent.run([{ role: 'user', content: 'Say hi.' }]);
    assert.equal(result.answer, 'policies woven');
    assert.equal(llm.requests[0]!.body.tool_choice, 'required');
    agent.close();
  } finally {
    await llm.close();
  }
});

test('a host agent that cannot ask offers only the host tools', async () => {
  const llm = await startLlm([
    toolCall('call_w', 'get_weather', { city: 'Oslo' }),
    final('Oslo is 4C.'),
  ]);
  try {
    const agent = createHostAgent({
      client: clientOptions(llm.url),
      tools: [{ descriptor: WEATHER_TOOL, run: () => ({ city: 'Oslo', celsius: 4 }) }],
      ask: null,
    });
    assert.equal(agent.ask, null);
    assert.deepEqual(agent.offeredTools.map((tool) => (tool as { function: { name: string } }).function.name),
      ['get_weather']);
    const result = await agent.run([{ role: 'user', content: 'Check Oslo weather.' }]);
    assert.equal(result.answer, 'Oslo is 4C.');
    const offered = (llm.requests[0]!.body.tools as Array<{ function: { name: string } }>)
      .map((tool) => tool.function.name);
    assert.deepEqual(offered, ['get_weather']);
    agent.close();
  } finally {
    await llm.close();
  }
});

test('closing a host agent leaves a host-supplied ask port open', async () => {
  const askArgs = {
    question: 'Should I restart the service?',
    options: [{ label: 'yes', value: 'yes' }, { label: 'no', value: 'no' }],
  };
  const llm = await startLlm([
    toolCall('call_ask', 'operon_ask_user', askArgs),
    final('Restarting now.'),
  ]);
  try {
    const port = createHostAskPort();
    const agent = createHostAgent({ client: clientOptions(llm.url), ask: port });
    const running = agent.run([{ role: 'user', content: 'The service is stuck.' }]);
    const question = await until(() => port.pending()[0]);

    // The agent did not create this port, so closing the agent leaves the
    // question pending for the host to answer.
    agent.close();
    assert.equal(port.pending().length, 1);
    assert.equal(port.answer(question.questionId, { optionValue: 'yes' }).ok, true);

    const result = await running;
    assert.equal(result.answer, 'Restarting now.');
    assert.equal(result.endedBy, 'answer');
  } finally {
    await llm.close();
  }
});

test('a host agent forwards an observability facade to the tool loop', async () => {
  const llm = await startLlm([
    toolCall('call_w', 'get_weather', { city: 'Lima' }),
    final('Lima is 19C.'),
  ]);
  try {
    const records: TelemetryRecord[] = [];
    const port: TelemetryPort = { contract: 'operon.telemetry.port/1', emit(list) { records.push(...list); } };
    const hooks = __observability.createPipelineHooks();
    const seen: string[] = [];
    hooks.observe('*', (event: PipelineHookEvent) => { seen.push(event.node); });
    const observability = __observability.createObservability({ hooks, telemetry: port });
    const agent = createHostAgent({
      client: clientOptions(llm.url),
      tools: [{ descriptor: WEATHER_TOOL, run: () => ({ city: 'Lima', celsius: 19 }) }],
      observability,
    });
    const result = await agent.run([{ role: 'user', content: 'Weather in Lima?' }]);
    assert.equal(result.answer, 'Lima is 19C.');
    assert.ok(seen.includes('agent.tool.after'), `tool events were not observed: ${seen.join(',')}`);
    assert.ok(records.length > 0, 'telemetry records must reach the host port');
    agent.close();
  } finally {
    await llm.close();
  }
});
