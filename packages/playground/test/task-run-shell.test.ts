// The example shell's task-run panel: a user submits a task to the session,
// the host answers with the run it recorded for that task and the panel shows
// the steps the agent loop took, the outcome and the usage counters.
//
// The socket, the page, the DOM and the envelope are real; the runs are served
// by the example host's task-run surface.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBrowser } from '../../../scripts/test-support/browser.ts';
import type { Browser } from '../../../scripts/test-support/browser.ts';
import { startShellServer } from './shell-harness.ts';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { ViewRegistry, LinkageBus } = __gateway;
import { createHost, createTaskRunSurfaceHost } from '@agentix-e/operon-example-host';

const shellIndex = 'examples/shell/index.html';

function buildHost(dir: string) {
  const host = createHost({
    dir,
    policies: [
      {
        id: 'select.operator',
        effect: 'permit',
        subject: { roles: ['operator'] },
        action: { names: ['view.select'] },
        resource: { types: ['view'] },
      },
    ],
    views: new ViewRegistry(),
    bus: new LinkageBus({ capacity: 8 }),
    frames: [],
    dispatch: () => ({ performed: true }),
  });
  const boot = host.openSession({ sub: 'user-1', roles: ['operator'], tenant: 't1' });
  return { gateway: host.gateway, handle: boot.handle };
}

const readPanel = `(() => {
  const section = document.querySelector('[data-shell="task-runs"]');
  if (section === null) return null;
  return {
    run: section.getAttribute('data-task-run'),
    status: section.getAttribute('data-task-status'),
    done: section.getAttribute('data-task-done'),
    line: section.querySelector('[data-task-run-status]')?.textContent ?? '',
    runId: section.querySelector('[data-task-run-id]')?.textContent ?? '',
    state: section.querySelector('[data-task-run-state]')?.textContent ?? '',
    requests: section.querySelector('[data-task-run-requests]')?.textContent ?? '',
    toolCalls: section.querySelector('[data-task-run-tool-calls]')?.textContent ?? '',
    tokens: section.querySelector('[data-task-run-tokens]')?.textContent ?? '',
    resultKind: section.querySelector('[data-task-run-result]')?.getAttribute('data-result-kind') ?? '',
    result: section.querySelector('[data-task-run-result]')?.textContent ?? '',
    refreshDisabled: section.querySelector('[data-task-run-refresh]')?.disabled ?? null,
    steps: [...section.querySelectorAll('[data-task-step]')].map((row) => ({
      index: row.getAttribute('data-index'),
      kind: row.getAttribute('data-kind'),
      ok: row.getAttribute('data-ok'),
      text: row.textContent,
    })),
    alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
  };
})()`;

const obj = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

const submitTask = (browser: Browser, task: string): Promise<unknown> => browser.evaluate(`(() => {
  const input = document.querySelector('[data-task-run-task]');
  input.value = ${JSON.stringify(task)};
  input.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('[data-task-run-submit]').click();
  return input.value;
})()`);

function guarded(build: (dir: string) => { gateway: unknown; handle: string }, options: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'operon-task-run-shell-'));
  const { gateway, handle } = build(dir);
  const taskRuns = createTaskRunSurfaceHost(options as never);
  return {
    dir,
    gateway,
    handle,
    entries: (request: { method?: string | undefined; path: string; query: Record<string, string>; body: unknown }) => {
      try {
        return taskRuns.handle(request);
      } catch (error) {
        const failure = error as { code?: string; message?: string };
        return { status: 400, body: { code: failure.code ?? 'E_HOST_INPUT', message: failure.message ?? 'refused' } };
      }
    },
  };
}

test('the task-run panel submits a task and renders its steps, outcome and usage', { timeout: 60000 }, async () => {
  const { dir, gateway, handle, entries } = guarded(buildHost, {
    runs: [
      {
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
      },
      {
        runId: 'run-2',
        task: 'close ticket 7',
        status: 'failed',
        steps: [
          { index: 1, kind: 'model', name: 'deepseek-chat', ok: true },
          { index: 2, kind: 'tool', name: 'tickets.close', ok: false, detail: 'HTTP 503' },
        ],
        result: { ok: false, text: 'provider timed out' },
        usage: { requests: 2, toolCalls: 1, tokens: 410 },
      },
    ],
  });
  const server = await startShellServer({
    gateway: gateway as never,
    bootSession: handle,
    entries,
    taskRunSurface: true,
    importSurface: false,
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-shell=\"task-runs\"]') !== null");

    // Before any submission the panel shows no run and offers the only action.
    const idle = obj(await browser.evaluate(readPanel));
    assert.equal(idle.run, '');
    assert.equal(idle.status, '');
    assert.deepEqual(idle.steps, []);
    assert.equal(idle.resultKind, '');
    assert.equal(idle.result, '');
    assert.equal(idle.line, 'No task submitted yet.');
    assert.equal(idle.refreshDisabled, true);

    // An empty task is refused on the spot without touching the host.
    await browser.evaluate("document.querySelector('[data-task-run-submit]').click()");
    await browser.waitFor("document.querySelector('[data-task-run-status]')?.textContent === 'Enter a task to run.'");
    assert.equal(server.requests.filter((row) => row.path === '/task-runs').length, 0);

    // A recorded completed task: the panel shows every step and the answer.
    await submitTask(browser, 'summarise the open tickets');
    await browser.waitFor("document.querySelector('[data-shell=\"task-runs\"]')?.getAttribute('data-task-done') === '1'");
    const done = obj(await browser.evaluate(readPanel));
    assert.equal(done.run, 'run-1');
    assert.equal(done.status, 'completed');
    assert.equal(done.line, 'Loaded run-1: completed, 3 step(s).');
    assert.equal(done.runId, 'run-1');
    assert.equal(done.state, 'completed');
    assert.equal(done.requests, '3');
    assert.equal(done.toolCalls, '1');
    assert.equal(done.tokens, '1240');
    assert.equal(done.resultKind, 'answer');
    assert.equal(done.result, 'There are three open tickets.');
    assert.equal(done.refreshDisabled, false);
    assert.deepEqual(done.steps, [
      { index: '1', kind: 'model', ok: 'true', text: '1. model deepseek-chat' },
      { index: '2', kind: 'tool', ok: 'true', text: '2. tool tickets.list — 3 rows' },
      { index: '3', kind: 'model', ok: 'true', text: '3. model deepseek-chat' },
    ]);
    assert.equal(done.alert, null);

    // A failed task keeps its failed step and shows the error outcome.
    await submitTask(browser, 'close ticket 7');
    await browser.waitFor("document.querySelector('[data-shell=\"task-runs\"]')?.getAttribute('data-task-done') === '2'");
    const failed = obj(await browser.evaluate(readPanel));
    assert.equal(failed.run, 'run-2');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.resultKind, 'error');
    assert.equal(failed.result, 'Failed: provider timed out');
    assert.deepEqual(failed.steps, [
      { index: '1', kind: 'model', ok: 'true', text: '1. model deepseek-chat' },
      { index: '2', kind: 'tool', ok: 'false', text: '2. tool tickets.close (failed) — HTTP 503' },
    ]);

    // A task no run was recorded for is refused by name and keeps the last run.
    await submitTask(browser, 'reindex the whole wiki');
    await browser.waitFor("document.querySelector('[data-task-run-status]')?.textContent === 'Task refused: E_HOST_INPUT'");
    const refused = obj(await browser.evaluate(readPanel));
    assert.equal(refused.run, 'run-2');
    assert.equal(refused.done, '2');
    assert.equal(refused.alert, 'E_HOST_INPUT');
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the task-run panel shows a running and a cancelled run without inventing an outcome', { timeout: 60000 }, async () => {
  const { dir, gateway, handle, entries } = guarded(buildHost, {
    runs: [
      {
        runId: 'run-live',
        task: 'index the wiki',
        status: 'running',
        steps: [{ index: 1, kind: 'ask', name: 'which wiki?', ok: false, detail: 'awaiting the user' }],
      },
      {
        runId: 'run-stop',
        task: 'reindex everything',
        status: 'cancelled',
        steps: [],
      },
    ],
  });
  const server = await startShellServer({
    gateway: gateway as never,
    bootSession: handle,
    entries,
    taskRunSurface: true,
    importSurface: false,
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-shell=\"task-runs\"]') !== null");

    await submitTask(browser, 'index the wiki');
    await browser.waitFor("document.querySelector('[data-shell=\"task-runs\"]')?.getAttribute('data-task-done') === '1'");
    const live = obj(await browser.evaluate(readPanel));
    assert.equal(live.status, 'running');
    assert.equal(live.resultKind, 'pending');
    assert.equal(live.result, 'The run is still in progress.');
    assert.equal(live.tokens, '0');
    assert.deepEqual(live.steps, [
      { index: '1', kind: 'ask', ok: 'false', text: '1. ask which wiki? (failed) — awaiting the user' },
    ]);

    await submitTask(browser, 'reindex everything');
    await browser.waitFor("document.querySelector('[data-shell=\"task-runs\"]')?.getAttribute('data-task-done') === '2'");
    const stopped = obj(await browser.evaluate(readPanel));
    assert.equal(stopped.status, 'cancelled');
    assert.equal(stopped.resultKind, 'cancelled');
    assert.equal(stopped.result, 'Cancelled before an outcome.');
    assert.deepEqual(stopped.steps, []);
    assert.equal(stopped.alert, null);
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the task-run panel refreshes a live run and keeps the last render when the host refuses', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-task-run-shell-'));
  const { gateway, handle } = buildHost(dir);
  const live = createTaskRunSurfaceHost({
    runs: [
      {
        runId: 'run-live',
        task: 'index the wiki',
        status: 'running',
        steps: [{ index: 1, kind: 'model', name: 'deepseek-chat', ok: true }],
        usage: { requests: 1, toolCalls: 0, tokens: 120 },
      },
    ],
  });
  const finished = createTaskRunSurfaceHost({
    runs: [
      {
        runId: 'run-live',
        task: 'index the wiki',
        status: 'completed',
        steps: [
          { index: 1, kind: 'model', name: 'deepseek-chat', ok: true },
          { index: 2, kind: 'tool', name: 'wiki.index', ok: true, detail: '42 pages' },
          { index: 3, kind: 'model', name: 'deepseek-chat', ok: true },
        ],
        result: { ok: true, text: 'Indexed 42 pages.' },
        usage: { requests: 3, toolCalls: 1, tokens: 980 },
      },
    ],
  });
  let loads = 0;
  let refuse = false;
  const entries = (request: { method?: string | undefined; path: string; query: Record<string, string>; body: unknown }) => {
    if (request.method === 'GET' && request.path === '/task-runs/run-live') {
      if (refuse) {
        return { status: 400, body: { code: 'E_HOST_INPUT', message: 'run is unavailable' } };
      }
      const surface = loads === 0 ? live : finished;
      loads += 1;
      return surface.handle(request);
    }
    return live.handle(request);
  };
  const server = await startShellServer({
    gateway: gateway as never,
    bootSession: handle,
    entries,
    taskRunSurface: true,
    importSurface: false,
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-shell=\"task-runs\"]') !== null");

    await submitTask(browser, 'index the wiki');
    await browser.waitFor("document.querySelector('[data-shell=\"task-runs\"]')?.getAttribute('data-task-done') === '1'");
    const liveView = obj(await browser.evaluate(readPanel));
    assert.equal(liveView.status, 'running');
    assert.equal(liveView.resultKind, 'pending');
    assert.equal(liveView.tokens, '120');
    assert.equal(liveView.refreshDisabled, false);

    // Refreshing reloads the same run from the host: the run advanced to completed.
    await browser.evaluate("document.querySelector('[data-task-run-refresh]').click()");
    await browser.waitFor("document.querySelector('[data-task-run-status]')?.textContent === 'Loaded run-live: completed, 3 step(s).'");
    const advanced = obj(await browser.evaluate(readPanel));
    assert.equal(advanced.status, 'completed');
    assert.equal(advanced.resultKind, 'answer');
    assert.equal(advanced.result, 'Indexed 42 pages.');
    assert.equal(advanced.tokens, '980');
    assert.equal(advanced.done, '1');
    assert.deepEqual(advanced.steps, [
      { index: '1', kind: 'model', ok: 'true', text: '1. model deepseek-chat' },
      { index: '2', kind: 'tool', ok: 'true', text: '2. tool wiki.index — 42 pages' },
      { index: '3', kind: 'model', ok: 'true', text: '3. model deepseek-chat' },
    ]);

    // A refused refresh names the host code and leaves the rendered run in place.
    refuse = true;
    await browser.evaluate("document.querySelector('[data-task-run-refresh]').click()");
    await browser.waitFor("document.querySelector('[data-task-run-status]')?.textContent === 'Refresh refused: E_HOST_INPUT'");
    const held = obj(await browser.evaluate(readPanel));
    assert.equal(held.status, 'completed');
    assert.equal(held.result, 'Indexed 42 pages.');
    assert.equal(held.tokens, '980');
    assert.equal(held.alert, 'E_HOST_INPUT');
    assert.equal(held.refreshDisabled, false);
    assert.equal(loads, 2);
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
