import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBrowser } from '../../../scripts/test-support/browser.ts';
import type { Browser } from '../../../scripts/test-support/browser.ts';
import { startShellServer } from './shell-harness.ts';
import { injectAxe, runAxe } from './axe.ts';
import { gateway as __gateway, workflow as W } from '@agentix-e/operon-runtime';
const { ViewRegistry, LinkageBus } = __gateway;
import {
  createHost, createSkillLearnHost, createSkillImproveHost, createBuildSurfaceHost, createAuditSurfaceHost,
  createTaskRunSurfaceHost,
} from '@agentix-e/operon-example-host';

const shellIndex = 'examples/shell/index.html';

const planPayload = {
  kind: 'agent.plan',
  lsn: 1,
  data: { steps: [{ path: 'do.0', kind: 'do' }, { path: 'do.0/do.1', kind: 'call' }] },
  actions: [{ id: 'run', labelKey: 'action.run.label', requires: 'run.write' }],
  redacted: ['token'],
};

const reviewPayload = {
  kind: 'agent.run',
  lsn: 2,
  data: {
    runId: 'r1',
    review: {
      reviewId: 'rev-1',
      revision: 'r2',
      digest: 'd-abc',
      status: 'open',
      agentAlive: true,
      files: [{
        path: 'src/b.mjs',
        status: 'modified',
        hunks: [{
          oldStart: 1,
          newStart: 1,
          lines: [
            { kind: 'context', content: 'const a = 1;' },
            { kind: 'add', content: 'const b = 2;' },
          ],
        }],
      }],
      threads: [{
        id: 'th-2',
        status: 'open',
        anchor: { file: 'src/b.mjs', line: 2, quote: 'const b = 2;' },
        replies: [{ author: 'alice', body: 'keep this concise' }],
      }],
      openCount: 1,
    },
  },
};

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
      {
        id: 'review.operator',
        effect: 'permit',
        subject: { roles: ['operator'] },
        action: { names: ['review.submit'] },
        resource: { types: ['review'] },
      },
    ],
    views: new ViewRegistry(),
    bus: new LinkageBus({ capacity: 8 }),
    frames: [],
    dispatch: () => ({ performed: true }),
  });
  const boot = host.openSession({ sub: 'user-1', roles: ['operator'], tenant: 't1' });
  host.gateway.push({ sessionId: boot.handle, viewId: 'run.plan', payload: planPayload });
  host.gateway.push({ sessionId: boot.handle, viewId: 'run.review', payload: reviewPayload });
  return { gateway: host.gateway, handle: boot.handle };
}

test('every shell surface passes the WCAG 2.2 axe rules and the scan catches an unlabeled control', { timeout: 90000 }, async () => {
  const { gateway, handle } = buildHost(mkdtempSync(join(tmpdir(), 'operon-a11y-')));
  const server = await startShellServer({ gateway, bootSession: handle });
  let browser = null;
  try {
    browser = await launchBrowser();
    // A desktop viewport exercises the three-column review layout; a narrow
    // one exercises the stacked layout. Both must pass the same rules.
    await browser.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[role=\"treeitem\"]').length === 2");
    await injectAxe(browser);

    // Negative control: the scan must flag a control with no accessible name,
    // otherwise a zero-violation result would prove nothing about the scan.
    await browser.evaluate(`(() => {
      const probe = document.createElement('button');
      probe.id = 'axe-probe';
      probe.textContent = '';
      probe.setAttribute('aria-label', '');
      document.body.appendChild(probe);
    })()`);
    const probe = await runAxe(browser);
    assert.equal(
      probe.violations.some((rule) => rule.id === 'button-name' && rule.targets.includes('#axe-probe')),
      true,
      `axe did not report the unlabeled probe: ${JSON.stringify(probe.violations)}`,
    );
    await browser.evaluate("document.getElementById('axe-probe').remove()");

    const scans = [];
    scans.push({ state: 'plan', ...(await runAxe(browser)) });

    await browser.evaluate("document.querySelector('[data-panel-tab=\"run.review\"]').click()");
    await browser.waitFor("document.querySelector('[data-review-panel]') !== null");
    scans.push({ state: 'review', ...(await runAxe(browser)) });

    // Open a line composer and queue one pending comment, then reopen a
    // second composer with a draft so the thread form is on screen too.
    await browser.evaluate(`(() => {
      document.querySelector('[data-review-comment="2"]').click();
    })()`);
    await browser.waitFor("document.querySelector('[data-review-thread-draft]') !== null");
    await browser.evaluate(`(() => {
      const area = document.querySelector('[data-review-thread-draft]');
      area.value = 'please rename this binding';
      area.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    scans.push({ state: 'composer', ...(await runAxe(browser)) });
    await browser.evaluate("document.querySelector('[data-review-pending-add]').click()");
    await browser.waitFor("document.querySelector('[data-review-pending-item]') !== null");
    scans.push({ state: 'pending', ...(await runAxe(browser)) });

    await browser.evaluate("document.querySelector('[data-review-comment=\"2\"]').click()");
    await browser.waitFor("document.querySelector('[data-review-thread-draft]') !== null");
    scans.push({ state: 'composer-pending', ...(await runAxe(browser)) });

    for (const scan of scans) {
      assert.deepEqual(
        scan.violations,
        [],
        `${scan.state} has axe violations: ${JSON.stringify(scan.violations)}`,
      );
      assert.deepEqual(
        scan.undecidedContrast,
        [],
        `${scan.state} has colour-contrast nodes axe could not decide: ${JSON.stringify(scan.undecidedContrast)}`,
      );
    }

    // Geometry on the desktop layout: the three panes sit side by side
    // without overlapping and each diff row stays inside the document pane,
    // so every comment control is fully clickable at the WCAG 2.2 target size.
    const wide = await browser.evaluate<{
      separated: boolean;
      cellsInside: boolean;
      target: { width: number; height: number };
      overflow: boolean;
    }>(`(() => {
      const panel = document.querySelector('[data-review-panel]');
      const nav = panel.querySelector('nav').getBoundingClientRect();
      const doc = panel.querySelector('section[aria-label="Review document"]').getBoundingClientRect();
      const aside = panel.querySelector('aside').getBoundingClientRect();
      const cells = [...panel.querySelectorAll('tbody td')].map((td) => td.getBoundingClientRect());
      const button = panel.querySelector('[data-review-comment="2"]').getBoundingClientRect();
      return {
        separated: nav.right <= doc.left && doc.right <= aside.left,
        cellsInside: cells.every((cell) => cell.left >= doc.left && cell.right <= doc.right + 0.5),
        target: { width: button.width, height: button.height },
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    })()`);
    assert.equal(wide.separated, true, 'the three review panes must not overlap');
    assert.equal(wide.cellsInside, true, 'diff cells must stay inside the document pane');
    assert.equal(wide.overflow, false, 'the desktop page must not scroll horizontally');
    assert.equal(wide.target.width >= 24 && wide.target.height >= 24, true, `comment target: ${JSON.stringify(wide.target)}`);

    // Narrow viewport: the panes stack in source order, nothing overflows,
    // and the whole surface still passes the rules with a composer open.
    await browser.send('Emulation.setDeviceMetricsOverride', {
      width: 420, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    const narrow = await runAxe(browser);
    assert.deepEqual(narrow.violations, [], `narrow layout has axe violations: ${JSON.stringify(narrow.violations)}`);
    assert.deepEqual(narrow.undecidedContrast, [], `narrow layout undecided contrast: ${JSON.stringify(narrow.undecidedContrast)}`);
    const stacked = await browser.evaluate<{ stacked: boolean; overflow: boolean }>(`(() => {
      const panel = document.querySelector('[data-review-panel]');
      const nav = panel.querySelector('nav').getBoundingClientRect();
      const doc = panel.querySelector('section[aria-label="Review document"]').getBoundingClientRect();
      const aside = panel.querySelector('aside').getBoundingClientRect();
      return {
        stacked: nav.bottom <= doc.top && doc.bottom <= aside.top,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    })()`);
    assert.equal(stacked.stacked, true, 'the narrow review panes must stack vertically');
    assert.equal(stacked.overflow, false, 'the narrow page must not scroll horizontally');
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
});


test('the entry panels pass the axe scan and keyboard traversal keeps a visible focus ring', { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-a11y-entries-'));
  const { gateway, handle } = buildHost(dir);
  const learnHost = createSkillLearnHost({
    runs: [
      { runId: 'run-1', lsn: 1, outcome: 'completed' },
      { runId: 'run-2', lsn: 2, outcome: 'completed' },
    ],
    candidate: {
      digest: 'sha256:candidate-1',
      steps: [{ kind: 'get', support: { yes: 2, total: 2 } }],
      holdout: { with: 0.75, without: 0.5 },
    },
    reviewToken: 'human-approval',
  });
  const improveHost = createSkillImproveHost({
    digest: 'sha256:skill-1',
    failures: ['run-1', 'run-2'],
    proposal: {
      editId: 'edit-1',
      ops: [{ op: 'replace', path: 'steps.0.operationId' }],
      stepsBefore: 4,
      stepsAfter: 4,
    },
    trials: Array.from({ length: 5 }, () => ({ baseline: 0.5, candidate: 0.75 })),
    newDigest: 'sha256:skill-v2',
  });
  const buildSurface = createBuildSurfaceHost({
    agentId: 'agent-1',
    sessionId: 'sess-1',
    runs: [
      {
        runId: 'run-1',
        goal: 'triage open tickets',
        usedTokens: 1200,
        steps: [{ path: '/do/0', kind: 'do' }],
        diagnostics: {
          items: [{ code: 'E_WORKFLOW_STEP_UNRESOLVED', path: '/do/1', message: 'unknown function tickets.list' }],
          repairRounds: 1,
          repairExhausted: false,
        },
        definitionDigest: null,
        generations: [{ g: 1, verdict: null }],
        planDiffs: { '1:2': [{ path: '/do/1', kind: 'replaced' }] },
      },
    ],
  });
  const auditTrail = (() => {
    const audit = W.createWorkflowAudit();
    audit.append({ type: 'workflow.run.started', runId: 'run-1' });
    audit.append({ type: 'workflow.step.completed', runId: 'run-1', data: { stepId: 'fetch', statusCode: 200 } });
    audit.append({ type: 'workflow.run.completed', runId: 'run-1' });
    return W.exportWorkflowAudit(audit);
  })();
  const auditSurface = createAuditSurfaceHost({ trails: [{ runId: 'run-1', trail: auditTrail }] });
  const taskRunSurface = createTaskRunSurfaceHost({
    runs: [
      {
        runId: 'run-1',
        task: 'summarise the open tickets',
        status: 'completed',
        steps: [
          { index: 1, kind: 'model', name: 'deepseek-chat', ok: true },
          { index: 2, kind: 'tool', name: 'tickets.list', ok: true, detail: '3 rows' },
        ],
        result: { ok: true, text: 'There are three open tickets.' },
        usage: { requests: 2, toolCalls: 1, tokens: 340 },
      },
    ],
  });
  const entries = (request: { method?: string | undefined; path: string; query: Record<string, string>; body: unknown }) => {
    if (request.path === '/audit/trails' || request.path.startsWith('/audit/trails/')) {
      return auditSurface.handle(request);
    }
    if (request.path === '/task-runs' || request.path.startsWith('/task-runs/')) {
      return taskRunSurface.handle(request);
    }
    if (request.method === 'GET' && request.path === '/skills/resources') {
      return {
        status: 200,
        body: { results: [{ resources: [] }], applied: 1, degraded: false, checks: { ok: true }, explain: {} },
      };
    }
    if (request.path.endsWith('/edits:propose') || request.path.includes('/edits/') && request.path.endsWith(':evaluate')) {
      return improveHost.handle(request);
    }
    if (request.path.startsWith('/agents/') || request.path === '/skills/candidates:induce' || request.path.endsWith(':register')) {
      return learnHost.handle(request);
    }
    return buildSurface.handle(request);
  };
  const server = await startShellServer({
    gateway,
    bootSession: handle,
    learnAgent: 'agent-7',
    improve: { digest: 'sha256:skill-1', failureRunIds: ['run-1', 'run-2'] },
    build: { agentId: 'agent-1', sessionId: 'sess-1' },
    auditSurface: true,
    taskRunSurface: true,
    entries,
  });
  let browser = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor(`(() => {
      const names = ['import', 'learn', 'improve', 'build', 'audit', 'task-runs'];
      // The entry panels mount before the gateway stream paints the view
      // panels, and the page's only h1 is the active view's heading; wait for
      // it so the scan never runs against a half-painted page.
      return document.querySelector('h1') !== null && names.every((name) => document.querySelector('[data-shell="' + name + '"]') !== null);
    })()`);
    await injectAxe(browser);

    const scan = await runAxe(browser);
    assert.deepEqual(scan.violations, [], `entry panels have axe violations: ${JSON.stringify(scan.violations)}`);
    assert.deepEqual(scan.undecidedContrast, [], `entry panels undecided contrast: ${JSON.stringify(scan.undecidedContrast)}`);

    // The same panels must pass the rules under the dark colour scheme, so a
    // dark token override cannot silently drop a control below AA contrast.
    await browser.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'dark' }],
    });
    const darkGround = await browser.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()");
    assert.equal(darkGround, '#0e141b', 'dark colour scheme was not applied');
    const darkScan = await runAxe(browser);
    assert.deepEqual(darkScan.violations, [], `dark scheme axe violations: ${JSON.stringify(darkScan.violations)}`);
    assert.deepEqual(darkScan.undecidedContrast, [], `dark scheme undecided contrast: ${JSON.stringify(darkScan.undecidedContrast)}`);
    await browser.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'light' }],
    });

    // Keyboard traversal: the page must expose a real tab sequence and every
    // focused stop must paint a visible ring, not just rely on hover styles.
    interface TabStop {
      panel: string;
      tag: string;
      id: string;
      cls: string;
      role: string | null;
      label: string | null;
      outlineStyle: string;
      outlineWidth: number;
      outlineColor: string;
    }
    const stops: TabStop[] = [];
    for (let index = 0; index < 14; index += 1) {
      await browser.pressKey({ key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
      const stop = await browser.evaluate<TabStop | null>(`(() => {
        const node = document.activeElement;
        if (node === null || node === document.body) return null;
        const style = getComputedStyle(node);
        return {
          panel: node.closest('[data-shell]')?.getAttribute('data-shell') ?? 'page',
          tag: node.tagName.toLowerCase(),
          id: node.id,
          cls: node.className,
          role: node.getAttribute('role'),
          label: node.getAttribute('aria-label'),
          outlineStyle: style.outlineStyle,
          outlineWidth: Number.parseFloat(style.outlineWidth),
          outlineColor: style.outlineColor,
        };
      })()`);
      if (stop !== null) stops.push(stop);
    }
    assert.equal(stops.length >= 8, true, `expected a real tab sequence, got ${JSON.stringify(stops)}`);
    for (const stop of stops) {
      assert.notEqual(stop.outlineStyle, 'none', `focused ${stop.tag} in ${stop.panel} has no outline: ${JSON.stringify(stop)}`);
      assert.equal(stop.outlineWidth >= 2, true, `focused ${stop.tag} in ${stop.panel} outline too thin: ${JSON.stringify(stop)}`);
    }
    const panels = new Set(stops.map((stop) => stop.panel));
    assert.equal(panels.size >= 2, true, `tab sequence should cross panels, got ${[...panels].join(',')}`);
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
});


test('the build panel passes the axe scan in its diagnostics, frozen and unmet states', { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-a11y-build-'));
  const { gateway, handle } = buildHost(dir);
  const buildSurface = createBuildSurfaceHost({
    agentId: 'agent-1',
    sessionId: 'sess-1',
    runs: [
      {
        runId: 'run-1',
        goal: 'triage open tickets',
        usedTokens: 1200,
        steps: [{ path: '/do/0', kind: 'do' }, { path: '/do/1', kind: 'do' }],
        diagnostics: {
          items: [{ code: 'E_WORKFLOW_STEP_UNRESOLVED', path: '/do/1', message: 'unknown function tickets.list' }],
          repairRounds: 1,
          repairExhausted: false,
        },
        definitionDigest: null,
        generations: [{ g: 1, verdict: null }],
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
      },
    ],
  });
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
    const page = await launchBrowser();
    browser = page;
    await page.navigate(`${server.url}/${shellIndex}`);
    await page.waitFor("document.querySelectorAll('[data-shell=\"build\"]').length === 1");
    await injectAxe(page);

    const plan = async (goal: string, done: number): Promise<void> => {
      await page.evaluate(`(() => {
        const input = document.querySelector('[data-build-goal]');
        input.value = ${JSON.stringify(goal)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[data-build-submit]').click();
      })()`);
      await page.waitFor(`document.querySelector('[data-shell="build"]')?.getAttribute('data-build-done') === '${done}'`);
    };
    const scan = async (state: string): Promise<void> => {
      const report = await runAxe(page);
      assert.deepEqual(report.violations, [], `${state} state axe violations: ${JSON.stringify(report.violations)}`);
      assert.deepEqual(report.undecidedContrast, [], `${state} state undecided contrast: ${JSON.stringify(report.undecidedContrast)}`);
    };

    await plan('triage open tickets', 1);
    await scan('diagnostics');

    await plan('list closed tickets', 2);
    await page.evaluate("document.querySelector('[data-build-export]').click()");
    await page.waitFor(`document.querySelector('[data-shell="build"]')?.getAttribute('data-build-done') === '3'`);
    await scan('frozen');

    await plan('roll back a bad release', 4);
    await page.evaluate(`(() => {
      const input = document.querySelector('[data-build-rollback-generation]');
      input.value = '2';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-build-rollback]').click();
    })()`);
    await page.waitFor(`document.querySelector('[data-shell="build"]')?.getAttribute('data-build-done') === '5'`);
    await scan('unmet');

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 420, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await scan('unmet-narrow');
    const overflow = await page.evaluate<boolean>('document.documentElement.scrollWidth > window.innerWidth');
    assert.equal(overflow, false, 'the narrow build panel must not scroll horizontally');
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
});
