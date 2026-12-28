import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, PlannerError, API_SKILL_TOOL_CALL_SCHEMA, TOOL_CALL_CONTENT_LIMITS,
  normalizeOpenAITools, createToolCallClient, ingestApiSkill, toMcpTools, toolCallContentProblem,
} from '../../dist/skills/index.js';
import type { ToolCallInputMessage } from '../../dist/skills/index.js';

type ErrorShape = { code?: string; message?: string };
const codeOf = (error: unknown): string | undefined => (error as ErrorShape).code;
const messageOf = (error: unknown): string => (error as { message: string }).message;
const isCode = (code: string) => (err: unknown): boolean => codeOf(err) === code;
const asNormalizeOptions = (value: unknown): Parameters<typeof normalizeOpenAITools>[1] =>
  value as Parameters<typeof normalizeOpenAITools>[1];
const asToolCallOptions = (value: unknown): Parameters<typeof createToolCallClient>[0] =>
  value as Parameters<typeof createToolCallClient>[0];
type ToolCallRequest = Parameters<ReturnType<typeof createToolCallClient>['call']>[0];
const asToolCallRequest = (value: unknown): ToolCallRequest => value as ToolCallRequest;

type TestHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

interface CapturedBody {
  model?: unknown;
  tool_choice?: unknown;
  max_tokens?: unknown;
  temperature?: unknown;
  tools?: Array<{ function: { name: string } }>;
  [key: string]: unknown;
}

interface CapturedRequest {
  method?: string | undefined;
  url?: string | undefined;
  headers: IncomingHttpHeaders;
  body: CapturedBody;
}

interface Reply {
  status?: number;
  body: string;
}

async function serve(handler: TestHandler) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function tool(overrides: Record<string, unknown> = {}) {
  return {
    name: 'lookup_weather',
    description: 'Look up weather',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
    ...overrides,
  };
}

test('normalizeOpenAITools validates inputs and normalizes names, wrappers and schema coercions', () => {
  assert.throws(() => normalizeOpenAITools([tool()], asNormalizeOptions(null)), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => normalizeOpenAITools([tool()], { environment: 'qa' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => normalizeOpenAITools([tool()], { coerceTypes: 'yes' }), isCode(API_SKILL_ERRORS.INPUT));
  for (const input of [null, undefined, 5, 'tools', {}, { tools: [] }, []]) {
    assert.throws(() => normalizeOpenAITools(input), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const bad of [null, 5, {}, { type: 'retrieval' }, { name: '' }, { name: '   ' }, { name: 5 }]) {
    assert.throws(() => normalizeOpenAITools([bad]), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => normalizeOpenAITools([tool({ description: 5 })]), isCode(API_SKILL_ERRORS.INPUT));
  for (const parameters of [5, 'x', [], null]) {
    assert.throws(() => normalizeOpenAITools([tool({ parameters })]), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => normalizeOpenAITools([tool({ name: 'a.b' }), tool({ name: 'a_b' })]),
    isCode(API_SKILL_ERRORS.INPUT));

  const plain = normalizeOpenAITools([
    tool({ name: 'a.b c' }),
    { type: 'function', function: tool({ name: 'wrapped' }) },
    { name: 'mcp_tool', description: 'from mcp', inputSchema: { type: 'object', properties: { id: { type: 'integer' } } } },
    { name: 'defaults' },
    { name: 'x'.repeat(80), description: undefined },
  ]);
  assert.equal(Object.isFrozen(plain), true);
  assert.equal(plain.length, 5);
  assert.deepEqual(plain[0]!, {
    type: 'function',
    function: {
      name: 'a_b_c',
      description: 'Look up weather',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    },
  });
  assert.equal(plain[1]!.function.name, 'wrapped');
  assert.deepEqual(plain[2]!.function.parameters, { type: 'object', properties: { id: { type: 'integer' } } });
  assert.deepEqual(plain[3]!.function.parameters, { type: 'object', properties: {}, required: [] });
  assert.equal(plain[3]!.function.description, '');
  assert.equal(plain[4]!.function.name.length, 64);
  assert.equal(plain[4]!.function.description, '');

  const foreign = normalizeOpenAITools([{
    name: 'foreign',
    parameters: {
      type: 'dict',
      properties: {
        count: { type: 'float' },
        pair: { type: 'tuple', items: { type: 'integer' } },
        nested: {
          type: 'array',
          items: { type: 'object', properties: { flag: { type: 'bool' } }, additionalProperties: { type: 'any' } },
        },
        choice: { anyOf: [{ type: 'dict' }, { type: 'list' }], oneOf: [{ type: 'String' }], allOf: [{ type: 'weird' }] },
        union: { type: ['float', 'dict', 'weird', 5] },
        odd: { type: 5, properties: [1], items: false },
        broken: 5,
        deep: { type: 'string', default: { nested: { flag: 1 } } },
      },
      required: ['count'],
    },
  }]);
  assert.deepEqual(foreign[0]!.function.parameters, {
    type: 'object',
    properties: {
      count: { type: 'number' },
      pair: { type: 'array', items: { type: 'integer' } },
      nested: {
        type: 'array',
        items: { type: 'object', properties: { flag: { type: 'boolean' } }, additionalProperties: { type: 'string' } },
      },
      choice: {
        anyOf: [{ type: 'object' }, { type: 'array' }],
        oneOf: [{ type: 'string' }],
        allOf: [{ type: 'string' }],
      },
      union: { type: ['number', 'object', 'string', 5] },
      odd: { type: 5, properties: [1], items: false },
      broken: 5,
      deep: { type: 'string', default: { nested: { flag: 1 } } },
    },
    required: ['count'],
  });

  const uncoerced = normalizeOpenAITools([{ name: 'raw', parameters: { type: 'dict', properties: { a: { type: 'float' } } } }],
    { coerceTypes: false });
  assert.deepEqual(uncoerced[0]!.function.parameters, { type: 'dict', properties: { a: { type: 'float' } } });

  const bundle = { tools: [{ name: 'wrapped_bundle', description: 'x', inputSchema: { type: 'object', properties: {} } }] };
  assert.equal(normalizeOpenAITools(bundle)[0]!.function.name, 'wrapped_bundle');

  const catalog = ingestApiSkill({
    openapi: [{
      openapi: '3.1.0',
      info: { title: 'Demo', version: '1' },
      servers: [{ url: 'https://api.example.com/v1' }],
      paths: {
        '/orders/{id}': {
          get: {
            operationId: 'getOrder',
            summary: 'Get order',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } } },
          },
        },
      },
    }],
  });
  const fromCatalog = normalizeOpenAITools(catalog);
  assert.equal(fromCatalog[0]!.function.name, 'getOrder');
  assert.deepEqual(fromCatalog[0]!.function.parameters.required, ['id']);
  const converted = toMcpTools(catalog, { environment: 'prod' });
  assert.equal(normalizeOpenAITools(converted, { environment: 'prod' })[0]!.function.name, 'getOrder');
});

test('createToolCallClient validates configuration, requests and budgets before the network', async () => {
  assert.throws(() => createToolCallClient(asToolCallOptions(null)), isCode(API_SKILL_ERRORS.INPUT));
  const base = { model: 'm', baseUrl: 'https://api.example.com/v1/' };
  for (const model of [undefined, '', '   ', 5]) {
    assert.throws(() => createToolCallClient({ ...base, model }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createToolCallClient({ ...base, provider: '' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createToolCallClient({ ...base, provider: 5 }), isCode(API_SKILL_ERRORS.INPUT));
  for (const baseUrl of [undefined, '', '   ', 5, 'not a url', 'ftp://x', 'https://u:p@x.com', 'https://x.com?q=1']) {
    assert.throws(() => createToolCallClient({ model: 'm', baseUrl }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const path of [5, 'chat', '/chat?x=1', '/chat#x']) {
    assert.throws(() => createToolCallClient({ ...base, path }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const apiKey of ['', '   ', 5]) {
    assert.throws(() => createToolCallClient({ ...base, apiKey }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const field of ['timeoutMs', 'maxResponseBytes', 'maxTokens']) {
    for (const value of [0, 1.5, '10', null]) {
      assert.throws(() => createToolCallClient({ ...base, [field]: value }), isCode(API_SKILL_ERRORS.INPUT));
    }
  }
  for (const temperature of [-0.1, 2.1, NaN, '0']) {
    assert.throws(() => createToolCallClient({ ...base, temperature }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const toolChoice of ['any', '', null, 5]) {
    assert.throws(() => createToolCallClient({ ...base, toolChoice }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createToolCallClient({ ...base, fetchImpl: null }), isCode(API_SKILL_ERRORS.INPUT));
  for (const field of ['maxRequests', 'maxTotalTokens'] as const) {
    for (const value of [0, 1.5, '10']) {
      assert.throws(() => createToolCallClient({ ...base, [field]: value }), isCode(API_SKILL_ERRORS.INPUT));
    }
    const unbounded = createToolCallClient({ ...base, [field]: null });
    assert.equal(unbounded.stats()[field], null);
  }
  assert.throws(() => createToolCallClient({ ...base, headers: { '': 'x' } }), isCode(API_SKILL_ERRORS.INPUT));

  const client = createToolCallClient({ ...base, provider: ' deepseek ', model: ' m ', apiKey: ' sk-secret ', maxRequests: 1 });
  assert.equal(Object.isFrozen(client), true);
  assert.equal(client.schema, API_SKILL_TOOL_CALL_SCHEMA);
  assert.equal(client.provider, 'deepseek');
  assert.equal(client.model, 'm');
  assert.equal(client.stats().maxRequests, 1);
  assert.equal(client.stats().remainingRequests, 1);
  assert.equal(client.stats().maxTotalTokens, null);
  assert.equal(client.stats().remainingTokens, null);

  for (const request of [null, 5, {}, { messages: [] }, { messages: [{ role: 'user', content: 5 }], tools: [tool()] },
    { messages: [{ role: '', content: 'x' }], tools: [tool()] }, { messages: [{ role: 'user', content: 'x' }] }]) {
    await assert.rejects(() => client.call(asToolCallRequest(request)), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const extra of [{ toolChoice: 'any' }, { maxTokens: 0 }, { temperature: 3 }]) {
    await assert.rejects(() => client.call(asToolCallRequest({ messages: [{ role: 'user', content: 'x' }], tools: [tool()], ...extra })),
      isCode(API_SKILL_ERRORS.INPUT));
  }
});

test('tool-calling client sends native tools and parses valid calls, malformed calls and no-call replies over real HTTP', async () => {
  const replies: Reply[] = [];
  const captured: CapturedRequest[] = [];
  const server = await serve(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    captured.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) as CapturedBody });
    const reply = replies.shift();
    res.writeHead(reply!.status ?? 200, { 'content-type': 'application/json' });
    res.end(reply!.body);
  });
  try {
    let wrapperCalls = 0;
    const client = createToolCallClient({
      provider: ' deepseek ',
      model: ' deepseek-chat ',
      baseUrl: `${server.baseUrl}/v1/`,
      path: '/chat/completions',
      apiKey: ' sk-secret ',
      headers: { 'X-Trace': 'trace-1', Authorization: 'Bearer ignored' },
      timeoutMs: 2000,
      maxTokens: 321,
      temperature: 0.2,
      toolChoice: 'auto',
      fetchImpl: (url: string, init?: RequestInit) => {
        wrapperCalls += 1;
        return fetch(url, init);
      },
    });
    assert.equal(client.provider, 'deepseek');
    assert.equal(client.model, 'deepseek-chat');

    replies.push({
      body: JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            content: null,
            reasoning_content: 'need weather data',
            tool_calls: [
              { id: 'call_a', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Paris"}' } },
              { type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Rome"}' } },
              { id: 'call_b', function: { name: 'lookup_weather', arguments: 'not json' } },
              { id: 'call_c', function: { name: 'lookup_weather', arguments: '[1,2]' } },
              { id: 'call_d', function: { name: 'lookup_weather', arguments: 5 } },
              { id: 'call_e', type: 'retrieval', function: { name: 'lookup_weather', arguments: '{}' } },
              { id: 'call_f', function: { name: '  ', arguments: '{}' } },
              { id: 'call_g' },
              null,
            ],
          },
        }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      }),
    });
    replies.push({
      body: JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: 'No tool needed' } }],
      }),
    });
    replies.push({
      body: JSON.stringify({
        choices: [{ message: { content: { answer: 'object content' }, tool_calls: [] } }],
        usage: { prompt_tokens: 'x', completion_tokens: 2, total_tokens: 9 },
      }),
    });
    replies.push({
      body: JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: 'no tools', tool_calls: [] } }],
        usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
      }),
    });

    const request = {
      messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'weather in Paris' }],
      tools: [tool({ name: 'lookup.weather' }), { name: 'second', inputSchema: { type: 'object', properties: {} } }],
      maxTokens: 99,
      temperature: 0.5,
    };
    const first = await client.call(request);
    assert.equal(Object.isFrozen(first), true);
    assert.equal(first.schema, API_SKILL_TOOL_CALL_SCHEMA);
    assert.equal(first.content, null);
    assert.equal(first.reasoningContent, 'need weather data');
    assert.equal(first.finishReason, 'tool_calls');
    assert.deepEqual(first.usage, { promptTokens: 11, completionTokens: 7, totalTokens: 18 });
    assert.equal(first.calls.length, 9);
    assert.deepEqual(first.calls[0], {
      id: 'call_a', name: 'lookup_weather', arguments: { city: 'Paris' }, valid: true, error: null,
    });
    assert.equal(first.calls[0]!.id, 'call_a');
    assert.equal(first.calls[1]!.id, 'call_2');
    assert.equal(first.calls[1]!.valid, true);
    assert.equal(first.calls[2]!.valid, false);
    assert.equal(first.calls[2]!.error, 'function arguments are not valid JSON');
    assert.equal(first.calls[3]!.error, 'function arguments must be a JSON object');
    assert.equal(first.calls[4]!.error, 'function arguments must be a JSON string');
    assert.equal(first.calls[5]!.error, 'tool call type must be function');
    assert.equal(first.calls[6]!.name, '');
    assert.equal(first.calls[6]!.error, 'tool call has no function name');
    assert.equal(first.calls[7]!.error, 'tool call has no function name');
    assert.equal(first.calls[8]!.error, 'tool call is not an object');

    const sent = captured[0]!;
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, '/v1/chat/completions');
    assert.equal(sent.headers.authorization, 'Bearer sk-secret');
    assert.equal(sent.headers['x-trace'], 'trace-1');
    assert.equal(sent.body.model, 'deepseek-chat');
    assert.equal(sent.body.tool_choice, 'auto');
    assert.equal(sent.body.max_tokens, 99);
    assert.equal(sent.body.temperature, 0.5);
    assert.equal(sent.body.tools![0]!.function.name, 'lookup_weather');
    assert.equal(sent.body.tools![1]!.function.name, 'second');
    assert.equal('response_format' in sent.body, false);

    const second = await client.call(request);
    assert.equal(second.content, 'No tool needed');
    assert.equal(second.reasoningContent, null);
    assert.deepEqual(second.calls, []);
    assert.equal(second.finishReason, 'stop');
    assert.equal(second.calls.length, 0);
    assert.deepEqual(second.usage, { promptTokens: 0, completionTokens: 0, totalTokens: 0 });

    const third = await client.call({ ...request, toolChoice: 'required' });
    assert.deepEqual(third.content, { answer: 'object content' });
    assert.deepEqual(third.usage, { promptTokens: 0, completionTokens: 2, totalTokens: 9 });
    assert.equal(captured[2]!.body.tool_choice, 'required');
    const fourth = await client.call({ ...request, tools: [] });
    assert.equal(fourth.content, 'no tools');
    assert.deepEqual(fourth.calls, []);
    assert.equal('tools' in captured[3]!.body, false);
    assert.equal('tool_choice' in captured[3]!.body, false);
    const stats = client.stats();
    assert.equal(stats.requests, 4);
    assert.equal(stats.promptTokens, 12);
    assert.equal(stats.completionTokens, 9);
    assert.equal(stats.totalTokens, 28);
    assert.equal(stats.toolCalls, 9);
    assert.equal(Object.isFrozen(stats), true);
    assert.equal(JSON.stringify(stats).includes('sk-secret'), false);
    assert.equal(wrapperCalls, 4);
  } finally {
    await server.close();
  }
});

test('tool-calling client enforces budgets, request shape errors and transport failures', async () => {
  let hits = 0;
  let mode = 'ok';
  const server = await serve(async (req, res) => {
    hits += 1;
    for await (const _chunk of req) { /* drain */ }
    if (mode === 'ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [] } }], usage: { total_tokens: 100 } }));
    } else if (mode === 'status') {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('down');
    } else if (mode === 'badjson') {
      res.writeHead(200);
      res.end('not json');
    } else if (mode === 'nomsg') {
      res.writeHead(200);
      res.end(JSON.stringify({ choices: [] }));
    } else if (mode === 'primitive') {
      res.writeHead(200);
      res.end('[1,2]');
    } else if (mode === 'badchoices') {
      res.writeHead(200);
      res.end(JSON.stringify({ choices: 'no' }));
    } else if (mode === 'badmessage') {
      res.writeHead(200);
      res.end(JSON.stringify({ choices: [{ message: 5 }] }));
    } else if (mode === 'nocontent') {
      res.writeHead(200);
      res.end(JSON.stringify({ choices: [{ message: { tool_calls: [] } }], usage: { total_tokens: 5 } }));
    } else if (mode === 'badcontent') {
      res.writeHead(200);
      res.end(JSON.stringify({ choices: [{ message: { content: 5 } }] }));
    } else if (mode === 'badtools') {
      res.writeHead(200);
      res.end(JSON.stringify({ choices: [{ message: { content: 'x', tool_calls: 'no' } }] }));
    } else if (mode === 'badreasoning') {
      res.writeHead(200);
      res.end(JSON.stringify({ choices: [{ message: { content: 'x', reasoning_content: 5 } }] }));
    } else if (mode === 'huge') {
      res.writeHead(200);
      res.end(JSON.stringify({ choices: [{ message: { content: 'x'.repeat(600) } }] }));
    } else if (mode === 'hang') {
      await new Promise((resolve) => setTimeout(resolve, 400));
      res.writeHead(200);
      res.end('{}');
    } else if (mode === 'reset') {
      req.socket.destroy();
    }
  });
  try {
    const base = { model: 'm', baseUrl: server.baseUrl, timeoutMs: 80, maxResponseBytes: 600, maxRetries: 0 };
    const request = { messages: [{ role: 'user', content: 'hi' }], tools: [tool()] };

    const byTokens = createToolCallClient({ ...base, maxTotalTokens: 100 });
    await byTokens.call(request);
    assert.equal(hits, 1);
    await assert.rejects(() => byTokens.call(request), (err) => err instanceof PlannerError
      && err.code === API_SKILL_ERRORS.BUDGET);
    assert.equal(hits, 1);
    assert.equal(byTokens.stats().remainingTokens, 0);

    const byRequests = createToolCallClient({ ...base, maxRequests: 1 });
    await byRequests.call(request);
    await assert.rejects(() => byRequests.call(request), isCode(API_SKILL_ERRORS.BUDGET));
    assert.equal(hits, 2);
    assert.equal(byRequests.stats().remainingRequests, 0);

    hitless: {
      const client = createToolCallClient({ ...base, maxRequests: 1 });
      mode = 'status';
      await assert.rejects(() => client.call(request), (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP
        && /HTTP 503/.test(messageOf(err)));
      assert.equal(client.stats().requests, 1);
      break hitless;
    }
    for (const [state, code, pattern] of [
      ['badjson', API_SKILL_ERRORS.PLANNER_RESPONSE, /not JSON/],
      ['nomsg', API_SKILL_ERRORS.PLANNER_RESPONSE, /no message/],
      ['primitive', API_SKILL_ERRORS.PLANNER_RESPONSE, /no message/],
      ['badchoices', API_SKILL_ERRORS.PLANNER_RESPONSE, /no message/],
      ['badmessage', API_SKILL_ERRORS.PLANNER_RESPONSE, /no message/],
      ['badcontent', API_SKILL_ERRORS.PLANNER_RESPONSE, /content is invalid/],
      ['badtools', API_SKILL_ERRORS.PLANNER_RESPONSE, /tool_calls must be an array/],
      ['badreasoning', API_SKILL_ERRORS.PLANNER_RESPONSE, /reasoning_content must be a string/],
      ['huge', API_SKILL_ERRORS.PLANNER_RESPONSE, /exceeds 600 bytes/],
    ] as Array<[string, string, RegExp]>) {
      mode = state;
      const client = createToolCallClient(base);
      await assert.rejects(() => client.call(request), (err) => codeOf(err) === code && pattern.test(messageOf(err)));
    }
    mode = 'nocontent';
    const missingContent = createToolCallClient(base);
    const reply = await missingContent.call(request);
    assert.equal(reply.content, null);
    assert.deepEqual(reply.calls, []);
    assert.equal(missingContent.stats().totalTokens, 5);
    mode = 'hang';
    const hanging = createToolCallClient({ ...base, timeoutMs: 30 });
    await assert.rejects(() => hanging.call(request), (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP
      && /timed out after 30ms/.test(messageOf(err)));
    mode = 'reset';
    const resetting = createToolCallClient({ ...base, timeoutMs: 1000 });
    await assert.rejects(() => resetting.call(request), (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP
      && /tool call request failed:/.test(messageOf(err)));
    assert.equal(JSON.stringify(resetting.stats()).includes('Bearer'), false);
  } finally {
    await server.close();
  }
});

test('toolcall response reading cancels an oversized stream and reads a fitting stream', async () => {
  let cancelled = false;
  let pulls = 0;
  const oversized = () => new Response(new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new TextEncoder().encode('x'.repeat(64)));
      if (pulls >= 32) controller.close();
    },
    cancel() { cancelled = true; },
  }), { status: 200 });
  const request = { messages: [{ role: 'user', content: 'hi' }], tools: [tool()] };
  const small = createToolCallClient({
    model: 'm', baseUrl: 'http://example.test', maxResponseBytes: 16,
    fetchImpl: async () => oversized(),
  });
  await assert.rejects(() => small.call(request), (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_RESPONSE
    && /exceeds 16 bytes/.test(messageOf(err)));
  assert.equal(cancelled, true);
  assert.ok(pulls < 10);

  const body = JSON.stringify({ choices: [{ message: { content: 'ok', tool_calls: [] } }], usage: { prompt_tokens: 1 } });
  const fitting = createToolCallClient({
    model: 'm', baseUrl: 'http://example.test', maxResponseBytes: 1024,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body.slice(0, 10)));
        controller.enqueue(new TextEncoder().encode(body.slice(10)));
        controller.close();
      },
    }), { status: 200 }),
  });
  const reply = await fitting.call(request);
  assert.equal(reply.content, 'ok');
});


test('toolcall cancels an unread response body on a non-2xx status', async () => {
  let cancelled = false;
  let pulls = 0;
  const client = createToolCallClient({
    model: 'm', baseUrl: 'http://example.test', maxRetries: 0,
    fetchImpl: async () => ({
      status: 500,
      headers: new Headers(),
      body: new ReadableStream({
        pull(controller) { pulls += 1; controller.enqueue(new TextEncoder().encode('boom')); },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }),
    }),
  });
  await assert.rejects(() => client.call({ messages: [{ role: 'user', content: 'hi' }], tools: [tool()] }),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP && /HTTP 500/.test(messageOf(err)));
  assert.equal(cancelled, true);
  assert.equal(pulls, 0);
});

test('toolcall retries 429 and 5xx with injectable backoff and reports retry counters', async () => {
  const sleeps: number[] = [];
  let attempt = 0;
  const request = { messages: [{ role: 'user', content: 'hi' }], tools: [tool()] };
  const client = createToolCallClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 2, baseDelayMs: 40, maxDelayMs: 500,
    sleep: async (ms: number) => { sleeps.push(ms); }, random: () => 0.5,
    fetchImpl: async () => {
      attempt += 1;
      if (attempt === 1) return new Response('{}', { status: 429, headers: { 'retry-after': '0.25' } });
      if (attempt === 2) return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }), { status: 200 });
    },
  });
  const reply = await client.call(request);
  assert.equal(reply.content, 'ok');
  assert.deepEqual(sleeps, [250, 80]);
  const stats = client.stats();
  assert.equal(stats.requests, 3);
  assert.equal(stats.retries, 2);
  assert.equal(stats.rateLimited, 1);
  assert.equal(stats.totalTokens, 6);
});

test('toolcall reports exhausted retries and stops when the request budget is spent', async () => {
  const sleeps: number[] = [];
  const request = { messages: [{ role: 'user', content: 'hi' }], tools: [tool()] };
  const limited = createToolCallClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 1, baseDelayMs: 0, maxDelayMs: 10,
    sleep: async (ms: number) => { sleeps.push(ms); },
    fetchImpl: async () => new Response('{}', { status: 429 }),
  });
  await assert.rejects(() => limited.call(request),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP
      && /tool call endpoint rate limited \(HTTP 429\) after 2 attempts/.test(messageOf(err)));
  assert.deepEqual(sleeps, [0]);
  assert.equal(limited.stats().requests, 2);
  assert.equal(limited.stats().rateLimited, 2);

  const budgeted = createToolCallClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 3, maxRequests: 1,
    sleep: async () => { throw new Error('must not sleep'); },
    fetchImpl: async () => new Response('{}', { status: 500 }),
  });
  await assert.rejects(() => budgeted.call(request), isCode(API_SKILL_ERRORS.BUDGET));
  assert.equal(budgeted.stats().requests, 1);
  assert.equal(budgeted.stats().retries, 0);

  const offline = createToolCallClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 0,
    fetchImpl: async () => { throw new Error('network down'); },
  });
  await assert.rejects(() => offline.call(request),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP && /tool call request failed: Error: network down/.test(messageOf(err)));
});

test('toolcall validates retry options', () => {
  const base = { model: 'm', baseUrl: 'https://api.example.com' };
  for (const maxRetries of [-1, 1.5, '1']) {
    assert.throws(() => createToolCallClient({ ...base, maxRetries }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createToolCallClient({ ...base, baseDelayMs: -1 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createToolCallClient({ ...base, maxDelayMs: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createToolCallClient({ ...base, sleep: null }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createToolCallClient({ ...base, random: 'x' }), isCode(API_SKILL_ERRORS.INPUT));
});

test('toolcall fails fast on a 4xx, retries a repeated network failure and uses the default sleep', async () => {
  const request = { messages: [{ role: 'user', content: 'hi' }], tools: [tool()] };
  const rejected = createToolCallClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 4, sleep: async () => { throw new Error('no sleep'); },
    fetchImpl: async () => new Response('{}', { status: 401 }),
  });
  await assert.rejects(() => rejected.call(request),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP && /returned HTTP 401$/.test(messageOf(err)));
  assert.equal(rejected.stats().requests, 1);

  let failures = 0;
  const offline = createToolCallClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 1, baseDelayMs: 0, maxDelayMs: 1,
    fetchImpl: async () => {
      failures += 1;
      if (failures === 1) throw new Error('reset');
      throw new Error('reset again');
    },
  });
  await assert.rejects(() => offline.call(request),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP
      && /tool call request failed: Error: reset again \(attempt 2\)/.test(messageOf(err)));

  let attempts = 0;
  const recovered = createToolCallClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 1, baseDelayMs: 0, maxDelayMs: 1,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    },
  });
  assert.equal((await recovered.call(request)).content, 'ok');
  assert.equal(recovered.stats().retries, 1);
});

test('tool-calling client validates bounded multimodal content parts before the network', async () => {
  assert.equal(toolCallContentProblem('plain text'), null);
  assert.equal(toolCallContentProblem([{ type: 'text', text: 'look' }]), null);
  assert.equal(toolCallContentProblem([
    { type: 'text', text: 'look' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
  ]), null);
  assert.equal(toolCallContentProblem([
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
  ]), null);
  const limits = TOOL_CALL_CONTENT_LIMITS;
  assert.equal(limits.maxParts, 16);
  assert.equal(limits.maxTextChars, 200000);
  assert.equal(limits.maxImageDataUrlChars, 360000);
  for (const bad of [null, 5, {}, [], [null], ['x'], [{ type: 'text' }], [{ type: 'text', text: '' }],
    [{ type: 'text', text: 5 }], [{ type: 'text', text: 'x', extra: 1 }],
    [{ type: 'text', text: 'x'.repeat(limits.maxTextChars + 1) }],
    [{ type: 'audio', audio: 'x' }], [{ type: 'image_url' }], [{ type: 'image_url', image_url: 'x' }],
    [{ type: 'image_url', image_url: { url: 5 } }],
    [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }],
    [{ type: 'image_url', image_url: { url: 'data:image/gif;base64,R0lGOD' } }],
    [{ type: 'image_url', image_url: { url: 'data:image/png;base64,not base64' } }],
    [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(limits.maxImageDataUrlChars) } }],
    [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' }, detail: 'high' }],
    [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } }],
    Array.from({ length: limits.maxParts + 1 }, () => ({ type: 'text', text: 'x' })),
  ]) {
    assert.equal(typeof toolCallContentProblem(bad), 'string', JSON.stringify(bad));
  }
  assert.equal(toolCallContentProblem([
    { type: 'text', text: 'x'.repeat(limits.maxTextChars) },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + Buffer.alloc(262144, 1).toString('base64') } },
  ]), null);

  const client = createToolCallClient({ model: 'm', baseUrl: 'https://api.example.com/v1' });
  const tools = [tool()];
  const valid = [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }];
  const rejects = [
    { messages: [{ role: 'user', content: [] }] },
    { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] },
    { messages: [{ role: 'user', content: [{ type: 'text', text: 5 }] }] },
    { messages: [{ role: 'tool', content: valid }] },
    { messages: [{ role: 'user', content: valid, tool_call_id: '' }, { role: 'tool', content: valid }] },
  ];
  for (const partial of rejects) {
    await assert.rejects(() => client.call(asToolCallRequest({ ...partial, tools })), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.equal(client.stats().requests, 0);
});

test('tool-calling client sends multimodal content parts verbatim over real HTTP', async () => {
  const captured: CapturedRequest[] = [];
  const server = await serve(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    captured.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) as CapturedBody });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'seen' } }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }));
  });
  try {
    const client = createToolCallClient({
      provider: 'zhipu', model: 'glm-4.6v-flash', baseUrl: server.baseUrl, apiKey: 'zhipu-secret', maxTokens: 64,
    });
    const image = `data:image/png;base64,${Buffer.alloc(64, 7).toString('base64')}`;
    const messages: ToolCallInputMessage[] = [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: [{ type: 'text', text: 'what is on screen?' },
        { type: 'image_url', image_url: { url: image } }] },
      { role: 'assistant', content: '' },
      { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
      { role: 'user', content: [{ type: 'text', text: 'and now?' }] },
    ];
    const response = await client.call({ messages, tools: [tool()] });
    assert.equal(response.content, 'seen');
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0]?.body.messages, messages);
    assert.equal(captured[0]?.body.model, 'glm-4.6v-flash');
    assert.equal(captured[0]?.body.max_tokens, 64);
  } finally {
    await server.close();
  }
});
