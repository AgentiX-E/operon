import test from 'node:test';
import assert from 'node:assert/strict';
import { HOST_ERRORS, TASK_RUN_STATUSES, createTaskRunSurfaceHost } from '../dist/index.js';

const completedRun = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  runId: 'run-1',
  task: 'summarise the open tickets',
  status: 'completed',
  steps: [
    { index: 1, kind: 'model', name: 'deepseek-chat', ok: true },
    { index: 2, kind: 'tool', name: 'tickets.list', ok: true, detail: '3 rows' },
    { index: 3, kind: 'model', name: 'deepseek-chat', ok: true },
  ],
  result: { ok: true, text: 'There are three open tickets.' },
  usage: { requests: 3, toolCalls: 1, tokens: 1240 },
  ...over,
});

const host = (over: Record<string, unknown> = {}) => createTaskRunSurfaceHost({
  runs: [completedRun()],
  ...over,
} as never);

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectInput = (fn: () => unknown, message?: RegExp): void => {
  assert.throws(fn, (error: unknown) => {
    assert.equal(codeOf(error), HOST_ERRORS.INPUT);
    if (message) assert.match((error as Error).message, message);
    return true;
  });
};
const resultsOf = (reply: { status: number; body: unknown }): Record<string, unknown> => {
  assert.equal(reply.status, 200);
  const body = reply.body as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
  return (body.results as Record<string, unknown>[])[0]!;
};

test('task-run surface options are validated once at construction', () => {
  assert.deepEqual([...TASK_RUN_STATUSES], ['running', 'completed', 'failed', 'cancelled']);
  expectInput(() => createTaskRunSurfaceHost(null as never), /options/);
  expectInput(() => host({ runs: null }), /runs/);
  expectInput(() => host({ runs: [] }), /runs/);
  expectInput(() => host({ runs: [null] }), /runs\[0\]/);
  expectInput(() => host({ runs: [completedRun({ runId: '' })] }), /runId/);
  expectInput(() => host({ runs: [completedRun({ runId: 5 })] }), /runId/);
  expectInput(() => host({ runs: [completedRun(), completedRun()] }), /unique/);
  expectInput(() => host({ runs: [completedRun({ task: '' })] }), /task/);
  expectInput(() => host({ runs: [completedRun({ task: 5 })] }), /task/);
  expectInput(() => host({ runs: [completedRun({ status: 'paused' })] }), /task run status/);
  expectInput(() => host({ runs: [completedRun({ status: 5 })] }), /status/);
  expectInput(() => host({ runs: [completedRun({ steps: null })] }), /steps/);
  expectInput(() => host({ runs: [completedRun({ steps: [null] })] }), /steps\[0\]/);
  expectInput(() => host({ runs: [completedRun({ steps: [{ index: 0, kind: 'model', name: 'm', ok: true }] })] }), /increase/);
  expectInput(() => host({
    runs: [completedRun({
      steps: [
        { index: 2, kind: 'model', name: 'm', ok: true },
        { index: 2, kind: 'model', name: 'm', ok: true },
      ],
    })],
  }), /increase/);
  expectInput(() => host({
    runs: [completedRun({ steps: [{ index: 1, kind: '', name: 'm', ok: true }] })],
  }), /kind/);
  expectInput(() => host({
    runs: [completedRun({ steps: [{ index: 1, kind: 'model', name: '', ok: true }] })],
  }), /name/);
  expectInput(() => host({
    runs: [completedRun({ steps: [{ index: 1, kind: 'model', name: 'm', ok: 'yes' }] })],
  }), /ok/);
  expectInput(() => host({
    runs: [completedRun({ steps: [{ index: 1, kind: 'model', name: 'm', ok: true, detail: '' }] })],
  }), /detail/);
  expectInput(() => host({ runs: [completedRun({ result: 'ok' })] }), /result/);
  expectInput(() => host({ runs: [completedRun({ result: { ok: 'yes', text: 'x' } })] }), /result.ok/);
  expectInput(() => host({ runs: [completedRun({ result: { ok: true, text: '' } })] }), /result.text/);
  expectInput(() => host({ runs: [completedRun({ result: null })] }), /successful result/);
  expectInput(() => host({ runs: [completedRun({ result: { ok: false, text: 'no' } })] }), /successful result/);
  expectInput(() => host({ runs: [completedRun({ status: 'failed', result: null })] }), /error result/);
  expectInput(() => host({ runs: [completedRun({ status: 'failed' })] }), /error result/);
  expectInput(() => host({ runs: [completedRun({ status: 'running' })] }), /carries no result/);
  expectInput(() => host({ runs: [completedRun({ status: 'cancelled' })] }), /carries no result/);
  expectInput(() => host({ runs: [completedRun({ usage: 'many' })] }), /usage/);
  expectInput(() => host({ runs: [completedRun({ usage: { requests: -1 } })] }), /usage.requests/);
  expectInput(() => host({ runs: [completedRun({ usage: { toolCalls: 1.5 } })] }), /usage.toolCalls/);
  expectInput(() => host({ runs: [completedRun({ usage: { tokens: '5' } })] }), /usage.tokens/);
  expectInput(() => host({
    runs: [completedRun(), completedRun({ runId: 'run-2' })],
  }), /tasks must be unique/);
});

test('task-run surface lists every run sorted by id and defaults omitted usage to zero', () => {
  const surface = host({
    runs: [
      completedRun({ runId: 'run-2', task: 'close ticket 7', status: 'failed', result: { ok: false, text: 'provider timed out' } }),
      completedRun({ runId: 'run-1', usage: { tokens: 90 } }),
    ],
  });
  const listed = resultsOf(surface.handle({ method: 'GET', path: '/task-runs' }));
  const runs = listed.runs as Array<Record<string, unknown>>;
  assert.deepEqual(runs.map((row) => row.runId), ['run-1', 'run-2']);
  assert.deepEqual(runs[0], {
    runId: 'run-1',
    task: 'summarise the open tickets',
    status: 'completed',
    steps: 3,
    usage: { requests: 0, toolCalls: 0, tokens: 90 },
  });
  assert.deepEqual(runs[1], {
    runId: 'run-2',
    task: 'close ticket 7',
    status: 'failed',
    steps: 3,
    usage: { requests: 3, toolCalls: 1, tokens: 1240 },
  });
  // A run with no usage at all reports zero counters on every axis, and a
  // partial usage object fills only the counters it names.
  const bare = host({ runs: [completedRun({ usage: undefined })] });
  const bareRun = (resultsOf(bare.handle({ method: 'GET', path: '/task-runs' })).runs as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual(bareRun.usage, { requests: 0, toolCalls: 0, tokens: 0 });
  const partial = host({ runs: [completedRun({ usage: { requests: 2 } })] });
  const partialRun = (resultsOf(partial.handle({ method: 'GET', path: '/task-runs' })).runs as Array<Record<string, unknown>>)[0]!;
  assert.deepEqual(partialRun.usage, { requests: 2, toolCalls: 0, tokens: 0 });
});

test('task-run surface serves the steps, the outcome and the usage of one run', () => {
  const surface = host({
    runs: [
      completedRun(),
      completedRun({
        runId: 'run-running',
        task: 'index the wiki',
        status: 'running',
        steps: [{ index: 1, kind: 'ask', name: 'which wiki?', ok: false, detail: 'awaiting the user' }],
        result: null,
      }),
      completedRun({
        runId: 'run-cancelled',
        task: 'reindex everything',
        status: 'cancelled',
        steps: [],
        result: null,
      }),
    ],
  });
  const done = resultsOf(surface.handle({ method: 'GET', path: '/task-runs/run-1' }));
  assert.equal(done.status, 'completed');
  assert.equal(done.task, 'summarise the open tickets');
  assert.deepEqual(done.result, { ok: true, text: 'There are three open tickets.' });
  assert.deepEqual(done.usage, { requests: 3, toolCalls: 1, tokens: 1240 });
  const steps = done.steps as Array<Record<string, unknown>>;
  assert.deepEqual(steps[0], { index: 1, kind: 'model', name: 'deepseek-chat', ok: true });
  assert.deepEqual(steps[1], { index: 2, kind: 'tool', name: 'tickets.list', ok: true, detail: '3 rows' });

  const running = resultsOf(surface.handle({ method: 'GET', path: '/task-runs/run-running' }));
  assert.equal(running.result, null);
  assert.deepEqual((running.steps as Array<Record<string, unknown>>)[0], {
    index: 1, kind: 'ask', name: 'which wiki?', ok: false, detail: 'awaiting the user',
  });

  const cancelled = resultsOf(surface.handle({ method: 'GET', path: '/task-runs/run-cancelled?at=1' }));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.result, null);
  assert.deepEqual(cancelled.steps, []);
});

test('task-run surface submits a task by returning the run recorded for it', () => {
  const surface = host();
  const receipt = resultsOf(surface.handle({ method: 'POST', path: '/task-runs', body: { task: 'summarise the open tickets' } }));
  assert.deepEqual(receipt, { runId: 'run-1', status: 'completed', steps: 3 });
  expectInput(() => surface.handle({ method: 'POST', path: '/task-runs', body: { task: 'something else' } }), /no run was recorded/);
  expectInput(() => surface.handle({ method: 'POST', path: '/task-runs', body: null }), /submit body/);
  expectInput(() => surface.handle({ method: 'POST', path: '/task-runs', body: { task: '' } }), /task/);
});

test('task-run surface refuses unknown runs and unknown routes with the host input code', () => {
  const surface = host();
  assert.equal(surface.handle({ path: '/task-runs/run-1' }).status, 200, 'default method is GET');
  // A request without a path resolves to the empty path and is refused, never thrown.
  const empty = surface.handle({});
  assert.equal(empty.status, 404);
  assert.equal((empty.body as Record<string, unknown>).code, HOST_ERRORS.INPUT);
  for (const [method, path] of [
    ['GET', '/task-runs/unknown'],
    ['GET', '/task-runs/%E0%A4%A'],
    ['GET', '/task-runs/run-1/extra'],
    ['GET', '/task-runs/'],
    ['POST', '/task-runs/run-1'],
    ['GET', '/other'],
  ] as const) {
    const reply = surface.handle({ method, path });
    assert.equal(reply.status, 404, `${method} ${path}`);
    const body = reply.body as Record<string, unknown>;
    assert.equal(body.code, HOST_ERRORS.INPUT);
    assert.equal(body.retryable, false);
  }
});
