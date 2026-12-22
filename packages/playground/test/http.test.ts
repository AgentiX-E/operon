import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS,
  createTransport,
  normaliseBaseUrl,
  assertSessionHandle,
  validateEnvelope,
  problemFrom,
  ENVELOPE_KEYS,
  FORBIDDEN_BODY_KEYS,
} from '../dist/index.js';
import { startServer, envelope } from './server.ts';

const bad = (value: unknown): never => value as never;
const code = (expected: string) => (error: unknown): boolean => {
  assert.ok(error instanceof Error);
  const failure = error as Error & { code?: unknown };
  assert.equal(failure.code, expected, `expected ${expected}, got ${failure.code}: ${failure.message}`);
  return true;
};

test('normaliseBaseUrl accepts http(s) roots and refuses anything else', () => {
  assert.equal(normaliseBaseUrl('http://127.0.0.1:8080///'), 'http://127.0.0.1:8080');
  assert.equal(normaliseBaseUrl('https://example.test/api/'), 'https://example.test/api');
  assert.throws(() => normaliseBaseUrl(''), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => normaliseBaseUrl('not a url'), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => normaliseBaseUrl('ftp://example.test'), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => normaliseBaseUrl('http://example.test/?x=1'), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => normaliseBaseUrl('http://example.test/#frag'), code(PLAYGROUND_ERRORS.CONFIG));
});

test('assertSessionHandle takes a handle and refuses a credential', () => {
  assert.equal(assertSessionHandle('sess-abc'), 'sess-abc');
  assert.throws(() => assertSessionHandle(''), code(PLAYGROUND_ERRORS.SESSION));
  assert.throws(() => assertSessionHandle(null), code(PLAYGROUND_ERRORS.SESSION));
  assert.throws(() => assertSessionHandle('Bearer abc'), code(PLAYGROUND_ERRORS.TOKEN));
  assert.throws(() => assertSessionHandle('github_pat_123'), code(PLAYGROUND_ERRORS.TOKEN));
});

test('validateEnvelope accepts exactly the five keys and checks every type', () => {
  const good = envelope({ ok: true });
  assert.deepEqual(ENVELOPE_KEYS, ['results', 'applied', 'degraded', 'checks', 'explain']);
  const validated = validateEnvelope(good);
  assert.equal((validated.results[0] as { ok?: unknown }).ok, true);
  assert.equal(Object.isFrozen(validated), true);
  assert.equal(Object.isFrozen(validated.results), true);

  assert.throws(() => validateEnvelope(null), code(PLAYGROUND_ERRORS.ENVELOPE));
  assert.throws(() => validateEnvelope({ ...good, extra: 1 }), code(PLAYGROUND_ERRORS.ENVELOPE));
  const { results, ...missing } = good;
  assert.throws(() => validateEnvelope(missing), code(PLAYGROUND_ERRORS.ENVELOPE));
  assert.throws(() => validateEnvelope({ ...good, results: 'no' }), code(PLAYGROUND_ERRORS.ENVELOPE));
  assert.throws(() => validateEnvelope({ ...good, applied: -2 }), code(PLAYGROUND_ERRORS.ENVELOPE));
  assert.throws(() => validateEnvelope({ ...good, applied: 1.5 }), code(PLAYGROUND_ERRORS.ENVELOPE));
  assert.throws(() => validateEnvelope({ ...good, degraded: 'false' }), code(PLAYGROUND_ERRORS.ENVELOPE));
  assert.throws(() => validateEnvelope({ ...good, checks: [] }), code(PLAYGROUND_ERRORS.ENVELOPE));
  assert.throws(() => validateEnvelope({ ...good, explain: null }), code(PLAYGROUND_ERRORS.ENVELOPE));
});

test('problemFrom reads a problem document and falls back to a named code', () => {
  const refused = problemFrom(409, JSON.stringify({ code: 'E_CLUSTER_IDEMPOTENCY_INFLIGHT', retryable: true }));
  assert.equal(refused.code, 'E_CLUSTER_IDEMPOTENCY_INFLIGHT');
  assert.equal(refused.details.status, 409);
  assert.equal(refused.details.retryable, true);
  assert.equal((refused.details.problem as { code?: unknown }).code, 'E_CLUSTER_IDEMPOTENCY_INFLIGHT');
  const opaque = problemFrom(500, '<html>oops</html>');
  assert.equal(opaque.code, PLAYGROUND_ERRORS.PROBLEM);
  assert.equal(opaque.details.retryable, false);
  assert.equal(opaque.details.problem, null);
  const empty = problemFrom(502, '');
  assert.equal(empty.code, PLAYGROUND_ERRORS.PROBLEM);
});

test('createTransport refuses bad configuration before any request', () => {
  assert.throws(() => createTransport(bad({ baseUrl: 'http://127.0.0.1:1', fetchImpl: null })), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => createTransport(bad({ baseUrl: 'http://127.0.0.1:1', headers: [] })), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => createTransport({ baseUrl: 'http://127.0.0.1:1', headers: { Authorization: 'Bearer x' } }), code(PLAYGROUND_ERRORS.TOKEN));
  assert.throws(() => createTransport({ baseUrl: 'http://127.0.0.1:1', session: 'ghp_secret' }), code(PLAYGROUND_ERRORS.TOKEN));
  const plain = createTransport({ baseUrl: 'http://127.0.0.1:1/', fetchImpl: async () => new Response('{}') });
  assert.equal(plain.baseUrl, 'http://127.0.0.1:1');
});

test('request refuses bad method, path, body, authority keys, key and credentials', async () => {
  const transport = createTransport({ baseUrl: 'http://127.0.0.1:1', session: 'sess-1', fetchImpl: async () => new Response('{}') });
  await assert.rejects(transport.request(bad({ method: 'PATCH', path: '/' })), code(PLAYGROUND_ERRORS.CONFIG));
  await assert.rejects(transport.request(bad({})), code(PLAYGROUND_ERRORS.CONFIG));
  await assert.rejects(transport.request({ path: 'relative' }), code(PLAYGROUND_ERRORS.CONFIG));
  await assert.rejects(transport.request({ path: '//evil.test/x' }), code(PLAYGROUND_ERRORS.CONFIG));
  await assert.rejects(transport.request({ path: '/x?u=http://evil.test' }), code(PLAYGROUND_ERRORS.CONFIG));
  await assert.rejects(transport.request(bad({ path: '/x', body: [] })), code(PLAYGROUND_ERRORS.CONFIG));
  for (const key of FORBIDDEN_BODY_KEYS) {
    await assert.rejects(transport.request({ method: 'POST', path: '/gateway/actions', body: { [key]: 1 } }), code(PLAYGROUND_ERRORS.NOT_AUTHORITY));
  }
  await assert.rejects(transport.request({ path: '/x', idempotencyKey: '' }), code(PLAYGROUND_ERRORS.CONFIG));
  await assert.rejects(transport.request({ path: '/x', session: 'Bearer abc' }), code(PLAYGROUND_ERRORS.TOKEN));
  await assert.rejects(transport.request({ path: '/x', session: '' }), code(PLAYGROUND_ERRORS.SESSION));
});

test('request round-trips JSON over a real socket with session and idempotency headers', async () => {
  const server = await startServer((req) => {
    if (req.path === '/echo') return { status: 200, body: { method: req.method, seen: req.body } };
    if (req.path === '/text') return { status: 200, raw: 'not json', headers: { 'content-type': 'text/plain' } };
    if (req.path === '/problem') return { status: 422, body: { code: 'E_CLUSTER_IDEMPOTENCY_CONFLICT', retryable: false } };
    if (req.path === '/crash') return { status: 500, raw: 'boom', headers: { 'content-type': 'text/plain' } };
    return { status: 404, body: { code: 'E_NOPE' } };
  });
  try {
    const transport = createTransport({ baseUrl: server.url, session: 'sess-7', headers: { 'x-trace': 't1' } });
    const result = await transport.request({ method: 'POST', path: '/echo', body: { hello: 'world' }, idempotencyKey: 'k-1' });
    assert.deepEqual(result, { method: 'POST', seen: { hello: 'world' } });
    const sent = server.requests[0]!;
    assert.equal(sent.headers['x-operon-session'], 'sess-7');
    assert.equal(sent.headers['idempotency-key'], 'k-1');
    assert.equal(sent.headers['content-type'], 'application/json');
    assert.equal(sent.headers.accept, 'application/json');
    assert.equal(sent.headers['x-trace'], 't1');

    const got = await transport.request({ path: '/echo', session: null });
    assert.deepEqual(got, { method: 'GET', seen: null });
    assert.equal(server.requests[1]!.headers['x-operon-session'], undefined);

    await assert.rejects(transport.request({ path: '/text' }), code(PLAYGROUND_ERRORS.RESPONSE));
    await assert.rejects(transport.request({ path: '/problem' }), code('E_CLUSTER_IDEMPOTENCY_CONFLICT'));
    const crash = await transport.request({ path: '/crash' }).catch((e: unknown) => e) as {
      code?: unknown; details?: { status?: unknown };
    };
    assert.equal(crash.code, PLAYGROUND_ERRORS.PROBLEM);
    assert.equal(crash.details?.status, 500);

    const wrapped = await transport.requestEnvelope({ path: '/envelope' }).catch((e: unknown) => e) as { code?: unknown };
    assert.equal(wrapped.code, 'E_NOPE');
  } finally {
    await server.close();
  }
});

test('requestEnvelope returns a validated envelope', async () => {
  const server = await startServer(() => ({ status: 200, body: envelope({ value: 42 }) }));
  try {
    const transport = createTransport({ baseUrl: server.url });
    const out = await transport.requestEnvelope({ path: '/anything' });
    assert.equal((out.results[0] as { value?: unknown }).value, 42);
  } finally {
    await server.close();
  }
});

test('a network failure is reported as E_PLAYGROUND_NETWORK', async () => {
  const transport = createTransport({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: async () => { throw new Error('econnrefused'); },
  });
  await assert.rejects(transport.request({ path: '/' }), code(PLAYGROUND_ERRORS.NETWORK));
});

test('stream needs a body, a valid cursor and a non-error status', async () => {
  const responses: { url: string; init: RequestInit | undefined }[] = [];
  const fake = (): typeof fetch => async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    responses.push({ url, init });
    const next = responses.length;
    if (next === 1) return new Response('data: {}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    if (next === 2) return new Response(null, { status: 200 });
    return new Response(JSON.stringify({ code: 'E_CLUSTER_UNAUTHENTICATED', retryable: false }), { status: 401 });
  };
  const transport = createTransport({ baseUrl: 'http://x.test', session: 'sess-1', fetchImpl: fake() });
  const ok = await transport.stream({ path: '/gateway/stream', lastEventId: '3' });
  assert.equal(ok.status, 200);
  const sentHeaders = responses[0]!.init!.headers as Record<string, string>;
  assert.equal(sentHeaders['last-event-id'], '3');
  assert.equal(sentHeaders.accept, 'text/event-stream');
  await assert.rejects(transport.stream({ path: '/gateway/stream' }), code(PLAYGROUND_ERRORS.RESPONSE));
  await assert.rejects(transport.stream({ path: '/gateway/stream' }), code('E_CLUSTER_UNAUTHENTICATED'));
  await assert.rejects(transport.stream({ path: '/gateway/stream', lastEventId: '' }), code(PLAYGROUND_ERRORS.CURSOR));
});


test('transport bounds response bodies and cancels an oversized stream', async () => {
  assert.throws(() => createTransport({ baseUrl: 'http://x.test', maxResponseBytes: 0 }),
    code(PLAYGROUND_ERRORS.CONFIG));
  const streamed = (status: number, size: number) => {
    const state = { cancelled: false, pulls: 0 };
    const body = new ReadableStream({
      pull(controller) {
        state.pulls += 1;
        controller.enqueue(new TextEncoder().encode('x'.repeat(size)));
        if (state.pulls >= 16) controller.close();
      },
      cancel() { state.cancelled = true; },
    }, { highWaterMark: 0 });
    return { response: { status, headers: new Headers(), body }, state };
  };
  const ok = streamed(200, 64);
  const transport = createTransport({
    baseUrl: 'http://x.test', maxResponseBytes: 12,
    fetchImpl: async () => ok.response as unknown as Response,
  });
  await assert.rejects(() => transport.request({ path: '/gateway/snapshot' }),
    code(PLAYGROUND_ERRORS.RESPONSE));
  assert.equal(ok.state.cancelled, true);
  assert.equal(ok.state.pulls, 1);

  const refused = streamed(409, 64);
  const refusal = createTransport({
    baseUrl: 'http://x.test', maxResponseBytes: 12,
    fetchImpl: async () => refused.response as unknown as Response,
  });
  await assert.rejects(() => refusal.request({ path: '/gateway/snapshot' }),
    code(PLAYGROUND_ERRORS.PROBLEM));
  assert.equal(refused.state.cancelled, true);

  const fitting = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"a":'));
      controller.enqueue(new TextEncoder().encode('1}'));
      controller.close();
    },
  }), { status: 200 });
  const accepted = createTransport({
    baseUrl: 'http://x.test', maxResponseBytes: 64,
    fetchImpl: async () => fitting,
  });
  assert.deepEqual(await accepted.request({ path: '/gateway/snapshot' }), { a: 1 });
});


test('transport falls back to text() and keeps the byte ceiling without a stream', async () => {
  const plain = createTransport({
    baseUrl: 'http://x.test', maxResponseBytes: 64,
    fetchImpl: async () => bad({
      status: 200, headers: new Headers(), text: async () => JSON.stringify({ ok: true }),
    }),
  });
  assert.deepEqual(await plain.request({ path: '/gateway/snapshot' }), { ok: true });

  const oversized = createTransport({
    baseUrl: 'http://x.test', maxResponseBytes: 4,
    fetchImpl: async () => bad({
      status: 200, headers: new Headers(), text: async () => JSON.stringify({ ok: true }),
    }),
  });
  await assert.rejects(() => oversized.request({ path: '/gateway/snapshot' }),
    code(PLAYGROUND_ERRORS.RESPONSE));
});

test('normaliseBaseUrl refuses embedded credentials', () => {
  assert.throws(() => normaliseBaseUrl('https://user:secret@example.test'), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => normaliseBaseUrl('https://user@example.test'), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => normaliseBaseUrl('https://:secret@example.test'), code(PLAYGROUND_ERRORS.CONFIG));
});

test('a response body stream failure is reported as E_PLAYGROUND_NETWORK', async () => {
  const transport = createTransport({
    baseUrl: 'http://x.test',
    fetchImpl: async () => bad({
      status: 200,
      headers: new Headers(),
      body: new ReadableStream({
        pull(controller) { controller.error(new Error('body broke')); },
      }, { highWaterMark: 0 }),
    }),
  });
  await assert.rejects(() => transport.request({ path: '/gateway/snapshot' }),
    (err: unknown) => {
      const failure = err as { code?: unknown; message?: string };
      return failure.code === PLAYGROUND_ERRORS.NETWORK && /could not be read/.test(failure.message ?? '');
    });
});
