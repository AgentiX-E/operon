import test from 'node:test';
import assert from 'node:assert/strict';
import { PLAYGROUND_ERRORS, createTransport, createAuditEntry, AUDIT_TRACE_STATUSES } from '../dist/index.js';
import { startHost, ok } from './server.ts';
import type { Handler, Reply, TestServer } from './server.ts';

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};

const entryOf = (seq: number, over: Record<string, unknown> = {}) => ({
  seq,
  runId: 'run-1',
  type: seq === 1 ? 'workflow.run.started' : 'workflow.step.completed',
  data: { stepId: 'fetch' },
  prev: seq === 1 ? '0'.repeat(64) : 'a'.repeat(64),
  digest: 'b'.repeat(64),
  ...over,
});

const SUMMARY = {
  runId: 'run-1',
  entries: 2,
  verify: { ok: true, seq: 2 },
  head: 2,
  status: 'completed',
};

const DETAIL = {
  runId: 'run-1',
  entries: [entryOf(1), entryOf(2, { type: 'workflow.run.completed' })],
  verify: { ok: true, seq: 2 },
  trace: {
    runId: 'run-1',
    status: 'completed',
    startedSeq: 1,
    endedSeq: 2,
    spans: [{ stepId: 'fetch', startedSeq: 1, endedSeq: 2, status: 'completed', statusCode: 200 }],
    retries: 0,
  },
};

type Routes = Record<string, Reply | Handler>;

async function withEntry(
  fn: (ctx: { entry: ReturnType<typeof createAuditEntry>; host: TestServer & { serve(handler: Handler): void } }) => Promise<void>,
  routes: Routes = {},
): Promise<void> {
  const host = await startHost();
  const table: Routes = {
    'GET /audit/trails': ok({ trails: [SUMMARY] }),
    'GET /audit/trails/run-1': ok(DETAIL),
    ...routes,
  };
  host.serve((req) => {
    const key = `${req.method} ${req.path}`;
    const route = table[key];
    if (route === undefined) return { status: 404, body: { code: 'E_CLUSTER_ROUTE_UNKNOWN' } };
    return typeof route === 'function' ? route(req) : route;
  });
  try {
    const transport = createTransport({ baseUrl: host.url, session: 'sess-1' });
    await fn({ entry: createAuditEntry({ transport }), host });
  } finally {
    await host.close();
  }
}

test('the audit entry refuses to start without a transport and closes its status vocabulary', () => {
  for (const bad of [null, undefined, 5, 'x', {}, { transport: {} }]) {
    assert.throws(() => createAuditEntry(bad as never), code(PLAYGROUND_ERRORS.CONFIG));
  }
  assert.deepEqual([...AUDIT_TRACE_STATUSES], ['unknown', 'running', 'completed', 'failed']);
});

test('the audit entry lists trails and loads one through the host envelope', async () => {
  await withEntry(async ({ entry, host }) => {
    assert.equal(entry.getState(), null);
    const trails = await entry.listTrails();
    assert.deepEqual(trails, [SUMMARY]);
    const state = await entry.loadTrail('run-1');
    assert.deepEqual(state, DETAIL);
    assert.deepEqual(entry.getState(), DETAIL);
    assert.equal(host.requests[1]!.path, '/audit/trails/run-1');
    assert.equal(host.requests[0]!.method, 'GET');
  });
});

test('a broken chain is a valid reply that keeps its entries and names the reason', async () => {
  const broken = {
    ...DETAIL,
    verify: { ok: false, seq: 2, reason: 'digest' },
  };
  await withEntry(async ({ entry }) => {
    const state = await entry.loadTrail('run-1');
    assert.deepEqual(state.verify, { ok: false, seq: 2, reason: 'digest' });
    assert.equal(state.entries.length, 2);
  }, { 'GET /audit/trails/run-1': ok(broken) });
});

test('the audit entry refuses malformed replies instead of coercing them', async () => {
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listTrails(), code(PLAYGROUND_ERRORS.ENTRY));
  }, { 'GET /audit/trails': ok({ trails: [{ ...SUMMARY, verify: { ok: true } }] }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listTrails(), code(PLAYGROUND_ERRORS.ENTRY));
  }, { 'GET /audit/trails': ok({ trails: [{ ...SUMMARY, status: 'paused' }] }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listTrails(), code(PLAYGROUND_ERRORS.ENTRY));
  }, { 'GET /audit/trails': ok({ trails: ['run-1'] }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listTrails(), code(PLAYGROUND_ERRORS.ENTRY));
  }, { 'GET /audit/trails': ok({ trails: [{ ...SUMMARY, entries: -1 }] }) });
  await assert.rejects(createAuditEntry({
    transport: createTransport({ baseUrl: 'http://127.0.0.1:1', session: 's' }),
  }).loadTrail(''), code(PLAYGROUND_ERRORS.ENTRY));
});

test('a refusal without reason and a reply for another run are refused by name', async () => {
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.loadTrail('run-1'), code(PLAYGROUND_ERRORS.ENTRY));
  }, { 'GET /audit/trails/run-1': ok({ ...DETAIL, verify: { ok: false, seq: 2 } }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.loadTrail('run-1'), code(PLAYGROUND_ERRORS.ENTRY));
  }, { 'GET /audit/trails/run-1': ok({ ...DETAIL, runId: 'run-2' }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.loadTrail('run-1'), code(PLAYGROUND_ERRORS.ENTRY));
  }, { 'GET /audit/trails/run-1': ok({ ...DETAIL, entries: [{ ...entryOf(1), seq: 0 }] }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.loadTrail('run-1'), code(PLAYGROUND_ERRORS.ENTRY));
  }, { 'GET /audit/trails/run-1': ok({ ...DETAIL, entries: [{ ...entryOf(1), data: null }] }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.loadTrail('run-1'), code(PLAYGROUND_ERRORS.ENTRY));
  }, {
    'GET /audit/trails/run-1': ok({
      ...DETAIL,
      trace: { ...DETAIL.trace, spans: [{ stepId: 'fetch', startedSeq: 1, endedSeq: null, status: 'open', statusCode: null }, null] },
    }),
  });
});

test('a trace with a null end and a refused status code still parses', async () => {
  const open = {
    ...DETAIL,
    verify: { ok: true, seq: 1 },
    trace: {
      runId: 'run-1',
      status: 'running',
      startedSeq: 1,
      endedSeq: null,
      spans: [{ stepId: 'fetch', startedSeq: 1, endedSeq: null, status: 'open', statusCode: null }],
      retries: 2,
    },
  };
  await withEntry(async ({ entry }) => {
    const state = await entry.loadTrail('run-1');
    assert.equal(state.trace.status, 'running');
    assert.equal(state.trace.endedSeq, null);
    assert.equal(state.trace.spans[0]!.statusCode, null);
    assert.equal(state.trace.retries, 2);
  }, { 'GET /audit/trails/run-1': ok(open) });
});

test('every malformed trail field is refused with the entry code', async () => {
  const mutate = (mutator: (draft: Record<string, any>) => void) => {
    const draft = JSON.parse(JSON.stringify(DETAIL)) as Record<string, any>;
    mutator(draft);
    return draft;
  };
  const badTrails: Array<[string, Record<string, unknown>]> = [
    ['verify not an object', mutate((d) => { d.verify = 'ok'; })],
    ['verify.ok not a boolean', mutate((d) => { d.verify.ok = 'yes'; })],
    ['verify.seq negative', mutate((d) => { d.verify.seq = -1; })],
    ['entries not an array', mutate((d) => { d.entries = 'two'; })],
    ['entry runId empty', mutate((d) => { d.entries[0].runId = ''; })],
    ['entry type empty', mutate((d) => { d.entries[0].type = ''; })],
    ['entry prev empty', mutate((d) => { d.entries[0].prev = ''; })],
    ['entry digest empty', mutate((d) => { d.entries[0].digest = ''; })],
    ['entry data not an object', mutate((d) => { d.entries[0].data = []; })],
    ['trace not an object', mutate((d) => { d.trace = null; })],
    ['trace runId empty', mutate((d) => { d.trace.runId = ''; })],
    ['trace status unknown token', mutate((d) => { d.trace.status = 'paused'; })],
    ['trace startedSeq zero', mutate((d) => { d.trace.startedSeq = 0; })],
    ['trace endedSeq negative', mutate((d) => { d.trace.endedSeq = -1; })],
    ['trace spans not an array', mutate((d) => { d.trace.spans = 'one'; })],
    ['trace retries negative', mutate((d) => { d.trace.retries = -1; })],
    ['span stepId empty', mutate((d) => { d.trace.spans[0].stepId = ''; })],
    ['span startedSeq zero', mutate((d) => { d.trace.spans[0].startedSeq = 0; })],
    ['span endedSeq zero', mutate((d) => { d.trace.spans[0].endedSeq = 0; })],
    ['span status empty', mutate((d) => { d.trace.spans[0].status = ''; })],
    ['span statusCode negative', mutate((d) => { d.trace.spans[0].statusCode = -1; })],
  ];
  for (const [label, trail] of badTrails) {
    await withEntry(async ({ entry }) => {
      await assert.rejects(entry.loadTrail('run-1'), code(PLAYGROUND_ERRORS.ENTRY), label);
    }, { 'GET /audit/trails/run-1': ok(trail) });
  }
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listTrails(), code(PLAYGROUND_ERRORS.ENTRY), 'trails not an array');
  }, { 'GET /audit/trails': ok({ trails: 'run-1' }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listTrails(), code(PLAYGROUND_ERRORS.ENTRY), 'no result object');
  }, { 'GET /audit/trails': ok(null) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listTrails(), code(PLAYGROUND_ERRORS.ENTRY), 'summary runId empty');
  }, { 'GET /audit/trails': ok({ trails: [{ ...SUMMARY, runId: '' }] }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listTrails(), code(PLAYGROUND_ERRORS.ENTRY), 'summary head negative');
  }, { 'GET /audit/trails': ok({ trails: [{ ...SUMMARY, head: -1 }] }) });
});
