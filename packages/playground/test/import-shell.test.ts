// The example shell's Import panel: a user picks a resource the host offers,
// imports it through the public import entry, and reads the extractor progress
// and every quality gate the host returned.
//
// The host is the example host's Resource2Skill surface: it runs the product
// extractor, derives the candidate skill and evaluates the four product gates
// (safety, executability, completeness, lift). The page, the socket, the DOM
// and the envelope are real; the gate inputs (registry, held-out comparison and
// the sandbox record) are host options chosen by the test.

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
import { createHost, createResourceIngestHost } from '@agentix-e/operon-example-host';

const shellIndex = 'examples/shell/index.html';

const RESOURCES = {
  'memory://handbook/refund-policy': {
    kind: 'doc',
    title: 'Refund policy',
    text: '## get\nReads the refund policy.\n\n## post\nWrites the refund decision.',
  },
  'memory://runbook/deploy': {
    kind: 'ops',
    title: 'Deploy runbook',
    text: 'deploy : start\ndone : finish',
  },
  'memory://samples/orders-code': {
    kind: 'code',
    title: 'Orders code',
    text: 'function createOrder() {}\nfunction getOrder() {}',
  },
  'memory://handbook/unsafe': {
    kind: 'doc',
    title: 'Unsafe runbook',
    text: '## eval\nRuns arbitrary code.\n\n## post\nWrites the result.',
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
    ],
    views: new ViewRegistry(),
    bus: new LinkageBus({ capacity: 8 }),
    frames: [],
    dispatch: () => ({ performed: true }),
  });
  const boot = host.openSession({ sub: 'user-1', roles: ['operator'], tenant: 't1' });
  return { gateway: host.gateway, handle: boot.handle };
}

const selectAndImport = async (browser: Browser, uri: string): Promise<void> => {
  await browser.evaluate(`(() => {
    const select = document.querySelector('[data-import-resource]');
    select.value = ${JSON.stringify(uri)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('[data-import-submit]').click();
    return select.value;
  })()`);
};

const readItems = `(() => {
  const section = document.querySelector('[data-shell="import"]');
  const items = [...document.querySelectorAll('[data-import-item]')].map((row) => ({
    path: row.querySelector('span')?.textContent ?? '',
    accepted: row.getAttribute('data-accepted'),
    refusal: row.getAttribute('data-refusal'),
    gates: [...row.querySelectorAll('[data-import-gate]')].map((gate) => ({
      gate: gate.getAttribute('data-import-gate'),
      passed: gate.getAttribute('data-passed'),
    })),
  }));
  return {
    phase: section.getAttribute('data-import-phase'),
    status: section.querySelector('[data-import-status]')?.textContent ?? '',
    alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
    extractors: [...document.querySelectorAll('[data-import-extractor]')].map((row) => ({
      kind: row.getAttribute('data-import-extractor'),
      status: row.getAttribute('data-status'),
    })),
    items,
    wiki: [...document.querySelectorAll('[data-import-wiki-node]')].map((row) => row.textContent),
  };
})()`;

const obj = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

test('the import panel lists the host resources, imports one and shows every gate outcome', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-import-shell-'));
  const { gateway, handle } = buildHost(dir);
  const ingestHost = createResourceIngestHost({
    resources: RESOURCES,
    registry: ['get', 'post', 'call', 'run'],
    holdout: { withSkill: 0.75, without: 0.5 },
    sandbox: { tier: 'S1', exitCode: 0, stdoutDigest: 'sha256:stdout' },
  });
  const server = await startShellServer({
    gateway,
    bootSession: handle,
    entries: (request) => ingestHost.handle(request),
  });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-import-resource] option').length === 4");

    const options = await browser.evaluate(`[...document.querySelectorAll('[data-import-resource] option')].map((el) => ({
      value: el.value,
      text: el.textContent,
      kind: el.getAttribute('data-kind'),
      disabled: el.closest('select').disabled,
    }))`);
    assert.deepEqual(options, [
      { value: 'memory://handbook/refund-policy', text: 'Refund policy (doc)', kind: 'doc', disabled: false },
      { value: 'memory://runbook/deploy', text: 'Deploy runbook (ops)', kind: 'ops', disabled: false },
      { value: 'memory://samples/orders-code', text: 'Orders code (code)', kind: 'code', disabled: false },
      { value: 'memory://handbook/unsafe', text: 'Unsafe runbook (doc)', kind: 'doc', disabled: false },
    ]);

    await selectAndImport(browser, 'memory://handbook/refund-policy');
    await browser.waitFor(`document.querySelector('[data-import-done]')?.getAttribute('data-import-done') === '1'`);
    const accepted = obj(await browser.evaluate(readItems));
    assert.equal(accepted.phase, 'ingested');
    assert.equal(accepted.alert, null);
    assert.deepEqual(accepted.extractors, [
      { kind: 'doc', status: 'done' },
      { kind: 'video', status: 'pending' },
      { kind: 'code', status: 'pending' },
      { kind: 'ops', status: 'pending' },
    ]);
    const items = accepted.items as { path: string; accepted: string; refusal: string; gates: { gate: string; passed: string }[] }[];
    assert.equal(items.length, 1);
    assert.match(items[0]!.path, /^skills\/doc\/res-/);
    assert.equal(items[0]!.accepted, 'true');
    assert.equal(items[0]!.refusal, '');
    assert.deepEqual(items[0]!.gates, [
      { gate: 'safety', passed: 'true' },
      { gate: 'executability', passed: 'true' },
      { gate: 'completeness', passed: 'true' },
      { gate: 'lift', passed: 'true' },
    ]);
    assert.deepEqual(accepted.wiki, [items[0]!.path]);
    assert.match(String(accepted.status), /1\/1 candidates accepted/);

    // A forbidden step is refused by the first gate and nothing else is reported.
    await selectAndImport(browser, 'memory://handbook/unsafe');
    await browser.waitFor(`document.querySelector('[data-import-done]')?.getAttribute('data-import-done') === '2'`);
    const unsafe = obj(await browser.evaluate(readItems));
    const unsafeItems = unsafe.items as { accepted: string; refusal: string; gates: { gate: string; passed: string }[] }[];
    assert.equal(unsafeItems[0]!.accepted, 'false');
    assert.equal(unsafeItems[0]!.refusal, 'E_SKILL_UNSAFE');
    assert.deepEqual(unsafeItems[0]!.gates, [{ gate: 'safety', passed: 'false' }]);
    // The refused candidate does not enter the wiki list.
    assert.deepEqual(unsafe.wiki, [items[0]!.path]);

    // A code resource reaches the completeness gate and fails there.
    await selectAndImport(browser, 'memory://samples/orders-code');
    await browser.waitFor(`document.querySelector('[data-import-done]')?.getAttribute('data-import-done') === '3'`);
    const incomplete = obj(await browser.evaluate(readItems));
    const incompleteItems = incomplete.items as { gates: { gate: string; passed: string }[] }[];
    assert.deepEqual(incompleteItems[0]!.gates, [
      { gate: 'safety', passed: 'true' },
      { gate: 'executability', passed: 'true' },
      { gate: 'completeness', passed: 'false' },
    ]);
    assert.match(String(incomplete.status), /0\/1 candidates accepted/);
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
