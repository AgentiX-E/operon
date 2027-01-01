// The example shell's Learn panel: a user selects runs, induces a skill
// candidate through the public learn entry and registers it only after typing
// the host-issued review token.
//
// The host is the example host's SkillLens surface: it serves the run history,
// returns the candidate with per-step support, holdout comparison and optional
// refusals, and refuses registration unless the review token matches.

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
import { createHost, createSkillLearnHost } from '@agentix-e/operon-example-host';

const shellIndex = 'examples/shell/index.html';
const DIGEST = 'sha256:candidate-1';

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
  const section = document.querySelector('[data-shell="learn"]');
  const candidate = section?.querySelector('[data-learn-candidate]');
  return {
    status: section?.querySelector('[data-learn-status]')?.textContent ?? '',
    phase: section?.getAttribute('data-learn-phase') ?? null,
    done: section?.getAttribute('data-learn-done') ?? null,
    alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
    runs: [...document.querySelectorAll('[data-learn-run]')].map((row) => ({
      runId: row.getAttribute('data-learn-run'),
      lsn: row.getAttribute('data-learn-lsn'),
      text: row.textContent,
    })),
    digest: candidate?.querySelector('[data-learn-digest]')?.textContent ?? null,
    verdict: candidate?.getAttribute('data-learn-verdict') ?? null,
    refusal: candidate?.getAttribute('data-learn-refusal') ?? null,
    steps: [...document.querySelectorAll('[data-learn-step]')].map((row) => ({
      kind: row.getAttribute('data-learn-step'),
      support: row.getAttribute('data-learn-support'),
    })),
    holdout: candidate?.querySelector('[data-learn-holdout]')?.textContent ?? null,
    approveDisabled: section?.querySelector('[data-learn-approve]')?.disabled ?? null,
  };
})()`;

const object = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

const selectRunsAndInduce = async (browser: Browser): Promise<void> => {
  await browser.evaluate(`(() => {
    for (const box of document.querySelectorAll('[data-shell="learn"] input[type="checkbox"]')) box.checked = true;
    document.querySelector('[data-learn-induce]').click();
    return true;
  })()`);
};

const typeToken = async (browser: Browser, value: string): Promise<void> => {
  await browser.evaluate(`(() => {
    const input = document.querySelector('[data-learn-token]');
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  })()`);
};

test('the learn panel lists history, induces a candidate and registers it with the review token', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-learn-shell-'));
  const { gateway, handle } = buildHost(dir);
  const learnHost = createSkillLearnHost({
    runs: [
      { runId: 'run-1', lsn: 1, outcome: 'completed' },
      { runId: 'run-2', lsn: 2, outcome: 'completed' },
    ],
    candidate: {
      digest: DIGEST,
      steps: [
        { kind: 'get', support: { yes: 2, total: 2 } },
        { kind: 'post', support: { yes: 1, total: 2 } },
      ],
      holdout: { with: 0.75, without: 0.5 },
      contexts: ['refunds'],
    },
    reviewToken: 'human-approval',
  });
  const server = await startShellServer({
    gateway,
    bootSession: handle,
    learnAgent: 'agent-7',
    importSurface: false,
    entries: (request) => learnHost.handle(request),
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-learn-run]').length === 2");

    const initial = object(await browser.evaluate(readPanel));
    assert.equal(initial.alert, null);
    assert.deepEqual(initial.runs, [
      { runId: 'run-1', lsn: '1', text: 'run-1 (lsn 1, completed)' },
      { runId: 'run-2', lsn: '2', text: 'run-2 (lsn 2, completed)' },
    ]);
    assert.equal(initial.approveDisabled, true);

    await selectRunsAndInduce(browser);
    await browser.waitFor(`document.querySelector('[data-shell="learn"]')?.getAttribute('data-learn-done') === '1'`);
    const induced = object(await browser.evaluate(readPanel));
    assert.equal(induced.alert, null);
    assert.equal(induced.phase, 'candidate');
    assert.equal(induced.digest, DIGEST);
    assert.equal(induced.verdict, 'candidate');
    assert.equal(induced.refusal, '');
    assert.deepEqual(induced.steps, [
      { kind: 'get', support: '2/2' },
      { kind: 'post', support: '1/2' },
    ]);
    assert.equal(induced.holdout, 'holdout with 0.75 / without 0.5');
    // Approval remains closed until a token is typed.
    assert.equal(induced.approveDisabled, true);
    assert.match(String(induced.status), /candidate/);

    // A wrong token is refused by the host with its named code.
    await typeToken(browser, 'not-the-token');
    await browser.evaluate("document.querySelector('[data-learn-approve]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="learn"]')?.getAttribute('data-learn-done') === '2'`);
    const refused = object(await browser.evaluate(readPanel));
    assert.equal(refused.alert, 'E_HOST_REVIEW');
    assert.equal(refused.phase, 'register-refused');
    assert.match(String(refused.status), /Registration refused: E_HOST_REVIEW/);

    // The human token registers the candidate.
    await typeToken(browser, 'human-approval');
    await browser.evaluate("document.querySelector('[data-learn-approve]').click()");
    await browser.waitFor(`document.querySelector('[data-shell="learn"]')?.getAttribute('data-learn-done') === '3'`);
    const registered = object(await browser.evaluate(readPanel));
    assert.equal(registered.phase, 'registered');
    assert.equal(registered.status, `Registered ${DIGEST}`);
    const paths = server.requests.filter((request) => request.path.startsWith('/agents/')
      || request.path.startsWith('/skills/')).map((request) => `${request.method} ${request.path}`);
    assert.equal(paths.some((path) => path === 'GET /agents/agent-7/history'), true);
    assert.equal(paths.includes('POST /skills/candidates:induce'), true);
    assert.equal(paths.includes(`POST /skills/${DIGEST}:register`), true);
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a candidate with a refusal is shown but cannot be registered', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-learn-refused-'));
  const { gateway, handle } = buildHost(dir);
  const learnHost = createSkillLearnHost({
    runs: [{ runId: 'run-9', lsn: 4, outcome: 'failed' }],
    candidate: {
      digest: DIGEST,
      steps: [{ kind: 'get', support: { yes: 1, total: 3 } }],
      holdout: { with: 0.5, without: 0.5 },
      refusals: ['E_SKILL_NO_LIFT'],
    },
    reviewToken: 'human-approval',
  });
  const server = await startShellServer({
    gateway,
    bootSession: handle,
    learnAgent: 'agent-8',
    importSurface: false,
    entries: (request) => learnHost.handle(request),
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-learn-run]').length === 1");
    await selectRunsAndInduce(browser);
    await browser.waitFor(`document.querySelector('[data-shell="learn"]')?.getAttribute('data-learn-done') === '1'`);
    const refused = object(await browser.evaluate(readPanel));
    assert.equal(refused.phase, 'refused');
    assert.equal(refused.verdict, 'refused');
    assert.equal(refused.refusal, 'E_SKILL_NO_LIFT');
    assert.match(String(refused.status), /E_SKILL_NO_LIFT/);
    // Typing a token does not open approval for a refused candidate.
    await typeToken(browser, 'human-approval');
    const still = object(await browser.evaluate(readPanel));
    assert.equal(still.approveDisabled, true);
    const registers = server.requests.filter((request) => request.path.endsWith(':register'));
    assert.equal(registers.length, 0);
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
