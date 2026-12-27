import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS,
  OBSERVABILITY_SCHEMA,
  OBSERVABILITY_PATH,
  OBSERVABILITY_LIMIT,
  OBSERVABILITY_STATUSES,
  OBSERVABILITY_DECISIONS,
  OBSERVABILITY_METRIC_KEYS,
  OBSERVABILITY_PAGE_SCHEMA,
  OBSERVABILITY_EXPORT_SCHEMA,
  OBSERVABILITY_EXPORT_FORMATS,
  OBSERVABILITY_QUERY_KEYS,
  OBSERVABILITY_PAGE_LIMIT_DEFAULT,
  OBSERVABILITY_AUDIT_COLUMNS,
  OBSERVABILITY_STREAM_SCHEMA,
  OBSERVABILITY_STREAM_EVENTS,
  OBSERVABILITY_STREAM_RESET_REASONS,
  OBSERVABILITY_STREAM_RETRY_MS,
  OBSERVABILITY_STREAM_HEARTBEAT_MS,
  OBSERVABILITY_STREAM_POLL_MS_DEFAULT,
  OBSERVABILITY_STREAM_POLL_MS_MAX,
  normalizeObservabilityQuery,
  normalizeObservabilityAuditPage,
  normalizeObservabilityAuditExport,
  normalizeObservabilityAuditReset,
  normalizeObservabilityStreamEnd,
  RENDER_TAGS,
  RENDER_ATTRS,
  normalizeObservability,
  buildObservabilityModel,
  buildObservabilityPanel,
  createObservabilityClient,
  createTransport,
} from '../dist/index.js';
import type {
  ObservabilityAuditPage, ObservabilityAuditStreamUpdate, ObservabilityClient, RenderElement, RenderNode,
  Transport,
} from '../dist/index.js';
import { startServer } from './server.ts';

const bad = (value: unknown): never => value as never;

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};
const invalid = (fn: () => unknown, message?: string) => {
  assert.throws(fn, (error: unknown) => {
    assert.ok(code(PLAYGROUND_ERRORS.OBSERVABILITY)(error), message);
    return true;
  });
};

const metrics = (): Record<string, number> => ({
  calls: 3, denied: 1, attempts: 4, retries: 1, rateLimited: 0, serverErrors: 0, timeouts: 0,
  budgetBlocked: 0, recovered: 1, exhausted: 0, writesNotRetried: 0, transportErrors: 0,
  backoffMs: 200, retryTokens: 486, retryBudgetCapacity: 500,
});
const cred = (id: string, status = 'admitted', extra: Record<string, unknown> = {}) => ({
  credentialId: id, principal: 'svc-a', fingerprint: 'a'.repeat(64), status, attempts: 1, updatedAt: 1000, ...extra,
});
const auditRow = (seq: number, decision = 'allow', extra: Record<string, unknown> = {}) => ({
  seq, at: 1000, decision, method: 'GET', host: 'api.example.test', path: '/v1/items', status: 200,
  attempts: 1, retries: 0, code: null, ...extra,
});
const payload = (): Record<string, unknown> => ({
  schema: OBSERVABILITY_SCHEMA,
  version: 1,
  metrics: metrics(),
  credentials: [cred('cred-b'), cred('cred-a', 'hitl', { fingerprint: 'b'.repeat(64), attempts: 3 })],
  audit: [auditRow(2, 'deny', { code: 'E_EGRESS_NOT_WHITELISTED', status: 403 }), auditRow(1)],
});

const LABELS: Record<string, unknown> = Object.freeze({
  'observability.title': 'Observability',
  'observability.version': 'Version',
  'observability.credentials': 'Credentials',
  'observability.audit': 'Audit trail',
  'observability.counts.credentials': 'Credentials',
  'observability.counts.audit': 'Audit entries',
  'observability.none': '—',
  'observability.empty.credentials': 'No credentials',
  'observability.empty.audit': 'No audit entries',
  'observability.metric.calls': 'Calls',
  'observability.metric.retries': 'Retries',
  'observability.column.credentialId': 'Credential',
  'observability.column.principal': 'Principal',
  'observability.column.fingerprint': 'Fingerprint',
  'observability.column.status': 'Status',
  'observability.column.attempts': 'Attempts',
  'observability.column.updatedAt': 'Updated',
  'observability.column.seq': 'Seq',
  'observability.column.decision': 'Decision',
  'observability.column.method': 'Method',
  'observability.column.host': 'Host',
  'observability.column.path': 'Path',
  'observability.column.code': 'Code',
  'observability.status.admitted': 'Admitted',
  'observability.status.hitl': 'Needs human',
  'observability.decision.allow': 'Allowed',
  'observability.decision.deny': 'Denied',
});

const elements = (node: RenderNode): RenderElement[] => node.kind === 'text'
  ? []
  : [node, ...node.children.flatMap(elements)];

const textOf = (node: RenderNode): string => node.kind === 'text'
  ? node.text
  : node.children.map(textOf).join('');

test('observability constants are the closed schema vocabulary', () => {
  assert.equal(OBSERVABILITY_SCHEMA, 'operon.playground.observability/v1');
  assert.equal(OBSERVABILITY_PATH, '/gateway/observability');
  assert.equal(OBSERVABILITY_LIMIT, 200);
  assert.deepEqual([...OBSERVABILITY_STATUSES], ['admitted', 'retry', 'hitl', 'awaiting-human', 'reset']);
  assert.deepEqual([...OBSERVABILITY_DECISIONS], ['allow', 'deny']);
  assert.equal(OBSERVABILITY_METRIC_KEYS.length, 15);
  assert.equal(Object.isFrozen(OBSERVABILITY_STATUSES), true);
  assert.equal(Object.isFrozen(OBSERVABILITY_METRIC_KEYS), true);
});

test('normalizeObservability accepts one closed snapshot, orders rows and hashes content', () => {
  const snapshot = normalizeObservability(payload());
  assert.equal(snapshot.schema, OBSERVABILITY_SCHEMA);
  assert.equal(snapshot.version, 1);
  assert.deepEqual(snapshot.credentials.map((row) => row.credentialId), ['cred-a', 'cred-b']);
  assert.deepEqual(snapshot.audit.map((row) => row.seq), [1, 2]);
  assert.match(snapshot.digest, /^[0-9a-f]{8}$/);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.metrics), true);
  assert.equal(Object.isFrozen(snapshot.credentials), true);
  assert.equal(Object.isFrozen(snapshot.credentials[0]), true);
  assert.equal(Object.isFrozen(snapshot.audit), true);
  assert.equal(Object.isFrozen(snapshot.audit[0]), true);

  const reversed = payload();
  (reversed.credentials as unknown[]).reverse();
  (reversed.audit as unknown[]).reverse();
  const again = normalizeObservability(reversed);
  assert.equal(again.digest, snapshot.digest);
  assert.deepEqual(again.credentials, snapshot.credentials);
  assert.deepEqual(again.audit, snapshot.audit);

  const withNulls = payload();
  withNulls.audit = [auditRow(1, 'deny', { at: null, status: null, retries: 0, code: null })];
  withNulls.credentials = [];
  const empty = normalizeObservability(withNulls);
  assert.equal(empty.audit[0]!.at, null);
  assert.equal(empty.audit[0]!.status, null);
  assert.equal(empty.audit[0]!.method, 'GET');

  assert.equal(normalizeObservability(payload(), { maxRecords: 2 }).version, 1);
});

test('normalizeObservability refuses malformed snapshots, metrics, rows and secrets', () => {
  invalid(() => normalizeObservability(null));
  invalid(() => normalizeObservability([]));
  invalid(() => normalizeObservability(payload(), bad({ maxRecords: 0 })));
  invalid(() => normalizeObservability(payload(), bad({ maxRecords: 1.5 })));
  for (const badValue of [true, '1', null, -1, 1.2]) {
    invalid(() => normalizeObservability(payload(), bad({ maxRecords: badValue })));
  }

  const mutate = (change: (draft: Record<string, unknown>) => void) => {
    const draft = payload();
    change(draft);
    return () => normalizeObservability(draft);
  };
  invalid(() => normalizeObservability(bad({ ...payload(), extra: true })));
  const missing = payload();
  delete missing.version;
  invalid(() => normalizeObservability(missing));
  invalid(mutate((draft) => {
    draft.schema = 'operon.playground.observability/v2';
  }));
  invalid(mutate((draft) => {
    draft.schema = null;
  }));
  invalid(mutate((draft) => {
    draft.version = -1;
  }));
  invalid(mutate((draft) => {
    draft.version = '1';
  }));
  invalid(mutate((draft) => {
    draft.metrics = null;
  }));
  invalid(mutate((draft) => {
    (draft.metrics as Record<string, unknown>).extra = 1;
  }));
  invalid(mutate((draft) => {
    (draft.metrics as Record<string, unknown>).calls = -1;
  }));
  invalid(mutate((draft) => {
    (draft.metrics as Record<string, unknown>).calls = 1.5;
  }));
  invalid(mutate((draft) => {
    (draft.metrics as Record<string, unknown>).retryTokens = 501;
  }));
  invalid(mutate((draft) => {
    draft.credentials = 'no';
  }));
  invalid(mutate((draft) => {
    draft.credentials = [1];
  }));
  invalid(mutate((draft) => {
    draft.credentials = [cred('cred-a'), cred('cred-a')];
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.extra = 1;
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.credentialId = '';
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.principal = ' svc-a';
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.principal = 'svc\n-a';
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.principal = 'Bearer abc';
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.principal = 'github_pat_123';
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.credentialId = 7;
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.fingerprint = 'short';
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.fingerprint = null;
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.status = 'unknown';
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.status = 1;
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.status = null;
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.attempts = -1;
  }));
  invalid(mutate((draft) => {
    (draft.credentials as Record<string, unknown>[])[0]!.updatedAt = 0.5;
  }));
  invalid(mutate((draft) => {
    draft.audit = 'no';
  }));
  invalid(mutate((draft) => {
    draft.audit = [null];
  }));
  invalid(mutate((draft) => {
    draft.audit = [auditRow(1), auditRow(1)];
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.extra = 1;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.method = 'get';
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.method = null;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.host = 'https://api.example.test';
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.host = null;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.path = '/v1/items?token=x';
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.path = 'v1/items';
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.path = `/${'a'.repeat(2048)}`;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.path = null;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.decision = 'block';
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.decision = 1;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.decision = null;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.status = 99;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.status = 600;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.status = 200.5;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.attempts = -1;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.retries = -1;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.retries = 2;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.code = 'sk-live-secret';
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.code = '';
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.at = -1;
  }));
  invalid(mutate((draft) => {
    (draft.audit as Record<string, unknown>[])[0]!.seq = -1;
  }));
  invalid(mutate((draft) => {
    draft.credentials = Array.from({ length: 201 }, (_, index) => cred(`c-${index}`));
  }));
  invalid(mutate((draft) => {
    draft.audit = Array.from({ length: 201 }, (_, index) => auditRow(index));
  }));
  invalid(mutate((draft) => {
    draft.credentials = [cred('cred-a', 'admitted', { fingerprint: 'A'.repeat(64) })];
  }));
});

test('buildObservabilityModel derives counts per status and decision', () => {
  const model = buildObservabilityModel(payload());
  assert.equal(model.snapshot.version, 1);
  assert.deepEqual(model.counts, {
    credentials: 2,
    audit: 2,
    allowed: 1,
    denied: 1,
    byStatus: { admitted: 1, retry: 0, hitl: 1, 'awaiting-human': 0, reset: 0 },
  });
  assert.equal(Object.isFrozen(model), true);
  assert.equal(Object.isFrozen(model.counts), true);
  assert.equal(Object.isFrozen(model.counts.byStatus), true);

  const all = payload();
  all.credentials = OBSERVABILITY_STATUSES.map((status, index) => cred(`c-${index}`, status));
  all.audit = [];
  const counted = buildObservabilityModel(all);
  assert.deepEqual(counted.counts.byStatus, {
    admitted: 1, retry: 1, hitl: 1, 'awaiting-human': 1, reset: 1,
  });
  assert.equal(counted.counts.allowed, 0);
  assert.equal(counted.counts.denied, 0);
  invalid(() => buildObservabilityModel(null));
});

test('buildObservabilityPanel renders overview, credential and audit tables in the closed vocabulary', () => {
  const model = buildObservabilityModel(payload());
  const panel = buildObservabilityPanel(model, LABELS);
  assert.equal(panel.tag, 'section');
  assert.equal(panel.attrs.role, 'region');
  assert.equal(panel.attrs['aria-label'], 'Observability');
  assert.equal(panel.attrs['data-observability-section'], 'overview');
  assert.equal(panel.attrs['data-observability-version'], '1');
  const all = elements(panel);
  for (const element of all) {
    assert.ok((RENDER_TAGS as readonly string[]).includes(element.tag), `tag ${element.tag}`);
    for (const name of Object.keys(element.attrs)) {
      assert.ok((RENDER_ATTRS as readonly string[]).includes(name), `attr ${name}`);
    }
  }
  const overview = all.find((element) => element.tag === 'dl');
  assert.ok(overview);
  const dts = overview.children.filter((node) => node.kind === 'element' && node.tag === 'dt').map(textOf);
  const dds = overview.children.filter((node) => node.kind === 'element' && node.tag === 'dd').map(textOf);
  assert.equal(dts.length, 15);
  assert.equal(dts[0], 'Calls');
  assert.equal(dds[0], '3');
  assert.equal(dts[1], 'observability.metric.denied');
  const heading = all.filter((element) => element.tag === 'h2').map(textOf);
  assert.deepEqual(heading, ['Observability', 'Credentials', 'Audit trail']);
  const summary = all.find((element) => element.tag === 'p');
  assert.ok(summary);
  assert.match(textOf(summary), /Version: 1 \| Credentials: 2 \| Audit entries: 2/);

  const tables = all.filter((element) => element.tag === 'table');
  assert.equal(tables.length, 2);
  assert.equal(tables[0]!.attrs['data-observability-section'], 'credentials');
  assert.equal(tables[0]!.attrs['aria-label'], 'Credentials');
  const credentialRows = elements(tables[0]!).filter((element) => element.tag === 'tr'
    && element.attrs['data-credential-id'] !== undefined);
  assert.deepEqual(credentialRows.map((row) => row.attrs['data-credential-id']), ['cred-a', 'cred-b']);
  assert.deepEqual(credentialRows[0]!.children.map(textOf), [
    'cred-a', 'svc-a', 'b'.repeat(64), 'Needs human', '3', '1000',
  ]);
  const ths = elements(tables[0]!).filter((element) => element.tag === 'th');
  assert.equal(ths.length, 6);
  assert.equal(ths[0]!.attrs.scope, 'col');
  assert.equal(textOf(ths[0]!), 'Credential');

  assert.equal(tables[1]!.attrs['data-observability-section'], 'audit');
  const auditRows = elements(tables[1]!).filter((element) => element.tag === 'tr'
    && element.attrs['data-audit-seq'] !== undefined);
  assert.deepEqual(auditRows.map((row) => row.attrs['data-audit-seq']), ['2', '1'].sort());
  assert.deepEqual(auditRows[0]!.children.map(textOf), [
    '1', 'Allowed', 'GET', 'api.example.test', '/v1/items', '200', '1', '0', '—',
  ]);
  assert.deepEqual(auditRows[1]!.children.map(textOf), [
    '2', 'Denied', 'GET', 'api.example.test', '/v1/items', '403', '1', '0', 'E_EGRESS_NOT_WHITELISTED',
  ]);

  // Null status and code render the catalog's placeholder, never "null".
  const withNulls = payload();
  withNulls.credentials = [];
  withNulls.audit = [auditRow(1, 'deny', { at: null, status: null, code: null })];
  const placeholder = buildObservabilityPanel(buildObservabilityModel(withNulls), LABELS);
  const placeholderCells = elements(placeholder).filter((element) => element.tag === 'tr'
    && element.attrs['data-audit-seq'] === '1')[0]!.children.map(textOf);
  assert.equal(placeholderCells[5], '—');
  assert.equal(placeholderCells[8], '—');

  // Missing catalog entries fall back to the key; a present empty label is refused.
  const fallback = buildObservabilityPanel(model);
  const fallbackHeading = elements(fallback).filter((element) => element.tag === 'h2').map(textOf);
  assert.deepEqual(fallbackHeading, ['observability.title', 'observability.credentials', 'observability.audit']);
  invalid(() => buildObservabilityPanel(model, { 'observability.title': '' }));
  invalid(() => buildObservabilityPanel(model, bad({ 'observability.title': 7 })));
  invalid(() => buildObservabilityPanel(model, bad([])));
  invalid(() => buildObservabilityPanel(bad(null)));
  invalid(() => buildObservabilityPanel(bad({ snapshot: null, counts: {} })));
  invalid(() => buildObservabilityPanel(bad({ snapshot: {}, counts: null })));
  invalid(() => buildObservabilityPanel(bad({ ...model, snapshot: { ...model.snapshot, version: -1 } })));
  invalid(() => buildObservabilityPanel(bad({ ...model, snapshot: { ...model.snapshot, version: 1, credentials: null } })));
  invalid(() => buildObservabilityPanel(bad({ ...model, snapshot: { ...model.snapshot, version: 1, audit: null } })));
  invalid(() => buildObservabilityPanel(bad({ ...model, snapshot: { ...model.snapshot, version: 1, metrics: null } })));
});

test('buildObservabilityPanel renders empty tables with spanning rows', () => {
  const raw = payload();
  raw.credentials = [];
  raw.audit = [];
  const panel = buildObservabilityPanel(buildObservabilityModel(raw), LABELS);
  const cells = elements(panel).filter((element) => element.tag === 'td');
  assert.deepEqual(cells.map(textOf), ['No credentials', 'No audit entries']);
  assert.deepEqual(cells.map((cell) => cell.attrs.colspan), ['6', '9']);
});

test('observability client validates options before any request', () => {
  const transport = createTransport({ baseUrl: 'http://127.0.0.1:1', fetchImpl: async () => new Response('{}') });
  invalid(() => createObservabilityClient(bad(null)));
  invalid(() => createObservabilityClient(bad({})));
  invalid(() => createObservabilityClient(bad({ transport: null })));
  invalid(() => createObservabilityClient(bad({ transport: {} })));
  assert.throws(
    () => createObservabilityClient({ transport, session: 'Bearer x' }),
    code(PLAYGROUND_ERRORS.TOKEN),
  );
  assert.throws(
    () => createObservabilityClient({ transport, session: '' }),
    code(PLAYGROUND_ERRORS.SESSION),
  );
  for (const path of ['/control/observability', 'gateway/observability', '/gateway/observability?x=1', `/${'a'.repeat(400)}`]) {
    invalid(() => createObservabilityClient({ transport, path }));
  }
  invalid(() => createObservabilityClient({ transport, path: bad(7) }));
  invalid(() => createObservabilityClient(bad({ transport, path: null })));
  invalid(() => createObservabilityClient({ transport, maxRecords: 0 }));
  invalid(() => createObservabilityClient({ transport, maxRecords: 1.5 }));
  const minimal = createObservabilityClient({ transport, session: null, path: '/gateway/observability/alt', maxRecords: 5 });
  assert.equal(minimal.latest(), null);
});

test('observability client fetches over a real socket, coalesces concurrent refreshes and enforces monotonic versions', async () => {
  let version = 1;
  let current = payload();
  let calls = 0;
  let hold: (() => void) | null = null;
  const server = await startServer(async (req) => {
    calls += 1;
    if (req.path !== '/gateway/observability') return { status: 404, body: { code: 'E_GATEWAY_ROUTE_UNKNOWN' } };
    if (hold !== null) await new Promise<void>((resolve) => { const release = hold; hold = null; release?.(); resolve(); });
    return { status: 200, body: current };
  });
  try {
    const transport = createTransport({ baseUrl: server.url });
    const client: ObservabilityClient = createObservabilityClient({ transport, session: 'sess-obs-1' });
    const first = await client.refresh();
    assert.equal(first.snapshot.version, 1);
    assert.equal(client.latest(), first);
    assert.equal(server.requests[0]!.method, 'GET');
    assert.equal(server.requests[0]!.path, '/gateway/observability');
    assert.equal(server.requests[0]!.headers['x-operon-session'], 'sess-obs-1');
    assert.equal(server.requests[0]!.headers.authorization, undefined);

    // Same version and same digest: no change, no rewind.
    const same = await client.refresh();
    assert.equal(same, first);

    // Same version with a different digest is a consistency failure.
    current = { ...payload(), metrics: { ...metrics(), calls: 9 } };
    await assert.rejects(client.refresh(), code(PLAYGROUND_ERRORS.OBSERVABILITY));
    assert.equal(client.latest(), first);

    // A newer version replaces the panel.
    version = 2;
    current = { ...payload(), version, audit: [auditRow(3, 'deny', { code: 'E_GATEWAY_ROUTE_UNKNOWN', status: 404 })] };
    const second = await client.refresh();
    assert.equal(second.snapshot.version, 2);
    assert.equal(client.latest(), second);
    assert.notEqual(second.snapshot.digest, first.snapshot.digest);

    // An older version arriving after a newer one is dropped instead of rewinding.
    current = { ...payload(), version: 1 };
    const stale = await client.refresh();
    assert.equal(stale, second);
    assert.equal(client.latest(), second);

    // Concurrent refresh calls share one request and one model.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = await startServer(async (req) => {
      await gate;
      if (req.path !== '/gateway/observability') return { status: 404, body: { code: 'E_GATEWAY_ROUTE_UNKNOWN' } };
      return { status: 200, body: { ...payload(), version: 3 } };
    });
    try {
      const slowTransport = createTransport({ baseUrl: slow.url });
      const single = createObservabilityClient({ transport: slowTransport, session: 'sess-obs-1' });
      const p1 = single.refresh();
      const p2 = single.refresh();
      const p3 = single.refresh();
      assert.equal(single.latest(), null);
      release();
      const results = await Promise.all([p1, p2, p3]);
      assert.equal(results[0], results[1]);
      assert.equal(results[1], results[2]);
      assert.equal(results[0].snapshot.version, 3);
      assert.equal(slow.requests.length, 1);
      // After settlement the single-flight slot is clear again.
      await single.refresh();
      assert.equal(slow.requests.length, 2);
    } finally {
      await slow.close();
    }

    // A named problem document keeps its code; the last good panel stays.
    current = { ...payload(), version: 2 };
    const unwired = await startServer(() => ({ status: 501, body: { code: 'E_GATEWAY_OBSERVABILITY_UNWIRED' } }));
    try {
      const refused = createObservabilityClient({ transport: createTransport({ baseUrl: unwired.url }) });
      await assert.rejects(refused.refresh(), code('E_GATEWAY_OBSERVABILITY_UNWIRED'));
      assert.equal(refused.latest(), null);
    } finally {
      await unwired.close();
    }
  } finally {
    await server.close();
  }
});

test('observability client omits the session header without a handle and refuses credential-shaped snapshots', async () => {
  const leaked = { ...payload(), credentials: [cred('cred-a', 'admitted', { principal: 'Bearer secret' })] };
  const server = await startServer((req) => {
    if (req.path === '/gateway/observability') return { status: 200, body: leaked };
    return { status: 404, body: { code: 'E_GATEWAY_ROUTE_UNKNOWN' } };
  });
  try {
    const transport = createTransport({ baseUrl: server.url });
    const client = createObservabilityClient({ transport });
    await assert.rejects(client.refresh(), code(PLAYGROUND_ERRORS.OBSERVABILITY));
    assert.equal(client.latest(), null);
    assert.equal(server.requests[0]!.headers['x-operon-session'], undefined);
  } finally {
    await server.close();
  }

  // A custom gateway path is honoured; a stub transport without fetch is enough.
  const seen: unknown[] = [];
  const stub: Transport = {
    baseUrl: 'http://stub.invalid',
    request: async (request?: { path: string }) => {
      seen.push(request);
      return payload();
    },
    requestEnvelope: async () => bad({}),
    stream: async () => new Response(''),
  };
  const custom = createObservabilityClient({ transport: stub, path: '/gateway/observability/alt', maxRecords: 5 });
  const model = await custom.refresh();
  assert.equal(model.snapshot.version, 1);
  assert.deepEqual(seen, [{ method: 'GET', path: '/gateway/observability/alt' }]);
});

const pageOf = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: OBSERVABILITY_PAGE_SCHEMA,
  version: 1,
  total: 2,
  oldestSeq: 1,
  newestSeq: 2,
  nextCursor: null,
  audit: [auditRow(1), auditRow(2, 'deny')],
  ...extra,
});

const exportOf = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: OBSERVABILITY_EXPORT_SCHEMA,
  version: 1,
  format: 'ndjson',
  rows: 1,
  body: `${JSON.stringify(auditRow(1))}\n`,
  ...extra,
});

test('audit page and export vocabulary is exported from the playground surface', () => {
  assert.equal(OBSERVABILITY_PAGE_SCHEMA, 'operon.playground.observability.audit-page/v1');
  assert.equal(OBSERVABILITY_EXPORT_SCHEMA, 'operon.playground.observability.audit-export/v1');
  assert.deepEqual([...OBSERVABILITY_EXPORT_FORMATS], ['csv', 'ndjson']);
  assert.deepEqual([...OBSERVABILITY_QUERY_KEYS], ['cursor', 'limit', 'decision', 'method', 'host', 'status', 'format']);
  assert.equal(OBSERVABILITY_PAGE_LIMIT_DEFAULT, 50);
  assert.deepEqual([...OBSERVABILITY_AUDIT_COLUMNS], [
    'seq', 'at', 'decision', 'method', 'host', 'path', 'status', 'attempts', 'retries', 'code',
  ]);
  assert.equal(normalizeObservabilityQuery({ cursor: '1' })!.cursor, 1);
});

test('normalizeObservabilityAuditPage accepts one cursor page and refuses malformed pages', () => {
  const page = normalizeObservabilityAuditPage(pageOf());
  assert.equal(page.schema, OBSERVABILITY_PAGE_SCHEMA);
  assert.equal(page.version, 1);
  assert.equal(page.total, 2);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.audit.map((row) => row.seq), [1, 2]);
  assert.match(page.digest, /^[0-9a-f]{8}$/);
  assert.equal(Object.isFrozen(page), true);
  assert.equal(Object.isFrozen(page.audit), true);
  assert.equal(Object.isFrozen(page.audit[0]), true);

  const paged = normalizeObservabilityAuditPage(pageOf({
    total: 5, oldestSeq: 1, newestSeq: 5, nextCursor: '2', audit: [auditRow(1), auditRow(2)],
  }));
  assert.equal(paged.nextCursor, '2');
  const emptyWindow = normalizeObservabilityAuditPage(pageOf({
    total: 0, oldestSeq: 0, newestSeq: 0, audit: [],
  }));
  assert.deepEqual(emptyWindow.audit, []);
  assert.equal(emptyWindow.oldestSeq, 0);

  const mutate = (change: (draft: Record<string, unknown>) => void) => {
    const draft = pageOf();
    change(draft);
    return () => normalizeObservabilityAuditPage(draft);
  };
  invalid(() => normalizeObservabilityAuditPage(bad(null)));
  invalid(() => normalizeObservabilityAuditPage(bad([])));
  invalid(() => normalizeObservabilityAuditPage(pageOf({ extra: true })));
  const missing = pageOf();
  delete missing.nextCursor;
  invalid(() => normalizeObservabilityAuditPage(missing));
  invalid(mutate((draft) => { draft.schema = 'operon.playground.observability/v1'; }));
  invalid(mutate((draft) => { draft.schema = null; }));
  invalid(mutate((draft) => { draft.version = -1; }));
  invalid(mutate((draft) => { draft.version = '1'; }));
  invalid(mutate((draft) => { draft.total = -1; }));
  invalid(mutate((draft) => { draft.oldestSeq = -1; }));
  invalid(mutate((draft) => { draft.newestSeq = 1.5; }));
  invalid(mutate((draft) => { draft.oldestSeq = 0; draft.newestSeq = 2; }));
  invalid(mutate((draft) => { draft.oldestSeq = 2; draft.newestSeq = 0; }));
  invalid(mutate((draft) => { draft.oldestSeq = 3; draft.newestSeq = 2; }));
  invalid(mutate((draft) => { draft.audit = 'no'; }));
  invalid(mutate((draft) => { draft.audit = [null]; }));
  invalid(mutate((draft) => { draft.audit = [auditRow(2), auditRow(1)]; }));
  invalid(mutate((draft) => { draft.audit = [auditRow(1), auditRow(1)]; }));
  invalid(mutate((draft) => { draft.total = 1; }));
  invalid(mutate((draft) => { draft.oldestSeq = 2; draft.newestSeq = 5; draft.audit = [auditRow(1), auditRow(2)]; }));
  invalid(mutate((draft) => { draft.newestSeq = 2; draft.audit = [auditRow(1), auditRow(3)]; }));
  invalid(mutate((draft) => { draft.nextCursor = 2; }));
  invalid(mutate((draft) => { draft.nextCursor = 'x'; }));
  invalid(mutate((draft) => { draft.nextCursor = '2'; draft.total = 2; }));
  invalid(mutate((draft) => { draft.nextCursor = '1'; draft.total = 5; }));
  invalid(mutate((draft) => {
    draft.audit = []; draft.total = 0; draft.oldestSeq = 0; draft.newestSeq = 0; draft.nextCursor = '1';
  }));
  invalid(mutate((draft) => {
    draft.audit = Array.from({ length: 201 }, (_, index) => auditRow(index + 1));
    draft.total = 201; draft.oldestSeq = 1; draft.newestSeq = 201;
  }));
});

test('normalizeObservabilityAuditExport accepts csv and ndjson documents and refuses inconsistent bodies', () => {
  const csvBody = `${OBSERVABILITY_AUDIT_COLUMNS.join(',')}\n1,1000,allow,GET,api.example.test,/v1/items,200,1,0,\n`;
  const csv = normalizeObservabilityAuditExport(exportOf({
    format: 'csv', rows: 1, body: csvBody,
  }));
  assert.equal(csv.format, 'csv');
  assert.equal(csv.rows, 1);
  assert.equal(csv.body, csvBody);
  assert.match(csv.digest, /^[0-9a-f]{8}$/);
  assert.equal(Object.isFrozen(csv), true);

  const headerOnly = normalizeObservabilityAuditExport(exportOf({
    format: 'csv', rows: 0, body: `${OBSERVABILITY_AUDIT_COLUMNS.join(',')}\n`,
  }));
  assert.equal(headerOnly.rows, 0);
  const emptyNdjson = normalizeObservabilityAuditExport(exportOf({ rows: 0, body: '' }));
  assert.equal(emptyNdjson.body, '');

  const mutate = (change: (draft: Record<string, unknown>) => void) => {
    const draft = exportOf();
    change(draft);
    return () => normalizeObservabilityAuditExport(draft);
  };
  invalid(() => normalizeObservabilityAuditExport(bad(null)));
  invalid(() => normalizeObservabilityAuditExport(exportOf({ extra: 1 })));
  const missing = exportOf();
  delete missing.body;
  invalid(() => normalizeObservabilityAuditExport(missing));
  invalid(mutate((draft) => { draft.schema = OBSERVABILITY_PAGE_SCHEMA; }));
  invalid(mutate((draft) => { draft.schema = null; }));
  invalid(mutate((draft) => { draft.version = -1; }));
  invalid(mutate((draft) => { draft.format = 'xml'; }));
  invalid(mutate((draft) => { draft.format = null; }));
  invalid(mutate((draft) => { draft.format = 5; }));
  invalid(mutate((draft) => { draft.rows = -1; }));
  invalid(mutate((draft) => { draft.rows = '1'; }));
  invalid(mutate((draft) => { draft.body = 5; }));
  invalid(mutate((draft) => { draft.body = `${JSON.stringify(auditRow(1))}`; }));
  invalid(mutate((draft) => { draft.rows = 2; }));
  invalid(mutate((draft) => {
    draft.format = 'csv'; draft.rows = 0; draft.body = `${OBSERVABILITY_AUDIT_COLUMNS.join(',')}\n`;
    draft.rows = 1;
  }));
  invalid(mutate((draft) => {
    draft.format = 'csv'; draft.rows = 0; draft.body = 'seq,at\n';
  }));
  invalid(mutate((draft) => {
    draft.format = 'csv'; draft.rows = 1; draft.body = `seq,at\n${JSON.stringify(auditRow(1))}\n`;
  }));
});

test('observability client pages, walks and exports the audit trail over a real socket', async () => {
  const allRows = [
    auditRow(1), auditRow(2, 'deny', { status: 403 }), auditRow(3), auditRow(4), auditRow(5),
  ];
  const filterRows = (query: Record<string, string>): Record<string, unknown>[] => allRows.filter((row) =>
    (query.decision === undefined || row.decision === query.decision)
    && (query.method === undefined || row.method === query.method)
    && (query.host === undefined || row.host === query.host)
    && (query.status === undefined || row.status === Number(query.status)));
  const servePage = (query: Record<string, string>): Record<string, unknown> => {
    const limit = query.limit === undefined ? 50 : Number(query.limit);
    const cursor = query.cursor === undefined ? 0 : Number(query.cursor);
    const matching = filterRows(query);
    const after = matching.filter((row) => (row.seq as number) > cursor);
    const slice = after.slice(0, limit);
    const last = slice[slice.length - 1];
    return {
      schema: OBSERVABILITY_PAGE_SCHEMA,
      version: 3,
      total: matching.length,
      oldestSeq: 1,
      newestSeq: 5,
      nextCursor: after.length > slice.length ? String(last!.seq) : null,
      audit: slice,
    };
  };
  const server = await startServer((req) => {
    if (req.path !== '/gateway/observability') {
      return { status: 404, body: { code: 'E_GATEWAY_ROUTE_UNKNOWN' } };
    }
    if (req.query.format === 'csv') {
      const matching = filterRows(req.query);
      const body = `${OBSERVABILITY_AUDIT_COLUMNS.join(',')}\n${matching
        .map((row) => OBSERVABILITY_AUDIT_COLUMNS.map((col) => String((row as Record<string, unknown>)[col] ?? '')).join(','))
        .join('\n')}${matching.length > 0 ? '\n' : ''}`;
      return {
        status: 200,
        body: { schema: OBSERVABILITY_EXPORT_SCHEMA, version: 3, format: 'csv', rows: matching.length, body },
      };
    }
    return { status: 200, body: servePage(req.query) };
  });
  try {
    const transport = createTransport({ baseUrl: server.url });
    const client = createObservabilityClient({ transport, session: 'sess-obs-page' });

    const first = await client.page({ limit: 2 });
    assert.deepEqual(first.audit.map((row) => row.seq), [1, 2]);
    assert.equal(first.nextCursor, '2');
    assert.equal(first.total, 5);
    assert.deepEqual(server.requests[0]!.query, { limit: '2' });
    assert.equal(server.requests[0]!.headers['x-operon-session'], 'sess-obs-page');

    // The default request sends no query string at all.
    const defaults = await client.page();
    assert.equal(defaults.audit.length, 5);
    assert.deepEqual(server.requests[1]!.query, {});
    assert.equal(defaults.nextCursor, null);

    const filtered = await client.page({
      cursor: '1', limit: 1, decision: 'deny', method: 'GET', host: 'api.example.test', status: 403,
    });
    assert.deepEqual(filtered.audit.map((row) => row.seq), [2]);
    assert.equal(filtered.audit[0]!.status, 403);
    assert.deepEqual(server.requests[2]!.query, {
      cursor: '1', limit: '1', decision: 'deny', method: 'GET', host: 'api.example.test', status: '403',
    });

    const collected = await client.collectAudit({ limit: 2 });
    assert.deepEqual(collected.map((row) => row.seq), [1, 2, 3, 4, 5]);
    assert.equal(Object.isFrozen(collected), true);
    const resumed = await client.collectAudit({ cursor: '2', limit: 2 });
    assert.deepEqual(resumed.map((row) => row.seq), [3, 4, 5]);

    const exported = await client.exportAudit({
      format: 'csv', decision: 'allow', method: 'GET', host: 'api.example.test', status: 200,
    });
    assert.equal(exported.format, 'csv');
    assert.equal(exported.rows, 4);
    assert.equal(exported.body.split('\n')[0], OBSERVABILITY_AUDIT_COLUMNS.join(','));
    assert.deepEqual(server.requests[server.requests.length - 1]!.query, {
      format: 'csv', decision: 'allow', method: 'GET', host: 'api.example.test', status: '200',
    });

    // A client without a session handle sends no session header.
    const anonymous = createObservabilityClient({ transport });
    await anonymous.page({ limit: 1 });
    assert.equal(server.requests[server.requests.length - 1]!.headers['x-operon-session'], undefined);
  } finally {
    await server.close();
  }
});

test('observability client validates page, walk and export requests before any request', async () => {
  const rows = [auditRow(1), auditRow(2), auditRow(3), auditRow(4), auditRow(5)];
  const server = await startServer((req) => {
    if (req.path === '/gateway/observability') {
      const query = req.query;
      if (query.limit === '99') {
        // A valid page whose retained window has moved past cursor 2.
        return { status: 200, body: pageOf({
          total: 5, oldestSeq: 10, newestSeq: 12, nextCursor: '11', audit: [auditRow(11)],
        }) };
      }
      if (query.limit === '98') {
        // A valid page that repeats the row at cursor 2 instead of following it.
        return { status: 200, body: pageOf({ total: 3, oldestSeq: 1, newestSeq: 5, audit: [auditRow(2)] }) };
      }
      if (query.format === 'csv') {
        return { status: 200, body: exportOf({
          format: 'ndjson', rows: 1, body: `${JSON.stringify(auditRow(1))}\n`,
        }) };
      }
      const limit = query.limit === undefined ? 50 : Number(query.limit);
      const slice = rows.slice(0, limit);
      const nextCursor = rows.length > slice.length ? String(slice[slice.length - 1]!.seq) : null;
      return { status: 200, body: pageOf({
        total: rows.length, oldestSeq: 1, newestSeq: 5, nextCursor, audit: slice,
      }) };
    }
    return { status: 404, body: { code: 'E_GATEWAY_ROUTE_UNKNOWN' } };
  });
  try {
    const transport = createTransport({ baseUrl: server.url });
    const client = createObservabilityClient({ transport, session: 'sess-obs-validate' });
    for (const badPage of [null, 'x', 5, [], { extra: 1 }, { limit: '2' }, { limit: 1.5 },
      { status: '200' }, { cursor: 2 }, { decision: 'maybe' }, { limit: 999 }, { host: 'bad host' },
      { method: 'get' }, { format: 'csv' }]) {
      await assert.rejects(client.page(badPage as never), code(PLAYGROUND_ERRORS.OBSERVABILITY), JSON.stringify(badPage));
    }
    assert.equal(server.requests.length, 0);

    for (const badExport of [null, [], { format: 'xml' }, { format: 'csv', cursor: '1' },
      { format: 'csv', limit: 5 }, { format: 5 }, {}, { format: 'csv', decision: 'nope' }]) {
      await assert.rejects(client.exportAudit(badExport as never), code(PLAYGROUND_ERRORS.OBSERVABILITY),
        JSON.stringify(badExport));
    }
    assert.equal(server.requests.length, 0);

    // The walk validates its own option object before issuing a request.
    for (const badWalk of [null, [], { maxPages: 0 }, { maxPages: 201 }, { maxPages: 1.5 }, { maxPages: '2' }]) {
      await assert.rejects(client.collectAudit(badWalk as never), code(PLAYGROUND_ERRORS.OBSERVABILITY),
        JSON.stringify(badWalk));
    }
    assert.equal(server.requests.length, 0);

    // A window that moved past the cursor is a named refusal.
    await assert.rejects(client.page({ cursor: '2', limit: 99 }), code(PLAYGROUND_ERRORS.OBSERVABILITY));
    // A page that repeats rows at or before the cursor is a named refusal.
    await assert.rejects(client.page({ cursor: '2', limit: 98 }), code(PLAYGROUND_ERRORS.OBSERVABILITY));
    // A walk that exceeds its page bound stops.
    await assert.rejects(client.collectAudit({ limit: 1, maxPages: 1 }), code(PLAYGROUND_ERRORS.OBSERVABILITY));
    // An export whose returned format disagrees with the request is refused.
    await assert.rejects(client.exportAudit({ format: 'csv' }), code(PLAYGROUND_ERRORS.OBSERVABILITY));
    assert.equal(server.requests.length, 4);
  } finally {
    await server.close();
  }
});

const streamFrame = (event: string, data: unknown, id?: string): string =>
  `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const resetOf = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: OBSERVABILITY_STREAM_SCHEMA, reason: 'CURSOR_GAP', oldestSeq: 2, newestSeq: 7, ...extra,
});

const drain = async <T>(iterable: AsyncIterable<T>): Promise<T[]> => {
  const items: T[] = [];
  for await (const item of iterable) items.push(item);
  return items;
};

const pageOfUpdate = (update: ObservabilityAuditStreamUpdate): ObservabilityAuditPage => {
  assert.equal(update.event, 'audit_page');
  return (update as { page: ObservabilityAuditPage }).page;
};

test('audit stream vocabulary and normalisers are exported from the playground surface', () => {
  assert.equal(OBSERVABILITY_STREAM_SCHEMA, 'operon.playground.observability.audit-stream/v1');
  assert.deepEqual([...OBSERVABILITY_STREAM_EVENTS], ['audit_page', 'reset', 'end']);
  assert.deepEqual([...OBSERVABILITY_STREAM_RESET_REASONS], ['CURSOR_GAP']);
  assert.equal(OBSERVABILITY_STREAM_RETRY_MS, 3000);
  assert.equal(OBSERVABILITY_STREAM_HEARTBEAT_MS, 15000);
  assert.equal(OBSERVABILITY_STREAM_POLL_MS_DEFAULT, 250);
  assert.equal(OBSERVABILITY_STREAM_POLL_MS_MAX, 60000);

  const reset = normalizeObservabilityAuditReset(resetOf({ oldestSeq: 3, newestSeq: 7 }));
  assert.equal(reset.schema, OBSERVABILITY_STREAM_SCHEMA);
  assert.equal(reset.reason, 'CURSOR_GAP');
  assert.equal(reset.oldestSeq, 3);
  assert.equal(reset.newestSeq, 7);
  assert.match(reset.digest, /^[0-9a-f]{8}$/);
  assert.equal(Object.isFrozen(reset), true);
  assert.notEqual(normalizeObservabilityAuditReset(resetOf({ oldestSeq: 3, newestSeq: 6 })).digest, reset.digest);

  const end = normalizeObservabilityStreamEnd({ schema: OBSERVABILITY_STREAM_SCHEMA });
  assert.equal(end.schema, OBSERVABILITY_STREAM_SCHEMA);
  assert.match(end.digest, /^[0-9a-f]{8}$/);
  assert.equal(Object.isFrozen(end), true);

  invalid(() => normalizeObservabilityAuditReset(bad(null)));
  invalid(() => normalizeObservabilityAuditReset(bad('text')));
  invalid(() => normalizeObservabilityStreamEnd(bad(null)));
  for (const payload of [
    { schema: null, reason: 'CURSOR_GAP', oldestSeq: 3, newestSeq: 7 },
    { schema: OBSERVABILITY_PAGE_SCHEMA, reason: 'CURSOR_GAP', oldestSeq: 3, newestSeq: 7 },
    { schema: OBSERVABILITY_STREAM_SCHEMA, reason: 'OTHER', oldestSeq: 3, newestSeq: 7 },
    { schema: OBSERVABILITY_STREAM_SCHEMA, reason: null, oldestSeq: 3, newestSeq: 7 },
    { schema: OBSERVABILITY_STREAM_SCHEMA, oldestSeq: 3, newestSeq: 7 },
    { schema: OBSERVABILITY_STREAM_SCHEMA, reason: 'CURSOR_GAP', oldestSeq: 0, newestSeq: 7 },
    { schema: OBSERVABILITY_STREAM_SCHEMA, reason: 'CURSOR_GAP', oldestSeq: 8, newestSeq: 7 },
    { schema: OBSERVABILITY_STREAM_SCHEMA, reason: 'CURSOR_GAP', oldestSeq: 3, newestSeq: 7, extra: 1 },
  ]) {
    invalid(() => normalizeObservabilityAuditReset(payload));
  }
  for (const payload of [
    bad([]), { schema: null }, { schema: OBSERVABILITY_PAGE_SCHEMA },
    { schema: OBSERVABILITY_STREAM_SCHEMA, extra: 1 },
  ]) {
    invalid(() => normalizeObservabilityStreamEnd(payload));
  }
});

test('streamAudit follows validated pages, reset and end frames over a real socket', async () => {
  const pageA = pageOf({
    version: 1, total: 3, oldestSeq: 1, newestSeq: 3, nextCursor: '2',
    audit: [auditRow(1), auditRow(2, 'deny')],
  });
  const pageB = pageOf({
    version: 1, total: 3, oldestSeq: 1, newestSeq: 3, nextCursor: null,
    audit: [auditRow(3)],
  });
  const reset = resetOf({ oldestSeq: 5, newestSeq: 6 });
  const pageC = pageOf({
    version: 2, total: 1, oldestSeq: 5, newestSeq: 6, nextCursor: null,
    audit: [auditRow(6)],
  });
  const raw = 'retry: 3000\n\n'
    + streamFrame('audit_page', pageA, '2')
    + ': keepalive\n\n'
    + streamFrame('audit_page', pageB, '3')
    + streamFrame('reset', reset)
    + streamFrame('audit_page', pageC, '6')
    + streamFrame('end', { schema: OBSERVABILITY_STREAM_SCHEMA });
  const server = await startServer(() => ({
    status: 200, raw, headers: { 'content-type': 'text/event-stream' },
  }));
  try {
    const transport = createTransport({ baseUrl: server.url });
    const client = createObservabilityClient({ transport, session: 'sess-stream' });
    const updates = await drain(client.streamAudit({ limit: 2 }));
    assert.equal(server.requests[0]!.path, '/gateway/observability/stream');
    assert.deepEqual(server.requests[0]!.query, { limit: '2' });
    assert.equal(server.requests[0]!.headers.accept, 'text/event-stream');
    assert.equal(server.requests[0]!.headers['x-operon-session'], 'sess-stream');
    assert.equal(server.requests[0]!.headers.authorization, undefined);
    assert.equal(updates.length, 5);
    const firstPage = pageOfUpdate(updates[0]!);
    assert.deepEqual(firstPage.audit.map((row) => row.seq), [1, 2]);
    assert.equal(firstPage.nextCursor, '2');
    assert.deepEqual(pageOfUpdate(updates[1]!).audit.map((row) => row.seq), [3]);
    assert.equal(updates[2]!.event, 'reset');
    assert.equal((updates[2] as { reset: { oldestSeq: number } }).reset.oldestSeq, 5);
    assert.deepEqual(pageOfUpdate(updates[3]!).audit.map((row) => row.seq), [6]);
    assert.equal(updates[4]!.event, 'end');
    assert.equal((updates[4] as { end: { schema: string } }).end.schema, OBSERVABILITY_STREAM_SCHEMA);
  } finally {
    await server.close();
  }
});

test('streamAudit forwards the cursor and filters and handles an empty stream', async () => {
  const server = await startServer(() => ({
    status: 200, raw: '', headers: { 'content-type': 'text/event-stream' },
  }));
  try {
    const transport = createTransport({ baseUrl: server.url });
    const client = createObservabilityClient({ transport, session: null });
    const updates = await drain(client.streamAudit({
      cursor: '2', decision: 'deny', method: 'GET', host: 'api.example.test', status: 403, limit: 3,
    }));
    assert.deepEqual(updates, []);
    assert.equal(server.requests[0]!.path, '/gateway/observability/stream');
    assert.deepEqual(server.requests[0]!.query, {
      cursor: '2', limit: '3', decision: 'deny', method: 'GET', host: 'api.example.test', status: '403',
    });
    assert.equal(server.requests[0]!.headers['x-operon-session'], undefined);
  } finally {
    await server.close();
  }

  for (const badInput of [bad(null), bad('text'), bad({ extra: 1 }), bad({ limit: 0 }), bad({ cursor: 'x' })]) {
    const transport = createTransport({ baseUrl: 'http://127.0.0.1:1', fetchImpl: async () => new Response('') });
    const client = createObservabilityClient({ transport });
    await assert.rejects(drain(client.streamAudit(badInput)), code(PLAYGROUND_ERRORS.OBSERVABILITY));
  }
});

test('streamAudit refuses malformed frames and cursor regressions', async () => {
  const pageOneTwo = pageOf({
    version: 1, total: 3, oldestSeq: 1, newestSeq: 3, nextCursor: '2',
    audit: [auditRow(1), auditRow(2, 'deny')],
  });
  const serve = async (raw: string, input?: Record<string, unknown>) => {
    const server = await startServer(() => ({
      status: 200, raw, headers: { 'content-type': 'text/event-stream' },
    }));
    try {
      const transport = createTransport({ baseUrl: server.url });
      const client = createObservabilityClient({ transport, session: 'sess-stream' });
      return await drain(client.streamAudit(input));
    } finally {
      await server.close();
    }
  };
  const rejects = async (raw: string, expected: unknown, input?: Record<string, unknown>) => {
    await assert.rejects(serve(raw, input), code(expected), raw);
  };

  await rejects('event: audit_page\ndata: {not json\n\n', PLAYGROUND_ERRORS.SSE);
  await rejects(streamFrame('message', {}), PLAYGROUND_ERRORS.SSE);
  await rejects(streamFrame('audit_page', pageOneTwo), PLAYGROUND_ERRORS.SSE);
  await rejects(streamFrame('audit_page', pageOneTwo, '99'), PLAYGROUND_ERRORS.SSE);
  await rejects(
    streamFrame('audit_page', pageOneTwo, '2')
    + streamFrame('audit_page', pageOf({ total: 1, oldestSeq: 1, newestSeq: 2, audit: [auditRow(2)] }), '2'),
    PLAYGROUND_ERRORS.OBSERVABILITY,
  );
  await rejects(
    streamFrame('audit_page', pageOneTwo, '2')
    + streamFrame('audit_page', pageOf({
      total: 1, oldestSeq: 5, newestSeq: 6, audit: [auditRow(6)],
    }), '6'),
    PLAYGROUND_ERRORS.OBSERVABILITY,
  );
  await rejects(streamFrame('reset', resetOf({ oldestSeq: 5 })), PLAYGROUND_ERRORS.OBSERVABILITY);
  await rejects(
    streamFrame('audit_page', pageOneTwo, '2') + streamFrame('reset', resetOf({ oldestSeq: 2 })),
    PLAYGROUND_ERRORS.OBSERVABILITY,
  );
  await rejects(streamFrame('reset', resetOf({ oldestSeq: 0 })), PLAYGROUND_ERRORS.OBSERVABILITY);
  await rejects(streamFrame('end', { schema: OBSERVABILITY_PAGE_SCHEMA }), PLAYGROUND_ERRORS.OBSERVABILITY);

  // An empty first page carries no id and is accepted; an end frame closes
  // the sequence even if a later frame sits in the same chunk.
  const emptyPage = pageOf({ total: 0, oldestSeq: 0, newestSeq: 0, audit: [] });
  const updates = await serve(
    streamFrame('audit_page', pageOneTwo, '2')
    + streamFrame('audit_page', emptyPage)
    + streamFrame('end', { schema: OBSERVABILITY_STREAM_SCHEMA })
    + streamFrame('audit_page', pageOf({ audit: [auditRow(9)], total: 1, oldestSeq: 9, newestSeq: 9 }), '9'),
  );
  assert.equal(updates.length, 3);
  assert.deepEqual(updates.map((update) => update.event), ['audit_page', 'audit_page', 'end']);
  assert.deepEqual(pageOfUpdate(updates[1]!).audit, []);

  // A caller cursor makes an older page a regression.
  await rejects(
    streamFrame('audit_page', pageOneTwo, '2'),
    PLAYGROUND_ERRORS.OBSERVABILITY,
    { cursor: '2' },
  );
  // A reset must name a gap strictly after the cursor.
  await rejects(
    streamFrame('audit_page', pageOneTwo, '2') + streamFrame('reset', resetOf({ oldestSeq: 3 })),
    PLAYGROUND_ERRORS.OBSERVABILITY,
  );

  // Stopping the iteration early cancels the response body.
  const server = await startServer(() => ({
    status: 200,
    raw: streamFrame('audit_page', pageOneTwo, '2')
      + streamFrame('audit_page', pageOf({
        total: 3, oldestSeq: 1, newestSeq: 3, audit: [auditRow(3)],
      }), '3'),
    headers: { 'content-type': 'text/event-stream' },
  }));
  try {
    const transport = createTransport({ baseUrl: server.url });
    const client = createObservabilityClient({ transport });
    const seen: string[] = [];
    for await (const update of client.streamAudit()) {
      seen.push(update.event);
      break;
    }
    assert.deepEqual(seen, ['audit_page']);
  } finally {
    await server.close();
  }

  // A transport that yields a body-less response is a response refusal.
  const headless: Transport = {
    baseUrl: 'http://stub.invalid',
    request: async () => ({}),
    requestEnvelope: async () => bad({}),
    stream: async () => new Response(null, { status: 200 }),
  };
  const client = createObservabilityClient({ transport: headless });
  await assert.rejects(drain(client.streamAudit()), code(PLAYGROUND_ERRORS.RESPONSE));
});
