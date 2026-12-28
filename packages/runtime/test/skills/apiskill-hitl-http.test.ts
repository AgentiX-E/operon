import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, HITL_HTTP_DEFAULTS, createHitlHttpClient, HitlHttpError,
} from '../../dist/skills/index.js';
import type { HitlHttpEvent } from '../../dist/skills/index.js';

type ErrorShape = {
  code?: string;
  message: string;
  details: { status?: number; code?: string | null; cause?: string };
};
const errorOf = (err: unknown): ErrorShape => err as ErrorShape;
const isCode = (code: string) => (err: unknown): boolean => errorOf(err).code === code;

type TestFetchInit = {
  method?: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
};

type FakeTask = { id: string; kind: string; status: string; revision: number };

async function hitlServer() {
  const tasks = new Map<string, FakeTask>([
    ['hitl_0001', { id: 'hitl_0001', kind: 'release', status: 'open', revision: 1 }],
    ['hitl_0002', { id: 'hitl_0002', kind: 'ask', status: 'open', revision: 1 }],
  ]);
  const queries: string[] = [];
  const answerHeaders: IncomingHttpHeaders[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url as string, 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter(Boolean);
    queries.push(url.pathname + url.search);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const readBody = async (): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      return chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    };
    if (url.pathname === '/sse/split') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': comment line\r\n');
      res.write('id: 7\r\nevent: state_snapshot\r\ndata: {"a":');
      setTimeout(() => {
        res.write('1}\r\n\r\n');
        res.write('unknown: ignored\nevent: message\ndata: {"b":2}\n\n');
        res.end('id:\ndata: {"c":3}\n\n');
      }, 10);
      return;
    }
    if (url.pathname === '/sse/bad') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('id: 1\ndata: not-json\n\n');
      return;
    }
    if (url.pathname === '/sse/huge') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`id: 1\ndata: "${'x'.repeat(64)}"\n\n`);
      return;
    }
    if (url.pathname === '/sse/not-stream') {
      json(200, { ok: true });
      return;
    }
    if (url.pathname === '/sse/empty-frame') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('id: 1\n\nevent\n\nid: 2\ndata: {"ok":1}\n\n');
      return;
    }
    if (url.pathname === '/sse/no-newline') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('id: 1\ndata: {"eof":1}');
      return;
    }
    if (url.pathname === '/sse/no-newline-cr') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('id: 1\ndata: {"eof":1}\r');
      return;
    }
    if (url.pathname === '/sse/error-stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"a":1}\n\n');
      setTimeout(() => res.destroy(), 10);
      return;
    }
    if (url.pathname === '/sse/never') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('id: 1\ndata: {"a":1}\n\n');
      return;
    }
    if (parts[0] === 'hitl' && parts[1] === 'tasks') {
      const taskId = parts[2] as string;
      if (req.method === 'GET' && parts.length === 2) {
        const list = [...tasks.values()].filter((t) => (!url.searchParams.get('status') || t.status === url.searchParams.get('status'))
          && (!url.searchParams.get('kind') || t.kind === url.searchParams.get('kind')));
        json(200, { tasks: list });
        return;
      }
      if (req.method === 'GET' && parts.length === 3) {
        const task = tasks.get(taskId);
        if (!task) { json(404, { code: 'E_HITL_TASK_UNKNOWN' }); return; }
        json(200, { task });
        return;
      }
      if (req.method === 'POST' && parts[3] === 'answers') {
        answerHeaders.push(req.headers);
        const body = await readBody();
        if (body.revision !== 1) { json(409, { code: 'E_HITL_REVISION_CONFLICT' }); return; }
        tasks.get(taskId)!.status = 'resolved';
        json(201, { accepted: true, duplicate: false });
        return;
      }
      if (req.method === 'POST' && parts[3] === 'cancel') {
        await readBody();
        tasks.get(taskId)!.status = 'cancelled';
        json(200, { task: { ...tasks.get(taskId)!, status: 'cancelled' } });
        return;
      }
      if (req.method === 'GET' && parts[3] === 'events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('id: 1\nevent: STATE_SNAPSHOT\ndata: {"snapshot":{}}\n\n');
        if (url.pathname.endsWith('/hitl_0002/events')) {
          res.write('id: 2\nevent: STATE_DELTA\ndata: {"b":2}\n\n');
          res.end('id: 3\nevent: RUN_FINISHED\ndata: {"done":true}\n\n');
          return;
        }
        if (tasks.get(taskId)!.status !== 'open') {
          res.end();
          return;
        }
        return;
      }
    }
    json(404, { code: 'E_HITL_ROUTE_NOT_FOUND' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    queries,
    answerHeaders,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

test('HITL_HTTP validates configuration and base URL', () => {
  assert.equal(HITL_HTTP_DEFAULTS.timeoutMs, 30000);
  assert.equal(HITL_HTTP_DEFAULTS.maxEventBytes, 1048576);
  assert.equal(HITL_HTTP_DEFAULTS.maxResponseBytes, 1048576);
  for (const value of [null, [], 'x']) {
    assert.throws(() => createHitlHttpClient(value), isCode(API_SKILL_ERRORS.INPUT));
  }
  for (const baseUrl of [undefined, '', 'not a url', 'ftp://example.com', 'http://u:p@example.com',
    'http://example.com?x=1', 'http://example.com#f']) {
    assert.throws(() => createHitlHttpClient({ baseUrl }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createHitlHttpClient({ baseUrl: 'http://example.com', fetchImpl: 5 }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createHitlHttpClient({ baseUrl: 'http://example.com', timeoutMs: 0 }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createHitlHttpClient({ baseUrl: 'http://example.com', maxEventBytes: 1.5 }),
    isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createHitlHttpClient({ baseUrl: 'http://example.com', maxResponseBytes: 1.5 }),
    isCode(API_SKILL_ERRORS.INPUT));
  const client = createHitlHttpClient({ baseUrl: 'http://example.com/', fetchImpl: globalThis.fetch });
  assert.equal(client.baseUrl, 'http://example.com');
});

test('HITL_HTTP lists, reads, answers and cancels tasks with typed failures', async () => {
  const server = await hitlServer();
  try {
    const client = createHitlHttpClient({ baseUrl: server.baseUrl, timeoutMs: 2000 });
    const listed = await client.list({ status: 'open', kind: 'release' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.id, 'hitl_0001');
    assert.equal(Object.isFrozen(listed), true);
    assert.equal(server.queries.at(-1), '/hitl/tasks?status=open&kind=release');
    await client.list();
    assert.equal(server.queries.at(-1), '/hitl/tasks');
    for (const query of [null, 'x']) {
      await assert.rejects(() => client.list(query as unknown as Parameters<typeof client.list>[0]), isCode(API_SKILL_ERRORS.INPUT));
    }
    for (const query of [{ status: '' }, { kind: 5 }]) {
      await assert.rejects(() => client.list(query as unknown as Parameters<typeof client.list>[0]), isCode(API_SKILL_ERRORS.INPUT));
    }

    const task = await client.get('hitl_0001');
    assert.equal(task.id, 'hitl_0001');
    assert.equal(Object.isFrozen(task), true);
    await assert.rejects(() => client.get('missing'), (err) => err instanceof HitlHttpError
      && err.code === API_SKILL_ERRORS.HITL_HTTP && err.details.status === 404
      && err.details.code === 'E_HITL_TASK_UNKNOWN');
    for (const taskId of ['', '   ', 5]) {
      await assert.rejects(() => client.get(taskId as unknown as string), isCode(API_SKILL_ERRORS.INPUT));
    }

    const answered = await client.answer('hitl_0001', { revision: 1, verdict: 'approve' });
    assert.deepEqual(answered, { accepted: true, duplicate: false });
    assert.equal(server.answerHeaders[0]!['content-type'], 'application/json');
    assert.deepEqual(server.answerHeaders[0]!.accept, 'application/json');
    await assert.rejects(() => client.answer('hitl_0001', { revision: 2, verdict: 'approve' }),
      (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP && errorOf(err).details.status === 409
        && errorOf(err).details.code === 'E_HITL_REVISION_CONFLICT');
    await assert.rejects(() => client.answer('hitl_0001', null as unknown as Record<string, unknown>), isCode(API_SKILL_ERRORS.INPUT));
    const cancelled = await client.cancel('hitl_0001', { reason: 'done' }) as { task: { status: string } };
    assert.equal(cancelled.task.status, 'cancelled');
    await assert.rejects(() => client.cancel('hitl_0001', [] as unknown as Record<string, unknown>), isCode(API_SKILL_ERRORS.INPUT));

    // A list response without a tasks array is a protocol failure.
    const missingTasks = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async () => new Response('{"tasks":{}}', { status: 200 }),
    });
    await assert.rejects(() => missingTasks.list(), isCode(API_SKILL_ERRORS.HITL_RESPONSE));

    // Responses with the wrong JSON shape are typed as protocol failures.
    for (const [fetchImpl, code] of [
      [async () => new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }),
        API_SKILL_ERRORS.HITL_RESPONSE],
      [async () => new Response('[1,2]', { status: 200 }), API_SKILL_ERRORS.HITL_RESPONSE],
      [async () => new Response('{"nope":true}', { status: 200 }), API_SKILL_ERRORS.HITL_RESPONSE],
    ] as Array<[() => Promise<Response>, string]>) {
      const bad = createHitlHttpClient({ baseUrl: server.baseUrl, fetchImpl });
      await assert.rejects(() => bad.get('hitl_0001'), isCode(code));
    }
  } finally {
    await server.close();
  }
});

test('HITL_HTTP maps transport failures, timeouts and error bodies', async () => {
  const server = await hitlServer();
  const base = server.baseUrl;
  try {
    const rejectOnAbort = createHitlHttpClient({
      baseUrl: base,
      timeoutMs: 10,
      fetchImpl: (_url: string | URL, init: RequestInit & { signal: AbortSignal }) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    });
    await assert.rejects(() => rejectOnAbort.list(), (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP
      && errorOf(err).details.cause === 'timeout' && /timed out/.test(errorOf(err).message));
    const noFetch = createHitlHttpClient({
      baseUrl: base,
      fetchImpl: async () => { throw new Error('down'); },
    });
    await assert.rejects(() => noFetch.get('hitl_0001'), (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP
      && errorOf(err).details.cause === 'transport');
    const plainError = createHitlHttpClient({ baseUrl: base, fetchImpl: async () => { throw 'raw'; } });
    await assert.rejects(() => plainError.get('hitl_0001'), (err) => errorOf(err).details.cause === 'transport');
    const custom = createHitlHttpClient({
      baseUrl: base,
      fetchImpl: async () => new Response('boom', { status: 500 }),
    });
    await assert.rejects(() => custom.get('hitl_0001'), (err) => errorOf(err).details.status === 500
      && errorOf(err).details.code === null);
  } finally {
    await server.close();
  }
  const { port } = new URL(base);
  const refused = createHitlHttpClient({ baseUrl: `http://127.0.0.1:${port}` });
  await assert.rejects(() => refused.get('hitl_0001'), (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP
    && errorOf(err).details.cause === 'transport');
});

test('HITL_HTTP streams SSE events, resumes and refuses malformed frames', async () => {
  const server = await hitlServer();
  try {
    const client = createHitlHttpClient({ baseUrl: server.baseUrl, timeoutMs: 2000 });
    const received: HitlHttpEvent[] = [];
    const streamed = await client.events('hitl_0002', { onEvent: (event) => received.push(event) });
    assert.equal(streamed.frames, 3);
    assert.equal(streamed.frames, 3);
    assert.equal(Object.isFrozen(streamed), true);
    assert.deepEqual(received.map((e) => [e.id, e.event]), [
      ['1', 'STATE_SNAPSHOT'], ['2', 'STATE_DELTA'], ['3', 'RUN_FINISHED'],
    ]);
    assert.deepEqual(received[2]!.data, { done: true });

    // afterId travels as Last-Event-ID and the split/chunked fixture parses.
    const splitInit: TestFetchInit[] = [];
    const split: HitlHttpEvent[] = [];
    const splitClient = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async (url: string | URL, init: TestFetchInit) => {
        splitInit.push(init);
        if (String(url).endsWith('/hitl/tasks/hitl_0002/events')) return fetch(`${server.baseUrl}/sse/split`, init);
        return fetch(url, init);
      },
    });
    const splitResult = await splitClient.events('hitl_0002', {
      afterId: 5,
      onEvent: (event) => split.push(event),
    });
    assert.equal(splitResult.frames, 3);
    assert.equal(splitInit[0]!.headers['last-event-id'], '5');
    assert.equal(splitInit[0]!.headers.accept, 'text/event-stream');
    assert.equal(split[0]!.id, '7');
    assert.equal(split[0]!.event, 'state_snapshot');
    assert.deepEqual(split[0]!.data, { a: 1 });
    assert.equal(split[1]!.event, 'message');
    assert.deepEqual(split[1]!.data, { b: 2 });
    assert.equal(split[2]!.id, null);
    assert.equal(split[2]!.event, 'message');
    assert.deepEqual(split[2]!.data, { c: 3 });

    const badJson = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async (_url: string | URL, init: TestFetchInit) => fetch(`${server.baseUrl}/sse/bad`, init),
    });
    await assert.rejects(() => badJson.events('hitl_0002', { onEvent: () => {} }),
      isCode(API_SKILL_ERRORS.HITL_RESPONSE));
    const huge = createHitlHttpClient({
      baseUrl: server.baseUrl,
      maxEventBytes: 32,
      fetchImpl: async (_url: string | URL, init: TestFetchInit) => fetch(`${server.baseUrl}/sse/huge`, init),
    });
    await assert.rejects(() => huge.events('hitl_0002', { onEvent: () => {} }),
      isCode(API_SKILL_ERRORS.HITL_RESPONSE));
    const notStream = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async (_url: string | URL, init: TestFetchInit) => fetch(`${server.baseUrl}/sse/not-stream`, init),
    });
    await assert.rejects(() => notStream.events('hitl_0002', { onEvent: () => {} }),
      isCode(API_SKILL_ERRORS.HITL_RESPONSE));
    // Frames without data lines are ignored, bare field lines parse, and a
    // trailing frame without a terminating newline is discarded at EOF.
    const emptyFrames = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async (_url: string | URL, init: TestFetchInit) => fetch(`${server.baseUrl}/sse/empty-frame`, init),
    });
    const bareEvents: HitlHttpEvent[] = [];
    const emptyResult = await emptyFrames.events('hitl_0002', { onEvent: (event) => bareEvents.push(event) });
    assert.equal(emptyResult.frames, 1);
    assert.deepEqual(bareEvents, [{ id: '2', event: 'message', data: { ok: 1 } }]);
    const noNewline = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async (_url: string | URL, init: TestFetchInit) => fetch(`${server.baseUrl}/sse/no-newline`, init),
    });
    const trailing: HitlHttpEvent[] = [];
    const noNewlineResult = await noNewline.events('hitl_0002', { onEvent: (event) => trailing.push(event) });
    assert.equal(noNewlineResult.frames, 0);
    assert.deepEqual(trailing, []);
    const noNewlineCr = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async (_url: string | URL, init: TestFetchInit) => fetch(`${server.baseUrl}/sse/no-newline-cr`, init),
    });
    const crResult = await noNewlineCr.events('hitl_0002', { onEvent: (event) => (trailing as HitlHttpEvent[]).push(event) });
    assert.equal(crResult.frames, 0);
    assert.deepEqual(trailing, []);

    const broken = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async (_url: string | URL, init: TestFetchInit) => fetch(`${server.baseUrl}/sse/error-stream`, init),
    });
    await assert.rejects(() => broken.events('hitl_0002', { onEvent: () => {} }),
      (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP && errorOf(err).details.cause === 'transport');

    // Error responses on the event route carry status and remote code.
    const erroring = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async () => new Response('{"code":"E_HITL_CLOSED"}', { status: 410 }),
    });
    await assert.rejects(() => erroring.events('hitl_0002', { onEvent: () => {} }),
      (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP && errorOf(err).details.status === 410
        && errorOf(err).details.code === 'E_HITL_CLOSED');
    const throwingText = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        text: async () => { throw new Error('gone'); },
        headers: new Headers(),
      }),
    });
    await assert.rejects(() => throwingText.events('hitl_0002', { onEvent: () => {} }),
      (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP && errorOf(err).details.code === null);

    // Transport failure and abort both surface as typed HTTP failures.
    const fetchingDown = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async () => { throw { name: 'TypeError' }; },
    });
    await assert.rejects(() => fetchingDown.events('hitl_0002', { onEvent: () => {} }),
      (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP && errorOf(err).details.cause === 'TypeError');
    const rawThrow = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async () => { throw 'nope'; },
    });
    await assert.rejects(() => rawThrow.events('hitl_0002', { onEvent: () => {} }),
      (err) => errorOf(err).details.cause === 'transport');

    // A response with headers but no readable stream is refused.
    const noBody = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'text/event-stream' },
        body: null,
      }),
    });
    await assert.rejects(() => noBody.events('hitl_0002', { onEvent: () => {} }),
      isCode(API_SKILL_ERRORS.HITL_RESPONSE));
    const noHeaders = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async () => ({ ok: true, headers: null, body: null }),
    });
    await assert.rejects(() => noHeaders.events('hitl_0002', { onEvent: () => {} }),
      isCode(API_SKILL_ERRORS.HITL_RESPONSE));
    const failingCancel = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'application/json' },
        body: { cancel: () => Promise.reject(new Error('cancel failed')) },
      }),
    });
    await assert.rejects(() => failingCancel.events('hitl_0002', { onEvent: () => {} }),
      isCode(API_SKILL_ERRORS.HITL_RESPONSE));
    const uncancellable = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'application/json' },
        body: {},
      }),
    });
    await assert.rejects(() => uncancellable.events('hitl_0002', { onEvent: () => {} }),
      isCode(API_SKILL_ERRORS.HITL_RESPONSE));

    // Aborting a live stream while it is being read maps to a typed failure.
    const controller = new AbortController();
    const live = createHitlHttpClient({
      baseUrl: server.baseUrl,
      fetchImpl: async (_url: string | URL, init: TestFetchInit) => fetch(`${server.baseUrl}/sse/never`, init),
    });
    const streaming = live.events('hitl_0002', { onEvent: () => {}, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(() => streaming, (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP
      && errorOf(err).details.cause === 'AbortError');

    for (const handlers of [null, 'x']) {
      await assert.rejects(() => client.events('hitl_0002', handlers as unknown as Parameters<typeof client.events>[1]), isCode(API_SKILL_ERRORS.INPUT));
    }
    await assert.rejects(() => client.events('hitl_0002', {} as unknown as Parameters<typeof client.events>[1]), isCode(API_SKILL_ERRORS.INPUT));
    await assert.rejects(() => client.events('hitl_0002', { onEvent: () => {}, afterId: -1 }),
      isCode(API_SKILL_ERRORS.INPUT));
    for (const signal of [null, {}, 'x']) {
      await assert.rejects(() => client.events('hitl_0002', { onEvent: () => {}, signal } as unknown as Parameters<typeof client.events>[1]),
        isCode(API_SKILL_ERRORS.INPUT));
    }
  } finally {
    await server.close();
  }
});

test('HITL_HTTP bounds JSON bodies through a stream and cancels an oversized response', async () => {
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
  const bounded = createHitlHttpClient({
    baseUrl: 'http://example.test', maxResponseBytes: 16,
    fetchImpl: async () => oversized(),
  });
  await assert.rejects(() => bounded.get('hitl_0001'), isCode(API_SKILL_ERRORS.HITL_RESPONSE));
  assert.equal(cancelled, true);
  assert.ok(pulls < 10);

  const failing = createHitlHttpClient({
    baseUrl: 'http://example.test', maxResponseBytes: 16,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"code":"E_HITL_CLOSED"}'.repeat(4)));
        controller.close();
      },
    }), { status: 410 }),
  });
  await assert.rejects(() => failing.get('hitl_0001'), (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP
    && errorOf(err).details.status === 410 && errorOf(err).details.code === null);

  const body = '{"task":{"id":"hitl_0001","kind":"release","status":"open","revision":1}}';
  const fitting = createHitlHttpClient({
    baseUrl: 'http://example.test', maxResponseBytes: 1024,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    }), { status: 200 }),
  });
  const task = await fitting.get('hitl_0001');
  assert.equal(task.id, 'hitl_0001');
});


test('HITL_HTTP wraps response body failures and read timeouts as typed transport errors', async () => {
  const broken = createHitlHttpClient({
    baseUrl: 'http://example.test',
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      headers: new Headers(),
      body: new ReadableStream({
        pull(controller) { controller.error(new Error('body broke')); },
      }, { highWaterMark: 0 }),
    }),
  });
  await assert.rejects(() => broken.get('hitl_0001'), (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP
    && errorOf(err).details.cause === 'transport' && /could not be read/.test(errorOf(err).message));

  const slow = createHitlHttpClient({
    baseUrl: 'http://example.test', timeoutMs: 10,
    fetchImpl: async (_url: string | URL, init: TestFetchInit) => ({
      status: 200,
      ok: true,
      headers: new Headers(),
      body: new ReadableStream({
        start(controller) {
          init.signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            controller.error(error);
          });
        },
        pull() { return new Promise(() => {}); },
      }, { highWaterMark: 0 }),
    }),
  });
  await assert.rejects(() => slow.get('hitl_0001'), (err) => errorOf(err).code === API_SKILL_ERRORS.HITL_HTTP
    && errorOf(err).details.cause === 'timeout' && /timed out/.test(errorOf(err).message));
});
