import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS,
  createTransport,
  createImportEntry,
  INGEST_KINDS,
  EXTRACTOR_STATUSES,
  GATE_REFUSALS,
  IMPORT_BENEFIT_BOUNDARY,
  summarizeExtractors,
} from '../dist/index.js';
import { startHost, ok } from './server.ts';
import type { Handler, Reply, TestServer } from './server.ts';
import type { ImportEntry } from '../dist/index.js';

const bad = (value: unknown): never => value as never;

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};

type Route = Reply | Handler;
type Routes = Record<string, Route>;

const extractors = (over = {}) => ({
  doc: { status: 'done', produced: 2 },
  video: { status: 'pending', produced: 0 },
  code: { status: 'running', produced: 1 },
  ops: { status: 'failed', produced: 0 },
  ...over,
});

const goodGates = [
  { gate: 'safety', passed: true },
  { gate: 'executability', passed: true },
  { gate: 'completeness', passed: true },
  { gate: 'lift', passed: true },
];

const item = (over = {}) => ({ path: 'refund/limit', gates: goodGates, ...over });

function routesFor(over: Routes = {}): Routes {
  return {
    'POST /skills/resources:ingest': ok({ extractors: extractors(), items: [item()] }),
    'GET /skills/wiki': ok({ nodes: [{ path: 'refund', digest: 'sha256:abc', sources: ['doc'], aliases: ['old'] }] }),
    ...over,
  };
}

async function withEntry(
  fn: (ctx: { entry: ImportEntry; host: TestServer & { serve(handler: Handler): void }; routes: Routes }) => Promise<void>,
  over: Routes = {},
): Promise<void> {
  const host = await startHost();
  const routes = routesFor(over);
  host.serve((req) => {
    const key = `${req.method} ${req.path}`;
    if (key in routes) {
      const entry = routes[key]!;
      return typeof entry === 'function' ? entry(req) : entry;
    }
    return { status: 404, body: { code: 'E_CLUSTER_ROUTE_UNKNOWN' } };
  });
  try {
    const transport = createTransport({ baseUrl: host.url, session: 'sess-1' });
    const entry = createImportEntry({ transport });
    await fn({ entry, host, routes });
  } finally {
    await host.close();
  }
}

test('the closed vocabularies and the known benefit boundary are exported', () => {
  assert.deepEqual([...INGEST_KINDS], ['doc', 'video', 'code', 'ops']);
  assert.deepEqual([...EXTRACTOR_STATUSES], ['pending', 'running', 'done', 'failed']);
  assert.deepEqual({ ...GATE_REFUSALS }, {
    safety: 'E_SKILL_UNSAFE',
    executability: 'E_SKILL_UNEXECUTABLE',
    completeness: 'E_SKILL_INCOMPLETE',
    lift: 'E_SKILL_NO_LIFT',
  });
  assert.equal(IMPORT_BENEFIT_BOUNDARY.plateauEntries, 200);
  assert.equal((IMPORT_BENEFIT_BOUNDARY.domains as Readonly<Record<string, unknown>>).UE5, 38.2);
  assert.equal(Object.isFrozen(IMPORT_BENEFIT_BOUNDARY), true);
  assert.equal(createImportEntry, createImportEntry);
  assert.throws(() => createImportEntry({ transport: null as never }), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => createImportEntry(bad(null)), code(PLAYGROUND_ERRORS.CONFIG));
});

test('summarizeExtractors totals each state and the produced count', () => {
  assert.deepEqual({ ...summarizeExtractors(extractors()) }, { pending: 1, running: 1, done: 1, failed: 1, produced: 3 });
  assert.throws(() => summarizeExtractors(null), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => summarizeExtractors({ doc: { status: 'done', produced: 0 } }), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => summarizeExtractors({ ...extractors(), doc: null }), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => summarizeExtractors({ ...extractors(), video: { status: 'weird', produced: 0 } }), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => summarizeExtractors({ ...extractors(), doc: { status: 'done', produced: -1 } }), code(PLAYGROUND_ERRORS.ENTRY));
});

test('ingest validates input and returns extractors, progress, items and refusals', async () => {
  await withEntry(async ({ entry, host, routes }) => {
    await assert.rejects(entry.ingest(bad({ kind: 'doc' })), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.ingest({ uri: 'u', kind: 'audio' }), code(PLAYGROUND_ERRORS.ENTRY));

    assert.equal(entry.getState().phase, 'idle');
    const state = await entry.ingest({ uri: 'https://kb.example/refunds', kind: 'doc' });
    assert.equal(state.phase, 'ingested');
    assert.equal(entry.getState().phase, 'ingested');
    assert.equal(state.progress!.produced, 3);
    assert.equal(state.items[0]!.accepted, true);
    assert.equal(state.items[0]!.refusal, null);
    assert.equal(state.items[0]!.sandbox, null);
    const sent = host.requests[0]!;
    assert.deepEqual(sent.body, { uri: 'https://kb.example/refunds', kind: 'doc' });
    assert.match(sent.headers['idempotency-key'] as string, /^ingest:[0-9a-f]{8}$/);

    routes['POST /skills/resources:ingest'] = ok({
      extractors: extractors(),
      items: [
        {
          path: 'refund/limit',
          gates: [
            { gate: 'safety', passed: true },
            { gate: 'executability', passed: false, code: 'E_SKILL_UNEXECUTABLE' },
          ],
          sandbox: { tier: 'S2', exitCode: -1, stdoutDigest: 'sha256:def' },
        },
        { path: 'refund/partial', gates: [{ gate: 'safety', passed: true }] },
      ],
    });
    const refused = await entry.ingest({ uri: 'u2', kind: 'doc' });
    assert.equal(refused.items[0]!.accepted, false);
    assert.equal(refused.items[0]!.refusal, 'E_SKILL_UNEXECUTABLE');
    assert.deepEqual(refused.items[0]!.sandbox, { tier: 'S2', exitCode: -1, stdoutDigest: 'sha256:def' });
    assert.equal(refused.items[1]!.accepted, false);
    assert.equal(refused.items[1]!.refusal, null);
    assert.equal(refused.items[0]!.gates[1]!.passed, false);
  });
});

test('ingest refuses malformed extractor maps', async () => {
  const cases: [Reply, unknown][] = [
    [ok({ items: [] }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ extractors: null, items: [] }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ extractors: { doc: { status: 'done', produced: 0 } }, items: [] }), PLAYGROUND_ERRORS.ENTRY],
    [ok({ extractors: extractors(), items: 'no' }), PLAYGROUND_ERRORS.ENTRY],
  ];
  for (const [response, expected] of cases) {
    await withEntry(async ({ entry }) => {
      await assert.rejects(entry.ingest({ uri: 'u', kind: 'doc' }), code(expected));
    }, { 'POST /skills/resources:ingest': response });
  }
});

test('gate reports are checked for order, boolean results, named refusals and sandbox shape', async () => {
  const badItems = [
    'not an object',
    { path: '', gates: goodGates },
    { path: 'p', gates: 'no' },
    { path: 'p', gates: [...goodGates, { gate: 'safety', passed: true }] },
    { path: 'p', gates: ['odd'] },
    { path: 'p', gates: [{ gate: 'safety', passed: 'yes' }] },
    { path: 'p', gates: [{ gate: 'lift', passed: true }] },
    { path: 'p', gates: [{ gate: 'safety', passed: true, code: 'E_X' }] },
    { path: 'p', gates: [{ gate: 'safety', passed: false }] },
    { path: 'p', gates: [{ gate: 'safety', passed: false, code: 'E_OTHER' }] },
    { path: 'p', gates: [{ gate: 'safety', passed: false, code: 7 }] },
    { path: 'p', gates: goodGates, sandbox: 'no' },
    { path: 'p', gates: goodGates, sandbox: { tier: 'S9', exitCode: 0, stdoutDigest: 'd' } },
    { path: 'p', gates: goodGates, sandbox: { tier: 'S4', exitCode: -2, stdoutDigest: 'd' } },
    { path: 'p', gates: goodGates, sandbox: { tier: 'S4', exitCode: 0, stdoutDigest: '' } },
  ];
  for (const bad of badItems) {
    await withEntry(async ({ entry }) => {
      await assert.rejects(entry.ingest({ uri: 'u', kind: 'doc' }), code(PLAYGROUND_ERRORS.ENTRY), JSON.stringify(bad).slice(0, 70));
    }, { 'POST /skills/resources:ingest': ok({ extractors: extractors(), items: [bad] }) });
  }
});

test('viewWiki validates nodes and returns path, digest, sources and aliases', async () => {
  await withEntry(async ({ entry, host, routes }) => {
    const nodes = await entry.viewWiki({ path: '退款/额度' });
    assert.deepEqual(nodes, [{ path: 'refund', digest: 'sha256:abc', sources: ['doc'], aliases: ['old'] }]);
    assert.equal(host.requests[0]!.query.path, '退款/额度');
    await assert.rejects(entry.viewWiki(bad({})), code(PLAYGROUND_ERRORS.ENTRY));

    routes['GET /skills/wiki'] = ok({ nodes: 'no' });
    await assert.rejects(entry.viewWiki({ path: 'p' }), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /skills/wiki'] = ok({ nodes: ['odd'] });
    await assert.rejects(entry.viewWiki({ path: 'p' }), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /skills/wiki'] = ok({ nodes: [{ path: '', digest: 'd', sources: [], aliases: [] }] });
    await assert.rejects(entry.viewWiki({ path: 'p' }), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /skills/wiki'] = ok({ nodes: [{ path: 'p', digest: '', sources: [], aliases: [] }] });
    await assert.rejects(entry.viewWiki({ path: 'p' }), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /skills/wiki'] = ok({ nodes: [{ path: 'p', digest: 'd', sources: 'no', aliases: [] }] });
    await assert.rejects(entry.viewWiki({ path: 'p' }), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /skills/wiki'] = ok({ nodes: [{ path: 'p', digest: 'd', sources: [], aliases: 'no' }] });
    await assert.rejects(entry.viewWiki({ path: 'p' }), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /skills/wiki'] = { status: 200, body: { results: [], applied: 0, degraded: false, checks: {}, explain: {} } };
    await assert.rejects(entry.viewWiki({ path: 'p' }), code(PLAYGROUND_ERRORS.ENTRY));
  });
});
