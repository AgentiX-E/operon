import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SandboxError, API_CLIENT_TOOL_NAME, API_CLIENT_ERRORS, API_CLIENT_METHODS, API_CLIENT_DEFAULTS,
  API_CALL_FORBIDDEN_REQUEST_HEADERS, createApiClientTool, TOOL_SERVICES_DEFAULTS,
  SANDBOX_TOOL_ERRORS, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';
import type { EgressFetchRequest, EgressFetcher } from '../../dist/sandbox/index.js';
import { startServer, loopbackFetcher } from './fixtures/real-egress.ts';

const isCode = (code: string) => (error: unknown): boolean => error instanceof SandboxError && error.code === code;

interface Harness {
  readonly tool: ReturnType<typeof createApiClientTool>;
  readonly sleeps: number[];
  setNow(value: number): void;
}

function harness(options: Record<string, unknown>, fetch?: EgressFetcher): Harness {
  const sleeps: number[] = [];
  let now = 1_700_000_000_000;
  const tool = createApiClientTool(options, {
    ...(fetch === undefined ? {} : { fetch }),
    now: () => now,
    sleep: (ms: number) => { sleeps.push(ms); },
    random: () => 0.5,
  });
  return { tool, sleeps, setNow: (value: number) => { now = value; } };
}

test('api_call constants and defaults are frozen', () => {
  assert.equal(API_CLIENT_TOOL_NAME, 'api_call');
  assert.deepEqual([...API_CLIENT_METHODS], ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
  assert.equal(API_CLIENT_DEFAULTS.maxResponseChars, 32768);
  assert.equal(API_CLIENT_DEFAULTS.maxBodyChars, 65536);
  assert.equal(API_CLIENT_DEFAULTS.maxUrlChars, 4096);
  assert.equal(Object.isFrozen(API_CLIENT_DEFAULTS), true);
  assert.equal(Object.isFrozen(API_CLIENT_DEFAULTS.retry), true);
  assert.equal(API_CLIENT_DEFAULTS.retry.maxAttempts, 2);
  assert.deepEqual([...API_CLIENT_DEFAULTS.retry.retryStatuses], [429, 502, 503, 504]);
  assert.equal(Object.isFrozen(API_CALL_FORBIDDEN_REQUEST_HEADERS), true);
  assert.ok(API_CALL_FORBIDDEN_REQUEST_HEADERS.includes('authorization'));
  assert.ok(API_CALL_FORBIDDEN_REQUEST_HEADERS.includes('cookie'));
  assert.ok(API_CLIENT_ERRORS.TRANSPORT.startsWith('E_API_CALL_'));
  assert.ok(SANDBOX_TOOL_ERRORS.INPUT.length > 0);
});

test('createApiClientTool validates option shape and bounds', () => {
  const fetch = loopbackFetcher();
  const bad = (options: unknown) => assert.throws(
    () => createApiClientTool(options, { fetch, ...TOOL_SERVICES_DEFAULTS }),
    isCode(SANDBOX_TOOL_ERRORS.CONFIG),
  );
  for (const value of [null, [], 'x', 5]) bad(value);
  bad({ unknown: true });
  bad({ enabled: 'yes' });
  bad({ baseUrl: 5 });
  bad({ baseUrl: '' });
  bad({ baseUrl: `http://x/${'a'.repeat(2050)}` });
  bad({ baseUrl: 'not a url' });
  bad({ baseUrl: 'ftp://example.com/' });
  bad({ baseUrl: 'http://user:pass@example.com/' });
  bad({ baseUrl: 'http://example.com/?q=1' });
  bad({ baseUrl: 'http://example.com/#frag' });
  bad({ allowedMethods: 'GET' });
  bad({ allowedMethods: [] });
  bad({ allowedMethods: ['TRACE'] });
  bad({ defaultHeaders: [] });
  bad({ defaultHeaders: { 'bad header': 'v' } });
  bad({ defaultHeaders: Object.fromEntries(Array.from({ length: 33 }, (_v, i) => [`x-${i}`, 'v'])) });
  bad({ defaultHeaders: { 'x-a': '' } });
  bad({ defaultHeaders: { 'x-a': 5 } });
  bad({ defaultHeaders: { 'x-a': 'a\nb' } });
  bad({ defaultHeaders: { 'x-a': 'a'.repeat(1025) } });
  bad({ credentials: 'not-fn' });
  bad({ maxResponseChars: 63 });
  bad({ maxResponseChars: 1048577 });
  bad({ maxBodyChars: 15 });
  bad({ maxBodyChars: 1048577 });
  bad({ maxUrlChars: 63 });
  bad({ maxUrlChars: 8193 });
  bad({ retry: 5 });
  bad({ retry: { unknown: 1 } });
  bad({ retry: { maxAttempts: 0 } });
  bad({ retry: { maxAttempts: 6 } });
  bad({ retry: { baseDelayMs: -1 } });
  bad({ retry: { baseDelayMs: 10001 } });
  bad({ retry: { maxDelayMs: 60001 } });
  bad({ retry: { baseDelayMs: 100, maxDelayMs: 50 } });
  bad({ retry: { retryStatuses: 'x' } });
  bad({ retry: { retryStatuses: [] } });
  bad({ retry: { retryStatuses: Array.from({ length: 9 }, (_v, i) => 400 + i) } });
  bad({ retry: { retryStatuses: [399] } });
  bad({ retry: { retryStatuses: [600] } });
  bad({ retry: { retryStatuses: [430.5] } });
  bad({ retry: { retryStatuses: ['430'] } });
  bad({ retry: { retryMethods: 'GET' } });
  bad({ retry: { retryMethods: [] } });
  bad({ retry: { retryMethods: Array.from({ length: 8 }, () => 'GET') } });
  bad({ retry: { retryMethods: [5] } });
  bad({ retry: { retryMethods: ['TRACE'] } });
  assert.throws(
    () => createApiClientTool({}, { ...TOOL_SERVICES_DEFAULTS }),
    isCode(SANDBOX_TOOL_ERRORS.CONFIG),
  );

  const configured = harness({
    baseUrl: 'http://example.com/api/',
    allowedMethods: ['POST', 'GET'],
    defaultHeaders: { 'X-Trace': 'abc' },
    credentials: () => ({}),
    maxResponseChars: 100,
    maxBodyChars: 50,
    maxUrlChars: 200,
    retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 20, retryStatuses: [429, 429, 503], retryMethods: ['POST'] },
  }, fetch);
  assert.equal(configured.tool.name, 'api_call');
  assert.equal(Object.isFrozen(configured.tool), true);
  assert.equal(Object.isFrozen(configured.tool.inputSchema), true);
  const schema = configured.tool.inputSchema as Record<string, any>;
  assert.deepEqual(schema.properties.method.enum, ['GET', 'POST']);
  assert.equal(schema.properties.url.maxLength, 200);
  assert.equal(schema.properties.credentialId.pattern, '^[A-Za-z0-9._:-]{1,128}$');

  const retryOff = harness({ retry: false }, fetch);
  assert.equal(retryOff.tool.name, 'api_call');
  const retryOn = harness({ retry: true, baseUrl: 'http://example.com/no-slash' }, fetch);
  assert.equal(retryOn.tool.name, 'api_call');
});

test('api_call rejects malformed input before any network call', async () => {
  let calls = 0;
  const fetch: EgressFetcher = { fetch: async () => { calls += 1; throw new Error('must not run'); } };
  const { tool } = harness({
    baseUrl: 'http://base.example/api/',
    maxUrlChars: 64,
    maxBodyChars: 32,
    allowedMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  }, fetch);
  const bad = (input: unknown, code: string = SANDBOX_TOOL_ERRORS.INPUT) => assert.rejects(
    tool.execute(input, {}), isCode(code),
  );
  await bad(null);
  await bad([]);
  await bad({ unknown: 1 });
  await bad({ url: 'http://base.example/x', method: 5 });
  await bad({ url: 'http://base.example/x', method: 'TRACE' });
  await bad({ url: 'http://base.example/x', method: 'GET', body: 'x' });
  await bad({ url: 'http://base.example/x', method: 'HEAD', body: 'x' });
  await bad({ url: 'http://base.example/x', path: '/y' });
  await bad({});
  await bad({ url: 5 });
  await bad({ url: '' });
  await bad({ url: `http://base.example/${'a'.repeat(59)}` });
  await bad({ url: 'http://base.example/a\nb' });
  await bad({ url: 'not a url' });
  await bad({ url: 'ftp://base.example/x' });
  await bad({ url: 'http://u:p@base.example/x' });
  await bad({ url: 'http://base.example/x', query: 'x=1' });
  await bad({ url: 'http://base.example/x', query: { '': 'x' } });
  await bad({ url: 'http://base.example/x', query: { 'bad\nkey': 'x' } });
  await bad({ url: 'http://base.example/x', query: { a: { nested: true } } });
  await bad({ url: 'http://base.example/x', query: { a: Number.POSITIVE_INFINITY } });
  await bad({ url: 'http://base.example/x', query: { a: [1, { bad: true }] } });
  await bad({ url: 'http://base.example/x', headers: [] });
  await bad({ url: 'http://base.example/x', headers: { 'bad header': 'v' } });
  await bad({ url: 'http://base.example/x', headers: { 'x-a': '' } });
  await bad({ url: 'http://base.example/x', headers: { 'x-a': 5 } });
  await bad({ url: 'http://base.example/x', headers: { 'x-a': 'a\nb' } });
  await bad({ url: 'http://base.example/x', headers: Object.fromEntries(Array.from({ length: 33 }, (_v, i) => [`x-${i}`, 'v'])) });
  for (const header of API_CALL_FORBIDDEN_REQUEST_HEADERS) {
    await bad({ url: 'http://base.example/x', headers: { [header]: 'value' } });
  }
  await bad({ url: 'http://base.example/x', body: 5, method: 'POST' });
  await bad({ url: 'http://base.example/x', body: '', method: 'POST' });
  await bad({ url: 'http://base.example/x', body: 'x'.repeat(33), method: 'POST' });
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  await bad({ url: 'http://base.example/x', body: circular, method: 'POST' });
  await bad({ url: 'http://base.example/x', body: { text: 'x'.repeat(40) }, method: 'POST' });
  await bad({ url: 'http://base.example/x', credentialId: 5 });
  await bad({ url: 'http://base.example/x', credentialId: '' });
  await bad({ url: 'http://base.example/x', credentialId: 'bad id' });
  await bad({ url: 'http://base.example/x', credentialId: 'a'.repeat(129) });

  const noBase = harness({}, fetch);
  await assert.rejects(noBase.tool.execute({ path: '/x' }, {}), isCode(SANDBOX_TOOL_ERRORS.INPUT));
  const withBase = harness({ baseUrl: 'http://base.example/api/', maxUrlChars: 64 }, fetch);
  const pathBad = (input: unknown) => assert.rejects(withBase.tool.execute(input, {}), isCode(SANDBOX_TOOL_ERRORS.INPUT));
  await pathBad({ path: 5 });
  await pathBad({ path: '' });
  await pathBad({ path: `/${'a'.repeat(63)}` });
  await pathBad({ path: '/a b' });
  await pathBad({ path: '/a\u0000b' });
  await pathBad({ path: '/a?b=1' });
  await pathBad({ path: '/a#frag' });
  await pathBad({ path: '//evil.example/x' });
  await pathBad({ path: '/a\\b' });
  await pathBad({ path: 'https://evil.example/x' });
  await pathBad({ path: 'x'.repeat(50) });
  await pathBad({ url: 'http://base.example/x', credentialId: 'cred', query: { long: 'q'.repeat(60) } });
  assert.equal(calls, 0);
});

test('api_call performs real GET with query normalization, header merging and safe response headers', async () => {
  const captured: Array<Record<string, unknown>> = [];
  const server = await startServer((req, res, body) => {
    captured.push({
      method: req.method, url: req.url, headers: req.headers, body,
    });
    res.writeHead(200, {
      'content-type': 'text/plain', 'x-request-id': 'req-1', 'x-ratelimit-limit': '10',
      'x-ratelimit-remaining': '9', 'x-ratelimit-reset': '2', 'set-cookie': 'sid=secret',
      authorization: 'Bearer response-secret', 'x-secret': 'drop-me', 'retry-after': '0',
      'cache-control': 'no-store', etag: '"e1"', 'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
      server: 'local', vary: 'accept', 'www-authenticate': 'Bearer', location: '/next',
      'content-encoding': 'identity', 'content-length': '5', date: 'Mon, 01 Jan 2024 00:00:00 GMT',
    });
    res.end('hello');
  });
  try {
    const real = loopbackFetcher();
    const recording: EgressFetcher = {
      fetch: (request) => { requestLog.push(request); return real.fetch(request); },
    };
    const requestLog: EgressFetchRequest[] = [];
    const toolHarness = harness({
      baseUrl: `${server.origin}/api/`,
      defaultHeaders: { 'X-Default': 'd', 'X-Override': 'from-default' },
    }, recording);
    const output = await toolHarness.tool.execute({
      method: 'GET',
      path: '/v1/items',
      query: { b: ['two', 3, true], a: 'one', skip: null, miss: undefined, n: 2 },
      headers: { 'X-Override': 'from-input', 'X-Extra': 'e' },
    }, { runId: 'run-9', tenant: 'team-a' });
    assert.equal(requestLog.length, 1);
    assert.equal(requestLog[0]!.runId, 'run-9');
    assert.equal(requestLog[0]!.tenant, 'team-a');
    assert.equal(requestLog[0]!.method, 'GET');
    const seen = captured[0] as Record<string, any>;
    assert.equal(seen.method, 'GET');
    assert.equal(seen.url, '/api/v1/items?a=one&b=two&b=3&b=true&n=2');
    assert.equal(seen.headers['x-default'], 'd');
    assert.equal(seen.headers['x-override'], 'from-input');
    assert.equal(seen.headers['x-extra'], 'e');
    assert.equal(output.method, 'GET');
    assert.equal(output.status, 200);
    assert.equal(output.body, 'hello');
    assert.equal(output.truncated, false);
    assert.equal(output.bytes, 5);
    assert.equal(output.attempts, 1);
    assert.equal(output.retried, false);
    assert.equal(Object.isFrozen(output), true);
    const headers = output.headers as Record<string, string>;
    assert.equal(Object.isFrozen(headers), true);
    assert.equal(headers['content-type'], 'text/plain');
    assert.equal(headers['x-request-id'], 'req-1');
    assert.equal(headers['x-ratelimit-limit'], '10');
    assert.equal(headers['x-ratelimit-remaining'], '9');
    assert.equal(headers['x-ratelimit-reset'], '2');
    assert.equal(headers['retry-after'], '0');
    assert.equal(headers['cache-control'], 'no-store');
    assert.equal(headers.etag, '"e1"');
    assert.equal(headers['www-authenticate'], 'Bearer');
    assert.equal('set-cookie' in headers, false);
    assert.equal('authorization' in headers, false);
    assert.equal('x-secret' in headers, false);
    assert.equal(JSON.stringify(output).includes('secret'), false);
  } finally {
    await server.close();
  }
});

test('api_call rejects undefined header values before any network call', async () => {
  const fetch = loopbackFetcher();
  const { tool } = harness({ baseUrl: 'http://base.example/', maxUrlChars: 64 }, fetch);
  await assert.rejects(tool.execute({ path: '/x', headers: { 'x-a': undefined } }, {}), isCode(SANDBOX_TOOL_ERRORS.INPUT));
});

test('api_call supports absolute URLs, path joining without trailing slash and all methods', async () => {
  const server = await startServer((req, res, body) => {
    const url = new URL(req.url ?? '/', 'http://x');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      method: req.method, path: url.pathname, search: url.search, body,
      contentType: req.headers['content-type'] ?? null, accept: req.headers.accept ?? null,
    }));
  });
  try {
    const h = harness({ baseUrl: `${server.origin}/api` }, loopbackFetcher());
    const parsed = async (input: Record<string, unknown>) =>
      JSON.parse(String((await h.tool.execute(input, {})).body)) as Record<string, unknown>;

    const noSlash = await parsed({ method: 'GET', path: '/items' });
    assert.equal(noSlash.method, 'GET');
    assert.equal(noSlash.path, '/api/items');
    const head = await h.tool.execute({ method: 'HEAD', path: '/items' }, {});
    assert.equal(head.method, 'HEAD');
    assert.equal(head.body, '');
    assert.equal(head.status, 200);

    const root = await parsed({ path: '/', headers: { accept: 'application/json' } });
    assert.equal(root.method, 'GET');
    assert.equal(root.path, '/api/');
    assert.equal(root.accept, 'application/json');

    const postJson = await parsed({ method: 'POST', path: 'v1/create', body: { name: 'a', n: 1 } });
    assert.equal(postJson.method, 'POST');
    assert.equal(postJson.path, '/api/v1/create');
    assert.equal(postJson.contentType, 'application/json');
    assert.equal(postJson.body, '{"name":"a","n":1}');

    const explicitType = await parsed({
      method: 'PUT', url: `${server.origin}/direct?x=1`,
      query: { y: '2' }, headers: { 'Content-Type': 'text/custom' }, body: 'raw',
    });
    assert.equal(explicitType.method, 'PUT');
    assert.equal(explicitType.path, '/direct');
    assert.equal(explicitType.search, '?x=1&y=2');
    assert.equal(explicitType.contentType, 'text/custom');
    assert.equal(explicitType.body, 'raw');

    const arrayBody = await parsed({ method: 'PATCH', path: '/arr', body: [1, 'two'] });
    assert.equal(arrayBody.body, '[1,"two"]');
    assert.equal(arrayBody.contentType, 'application/json');

    const del = await parsed({ method: 'DELETE', path: '/d' });
    assert.equal(del.body, '');
    assert.equal(del.contentType, null);
    const opt = await parsed({ method: 'OPTIONS', path: '/o' });
    assert.equal(opt.method, 'OPTIONS');
    const explicitNull = await parsed({ method: 'POST', path: '/n', body: null });
    assert.equal(explicitNull.body, '');
  } finally {
    await server.close();
  }
});

test('api_call uses default content-type from headers when body is JSON', async () => {
  const server = await startServer((req, res, body) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(String(req.headers['content-type'] ?? '') + '|' + body);
  });
  try {
    const h = harness({
      baseUrl: `${server.origin}/`, defaultHeaders: { 'Content-Type': 'application/x-custom' },
    }, loopbackFetcher());
    const output = await h.tool.execute({ method: 'POST', path: 'x', body: { ok: true } }, {});
    assert.equal(output.body, 'application/x-custom|{"ok":true}');
  } finally {
    await server.close();
  }
});

test('api_call resolves credentials through the host resolver and never leaks them', async () => {
  let resolverCalls = 0;
  const receivedHeaders: Array<Record<string, unknown>> = [];
  const server = await startServer((req, res) => {
    receivedHeaders.push({ ...req.headers });
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-echo-auth': String(req.headers.authorization ?? ''),
    });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const resolverRequests: Array<Record<string, unknown>> = [];
    const h = harness({
      baseUrl: `${server.origin}/`,
      defaultHeaders: { 'X-Trace': 'trace-1' },
      credentials: (request: Record<string, unknown>) => {
        resolverCalls += 1;
        resolverRequests.push(request);
        return {
          Authorization: 'Bearer top-secret-token',
          'X-Extra': 'resolver-extra',
          'x-api-key': 'key-123',
        };
      },
    }, loopbackFetcher());
    const output = await h.tool.execute({
      path: 'secure', headers: { 'X-Extra': 'input-extra' }, credentialId: 'cred-1',
    }, { runId: 'r', tenant: 't' });
    assert.equal(resolverCalls, 1);
    const request = resolverRequests[0] as Record<string, any>;
    assert.equal(request.credentialId, 'cred-1');
    assert.equal(request.method, 'GET');
    assert.equal(request.url, `${server.origin}/secure`);
    assert.equal(request.headers['x-trace'], 'trace-1');
    assert.equal(request.headers['x-extra'], 'input-extra');
    const received = receivedHeaders[0] as Record<string, unknown>;
    assert.equal(received.authorization, 'Bearer top-secret-token');
    assert.equal(received['x-extra'], 'resolver-extra');
    assert.equal(received['x-api-key'], 'key-123');
    assert.equal(received['x-trace'], 'trace-1');
    const headers = output.headers as Record<string, string>;
    assert.equal('x-echo-auth' in headers, false);
    const serialized = JSON.stringify(output);
    assert.equal(serialized.includes('top-secret-token'), false);
    assert.equal(serialized.includes('resolver-extra'), false);
    assert.equal(serialized.includes('key-123'), false);

    // Async resolver and absence of credentialId.
    const asyncHarness = harness({
      baseUrl: `${server.origin}/`,
      credentials: async (request: Record<string, unknown>) => {
        resolverRequests.push(request);
        return { authorization: 'Bearer async-token' };
      },
    }, loopbackFetcher());
    const asyncOutput = await asyncHarness.tool.execute({ path: 'async', credentialId: 'cred-2' }, {});
    assert.equal((receivedHeaders[1] as Record<string, unknown>).authorization, 'Bearer async-token');
    assert.equal(asyncOutput.status, 200);
    const before = resolverRequests.length;
    await asyncHarness.tool.execute({ path: 'no-cred' }, {});
    assert.equal(resolverRequests.length, before);
  } finally {
    await server.close();
  }
});

test('api_call reports credential resolver failures with named errors', async () => {
  const fetch = loopbackFetcher();
  const run = (options: Record<string, unknown>, input: Record<string, unknown> = { path: 'x', credentialId: 'cred' }) =>
    harness(options, fetch).tool.execute(input, {});
  await assert.rejects(run({ baseUrl: 'http://base.example/' }), isCode(API_CLIENT_ERRORS.CREDENTIAL));
  await assert.rejects(run({ baseUrl: 'http://base.example/', credentials: () => null }), isCode(API_CLIENT_ERRORS.CREDENTIAL));
  await assert.rejects(run({ baseUrl: 'http://base.example/', credentials: () => undefined }), isCode(API_CLIENT_ERRORS.CREDENTIAL));
  await assert.rejects(run({ baseUrl: 'http://base.example/', credentials: () => [] as never }), isCode(API_CLIENT_ERRORS.CREDENTIAL));
  for (const bad of [
    { 'bad name': 'v' }, { authorization: '' }, { authorization: 5 }, { authorization: 'a\nb' },
    { authorization: 'a'.repeat(4097) },
  ]) {
    await assert.rejects(run({
      baseUrl: 'http://base.example/', credentials: () => bad as never,
    }), isCode(API_CLIENT_ERRORS.CREDENTIAL));
  }
  await assert.rejects(run({
    baseUrl: 'http://base.example/', credentials: () => { throw new SandboxError('E_HOST_CRED', 'host failed'); },
  }), isCode('E_HOST_CRED'));
  await assert.rejects(run({
    baseUrl: 'http://base.example/', credentials: () => { throw new Error('store offline'); },
  }), isCode(API_CLIENT_ERRORS.CREDENTIAL));
  await assert.rejects(run({
    baseUrl: 'http://base.example/', credentials: () => { throw 'string failure'; },
  }), isCode(API_CLIENT_ERRORS.CREDENTIAL));
});

test('api_call retries idempotent methods with Retry-After and skips non-idempotent methods', async () => {
  const counts = new Map<string, number>();
  const seenAuth: string[] = [];
  const server = await startServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const key = `${req.method} ${url.pathname}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    seenAuth.push(String(req.headers.authorization ?? ''));
    if (url.pathname === '/retry' && count === 1) {
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'text/plain' });
      res.end('slow');
    } else if (url.pathname === '/date' && count === 1) {
      res.writeHead(503, { 'retry-after': new Date(1_700_000_002_000).toUTCString(), 'content-type': 'text/plain' });
      res.end('err');
    } else if (url.pathname === '/past' && count === 1) {
      res.writeHead(502, { 'retry-after': new Date(1_699_999_999_000).toUTCString(), 'content-type': 'text/plain' });
      res.end('err');
    } else if (url.pathname === '/malformed' && count === 1) {
      res.writeHead(504, { 'retry-after': 'later', 'content-type': 'text/plain' });
      res.end('err');
    } else if (url.pathname === '/always') {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('down');
    } else if (url.pathname === '/post' && count === 1) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('post-slow');
    } else if (url.pathname === '/post-r' && count === 1) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('post-slow');
    } else if (url.pathname === '/custom' && count === 1) {
      res.writeHead(418, { 'content-type': 'text/plain' });
      res.end('teapot');
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    }
  });
  try {
    let tokenCounter = 0;
    const h = harness({
      baseUrl: `${server.origin}/`, credentials: () => ({ authorization: `Bearer token-${++tokenCounter}` }),
    }, loopbackFetcher());
    const first = await h.tool.execute({ path: 'retry', credentialId: 'c' }, {});
    assert.equal(first.attempts, 2);
    assert.equal(first.retried, true);
    assert.deepEqual(h.sleeps, [1000]);
    const retryServerCount = counts.get('GET /retry');
    assert.equal(retryServerCount, 2);

    h.sleeps.length = 0;
    const second = await h.tool.execute({ path: 'date', credentialId: 'c' }, {});
    assert.equal(second.attempts, 2);
    assert.deepEqual(h.sleeps, [2000]);

    h.sleeps.length = 0;
    const third = await h.tool.execute({ path: 'past', credentialId: 'c' }, {});
    assert.equal(third.attempts, 2);
    assert.deepEqual(h.sleeps, []);

    h.sleeps.length = 0;
    const fourth = await h.tool.execute({ path: 'malformed', credentialId: 'c' }, {});
    assert.equal(fourth.attempts, 2);
    assert.deepEqual(h.sleeps, [250]);

    h.sleeps.length = 0;
    const exhausted = await h.tool.execute({ path: 'always' }, {});
    assert.equal(exhausted.status, 503);
    assert.equal(exhausted.attempts, 2);
    assert.equal(exhausted.retried, true);
    assert.deepEqual(h.sleeps, [250]);

    h.sleeps.length = 0;
    const post = await h.tool.execute({ method: 'POST', path: 'post', body: 'x' }, {});
    assert.equal(post.status, 503);
    assert.equal(post.attempts, 1);
    assert.equal(post.retried, false);
    assert.deepEqual(h.sleeps, []);
    assert.equal(counts.get('POST /post'), 1);

    const noRetry = harness({ baseUrl: `${server.origin}/`, retry: false }, loopbackFetcher());
    const once = await noRetry.tool.execute({ path: 'always' }, {});
    assert.equal(once.attempts, 1);
    assert.equal(once.status, 503);

    const custom = harness({
      baseUrl: `${server.origin}/`,
      retry: { retryStatuses: [503], retryMethods: ['POST'], baseDelayMs: 0, maxDelayMs: 0, maxAttempts: 2 },
    }, loopbackFetcher());
    const customResult = await custom.tool.execute({ method: 'POST', path: 'post-r', body: 'x' }, {});
    assert.equal(customResult.attempts, 2);
    assert.equal(customResult.status, 200);

    const customStatus = harness({
      baseUrl: `${server.origin}/`,
      retry: { retryStatuses: [418], baseDelayMs: 0, maxDelayMs: 0, maxAttempts: 2 },
    }, loopbackFetcher());
    const teapot = await customStatus.tool.execute({ path: 'custom' }, {});
    assert.equal(teapot.status, 200);
    assert.equal(teapot.attempts, 2);
    assert.deepEqual(customStatus.sleeps, []);
    assert.ok(seenAuth.length > 0);
    assert.equal(tokenCounter > 0, true);
  } finally {
    await server.close();
  }
});

test('api_call re-resolves credentials per retry attempt and zero delay skips sleeping', async () => {
  let attempts = 0;
  const tokens: string[] = [];
  const server = await startServer((req, res) => {
    attempts += 1;
    tokens.push(String(req.headers.authorization ?? ''));
    if (attempts === 1) {
      res.writeHead(429, { 'retry-after': '0', 'content-type': 'text/plain' });
      res.end('again');
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('done');
    }
  });
  try {
    let issued = 0;
    const h = harness({
      baseUrl: `${server.origin}/`,
      retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 10 },
      credentials: () => ({ authorization: `Bearer token-${++issued}` }),
    }, loopbackFetcher());
    const output = await h.tool.execute({ path: 'x', credentialId: 'c' }, {});
    assert.equal(output.attempts, 2);
    assert.deepEqual(h.sleeps, []);
    assert.deepEqual(tokens, ['Bearer token-1', 'Bearer token-2']);
  } finally {
    await server.close();
  }
});

test('api_call wraps transport errors and preserves sandbox errors', async () => {
  const wrapped = harness({ baseUrl: 'http://base.example/' }, {
    fetch: async () => { throw new Error('socket failed'); },
  });
  await assert.rejects(wrapped.tool.execute({ path: 'x' }, {}), (error: unknown) => {
    assert.equal(error instanceof SandboxError, true);
    assert.equal((error as SandboxError).code, API_CLIENT_ERRORS.TRANSPORT);
    assert.match((error as SandboxError).message, /socket failed/);
    return true;
  });
  const passthrough = harness({ baseUrl: 'http://base.example/' }, {
    fetch: async () => { throw new SandboxError(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED, 'blocked'); },
  });
  await assert.rejects(passthrough.tool.execute({ path: 'x' }, {}),
    isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED));
  const stringThrow = harness({ baseUrl: 'http://base.example/' }, {
    fetch: async () => { throw 'not an error object'; },
  });
  await assert.rejects(stringThrow.tool.execute({ path: 'x' }, {}), (error: unknown) => {
    assert.equal((error as SandboxError).code, API_CLIENT_ERRORS.TRANSPORT);
    return true;
  });
});

test('api_call truncates large responses and honours fetcher truncation', async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('x'.repeat(500));
  });
  try {
    const h = harness({ baseUrl: `${server.origin}/`, maxResponseChars: 64 }, loopbackFetcher());
    const output = await h.tool.execute({ path: 'big' }, {});
    assert.equal(String(output.body).length, 64);
    assert.equal(output.truncated, true);
    assert.equal(output.bytes, 500);

    const shortResponse: EgressFetcher = {
      fetch: async () => ({
        status: 200, url: 'http://base.example/x', method: 'GET', headers: {},
        body: new TextEncoder().encode('abc'), hops: [], bytes: 3, retained: 3, truncated: true,
      }),
    };
    const h2 = harness({ baseUrl: 'http://base.example/' }, shortResponse);
    const output2 = await h2.tool.execute({ path: 'x' }, {});
    assert.equal(output2.truncated, true);
    assert.equal(output2.body, 'abc');
  } finally {
    await server.close();
  }
});

test('api_call defaults context fields and passes explicit context through', async () => {
  const requests: EgressFetchRequest[] = [];
  const server = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  try {
    const real = loopbackFetcher();
    const spy: EgressFetcher = {
      fetch: (request) => { requests.push(request); return real.fetch(request); },
    };
    const h = harness({ baseUrl: `${server.origin}/` }, spy);
    await h.tool.execute({ path: 'a' }, {});
    assert.equal(requests[0]!.runId, 'sandbox-tools');
    assert.equal('tenant' in requests[0]!, false);
    await h.tool.execute({ path: 'b' }, { runId: 'r2', tenant: 'tenant-b' });
    assert.equal(requests[1]!.runId, 'r2');
    assert.equal(requests[1]!.tenant, 'tenant-b');
  } finally {
    await server.close();
  }
});
