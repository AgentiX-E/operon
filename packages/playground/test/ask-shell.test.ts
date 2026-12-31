// The example shell renders an `agent.ask` view as an ask panel and answers it
// through the real gateway action path.
//
// The ask view carries one `on_interrupt` question for a run. The shell shows
// the options and the derived Other free-text box, validates the answer with
// the ask contract, posts `ask.answer` (with the idempotent answerId and body
// built by the AG-UI answer builder) and renders the recorded answer once the
// host projects it back. Every case drives a real Chromium through the CDP
// harness, a real HTTP socket and the real gateway router.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBrowser } from '../../../scripts/test-support/browser.ts';
import type { Browser } from '../../../scripts/test-support/browser.ts';
import { normalizeAx, startShellServer, until } from './shell-harness.ts';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { ViewRegistry, LinkageBus } = __gateway;
type Frame = __gateway.Frame;

import { createHost } from '@agentix-e/operon-example-host';

const shellIndex = 'examples/shell/index.html';
const obj = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

interface Forwarded {
  actionId?: string | undefined;
  args?: unknown;
}

function buildHost(dir: string) {
  const forwarded: Forwarded[] = [];
  const frames: Frame[] = [];
  const host = createHost({
    dir,
    policies: [
      {
        id: 'ask.operator',
        effect: 'permit',
        subject: { roles: ['operator'] },
        action: { names: ['ask.answer'] },
        resource: { types: ['ask'] },
      },
    ],
    views: new ViewRegistry(),
    bus: new LinkageBus({ capacity: 8 }),
    frames,
    dispatch: (payload) => {
      forwarded.push(payload);
      return { performed: true };
    },
  });
  const boot = host.openSession({ sub: 'user-1', roles: ['operator'], tenant: 't1' });
  return { host, gateway: host.gateway, forwarded, frames, handle: boot.handle };
}

const question = (questionId: string) => ({
  questionId,
  questionHash: `hash-${questionId}`,
  slots: ['deploy-target'],
  options: [
    { label: 'Staging', value: 'staging', description: 'deploy to staging' },
    { label: 'Production', value: 'prod', recommended: true },
  ],
  defaultPolicy: 'suspend-for-human',
  blocking: true,
  timeoutTicks: 12,
  dedupeKey: `${questionId}:1`,
  generation: 2,
  irreversible: true,
  actorScope: 'tenant:acme',
  source: 'agent',
});

const askPayload = (
  lsn: number,
  interruptId: string,
  extra: Record<string, unknown> = {},
) => ({
  kind: 'agent.ask',
  lsn,
  data: {
    runId: `run-${interruptId}`,
    interruptId,
    question: question(`q-${interruptId}`),
    ...extra,
  },
});

async function pressEnter(browser: Browser): Promise<void> {
  const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: '\r' });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

test('the ask panel renders the question, refuses an empty answer and answers through ask.answer', { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-ask-shell-'));
  const { gateway, forwarded, frames, handle } = buildHost(dir);
  const first = gateway.push({ sessionId: handle, viewId: 'ask.int-1', payload: askPayload(1, 'int-1') });
  assert.equal(first.seq, 1);
  const server = await startShellServer({ gateway, bootSession: handle });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-ask-row]').length === 3");

    const dom = obj(await browser.evaluate(`(() => {
      const ask = document.querySelector('[data-ask-question]');
      const rows = [...document.querySelectorAll('[data-ask-row]')];
      return {
        alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
        heading: document.querySelector('h1').textContent,
        tabs: [...document.querySelectorAll('[data-panel-tab]')].map((tab) => tab.textContent),
        ask: {
          role: ask.getAttribute('role'),
          label: ask.getAttribute('aria-label'),
          question: ask.getAttribute('data-ask-question'),
          policy: ask.getAttribute('data-ask-policy'),
          blocking: ask.getAttribute('data-ask-blocking'),
        },
        rows: rows.map((row) => ({
          value: row.getAttribute('data-ask-row'),
          kind: row.getAttribute('data-ask-kind'),
          selected: row.getAttribute('aria-selected'),
          recommended: row.getAttribute('data-ask-recommended'),
          tabindex: row.getAttribute('tabindex'),
          text: row.querySelector('span').textContent,
        })),
        list: {
          role: document.querySelector('[role="listbox"]').getAttribute('role'),
          label: document.querySelector('[role="listbox"]').getAttribute('aria-label'),
        },
        freeText: {
          label: document.querySelector('[data-ask-free-text]').getAttribute('aria-label'),
        },
        submit: document.querySelector('[data-ask-submit]').textContent,
      };
    })()`));
    assert.equal(dom.alert, null);
    assert.equal(dom.heading, 'Question');
    assert.deepEqual(dom.tabs, ['Question']);
    assert.deepEqual(dom.ask, {
      role: 'region',
      label: 'Question',
      question: 'q-int-1',
      policy: 'suspend-for-human',
      blocking: 'true',
    });
    // Nothing is selected yet, so the first option carries the roving tab stop.
    assert.deepEqual(dom.rows, [
      { value: 'staging', kind: 'option', selected: 'false', recommended: 'false', tabindex: '0', text: 'Staging' },
      { value: 'prod', kind: 'option', selected: 'false', recommended: 'true', tabindex: '-1', text: 'Production (Recommended)' },
      { value: '__other__', kind: 'other', selected: 'false', recommended: 'false', tabindex: '-1', text: 'Other' },
    ]);
    assert.deepEqual(dom.list, { role: 'listbox', label: 'Question' });
    assert.deepEqual(dom.freeText, { label: 'Other answer (free text)' });
    assert.equal(dom.submit, 'Submit');

    const ax = normalizeAx(await browser.axTree());
    assert.equal(ax.filter((node) => node.role === 'listbox').length, 1);
    const options = ax.filter((node) => node.role === 'option');
    assert.deepEqual(options.map((node) => node.name), ['Staging', 'Production (Recommended)', 'Other']);
    assert.equal(ax.some((node) => node.role === 'textbox' && node.name === 'Other answer (free text)'), true);
    assert.equal(ax.some((node) => node.role === 'button' && node.name === 'Submit answer'), true);

    // An empty submit is refused by the answer contract with the stand-alone
    // free-text code before any action is posted: the code is shown and
    // nothing reached the host.
    await browser.evaluate("document.querySelector('[data-ask-submit]').click()");
    await browser.waitFor("document.querySelector('[role=\"alert\"]')?.getAttribute('data-error') === 'E_ASK_FREE_TEXT_INVALID'");
    assert.equal(forwarded.length, 0);

    // Choosing an option marks it selected and submits the option answer.
    await browser.evaluate("document.querySelector('[data-ask-row=\"prod\"]').click()");
    await browser.waitFor("document.querySelector('[data-ask-row=\"prod\"]').getAttribute('aria-selected') === 'true'");
    const selected = obj(await browser.evaluate(`(() => ({
      rows: [...document.querySelectorAll('[data-ask-row]')].map((row) => [
        row.getAttribute('data-ask-row'), row.getAttribute('aria-selected'), row.getAttribute('tabindex')]),
    }))()`));
    assert.deepEqual(selected.rows, [
      ['staging', 'false', '-1'],
      ['prod', 'true', '0'],
      ['__other__', 'false', '-1'],
    ]);

    await browser.evaluate("document.querySelector('[data-ask-submit]').click()");
    await until(() => forwarded.length === 1);
    const action = forwarded[0]!;
    const args = obj(action.args);
    assert.equal(action.actionId, 'ask.answer');
    assert.deepEqual({
      viewId: args.viewId,
      interruptId: args.interruptId,
      body: args.body,
    }, {
      viewId: 'ask.int-1',
      interruptId: 'int-1',
      body: {
        answerId: args.answerId,
        questionId: 'q-int-1',
        questionHash: 'hash-q-int-1',
        generation: 2,
        optionValue: 'prod',
      },
    });
    assert.match(String(args.answerId), /^ans-[0-9a-f]+$/);
    assert.equal(frames.some((frame) => frame.hop === 'dispatcher→effect'), true);
    // The alert clears on acceptance and a pending answer cannot be resent.
    await browser.waitFor("document.querySelector('[role=\"alert\"]') === null");
    await browser.waitFor("document.querySelector('[data-ask-submit]').disabled === true");
    await browser.evaluate("document.querySelector('[data-ask-submit]').click()");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(forwarded.length, 1);

    // The host records the answer and projects the resolved question back:
    // the form becomes the recorded answer and the tab stays in place.
    gateway.push({
      sessionId: handle,
      viewId: 'ask.int-1',
      payload: askPayload(2, 'int-1', { answer: { answerId: args.answerId, optionValue: 'prod' } }),
    });
    await browser.waitFor("document.querySelector('[data-ask-answer]') !== null");
    const resolved = obj(await browser.evaluate(`(() => {
      const answered = document.querySelector('[data-ask-answer]');
      return {
        answer: answered.getAttribute('data-ask-answer'),
        question: answered.getAttribute('data-ask-question'),
        text: answered.querySelector('p').textContent,
        form: document.querySelectorAll('[data-ask-submit]').length,
        alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
      };
    })()`));
    assert.deepEqual(resolved, {
      answer: args.answerId,
      question: 'q-int-1',
      text: 'Production',
      form: 0,
      alert: null,
    });
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a second ask question takes keyboard selection and free text through the same action path', { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-ask-shell-'));
  const { gateway, forwarded, handle } = buildHost(dir);
  gateway.push({ sessionId: handle, viewId: 'ask.int-1', payload: askPayload(1, 'int-1') });
  gateway.push({ sessionId: handle, viewId: 'ask.int-2', payload: askPayload(2, 'int-2') });
  const server = await startShellServer({ gateway, bootSession: handle });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-panel-tab]').length === 2");
    const tabs = await browser.evaluate(
      "[...document.querySelectorAll('[data-panel-tab]')].map((tab) => tab.getAttribute('data-panel-tab'))",
    );
    assert.deepEqual(tabs, ['ask.int-1', 'ask.int-2']);

    await browser.evaluate("document.querySelector('[data-panel-tab=\"ask.int-2\"]').click()");
    await browser.waitFor(
      "document.querySelector('[data-view-mount=\"ask.int-2\"]').hasAttribute('hidden') === false"
      + " && document.querySelector('[data-view-mount=\"ask.int-1\"]').hasAttribute('hidden') === true",
    );

    // ArrowDown moves option focus without selecting; Enter selects the focused row.
    await browser.evaluate("document.querySelector('[data-view-mount=\"ask.int-2\"] [data-ask-row=\"staging\"]').focus()");
    await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
    await browser.waitFor("document.activeElement?.getAttribute('data-ask-row') === 'prod'");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('[data-view-mount=\"ask.int-2\"] [data-ask-row=\"prod\"]').getAttribute('aria-selected') === 'true'");

    // Typing free text clears the option selection: free text is stand-alone.
    await browser.evaluate(`(() => {
      const area = document.querySelector('[data-view-mount="ask.int-2"] [data-ask-free-text]');
      area.focus();
      area.value = 'x'.repeat(1001);
      area.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await browser.waitFor("document.querySelector('[data-view-mount=\"ask.int-2\"] [data-ask-row=\"prod\"]').getAttribute('aria-selected') === 'false'");
    await browser.evaluate("document.querySelector('[data-view-mount=\"ask.int-2\"] [data-ask-submit]').click()");
    await browser.waitFor("document.querySelector('[role=\"alert\"]')?.getAttribute('data-error') === 'E_ASK_FREE_TEXT_INVALID'");
    assert.equal(forwarded.length, 0);

    await browser.evaluate(`(() => {
      const area = document.querySelector('[data-view-mount="ask.int-2"] [data-ask-free-text]');
      area.value = 'canary rollout';
      area.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await browser.evaluate("document.querySelector('[data-view-mount=\"ask.int-2\"] [data-ask-submit]').click()");
    await until(() => forwarded.length === 1);
    const args = obj(forwarded[0]!.args);
    assert.equal(forwarded[0]!.actionId, 'ask.answer');
    assert.deepEqual(args.body, {
      answerId: args.answerId,
      questionId: 'q-int-2',
      questionHash: 'hash-q-int-2',
      generation: 2,
      freeText: 'canary rollout',
    });
    assert.equal(args.interruptId, 'int-2');
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
