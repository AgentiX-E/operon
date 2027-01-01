import test from 'node:test';
import assert from 'node:assert/strict';
import { PLAYGROUND_ERRORS, createTransport, createTaskRunEntry, TASK_RUN_STATUSES, digest } from '../dist/index.js';
import { startHost, ok } from './server.ts';
import type { Handler, Reply, TestServer } from './server.ts';

const code = (expected: unknown) => (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown } | null | undefined;
  assert.equal(err?.code, expected, `expected ${String(expected)}, got ${String(err?.code)}: ${String(err?.message)}`);
  return true;
};

const stepOf = (index: number, over: Record<string, unknown> = {}) => ({
  index,
  kind: index === 1 ? 'model' : 'tool',
  name: index === 1 ? 'deepseek-chat' : 'tickets.list',
  ok: true,
  ...over,
});

const SUMMARY = {
  runId: 'run-1',
  task: 'summarise the open tickets',
  status: 'completed',
  steps: 2,
  usage: { requests: 2, toolCalls: 1, tokens: 120 },
};

const RECEIPT = { runId: 'run-1', status: 'completed', steps: 2 };

const DETAIL = {
  runId: 'run-1',
  task: 'summarise the open tickets',
  status: 'completed',
  steps: [stepOf(1), stepOf(2, { detail: '3 rows' })],
  result: { ok: true, text: 'There are three open tickets.' },
  usage: { requests: 2, toolCalls: 1, tokens: 120 },
};

type Routes = Record<string, Reply | Handler>;

async function withEntry(
  fn: (ctx: { entry: ReturnType<typeof createTaskRunEntry>; host: TestServer & { serve(handler: Handler): void } }) => Promise<void>,
  routes: Routes = {},
): Promise<void> {
  const host = await startHost();
  const table: Routes = {
    'GET /task-runs': ok({ runs: [SUMMARY] }),
    'POST /task-runs': ok(RECEIPT),
    'GET /task-runs/run-1': ok(DETAIL),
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
    await fn({ entry: createTaskRunEntry({ transport }), host });
  } finally {
    await host.close();
  }
}

test('the task-run entry refuses to start without a transport and closes its status vocabulary', () => {
  for (const bad of [null, undefined, 5, 'x', {}, { transport: {} }]) {
    assert.throws(() => createTaskRunEntry(bad as never), code(PLAYGROUND_ERRORS.CONFIG));
  }
  assert.deepEqual([...TASK_RUN_STATUSES], ['running', 'completed', 'failed', 'cancelled']);
});

test('the task-run entry lists runs, submits a task and loads the run it names', async () => {
  await withEntry(async ({ entry, host }) => {
    assert.equal(entry.getState(), null);
    const runs = await entry.listRuns();
    assert.deepEqual(runs, [SUMMARY]);
    const receipt = await entry.submitTask('summarise the open tickets');
    assert.deepEqual(receipt, RECEIPT);
    const detail = await entry.loadRun('run-1');
    assert.deepEqual(detail, DETAIL);
    assert.deepEqual(entry.getState(), DETAIL);
    assert.equal(host.requests[0]!.method, 'GET');
    assert.equal(host.requests[0]!.path, '/task-runs');
    assert.equal(host.requests[1]!.method, 'POST');
    assert.deepEqual(host.requests[1]!.body, { task: 'summarise the open tickets' });
    assert.equal(host.requests[1]!.headers['idempotency-key'], `task:${digest({ task: 'summarise the open tickets' })}`);
    assert.equal(host.requests[2]!.path, '/task-runs/run-1');
  });
});

test('a failed, running and cancelled run keep their closed outcome rule', async () => {
  const failure = { ...DETAIL, status: 'failed', result: { ok: false, text: 'provider timed out' } };
  await withEntry(async ({ entry }) => {
    const detail = await entry.loadRun('run-1');
    assert.deepEqual(detail.result, { ok: false, text: 'provider timed out' });
  }, { 'GET /task-runs/run-1': ok(failure) });
  const running = { ...DETAIL, status: 'running', result: null, steps: [stepOf(1)] };
  await withEntry(async ({ entry }) => {
    const detail = await entry.loadRun('run-1');
    assert.equal(detail.result, null);
    assert.equal(detail.steps.length, 1);
    assert.equal(detail.steps[0]!.detail, undefined);
  }, { 'GET /task-runs/run-1': ok(running) });
  const cancelled = { ...DETAIL, status: 'cancelled', result: null, steps: [] };
  await withEntry(async ({ entry }) => {
    const detail = await entry.loadRun('run-1');
    assert.equal(detail.status, 'cancelled');
    assert.deepEqual(detail.steps, []);
  }, { 'GET /task-runs/run-1': ok(cancelled) });
});

test('the task-run entry refuses malformed replies instead of coercing them', async () => {
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listRuns(), code(PLAYGROUND_ERRORS.ENTRY), 'runs not an array');
  }, { 'GET /task-runs': ok({ runs: 'run-1' }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listRuns(), code(PLAYGROUND_ERRORS.ENTRY), 'no result object');
  }, { 'GET /task-runs': ok(null) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listRuns(), code(PLAYGROUND_ERRORS.ENTRY), 'summary not an object');
  }, { 'GET /task-runs': ok({ runs: ['run-1'] }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listRuns(), code(PLAYGROUND_ERRORS.ENTRY), 'summary runId empty');
  }, { 'GET /task-runs': ok({ runs: [{ ...SUMMARY, runId: '' }] }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listRuns(), code(PLAYGROUND_ERRORS.ENTRY), 'summary task empty');
  }, { 'GET /task-runs': ok({ runs: [{ ...SUMMARY, task: '' }] }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listRuns(), code(PLAYGROUND_ERRORS.ENTRY), 'summary status unknown');
  }, { 'GET /task-runs': ok({ runs: [{ ...SUMMARY, status: 'paused' }] }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listRuns(), code(PLAYGROUND_ERRORS.ENTRY), 'summary steps negative');
  }, { 'GET /task-runs': ok({ runs: [{ ...SUMMARY, steps: -1 }] }) });
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.listRuns(), code(PLAYGROUND_ERRORS.ENTRY), 'summary usage not an object');
  }, { 'GET /task-runs': ok({ runs: [{ ...SUMMARY, usage: null }] }) });
  await assert.rejects(createTaskRunEntry({
    transport: createTransport({ baseUrl: 'http://127.0.0.1:1', session: 's' }),
  }).loadRun(''), code(PLAYGROUND_ERRORS.ENTRY));
  await assert.rejects(createTaskRunEntry({
    transport: createTransport({ baseUrl: 'http://127.0.0.1:1', session: 's' }),
  }).submitTask(''), code(PLAYGROUND_ERRORS.ENTRY));
});

test('a receipt for another run and every malformed receipt field are refused', async () => {
  for (const [label, receipt] of [
    ['runId empty', { ...RECEIPT, runId: '' }],
    ['status unknown', { ...RECEIPT, status: 'queued' }],
    ['steps negative', { ...RECEIPT, steps: -1 }],
  ] as Array<[string, unknown]>) {
    await withEntry(async ({ entry }) => {
      await assert.rejects(entry.submitTask('summarise the open tickets'), code(PLAYGROUND_ERRORS.ENTRY), label);
    }, { 'POST /task-runs': ok(receipt) });
  }
  await withEntry(async ({ entry }) => {
    await assert.rejects(entry.submitTask('summarise the open tickets'), code(PLAYGROUND_ERRORS.ENTRY), 'no result');
  }, { 'POST /task-runs': ok(null) });
});

test('every malformed task-run field is refused with the entry code', async () => {
  const mutate = (mutator: (draft: Record<string, any>) => void) => {
    const draft = JSON.parse(JSON.stringify(DETAIL)) as Record<string, any>;
    mutator(draft);
    return draft;
  };
  const badRuns: Array<[string, Record<string, unknown>]> = [
    ['reply names another run', mutate((d) => { d.runId = 'run-2'; })],
    ['task empty', mutate((d) => { d.task = ''; })],
    ['status unknown', mutate((d) => { d.status = 'paused'; })],
    ['steps not an array', mutate((d) => { d.steps = 'two'; })],
    ['step not an object', mutate((d) => { d.steps[0] = 'step'; })],
    ['step index zero', mutate((d) => { d.steps[0].index = 0; })],
    ['step index repeats', mutate((d) => { d.steps[1].index = 1; })],
    ['step kind empty', mutate((d) => { d.steps[0].kind = ''; })],
    ['step name empty', mutate((d) => { d.steps[0].name = ''; })],
    ['step ok not a boolean', mutate((d) => { d.steps[0].ok = 'yes'; })],
    ['step detail empty', mutate((d) => { d.steps[1].detail = ''; })],
    ['result not an object', mutate((d) => { d.result = 'done'; })],
    ['result ok not a boolean', mutate((d) => { d.result.ok = 'yes'; })],
    ['result text empty', mutate((d) => { d.result.text = ''; })],
    ['completed without an outcome', mutate((d) => { d.result = null; })],
    ['completed with a failed outcome', mutate((d) => { d.result.ok = false; })],
    ['failed without an outcome', mutate((d) => { d.status = 'failed'; d.result = null; })],
    ['failed with a successful outcome', mutate((d) => { d.status = 'failed'; })],
    ['running with an outcome', mutate((d) => { d.status = 'running'; })],
    ['cancelled with an outcome', mutate((d) => { d.status = 'cancelled'; })],
    ['usage not an object', mutate((d) => { d.usage = null; })],
    ['usage requests negative', mutate((d) => { d.usage.requests = -1; })],
    ['usage tool calls fractional', mutate((d) => { d.usage.toolCalls = 1.5; })],
    ['usage tokens missing', mutate((d) => { delete d.usage.tokens; })],
  ];
  for (const [label, run] of badRuns) {
    await withEntry(async ({ entry }) => {
      await assert.rejects(entry.loadRun('run-1'), code(PLAYGROUND_ERRORS.ENTRY), label);
    }, { 'GET /task-runs/run-1': ok(run) });
  }
  // A step detail of null is the same as an omitted detail, never a refusal.
  await withEntry(async ({ entry }) => {
    const detail = await entry.loadRun('run-1');
    assert.equal(detail.steps[1]!.detail, undefined);
  }, {
    'GET /task-runs/run-1': ok({
      ...DETAIL,
      steps: [stepOf(1, { detail: null }), stepOf(2)],
    }),
  });
});
