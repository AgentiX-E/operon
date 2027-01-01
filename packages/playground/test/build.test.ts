import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS,
  createTransport,
  createBuildEntry,
  BUILD_PHASES,
  BUILD_ACTIONS,
  actionsFor,
} from '../dist/index.js';
import { startHost, ok } from './server.ts';
import type { Handler, Reply, TestServer } from './server.ts';
import type { BuildEntry } from '../dist/index.js';

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};
const bad = (value: unknown): never => value as never;

type Route = Reply | Handler;
type Routes = Record<string, Route>;

function fixture(overrides: Routes = {}): Routes {
  const routes = {
    'POST /agents/agent-1/sessions/sess-1/messages': ok({ runId: 'run-1' }),
    'GET /runs/run-1/steps': ok({ steps: [{ path: 'do.0', kind: 'do' }] }),
    'GET /runs/run-1/diagnostics': ok({ items: [], repairRounds: 0, repairExhausted: false }),
    'GET /runs/run-1/definition': ok({ digest: null }),
    'GET /runs/run-1/lineage': ok({ generations: [] }),
    'GET /runs/run-1/plan-diff': ok({ changes: [{ path: '/do/0', kind: 'constant' }] }),
    'POST /runs': ok({ started: true }),
    'POST /runs/run-1/replan': ok({ accepted: true }),
    ...overrides,
  };
  return routes;
}

async function withEntry(
  fn: (ctx: { entry: BuildEntry; host: TestServer & { serve(handler: Handler): void }; routes: Routes }) => Promise<void>,
  overrides: Routes = {},
): Promise<void> {
  const host = await startHost();
  const routes = fixture(overrides);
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
    const entry = createBuildEntry({ transport, agentId: 'agent-1', sessionId: 'sess-1' });
    await fn({ entry, host, routes });
  } finally {
    await host.close();
  }
}

const inspectWith = (over: Record<string, Record<string, unknown>> = {}) => ({
  'GET /runs/run-1/steps': ok({ steps: [{ path: 'do.0', kind: 'do' }], ...(over.steps ?? {}) }),
  'GET /runs/run-1/diagnostics': ok({
    items: [], repairRounds: 0, repairExhausted: false, ...(over.diagnostics ?? {}),
  }),
  'GET /runs/run-1/definition': ok({ digest: null, ...(over.definition ?? {}) }),
  'GET /runs/run-1/lineage': ok({ generations: [], ...(over.lineage ?? {}) }),
});

test('build phases and actions are the documented closed sets', () => {
  assert.deepEqual([...BUILD_PHASES], [
    'idle', 'planning', 'diagnostics', 'repair-exhausted', 'resolution-failed', 'frozen', 'unmet',
  ]);
  assert.deepEqual(actionsFor('diagnostics'), ['edit', 'replan']);
  assert.deepEqual(actionsFor('frozen'), ['trigger-run', 'export']);
  assert.deepEqual(Object.keys(BUILD_ACTIONS).length, 7);
  assert.throws(() => actionsFor('bogus'), code(PLAYGROUND_ERRORS.ENTRY));
});

test('build entry validates its wiring and its initial state', () => {
  assert.throws(() => createBuildEntry({ transport: null as never, agentId: 'a', sessionId: 's' }), code(PLAYGROUND_ERRORS.CONFIG));
  assert.throws(() => createBuildEntry(bad(null)), code(PLAYGROUND_ERRORS.CONFIG));
  const transport = createTransport({ baseUrl: 'http://x.test', fetchImpl: async () => new Response('{}') });
  assert.throws(() => createBuildEntry({ transport, agentId: '', sessionId: 's' }), code(PLAYGROUND_ERRORS.ENTRY));
  assert.throws(() => createBuildEntry({ transport, agentId: 'a', sessionId: '' }), code(PLAYGROUND_ERRORS.ENTRY));
  const entry = createBuildEntry({ transport, agentId: 'a', sessionId: 's' });
  assert.equal(entry.getState().phase, 'idle');
});

test('submit sends one goal with a content-derived idempotency key and enters planning', async () => {
  await withEntry(async ({ entry, host, routes }) => {
    await assert.rejects(entry.submit(''), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.inspect(), code(PLAYGROUND_ERRORS.ENTRY), 'no run before submit');

    const state = await entry.submit('reconcile daily');
    assert.equal(state.phase, 'planning');
    assert.equal(state.runId, 'run-1');
    assert.equal(state.usedTokens, 0);
    const sent = host.requests[0]!;
    assert.deepEqual(sent.body, { goal: 'reconcile daily' });
    assert.match(sent.headers['idempotency-key'] as string, /^msg:[0-9a-f]{8}$/);

    routes['POST /agents/agent-1/sessions/sess-1/messages'] = ok({ runId: 'run-2', usedTokens: 120 });
    const second = await entry.submit('again');
    assert.equal(second.usedTokens, 120);
    assert.equal(second.runId, 'run-2');

    routes['POST /agents/agent-1/sessions/sess-1/messages'] = ok({ runId: 'run-3', usedTokens: -1 });
    await assert.rejects(entry.submit('bad tokens'), code(PLAYGROUND_ERRORS.ENTRY));
    // A raw object body is not an envelope; the response validator refuses it.
    routes['POST /agents/agent-1/sessions/sess-1/messages'] = { status: 200, body: { runId: 'run-3' } };
    await assert.rejects(entry.submit('not an envelope'), code(PLAYGROUND_ERRORS.ENVELOPE));
    routes['POST /agents/agent-1/sessions/sess-1/messages'] = ok({});
    await assert.rejects(entry.submit('no run id'), code(PLAYGROUND_ERRORS.ENTRY));
    // A non-integer usedTokens fails before the run id is read.
    routes['POST /agents/agent-1/sessions/sess-1/messages'] = ok({ runId: 'run-3', usedTokens: 'many' });
    await assert.rejects(entry.submit('bad tokens again'), code(PLAYGROUND_ERRORS.ENTRY));
    // A body that is not an envelope object at all.
    routes['POST /agents/agent-1/sessions/sess-1/messages'] = { status: 200, body: [1, 2] };
    await assert.rejects(entry.submit('array body'), code(PLAYGROUND_ERRORS.ENVELOPE));
  });
});

test('inspect derives each phase from the four read-only projections', async () => {
  await withEntry(async ({ entry, routes }) => {
    routes['POST /agents/agent-1/sessions/sess-1/messages'] = ok({ runId: 'run-1' });
    await entry.submit('goal');

    // planning: nothing frozen and nothing wrong yet
    Object.assign(routes, inspectWith());
    assert.equal((await entry.inspect()).phase, 'planning');

    // frozen: a digest and no diagnostics
    Object.assign(routes, inspectWith({ definition: { digest: 'sha256:abc' } }));
    const frozen = await entry.inspect();
    assert.equal(frozen.phase, 'frozen');
    assert.equal(frozen.definitionDigest, 'sha256:abc');
    assert.deepEqual(frozen.steps, [{ path: 'do.0', kind: 'do' }]);

    // diagnostics: remaining diagnostics, repair still allowed
    Object.assign(routes, inspectWith({
      diagnostics: { items: [{ instancePath: '/do/1/retries', code: 'E_WORKFLOW_UNKNOWN_PROPERTY' }], repairRounds: 2 },
    }));
    assert.equal((await entry.inspect()).phase, 'diagnostics');

    // repair-exhausted: diagnostics remain after the budget
    Object.assign(routes, inspectWith({
      diagnostics: { items: [{ instancePath: '/x', code: 'E' }], repairRounds: 3, repairExhausted: true },
    }));
    assert.equal((await entry.inspect()).phase, 'repair-exhausted');

    // resolution-failed takes priority over diagnostics
    Object.assign(routes, inspectWith({
      diagnostics: { items: [{ instancePath: '/x', code: 'E' }], unresolvedTools: ['issue_refund'] },
    }));
    const unresolved = await entry.inspect();
    assert.equal(unresolved.phase, 'resolution-failed');

    // unmet: a later generation carries the unmet verdict
    Object.assign(routes, inspectWith({
      definition: { digest: 'sha256:abc' },
      lineage: { generations: [{ g: 1, status: 'completed' }, { g: 2, status: 'completed', verdict: 'unmet' }] },
    }));
    const unmet = await entry.inspect('run-1');
    assert.equal(unmet.phase, 'unmet');
    assert.equal(unmet.generation, 2);

    // a lineage whose last verdict is not unmet freezes again
    Object.assign(routes, inspectWith({
      definition: { digest: 'sha256:abc' },
      lineage: { generations: [{ g: 1, status: 'completed', verdict: 'pass' }] },
    }));
    assert.equal((await entry.inspect()).phase, 'frozen');
  });
});

test('inspect refuses malformed projections', async () => {
  const cases: [Routes, string][] = [
    [{ ...inspectWith(), 'GET /runs/run-1/steps': ok({ steps: 'no' }) }, 'steps not an array'],
    [{ ...inspectWith(), 'GET /runs/run-1/steps': ok({}) }, 'steps missing'],
    [{ ...inspectWith(), 'GET /runs/run-1/diagnostics': ok({ items: 'no', repairRounds: 0, repairExhausted: false }) }, 'items not array'],
    [{ ...inspectWith(), 'GET /runs/run-1/diagnostics': ok({ items: [], repairExhausted: false }) }, 'repairRounds missing'],
    [{ ...inspectWith(), 'GET /runs/run-1/diagnostics': ok({ items: [], repairRounds: -1, repairExhausted: false }) }, 'repairRounds negative'],
    [{ ...inspectWith(), 'GET /runs/run-1/diagnostics': ok({ items: [], repairRounds: 0, repairExhausted: 'no' }) }, 'repairExhausted not boolean'],
    [{ ...inspectWith(), 'GET /runs/run-1/diagnostics': ok({ items: [], repairRounds: 0, repairExhausted: false, unresolvedTools: 'x' }) }, 'unresolvedTools not array'],
    [{ ...inspectWith(), 'GET /runs/run-1/definition': ok({ digest: '' }) }, 'digest empty'],
    [{ ...inspectWith(), 'GET /runs/run-1/definition': ok({ digest: 5 }) }, 'digest not a string'],
    [{ ...inspectWith(), 'GET /runs/run-1/lineage': ok({ generations: ['odd'] }) }, 'generation not an object'],
    [{ ...inspectWith(), 'GET /runs/run-1/lineage': ok({ generations: [{ g: 0 }] }) }, 'generation g out of range'],
    [{ ...inspectWith(), 'GET /runs/run-1/lineage': ok({ generations: [{ g: 1, verdict: '' }] }) }, 'verdict empty'],
    [{ ...inspectWith(), 'GET /runs/run-1/lineage': ok({ generations: [{ g: 1, verdict: 7 }] }) }, 'verdict not a string'],
    [{ ...inspectWith(), 'GET /runs/run-1/lineage': ok({}) }, 'generations missing'],
  ];
  for (const [routes, name] of cases) {
    await withEntry(async ({ entry }) => {
      await entry.submit('goal');
      await assert.rejects(entry.inspect(), code(PLAYGROUND_ERRORS.ENTRY), name);
    }, routes);
  }
});

test('planDiff, trigger and replan call their routes with validated input', async () => {
  await withEntry(async ({ entry, host, routes }) => {
    await entry.submit('goal');
    Object.assign(routes, inspectWith({ definition: { digest: 'sha256:abc' } }));
    await entry.inspect();

    const diff = await entry.planDiff({ from: 1, to: 2 });
    assert.deepEqual(diff.changes, [{ path: '/do/0', kind: 'constant' }]);
    assert.equal(host.requests.at(-1)!.query.from, '1');
    assert.equal(host.requests.at(-1)!.query.to, '2');
    await assert.rejects(entry.planDiff({ from: 0, to: 2 }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.planDiff({ from: 1.5, to: 2 }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.planDiff({ from: 1, to: 0 }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.planDiff({ from: 3, to: 2 }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.planDiff({ runId: '', from: 1, to: 2 }), code(PLAYGROUND_ERRORS.ENTRY));
    routes['GET /runs/run-1/plan-diff'] = ok({ changes: 'no' });
    await assert.rejects(entry.planDiff({ from: 1, to: 2 }), code(PLAYGROUND_ERRORS.ENTRY));

    const triggered = await entry.trigger();
    assert.equal(triggered.started, true);
    const sent = host.requests.at(-1)!;
    assert.deepEqual(sent.body, { runId: 'run-1', definitionDigest: 'sha256:abc' });
    assert.match(sent.headers['idempotency-key'] as string, /^trigger:[0-9a-f]{8}$/);
    await assert.rejects(entry.trigger({ definitionDigest: '' }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.trigger({ runId: '' }), code(PLAYGROUND_ERRORS.ENTRY));

    const replanned = await entry.replan({ reason: 'goal changed' });
    assert.equal(replanned.accepted, true);
    assert.deepEqual(host.requests.at(-1)!.body, { reason: 'goal changed' });
    await assert.rejects(entry.replan({ reason: '' }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.replan({ runId: '', reason: 'x' }), code(PLAYGROUND_ERRORS.ENTRY));
  });
});

test('exportDefinition and rollback call their routes with validated input', async () => {
  await withEntry(async ({ entry, host, routes }) => {
    await assert.rejects(entry.exportDefinition(), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.rollback({ toGeneration: 1 }), code(PLAYGROUND_ERRORS.ENTRY));
    await entry.submit('goal');
    routes['GET /runs/run-1/export'] = ok({ runId: 'run-1', definitionDigest: 'sha256:abc', steps: [] });
    routes['POST /runs/run-1/rollback'] = ok({ runId: 'run-1', generation: 1, accepted: true });
    const exported = await entry.exportDefinition();
    assert.equal(exported.definitionDigest, 'sha256:abc');
    assert.equal(host.requests.at(-1)!.method, 'GET');
    assert.equal(host.requests.at(-1)!.path, '/runs/run-1/export');
    await assert.rejects(entry.exportDefinition({ runId: '' }), code(PLAYGROUND_ERRORS.ENTRY));
    const rolled = await entry.rollback({ toGeneration: 1 });
    assert.equal(rolled.accepted, true);
    const sent = host.requests.at(-1)!;
    assert.equal(sent.path, '/runs/run-1/rollback');
    assert.deepEqual(sent.body, { toGeneration: 1 });
    assert.match(sent.headers['idempotency-key'] as string, /^rollback:[0-9a-f]{8}$/);
    await assert.rejects(entry.rollback({ toGeneration: 0 }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.rollback({ toGeneration: 1.5 }), code(PLAYGROUND_ERRORS.ENTRY));
    await assert.rejects(entry.rollback({ runId: '', toGeneration: 1 }), code(PLAYGROUND_ERRORS.ENTRY));
  });
});

test('trigger before a frozen definition is refused locally', async () => {
  await withEntry(async ({ entry }) => {
    await entry.submit('goal');
    await assert.rejects(entry.trigger(), code(PLAYGROUND_ERRORS.ENTRY));
  });
});
