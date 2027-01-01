// The example shell's Improve panel: the host advertises a skill digest and
// failed runs, the panel proposes a bounded edit through the public improve
// entry, evaluates it on paired holdout trials and shows acceptance, rejection
// and suppression exactly as the entry decided them.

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
import { createHost, createSkillImproveHost } from '@agentix-e/operon-example-host';

const shellIndex = 'examples/shell/index.html';
const DIGEST = 'sha256:skill-1';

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
  const section = document.querySelector('[data-shell="improve"]');
  return {
    status: section?.querySelector('[data-improve-status]')?.textContent ?? '',
    phase: section?.getAttribute('data-improve-phase') ?? null,
    done: section?.getAttribute('data-improve-done') ?? null,
    alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
    digest: section?.getAttribute('data-improve-digest') ?? null,
    runs: section?.querySelector('[data-improve-runs]')?.textContent ?? '',
    edit: section?.querySelector('[data-improve-proposal]')?.getAttribute('data-improve-edit') ?? null,
    ops: [...document.querySelectorAll('[data-improve-op]')].map((row) => ({
      op: row.getAttribute('data-improve-op'),
      path: row.getAttribute('data-improve-path'),
      text: row.textContent,
    })),
    evaluateDisabled: section?.querySelector('[data-improve-evaluate]')?.disabled ?? null,
    verdict: section?.querySelector('[data-improve-evaluation]')?.getAttribute('data-improve-verdict') ?? null,
    lift: section?.querySelector('[data-improve-lift]')?.textContent ?? null,
    trials: [...document.querySelectorAll('[data-improve-trial]')].map((row) => row.getAttribute('data-improve-trial')),
    rejected: section?.querySelector('[data-improve-rejected]')?.textContent ?? null,
    newDigest: section?.querySelector('[data-improve-new-digest]')?.textContent ?? null,
  };
})()`;

const object = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

const rows = (baseline: number, candidate: number) => Array.from({ length: 5 }, () => ({ baseline, candidate }));

test('the improve panel proposes, evaluates and shows an accepted edit', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-improve-shell-'));
  const { gateway, handle } = buildHost(dir);
  const improveHost = createSkillImproveHost({
    digest: DIGEST,
    failures: ['run-1', 'run-2'],
    proposal: {
      editId: 'edit-1',
      ops: [{ op: 'replace', path: 'steps.0.operationId' }],
      stepsBefore: 4,
      stepsAfter: 4,
    },
    trials: rows(0.5, 0.75),
    newDigest: 'sha256:skill-v2',
  });
  const server = await startShellServer({
    gateway,
    bootSession: handle,
    improve: { digest: DIGEST, failureRunIds: ['run-1', 'run-2'] },
    importSurface: false,
    entries: (request) => improveHost.handle(request),
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-shell=\"improve\"]').length === 1");

    const initial = object(await browser.evaluate(readPanel));
    assert.equal(initial.alert, null);
    assert.equal(initial.digest, DIGEST);
    assert.equal(initial.runs, 'Failed runs: run-1, run-2');
    assert.equal(initial.phase, null);
    assert.equal(initial.evaluateDisabled, true);

    await browser.evaluate("document.querySelector('[data-improve-propose]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="improve"]')?.getAttribute('data-improve-done') === '1'`);
    const proposed = object(await browser.evaluate(readPanel));
    assert.equal(proposed.phase, 'proposed');
    assert.equal(proposed.edit, 'edit-1');
    assert.deepEqual(proposed.ops, [
      { op: 'replace', path: 'steps.0.operationId', text: 'replace steps.0.operationId' },
    ]);
    assert.equal(proposed.evaluateDisabled, false);
    assert.match(String(proposed.status), /Proposed edit-1/);

    await browser.evaluate("document.querySelector('[data-improve-evaluate]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="improve"]')?.getAttribute('data-improve-done') === '2'`);
    const accepted = object(await browser.evaluate(readPanel));
    assert.equal(accepted.phase, 'accepted');
    assert.equal(accepted.verdict, 'true');
    assert.equal(accepted.lift, 'lift 0.25 · strict-lift');
    assert.deepEqual(accepted.trials, ['1', '2', '3', '4', '5']);
    assert.equal(accepted.rejected, 'rejections 0');
    assert.equal(accepted.newDigest, 'accepted digest sha256:skill-v2');
    assert.match(String(accepted.status), /accepted \(strict-lift\)/);

    const paths = server.requests
      .filter((request) => request.path.startsWith('/skills/'))
      .map((request) => `${request.method} ${request.path}`);
    assert.equal(paths.includes(`POST /skills/${DIGEST}/edits:propose`), true);
    assert.equal(paths.includes(`POST /skills/${DIGEST}/edits/edit-1:evaluate`), true);
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a rejected edit shows its counter, suppression and no new digest', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-improve-suppressed-'));
  const { gateway, handle } = buildHost(dir);
  const improveHost = createSkillImproveHost({
    digest: DIGEST,
    failures: ['run-9'],
    proposal: {
      editId: 'edit-2',
      ops: [{ op: 'delete', path: 'steps.1' }],
      stepsBefore: 2,
      stepsAfter: 2,
    },
    trials: rows(0.5, 0.5),
    newDigest: 'sha256:unused',
    priorRejections: 2,
  });
  const server = await startShellServer({
    gateway,
    bootSession: handle,
    improve: { digest: DIGEST, failureRunIds: ['run-9'] },
    importSurface: false,
    entries: (request) => improveHost.handle(request),
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-shell=\"improve\"]').length === 1");
    await browser.evaluate("document.querySelector('[data-improve-propose]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="improve"]')?.getAttribute('data-improve-done') === '1'`);
    await browser.evaluate("document.querySelector('[data-improve-evaluate]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="improve"]')?.getAttribute('data-improve-done') === '2'`);
    const rejected = object(await browser.evaluate(readPanel));
    assert.equal(rejected.alert, null);
    assert.equal(rejected.phase, 'rejected');
    assert.equal(rejected.verdict, 'false');
    assert.equal(rejected.lift, 'lift 0 · no-improvement');
    assert.equal(rejected.rejected, 'rejections 3 · suppressed');
    assert.equal(rejected.newDigest, null);
    assert.match(String(rejected.status), /rejected \(no-improvement\) — direction suppressed/);
    const digests = server.requests.filter((request) => request.path.includes('unused'));
    assert.equal(digests.length, 0);
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
