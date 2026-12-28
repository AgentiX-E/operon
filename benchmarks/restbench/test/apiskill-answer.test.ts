import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, ApiSkillError, createChatClient, ingestApiSkill } = __skills;
import type { CatalogHttpExecutor } from '../dist/index.js';
import {
  API_SKILL_ANSWER_SCHEMA, ANSWER_DEFAULTS,
  CATALOG_HTTP_EXECUTOR_DEFAULTS, RESTBENCH_ANSWER_PROMPT,
  createCatalogHttpExecutor, runRestBenchAnswerEpisode,
  evaluateRestBenchWithJudge,
} from '../dist/index.js';

type ErrorShape = { code?: string; message?: string };
const codeOf = (error: unknown): string | undefined => (error as ErrorShape).code;
const messageOf = (error: unknown): string => (error as { message: string }).message;
const isCode = (code: string) => (err: unknown): boolean =>
  err instanceof ApiSkillError && err.code === code;
const asOperationId = (value: unknown): string => value as string;
const asExecuteArgs = (value: unknown): Parameters<CatalogHttpExecutor['execute']>[1] =>
  value as Parameters<CatalogHttpExecutor['execute']>[1];

type TestHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

interface CapturedChatRequest {
  model?: unknown;
  max_tokens?: unknown;
  messages: Array<{ role: string; content: string }>;
  [key: string]: unknown;
}

type ChatScriptEntry = string | Record<string, unknown> | ((parsed: CapturedChatRequest) => unknown);

interface SeenRequest {
  method?: string | undefined;
  url?: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

const OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'Movies API' },
  servers: [{ url: 'https://api.example.com' }],
  paths: {
    '/movies': {
      get: {
        operationId: 'listMovies',
        summary: 'List movies',
        parameters: [{ name: 'query', in: 'query', required: false, schema: { type: 'string' } }],
        responses: { 200: { description: 'ok' } },
      },
      post: {
        operationId: 'createMovie',
        summary: 'Create a movie',
        responses: { 201: { description: 'created' } },
      },
    },
    '/movies/{movieId}': {
      get: {
        operationId: 'getMovie',
        summary: 'Get a movie',
        parameters: [{ name: 'movieId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'ok' } },
      },
    },
    '/ping': {
      head: { operationId: 'pingService', summary: 'Ping', responses: { 200: { description: 'ok' } } },
    },
  },
};

const CATALOG = ingestApiSkill({ openapi: [OPENAPI] });

async function serve(handler: TestHandler) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    squatter: handler,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function chatServer(script: ChatScriptEntry[], captured: CapturedChatRequest[]) {
  return serve(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as CapturedChatRequest;
    captured.push(parsed);
    const next = script.shift();
    if (next === undefined) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'script exhausted' }));
      return;
    }
    const content = typeof next === 'function' ? next(parsed) : next;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }));
  });
}

test('createCatalogHttpExecutor validates configuration and defaults', () => {
  assert.equal(ANSWER_DEFAULTS.maxSteps, 8);
  assert.equal(ANSWER_DEFAULTS.maxObservationChars, 4000);
  assert.equal(CATALOG_HTTP_EXECUTOR_DEFAULTS.timeoutMs, 15000);
  assert.equal(CATALOG_HTTP_EXECUTOR_DEFAULTS.maxResponseBytes, 65536);
  assert.match(RESTBENCH_ANSWER_PROMPT, /JSON object only/);
  assert.match(RESTBENCH_ANSWER_PROMPT, /"action":"answer"/);

  const base = { catalog: CATALOG, baseUrl: 'https://api.example.com' };
  for (const options of [null, [], 'x']) {
    assert.throws(() => createCatalogHttpExecutor(options), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const catalog of [undefined, null, 'x', {}, { operations: 'x' }]) {
    assert.throws(() => createCatalogHttpExecutor({ ...base, catalog }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const baseUrl of [undefined, '', '   ', 5, 'not a url', 'ftp://api.example.com']) {
    assert.throws(() => createCatalogHttpExecutor({ ...base, baseUrl }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const headers of [null, [], { '': 'x' }, { 'X-A': 5 }, { 'X-A': 'v\n1' }]) {
    assert.throws(() => createCatalogHttpExecutor({ ...base, headers }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const timeoutMs of [0, 1.5, '10']) {
    assert.throws(() => createCatalogHttpExecutor({ ...base, timeoutMs }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const maxResponseBytes of [0, 1.5]) {
    assert.throws(() => createCatalogHttpExecutor({ ...base, maxResponseBytes }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const defaultQuery of ['x', [], { '': '1' }, { a: {} }, { a: Number.NaN }]) {
    assert.throws(() => createCatalogHttpExecutor({ ...base, defaultQuery }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createCatalogHttpExecutor({ ...base, fetchImpl: null }), isCode(API_SKILL_ERRORS.INPUT));

  const executor = createCatalogHttpExecutor({
    ...base, headers: { 'X-Static': 'yes' }, defaultQuery: { api_key: 'k', page: 1 },
  });
  assert.equal(Object.isFrozen(executor), true);
  assert.equal(typeof executor.execute, 'function');
  assert.equal('headers' in executor, false);
});

test('executor validates calls before touching the network', async () => {
  let calls = 0;
  const executor = createCatalogHttpExecutor({
    catalog: CATALOG,
    baseUrl: 'https://api.example.com',
    fetchImpl: async () => { calls += 1; return new Response('{}', { status: 200 }); },
  });
  const needs = async (operationId: unknown, args: unknown, pattern: RegExp) => {
    await assert.rejects(() => executor.execute(asOperationId(operationId), asExecuteArgs(args)), (err) => {
      assert.equal(codeOf(err), API_SKILL_ERRORS.INPUT);
      assert.match(messageOf(err), pattern);
      return true;
    });
  };
  await needs(undefined, {}, /needs an operationId/);
  await needs(5, {}, /needs an operationId/);
  await needs('', {}, /needs an operationId/);
  await needs('missing', {}, /unknown operationId missing/);
  await needs('getMovie', 'x', /arguments must be an object/);
  await needs('getMovie', { params: {} }, /unsupported argument section params/);
  await needs('getMovie', { path: 'x' }, /path arguments must be an object/);
  await needs('getMovie', { path: {} }, /missing path parameter movieId/);
  await needs('getMovie', { path: { movieId: {} } }, /path parameter movieId must be/);
  await needs('getMovie', { path: { movieId: 'm1', extra: 'x' } }, /unknown path parameter extra/);
  await needs('getMovie', { path: { movieId: 'm1' }, query: 'x' }, /query arguments must be an object/);
  await needs('getMovie', { path: { movieId: 'm1' }, query: { '': 'x' } }, /query arguments names/);
  await needs('getMovie', { path: { movieId: 'm1' }, query: { q: {} } }, /query arguments value q/);
  await needs('getMovie', { path: { movieId: 'm1' }, body: {} }, /GET call cannot carry a body/);
  await needs('pingService', { body: {} }, /HEAD call cannot carry a body/);
  await needs('createMovie', { body: () => {} }, /JSON-serializable/);
  const circular: { self?: unknown } = {};
  circular.self = circular;
  await needs('createMovie', { body: circular }, /JSON-serializable/);
  assert.equal(calls, 0);

  const headOnly = createCatalogHttpExecutor({
    catalog: { operations: [{ operationId: 'ping', method: 'HEAD', pathTemplate: '/ping' }] },
    baseUrl: 'https://api.example.com', fetchImpl: async () => new Response(null, { status: 200 }),
  });
  const pinged = await headOnly.execute('ping');
  assert.deepEqual(pinged, { ok: true, status: 200, body: null });

  const broken = createCatalogHttpExecutor({
    catalog: {
      operations: [
        null,
        { operationId: '' },
        { operationId: 'noMethod', method: 5, pathTemplate: '/x' },
        { operationId: 'badTemplate', method: 'GET', pathTemplate: 7 },
        { operationId: 'relative', method: 'GET', pathTemplate: 'x' },
      ],
    },
    baseUrl: 'https://api.example.com', fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  await assert.rejects(() => broken.execute('noMethod'), /needs a method and a path template/);
  await assert.rejects(() => broken.execute('badTemplate'), /needs a method and a path template/);
  await assert.rejects(() => broken.execute('relative'), /needs a method and a path template/);
});

test('executor performs real HTTP calls and returns bounded observations', async () => {
  const seen: SeenRequest[] = [];
  const server = await serve(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: text });
    const pathname = req.url!.split('?')[0];
    if (pathname === '/prefix/movies/a%20b%2Fc') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'a b/c', title: 'Found' }));
      return;
    }
    if (pathname === '/prefix/movies' && req.method === 'POST') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: text === '' ? null : JSON.parse(text), type: req.headers['content-type'] }));
      return;
    }
    if (pathname === '/prefix/movies/missing') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    if (pathname === '/prefix/movies/plain') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('plain text body');
      return;
    }
    if (pathname === '/prefix/movies/empty') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end();
      return;
    }
    if (pathname === '/prefix/movies/large') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(200));
      return;
    }
    if (pathname === '/prefix/ping') {
      res.writeHead(200, {});
      res.end();
      return;
    }
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ unmatched: req.url }));
  });
  try {
    const executor = createCatalogHttpExecutor({
      catalog: CATALOG,
      baseUrl: `${server.baseUrl}/prefix/`,
      headers: { 'X-Static': 'yes' },
      defaultQuery: { api_key: 'k&1', page: 1 },
      fetchImpl: (url: string, init?: RequestInit) => fetch(url, init),
    });

    const found = await executor.execute('getMovie', {
      path: { movieId: 'a b/c' }, query: { query: 'star wars', flag: true, page: 2 },
    });
    assert.deepEqual(found, { ok: true, status: 200, body: { id: 'a b/c', title: 'Found' } });
    assert.equal(seen.at(-1)!.method, 'GET');
    assert.equal(seen.at(-1)!.url, '/prefix/movies/a%20b%2Fc?api_key=k%261&page=2&query=star+wars&flag=true');
    assert.equal(seen.at(-1)!.headers['x-static'], 'yes');
    assert.equal(seen.at(-1)!.headers['content-type'], undefined);

    const created = await executor.execute('createMovie', {
      body: { title: 'New' },
    });
    assert.deepEqual(created, { ok: true, status: 201, body: { received: { title: 'New' }, type: 'application/json' } });
    assert.equal(seen.at(-1)!.method, 'POST');
    assert.equal(seen.at(-1)!.url, '/prefix/movies?api_key=k%261&page=1');
    assert.equal(seen.at(-1)!.body, '{"title":"New"}');

    const customType = createCatalogHttpExecutor({
      catalog: CATALOG,
      baseUrl: `${server.baseUrl}/prefix`,
      headers: { 'Content-Type': 'application/vnd.api+json' },
      fetchImpl: (url: string, init?: RequestInit) => fetch(url, init),
    });
    const typed = await customType.execute('createMovie', { body: [1, 2] });
    assert.deepEqual(typed.body, { received: [1, 2], type: 'application/vnd.api+json' });

    const missing = await executor.execute('getMovie', { path: { movieId: 'missing' } });
    assert.deepEqual(missing, { ok: false, status: 404, body: { error: 'not found' } });

    const plain = await executor.execute('getMovie', { path: { movieId: 'plain' } });
    assert.deepEqual(plain, { ok: true, status: 200, body: 'plain text body' });

    const empty = await executor.execute('getMovie', { path: { movieId: 'empty' } });
    assert.deepEqual(empty, { ok: true, status: 200, body: null });

    const ping = await executor.execute('pingService');
    assert.deepEqual(ping, { ok: true, status: 200, body: null });
    assert.equal(seen.at(-1)!.method, 'HEAD');

    const bounded = createCatalogHttpExecutor({
      catalog: CATALOG,
      baseUrl: `${server.baseUrl}/prefix`,
      maxResponseBytes: 32,
      timeoutMs: 500,
    });
    const large = await bounded.execute('getMovie', { path: { movieId: 'large' } });
    assert.deepEqual(large, { ok: true, status: 200, body: 'x'.repeat(32), truncated: true });
  } finally {
    await server.close();
  }
});

test('executor maps timeouts and transport failures without leaking the URL', async () => {
  const slow = await serve((_req, res) => {
    const timer = setTimeout(() => {
      if (!res.writableEnded) res.end('{}');
    }, 400);
    res.on('close', () => clearTimeout(timer));
  });
  const stalledBody = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
    res.write('{"partial":');
  });
  const brokenBody = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
    res.write('{"partial":');
    setTimeout(() => res.destroy(), 20);
  });
  try {
    const timeoutExecutor = createCatalogHttpExecutor({
      catalog: CATALOG,
      baseUrl: slow.baseUrl,
      defaultQuery: { api_key: 'secret-key-1' },
      timeoutMs: 40,
    });
    await assert.rejects(() => timeoutExecutor.execute('listMovies'), (err) => {
      assert.equal(err instanceof ApiSkillError, true);
      assert.equal(codeOf(err), API_SKILL_ERRORS.EGRESS_TIMEOUT);
      assert.match(messageOf(err), /timed out after 40ms/);
      assert.equal(messageOf(err).includes('secret-key-1'), false);
      assert.equal(messageOf(err).includes('127.0.0.1'), false);
      return true;
    });

    const stalled = createCatalogHttpExecutor({
      catalog: CATALOG,
      baseUrl: stalledBody.baseUrl,
      timeoutMs: 40,
    });
    await assert.rejects(() => stalled.execute('listMovies'), (err) => {
      assert.equal(codeOf(err), API_SKILL_ERRORS.EGRESS_TIMEOUT);
      return true;
    });

    const cutBody = createCatalogHttpExecutor({
      catalog: CATALOG,
      baseUrl: brokenBody.baseUrl,
      timeoutMs: 5000,
    });
    await assert.rejects(() => cutBody.execute('listMovies'), (err) => {
      assert.equal(codeOf(err), API_SKILL_ERRORS.EGRESS_TRANSPORT);
      assert.match(messageOf(err), /transport failed/);
      return true;
    });

    const closedPort = await serve(() => {});
    const deadBase = closedPort.baseUrl;
    await closedPort.close();
    const refused = createCatalogHttpExecutor({
      catalog: CATALOG, baseUrl: deadBase, timeoutMs: 5000,
    });
    await assert.rejects(() => refused.execute('listMovies'), (err) => {
      assert.equal(codeOf(err), API_SKILL_ERRORS.EGRESS_TRANSPORT);
      return true;
    });
  } finally {
    await slow.close();
    await stalledBody.close();
    await brokenBody.close();
  }
});

test('runRestBenchAnswerEpisode validates its inputs', async () => {
  const client = createChatClient({ model: 'm', baseUrl: 'http://127.0.0.1:1' });
  const base = { client, catalog: CATALOG, task: { id: 't1', instruction: 'find a movie' }, execute: async () => ({}) };
  for (const options of [null, [], 'x']) {
    await assert.rejects(() => runRestBenchAnswerEpisode(options), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const badClient of [null, {}, { chat: 'x' }]) {
    await assert.rejects(() => runRestBenchAnswerEpisode({ ...base, client: badClient }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const badCatalog of [null, {}, { operations: 'x' }]) {
    await assert.rejects(() => runRestBenchAnswerEpisode({ ...base, catalog: badCatalog }), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const badTask of [null, {}, { instruction: '   ' }, { instruction: 5 }]) {
    await assert.rejects(() => runRestBenchAnswerEpisode({ ...base, task: badTask }), isCode(API_SKILL_ERRORS.INPUT));
  }
  await assert.rejects(() => runRestBenchAnswerEpisode({ ...base, execute: 'x' }), isCode(API_SKILL_ERRORS.INPUT));
  for (const bad of [{ maxSteps: 0 }, { maxSteps: 1.5 }, { maxObservationChars: 0 }, { maxTokens: 0 }]) {
    await assert.rejects(() => runRestBenchAnswerEpisode({ ...base, ...bad }), isCode(API_SKILL_ERRORS.INPUT));
  }
});

test('episode answers directly and carries the instruction, catalog and step budget', async () => {
  const captured: CapturedChatRequest[] = [];
  const server = await chatServer([
    '{"action":"answer","answer":42}',
    { action: 'call', operationId: 'getMovie', arguments: { path: { movieId: 'x' } } },
    '{"action":"answer","answer":["a","b"]}',
    '{"action":"answer","answer":"third"}',
  ], captured);
  try {
    const client = createChatClient({ model: 'm', baseUrl: server.baseUrl });
    const first = await runRestBenchAnswerEpisode({
      client, catalog: CATALOG, task: { id: 't1', instruction: 'how many movies' }, execute: async () => ({}),
      maxSteps: 3, maxTokens: 120,
    });
    assert.equal(first.schema, API_SKILL_ANSWER_SCHEMA);
    assert.equal(first.taskId, 't1');
    assert.equal(first.answered, true);
    assert.equal(first.answer, 42);
    assert.equal(first.stopReason, 'answer');
    assert.deepEqual(first.steps, [{ step: 1, action: 'answer' }]);
    assert.equal(first.modelCalls, 1);
    assert.equal(first.toolCalls, 0);
    assert.equal(first.toolErrors, 0);
    assert.equal(first.invalidActions, 0);
    assert.equal(Object.isFrozen(first), true);

    const sent = captured[0]!;
    assert.equal(sent.model, 'm');
    assert.equal(sent.max_tokens, 120);
    assert.equal(sent.messages[0]!.role, 'system');
    assert.equal(sent.messages[0]!.content, RESTBENCH_ANSWER_PROMPT);
    const content = JSON.parse(sent.messages[1]!.content) as {
      instruction: unknown;
      maxSteps: unknown;
      catalog: { operations: Array<{ operationId: string }> };
    };
    assert.equal(content.instruction, 'how many movies');
    assert.equal(content.maxSteps, 3);
    assert.deepEqual(content.catalog.operations.map((op) => op.operationId).sort(),
      ['createMovie', 'getMovie', 'listMovies', 'pingService']);

    const second = await runRestBenchAnswerEpisode({
      client, catalog: CATALOG, task: { instruction: 'no id task' }, execute: async () => ({ ok: true, status: 200, body: {} }),
    });
    assert.equal(second.taskId, null);
    assert.deepEqual(second.answer, ['a', 'b']);
    assert.equal(second.toolCalls, 1);
    assert.equal(captured[2]!.messages[2]!.role, 'assistant');
    assert.equal(captured[2]!.messages[2]!.content,
      JSON.stringify({ action: 'call', operationId: 'getMovie', arguments: { path: { movieId: 'x' } } }));

    const third = await runRestBenchAnswerEpisode({
      client, catalog: CATALOG, task: { id: 7, instruction: 'numeric id' }, execute: async () => ({}),
    });
    assert.equal(third.taskId, '7');
    assert.equal(third.answer, 'third');
  } finally {
    await server.close();
  }
});

test('episode executes catalog calls, feeds bounded observations back and stops at the budget', async () => {
  const captured: CapturedChatRequest[] = [];
  const server = await chatServer([
    '{"action":"call","operationId":"getMovie","arguments":{"path":{"movieId":"m1"}}}',
    '{"action":"answer","answer":{"title":"Found"}}',
    '{"action":"call","operationId":"listMovies"}',
    '{"action":"answer","answer":"done"}',
    '{"action":"call","operationId":"getMovie","arguments":{"path":{"movieId":"m2"}}}',
  ], captured);
  try {
    const client = createChatClient({ model: 'm', baseUrl: server.baseUrl });
    const calls: Array<{ operationId: string; args: Record<string, unknown> }> = [];
    const first = await runRestBenchAnswerEpisode({
      client,
      catalog: CATALOG,
      task: { id: 't1', instruction: 'get movie m1' },
      execute: async (operationId: string, args: Record<string, unknown>) => {
        calls.push({ operationId, args });
        return { ok: true, status: 200, body: { id: 'm1', title: 'Found' } };
      },
    });
    assert.deepEqual(calls, [{ operationId: 'getMovie', args: { path: { movieId: 'm1' } } }]);
    assert.equal(first.answered, true);
    assert.deepEqual(first.answer, { title: 'Found' });
    assert.equal(first.modelCalls, 2);
    assert.equal(first.toolCalls, 1);
    assert.deepEqual(first.steps, [
      { step: 1, action: 'call', operationId: 'getMovie', errorCode: null },
      { step: 2, action: 'answer' },
    ]);
    const secondRequest = captured[1]!.messages;
    assert.deepEqual(secondRequest.map((message) => message.role),
      ['system', 'user', 'assistant', 'user']);
    assert.deepEqual(JSON.parse(secondRequest[3]!.content), {
      step: 1,
      observation: { ok: true, status: 200, body: { id: 'm1', title: 'Found' } },
    });

    const undefinedObs = await runRestBenchAnswerEpisode({
      client, catalog: CATALOG, task: { instruction: 'no args call' }, execute: async (_id: string, args: Record<string, unknown>) => {
        assert.deepEqual(args, {});
        return undefined;
      },
    });
    assert.equal(undefinedObs.answered, true);
    assert.deepEqual(JSON.parse(captured[3]!.messages.at(-1)!.content), { step: 1, observation: null });

    const exhausted = await runRestBenchAnswerEpisode({
      client, catalog: CATALOG, task: { id: 't3', instruction: 'never answers' }, execute: async () => ({}),
      maxSteps: 1,
    });
    assert.equal(exhausted.answered, false);
    assert.equal(exhausted.answer, null);
    assert.equal(exhausted.stopReason, 'max-steps');
    assert.equal(exhausted.modelCalls, 1);
    assert.equal(captured.length, 5);
  } finally {
    await server.close();
  }
});

test('episode records tool errors, invalid actions and truncated observations without aborting', async () => {
  const captured: CapturedChatRequest[] = [];
  const script = [
    '{"action":"call","operationId":"getMovie","arguments":{}}',
    '{"action":"call","operationId":"getMovie","arguments":{}}',
    '{"action":"call","operationId":"getMovie","arguments":{}}',
    'not json at all',
    '{"action":"call","operationId":"nope","arguments":{}}',
    '{"action":"call","operationId":"getMovie","arguments":"x"}',
    '{"action":"call","operationId":5}',
    '{"action":"answer"}',
    '{"action":"dance"}',
    '{"action":"call","operationId":"getMovie","arguments":{}}',
    '{"action":"answer","answer":null}',
  ];
  const server = await chatServer(script, captured);
  const modes = ['coded', 'string', 'null'];
  try {
    const client = createChatClient({ model: 'm', baseUrl: server.baseUrl });
    const episode = await runRestBenchAnswerEpisode({
      client,
      catalog: CATALOG,
      task: { id: 't1', instruction: 'mixed failures' },
      maxSteps: 11,
      maxObservationChars: 120,
      execute: async (operationId: string) => {
        assert.equal(operationId, 'getMovie');
        const mode = modes.shift() ?? 'large';
        if (mode === 'coded') throw new ApiSkillError(API_SKILL_ERRORS.EGRESS_TRANSPORT, 'transport down');
        if (mode === 'string') throw 'plain failure';
        if (mode === 'null') throw null;
        return { ok: true, status: 200, body: 'x'.repeat(200) };
      },
    });
    assert.equal(episode.answered, true);
    assert.equal(episode.answer, null);
    assert.equal(episode.modelCalls, 11);
    assert.equal(episode.toolCalls, 4);
    assert.equal(episode.toolErrors, 3);
    assert.equal(episode.invalidActions, 6);
    assert.deepEqual(episode.steps.map((step) => step.action), [
      'call', 'call', 'call', 'invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'call', 'answer',
    ]);
    assert.equal(episode.steps[0]!.errorCode, API_SKILL_ERRORS.EGRESS_TRANSPORT);
    assert.equal(episode.steps[1]!.errorCode, API_SKILL_ERRORS.INPUT);
    assert.equal(episode.steps[2]!.errorCode, API_SKILL_ERRORS.INPUT);
    assert.equal(episode.steps[9]!.errorCode, null);

    const observationTexts = captured.map((call) => call.messages.at(-1)!.content);
    const expectedError = (step: number, code: string, message: string) => JSON.stringify({ step, error: { code, message } });
    assert.equal(observationTexts[1]!, expectedError(1, API_SKILL_ERRORS.EGRESS_TRANSPORT, 'transport down'));
    assert.equal(observationTexts[2]!, expectedError(2, API_SKILL_ERRORS.INPUT, 'plain failure'));
    assert.equal(observationTexts[3]!, expectedError(3, API_SKILL_ERRORS.INPUT, 'null'));
    assert.equal(JSON.parse(observationTexts[4]!).error, 'reply with one JSON object: either {"action":"call","operationId":"..."} or {"action":"answer","answer":...}');
    assert.ok(JSON.parse(observationTexts[5]!).error.includes('unknown operationId'));
    assert.equal(JSON.parse(observationTexts[6]!).error, 'arguments must be an object');
    assert.ok(JSON.parse(observationTexts[7]!).error.includes('unknown operationId'));
    assert.ok(JSON.parse(observationTexts[8]!).error.includes('reply with one JSON object'));
    assert.ok(JSON.parse(observationTexts[9]!).error.includes('reply with one JSON object'));
    const truncated = JSON.parse(observationTexts[10]!);
    assert.equal(truncated.step, 10);
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.observation.length, 120);
    assert.ok(truncated.observation.startsWith('{"ok":true'));
  } finally {
    await server.close();
  }
});

test('episode turns non-serializable observations into error observations', async () => {
  const captured: CapturedChatRequest[] = [];
  const server = await chatServer([
    '{"action":"call","operationId":"getMovie","arguments":{}}',
    '{"action":"answer","answer":"after circular"}',
    '{"action":"call","operationId":"getMovie","arguments":{}}',
    '{"action":"answer","answer":"after function"}',
  ], captured);
  try {
    const client = createChatClient({ model: 'm', baseUrl: server.baseUrl });
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const first = await runRestBenchAnswerEpisode({
      client, catalog: CATALOG, task: { instruction: 'circular' }, maxSteps: 2,
      execute: async () => circular,
    });
    assert.equal(first.answered, true);
    assert.equal(first.answer, 'after circular');
    assert.equal(first.toolCalls, 1);
    assert.equal(first.toolErrors, 0);
    assert.deepEqual(JSON.parse(captured[1]!.messages.at(-1)!.content), {
      step: 1,
      error: { code: API_SKILL_ERRORS.INPUT, message: 'observation is not JSON-serializable' },
    });

    const second = await runRestBenchAnswerEpisode({
      client, catalog: CATALOG, task: { instruction: 'function' }, maxSteps: 2,
      execute: async () => () => 1,
    });
    assert.equal(second.answered, true);
    assert.equal(second.answer, 'after function');
    assert.deepEqual(JSON.parse(captured[3]!.messages.at(-1)!.content), {
      step: 1,
      error: { code: API_SKILL_ERRORS.INPUT, message: 'observation is not JSON-serializable' },
    });
  } finally {
    await server.close();
  }
});

test('episode propagates chat budget exhaustion from the client', async () => {
  const captured: CapturedChatRequest[] = [];
  const server = await chatServer([
    '{"action":"call","operationId":"getMovie","arguments":{}}',
    '{"action":"answer","answer":1}',
  ], captured);
  try {
    const client = createChatClient({ model: 'm', baseUrl: server.baseUrl, maxRequests: 1, maxTotalTokens: 1000 });
    await assert.rejects(() => runRestBenchAnswerEpisode({
      client, catalog: CATALOG, task: { id: 't1', instruction: 'budget' }, execute: async () => ({}),
    }), (err) => {
      assert.equal(codeOf(err), API_SKILL_ERRORS.BUDGET);
      return true;
    });
    assert.equal(captured.length, 1);
    assert.equal(client.stats().requests, 1);
  } finally {
    await server.close();
  }
});

test('answer episodes compose with the answer-mode judge end to end', async () => {
  const captured: CapturedChatRequest[] = [];
  const responses = [
    '{"action":"call","operationId":"listMovies","arguments":{"query":{"query":"trending"}}}',
    '{"action":"answer","answer":"3 trending movies"}',
    '{"action":"answer","answer":"unknown"}',
    '{"verdict":"correct","reason":"matches observed list"}',
    '{"verdict":"incorrect","reason":"not grounded"}',
  ];
  const server = await serve(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    captured.push(parsed);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: responses.shift() }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }));
  });
  try {
    const client = createChatClient({ model: 'm', baseUrl: server.baseUrl, maxRequests: 10, maxTotalTokens: 5000 });
    const tasks = [
      { id: 'tr1', instruction: 'Which movies are trending?', solution: ['GET /movies'] },
      { id: 'tr2', instruction: 'Who acted in the top movie?', solution: ['GET /movies', 'GET /credits'] },
    ];
    const predictions: Record<string, unknown> = {};
    for (const task of tasks) {
      const episode = await runRestBenchAnswerEpisode({
        client,
        catalog: CATALOG,
        task,
        maxSteps: 3,
        execute: async (operationId: string, args: Record<string, unknown>) => {
          assert.equal(operationId, 'listMovies');
          assert.deepEqual(args, { query: { query: 'trending' } });
          return { ok: true, status: 200, body: { results: [{ id: '1' }, { id: '2' }, { id: '3' }] } };
        },
      });
      if (episode.answered) predictions[task.id] = episode.answer;
    }
    assert.deepEqual(predictions, { tr1: '3 trending movies', tr2: 'unknown' });
    const report = await evaluateRestBenchWithJudge({
      chat: client, tasks, predictions, mode: 'answer',
    });
    assert.equal(report.mode, 'answer');
    assert.equal(report.total, 2);
    assert.equal(report.judged, 2);
    assert.equal(report.correct, 1);
    assert.equal(report.rate, 0.5);
    assert.equal(captured.length, 5);
    assert.deepEqual(JSON.parse(captured[3]!.messages[1]!.content), {
      instruction: tasks[0]!.instruction, finalAnswer: '3 trending movies',
    });
    assert.equal(client.stats().requests, 5);
  } finally {
    await server.close();
  }
});
