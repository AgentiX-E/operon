import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBrowser } from '../../../scripts/test-support/browser.ts';
import { startShellServer } from './shell-harness.ts';
import { injectAxe, runAxe } from './axe.ts';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { ViewRegistry, LinkageBus } = __gateway;
import { createHost } from '@agentix-e/operon-example-host';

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
