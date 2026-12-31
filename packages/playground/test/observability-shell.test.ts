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
import { createHost } from '@agentix-e/operon-example-host';

const shellIndex = 'examples/shell/index.html';
const obj = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

const metrics = (calls: number, denied: number) => ({
  calls, denied, attempts: calls + 1, retries: 1, rateLimited: 0, serverErrors: 0, timeouts: 0,
  budgetBlocked: 0, recovered: 1, exhausted: 0, writesNotRetried: 0, transportErrors: 0,
  backoffMs: 200, retryTokens: 486, retryBudgetCapacity: 500,
});

const snapshot = (version: number, calls: number, denied: number) => ({
  schema: 'operon.playground.observability/v1',
  version,
  metrics: metrics(calls, denied),
  credentials: [{
    credentialId: 'cred-1', principal: 'svc-claims', fingerprint: 'c'.repeat(64),
    status: version === 1 ? 'admitted' : 'hitl', attempts: version === 1 ? 1 : 3, updatedAt: 1000 * version,
  }],
  audit: [
    {
      seq: 1, at: 1000, decision: 'allow', method: 'GET', host: 'api.example.test',
      path: '/v1/claims', status: 200, attempts: 1, retries: 0, code: null,
    },
    {
      seq: 2, at: 1001, decision: 'deny', method: 'POST', host: 'api.example.test',
      path: '/v1/claims', status: 403, attempts: 1, retries: 0, code: 'E_EGRESS_NOT_WHITELISTED',
    },
  ],
});

test('the shell renders the credential and audit panel from a live gateway snapshot and follows version updates', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-obs-shell-'));
  let current: unknown = snapshot(1, 3, 1);
  const host = createHost({
    dir,
    policies: [],
    views: new ViewRegistry(),
    bus: new LinkageBus({ capacity: 8 }),
    frames: [],
    observability: { snapshot: () => current },
  });
  const boot = host.openSession({ sub: 'ops-1', roles: ['operator'], tenant: 't1' });
  const server = await startShellServer({ gateway: host.gateway, bootSession: boot.handle });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor(
      "document.querySelector('[data-shell=\"observability\"] [data-observability-version=\"1\"]') !== null"
      + " && document.querySelectorAll('[data-observability-section=\"audit\"] tbody tr[data-audit-seq]').length === 2",
    );
    const first = obj(await browser.evaluate(`(() => {
      const host = document.querySelector('[data-shell="observability"]');
      const creds = [...host.querySelectorAll('[data-observability-section="credentials"] tbody tr')]
        .map((row) => row.textContent);
      const headers = [...host.querySelectorAll('[data-observability-section="credentials"] th')]
        .map((cell) => cell.textContent);
      const audit = [...host.querySelectorAll('[data-observability-section="audit"] tbody tr')]
        .map((row) => row.textContent);
      const metrics = Object.fromEntries([...host.querySelectorAll('dl dt')].map((dt, index) => [dt.textContent, dt.nextElementSibling?.textContent]));
      const version = host.querySelector('[data-observability-version]')?.getAttribute('data-observability-version') ?? null;
      return {
        version,
        headers,
        creds,
        audit,
        calls: metrics.Calls ?? null,
        denied: metrics['Denied calls'] ?? null,
        alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
        requests: 1,
      };
    })()`));
    assert.equal(first.version, '1');
    assert.deepEqual(first.headers, ['Credential', 'Principal', 'Fingerprint', 'Status', 'Attempts', 'Updated (ms)']);
    assert.deepEqual(first.creds, [`cred-1svc-claims${'c'.repeat(64)}Admitted11000`]);
    assert.deepEqual(first.audit, [
      '1AllowedGETapi.example.test/v1/claims20010\u2014',
      '2DeniedPOSTapi.example.test/v1/claims40310E_EGRESS_NOT_WHITELISTED',
    ]);
    assert.equal(first.calls, '3');
    assert.equal(first.denied, '1');
    assert.equal(first.alert, null);
    assert.ok(server.requests.some((request) => request.path === '/gateway/observability'));

    current = snapshot(2, 7, 2);
    await browser.waitFor(
      "document.querySelector('[data-shell=\"observability\"] [data-observability-version=\"2\"]') !== null",
    );
    const second = obj(await browser.evaluate(`(() => {
      const host = document.querySelector('[data-shell="observability"]');
      return {
        version: host.querySelector('[data-observability-version]')?.getAttribute('data-observability-version') ?? null,
        status: host.querySelector('[data-observability-section="credentials"] tbody tr')?.children[3]?.textContent ?? null,
        calls: host.querySelector('dl dt')?.nextElementSibling?.textContent ?? null,
        alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
      };
    })()`));
    assert.deepEqual(second, { version: '2', status: 'Needs human', calls: '7', alert: null });
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the shell surfaces the named refusal when no observability port is wired', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-obs-unwired-'));
  const host = createHost({
    dir,
    policies: [],
    views: new ViewRegistry(),
    bus: new LinkageBus({ capacity: 8 }),
    frames: [],
  });
  const boot = host.openSession({ sub: 'ops-1', roles: ['operator'], tenant: 't1' });
  const server = await startShellServer({ gateway: host.gateway, bootSession: boot.handle });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor(
      "document.querySelector('[data-shell=\"observability\"][data-observability-error=\"E_GATEWAY_OBSERVABILITY_UNWIRED\"]') !== null",
    );
    const shown = obj(await browser.evaluate(`(() => ({
      code: document.querySelector('[data-observability-status]')?.textContent ?? null,
      alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
    }))()`));
    assert.deepEqual(shown, { code: 'E_GATEWAY_OBSERVABILITY_UNWIRED', alert: null });
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
