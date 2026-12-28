import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, ProxyError, fingerprintCredential, createStaffProxy,
  API_SKILL_STAFF_PROXY_SCHEMA, API_SKILL_STAFF_PROXY_METRICS_SCHEMA, STAFF_PROXY_RETRY_DEFAULTS,
} from '../../dist/skills/index.js';

const isCode = (code: string) => (err: unknown): boolean =>
  err instanceof Error && (err as { code?: string }).code === code;

type NodeTransportRequest = {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
};

type ProxyOptions = {
  policy?: unknown;
  transport?: unknown;
  credentials?: Record<string, string>;
  now?: () => number;
  config?: Record<string, unknown>;
  retry?: boolean | Record<string, unknown>;
  sleep?: (ms: number) => unknown;
  random?: () => number;
};

type ScriptEntry = {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  hang?: boolean;
  destroy?: boolean;
  delayMs?: number;
};

const policy = {
  authorize: ({ url, method }: { url: string; method: string }) => {
    const parsed = new URL(url);
    return {
      allowed: parsed.hostname === '127.0.0.1' && (method === 'GET' || method === 'POST'),
      via: 'whitelist',
      host: parsed.hostname,
      rule: { expiresAt: null, grantedBy: 'test:retry' },
    };
  },
};

function nodeTransport() {
  return {
    request(req: NodeTransportRequest) {
      return new Promise<unknown>((resolve, reject) => {
        const url = new URL(req.url);
        const body = req.body === null || req.body === undefined
          ? null
          : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
        const headers: Record<string, string | number> = { ...req.headers, connection: 'close' };
        if (body !== null) {
          headers['content-type'] = headers['content-type'] ?? 'application/json';
          headers['content-length'] = Buffer.byteLength(body);
        }
        const client = httpRequest({
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: req.method,
          headers,
          timeout: req.timeoutMs as number,
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown = text;
            try { parsed = JSON.parse(text); } catch { /* keep text */ }
            resolve({ status: res.statusCode, headers: res.headers, body: parsed });
          });
        });
        client.on('timeout', () => {
          const err = new Error('timed out');
          (err as Error & { code?: string }).code = 'ETIMEDOUT';
          client.destroy(err);
        });
        client.on('error', reject);
        if (body !== null) client.write(body);
        client.end();
      });
    },
  };
}

// A real local HTTP listener whose scripted responses are consumed in order.
// Each entry is `{ status, headers, body }`, `{ hang: true }` or `{ destroy: true }`.
async function scriptedServer(script: ScriptEntry[]) {
  const hits: Array<{ method: string | undefined; url: string | undefined }> = [];
  let connections = 0;
  const pending: ScriptEntry[] = [...script];
  const server = createServer((req, res) => {
    hits.push({ method: req.method, url: req.url });
    req.resume();
    const next: ScriptEntry = pending.shift() ?? { status: 200, body: { ok: true } };
    if (next.hang) return;
    if (next.destroy) {
      req.socket.destroy();
      return;
    }
    const delay = next.delayMs ?? 0;
    const timer = setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      const headers = { 'content-type': 'application/json', ...(next.headers ?? {}) };
      res.writeHead(next.status ?? 200, headers);
      res.end(JSON.stringify(next.body ?? { ok: true }));
    }, delay);
    res.on('close', () => clearTimeout(timer));
  });
  server.on('connection', () => { connections += 1; });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    connections: () => connections,
    close: () => new Promise<void>((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function makeProxy(options: ProxyOptions) {
  return createStaffProxy({
    policy,
    transport: nodeTransport(),
    credentials: { alice: fingerprintCredential('alice', 'good') },
    now: () => 1_000_000,
    ...options,
  });
}

test('RETRY defaults, validation and disabled policy are explicit', async () => {
  assert.equal(API_SKILL_STAFF_PROXY_METRICS_SCHEMA, 'operon.apiskill.staff-proxy.metrics/v1');
  assert.deepEqual({ ...STAFF_PROXY_RETRY_DEFAULTS }, {
    maxRetries: 2,
    baseDelayMs: 200,
    throttleBaseDelayMs: 1000,
    maxDelayMs: 2000,
    jitterRatio: 0.5,
    readMethods: ['GET', 'HEAD', 'OPTIONS'],
    retryStatuses: [429, 500, 502, 503, 504],
    retryOnTimeout: true,
    budgetCapacity: 500,
    throttleRetryCost: 5,
    transientRetryCost: 14,
    budgetReplenishPerCall: 1,
  });
  assert.equal(Object.isFrozen(STAFF_PROXY_RETRY_DEFAULTS), true);

  const base = { policy, transport: nodeTransport() };
  assert.throws(() => createStaffProxy({ ...base, sleep: 'x' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createStaffProxy({ ...base, random: 1 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createStaffProxy({ ...base, retry: 'x' }), isCode(API_SKILL_ERRORS.INPUT));
  for (const retry of [
    { maxRetries: -1 }, { maxRetries: 11 }, { maxRetries: 1.5 },
    { baseDelayMs: -1 }, { baseDelayMs: 1.5 },
    { throttleBaseDelayMs: -1 }, { throttleBaseDelayMs: 1.5 },
    { maxDelayMs: -1 }, { maxDelayMs: 1.5 },
    { jitterRatio: -0.1 }, { jitterRatio: 1.1 }, { jitterRatio: Number.NaN }, { jitterRatio: '0.5' },
    { readMethods: [] }, { readMethods: [1] }, { readMethods: [' '] },
    { retryStatuses: [] }, { retryStatuses: [399] }, { retryStatuses: [600] }, { retryStatuses: ['429'] },
    { retryOnTimeout: 'yes' },
    { budgetCapacity: -1 }, { throttleRetryCost: -1 }, { transientRetryCost: 1.5 }, { budgetReplenishPerCall: -1 },
  ]) {
    assert.throws(() => createStaffProxy({ ...base, retry }), isCode(API_SKILL_ERRORS.INPUT), JSON.stringify(retry));
  }

  const server = await scriptedServer([
    { status: 503, body: { fault: 'unavailable' } },
    { status: 404, body: { missing: true } },
  ]);
  try {
    const sleeps: number[] = [];
    const disabled = makeProxy({ transport: nodeTransport(), sleep: (ms) => { sleeps.push(ms); }, retry: false });
    disabled.open({ sessionId: 's1', principal: 'alice', token: 'good' });
    const first = await disabled.call({ sessionId: 's1', method: 'GET', url: `${server.url}/items` });
    assert.equal(first.status, 503);
    assert.equal(first.attempts, 1);
    assert.equal(first.retries, 0);
    assert.equal(first.schema, API_SKILL_STAFF_PROXY_SCHEMA);
    assert.deepEqual(sleeps, [] as number[]);
    assert.equal(server.hits.length, 1);
    const metrics = disabled.metrics();
    assert.equal(Object.isFrozen(metrics), true);
    assert.equal(metrics.calls, 1);
    assert.equal(metrics.attempts, 1);
    assert.equal(metrics.retries, 0);
    assert.equal(metrics.exhausted, 1);
    assert.equal(metrics.recovered, 0);
    assert.equal(metrics.budgetBlocked, 0);
    assert.equal(metrics.retryTokens, 500);
    assert.equal(metrics.retryBudgetCapacity, 500);
    assert.equal(disabled.audit().length, 1);
    assert.equal(disabled.audit()[0]!.attempts, 1);
    assert.equal(disabled.audit()[0]!.retries, 0);

    // maxRetries 0 is enabled policy with no retry budget: a 404 is not a fault and
    // replenishes one token without ever sleeping.
    const zero = makeProxy({
      sleep: (ms) => { sleeps.push(ms); }, retry: { maxRetries: 0 }, random: () => 0,
    });
    zero.open({ sessionId: 's2', principal: 'alice', token: 'good' });
    const missing = await zero.call({ sessionId: 's2', method: 'GET', url: `${server.url}/missing` });
    assert.equal(missing.status, 404);
    assert.equal(missing.attempts, 1);
    assert.equal(zero.metrics().exhausted, 0);
    assert.equal(zero.metrics().retryTokens, 500);
    assert.deepEqual(sleeps, [] as number[]);
  } finally {
    await server.close();
  }
});

test('RETRY recovers reads from 429 Retry-After and 5xx with jittered backoff and audit', async () => {
  const server = await scriptedServer([
    { status: 429, headers: { 'Retry-After': '2' }, body: { fault: 'throttle' } },
    { status: 503, body: { fault: 'busy' } },
    { status: 200, body: { ok: true, id: 'item-1' } },
  ]);
  try {
    const sleeps: number[] = [];
    const proxy = makeProxy({
      retry: { maxRetries: 3, baseDelayMs: 200, maxDelayMs: 5000, jitterRatio: 0.5 },
      sleep: (ms) => { sleeps.push(ms); },
      random: () => 0.5,
    });
    proxy.open({ sessionId: 'r1', principal: 'alice', token: 'good', runId: 'run-resilience' });
    const result = await proxy.call({ sessionId: 'r1', method: 'GET', url: `${server.url}/items?q=1` });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ok: true, id: 'item-1' });
    assert.equal(result.attempts, 3);
    assert.equal(result.retries, 2);
    // Retry-After 2 s is honoured verbatim; the next retry is 200 * 2 = 400 ms window
    // with equal jitter at random 0.5 => 400 * (0.5 + 0.25) = 300 ms.
    assert.deepEqual(sleeps, [2000, 300]);
    assert.equal(server.hits.length, 3);
    assert.equal(server.hits[0]!.method, 'GET');
    const metrics = proxy.metrics();
    assert.equal(metrics.calls, 1);
    assert.equal(metrics.attempts, 3);
    assert.equal(metrics.retries, 2);
    assert.equal(metrics.rateLimited, 1);
    assert.equal(metrics.serverErrors, 1);
    assert.equal(metrics.timeouts, 0);
    assert.equal(metrics.recovered, 1);
    assert.equal(metrics.exhausted, 0);
    assert.equal(metrics.backoffMs, 2300);
    assert.equal(metrics.retryTokens, 500 - 5 - 14 + 1);
    const audit = proxy.audit();
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.decision, 'allow');
    assert.equal(audit[0]!.attempts, 3);
    assert.equal(audit[0]!.retries, 2);
    assert.equal(audit[0]!.code, null);
    assert.equal(audit[0]!.exchangeId, result.exchangeId);
    assert.equal(proxy.auditJsonl().split('\n').length, 1);
  } finally {
    await server.close();
  }
});

test('RETRY caps exponential backoff, exhausts on persistent 5xx and keeps the final response', async () => {
  const server = await scriptedServer([
    { status: 500 }, { status: 502 }, { status: 503 }, { status: 504 }, { status: 500 }, { status: 200 },
  ]);
  try {
    const sleeps: number[] = [];
    const proxy = makeProxy({
      retry: { maxRetries: 4, baseDelayMs: 100, maxDelayMs: 250, jitterRatio: 0.5 },
      sleep: (ms) => { sleeps.push(ms); },
      random: () => 1,
    });
    proxy.open({ sessionId: 'e1', principal: 'alice', token: 'good' });
    const result = await proxy.call({ sessionId: 'e1', method: 'GET', url: `${server.url}/persistent` });
    assert.equal(result.status, 500);
    assert.equal(result.attempts, 5);
    assert.equal(result.retries, 4);
    assert.deepEqual(sleeps, [100, 200, 250, 250]);
    const metrics = proxy.metrics();
    assert.equal(metrics.serverErrors, 4);
    assert.equal(metrics.exhausted, 1);
    assert.equal(metrics.recovered, 0);
    assert.equal(metrics.retryTokens, 500 - 14 * 4);
    assert.equal(metrics.backoffMs, 800);
    assert.equal(proxy.audit().length, 1);
    assert.equal(proxy.audit()[0]!.attempts, 5);
    assert.equal(proxy.audit()[0]!.retries, 4);
    assert.equal(server.hits.length, 5);
  } finally {
    await server.close();
  }
});

test('RETRY honours Retry-After dates, clamps server delays and falls back on malformed values', async () => {
  const fixedNow = 1_700_000_000_000;
  const server = await scriptedServer([
    { status: 429, headers: { 'Retry-After': new Date(fixedNow + 3000).toUTCString() } },
    { status: 429, headers: { 'Retry-After': 'soon' } },
    { status: 200, body: { ok: true } },
  ]);
  try {
    const sleeps: number[] = [];
    const proxy = createStaffProxy({
      policy,
      transport: nodeTransport(),
      credentials: { alice: fingerprintCredential('alice', 'good') },
      now: () => fixedNow,
      retry: { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000, jitterRatio: 0 },
      sleep: (ms: number) => { sleeps.push(ms); },
      random: () => 0,
    });
    proxy.open({ sessionId: 'd1', principal: 'alice', token: 'good' });
    const result = await proxy.call({ sessionId: 'd1', method: 'GET', url: `${server.url}/directed` });
    assert.equal(result.status, 200);
    assert.deepEqual(sleeps, [1000, 1000]);
    assert.equal(proxy.metrics().rateLimited, 2);
    assert.equal(proxy.metrics().recovered, 1);
  } finally {
    await server.close();
  }

  // Header shapes that cannot carry a Retry-After delay: absent headers, an array
  // and a non-string value all fall back to exponential backoff.
  const shapes = [
    { status: 429, headers: null },
    { status: 429, headers: { 'Retry-After': ['1', '2'] } },
    { status: 429, headers: { 'Retry-After': 5 } },
    { status: 200, body: { ok: true } },
  ];
  const sleeps: number[] = [];
  let index = 0;
  const injected = createStaffProxy({
    policy,
    transport: { request: async () => shapes[index++] },
    credentials: { alice: fingerprintCredential('alice', 'good') },
    now: () => 42,
    retry: {
      maxRetries: 3, baseDelayMs: 10, throttleBaseDelayMs: 20, maxDelayMs: 100, jitterRatio: 0.5,
    },
    sleep: (ms: number) => { sleeps.push(ms); },
    random: () => 0,
  });
  injected.open({ sessionId: 'd2', principal: 'alice', token: 'good' });
  const done = await injected.call({ sessionId: 'd2', method: 'GET', url: 'http://127.0.0.1/headers' });
  assert.equal(done.status, 200);
  // Throttling retries use throttleBaseDelayMs (20 ms window doubling), equal jitter
  // at random 0 halves each window: [10, 20, 40].
  assert.deepEqual(sleeps, [10, 20, 40]);
  assert.equal(injected.metrics().rateLimited, 3);
});

test('TIMEOUT reads retry and recover, exhausted reads throw, and writes are never retried', async () => {
  const server = await scriptedServer([
    { hang: true },
    { status: 200, body: { ok: true } },
    { hang: true },
    { hang: true },
    { hang: true },
    { status: 503, body: { fault: 'write' } },
    { status: 429, body: { fault: 'write-throttle' } },
    { hang: true },
  ]);
  try {
    const sleeps: number[] = [];
    const recovered = makeProxy({
      config: { timeoutMs: 30 },
      retry: { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 },
      sleep: (ms) => { sleeps.push(ms); },
      random: () => 0.5,
    });
    recovered.open({ sessionId: 't1', principal: 'alice', token: 'good' });
    const first = await recovered.call({ sessionId: 't1', method: 'GET', url: `${server.url}/slow` });
    assert.equal(first.status, 200);
    assert.equal(first.attempts, 2);
    assert.equal(first.retries, 1);
    assert.equal(sleeps.length, 1);
    assert.equal(sleeps[0], 8);
    const recoveredMetrics = recovered.metrics();
    assert.equal(recoveredMetrics.timeouts, 1);
    assert.equal(recoveredMetrics.recovered, 1);
    assert.equal(recoveredMetrics.exhausted, 0);
    assert.equal(recoveredMetrics.retryTokens, 500 - 14 + 1);

    // An exhausted read throws the typed timeout and audits the allow line once.
    const exhausted = makeProxy({
      config: { timeoutMs: 25 },
      retry: { maxRetries: 1, baseDelayMs: 5, maxDelayMs: 5 },
      sleep: () => {},
      random: () => 0,
    });
    exhausted.open({ sessionId: 't2', principal: 'alice', token: 'good' });
    await assert.rejects(exhausted.call({ sessionId: 't2', method: 'GET', url: `${server.url}/hang` }),
      (err) => err instanceof ProxyError && err.code === 'E_EGRESS_TIMEOUT'
        && err.details.attempts === 2 && err.details.retries === 1 && err.details.cause === 'timeout');
    const exhaustedMetrics = exhausted.metrics();
    assert.equal(exhaustedMetrics.attempts, 2);
    assert.equal(exhaustedMetrics.retries, 1);
    assert.equal(exhaustedMetrics.timeouts, 2);
    assert.equal(exhaustedMetrics.exhausted, 1);
    assert.equal(exhaustedMetrics.retryTokens, 500 - 14);
    assert.equal(exhausted.audit().length, 1);
    assert.equal(exhausted.audit()[0]!.code, 'E_EGRESS_TIMEOUT');
    assert.equal(exhausted.audit()[0]!.attempts, 2);

    // retryOnTimeout false: a single attempt, no sleep, still classified exhausted.
    const noTimeoutRetry = makeProxy({
      config: { timeoutMs: 25 },
      retry: { maxRetries: 2, retryOnTimeout: false, baseDelayMs: 5 },
      sleep: () => { throw new Error('must not sleep'); },
      random: () => 0,
    });
    noTimeoutRetry.open({ sessionId: 't3', principal: 'alice', token: 'good' });
    await assert.rejects(noTimeoutRetry.call({ sessionId: 't3', method: 'GET', url: `${server.url}/hang` }),
      isCode('E_EGRESS_TIMEOUT'));
    assert.equal(noTimeoutRetry.metrics().attempts, 1);
    assert.equal(noTimeoutRetry.metrics().timeouts, 1);
    assert.equal(noTimeoutRetry.metrics().exhausted, 1);

    // Non-read methods fail on 503, on 429 and on timeout without a second request.
    const writes = makeProxy({
      config: { timeoutMs: 25 },
      sleep: () => { throw new Error('must not sleep'); },
      random: () => 0,
    });
    writes.open({ sessionId: 't4', principal: 'alice', token: 'good' });
    const beforeHits = server.hits.length;
    const write503 = await writes.call({
      sessionId: 't4', method: 'POST', url: `${server.url}/orders`, body: { item: 'x' },
    });
    assert.equal(write503.status, 503);
    assert.equal(write503.attempts, 1);
    assert.equal(write503.retries, 0);
    const write429 = await writes.call({
      sessionId: 't4', method: 'POST', url: `${server.url}/orders`, body: { item: 'y' },
    });
    assert.equal(write429.status, 429);
    await assert.rejects(writes.call({
      sessionId: 't4', method: 'POST', url: `${server.url}/orders`, body: { item: 'z' },
    }), isCode('E_EGRESS_TIMEOUT'));
    assert.equal(server.hits.length - beforeHits, 3);
    const writeMetrics = writes.metrics();
    assert.equal(writeMetrics.writesNotRetried, 3);
    assert.equal(writeMetrics.exhausted, 0);
    assert.equal(writeMetrics.retries, 0);
    assert.equal(writeMetrics.timeouts, 1);
    assert.equal(writeMetrics.retryTokens, 500);
    assert.equal(writes.audit().length, 3);
    assert.equal(writes.audit()[0]!.attempts, 1);
    assert.equal(writes.audit()[2]!.code, 'E_EGRESS_TIMEOUT');
  } finally {
    await server.close();
  }
});

test('BUDGET blocks retries once tokens run out, denial is fatal and transport errors are not retried', async () => {
  const server = await scriptedServer([
    { status: 429 }, { status: 429 }, { status: 503 },
    { status: 200, body: { ok: true } },
    { destroy: true },
    { status: 200, body: { ok: true } },
  ]);
  try {
    // Throttling retry costs 5 tokens: capacity 5 allows exactly one retry, then
    // the bucket blocks the second and returns the final 429 response.
    const throttle = makeProxy({
      retry: { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 10, budgetCapacity: 5, throttleRetryCost: 5 },
      sleep: () => {},
      random: () => 0,
    });
    throttle.open({ sessionId: 'b1', principal: 'alice', token: 'good' });
    const limited = await throttle.call({ sessionId: 'b1', method: 'GET', url: `${server.url}/limited` });
    assert.equal(limited.status, 429);
    assert.equal(limited.attempts, 2);
    assert.equal(limited.retries, 1);
    const tm = throttle.metrics();
    assert.equal(tm.budgetBlocked, 1);
    assert.equal(tm.retries, 1);
    assert.equal(tm.rateLimited, 1);
    assert.equal(tm.exhausted, 1);
    assert.equal(tm.retryTokens, 0);
    assert.equal(tm.retryBudgetCapacity, 5);
    assert.equal(tm.recovered, 0);

    // Transient retry costs 14 tokens: capacity 10 blocks the first 503 retry.
    const transient = makeProxy({
      retry: { maxRetries: 2, budgetCapacity: 10, transientRetryCost: 14 },
      sleep: () => { throw new Error('must not sleep'); },
      random: () => 0,
    });
    transient.open({ sessionId: 'b2', principal: 'alice', token: 'good' });
    const blocked = await transient.call({ sessionId: 'b2', method: 'GET', url: `${server.url}/blocked` });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.attempts, 1);
    assert.equal(transient.metrics().budgetBlocked, 1);
    assert.equal(transient.metrics().exhausted, 1);
    assert.equal(transient.metrics().retryTokens, 10);

    // A non-retryable response replenishes one token but never exceeds capacity.
    const refill = makeProxy({
      retry: { maxRetries: 0, budgetCapacity: 10, budgetReplenishPerCall: 1 },
      sleep: () => {},
      random: () => 0,
    });
    refill.open({ sessionId: 'b3', principal: 'alice', token: 'good' });
    assert.equal((await refill.call({ sessionId: 'b3', method: 'GET', url: `${server.url}/ok` })).status, 200);
    assert.equal(refill.metrics().retryTokens, 10);
    assert.equal(refill.metrics().recovered, 0);

    // Policy denial makes zero transport attempts and is counted as denied.
    const denied = makeProxy({ sleep: () => {}, random: () => 0 });
    denied.open({ sessionId: 'b4', principal: 'alice', token: 'good' });
    const hitsBefore = server.hits.length;
    await assert.rejects(denied.call({ sessionId: 'b4', method: 'GET', url: 'https://api.example.com/x' }),
      isCode('E_EGRESS_NOT_WHITELISTED'));
    assert.equal(denied.metrics().denied, 1);
    assert.equal(denied.metrics().calls, 0);
    assert.equal(denied.metrics().attempts, 0);
    assert.equal(server.hits.length, hitsBefore);

    // A connection reset (non-timeout transport failure) is mapped and not retried,
    // and does not consume a retry token.
    const broken = makeProxy({
      retry: { maxRetries: 3, baseDelayMs: 1 },
      sleep: () => { throw new Error('must not sleep'); },
      random: () => 0,
    });
    broken.open({ sessionId: 'b5', principal: 'alice', token: 'good' });
    await assert.rejects(broken.call({ sessionId: 'b5', method: 'GET', url: `${server.url}/reset` }),
      (err) => err instanceof ProxyError && err.code === 'E_EGRESS_TRANSPORT'
        && err.details.attempts === 1 && err.details.retries === 0 && err.details.cause === 'transport');
    const bm = broken.metrics();
    assert.equal(bm.transportErrors, 1);
    assert.equal(bm.retries, 0);
    assert.equal(bm.exhausted, 0);
    assert.equal(bm.retryTokens, 500);
    assert.equal(broken.audit()[0]!.code, 'E_EGRESS_TRANSPORT');
  } finally {
    await server.close();
  }
});

test('RETRY configuration can scope methods and uses wall-clock sleep and random by default', async () => {
  const server = await scriptedServer([
    { status: 503 },
    { status: 503 }, { status: 200, body: { ok: true } },
    { status: 503 }, { status: 200, body: { ok: true } },
  ]);
  try {
    // Only POST is treated as a safe read in this policy: GET fails once, POST retries.
    const custom = makeProxy({
      retry: { readMethods: [' post '], maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: () => {},
    });
    custom.open({ sessionId: 'm1', principal: 'alice', token: 'good' });
    const get = await custom.call({ sessionId: 'm1', method: 'GET', url: `${server.url}/get` });
    assert.equal(get.status, 503);
    assert.equal(get.attempts, 1);
    const post = await custom.call({
      sessionId: 'm1', method: 'POST', url: `${server.url}/post`, body: { a: 1 },
    });
    assert.equal(post.status, 200);
    assert.equal(post.attempts, 2);
    assert.equal(post.retries, 1);
    const metrics = custom.metrics();
    assert.equal(metrics.exhausted, 0);
    assert.equal(metrics.serverErrors, 1);
    assert.equal(metrics.recovered, 1);
    assert.equal(metrics.writesNotRetried, 1);

    // Default sleep and random are used when neither is injected; zero delays keep
    // the real timer path fast while still exercising both functions.
    const defaults = createStaffProxy({
      policy,
      transport: nodeTransport(),
      credentials: { alice: fingerprintCredential('alice', 'good') },
      retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
    });
    defaults.open({ sessionId: 'm2', principal: 'alice', token: 'good' });
    const started = Date.now();
    const result = await defaults.call({ sessionId: 'm2', method: 'GET', url: `${server.url}/default` });
    assert.equal(result.status, 200);
    assert.equal(result.attempts, 2);
    assert.equal(result.retries, 1);
    assert.ok(Date.now() - started < 2000);
    assert.equal(defaults.metrics().recovered, 1);
    // A non-object response normalizes like an empty response and is not a fault.
    const emptyProxy = createStaffProxy({
      policy,
      transport: { request: async () => undefined },
      credentials: { alice: fingerprintCredential('alice', 'good') },
      retry: { maxRetries: 1 },
      sleep: () => {},
      random: () => 0,
    });
    emptyProxy.open({ sessionId: 'm3', principal: 'alice', token: 'good' });
    const empty = await emptyProxy.call({ sessionId: 'm3', method: 'GET', url: 'http://127.0.0.1:1/empty' });
    assert.deepEqual([empty.status, empty.body, empty.attempts], [0, null, 1]);
  } finally {
    await server.close();
  }
});
