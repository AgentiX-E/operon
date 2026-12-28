import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, PlannerError, API_SKILL_HTTP_PLANNER_SCHEMA, API_SKILL_PLANNER_PROMPT,
  API_SKILL_PLANNER_REMINDER, API_SKILL_PLANNER_REPAIR_REMINDER,
  HTTP_PLANNER_DEFAULTS,
  createOpenAICompatiblePlanner, ingestApiSkill, composeSkill, planSkill,
} from '../../dist/skills/index.js';
import type { PlannerRepairInput, PlannerRequest } from '../../dist/skills/index.js';

type ErrorShape = { code?: string; message?: string };
const codeOf = (error: unknown): string | undefined => (error as ErrorShape).code;
const messageOf = (error: unknown): string => (error as { message: string }).message;
const isCode = (code: string) => (err: unknown): boolean => codeOf(err) === code;
const asProposeInput = (value: unknown): PlannerRequest => value as PlannerRequest;
const asRepairInput = (value: unknown): PlannerRepairInput => value as PlannerRepairInput;
const asPlannerOptions = (value: unknown): Parameters<typeof createOpenAICompatiblePlanner>[0] => value as Parameters<typeof createOpenAICompatiblePlanner>[0];

type TestHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

interface CapturedChatBody {
  model?: string;
  temperature?: number;
  max_tokens?: number;
  response_format?: unknown;
  messages: Array<{ role: string; content: string }>;
  [key: string]: unknown;
}

interface CapturedRequest {
  method?: string | undefined;
  url?: string | undefined;
  headers: IncomingHttpHeaders;
  body: CapturedChatBody;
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

const VALID_SKILL = {
  schema: 'operon.apiskill.skill/v1',
  name: 'demo',
  version: '0.1.0',
  task: 'demo',
  inputs: {},
  steps: [],
};

test('HTTP planner validates its configuration and defaults provider, path and sampling', () => {
  assert.throws(() => createOpenAICompatiblePlanner(asPlannerOptions(null)), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createOpenAICompatiblePlanner(asPlannerOptions([])), isCode(API_SKILL_ERRORS.INPUT));
  const base = { model: 'm', baseUrl: 'https://api.example.com/v1/' };
  for (const model of [undefined, '', '   ', 5]) {
    assert.throws(() => createOpenAICompatiblePlanner({ ...base, model }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createOpenAICompatiblePlanner({ ...base, provider: '' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createOpenAICompatiblePlanner({ ...base, provider: 5 }), isCode(API_SKILL_ERRORS.INPUT));
  for (const baseUrl of [undefined, '', '   ', 5]) {
    assert.throws(() => createOpenAICompatiblePlanner({ model: 'm', baseUrl }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const baseUrl of ['not a url', 'ftp://example.com', 'https://user:pass@example.com',
    'https://example.com/v1?x=1', 'https://example.com/v1#frag']) {
    assert.throws(() => createOpenAICompatiblePlanner({ model: 'm', baseUrl }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const path of [5, 'chat', '/chat?x=1', '/chat#x']) {
    assert.throws(() => createOpenAICompatiblePlanner({ ...base, path }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const apiKey of ['', '   ', 5]) {
    assert.throws(() => createOpenAICompatiblePlanner({ ...base, apiKey }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const timeoutMs of [0, 1.5, '100', null]) {
    assert.throws(() => createOpenAICompatiblePlanner({ ...base, timeoutMs }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createOpenAICompatiblePlanner({ ...base, maxResponseBytes: 0 }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createOpenAICompatiblePlanner({ ...base, maxTokens: 0 }),
    isCode(API_SKILL_ERRORS.INPUT));
  for (const temperature of [-0.1, 2.1, NaN, '0']) {
    assert.throws(() => createOpenAICompatiblePlanner({ ...base, temperature }),
      isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createOpenAICompatiblePlanner({ ...base, responseFormat: 'yes' }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createOpenAICompatiblePlanner({ ...base, fetchImpl: null }),
    isCode(API_SKILL_ERRORS.INPUT));
  for (const headers of [null, [], { '': 'x' }, { 'X-A': 5 }, { 'X-A': '   ' },
    { 'X-A\nB': 'v' }, { 'X-A': 'v\n1' }]) {
    assert.throws(() => createOpenAICompatiblePlanner({ ...base, headers }),
      isCode(API_SKILL_ERRORS.INPUT));
  }
  const planner = createOpenAICompatiblePlanner({ model: ' m ', baseUrl: 'https://api.example.com' });
  assert.equal(Object.isFrozen(planner), true);
  assert.equal(planner.schema, API_SKILL_HTTP_PLANNER_SCHEMA);
  assert.equal(planner.provider, HTTP_PLANNER_DEFAULTS.provider);
  assert.equal(planner.model, 'm');
  assert.equal(typeof planner.propose, 'function');
});

test('HTTP planner sends one chat-completions request and parses fenced JSON content', async () => {
  const captured: CapturedRequest[] = [];
  const server = await serve(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    captured.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) as CapturedChatBody });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: `Here is the plan:\n\`\`\`json\n${JSON.stringify(VALID_SKILL)}\n\`\`\`` } }],
    }));
  });
  try {
    let wrapperCalls = 0;
    const planner = createOpenAICompatiblePlanner({
      provider: ' deepseek ',
      model: ' deepseek-chat ',
      baseUrl: `${server.baseUrl}/v1/`,
      path: '/chat/completions',
      apiKey: ' sk-secret ',
      headers: { 'X-Trace': 'trace-1', Authorization: 'Bearer ignored' },
      timeoutMs: 2000,
      maxTokens: 321,
      temperature: 0.2,
      responseFormat: true,
      fetchImpl: (url: string, init?: RequestInit) => {
        wrapperCalls += 1;
        return fetch(url, init);
      },
    });
    assert.equal(planner.provider, 'deepseek');
    assert.equal(planner.model, 'deepseek-chat');
    const request = { task: 'get an order', skillSchema: 'operon.apiskill.skill/v1', catalog: { operations: [] } };
    const proposed = await planner.propose(asProposeInput(request));
    assert.deepEqual(proposed, VALID_SKILL);
    assert.equal(wrapperCalls, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.method, 'POST');
    assert.equal(captured[0]!.url, '/v1/chat/completions');
    assert.equal(captured[0]!.headers.authorization, 'Bearer sk-secret');
    assert.equal(captured[0]!.headers['x-trace'], 'trace-1');
    assert.equal(captured[0]!.headers['content-type'], 'application/json');
    assert.equal(captured[0]!.body.model, 'deepseek-chat');
    assert.equal(captured[0]!.body.temperature, 0.2);
    assert.equal(captured[0]!.body.max_tokens, 321);
    assert.deepEqual(captured[0]!.body.response_format, { type: 'json_object' });
    assert.deepEqual(captured[0]!.body.messages.map((message) => message.role), ['system', 'user']);
    assert.equal(captured[0]!.body.messages[0]!.content, API_SKILL_PLANNER_PROMPT);
    assert.deepEqual(
      (({ task, skillSchema, catalog }: { task: unknown; skillSchema: unknown; catalog: unknown }) => ({ task, skillSchema, catalog }))(JSON.parse(captured[0]!.body.messages[1]!.content)),
      request,
    );
    assert.equal(JSON.parse(captured[0]!.body.messages[1]!.content).reminder, API_SKILL_PLANNER_REMINDER);
    assert.equal(JSON.stringify(planner).includes('sk-secret'), false);

    await assert.rejects(() => planner.propose(asProposeInput(null)), isCode(API_SKILL_ERRORS.INPUT));
    await assert.rejects(() => planner.propose(asProposeInput([])), isCode(API_SKILL_ERRORS.INPUT));
  } finally {
    await server.close();
  }
});

test('HTTP planner accepts object content and omits optional key and response format', async () => {
  const captured: CapturedRequest[] = [];
  const server = await serve(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    captured.push({ headers: req.headers, body: JSON.parse(body) as CapturedChatBody });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: VALID_SKILL } }] }));
  });
  try {
    const planner = createOpenAICompatiblePlanner({
      model: 'local-model', baseUrl: server.baseUrl, responseFormat: false, maxTokens: 16, temperature: 0,
    });
    const proposed = await planner.propose(asProposeInput({ task: 't', skillSchema: 's', catalog: {} }));
    assert.deepEqual(proposed, VALID_SKILL);
    assert.equal(captured[0]!.headers.authorization, undefined);
    assert.equal('response_format' in captured[0]!.body, false);
    assert.equal(captured[0]!.body.max_tokens, 16);
    assert.equal(captured[0]!.body.temperature, 0);
  } finally {
    await server.close();
  }
});

test('HTTP planner maps transport, status and timeout failures without leaking secrets', async () => {
  const failing = await serve((_req, res) => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'quota exhausted', token: 'sk-secret' }));
  });
  try {
    const planner = createOpenAICompatiblePlanner({
      model: 'm', baseUrl: failing.baseUrl, apiKey: 'sk-secret', path: '/chat/completions', maxRetries: 0,
    });
    await assert.rejects(() => planner.propose(asProposeInput({ task: 't' })), (err) => {
      assert.equal(err instanceof PlannerError, true);
      assert.equal(codeOf(err), API_SKILL_ERRORS.PLANNER_HTTP);
      assert.match(messageOf(err), /HTTP 429/);
      assert.equal(messageOf(err).includes('sk-secret'), false);
      assert.equal(messageOf(err).includes('quota'), false);
      return true;
    });
  } finally {
    await failing.close();
  }

  // A closed port is a real connection failure.
  const closed = await serve((_req, res) => { res.end(); });
  const closedUrl = closed.baseUrl;
  await closed.close();
  const unreachable = createOpenAICompatiblePlanner({ model: 'm', baseUrl: closedUrl, timeoutMs: 2000, maxRetries: 0 });
  await assert.rejects(() => unreachable.propose(asProposeInput({ task: 't' })), (err) => {
    assert.equal(codeOf(err), API_SKILL_ERRORS.PLANNER_HTTP);
    assert.match(messageOf(err), /planner request failed:/);
    return true;
  });

  // A handler that never answers trips the injected timeout.
  const slow = await serve(() => {});
  try {
    const impatient = createOpenAICompatiblePlanner({ model: 'm', baseUrl: slow.baseUrl, timeoutMs: 20, maxRetries: 0 });
    await assert.rejects(() => impatient.propose(asProposeInput({ task: 't' })), (err) => {
      assert.equal(codeOf(err), API_SKILL_ERRORS.PLANNER_HTTP);
      assert.match(messageOf(err), /timed out after 20ms/);
      return true;
    });
  } finally {
    await slow.close();
  }
});

test('HTTP planner reports every malformed response shape as PLANNER_RESPONSE', async () => {
  const cases = [
    { status: 200, body: 'not json', pattern: /not JSON/ },
    { status: 200, body: JSON.stringify(null), pattern: /no message content/ },
    { status: 200, body: JSON.stringify([]), pattern: /no message content/ },
    { status: 200, body: JSON.stringify({ choices: [] }), pattern: /no message content/ },
    { status: 200, body: JSON.stringify({ choices: [{}] }), pattern: /no message content/ },
    { status: 200, body: JSON.stringify({ choices: [{ message: {} }] }), pattern: /no message content/ },
    { status: 200, body: JSON.stringify({ choices: [{ message: { content: 5 } }] }), pattern: /no message content/ },
    {
      status: 200,
      body: JSON.stringify({ choices: [{ message: { content: 'no object here' } }] }),
      pattern: /not a JSON object/,
    },
    {
      status: 200,
      body: JSON.stringify({ choices: [{ message: { content: '{unclosed' } }] }),
      pattern: /not a JSON object/,
    },
    {
      status: 200,
      body: JSON.stringify({ choices: [{ message: { content: '{broken}' } }] }),
      pattern: /not valid JSON/,
    },
    {
      status: 200,
      body: JSON.stringify({
        choices: [{ finish_reason: 'length', message: { content: '{"schema":' } }],
      }),
      pattern: /not a JSON object \(finish_reason=length\)/,
    },
  ];
  for (const testCase of cases) {
    const server = await serve((_req, res) => {
      res.writeHead(testCase.status, { 'content-type': 'application/json' });
      res.end(testCase.body);
    });
    try {
      const planner = createOpenAICompatiblePlanner({ model: 'm', baseUrl: server.baseUrl });
      await assert.rejects(() => planner.propose(asProposeInput({ task: 't' })), (err) => {
        assert.equal(err instanceof PlannerError, true);
        assert.equal(codeOf(err), API_SKILL_ERRORS.PLANNER_RESPONSE, testCase.body);
        assert.match(messageOf(err), testCase.pattern);
        return true;
      });
    } finally {
      await server.close();
    }
  }

  const huge = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(VALID_SKILL) } }] })
      + ' '.repeat(200));
  });
  try {
    const bounded = createOpenAICompatiblePlanner({ model: 'm', baseUrl: huge.baseUrl, maxResponseBytes: 64 });
    await assert.rejects(() => bounded.propose(asProposeInput({ task: 't' })), (err) => {
      assert.equal(codeOf(err), API_SKILL_ERRORS.PLANNER_RESPONSE);
      assert.match(messageOf(err), /exceeds 64 bytes/);
      return true;
    });
  } finally {
    await huge.close();
  }
});

test('HTTP planner composes with planSkill and falls back deterministically on planner failure', async () => {
  const catalog = ingestApiSkill({
    openapi: [{
      openapi: '3.0.3',
      info: { title: 'Orders' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/orders/{orderId}': {
          get: {
            operationId: 'getOrder',
            summary: 'Get an order',
            parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { 200: { description: 'ok' } },
          },
        },
      },
    }],
  });
  const skill = composeSkill({ catalog, task: 'get an order' });
  const responses = [
    { status: 200, body: JSON.stringify({ choices: [{ message: { content: JSON.stringify(skill) } }] }) },
    { status: 503, body: JSON.stringify({ error: 'unavailable' }) },
  ];
  const server = await serve((_req, res) => {
    const next = responses.shift();
    res.writeHead(next!.status, { 'content-type': 'application/json' });
    res.end(next!.body);
  });
  try {
    const planner = createOpenAICompatiblePlanner({
      provider: 'custom-provider', model: 'custom-model', baseUrl: server.baseUrl, apiKey: 'sk-hidden', maxRetries: 0,
    });
    const planned = await planSkill({ catalog, task: 'get an order', planner });
    assert.equal(planned.ok, true);
    assert.equal(planned.source, 'planner');
    assert.equal(planned.provider, 'custom-provider');
    assert.equal(planned.model, 'custom-model');
    assert.deepEqual(planned.errors, []);
    assert.deepEqual(planned.skill, skill);

    const fallback = await planSkill({ catalog, task: 'get an order', planner });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.source, 'deterministic');
    assert.equal(fallback.errors.length, 1);
    assert.equal(fallback.errors[0]!.stage, 'propose');
    assert.equal(fallback.errors[0]!.code, API_SKILL_ERRORS.PLANNER_HTTP);
    assert.equal(JSON.stringify(fallback).includes('sk-hidden'), false);
    assert.deepEqual(fallback.skill, skill);
  } finally {
    await server.close();
  }
});

test('HTTP planner repair posts the previous proposal and validation errors', async () => {
  const captured: CapturedChatBody[] = [];
  const server = await serve((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      captured.push(JSON.parse(raw) as CapturedChatBody);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: '```json\n{"schema":"operon.apiskill.skill/v1","steps":[2]}\n```' }, finish_reason: 'stop' }],
      }));
    });
  });
  try {
    const planner = createOpenAICompatiblePlanner({ model: 'm', baseUrl: server.baseUrl });
    assert.equal(typeof planner.repair, 'function');
    for (const bad of [null, {}, { request: {}, previous: {}, errors: 'x' }]) {
      await assert.rejects(() => planner.repair(asRepairInput(bad)), (err) => codeOf(err) === API_SKILL_ERRORS.INPUT);
    }
    const request = { task: 'get an order', skillSchema: 'operon.apiskill.skill/v1', catalog: { operations: [] } };
    const previous = { schema: 'operon.apiskill.skill/v1', steps: [] };
    const errors = [{ stage: 'validate', code: 'E_API_SKILL_INPUT', message: 'bad step' }];
    const revised = await planner.repair(asRepairInput({ request, previous, errors }));
    assert.deepEqual(revised, { schema: 'operon.apiskill.skill/v1', steps: [2] });
    assert.equal(captured.length, 1);
    const body = JSON.parse(captured[0]!.messages[1]!.content);
    assert.deepEqual(body.repair, {
      reminder: API_SKILL_PLANNER_REPAIR_REMINDER,
      previous,
      errors,
    });

    const truncating = createOpenAICompatiblePlanner({
      model: 'm',
      baseUrl: server.baseUrl,
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ message: { content: '{"schema":' }, finish_reason: 'length' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    await assert.rejects(() => truncating.repair(asRepairInput({ request, previous, errors })), (err) => {
      assert.equal(codeOf(err), API_SKILL_ERRORS.PLANNER_RESPONSE);
      assert.match(messageOf(err), /not a JSON object \(finish_reason=length\)/);
      return true;
    });
  } finally {
    await server.close();
  }
});


test('HTTP planner cancels an unread response body on a non-2xx status', async () => {
  let cancelled = false;
  let pulls = 0;
  const planner = createOpenAICompatiblePlanner({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 0,
    fetchImpl: async () => ({
      status: 429,
      headers: new Headers(),
      body: new ReadableStream({
        pull(controller) { pulls += 1; controller.enqueue(new TextEncoder().encode('slow down')); },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }),
    }),
  });
  await assert.rejects(() => planner.propose(asProposeInput({ task: 't' })),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP && /HTTP 429/.test(messageOf(err)));
  assert.equal(cancelled, true);
  assert.equal(pulls, 0);
});

test('HTTP planner retries 429 and 5xx with injectable backoff before succeeding or failing', async () => {
  const sleeps: number[] = [];
  let attempt = 0;
  const planner = createOpenAICompatiblePlanner({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 2, baseDelayMs: 50, maxDelayMs: 1000,
    sleep: async (ms: number) => { sleeps.push(ms); }, random: () => 1,
    fetchImpl: async () => {
      attempt += 1;
      if (attempt === 1) return new Response('{}', { status: 429, headers: { 'retry-after': '1' } });
      if (attempt === 2) return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"schema":"ok"}' } }] }), { status: 200 });
    },
  });
  const proposal = await planner.propose(asProposeInput({ task: 't' }));
  assert.deepEqual(proposal, { schema: 'ok' });
  assert.deepEqual(sleeps, [1000, 150]);

  const exhausted = createOpenAICompatiblePlanner({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 1, baseDelayMs: 0, maxDelayMs: 10,
    sleep: async () => {},
    fetchImpl: async () => new Response('{}', { status: 500 }),
  });
  await assert.rejects(() => exhausted.propose(asProposeInput({ task: 't' })),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP
      && /planner endpoint returned HTTP 500 after 2 attempts/.test(messageOf(err)));

  const limited = createOpenAICompatiblePlanner({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 0, sleep: async () => {},
    fetchImpl: async () => new Response('{}', { status: 429 }),
  });
  await assert.rejects(() => limited.propose(asProposeInput({ task: 't' })),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP
      && /planner endpoint rate limited \(HTTP 429\)/.test(messageOf(err)));
});

test('HTTP planner validates retry options', () => {
  const base = { model: 'm', baseUrl: 'https://api.example.com' };
  for (const maxRetries of [-1, 1.5, '1']) {
    assert.throws(() => createOpenAICompatiblePlanner({ ...base, maxRetries }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createOpenAICompatiblePlanner({ ...base, baseDelayMs: -1 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createOpenAICompatiblePlanner({ ...base, maxDelayMs: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createOpenAICompatiblePlanner({ ...base, sleep: 'x' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createOpenAICompatiblePlanner({ ...base, random: 1 }), isCode(API_SKILL_ERRORS.INPUT));
});

test('HTTP planner fails fast on a 4xx, reports repeated network failures and uses the default sleep', async () => {
  const rejected = createOpenAICompatiblePlanner({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 4, sleep: async () => { throw new Error('no sleep'); },
    fetchImpl: async () => new Response('{}', { status: 403 }),
  });
  await assert.rejects(() => rejected.propose(asProposeInput({ task: 't' })),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP && /planner endpoint returned HTTP 403$/.test(messageOf(err)));

  const offline = createOpenAICompatiblePlanner({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 1, baseDelayMs: 0, maxDelayMs: 1,
    fetchImpl: async () => { throw new Error('reset'); },
  });
  await assert.rejects(() => offline.propose(asProposeInput({ task: 't' })),
    (err) => codeOf(err) === API_SKILL_ERRORS.PLANNER_HTTP
      && /planner request failed: Error: reset \(attempt 2\)/.test(messageOf(err)));

  let attempts = 0;
  const recovered = createOpenAICompatiblePlanner({
    model: 'm', baseUrl: 'https://api.example.com', maxRetries: 1, baseDelayMs: 0, maxDelayMs: 1,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return new Response('{}', { status: 429 });
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 });
    },
  });
  assert.deepEqual(await recovered.propose(asProposeInput({ task: 't' })), { ok: true });
});
