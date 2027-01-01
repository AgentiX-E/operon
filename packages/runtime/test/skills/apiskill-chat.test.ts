import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, ApiSkillError, PlannerError, API_SKILL_CHAT_SCHEMA, CHAT_DEFAULTS,
  API_SKILL_PLANNER_PROMPT, API_SKILL_PLANNER_REMINDER, API_SKILL_PLANNER_REPAIR_REMINDER,
  createChatClient, createChatPlanner, extractJsonObject,
} from '../../dist/skills/index.js';
import type { ChatClient, ChatMessage } from '../../dist/skills/index.js';

type ErrorShape = { code?: string; message?: string };
const codeOf = (error: unknown): string | undefined => (error as ErrorShape).code;
const messageOf = (error: unknown): string => (error as { message: string }).message;
const isCode = (code: string) => (err: unknown): boolean =>
  err instanceof ApiSkillError && err.code === code;
const asChatOptions = (value: unknown): Parameters<typeof createChatClient>[0] =>
  value as Parameters<typeof createChatClient>[0];
const asChatPlannerOptions = (value: unknown): Parameters<typeof createChatPlanner>[1] =>
  value as Parameters<typeof createChatPlanner>[1];
const asMessages = (value: unknown): ChatMessage[] => value as ChatMessage[];
const asChatCallOptions = (value: unknown): Parameters<ChatClient['chat']>[1] =>
  value as Parameters<ChatClient['chat']>[1];

interface FetchInit {
  body: string;
  headers: Record<string, string>;
  signal: AbortSignal;
}

type TestHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

interface CapturedBody {
  model?: unknown;
  max_tokens?: unknown;
  temperature?: unknown;
  response_format?: unknown;
  messages: Array<{ role: string; content: string }>;
  [key: string]: unknown;
}

interface CapturedCall {
  method?: string | undefined;
  url?: string | undefined;
  headers: IncomingHttpHeaders;
  body: CapturedBody;
}

interface ReplyObject {
  status?: number;
  raw?: string;
  body?: unknown;
}

type Reply = ReplyObject | undefined;
type ReplyFn = (call: CapturedCall, res: ServerResponse) => Reply;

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

function jsonHandler(captured: CapturedCall[], reply: Reply | ReplyFn) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    captured.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) as CapturedBody });
    const answer = typeof reply === 'function' ? reply(captured.at(-1)!, res) : reply;
    if (answer === undefined) return;
    res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' });
    res.end(answer.raw ?? JSON.stringify(answer.body));
  };
}

test('chat client validates configuration and defaults', () => {
  assert.throws(() => createChatClient(asChatOptions(null)), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createChatClient(asChatOptions([])), isCode(API_SKILL_ERRORS.INPUT));
  const base = { model: 'm', baseUrl: 'https://api.example.com/v1/' };
  for (const model of [undefined, '', '   ', 5]) {
    assert.throws(() => createChatClient({ ...base, model }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const provider of ['', '   ', 5]) {
    assert.throws(() => createChatClient({ ...base, provider }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const baseUrl of [undefined, '', '   ', 5]) {
    assert.throws(() => createChatClient({ model: 'm', baseUrl }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const baseUrl of ['not a url', 'ftp://example.com', 'https://user:pass@example.com',
    'https://example.com/v1?x=1', 'https://example.com/v1#frag']) {
    assert.throws(() => createChatClient({ model: 'm', baseUrl }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const path of [5, 'chat', '/chat?x=1', '/chat#x']) {
    assert.throws(() => createChatClient({ ...base, path }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const apiKey of ['', '   ', 5]) {
    assert.throws(() => createChatClient({ ...base, apiKey }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const timeoutMs of [0, 1.5, '100']) {
    assert.throws(() => createChatClient({ ...base, timeoutMs }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createChatClient({ ...base, maxResponseBytes: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createChatClient({ ...base, maxTokens: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  for (const temperature of [-0.1, 2.1, NaN, '0']) {
    assert.throws(() => createChatClient({ ...base, temperature }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createChatClient({ ...base, responseFormat: 'yes' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createChatClient({ ...base, fetchImpl: null }), isCode(API_SKILL_ERRORS.INPUT));
  for (const headers of [null, [], { '': 'x' }, { 'X-A': 5 }, { 'X-A': '   ' },
    { 'X-A\nB': 'v' }, { 'X-A': 'v\n1' }]) {
    assert.throws(() => createChatClient({ ...base, headers }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const maxRequests of [0, 1.5]) {
    assert.throws(() => createChatClient({ ...base, maxRequests }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const maxTotalTokens of [0, 'x']) {
    assert.throws(() => createChatClient({ ...base, maxTotalTokens }), isCode(API_SKILL_ERRORS.INPUT));
  }

  const client = createChatClient({ model: ' m ', baseUrl: 'https://api.example.com/v1/' });
  assert.equal(Object.isFrozen(client), true);
  assert.equal(client.schema, API_SKILL_CHAT_SCHEMA);
  assert.equal(client.provider, CHAT_DEFAULTS.provider);
  assert.equal(client.model, 'm');
  assert.equal(typeof client.chat, 'function');
  assert.deepEqual(client.stats(), {
    schema: API_SKILL_CHAT_SCHEMA, provider: 'openai-compatible', model: 'm',
    requests: 0, retries: 0, rateLimited: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
    maxRequests: null, maxTotalTokens: null, remainingRequests: null, remainingTokens: null,
  });
});

test('chat sends one request, returns content and records usage and overrides', async () => {
  const captured: CapturedCall[] = [];
  const server = await serve(jsonHandler(captured, (_call) => ({
    body: {
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    },
  })));
  try {
    const client = createChatClient({
      provider: ' deepseek ',
      model: ' deepseek-chat ',
      baseUrl: `${server.baseUrl}/v1/`,
      apiKey: ' sk-secret ',
      headers: { 'X-Trace': 'trace-1', Authorization: 'Bearer ignored' },
      maxTokens: 222,
      temperature: 0.1,
      fetchImpl: (url: string, init?: RequestInit) => fetch(url, init),
    });
    const messages = [{ role: 'user', content: 'hello' }];
    const first = await client.chat(messages);
    assert.deepEqual(first.content, '{"ok":true}');
    assert.equal(first.finishReason, 'stop');
    assert.deepEqual(first.usage, { promptTokens: 11, completionTokens: 7, totalTokens: 18 });
    assert.equal(captured[0]!.url, '/v1/chat/completions');
    assert.equal(captured[0]!.headers.authorization, 'Bearer sk-secret');
    assert.equal(captured[0]!.headers['x-trace'], 'trace-1');
    assert.equal(captured[0]!.body.model, 'deepseek-chat');
    assert.equal(captured[0]!.body.max_tokens, 222);
    assert.equal(captured[0]!.body.temperature, 0.1);
    assert.deepEqual(captured[0]!.body.response_format, { type: 'json_object' });

    const second = await client.chat(messages, { maxTokens: 99, temperature: 0.7, responseFormat: false });
    assert.equal(captured[1]!.body.max_tokens, 99);
    assert.equal(captured[1]!.body.temperature, 0.7);
    assert.equal('response_format' in captured[1]!.body, false);
    assert.equal(second.finishReason, 'stop');
    const stats = client.stats();
    assert.equal(stats.requests, 2);
    assert.equal(stats.promptTokens, 22);
    assert.equal(stats.completionTokens, 14);
    assert.equal(stats.totalTokens, 36);
    assert.equal(stats.remainingTokens, null);
  } finally {
    await server.close();
  }
});

test('chat accepts object content, missing usage and missing finish reason', async () => {
  const captured: CapturedCall[] = [];
  const server = await serve(jsonHandler(captured, () => ({
    body: { choices: [{ message: { content: { verdict: 'ok' } } }] },
  })));
  try {
    const client = createChatClient({ model: 'm', baseUrl: server.baseUrl, apiKey: undefined });
    const result = await client.chat([{ role: 'user', content: 'x' }]);
    assert.deepEqual(result.content, { verdict: 'ok' });
    assert.equal(result.finishReason, null);
    assert.deepEqual(result.usage, { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    assert.equal(captured[0]!.headers.authorization, undefined);
    assert.equal(client.stats().requests, 1);
  } finally {
    await server.close();
  }
});

test('chat usage falls back to prompt plus completion when total_tokens is absent', async () => {
  const captured: CapturedCall[] = [];
  const server = await serve(jsonHandler(captured, () => ({
    body: {
      choices: [{ message: { content: '{}' } }],
      usage: { prompt_tokens: 5, completion_tokens: 4 },
    },
  })));
  try {
    const client = createChatClient({ model: 'm', baseUrl: server.baseUrl });
    const result = await client.chat([{ role: 'user', content: 'x' }]);
    assert.equal(result.usage.totalTokens, 9);
  } finally {
    await server.close();
  }
});

test('chat validates messages and per-call options before touching the network', async () => {
  const client = createChatClient({ model: 'm', baseUrl: 'http://127.0.0.1:1' });
  for (const messages of [null, [], [{ role: '', content: 'x' }], [{ role: 'user', content: 5 }], ['x']]) {
    await assert.rejects(() => client.chat(asMessages(messages)), isCode(API_SKILL_ERRORS.INPUT));
  }
  await assert.rejects(() => client.chat([{ role: 'user', content: 'x' }], asChatCallOptions(null)), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => client.chat([{ role: 'user', content: 'x' }], { maxTokens: 0 }),
    isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => client.chat([{ role: 'user', content: 'x' }], { temperature: 3 }),
    isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(() => client.chat([{ role: 'user', content: 'x' }], asChatCallOptions({ responseFormat: 'x' })),
    isCode(API_SKILL_ERRORS.INPUT));
});

test('chat maps HTTP, network, timeout, size and shape failures to typed errors', async () => {
  const captured: CapturedCall[] = [];
  const server = await serve(jsonHandler(captured, (call, res) => {
    if (call.url === '/http-500/chat/completions') return { status: 500, body: { error: 'boom' } };
    if (call.url === '/bad-json/chat/completions') return { raw: 'not json' };
    if (call.url === '/big/chat/completions') return { raw: JSON.stringify({ choices: [{ message: { content: 'x'.repeat(500) } }] }) };
    if (call.url === '/no-message/chat/completions') return { body: { choices: [] } };
    if (call.url === '/no-choices/chat/completions') return { body: { choices: {} } };
    if (call.url === '/scalar/chat/completions') return { body: 5 };
    if (call.url === '/no-message-object/chat/completions') return { body: { choices: [{}] } };
    if (call.url === '/empty-content/chat/completions') return { body: { choices: [{ message: { content: 5 } }] } };
    if (call.url === '/slow/chat/completions') {
      setTimeout(() => {
        try {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '{}' } }] }));
        } catch { /* client gone */ }
      }, 250);
      return undefined;
    }
    return { body: { choices: [{ message: { content: '{}' } }] } };
  }));
  try {
    const http = createChatClient({ model: 'm', baseUrl: `${server.baseUrl}/http-500`, maxRetries: 0 });
    await assert.rejects(() => http.chat([{ role: 'user', content: 'x' }]),
      (err) => err instanceof PlannerError && err.code === API_SKILL_ERRORS.PLANNER_HTTP);
    const badJson = createChatClient({ model: 'm', baseUrl: `${server.baseUrl}/bad-json` });
    await assert.rejects(() => badJson.chat([{ role: 'user', content: 'x' }]),
      isCode(API_SKILL_ERRORS.PLANNER_RESPONSE));
    const big = createChatClient({ model: 'm', baseUrl: `${server.baseUrl}/big`, maxResponseBytes: 100 });
    await assert.rejects(() => big.chat([{ role: 'user', content: 'x' }]),
      isCode(API_SKILL_ERRORS.PLANNER_RESPONSE));
    const noMessage = createChatClient({ model: 'm', baseUrl: `${server.baseUrl}/no-message` });
    await assert.rejects(() => noMessage.chat([{ role: 'user', content: 'x' }]),
      isCode(API_SKILL_ERRORS.PLANNER_RESPONSE));
    const emptyContent = createChatClient({ model: 'm', baseUrl: `${server.baseUrl}/empty-content` });
    await assert.rejects(() => emptyContent.chat([{ role: 'user', content: 'x' }]),
      isCode(API_SKILL_ERRORS.PLANNER_RESPONSE));
    for (const route of ['no-choices', 'scalar', 'no-message-object']) {
      const broken = createChatClient({ model: 'm', baseUrl: `${server.baseUrl}/${route}` });
      await assert.rejects(() => broken.chat([{ role: 'user', content: 'x' }]),
        isCode(API_SKILL_ERRORS.PLANNER_RESPONSE));
    }
    const unreachable = createChatClient({ model: 'm', baseUrl: 'http://127.0.0.1:1', maxRetries: 0 });
    await assert.rejects(() => unreachable.chat([{ role: 'user', content: 'x' }]),
      isCode(API_SKILL_ERRORS.PLANNER_HTTP));
    const slow = createChatClient({ model: 'm', baseUrl: `${server.baseUrl}/slow`, timeoutMs: 30, maxRetries: 0 });
    await assert.rejects(() => slow.chat([{ role: 'user', content: 'x' }]),
      (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP && /timed out after 30ms/.test(messageOf(err)));
  } finally {
    await server.close();
  }
});

test('chat budget refuses calls before the network is touched', async () => {
  const captured: CapturedCall[] = [];
  const server = await serve(jsonHandler(captured, () => ({
    body: {
      choices: [{ message: { content: '{}' } }],
      usage: { prompt_tokens: 60, completion_tokens: 50, total_tokens: 110 },
    },
  })));
  try {
    const byRequests = createChatClient({ model: 'm', baseUrl: server.baseUrl, maxRequests: 1 });
    await byRequests.chat([{ role: 'user', content: 'one' }]);
    assert.deepEqual(byRequests.stats().remainingRequests, 0);
    await assert.rejects(() => byRequests.chat([{ role: 'user', content: 'two' }]),
      (err) => err instanceof PlannerError && err.code === API_SKILL_ERRORS.BUDGET);
    assert.equal(captured.length, 1);

    const byTokens = createChatClient({ model: 'm', baseUrl: server.baseUrl, maxTotalTokens: 100 });
    await byTokens.chat([{ role: 'user', content: 'one' }]);
    assert.equal(byTokens.stats().totalTokens, 110);
    assert.equal(byTokens.stats().remainingTokens, 0);
    await assert.rejects(() => byTokens.chat([{ role: 'user', content: 'two' }]),
      (err) => err instanceof PlannerError && err.code === API_SKILL_ERRORS.BUDGET);
    assert.equal(captured.length, 2);

    const within = createChatClient({ model: 'm', baseUrl: server.baseUrl, maxTotalTokens: 500, maxRequests: 4 });
    await within.chat([{ role: 'user', content: 'one' }]);
    assert.equal(within.stats().remainingTokens, 390);
    assert.equal(within.stats().remainingRequests, 3);
  } finally {
    await server.close();
  }
});

test('extractJsonObject handles objects, fenced text and malformed content', () => {
  assert.deepEqual(extractJsonObject({ a: 1 }), { a: 1 });
  assert.deepEqual(extractJsonObject('prefix {"a":{"b":2}} suffix'), { a: { b: 2 } });
  assert.throws(() => extractJsonObject(5), isCode(API_SKILL_ERRORS.PLANNER_RESPONSE));
  assert.throws(() => extractJsonObject('no braces'), isCode(API_SKILL_ERRORS.PLANNER_RESPONSE));
  assert.throws(() => extractJsonObject('} backwards {'), isCode(API_SKILL_ERRORS.PLANNER_RESPONSE));
  assert.throws(() => extractJsonObject('{not json}'), isCode(API_SKILL_ERRORS.PLANNER_RESPONSE));
});

test('chat planner validates its client and options and proposes through the client', async () => {
  for (const bad of [null, {}, { chat: 'x', model: 'm' }, { chat: () => {}, model: '' }]) {
    assert.throws(() => createChatPlanner(bad), isCode(API_SKILL_ERRORS.INPUT));
  }
  const captured: CapturedCall[] = [];
  const server = await serve(jsonHandler(captured, () => ({
    body: {
      choices: [{ message: { content: '```json\n{"schema":"operon.apiskill.skill/v1","steps":[]}\n```' } }],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    },
  })));
  try {
    const client = createChatClient({ provider: 'deepseek', model: 'deepseek-chat', baseUrl: server.baseUrl });
    assert.throws(() => createChatPlanner(client, asChatPlannerOptions(null)), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => createChatPlanner(client, { provider: '' }), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => createChatPlanner(client, { systemPrompt: '  ' }), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => createChatPlanner(client, { maxTokens: 0 }), isCode(API_SKILL_ERRORS.INPUT));

    const planner = createChatPlanner(client);
    assert.equal(Object.isFrozen(planner), true);
    assert.equal(planner.provider, 'deepseek');
    assert.equal(planner.model, 'deepseek-chat');
    await assert.rejects(() => planner.propose(null), isCode(API_SKILL_ERRORS.INPUT));
    const request = { task: 'get an order', skillSchema: 'operon.apiskill.skill/v1', catalog: { operations: [] } };
    const proposal = await planner.propose(request);
    assert.equal(proposal.schema, 'operon.apiskill.skill/v1');
    const sent = captured[0]!.body;
    assert.equal(sent.messages.length, 2);
    assert.equal(sent.messages[0]!.role, 'system');
    assert.equal(sent.messages[0]!.content, API_SKILL_PLANNER_PROMPT);
    for (const token of ['operon.apiskill.skill/v1', '"inputs"', '"steps"', '"extract"', 'pathTemplate', 'fewest steps']) {
      assert.equal(sent.messages[0]!.content.includes(token), true, token);
    }
    assert.equal(JSON.parse(sent.messages[1]!.content).task, 'get an order');
    assert.equal(JSON.parse(sent.messages[1]!.content).reminder, API_SKILL_PLANNER_REMINDER);
    assert.equal(sent.max_tokens, CHAT_DEFAULTS.maxTokens);

    const custom = createChatPlanner(client, {
      provider: ' custom ', systemPrompt: 'custom prompt', maxTokens: 55,
    });
    assert.equal(custom.provider, 'custom');
    await custom.propose(request);
    assert.equal(captured[1]!.body.messages[0]!.content, 'custom prompt');
    assert.equal(captured[1]!.body.max_tokens, 55);

    const clientWithoutProvider = createChatClient({ model: 'm', baseUrl: server.baseUrl });
    assert.equal(createChatPlanner(clientWithoutProvider).provider, 'openai-compatible');

    const malformedClient = {
      provider: 'p', model: 'm',
      chat: async () => ({ content: 'no braces', finishReason: 'stop' }),
    };
    await assert.rejects(() => createChatPlanner(malformedClient).propose(request), (err) => {
      assert.equal(codeOf(err), API_SKILL_ERRORS.PLANNER_RESPONSE);
      assert.match(messageOf(err), /not a JSON object/);
      assert.equal(messageOf(err).includes('finish_reason'), false);
      return true;
    });
    const truncatedClient = {
      provider: 'p', model: 'm',
      chat: async () => ({ content: '{"schema":', finishReason: 'length' }),
    };
    await assert.rejects(() => createChatPlanner(truncatedClient).propose(request), (err) => {
      assert.equal(codeOf(err), API_SKILL_ERRORS.PLANNER_RESPONSE);
      assert.match(messageOf(err), /not a JSON object \(finish_reason=length\)/);
      return true;
    });
  } finally {
    await server.close();
  }
});

test('chat planner repair replays the previous proposal and validation errors in one bounded call', async () => {
  const captured: Array<{ messages: ChatMessage[]; options: { maxTokens?: number } | undefined }> = [];
  const client = {
    provider: 'p', model: 'm',
    chat: async (messages: ChatMessage[], options: { maxTokens?: number } | undefined) => {
      captured.push({ messages, options });
      return { content: '{"schema":"operon.apiskill.skill/v1","steps":[1]}', finishReason: 'stop' };
    },
  };
  const planner = createChatPlanner(client, { maxTokens: 77 });
  assert.equal(typeof planner.repair, 'function');
  const badInputs = [
    null, [], {},
    { request: null, previous: {}, errors: [] },
    { request: {}, previous: null, errors: [] },
    { request: {}, previous: {}, errors: 'x' },
    { request: {}, previous: {}, errors: [] },
    { request: {}, previous: {}, errors: [null] },
    { request: {}, previous: {}, errors: [{ code: '', message: 'x' }] },
    { request: {}, previous: {}, errors: [{ code: 'E_X', message: '' }] },
  ];
  for (const bad of badInputs) {
    await assert.rejects(() => planner.repair(bad), isCode(API_SKILL_ERRORS.INPUT));
  }
  const request = { task: 'get an order', skillSchema: 'operon.apiskill.skill/v1', catalog: { operations: [] } };
  const previous = { schema: 'operon.apiskill.skill/v1', steps: [] };
  const errors = [{ stage: 'validate', code: 'E_API_SKILL_INPUT', message: 'step s names an unknown operation' }];
  const revised = await planner.repair({ request, previous, errors });
  assert.deepEqual(revised, { schema: 'operon.apiskill.skill/v1', steps: [1] });
  assert.equal(captured.length, 1);
  const sent = captured[0]!;
  assert.equal(sent.messages.length, 2);
  assert.equal(sent.messages[0]!.role, 'system');
  assert.equal(sent.messages[0]!.content, API_SKILL_PLANNER_PROMPT);
  assert.equal(sent.options!.maxTokens, 77);
  const body = JSON.parse(sent.messages[1]!.content);
  assert.equal(body.task, 'get an order');
  assert.equal(body.reminder, API_SKILL_PLANNER_REMINDER);
  assert.deepEqual(body.repair, {
    reminder: API_SKILL_PLANNER_REPAIR_REMINDER,
    previous,
    errors,
  });

  const truncated = createChatPlanner({
    provider: 'p', model: 'm',
    chat: async () => ({ content: '{"schema":', finishReason: 'length' }),
  });
  await assert.rejects(() => truncated.repair({ request, previous, errors }), (err) => {
    assert.equal(codeOf(err), API_SKILL_ERRORS.PLANNER_RESPONSE);
    assert.match(messageOf(err), /not a JSON object \(finish_reason=length\)/);
    return true;
  });
});

test('planner prompt keeps required lookups, allows argument-distinct repeats and forbids endpoint substitution', () => {
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('fewest steps'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('never skip such a step'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('never repeat the same operation with the same arguments'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('does not replace an endpoint scoped to the resource'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('call the endpoint that returns'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('never append a trailing detail call'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('Stop at the step that returns the value'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('Use the user-scoped endpoints'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('as pointers to the referenced items'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('top-items endpoint'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('Prefer the search endpoint'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('user-profile endpoint only where a later step needs'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('Resolve before you act'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('insert the entity\'s own details endpoint first'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('Order the plan by the sub-goals'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('do not hoist a lookup for a later clause'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('use the user\'s playlist list and then that playlist\'s details endpoint'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('Compare or rank named titles by fetching each title\'s details endpoint'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('credits endpoint (episode credits for one episode, season credits for a season)'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('Call the similar endpoint for "similar to"'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('If the instruction asks for the artist\'s popular or top tracks'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('fetch the user profile and create the playlist first'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('look the item up before listing or resolving the playlist'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('Clearing every item of a playlist reads both the playlist details endpoint and its tracks list'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('never call the recently played history endpoint: query the currently playing endpoint'), true);
  assert.equal(API_SKILL_PLANNER_PROMPT.includes('call the devices list only when a later step must target a device by name'), true);
  assert.equal(API_SKILL_PLANNER_REMINDER.includes('repeat an operation only with different arguments'), true);
  assert.equal(API_SKILL_PLANNER_REMINDER.includes('For the single song played most recently use the currently playing endpoint'), true);
});


test('chat cancels an unread response body on a non-2xx status', async () => {
  let cancelled = false;
  let pulls = 0;
  const client = createChatClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 0,
    fetchImpl: async () => ({
      status: 503,
      headers: new Headers(),
      body: new ReadableStream({
        pull(controller) { pulls += 1; controller.enqueue(new TextEncoder().encode('busy')); },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }),
    }),
  });
  await assert.rejects(() => client.chat([{ role: 'user', content: 'x' }]),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP && /HTTP 503/.test(messageOf(err)));
  assert.equal(cancelled, true);
  assert.equal(pulls, 0);
});


test('chat keeps a reserved header name as own data', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const client = createChatClient({
    model: 'm', baseUrl: 'https://api.example.com',
    headers: JSON.parse('{"__proto__":"kept","X-Test":"1"}'),
    fetchImpl: async (_url: string, init: FetchInit) => {
      seen.push(init.headers);
      return {
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: {},
        }),
      };
    },
  });
  const out = await client.chat([{ role: 'user', content: 'x' }]);
  assert.equal(out.finishReason, null);
  assert.equal(Object.hasOwn(seen[0]!, '__proto__'), true);
  assert.equal(seen[0]!['__proto__'], 'kept');
  assert.equal(seen[0]!['x-test'], '1');
  assert.equal(Object.getPrototypeOf(seen[0]!), Object.prototype);
});

test('chat retries HTTP 429 and 5xx with Retry-After-aware backoff and reports retry counters', async () => {
  const sleeps: number[] = [];
  let attempt = 0;
  const client = createChatClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 3, baseDelayMs: 100, maxDelayMs: 5000,
    sleep: async (ms: number) => { sleeps.push(ms); }, random: () => 0,
    fetchImpl: async () => {
      attempt += 1;
      if (attempt === 1) return new Response('{}', { status: 429, headers: { 'retry-after': '2' } });
      if (attempt === 2) return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const result = await client.chat([{ role: 'user', content: 'x' }]);
  assert.deepEqual(result.content, '{"ok":true}');
  assert.deepEqual(sleeps, [2000, 100]);
  const stats = client.stats();
  assert.equal(stats.requests, 3);
  assert.equal(stats.retries, 2);
  assert.equal(stats.rateLimited, 1);
  assert.equal(stats.totalTokens, 5);
});

test('chat retries network failures and reports exhausted rate-limit and 5xx errors with attempt counts', async () => {
  const sleeps: number[] = [];
  let attempts = 0;
  const network = createChatClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 1, baseDelayMs: 10, maxDelayMs: 100,
    sleep: async (ms: number) => { sleeps.push(ms); }, random: () => 1,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('reset');
      return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
    },
  });
  await network.chat([{ role: 'user', content: 'x' }]);
  assert.deepEqual(sleeps, [15]);
  assert.equal(network.stats().retries, 1);

  const exhaustedSleeps: number[] = [];
  const limited = createChatClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 2, baseDelayMs: 10, maxDelayMs: 100,
    sleep: async (ms: number) => { exhaustedSleeps.push(ms); }, random: () => 0.5,
    fetchImpl: async () => new Response('{}', { status: 429 }),
  });
  await assert.rejects(() => limited.chat([{ role: 'user', content: 'x' }]), (err) => {
    assert.equal(codeOf(err), API_SKILL_ERRORS.PLANNER_HTTP);
    assert.match(messageOf(err), /rate limited \(HTTP 429\) after 3 attempts/);
    return true;
  });
  assert.deepEqual(exhaustedSleeps, [10, 20]);
  assert.equal(limited.stats().requests, 3);
  assert.equal(limited.stats().rateLimited, 3);
  assert.equal(limited.stats().retries, 2);

  const broken = createChatClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 1, baseDelayMs: 0, maxDelayMs: 10,
    sleep: async () => {},
    fetchImpl: async () => new Response('{}', { status: 502 }),
  });
  await assert.rejects(() => broken.chat([{ role: 'user', content: 'x' }]),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP && /returned HTTP 502 after 2 attempts/.test(messageOf(err)));

  const offline = createChatClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 0, sleep: async () => {},
    fetchImpl: async () => { throw new Error('no route'); },
  });
  await assert.rejects(() => offline.chat([{ role: 'user', content: 'x' }]),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP && /chat request failed: Error: no route/.test(messageOf(err)));
});

test('chat stops retrying when the request budget cannot fund another attempt', async () => {
  const sleeps: number[] = [];
  const client = createChatClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 4, maxRequests: 1,
    sleep: async (ms: number) => { sleeps.push(ms); },
    fetchImpl: async () => new Response('{}', { status: 503 }),
  });
  await assert.rejects(() => client.chat([{ role: 'user', content: 'x' }]), isCode(API_SKILL_ERRORS.BUDGET));
  assert.deepEqual(sleeps, []);
  assert.equal(client.stats().requests, 1);
  assert.equal(client.stats().retries, 0);
});

test('chat validates retry options', () => {
  const base = { model: 'm', baseUrl: 'https://api.example.com' };
  for (const maxRetries of [-1, 1.5, '1']) {
    assert.throws(() => createChatClient({ ...base, maxRetries }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const baseDelayMs of [-1, 1.5, '1']) {
    assert.throws(() => createChatClient({ ...base, baseDelayMs }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const maxDelayMs of [0, -5, 1.5]) {
    assert.throws(() => createChatClient({ ...base, maxDelayMs }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createChatClient({ ...base, sleep: 'no' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createChatClient({ ...base, random: 5 }), isCode(API_SKILL_ERRORS.INPUT));
});

test('chat fails fast on a non-retryable 4xx status without sleeping', async () => {
  const sleeps: number[] = [];
  const client = createChatClient({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 4,
    sleep: async (ms: number) => { sleeps.push(ms); },
    fetchImpl: async () => new Response('{}', { status: 400 }),
  });
  await assert.rejects(() => client.chat([{ role: 'user', content: 'x' }]),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP && /returned HTTP 400$/.test(messageOf(err)));
  assert.deepEqual(sleeps, []);
  assert.equal(client.stats().requests, 1);
  assert.equal(client.stats().retries, 0);
  assert.equal(client.stats().rateLimited, 0);
});
