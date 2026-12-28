import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, ApiSkillError, fingerprintCredential, createStaffProxy,
  createStaffProxyObservabilityPort,
} from '../../dist/skills/index.js';
import {
  OBSERVABILITY_METRIC_KEYS, OBSERVABILITY_SCHEMA, OBSERVABILITY_STATUSES,
  createTransport, createObservabilityClient,
  normalizeObservability, normalizeObservabilityAuditPage, normalizeObservabilityAuditExport,
} from '../../../playground/dist/index.js';
import {
  Gateway, LinkageBus, ViewRegistry, createGatewayServer,
} from '../../dist/gateway/index.js';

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

const auditSamples = (): Record<string, unknown>[] => [
  auditRow({
    at: 1001, method: 'GET', host: 'api.example.test',
    url: 'https://api.example.test/v1/items', decision: 'allow', status: 200, code: null,
  }),
  auditRow({
    at: 1002, method: 'POST', host: 'api.example.test',
    url: 'https://api.example.test/v1/items', decision: 'deny', status: null,
    code: API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED,
  }),
  auditRow({
    at: 1003, method: 'GET', host: 'other.example.test',
    url: 'https://other.example.test/v2/orders', decision: 'allow', status: 200, code: null,
  }),
  auditRow({
    at: 1004, method: 'GET', host: 'api.example.test',
    url: 'https://api.example.test/v3/orders', decision: 'deny', status: 403, code: 'E_EGRESS_RULE',
  }),
  auditRow({
    at: 1005, method: 'POST', host: 'api.example.test',
    url: 'https://api.example.test/v4/orders', decision: 'allow', status: 201, code: null,
  }),
  auditRow({
    at: 1006, method: 'GET', host: 'api.example.test',
    url: 'https://api.example.test/v5/orders', decision: 'allow', status: 200, code: null,
  }),
];

const queryOf = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  cursor: null, limit: 50, decision: null, method: null, host: null, status: null, format: null,
  ...overrides,
});

test('Staff Proxy observability page and export refuse malformed queries', () => {
  const port = createStaffProxyObservabilityPort({ proxy: sourceOf({ audit: () => auditSamples() }) });
  for (const badQuery of [null, 'q', 5, []]) {
    assert.throws(() => port.page('s1', badQuery as never), isInputError);
    assert.throws(() => port.exportAudit('s1', badQuery as never), isInputError);
  }
  assert.throws(() => port.page('s1', queryOf({ extra: 1 }) as never), isInputError);
  const swapped = queryOf();
  delete swapped.host;
  swapped.extra = 1;
  assert.throws(() => port.page('s1', swapped as never), isInputError);
  const missing = queryOf();
  delete missing.status;
  assert.throws(() => port.page('s1', missing as never), isInputError);

  for (const cursor of [-1, 1.5, '2', 2 ** 53, {}]) {
    assert.throws(() => port.page('s1', queryOf({ cursor }) as never), isInputError, String(cursor));
  }
  for (const limit of [0, 201, 1.5, '5', null]) {
    assert.throws(() => port.page('s1', queryOf({ limit }) as never), isInputError, String(limit));
  }
  assert.throws(() => port.page('s1', queryOf({ decision: 'maybe' }) as never), isInputError);
  assert.throws(() => port.page('s1', queryOf({ decision: 5 }) as never), isInputError);
  assert.throws(() => port.page('s1', queryOf({ method: 'get' }) as never), isInputError);
  assert.throws(() => port.page('s1', queryOf({ method: 5 }) as never), isInputError);
  assert.throws(() => port.page('s1', queryOf({ host: 'bad host' }) as never), isInputError);
  assert.throws(() => port.page('s1', queryOf({ host: 5 }) as never), isInputError);
  for (const status of [99, 600, 1.5, '200']) {
    assert.throws(() => port.page('s1', queryOf({ status }) as never), isInputError, String(status));
  }
  assert.throws(() => port.page('s1', queryOf({ format: 'xml' }) as never), isInputError);
  assert.throws(() => port.page('s1', queryOf({ format: 5 }) as never), isInputError);
  assert.throws(() => port.page('s1', queryOf({ format: 'csv' }) as never), isInputError);
  assert.throws(() => port.exportAudit('s1', queryOf({ format: null }) as never), isInputError);
  assert.throws(() => port.exportAudit('s1', queryOf({ format: 'csv', cursor: 1 }) as never), isInputError);
  assert.throws(() => port.exportAudit('s1', queryOf({ format: 'ndjson', limit: 7 }) as never), isInputError);
  assert.throws(() => port.page('', queryOf() as never), isInputError);
});

test('Staff Proxy observability pages walk the retained audit window by cursor', () => {
  const port = createStaffProxyObservabilityPort({ proxy: sourceOf({ audit: () => auditSamples() }) });
  const snapshot = port.snapshot('s1') as { version: number; audit: unknown[] };
  const first = normalizeObservabilityAuditPage(
    port.page('s1', queryOf({ limit: 2 }) as never),
  );
  assert.equal(first.version, snapshot.version);
  assert.equal(first.total, 6);
  assert.equal(first.oldestSeq, 1);
  assert.equal(first.newestSeq, 6);
  assert.equal(first.nextCursor, '2');
  assert.deepEqual(first.audit.map((row) => row.seq), [1, 2]);
  assert.equal(first.audit[1]!.status, null);
  assert.match(first.digest, /^[0-9a-f]{8}$/);

  const second = normalizeObservabilityAuditPage(
    port.page('s1', queryOf({ cursor: 2, limit: 2 }) as never),
  );
  assert.deepEqual(second.audit.map((row) => row.seq), [3, 4]);
  assert.equal(second.nextCursor, '4');
  assert.equal(second.total, 6);

  const third = normalizeObservabilityAuditPage(
    port.page('s1', queryOf({ cursor: 4, limit: 2 }) as never),
  );
  assert.deepEqual(third.audit.map((row) => row.seq), [5, 6]);
  assert.equal(third.nextCursor, null);

  const past = normalizeObservabilityAuditPage(
    port.page('s1', queryOf({ cursor: 6, limit: 2 }) as never),
  );
  assert.deepEqual(past.audit, []);
  assert.equal(past.nextCursor, null);
  assert.equal(past.total, 6);
  assert.equal(past.oldestSeq, 1);

  const all = normalizeObservabilityAuditPage(
    port.page('s1', queryOf({ cursor: 0, limit: 200 }) as never),
  );
  assert.deepEqual(all.audit.map((row) => row.seq), [1, 2, 3, 4, 5, 6]);
  assert.equal(all.nextCursor, null);

  // A page never advances the snapshot version: unchanged content keeps it 1.
  assert.equal((port.snapshot('s1') as { version: number }).version, 1);

  // An empty session has an empty window; trimming keeps monotonic seq.
  const empty = normalizeObservabilityAuditPage(port.page('s9', queryOf() as never));
  assert.deepEqual(empty.audit, []);
  assert.equal(empty.oldestSeq, 0);
  assert.equal(empty.newestSeq, 0);
  assert.equal(empty.total, 0);
  assert.equal(empty.nextCursor, null);
  assert.equal(empty.version, 1);

  const capped = createStaffProxyObservabilityPort({
    proxy: sourceOf({ audit: () => auditSamples() }), maxRecords: 2,
  });
  const trimmed = normalizeObservabilityAuditPage(
    capped.page('s1', queryOf({ cursor: 2, limit: 50 }) as never),
  );
  assert.deepEqual(trimmed.audit.map((row) => row.seq), [5, 6]);
  assert.equal(trimmed.oldestSeq, 5);
  assert.equal(trimmed.newestSeq, 6);
  assert.equal(trimmed.total, 2);
  assert.equal(trimmed.nextCursor, null);
  assert.equal(trimmed.version, (capped.snapshot('s1') as { version: number }).version);
});

test('Staff Proxy observability pages apply the closed audit filters', () => {
  const port = createStaffProxyObservabilityPort({ proxy: sourceOf({ audit: () => auditSamples() }) });
  const seqsOf = (overrides: Record<string, unknown>): number[] =>
    normalizeObservabilityAuditPage(port.page('s1', queryOf(overrides) as never))
      .audit.map((row) => row.seq);
  assert.deepEqual(seqsOf({}), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(seqsOf({ decision: 'deny' }), [2, 4]);
  assert.deepEqual(seqsOf({ method: 'POST' }), [2, 5]);
  assert.deepEqual(seqsOf({ host: 'other.example.test' }), [3]);
  assert.deepEqual(seqsOf({ status: 200 }), [1, 3, 6]);
  assert.deepEqual(seqsOf({ decision: 'deny', method: 'GET', host: 'api.example.test', status: 403 }), [4]);
  assert.deepEqual(seqsOf({ method: 'DELETE' }), []);

  const filtered = normalizeObservabilityAuditPage(
    port.page('s1', queryOf({ decision: 'allow', cursor: 2, limit: 1 }) as never),
  );
  assert.deepEqual(filtered.audit.map((row) => row.seq), [3]);
  assert.equal(filtered.total, 4);
  assert.equal(filtered.nextCursor, '3');
  assert.equal(filtered.oldestSeq, 1);
  assert.equal(filtered.newestSeq, 6);
});

test('Staff Proxy observability exports CSV and NDJSON with RFC 4180 and formula safety', () => {
  const port = createStaffProxyObservabilityPort({ proxy: sourceOf({ audit: () => auditSamples() }) });
  const csv = normalizeObservabilityAuditExport(
    port.exportAudit('s1', queryOf({ format: 'csv' }) as never),
  );
  assert.equal(csv.format, 'csv');
  assert.equal(csv.rows, 6);
  assert.equal(csv.version, (port.snapshot('s1') as { version: number }).version);
  const lines = csv.body.split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, 7);
  assert.equal(lines[0], 'seq,at,decision,method,host,path,status,attempts,retries,code');
  assert.equal(lines[1], '1,1001,allow,GET,api.example.test,/v1/items,200,1,0,');
  assert.equal(lines[2], `2,1002,deny,POST,api.example.test,/v1/items,,1,0,${API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED}`);

  const ndjson = normalizeObservabilityAuditExport(
    port.exportAudit('s1', queryOf({ format: 'ndjson' }) as never),
  );
  assert.equal(ndjson.rows, 6);
  const records = ndjson.body.split('\n');
  assert.equal(records.pop(), '');
  assert.equal(records.length, 6);
  const firstRow = JSON.parse(records[0] as string) as Record<string, unknown>;
  assert.deepEqual(Object.keys(firstRow), [
    'seq', 'at', 'decision', 'method', 'host', 'path', 'status', 'attempts', 'retries', 'code',
  ]);
  assert.equal(firstRow.seq, 1);
  assert.equal((JSON.parse(records[1] as string) as { status: unknown }).status, null);

  const filtered = normalizeObservabilityAuditExport(
    port.exportAudit('s1', queryOf({ format: 'ndjson', decision: 'deny' }) as never),
  );
  assert.equal(filtered.rows, 2);
  assert.equal(filtered.body.split('\n').length, 3);

  const noneCsv = normalizeObservabilityAuditExport(
    port.exportAudit('s1', queryOf({ format: 'csv', method: 'DELETE' }) as never),
  );
  assert.equal(noneCsv.rows, 0);
  assert.equal(noneCsv.body, 'seq,at,decision,method,host,path,status,attempts,retries,code\n');
  const noneNdjson = normalizeObservabilityAuditExport(
    port.exportAudit('s1', queryOf({ format: 'ndjson', method: 'DELETE' }) as never),
  );
  assert.equal(noneNdjson.rows, 0);
  assert.equal(noneNdjson.body, '');

  // A crafted code exercises RFC 4180 quoting and the formula neutraliser.
  const tricky = createStaffProxyObservabilityPort({
    proxy: sourceOf({
      audit: () => [
        auditRow({ code: 'a,"b"', method: 'GET', host: 'api.example.test', url: 'https://api.example.test/x' }),
        auditRow({ code: '=SUM(A1)', method: 'GET', host: 'api.example.test', url: 'https://api.example.test/y' }),
        auditRow({ code: '-E_X', method: 'GET', host: 'api.example.test', url: 'https://api.example.test/z' }),
        auditRow({ code: '@cmd', method: 'GET', host: 'api.example.test', url: 'https://api.example.test/w' }),
      ],
    }),
  });
  const escaped = normalizeObservabilityAuditExport(
    tricky.exportAudit('s1', queryOf({ format: 'csv' }) as never),
  );
  const escapedLines = escaped.body.split('\n');
  assert.match(escapedLines[1] as string, /,"a,""b"""$/);
  assert.match(escapedLines[2] as string, /,'=SUM\(A1\)$/);
  assert.match(escapedLines[3] as string, /,'-E_X$/);
  assert.match(escapedLines[4] as string, /,'@cmd$/);
});

test('Staff Proxy observability pages and exports cross the gateway route with a live proxy', async () => {
  let clock = 2000;
  const now = () => {
    clock += 10;
    return clock;
  };
  const server = await withServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  const policy = {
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
    policy,
    transport: makeTransport(),
    credentials: { alice: fingerprintCredential('alice', 'good-token') },
    now,
    retry: { baseDelayMs: 0, throttleBaseDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
  });
  try {
    proxy.open({ sessionId: 's1', principal: 'alice', token: 'good-token' });
    await proxy.call({ sessionId: 's1', method: 'GET', url: `http://127.0.0.1:${server.port}/one` });
    await proxy.call({ sessionId: 's1', method: 'GET', url: `http://127.0.0.1:${server.port}/two` });
    await assert.rejects(
      proxy.call({ sessionId: 's1', method: 'GET', url: 'https://deny.example.com/three' }),
      (error: unknown) => (error as { code?: string }).code === API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED,
    );
    await proxy.call({ sessionId: 's1', method: 'GET', url: `http://127.0.0.1:${server.port}/four` });

    const port = createStaffProxyObservabilityPort({ proxy });
    const gateway = new Gateway({
      views: new ViewRegistry(),
      bus: new LinkageBus({ capacity: 8 }),
      observability: port,
    });
    gateway.openSession('s1');
    const httpServer = createGatewayServer({ gateway });
    const listen = await httpServer.listen();
    try {
      const headers = { 'x-operon-session': 's1' };
      const first = normalizeObservabilityAuditPage(await (await fetch(
        `${listen.url}/gateway/observability?limit=2`, { headers },
      )).json() as unknown);
      assert.deepEqual(first.audit.map((row) => row.seq), [1, 2]);
      assert.equal(first.nextCursor, '2');
      assert.equal(first.total, 4);
      assert.equal(first.oldestSeq, 1);
      assert.equal(first.newestSeq, 4);

      const second = normalizeObservabilityAuditPage(await (await fetch(
        `${listen.url}/gateway/observability?limit=2&cursor=${first.nextCursor}`, { headers },
      )).json() as unknown);
      assert.deepEqual(second.audit.map((row) => row.seq), [3, 4]);
      assert.equal(second.nextCursor, null);

      const denied = normalizeObservabilityAuditPage(await (await fetch(
        `${listen.url}/gateway/observability?decision=deny`, { headers },
      )).json() as unknown);
      assert.deepEqual(denied.audit.map((row) => row.seq), [3]);
      assert.equal(denied.total, 1);
      assert.equal(denied.audit[0]!.decision, 'deny');

      const csv = normalizeObservabilityAuditExport(await (await fetch(
        `${listen.url}/gateway/observability?format=csv&method=GET`, { headers },
      )).json() as unknown);
      assert.equal(csv.rows, 4);
      assert.equal(csv.body.split('\n')[0], 'seq,at,decision,method,host,path,status,attempts,retries,code');

      const ndjson = normalizeObservabilityAuditExport(await (await fetch(
        `${listen.url}/gateway/observability?format=ndjson&host=deny.example.com`, { headers },
      )).json() as unknown);
      assert.equal(ndjson.rows, 1);
      assert.equal((JSON.parse(ndjson.body.trim()) as { host: string }).host, 'deny.example.com');

      const mixed = await fetch(`${listen.url}/gateway/observability?format=csv&limit=1`, { headers });
      assert.equal(mixed.status, 400);
      assert.equal((await mixed.json() as { code: string }).code, 'E_GATEWAY_OBSERVABILITY_QUERY');
      const badCursor = await fetch(`${listen.url}/gateway/observability?cursor=x`, { headers });
      assert.equal(badCursor.status, 400);
    } finally {
      await httpServer.close();
    }
  } finally {
    await server.close();
  }
});

const within = async <T>(promise: Promise<T>, label: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), 2000);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

test('Staff Proxy observability watch validates options, queries and session handles', async () => {
  for (const pollMs of [9, 1.5, 'x', null, 60001]) {
    assert.throws(
      () => createStaffProxyObservabilityPort({ proxy: sourceOf(), pollMs }),
      isInputError,
      String(pollMs),
    );
  }
  assert.doesNotThrow(() => createStaffProxyObservabilityPort({ proxy: sourceOf(), pollMs: 10 }));
  const port = createStaffProxyObservabilityPort({ proxy: sourceOf(), pollMs: 10 });
  for (const badQuery of [null, 'q', 5, [], queryOf({ format: 'csv' }), queryOf({ extra: 1 })]) {
    assert.throws(() => port.watch('s1', badQuery as never), isInputError);
  }
  const watch = port.watch('s1', queryOf() as never);
  assert.equal(typeof watch.close, 'function');
  assert.equal(typeof watch[Symbol.asyncIterator], 'function');
  watch.close();
  const badSession = port.watch('', queryOf() as never);
  await assert.rejects(
    within(badSession[Symbol.asyncIterator]().next(), 'the invalid session was not refused'),
    isInputError,
  );
});

test('Staff Proxy observability watch replays the window, follows new rows and ends on close', async () => {
  const rows = auditSamples();
  const port = createStaffProxyObservabilityPort({
    proxy: sourceOf({ audit: () => rows }), pollMs: 10,
  });
  const watch = port.watch('s1', queryOf({ limit: 2 }) as never);
  const iterator = watch[Symbol.asyncIterator]();
  const next = async () => {
    const step = await within(iterator.next(), 'watch produced no update');
    assert.equal(step.done, false);
    return step.value;
  };

  const first = await next();
  assert.equal(first.event, 'audit_page');
  assert.equal(first.id, '2');
  const page1 = normalizeObservabilityAuditPage(first.data);
  assert.deepEqual(page1.audit.map((row) => row.seq), [1, 2]);
  assert.equal(page1.nextCursor, '2');

  const second = await next();
  assert.equal(second.id, '4');
  assert.deepEqual(normalizeObservabilityAuditPage(second.data).audit.map((row) => row.seq), [3, 4]);

  const third = await next();
  assert.equal(third.id, '6');
  assert.equal(normalizeObservabilityAuditPage(third.data).nextCursor, null);

  // A row appended to the proxy audit arrives on a later poll with a new version.
  rows.push(auditRow({
    at: 1007, url: 'https://api.example.test/v6/orders', decision: 'allow', status: 200,
  }));
  const fourth = await next();
  assert.equal(fourth.event, 'audit_page');
  assert.equal(fourth.id, '7');
  const page4 = normalizeObservabilityAuditPage(fourth.data);
  assert.deepEqual(page4.audit.map((row) => row.seq), [7]);
  assert.equal(page4.version, page1.version + 1);
  watch.close();
  const closed = await within(iterator.next(), 'closed watch did not finish');
  assert.equal(closed.done, true);

  // Closing before iteration starts ends without a frame.
  const pre = port.watch('s1', queryOf() as never);
  pre.close();
  assert.equal((await within(pre[Symbol.asyncIterator]().next(), 'pre-closed watch did not finish')).done, true);

  // close() wakes an in-flight poll wait.
  const waiting = port.watch('s-none', queryOf() as never);
  const wit = waiting[Symbol.asyncIterator]();
  const baseline = await within(wit.next(), 'empty watch produced no baseline');
  const baselineValue = baseline.value as { event: string; id?: string | undefined; data: unknown };
  assert.equal(baselineValue.event, 'audit_page');
  assert.equal(baselineValue.id, undefined);
  assert.deepEqual(normalizeObservabilityAuditPage(baselineValue.data).audit, []);
  const pending = wit.next();
  await new Promise<void>((resolve) => { setTimeout(resolve, 30); });
  waiting.close();
  assert.equal((await within(pending, 'close did not wake the poll')).done, true);

  // Filters narrow the streamed pages while total counts matching rows.
  const filtered = port.watch('s1', queryOf({ decision: 'deny', cursor: 2 }) as never);
  const fit = filtered[Symbol.asyncIterator]();
  const fstep = await within(fit.next(), 'filtered watch produced no update');
  const fvalue = fstep.value as { event: string; id?: string | undefined; data: unknown };
  const fpage = normalizeObservabilityAuditPage(fvalue.data);
  assert.deepEqual(fpage.audit.map((row) => row.seq), [4]);
  assert.equal(fpage.total, 2);
  filtered.close();
  assert.equal((await within(fit.next(), 'filtered watch did not finish')).done, true);
});

test('Staff Proxy observability watch emits a reset before rows when the window moved', async () => {
  const port = createStaffProxyObservabilityPort({
    proxy: sourceOf({ audit: () => auditSamples() }), maxRecords: 2, pollMs: 10,
  });
  const watch = port.watch('s1', queryOf({ cursor: 1 }) as never);
  const iterator = watch[Symbol.asyncIterator]();
  const first = await within(iterator.next(), 'gap watch produced no reset');
  assert.equal(first.done, false);
  const reset = first.value;
  assert.equal(reset.event, 'reset');
  assert.equal(reset.id, undefined);
  assert.deepEqual(reset.data, {
    schema: 'operon.playground.observability.audit-stream/v1',
    reason: 'CURSOR_GAP',
    oldestSeq: 5,
    newestSeq: 6,
  });
  const second = await within(iterator.next(), 'gap watch produced no page');
  assert.equal(second.done, false);
  const page = second.value;
  assert.equal(page.event, 'audit_page');
  assert.equal(page.id, '6');
  assert.deepEqual(normalizeObservabilityAuditPage(page.data).audit.map((row) => row.seq), [5, 6]);
  watch.close();
  assert.equal((await within(iterator.next(), 'gap watch did not finish')).done, true);

  // A cursor inside the retained window needs no reset.
  const inside = port.watch('s1', queryOf({ cursor: 4 }) as never);
  const it = inside[Symbol.asyncIterator]();
  const step = await within(it.next(), 'inside watch produced no page');
  assert.equal(step.done, false);
  assert.equal(step.value.event, 'audit_page');
  inside.close();
  assert.equal((await within(it.next(), 'inside watch did not finish')).done, true);
});

test('Staff Proxy audit stream crosses gateway, HTTP and the Playground client over a real socket', async () => {
  const rows: Record<string, unknown>[] = auditSamples();
  const port = createStaffProxyObservabilityPort({
    proxy: sourceOf({ audit: () => rows }), pollMs: 10,
  });
  const gateway = new Gateway({
    views: new ViewRegistry(), bus: new LinkageBus({ capacity: 8 }), observability: port,
  });
  gateway.openSession('s1');
  const server = createGatewayServer({ gateway, streamHeartbeatMs: 25 });
  const listen = await server.listen();
  let shutdown: Promise<void> | null = null;
  try {
    const transport = createTransport({ baseUrl: listen.url });
    const client = createObservabilityClient({ transport, session: 's1' });
    const updates: Array<{ event: string; page?: { audit: readonly { seq: number }[] } }> = [];
    let added = false;
    for await (const update of client.streamAudit({ limit: 2 })) {
      updates.push(update);
      if (update.event !== 'audit_page') continue;
      const last = update.page.audit[update.page.audit.length - 1];
      if (last !== undefined && last.seq === 6 && !added) {
        added = true;
        rows.push(auditRow({
          at: 1007, url: 'https://api.example.test/v6/orders', decision: 'allow', status: 200,
        }));
      }
      if (last !== undefined && last.seq === 7) shutdown = server.close();
    }
    assert.notEqual(shutdown, null);
    await shutdown;
    assert.equal(updates.length, 5);
    assert.deepEqual(updates.map((update) => update.event), [
      'audit_page', 'audit_page', 'audit_page', 'audit_page', 'end',
    ]);
    assert.deepEqual(updates.slice(0, 4).map((update) => update.page?.audit.map((row) => row.seq)), [
      [1, 2], [3, 4], [5, 6], [7],
    ]);
  } finally {
    if (shutdown === null) await server.close();
  }
});
