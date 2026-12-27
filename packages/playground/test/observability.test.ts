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
  RENDER_TAGS,
  RENDER_ATTRS,
  normalizeObservability,
  buildObservabilityModel,
  buildObservabilityPanel,
  createObservabilityClient,
  createTransport,
} from '../dist/index.js';
import type { ObservabilityClient, RenderElement, RenderNode, Transport } from '../dist/index.js';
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
