// The example shell's Build panel: the host advertises an agent and session,
// the panel submits a goal through the public build entry, inspects the run's
// steps, diagnostics, definition and lineage, replans while diagnostics
// remain, triggers a frozen definition and compares generations when unmet.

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
import { createHost, createBuildSurfaceHost } from '@agentix-e/operon-example-host';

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
  const section = document.querySelector('[data-shell="build"]');
  if (section === null) return null;
  const q = (sel) => section.querySelector(sel);
  return {
    alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
    agent: section.getAttribute('data-build-agent'),
    session: section.getAttribute('data-build-session'),
    phase: section.getAttribute('data-build-phase'),
    done: section.getAttribute('data-build-done'),
    last: section.getAttribute('data-build-last'),
    triggered: section.getAttribute('data-build-triggered'),
    status: q('[data-build-status]')?.textContent ?? '',
    run: q('[data-build-run]')?.textContent ?? '',
    tokens: q('[data-build-tokens]')?.textContent ?? '',
    generation: q('[data-build-generation]')?.textContent ?? '',
    definition: q('[data-build-definition]')?.textContent ?? '',
    repairRounds: q('[data-build-repair-rounds]')?.textContent ?? '',
    steps: [...section.querySelectorAll('[data-build-step]')].map((li) => ({
      path: li.getAttribute('data-build-step-path'),
      kind: li.getAttribute('data-build-step-kind'),
      text: li.textContent,
    })),
    diagnostics: [...section.querySelectorAll('[data-build-diagnostic]')].map((li) => ({
      code: li.getAttribute('data-build-code'),
      path: li.getAttribute('data-build-path'),
      text: li.textContent,
    })),
    changes: [...section.querySelectorAll('[data-build-change]')].map((li) => li.textContent),
    inspectDisabled: q('[data-build-inspect]')?.disabled ?? null,
    replanDisabled: q('[data-build-replan]')?.disabled ?? null,
    triggerDisabled: q('[data-build-trigger]')?.disabled ?? null,
    diffDisabled: q('[data-build-diff]')?.disabled ?? null,
    exportDisabled: q('[data-build-export]')?.disabled ?? null,
    rollbackDisabled: q('[data-build-rollback]')?.disabled ?? null,
    exported: section.getAttribute('data-build-exported'),
    rolledBackTo: section.getAttribute('data-build-rolled-back-to'),
    exportText: q('[data-build-export-result]')?.textContent ?? '',
    submitDisabled: q('[data-build-submit]')?.disabled ?? null,
  };
})()`;

const object = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

const typeInto = async (browser: Browser, selector: string, value: string): Promise<void> => {
  await browser.evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  })()`);
};

const runs = [
  {
    runId: 'run-1',
    goal: 'triage open tickets',
    usedTokens: 1200,
    steps: [
      { path: '/do/0', kind: 'do' },
      { path: '/do/1', kind: 'do' },
    ],
    diagnostics: {
      items: [{ code: 'E_WORKFLOW_STEP_UNRESOLVED', path: '/do/1', message: 'unknown function tickets.list' }],
      repairRounds: 1,
      repairExhausted: false,
      unresolvedTools: [],
    },
    definitionDigest: null,
    generations: [{ g: 1, verdict: null }],
    planDiffs: { '1:2': [{ path: '/do/1', kind: 'replaced' }] },
  },
  {
    runId: 'run-2',
    goal: 'list closed tickets',
    usedTokens: 800,
    steps: [{ path: '/do/0', kind: 'do' }],
    diagnostics: { items: [], repairRounds: 0, repairExhausted: false },
    definitionDigest: 'sha256:def-2',
    generations: [{ g: 1, verdict: 'met' }],
  },
  {
    runId: 'run-3',
    goal: 'roll back a bad release',
    steps: [],
    diagnostics: { items: [], repairRounds: 2, repairExhausted: false },
    definitionDigest: null,
    generations: [{ g: 2, verdict: 'unmet' }],
    planDiffs: { '2:3': [{ path: '/do/0', kind: 'removed' }] },
  },
];

test('the build panel plans a goal, shows diagnostics and replans', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-build-shell-'));
  const { gateway, handle } = buildHost(dir);
  const buildSurface = createBuildSurfaceHost({ agentId: 'agent-1', sessionId: 'sess-1', runs });
  const server = await startShellServer({
    gateway,
    bootSession: handle,
    build: { agentId: 'agent-1', sessionId: 'sess-1' },
    importSurface: false,
    entries: (request) => {
      try {
        return buildSurface.handle(request);
      } catch (error) {
        const failure = error as { code?: string; message?: string };
        return { status: 400, body: { code: failure.code ?? 'E_HOST_INPUT', message: failure.message ?? 'refused' } };
      }
    },
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-shell=\"build\"]').length === 1");

    const initial = object(await browser.evaluate(readPanel));
    assert.equal(initial.alert, null);
    assert.equal(initial.agent, 'agent-1');
    assert.equal(initial.session, 'sess-1');
    assert.equal(initial.phase, 'idle');
    assert.equal(initial.status, 'Ready to plan.');
    assert.equal(initial.inspectDisabled, true);
    assert.equal(initial.replanDisabled, true);
    assert.equal(initial.triggerDisabled, true);
    assert.equal(initial.diffDisabled, true);

    await typeInto(browser, '[data-build-goal]', 'triage open tickets');
    await browser.evaluate("document.querySelector('[data-build-submit]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="build"]')?.getAttribute('data-build-done') === '1'`);
    const planned = object(await browser.evaluate(readPanel));
    assert.equal(planned.phase, 'diagnostics');
    assert.equal(planned.last, 'planned');
    assert.equal(planned.status, 'Planned run-1: diagnostics');
    assert.equal(planned.run, 'run-1');
    assert.equal(planned.tokens, '1200');
    assert.equal(planned.generation, '1');
    assert.equal(planned.definition, 'none');
    assert.equal(planned.repairRounds, '1');
    assert.deepEqual(planned.steps, [
      { path: '/do/0', kind: 'do', text: 'do /do/0' },
      { path: '/do/1', kind: 'do', text: 'do /do/1' },
    ]);
    assert.deepEqual(planned.diagnostics, [
      {
        code: 'E_WORKFLOW_STEP_UNRESOLVED',
        path: '/do/1',
        text: 'E_WORKFLOW_STEP_UNRESOLVED /do/1 — unknown function tickets.list',
      },
    ]);
    assert.equal(planned.inspectDisabled, false);
    assert.equal(planned.replanDisabled, false);
    assert.equal(planned.triggerDisabled, true);
    assert.equal(planned.diffDisabled, true);

    await browser.evaluate("document.querySelector('[data-build-replan]').click()");
    const emptyReason = object(await browser.evaluate(readPanel));
    assert.equal(emptyReason.status, 'Enter a reason to replan.');
    assert.equal(emptyReason.done, '1');

    await typeInto(browser, '[data-build-reason]', 'the tickets list function is missing');
    await browser.evaluate("document.querySelector('[data-build-replan]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="build"]')?.getAttribute('data-build-done') === '2'`);
    const replanned = object(await browser.evaluate(readPanel));
    assert.equal(replanned.last, 'replanned');
    assert.equal(replanned.status, 'Replanned run-1: the tickets list function is missing');
    assert.equal(replanned.triggered, null);

    const paths = server.requests.map((request) => `${request.method} ${request.path}`);
    assert.equal(paths.includes('POST /agents/agent-1/sessions/sess-1/messages'), true);
    assert.equal(paths.includes('GET /runs/run-1/steps'), true);
    assert.equal(paths.includes('GET /runs/run-1/diagnostics'), true);
    assert.equal(paths.includes('GET /runs/run-1/definition'), true);
    assert.equal(paths.includes('GET /runs/run-1/lineage'), true);
    assert.equal(paths.includes('POST /runs/run-1/replan'), true);
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the build panel triggers a frozen run and diffs an unmet run', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-build-frozen-'));
  const { gateway, handle } = buildHost(dir);
  const buildSurface = createBuildSurfaceHost({ agentId: 'agent-1', sessionId: 'sess-1', runs });
  const server = await startShellServer({
    gateway,
    bootSession: handle,
    build: { agentId: 'agent-1', sessionId: 'sess-1' },
    importSurface: false,
    entries: (request) => {
      try {
        return buildSurface.handle(request);
      } catch (error) {
        const failure = error as { code?: string; message?: string };
        return { status: 400, body: { code: failure.code ?? 'E_HOST_INPUT', message: failure.message ?? 'refused' } };
      }
    },
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-shell=\"build\"]').length === 1");

    await typeInto(browser, '[data-build-goal]', 'list closed tickets');
    await browser.evaluate("document.querySelector('[data-build-submit]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="build"]')?.getAttribute('data-build-done') === '1'`);
    const frozen = object(await browser.evaluate(readPanel));
    assert.equal(frozen.phase, 'frozen');
    assert.equal(frozen.definition, 'sha256:def-2');
    assert.equal(frozen.tokens, '800');
    assert.equal(frozen.triggerDisabled, false);
    assert.equal(frozen.replanDisabled, true);

    await browser.evaluate("document.querySelector('[data-build-trigger]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="build"]')?.getAttribute('data-build-done') === '2'`);
    const triggered = object(await browser.evaluate(readPanel));
    assert.equal(triggered.last, 'triggered');
    assert.equal(triggered.triggered, 'run-2');
    assert.equal(triggered.status, 'Triggered run-2');
    assert.equal(triggered.exportDisabled, false);
    assert.equal(triggered.rollbackDisabled, true);

    await browser.evaluate("document.querySelector('[data-build-export]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="build"]')?.getAttribute('data-build-done') === '3'`);
    const exported = object(await browser.evaluate(readPanel));
    assert.equal(exported.last, 'exported');
    assert.equal(exported.exported, 'sha256:def-2');
    assert.equal(exported.exportText, 'definition sha256:def-2 · 1 step(s)');
    assert.equal(exported.status, 'Exported sha256:def-2: 1 step(s)');

    await typeInto(browser, '[data-build-goal]', 'roll back a bad release');
    await browser.evaluate("document.querySelector('[data-build-submit]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="build"]')?.getAttribute('data-build-done') === '4'`);
    const unmet = object(await browser.evaluate(readPanel));
    assert.equal(unmet.phase, 'unmet');
    assert.equal(unmet.generation, '2');
    assert.equal(unmet.triggered, null);
    assert.equal(unmet.exported, null);
    assert.equal(unmet.diffDisabled, false);
    assert.equal(unmet.rollbackDisabled, false);
    assert.equal(unmet.triggerDisabled, true);
    assert.equal(unmet.exportDisabled, true);
    assert.equal(unmet.inspectDisabled, false);

    await typeInto(browser, '[data-build-diff-from]', '2');
    await typeInto(browser, '[data-build-diff-to]', '3');
    await browser.evaluate("document.querySelector('[data-build-diff]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="build"]')?.getAttribute('data-build-done') === '5'`);
    const diffed = object(await browser.evaluate(readPanel));
    assert.equal(diffed.last, 'diffed');
    assert.equal(diffed.status, 'Compared generations 2 → 3: 1 change(s)');
    assert.deepEqual(diffed.changes, ['{"path":"/do/0","kind":"removed"}']);

    // The rollback target must be a recorded generation; an unrecorded one is
    // refused by the host and the panel shows the named code.
    await typeInto(browser, '[data-build-rollback-generation]', '4');
    await browser.evaluate("document.querySelector('[data-build-rollback]').click()");
    await browser.waitFor(`document.querySelector('[role="alert"]') !== null`);
    assert.equal(object(await browser.evaluate(readPanel)).rolledBackTo, null);
    await typeInto(browser, '[data-build-rollback-generation]', '2');
    await browser.evaluate("document.querySelector('[data-build-rollback]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="build"]')?.getAttribute('data-build-done') === '6'`);
    const rolledBack = object(await browser.evaluate(readPanel));
    assert.equal(rolledBack.last, 'rolled-back');
    assert.equal(rolledBack.rolledBackTo, '2');
    assert.equal(rolledBack.status, 'Rolled back run-3 to generation 2');

    const paths = server.requests.map((request) => `${request.method} ${request.path}`);
    assert.equal(paths.includes('POST /runs'), true);
    assert.equal(paths.includes('GET /runs/run-2/export'), true);
    assert.equal(paths.includes('POST /runs/run-3/rollback'), true);
    assert.equal(paths.includes('GET /runs/run-3/plan-diff'), true);
    const requests = server.requests.filter((request) => request.path === '/runs/run-3/plan-diff');
    assert.equal(requests.length, 1);
    assert.match(String(requests[0]!.query), /from=2/);
    assert.match(String(requests[0]!.query), /to=3/);
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
