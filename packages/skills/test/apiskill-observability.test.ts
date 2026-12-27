import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, ApiSkillError, fingerprintCredential, createStaffProxy,
  createStaffProxyObservabilityPort,
} from '../dist/index.js';
import {
  OBSERVABILITY_METRIC_KEYS, OBSERVABILITY_SCHEMA, OBSERVABILITY_STATUSES,
  normalizeObservability,
} from '../../playground/dist/index.js';
import {
  Gateway, LinkageBus, ViewRegistry, createGatewayServer,
} from '../../gateway/dist/index.js';

const isObsError = (error: unknown): boolean =>
  error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.OBSERVABILITY;

const isInputError = (error: unknown): boolean =>
  error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT;

const metricsOf = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'operon.apiskill.staff-proxy.metrics/v1',
  calls: 0, denied: 0, attempts: 0, retries: 0, rateLimited: 0, serverErrors: 0, timeouts: 0,
  budgetBlocked: 0, recovered: 0, exhausted: 0, writesNotRetried: 0, transportErrors: 0,
  backoffMs: 0, retryTokens: 10, retryBudgetCapacity: 10, ...extra,
});

const auditRow = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  at: 1000, sessionId: 's1', principal: 'alice', tool: 'apiskill.eval',
  method: 'GET', host: 'api.example.test', url: 'https://api.example.test/v1/items',
  exchangeId: 'ex_0123456789abcdef',
  decision: 'allow', via: 'whitelist', rule: null, code: null, attempts: 1, retries: 0,
  status: 200, ...extra,
});

const credentialRow = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  at: 1000, sessionId: 's1', principal: 'alice', verdict: 'admitted',
  fingerprint: 'a'.repeat(64), remaining: null, ...extra,
});

const sourceOf = (overrides: Record<string, unknown> = {}) => ({
  metrics: () => metricsOf(),
  credentialAudit: () => [],
  audit: () => [],
  ...overrides,
});

function makeTransport() {
  return {
    async request(req: unknown) {
      const request = req as {
        url: string; method: string; headers?: Record<string, string>; body?: unknown;
      };
      const body = request.body === null || request.body === undefined
        ? undefined
        : (typeof request.body === 'string' ? request.body : JSON.stringify(request.body));
      const response = await fetch(request.url, {
        method: request.method,
        headers: request.headers ?? {},
        ...(body === undefined ? {} : { body }),
      });
      const text = await response.text();
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* keep text */ }
      return { status: response.status, headers: Object.fromEntries(response.headers), body: parsed };
    },
  };
}

async function withServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: () => new Promise<void>((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

test('Staff Proxy observability port validates wiring and inputs', () => {
  for (const options of [null, 'x', 5, []]) {
    assert.throws(() => createStaffProxyObservabilityPort(options), isInputError);
  }
  for (const missing of ['metrics', 'credentialAudit', 'audit']) {
    const source: Record<string, unknown> = {
      metrics: () => metricsOf(), credentialAudit: () => [], audit: () => [],
    };
    delete source[missing];
    assert.throws(() => createStaffProxyObservabilityPort({ proxy: source }), isInputError);
  }
  assert.throws(() => createStaffProxyObservabilityPort({ proxy: null }), isInputError);
  for (const maxRecords of [0, -1, 1.5, '2', null, 201]) {
    assert.throws(() => createStaffProxyObservabilityPort({
      proxy: sourceOf(), maxRecords,
    }), isInputError);
  }
  const port = createStaffProxyObservabilityPort({ proxy: sourceOf(), maxRecords: 1 });
  for (const session of ['', null, 5]) {
    assert.throws(() => port.snapshot(session as unknown as string), isInputError);
  }
  const snapshot = port.snapshot('s1');
  assert.equal(snapshot.schema, OBSERVABILITY_SCHEMA);
  assert.equal(snapshot.version, 1);
});

test('Staff Proxy observability port refuses malformed metrics', () => {
  for (const metrics of [null, 'x', [], 5]) {
    const port = createStaffProxyObservabilityPort({ proxy: sourceOf({ metrics: () => metrics }) });
    assert.throws(() => port.snapshot('s1'), isObsError);
  }
  const badMetricValues = [
    ['calls', 'x'], ['attempts', 1.5], ['retries', -1],
  ];
  for (const [key, value] of badMetricValues) {
    const port = createStaffProxyObservabilityPort({
      proxy: sourceOf({ metrics: () => metricsOf({ [key as string]: value }) }),
    });
    assert.throws(() => port.snapshot('s1'), isObsError);
  }
  const overBudget = createStaffProxyObservabilityPort({
    proxy: sourceOf({ metrics: () => metricsOf({ retryTokens: 11, retryBudgetCapacity: 10 }) }),
  });
  assert.throws(() => overBudget.snapshot('s1'), isObsError);
});

test('Staff Proxy observability port refuses malformed credential audit rows', () => {
  const portOf = (records: unknown) => createStaffProxyObservabilityPort({
    proxy: sourceOf({ credentialAudit: () => records }),
  });
  for (const records of [null, 'x', {}, 5]) {
    assert.throws(() => portOf(records).snapshot('s1'), isObsError);
  }
  assert.throws(() => portOf([null]).snapshot('s1'), isObsError);
  // Other sessions are skipped before row validation.
  assert.deepEqual(portOf([{ sessionId: 'other' }]).snapshot('s1').credentials, []);

  for (const principal of [null, 5, '', 'x'.repeat(201), ' alice', 'a\nb', 'sk-secret']) {
    assert.throws(() => portOf([credentialRow({ principal })]).snapshot('s1'), isObsError);
  }
  for (const at of [null, 'x', 1.5, -1]) {
    assert.throws(() => portOf([credentialRow({ at })]).snapshot('s1'), isObsError);
  }
  for (const verdict of [null, 5, 'unknown']) {
    assert.throws(() => portOf([credentialRow({ verdict })]).snapshot('s1'), isObsError);
  }
  for (const fingerprint of [5, 'abcd', 'A'.repeat(64), undefined]) {
    assert.throws(() => portOf([credentialRow({ fingerprint })]).snapshot('s1'), isObsError);
  }
  // A null fingerprint is withheld by the gate, not a malformed row.
  const withheld = portOf([credentialRow({ verdict: 'retry', fingerprint: null })])
    .snapshot('s1') as { credentials: Array<Record<string, unknown>> };
  assert.equal(withheld.credentials[0]!.fingerprint, '0'.repeat(64));
  assert.equal(withheld.credentials[0]!.status, 'retry');
  assert.equal(withheld.credentials[0]!.attempts, 1);
});

test('Staff Proxy observability port refuses malformed audit rows', () => {
  const portOf = (records: unknown) => createStaffProxyObservabilityPort({
    proxy: sourceOf({ audit: () => records }),
  });
  for (const records of [null, 'x', {}, 5]) {
    assert.throws(() => portOf(records).snapshot('s1'), isObsError);
  }
  assert.throws(() => portOf([null]).snapshot('s1'), isObsError);
  assert.deepEqual(portOf([auditRow({ sessionId: 'other' })]).snapshot('s1').audit, []);

  for (const decision of [null, 5, 'maybe']) {
    assert.throws(() => portOf([auditRow({ decision })]).snapshot('s1'), isObsError);
  }
  for (const method of [null, 5, '', 'get', 'TOOLONGMETHOD']) {
    assert.throws(() => portOf([auditRow({ method })]).snapshot('s1'), isObsError);
  }
  for (const host of [null, 5, '']) {
    assert.throws(() => portOf([auditRow({ host, url: 'https://x.test/a' })]).snapshot('s1'), isObsError);
  }
  for (const url of [null, 5, '']) {
    assert.throws(() => portOf([auditRow({ url })]).snapshot('s1'), isObsError);
  }
  for (const url of ['not a url', 'foo://bar']) {
    assert.throws(() => portOf([auditRow({ url })]).snapshot('s1'), isObsError);
  }
  for (const status of ['200', 99, 600, 200.5]) {
    assert.throws(() => portOf([auditRow({ status })]).snapshot('s1'), isObsError);
  }
  for (const attempts of ['1', -1, 1.5]) {
    assert.throws(() => portOf([auditRow({ attempts })]).snapshot('s1'), isObsError);
  }
  for (const retries of ['1', -1, 1.5]) {
    assert.throws(() => portOf([auditRow({ retries })]).snapshot('s1'), isObsError);
  }
  assert.throws(() => portOf([auditRow({ attempts: 1, retries: 2 })]).snapshot('s1'), isObsError);
  for (const code of [undefined, 5, '', ' x', 'a\nb', 'x'.repeat(81), 'Bearer secret']) {
    assert.throws(() => portOf([auditRow({ code })]).snapshot('s1'), isObsError);
  }
  for (const at of [null, 'x', 1.5, -1]) {
    assert.throws(() => portOf([auditRow({ at })]).snapshot('s1'), isObsError);
  }

  // Visible edge values: malformed URL sentinel, null at/status/code and omitted counts.
  const sentinel = portOf([auditRow({ host: '', url: '', status: null, code: null })])
    .snapshot('s1') as { audit: Array<Record<string, unknown>> };
  assert.deepEqual(sentinel.audit[0], {
    seq: 1, at: 1000, decision: 'allow', method: 'GET', host: 'invalid', path: '/',
    status: null, attempts: 1, retries: 0, code: null,
  });
  const omitted = portOf([auditRow({ attempts: undefined, retries: undefined, status: undefined })])
    .snapshot('s1') as { audit: Array<Record<string, unknown>> };
  assert.equal(omitted.audit[0]!.attempts, 0);
  assert.equal(omitted.audit[0]!.retries, 0);
  assert.equal(omitted.audit[0]!.status, null);
  const longPath = `/${'a'.repeat(2100)}`;
  const capped = portOf([auditRow({
    host: 'api.example.test', url: `https://api.example.test${longPath}`,
  })]).snapshot('s1') as { audit: Array<Record<string, unknown>> };
  assert.equal((capped.audit[0]!.path as string).length, 2048);
});

test('Staff Proxy observability port orders credentials, caps tables and versions snapshots', () => {
  const audits = [
    credentialRow({ principal: 'bob', fingerprint: 'b'.repeat(64), at: 1001 }),
    credentialRow({ principal: 'alice', fingerprint: 'a'.repeat(64), at: 1002 }),
  ];
  const source = sourceOf({
    credentialAudit: () => audits,
    audit: () => [auditRow({ seq: undefined, at: 1003 }), auditRow({ host: '', url: '', at: 1004 })],
  });
  const port = createStaffProxyObservabilityPort({ proxy: source, maxRecords: 3 });
  const first = port.snapshot('s1') as {
    version: number; credentials: Array<Record<string, unknown>>; audit: Array<Record<string, unknown>>;
  };
  assert.equal(first.version, 1);
  assert.equal(first.credentials.length, 2);
  assert.deepEqual(first.credentials.map((row) => row.principal), ['alice', 'bob']);
  assert.deepEqual(first.audit.map((row) => row.seq), [1, 2]);
  assert.equal(port.snapshot('s1'), first);
  assert.equal(port.snapshot('s2').version, 1);
  audits.push(credentialRow({ principal: 'carol', fingerprint: 'c'.repeat(64), at: 1005 }));
  const second = port.snapshot('s1') as { version: number };
  assert.equal(second.version, 2);
});

test('Staff Proxy observability projects real proxy metrics, credentials and audit over real HTTP', async () => {
  let throttleHits = 0;
  const server = await withServer((req, res) => {
    if (req.url === '/throttle' && throttleHits === 0) {
      throttleHits += 1;
      res.statusCode = 429;
      res.setHeader('retry-after', '0');
      res.end('{}');
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  let clock = 1000;
  const now = () => {
    clock += 1;
    return clock;
  };
  const localPolicy = {
    authorize: ({ url, method }: { url: string; method: string }) => {
      const parsed = new URL(url);
      const local = parsed.hostname === '127.0.0.1';
      return {
        allowed: local && method === 'GET',
        via: 'whitelist',
        host: parsed.hostname,
        rule: { expiresAt: null, grantedBy: 'test:local' },
      };
    },
  };
  const proxy = createStaffProxy({
    policy: localPolicy,
    transport: makeTransport(),
    credentials: { alice: fingerprintCredential('alice', 'good-token') },
    now,
    retry: { baseDelayMs: 0, throttleBaseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
  });
  try {
    const opened = proxy.open({
      sessionId: 's1', principal: 'alice', token: 'good-token',
    }) as { ok?: boolean };
    assert.equal(opened.ok, true);
    const r1 = proxy.open({ sessionId: 's2', principal: 'alice', token: 'bad-1' }) as { status: string };
    const r2 = proxy.open({ sessionId: 's2', principal: 'alice', token: 'bad-2' }) as { status: string };
    const r3 = proxy.open({ sessionId: 's2', principal: 'alice', token: 'bad-3' }) as {
      status: string; interruptId: string;
    };
    const r4 = proxy.open({ sessionId: 's2', principal: 'alice', token: 'bad-4' }) as { status: string };
    assert.deepEqual([r1.status, r2.status, r3.status, r4.status], ['retry', 'retry', 'hitl', 'awaiting-human']);
    const reset = proxy.submitCredential({
      sessionId: 's2', interruptId: r3.interruptId, credential: 'new-token', by: 'bob',
    }) as { status: string };
    assert.equal(reset.status, 'reset');
    const r5 = proxy.open({ sessionId: 's3', principal: 'alice', token: 'bad' }) as { status: string };
    assert.equal(r5.status, 'retry');

    await proxy.call({ sessionId: 's1', method: 'GET', url: `http://127.0.0.1:${server.port}/ok` });
    await assert.rejects(
      proxy.call({ sessionId: 's1', method: 'GET', url: 'https://deny.example.com/x' }),
      (error: unknown) => (error as { code?: string }).code === API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED,
    );
    await assert.rejects(
      proxy.call({ sessionId: 's1', method: 'GET', url: 'not a url' }),
      TypeError,
    );
    await proxy.call({ sessionId: 's1', method: 'GET', url: `http://127.0.0.1:${server.port}/throttle` });

    const port = createStaffProxyObservabilityPort({ proxy });
    const snapshot = normalizeObservability(port.snapshot('s1'));
    assert.equal(snapshot.schema, OBSERVABILITY_SCHEMA);
    assert.equal(snapshot.version, 1);
    const rawMetrics = proxy.metrics() as unknown as Record<string, unknown>;
    for (const key of OBSERVABILITY_METRIC_KEYS) {
      assert.equal(snapshot.metrics[key], rawMetrics[key]);
    }
    assert.equal(snapshot.metrics.calls, 2);
    assert.equal(snapshot.metrics.denied, 2);
    assert.equal(snapshot.metrics.attempts, 3);
    assert.equal(snapshot.metrics.retries, 1);
    assert.equal(snapshot.metrics.rateLimited, 1);
    assert.equal(snapshot.metrics.recovered, 1);

    assert.equal(snapshot.credentials.length, 1);
    const credential = snapshot.credentials[0]!;
    assert.match(credential.credentialId, /^cred_[0-9a-f]{24}$/);
    assert.equal(credential.principal, 'alice');
    assert.equal(credential.fingerprint, fingerprintCredential('alice', 'good-token'));
    assert.equal(credential.status, 'admitted');
    assert.equal(credential.attempts, 1);

    assert.equal(snapshot.audit.length, 4);
    assert.deepEqual(snapshot.audit.map((row) => row.seq), [1, 2, 3, 4]);
    assert.deepEqual(snapshot.audit.map((row) => row.decision), ['allow', 'deny', 'deny', 'allow']);
    assert.deepEqual(snapshot.audit.map((row) => row.method), ['GET', 'GET', 'GET', 'GET']);
    assert.deepEqual(snapshot.audit.map((row) => row.host), [
      '127.0.0.1', 'deny.example.com', 'invalid', '127.0.0.1',
    ]);
    assert.deepEqual(snapshot.audit.map((row) => row.path), ['/ok', '/x', '/', '/throttle']);
    assert.deepEqual(snapshot.audit.map((row) => row.status), [200, null, null, 200]);
    assert.deepEqual(snapshot.audit.map((row) => row.attempts), [1, 0, 0, 2]);
    assert.deepEqual(snapshot.audit.map((row) => row.retries), [0, 0, 0, 1]);
    assert.deepEqual(snapshot.audit.map((row) => row.code), [
      null, API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED, 'ERR_INVALID_URL', null,
    ]);
    const text = JSON.stringify(snapshot);
    for (const secret of ['good-token', 'new-token', 'bad-1', 'bad-3', 'Authorization']) {
      assert.equal(text.includes(secret), false);
    }

    const resetSnapshot = normalizeObservability(port.snapshot('s2'));
    assert.equal(resetSnapshot.credentials.length, 1);
    assert.equal(resetSnapshot.credentials[0]!.status, 'reset');
    assert.equal(resetSnapshot.credentials[0]!.attempts, 4);
    assert.equal(resetSnapshot.credentials[0]!.fingerprint, fingerprintCredential('alice', 'new-token'));
    assert.equal(resetSnapshot.audit.length, 0);

    const retrySnapshot = normalizeObservability(port.snapshot('s3'));
    assert.equal(retrySnapshot.credentials[0]!.status, 'retry');
    assert.equal(retrySnapshot.credentials[0]!.fingerprint, '0'.repeat(64));
    assert.equal(retrySnapshot.credentials[0]!.attempts, 1);

    const again = port.snapshot('s1');
    assert.equal((again as { version: number }).version, snapshot.version);
    const capped = createStaffProxyObservabilityPort({ proxy, maxRecords: 2 });
    const cappedSnapshot = normalizeObservability(capped.snapshot('s1'));
    assert.deepEqual(cappedSnapshot.audit.map((row) => row.seq), [3, 4]);
    assert.equal(normalizeObservability(port.snapshot('s2')).version, 1);

    // Cross the real gateway HTTP adapter with the real port and session.
    const views = new ViewRegistry();
    const gateway = new Gateway({
      views,
      bus: new LinkageBus({ capacity: 8 }),
      observability: port,
    });
    gateway.openSession('s1');
    const httpServer = createGatewayServer({ gateway });
    const listen = await httpServer.listen();
    try {
      const response = await fetch(`${listen.url}/gateway/observability`, {
        headers: { 'x-operon-session': 's1' },
      });
      assert.equal(response.status, 200);
      const body = normalizeObservability(await response.json());
      assert.equal(body.version, snapshot.version);
      assert.equal(body.credentials[0]!.status, 'admitted');
      assert.equal(body.audit.length, 4);
    } finally {
      await httpServer.close();
    }

    await proxy.call({ sessionId: 's1', method: 'GET', url: `http://127.0.0.1:${server.port}/ok` });
    const bumped = normalizeObservability(port.snapshot('s1'));
    assert.equal(bumped.version, 2);
    assert.equal(bumped.metrics.calls, 3);
    assert.equal(bumped.audit.length, 5);
    assert.ok(OBSERVABILITY_STATUSES.includes('reset'));
  } finally {
    await server.close();
  }
});
