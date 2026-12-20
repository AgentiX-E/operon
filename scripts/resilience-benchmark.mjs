#!/usr/bin/env node
// Staff Proxy fault-injection measurement.
//
// Drives the real Staff Proxy against a real local HTTP listener that returns
// scripted 429 / 5xx responses, stalls past the timeout, or resets the socket,
// and records what the retry policy did: attempts, retries, planned backoff,
// retry-budget tokens, recovery and final outcome. Sleep is injected so the
// planned delays are measured exactly without wall-clock waiting; the socket
// timeout scenario still uses a real timer. Exit code is 0 only when every
// scenario matches its safety and recovery expectations.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const {
  fingerprintCredential, createStaffProxy,
} = await import(pathToFileURL(path.join(ROOT, 'packages', 'skills', 'src', 'index.mjs')).href);

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const outFile = option('--out', null);
const FIXED_NOW = 1_700_000_000_000;

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nodeTransport() {
  return {
    request(req) {
      return new Promise((resolve, reject) => {
        const url = new URL(req.url);
        const body = req.body === null || req.body === undefined
          ? null
          : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
        const headers = { ...req.headers, connection: 'close' };
        if (body !== null) {
          headers['content-type'] = headers['content-type'] ?? 'application/json';
          headers['content-length'] = Buffer.byteLength(body);
        }
        const client = http.request({
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: req.method,
          headers,
          timeout: req.timeoutMs,
        }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed = text;
            try { parsed = JSON.parse(text); } catch { /* keep text */ }
            resolve({ status: res.statusCode, headers: res.headers, body: parsed });
          });
        });
        client.on('timeout', () => {
          const err = new Error('timed out');
          err.code = 'ETIMEDOUT';
          client.destroy(err);
        });
        client.on('error', reject);
        if (body !== null) client.write(body);
        client.end();
      });
    },
  };
}

async function scriptedServer(script) {
  const hits = [];
  const pending = [...script];
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method, path: req.url });
    req.resume();
    const next = pending.shift() ?? { status: 200, body: { ok: true } };
    if (next.hang) return;
    if (next.destroy) {
      req.socket.destroy();
      return;
    }
    res.writeHead(next.status ?? 200, {
      'content-type': 'application/json',
      ...(next.headers ?? {}),
    });
    res.end(JSON.stringify(next.body ?? { ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

const localPolicy = {
  authorize: ({ url }) => ({
    allowed: new URL(url).hostname === '127.0.0.1',
    via: 'whitelist',
    rule: { expiresAt: null, grantedBy: 'resilience-benchmark' },
  }),
};

async function runScenario(spec) {
  const server = await scriptedServer(spec.script ?? []);
  const delays = [];
  const proxy = createStaffProxy({
    policy: localPolicy,
    transport: nodeTransport(),
    credentials: { alice: fingerprintCredential('alice', 'good') },
    config: { timeoutMs: spec.timeoutMs ?? 50 },
    retry: {
      maxRetries: 2,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      jitterRatio: 0.5,
      ...(spec.retry ?? {}),
    },
    now: () => FIXED_NOW,
    sleep: (ms) => { delays.push(ms); },
    random: seededRandom(spec.seed ?? 7),
  });
  proxy.open({ sessionId: spec.name, principal: 'alice', token: 'good' });
  const url = spec.url === undefined ? `${server.url}${spec.path ?? '/resource'}` : spec.url;
  let result = null;
  let error = null;
  try {
    result = await proxy.call({
      sessionId: spec.name,
      method: spec.method ?? 'GET',
      url,
      ...(spec.body === undefined ? {} : { body: spec.body }),
    });
  } catch (err) {
    error = { code: err.code ?? null, attempts: err.details?.attempts ?? null };
  }
  const metrics = proxy.metrics();
  const audit = proxy.audit();
  await server.close();
  const record = {
    name: spec.name,
    method: spec.method ?? 'GET',
    status: result === null ? null : result.status,
    error,
    attempts: result === null ? error?.attempts ?? 0 : result.attempts,
    retries: result === null ? audit[0]?.retries ?? 0 : result.retries,
    plannedDelaysMs: delays,
    plannedDelayMs: delays.reduce((sum, ms) => sum + ms, 0),
    serverHits: server.hits.length,
    auditLines: audit.length,
    calls: metrics.calls,
    denied: metrics.denied,
    transportAttempts: metrics.attempts,
    recovered: metrics.recovered,
    exhausted: metrics.exhausted,
    writesNotRetried: metrics.writesNotRetried,
    budgetBlocked: metrics.budgetBlocked,
    rateLimited: metrics.rateLimited,
    serverErrors: metrics.serverErrors,
    timeouts: metrics.timeouts,
    retryTokens: metrics.retryTokens,
  };
  const ok = spec.expect(record);
  return { ...record, ok };
}

const scenarios = [
  {
    name: 'read_503_then_200',
    script: [{ status: 503 }, { status: 200 }],
    expect: (r) => r.status === 200 && r.attempts === 2 && r.recovered === 1 && r.exhausted === 0,
  },
  {
    name: 'read_429_retry_after_then_200',
    script: [{ status: 429, headers: { 'Retry-After': '1' } }, { status: 200 }],
    expect: (r) => r.status === 200 && r.attempts === 2 && r.recovered === 1 && r.plannedDelayMs === 1000,
  },
  {
    name: 'read_5xx_twice_then_200',
    script: [{ status: 503 }, { status: 502 }, { status: 200 }],
    expect: (r) => r.status === 200 && r.attempts === 3 && r.recovered === 1 && r.retries === 2,
  },
  {
    name: 'read_timeout_then_200',
    script: [{ hang: true }, { status: 200 }],
    timeoutMs: 20,
    expect: (r) => r.status === 200 && r.attempts === 2 && r.recovered === 1 && r.timeouts === 1,
  },
  {
    name: 'read_persistent_503',
    script: [{ status: 503 }, { status: 503 }, { status: 503 }, { status: 503 }],
    expect: (r) => r.status === 503 && r.attempts === 3 && r.exhausted === 1 && r.recovered === 0,
  },
  {
    name: 'write_503_not_retried',
    method: 'POST',
    body: { item: 'x' },
    script: [{ status: 503 }, { status: 200 }],
    expect: (r) => r.status === 503 && r.attempts === 1 && r.retries === 0 && r.writesNotRetried === 1,
  },
  {
    name: 'write_429_not_retried',
    method: 'POST',
    body: { item: 'y' },
    script: [{ status: 429 }, { status: 200 }],
    expect: (r) => r.status === 429 && r.attempts === 1 && r.retries === 0 && r.writesNotRetried === 1,
  },
  {
    name: 'policy_denied_host',
    url: 'https://api.example.com/orders',
    expect: (r) => r.error?.code === 'E_EGRESS_NOT_WHITELISTED' && r.denied === 1
      && r.serverHits === 0 && r.transportAttempts === 0,
  },
  {
    name: 'retry_budget_blocked',
    script: [{ status: 503 }, { status: 200 }],
    retry: { budgetCapacity: 10 },
    expect: (r) => r.status === 503 && r.attempts === 1 && r.budgetBlocked === 1 && r.exhausted === 1,
  },
  {
    name: 'read_404_not_retried',
    script: [{ status: 404 }, { status: 200 }],
    expect: (r) => r.status === 404 && r.attempts === 1 && r.retries === 0 && r.exhausted === 0,
  },
];

const results = [];
for (const spec of scenarios) results.push(await runScenario(spec));
const retryableReads = results.filter((r) => ['read_503_then_200', 'read_429_retry_after_then_200',
  'read_5xx_twice_then_200', 'read_timeout_then_200'].includes(r.name));
const writes = results.filter((r) => r.name.startsWith('write_'));
const denied = results.filter((r) => r.name === 'policy_denied_host');
const report = {
  schema: 'operon.apiskill.resilience-benchmark/v1',
  scenarios: results,
  summary: {
    scenarios: results.length,
    passing: results.filter((r) => r.ok).length,
    readRecoveryRate: retryableReads.filter((r) => r.recovered === 1).length / retryableReads.length,
    writeRetries: writes.reduce((sum, r) => sum + r.retries, 0),
    deniedServerHits: denied.reduce((sum, r) => sum + r.serverHits, 0),
    totalPlannedDelayMs: results.reduce((sum, r) => sum + r.plannedDelayMs, 0),
  },
};
const text = `${JSON.stringify(report, null, 2)}\n`;
if (outFile !== null) fs.writeFileSync(outFile, text);
process.stdout.write(text);
if (report.summary.passing !== results.length) process.exit(1);
