// The example shell's Audit panel: a user picks a run whose audit trail the
// host exported, the panel verifies the hash chain through the product
// verifier, replays the trail event by event and keeps a tampered trail
// readable so the broken sequence position is visible.
//
// The socket, the page, the DOM and the envelope are real. The trails are
// produced by the product audit (`createWorkflowAudit` / `exportWorkflowAudit`)
// and served by the example host's audit surface.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBrowser } from '../../../scripts/test-support/browser.ts';
import type { Browser } from '../../../scripts/test-support/browser.ts';
import { startShellServer } from './shell-harness.ts';
import { gateway as __gateway, workflow as W } from '@agentix-e/operon-runtime';
const { ViewRegistry, LinkageBus } = __gateway;
import { createHost, createAuditSurfaceHost } from '@agentix-e/operon-example-host';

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

function trailFor(runId: string, withRetry: boolean): string {
  const audit = W.createWorkflowAudit();
  audit.append({ type: 'workflow.run.started', runId });
  audit.append({ type: 'workflow.step.started', runId, data: { stepId: 'fetch' } });
  if (withRetry) audit.append({ type: 'workflow.step.retry', runId, data: { stepId: 'fetch' } });
  audit.append({ type: 'workflow.step.completed', runId, data: { stepId: 'fetch', statusCode: 200 } });
  audit.append({ type: 'workflow.run.completed', runId });
  return W.exportWorkflowAudit(audit);
}

function tamperedTrail(runId: string): Record<string, unknown> {
  const parsed = JSON.parse(trailFor(runId, false)) as { schema: string; entries: Array<Record<string, unknown>> };
  parsed.entries[1]!.type = 'workflow.step.failed';
  return parsed;
}

const readPanel = `(() => {
  const section = document.querySelector('[data-shell="audit"]');
  if (section === null) return null;
  return {
    run: section.getAttribute('data-audit-run'),
    done: section.getAttribute('data-audit-done'),
    status: section.querySelector('[data-audit-status]')?.textContent ?? '',
    verify: section.querySelector('[data-audit-verify]')?.getAttribute('data-audit-verify') ?? '',
    verifyText: section.querySelector('[data-audit-verify]')?.textContent ?? '',
    reason: section.querySelector('[data-audit-verify]')?.getAttribute('data-audit-reason') ?? '',
    trace: section.querySelector('[data-audit-trace]')?.textContent ?? '',
    position: section.querySelector('[data-audit-position]')?.textContent ?? '',
    entries: [...document.querySelectorAll('[data-audit-entry]')].map((row) => ({
      seq: row.getAttribute('data-seq'),
      type: row.getAttribute('data-type'),
      current: row.getAttribute('aria-current'),
    })),
    detail: section.querySelector('[data-audit-detail]')?.textContent ?? '',
    controls: {
      first: document.querySelector('[data-audit-first]')?.disabled,
      prev: document.querySelector('[data-audit-prev]')?.disabled,
      next: document.querySelector('[data-audit-next]')?.disabled,
      last: document.querySelector('[data-audit-last]')?.disabled,
    },
    alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
  };
})()`;

const obj = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

test('the audit panel verifies a clean trail and replays it event by event', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-audit-shell-'));
  const { gateway, handle } = buildHost(dir);
  const auditHost = createAuditSurfaceHost({
    trails: [
      { runId: 'run-clean', trail: trailFor('run-clean', true) },
      { runId: 'run-tampered', trail: tamperedTrail('run-tampered') },
    ],
  });
  const server = await startShellServer({
    gateway,
    bootSession: handle,
    entries: (request) => auditHost.handle(request),
    auditSurface: true,
    importSurface: false,
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-audit-trail] option').length === 2");

    const options = await browser.evaluate(`[...document.querySelectorAll('[data-audit-trail] option')].map((el) => ({
      value: el.value,
      text: el.textContent,
      status: el.getAttribute('data-status'),
    }))`);
    assert.deepEqual(options, [
      { value: 'run-clean', text: 'run-clean — 5 entries, verified', status: 'completed' },
      { value: 'run-tampered', text: 'run-tampered — 4 entries, broken', status: 'completed' },
    ]);

    // Load the clean trail: the product verifier accepts the chain and the
    // panel opens on the last event with every entry listed.
    await browser.evaluate(`(() => {
      const select = document.querySelector('[data-audit-trail]');
      select.value = 'run-clean';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('[data-audit-load]').click();
      return select.value;
    })()`);
    await browser.waitFor(`document.querySelector('[data-audit-done]')?.getAttribute('data-audit-done') === '1'`);
    const loaded = obj(await browser.evaluate(readPanel));
    assert.equal(loaded.run, 'run-clean');
    assert.equal(loaded.verify, 'ok');
    assert.equal(loaded.verifyText, 'chain verified through seq 5');
    assert.equal(loaded.reason, '');
    assert.equal(loaded.trace,
      'trace: completed, started seq 1, ended seq 5, 1 step, 1 retry');
    assert.equal(loaded.position, 'event 5 of 5: seq 5 workflow.run.completed');
    assert.equal((loaded.entries as unknown[]).length, 5);
    assert.deepEqual((loaded.entries as { seq: string }[]).map((row) => row.seq), ['1', '2', '3', '4', '5']);
    assert.deepEqual(loaded.controls, { first: false, prev: false, next: true, last: true });
    assert.match(String(loaded.detail), /"type": "workflow\.run\.completed"/);
    assert.match(String(loaded.detail), /"seq": 5/);

    // Replay to the first event, then step forward once.
    await browser.evaluate("document.querySelector('[data-audit-first]').click()");
    await browser.waitFor("document.querySelector('[data-audit-position]')?.textContent === 'event 1 of 5: seq 1 workflow.run.started'");
    const atFirst = obj(await browser.evaluate(readPanel));
    assert.deepEqual(atFirst.controls, { first: true, prev: true, next: false, last: false });
    assert.match(String(atFirst.detail), /"type": "workflow\.run\.started"/);
    assert.equal((atFirst.entries as { current: string }[])[0]!.current, 'true');

    await browser.evaluate("document.querySelector('[data-audit-next]').click()");
    await browser.waitFor("document.querySelector('[data-audit-position]')?.textContent.startsWith('event 2 of 5')");
    const atSecond = obj(await browser.evaluate(readPanel));
    assert.match(String(atSecond.detail), /"seq": 2/);
    assert.match(String(atSecond.detail), /"type": "workflow\.step\.started"/);
    assert.equal((atSecond.entries as { current: string }[])[1]!.current, 'true');
    assert.equal((atSecond.entries as { current: string }[])[0]!.current, 'false');

    await browser.evaluate("document.querySelector('[data-audit-last]').click()");
    await browser.waitFor("document.querySelector('[data-audit-position]')?.textContent === 'event 5 of 5: seq 5 workflow.run.completed'");
    assert.equal(obj(await browser.evaluate(readPanel)).alert, null);
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the audit panel shows a tampered trail broken at the exact sequence position', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-audit-broken-'));
  const { gateway, handle } = buildHost(dir);
  const auditHost = createAuditSurfaceHost({
    trails: [{ runId: 'run-tampered', trail: tamperedTrail('run-tampered') }],
  });
  const server = await startShellServer({
    gateway,
    bootSession: handle,
    entries: (request) => auditHost.handle(request),
    auditSurface: true,
    importSurface: false,
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-audit-trail] option').length === 1");
    await browser.evaluate(`(() => {
      document.querySelector('[data-audit-load]').click();
      return true;
    })()`);
    await browser.waitFor(`document.querySelector('[data-audit-done]')?.getAttribute('data-audit-done') === '1'`);
    const panel = obj(await browser.evaluate(readPanel));
    assert.equal(panel.run, 'run-tampered');
    assert.equal(panel.verify, 'broken');
    assert.equal(panel.verifyText, 'chain broken at seq 2 (digest)');
    assert.equal(panel.reason, 'digest');
    assert.match(String(panel.status), /chain broken at seq 2 \(digest\)/);
    // A broken trail stays readable: all four entries are listed and the
    // tampered event is the one the panel opened on.
    assert.equal((panel.entries as unknown[]).length, 4);
    assert.equal(panel.position, 'event 4 of 4: seq 4 workflow.run.completed');
    assert.equal(panel.alert, null);
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
