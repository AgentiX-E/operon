import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBrowser } from '../../../scripts/test-support/browser.ts';
import type { Browser } from '../../../scripts/test-support/browser.ts';
import { until, normalizeAx, startShellServer } from './shell-harness.ts';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { ViewRegistry, LinkageBus } = __gateway;
type Frame = __gateway.Frame;

import { createHost, createReviewBoard, createSkillReviewHost } from '@agentix-e/operon-example-host';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { ReviewStore } = __agent;
import { skills as __skills } from '@agentix-e/operon-runtime';
const { SkillWiki, createSkillReview } = __skills;

const shellIndex = 'examples/shell/index.html';

// Headless Chromium needs the text payload on Enter to trigger a focused
// button's native activation, which is what a real keyboard sends.
async function pressEnter(browser: Browser) {
  const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: '\r' });
  await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

const reviewDoc = () => ({
  reviewId: 'rev-1',
  revision: 'r2',
  digest: 'd-abc',
  status: 'open',
  agentAlive: true,
  files: [
    {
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
    },
    {
      path: 'docs/a.md',
      hunks: [{
        oldStart: 10,
        newStart: 10,
        lines: [
          { kind: 'delete', content: 'old line' },
          { kind: 'context', content: 'same' },
          { kind: 'add', content: 'new line' },
        ],
      }],
    },
  ],
  threads: [
    {
      id: 'th-2',
      status: 'closed',
      anchor: { file: 'src/b.mjs', line: 2, quote: 'const b = 2;' },
      replies: [{ author: 'bob', body: 'done' }],
      resolvedBy: 'bob',
    },
    {
      id: 'th-1',
      status: 'open',
      anchor: { file: 'docs/a.md', line: 11, quote: 'new line' },
      replies: [{ author: 'alice', body: 'fix this <b>now</b>' }],
    },
  ],
  openCount: 1,
});

function reviewPayload(lsn: number, overrides: Record<string, unknown> = {}) {
  return {
    kind: 'agent.run',
    lsn,
    data: { runId: 'r1', review: { ...reviewDoc(), ...overrides } },
  };
}

function buildHost(dir: string) {
  const forwarded: { actionId?: string | undefined; args?: unknown; evaluationId?: string | undefined }[] = [];
  const frames: Frame[] = [];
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
    frames,
    dispatch: (payload) => {
      forwarded.push(payload);
      return { performed: true };
    },
  });
  const boot = host.openSession({ sub: 'user-1', roles: ['operator'], tenant: 't1' });
  return { host, gateway: host.gateway, forwarded, frames, handle: boot.handle };
}

test('the review surface shows three accessible panes, keeps a draft across reload and submits through the action path', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-review-'));
  const { gateway, forwarded, frames, handle } = buildHost(dir);
  gateway.push({ sessionId: handle, viewId: 'run.review', payload: reviewPayload(1) });
  const server = await startShellServer({ gateway, bootSession: handle });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-review-panel]') !== null");

    const dom = await browser.evaluate(`(() => {
      const panel = document.querySelector('[data-review-panel]');
      const nav = panel.querySelector('nav');
      const main = panel.querySelector('section[aria-label="Review document"]');
      const aside = panel.querySelector('aside');
      const fileButtons = [...panel.querySelectorAll('[data-review-file]')];
      const rows = [...panel.querySelectorAll('tbody tr')];
      const cells = rows.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent));
      const headers = [...panel.querySelectorAll('thead th')].map((th) => ({
        text: th.textContent, scope: th.getAttribute('scope'),
      }));
      const openCount = panel.querySelector('[data-review-open-count]');
      const threads = [...panel.querySelectorAll('[data-thread-id]')].map((li) => ({
        id: li.getAttribute('data-thread-id'),
        status: li.getAttribute('data-thread-status'),
        text: li.textContent,
      }));
      const draft = panel.querySelector('[data-review-draft]');
      const send = panel.querySelector('[data-review-send]');
      const bodyDts = [...document.querySelectorAll('[data-view-mount="run.review"] dl dt')]
        .map((dt) => dt.textContent);
      return {
        panelId: panel.getAttribute('data-review-panel'),
        landmarks: [
          { tag: nav.tagName, label: nav.getAttribute('aria-label') },
          { tag: main.tagName, label: main.getAttribute('aria-label') },
          { tag: aside.tagName, label: aside.getAttribute('aria-label') },
        ],
        heading: main.querySelector('h2').textContent,
        fileButtons: fileButtons.map((b) => ({
          path: b.getAttribute('data-review-file'),
          current: b.getAttribute('aria-current'),
          text: b.textContent,
        })),
        headers,
        cells,
        openCountLabel: openCount.parentElement.textContent,
        openCount: openCount.textContent,
        threadIds: threads.map((t) => t.id),
        threadStatuses: threads.map((t) => t.status),
        threadText: threads[0].text,
        draftTag: draft.tagName,
        draftValue: draft.value,
        draftLabel: draft.getAttribute('aria-label'),
        sendTag: send.tagName,
        sendDisabled: send.disabled,
        bodyDts,
      };
    })()`);

    assert.equal(dom.panelId, 'rev-1');
    assert.deepEqual(dom.landmarks, [
      { tag: 'NAV', label: 'Files' },
      { tag: 'SECTION', label: 'Review document' },
      { tag: 'ASIDE', label: 'Threads' },
    ]);
    assert.equal(dom.heading, 'docs/a.md');
    assert.deepEqual(dom.fileButtons, [
      { path: 'docs/a.md', current: 'true', text: 'docs/a.md +1 -1' },
      { path: 'src/b.mjs', current: null, text: 'src/b.mjs +1 -0' },
    ]);
    assert.deepEqual(dom.headers, [
      { text: 'Old line', scope: 'col' },
      { text: 'New line', scope: 'col' },
      { text: 'Line', scope: 'col' },
      { text: 'Comment', scope: 'col' },
    ]);
    assert.deepEqual(dom.cells, [
      ['10', '', '-old line', ''],
      ['11', '10', ' same', 'Comment'],
      ['', '11', '+new line', 'Comment'],
    ]);
    assert.equal(dom.openCountLabel, 'Open threads: 1');
    assert.equal(dom.openCount, '1');
    assert.deepEqual(dom.threadIds, ['th-1', 'th-2']);
    assert.deepEqual(dom.threadStatuses, ['open', 'closed']);
    assert.ok((dom.threadText as string).includes('fix this <b>now</b>'), 'thread markup stays text');
    assert.equal(dom.draftTag, 'TEXTAREA');
    assert.equal(dom.draftValue, '');
    assert.equal(dom.draftLabel, 'Review draft');
    assert.equal(dom.sendTag, 'BUTTON');
    assert.equal(dom.sendDisabled, true);
    assert.deepEqual(dom.bodyDts, ['runId'], 'the review document is not repeated as run data');

    // Chromium's real accessibility tree exposes the three landmarks, the
    // read-only table and a disabled send button.
    const ax = normalizeAx(await browser.axTree());
    assert.equal(ax.filter((n) => n.role === 'navigation').map((n) => n.name).includes('Files'), true);
    assert.equal(ax.filter((n) => n.role === 'region').map((n) => n.name).includes('Review document'), true);
    assert.equal(ax.filter((n) => n.role === 'complementary').map((n) => n.name).includes('Threads'), true);
    assert.equal(ax.filter((n) => n.role === 'table').length, 1);
    assert.equal(ax.some((n) => n.role === 'columnheader' && n.name === 'Old line'), true);
    const axSend = ax.find((n) => n.role === 'button' && n.name === 'Send review');
    assert.equal(axSend!.props.disabled, true);
    assert.equal(ax.filter((n) => n.role === 'textbox').some((n) => n.name === 'Review draft'), true);

    // Type into the draft: it is saved under the content key and enables send.
    await browser.evaluate("document.querySelector('[data-review-draft]').focus()");
    const draftText = 'please update the quote';
    await browser.send('Input.insertText', { text: draftText });
    await browser.waitFor(`document.querySelector('[data-review-draft]').value === ${JSON.stringify(draftText)}`);
    const typed = await browser.evaluate(`(() => ({
      draft: document.querySelector('[data-review-draft]').value,
      disabled: document.querySelector('[data-review-send]').disabled,
      keys: Object.keys(localStorage),
      stored: localStorage.getItem('operon.review.draft.v1:rev-1:r2:d-abc'),
    }))()`);
    assert.equal(typed.draft, draftText);
    assert.equal(typed.disabled, false);
    assert.deepEqual(typed.keys, ['operon.review.draft.v1:rev-1:r2:d-abc']);
    assert.equal(JSON.parse(typed.stored as string).draft, draftText);

    // Reload: the same review finds the same draft from storage.
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-review-draft]') !== null");
    await browser.waitFor(`document.querySelector('[data-review-draft]').value === ${JSON.stringify(draftText)}`);
    const restored = await browser.evaluate(`(() => ({
      value: document.querySelector('[data-review-draft]').value,
      disabled: document.querySelector('[data-review-send]').disabled,
    }))()`);
    assert.deepEqual(restored, { value: draftText, disabled: false });

    // Switch files with the keyboard: focus follows the active file button.
    await browser.evaluate("document.querySelector('[data-review-file=\"src/b.mjs\"]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('section[aria-label=\"Review document\"] h2').textContent === 'src/b.mjs'");
    const switched = await browser.evaluate(`(() => {
      const panel = document.querySelector('[data-review-panel]');
      return {
        heading: panel.querySelector('section[aria-label="Review document"] h2').textContent,
        rows: [...panel.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent)),
        current: [...panel.querySelectorAll('[data-review-file]')].map((b) => b.getAttribute('aria-current')),
        focused: document.activeElement?.getAttribute('data-review-file'),
        draft: panel.querySelector('[data-review-draft]').value,
      };
    })()`);
    assert.equal(switched.heading, 'src/b.mjs');
    assert.deepEqual(switched.rows, [
      ['1', '1', ' const a = 1;', 'Comment'],
      ['', '2', '+const b = 2;', 'Comment'],
    ]);
    assert.deepEqual(switched.current, [null, 'true']);
    assert.equal(switched.focused, 'src/b.mjs');
    assert.equal(switched.draft, draftText);

    // A live update re-renders the view without duplicating threads or
    // dropping the draft.
    const pushed = gateway.push({ sessionId: handle, viewId: 'run.review', payload: reviewPayload(2) });
    assert.equal(pushed.seq, 2);
    await browser.waitFor("document.querySelector('[data-lsn=\"2\"]') !== null");
    const live = await browser.evaluate(`(() => ({
      threads: [...document.querySelectorAll('[data-thread-id]')].map((li) => li.getAttribute('data-thread-id')),
      draft: document.querySelector('[data-review-draft]').value,
      disabled: document.querySelector('[data-review-send]').disabled,
    }))()`);
    assert.deepEqual(live.threads, ['th-1', 'th-2']);
    assert.equal(live.draft, draftText);
    assert.equal(live.disabled, false);

    // Send through the real action path: PEP permit, dispatcher receives the
    // reference and the draft, then the draft is cleared and discarded.
    await browser.evaluate("document.querySelector('[data-review-send]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 1);
    assert.equal(forwarded[0]!.actionId, 'review.submit');
    assert.deepEqual(forwarded[0]!.args, {
      viewId: 'run.review',
      reviewId: 'rev-1',
      revision: 'r2',
      digest: 'd-abc',
      comments: draftText,
    });
    assert.equal(typeof forwarded[0]!.evaluationId, 'string');
    assert.equal(frames.some((f) => f.hop === 'pep→gateway' && (f.payload as Record<string, unknown>).effect === 'permit'), true);
    await browser.waitFor("document.querySelector('[data-review-draft]').value === ''");
    const sent = await browser.evaluate(`(() => ({
      disabled: document.querySelector('[data-review-send]').disabled,
      keys: Object.keys(localStorage),
      alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
    }))()`);
    assert.equal(sent.disabled, true);
    assert.deepEqual(sent.keys, []);
    assert.equal(sent.alert, null);

    // An ended agent session is shown explicitly; the send control stays off
    // while the draft can still be written and survives a reload.
    gateway.push({ sessionId: handle, viewId: 'run.review', payload: reviewPayload(3, { agentAlive: false }) });
    await browser.waitFor("document.querySelector('[data-lsn=\"3\"]') !== null");
    const gone = await browser.evaluate(`(() => {
      const panel = document.querySelector('[data-review-panel]');
      const note = panel.querySelector('p[role="note"]');
      return {
        note: note ? note.textContent : null,
        disabled: panel.querySelector('[data-review-send]').disabled,
      };
    })()`);
    assert.deepEqual(gone, { note: 'Agent session ended; draft is kept', disabled: true });
    await browser.evaluate("document.querySelector('[data-review-draft]').focus()");
    await browser.send('Input.insertText', { text: 'kept for later' });
    await browser.waitFor("document.querySelector('[data-review-draft]').value === 'kept for later'");
    const goneDraft = await browser.evaluate("JSON.parse(localStorage.getItem('operon.review.draft.v1:rev-1:r2:d-abc')).draft");
    assert.equal(goneDraft, 'kept for later');

    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-review-draft]') !== null");
    await browser.waitFor("document.querySelector('[data-review-draft]').value === 'kept for later'");
    const reloaded = await browser.evaluate(`(() => ({
      note: document.querySelector('p[role="note"]').textContent,
      disabled: document.querySelector('[data-review-send]').disabled,
      threads: document.querySelectorAll('[data-thread-id]').length,
    }))()`);
    assert.deepEqual(reloaded, { note: 'Agent session ended; draft is kept', disabled: true, threads: 2 });
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
});

test('the review surface replies to and resolves threads and submits decisions through the action path', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-review-actions-'));
  const forwarded: { actionId?: string | undefined; args?: unknown; evaluationId?: string | undefined }[] = [];
  const frames: Frame[] = [];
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
        id: 'review.actions',
        effect: 'permit',
        subject: { roles: ['operator'] },
        action: { names: ['review.reply', 'review.resolve', 'review.decide'] },
        resource: { types: ['review'] },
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
  const { gateway } = host;
  const handle = boot.handle;
  gateway.push({ sessionId: handle, viewId: 'run.review', payload: reviewPayload(1) });
  const server = await startShellServer({ gateway, bootSession: handle });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-review-panel]') !== null");

    const initial = await browser.evaluate(`(() => {
      const panel = document.querySelector('[data-review-panel]');
      const th1 = panel.querySelector('[data-thread-id="th-1"]');
      const th2 = panel.querySelector('[data-thread-id="th-2"]');
      return {
        status: panel.querySelector('[data-review-status]').textContent,
        group: panel.querySelector('[role="group"]').getAttribute('aria-label'),
        decisions: [...panel.querySelectorAll('[data-review-decide]')]
          .map((b) => [b.getAttribute('data-review-decide'), b.textContent, b.disabled]),
        replyLabel: th1.querySelector('[data-review-reply]').getAttribute('aria-label'),
        replyDisabled: th1.querySelector('[data-review-reply-send]').disabled,
        resolveDisabled: th1.querySelector('[data-review-resolve]').disabled,
        closedControls: th2.querySelectorAll('[data-review-reply], [data-review-resolve]').length,
        resolvedBy: th2.textContent,
      };
    })()`);
    assert.equal(initial.status, 'Open review');
    assert.equal(initial.group, 'Review decision');
    assert.deepEqual(initial.decisions, [
      ['approve', 'Approve', false],
      ['request-changes', 'Request changes', true],
      ['comment', 'Comment', true],
    ]);
    assert.equal(initial.replyLabel, 'Reply to th-1');
    assert.equal(initial.replyDisabled, true);
    assert.equal(initial.resolveDisabled, false);
    assert.equal(initial.closedControls, 0);
    assert.ok((initial.resolvedBy as string).includes('Resolved by: bob'));

    // A reply draft persists under the thread key, independently of the
    // main draft, and a reload restores it.
    await browser.evaluate("document.querySelector('[data-review-reply=\"th-1\"]').focus()");
    const replyText = 'agreed, fixing the quote';
    await browser.send('Input.insertText', { text: replyText });
    await browser.waitFor(`document.querySelector('[data-review-reply="th-1"]').value === ${JSON.stringify(replyText)}`);
    const typed = await browser.evaluate(`(() => ({
      disabled: document.querySelector('[data-review-reply-send="th-1"]').disabled,
      keys: Object.keys(localStorage),
      stored: JSON.parse(localStorage.getItem('operon.review.reply.v1:rev-1:r2:d-abc:th-1')),
    }))()`);
    assert.equal(typed.disabled, false);
    assert.deepEqual(typed.keys, ['operon.review.reply.v1:rev-1:r2:d-abc:th-1']);
    assert.deepEqual(typed.stored, {
      version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', threadId: 'th-1', draft: replyText,
    });
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor(`document.querySelector('[data-review-reply="th-1"]')?.value === ${JSON.stringify(replyText)}`);
    const restored = await browser.evaluate(`document.querySelector('[data-review-reply-send="th-1"]').disabled`);
    assert.equal(restored, false);

    // Enter on the reply button sends review.reply through the action path;
    // the reply draft is discarded only after the action succeeds.
    await browser.evaluate("document.querySelector('[data-review-reply-send=\"th-1\"]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 1);
    assert.equal(forwarded[0]!.actionId, 'review.reply');
    assert.deepEqual(forwarded[0]!.args, {
      viewId: 'run.review', reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', threadId: 'th-1', body: replyText,
    });
    assert.equal(typeof forwarded[0]!.evaluationId, 'string');
    assert.equal(frames.some((f) => f.hop === 'pep→gateway' && (f.payload as Record<string, unknown>).effect === 'permit'), true);
    await browser.waitFor("document.querySelector('[data-review-reply=\"th-1\"]').value === ''");
    const afterReply = await browser.evaluate(`(() => ({
      keys: Object.keys(localStorage),
      disabled: document.querySelector('[data-review-reply-send="th-1"]').disabled,
      focused: document.activeElement?.getAttribute('data-review-reply'),
      alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
    }))()`);
    assert.deepEqual(afterReply, { keys: [], disabled: true, focused: 'th-1', alert: null });

    // The resolve control sends review.resolve and moves focus to the thread.
    await browser.evaluate("document.querySelector('[data-review-resolve=\"th-1\"]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 2);
    assert.equal(forwarded[1]!.actionId, 'review.resolve');
    assert.deepEqual(forwarded[1]!.args, {
      viewId: 'run.review', reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', threadId: 'th-1',
    });
    await browser.waitFor("document.activeElement?.getAttribute('data-thread-id') === 'th-1'");

    // A decision button sends review.decide.
    await browser.evaluate("document.querySelector('[data-review-decide=\"approve\"]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 3);
    assert.equal(forwarded[2]!.actionId, 'review.decide');
    assert.deepEqual(forwarded[2]!.args, {
      viewId: 'run.review', reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', decision: 'approve', note: '',
    });
    assert.equal(typeof forwarded[2]!.evaluationId, 'string');
    assert.equal(frames.filter((f) => f.hop === 'pep→gateway' && (f.payload as Record<string, unknown>).effect === 'permit').length >= 3, true);

    // A decided review disables every decision button; the accessibility
    // tree exposes the state.
    gateway.push({ sessionId: handle, viewId: 'run.review', payload: reviewPayload(2, { status: 'approved' }) });
    await browser.waitFor("document.querySelector('[data-lsn=\"2\"]') !== null");
    const decided = await browser.evaluate(`(() => ({
      status: document.querySelector('[data-review-status]').textContent,
      disabled: [...document.querySelectorAll('[data-review-decide]')].map((b) => b.disabled),
    }))()`);
    assert.deepEqual(decided, { status: 'Approved', disabled: [true, true, true] });
    const ax = normalizeAx(await browser.axTree());
    assert.equal(ax.find((n) => n.role === 'button' && n.name === 'Approve')!.props.disabled, true);

    // An ended session disables every interactive review control.
    gateway.push({
      sessionId: handle, viewId: 'run.review', payload: reviewPayload(3, { status: 'open', agentAlive: false }),
    });
    await browser.waitFor("document.querySelector('[data-lsn=\"3\"]') !== null");
    const gone = await browser.evaluate(`(() => ({
      reply: document.querySelector('[data-review-reply-send="th-1"]').disabled,
      resolve: document.querySelector('[data-review-resolve="th-1"]').disabled,
      decisions: [...document.querySelectorAll('[data-review-decide]')].every((b) => b.disabled),
    }))()`);
    assert.deepEqual(gone, { reply: true, resolve: true, decisions: true });
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
});

test('the review surface opens an inline thread composer on a diff line, persists and restores its draft, and submits review.thread', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-review-thread-'));
  const forwarded: { actionId?: string | undefined; args?: unknown; evaluationId?: string | undefined }[] = [];
  const frames: Frame[] = [];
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
        id: 'review.thread.operator',
        effect: 'permit',
        subject: { roles: ['operator'] },
        action: { names: ['review.thread'] },
        resource: { types: ['review'] },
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
  const { gateway } = host;
  const handle = boot.handle;
  gateway.push({ sessionId: handle, viewId: 'run.review', payload: reviewPayload(1) });
  const server = await startShellServer({ gateway, bootSession: handle });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-review-panel]') !== null");

    const initial = await browser.evaluate(`(() => ({
      comments: [...document.querySelectorAll('[data-review-comment]')].map((b) => [
        b.getAttribute('data-review-comment'),
        b.getAttribute('data-review-comment-file'),
        b.getAttribute('aria-label'),
        b.textContent,
        b.disabled,
      ]),
      composer: document.querySelector('[data-review-composer]') !== null,
    }))()`);
    assert.deepEqual(initial.comments, [
      ['10', 'docs/a.md', 'Comment on docs/a.md:10', 'Comment', false],
      ['11', 'docs/a.md', 'Comment on docs/a.md:11', 'Comment', false],
    ]);
    assert.equal(initial.composer, false);

    // Opening the composer moves focus to its textarea; its send button is
    // disabled while the draft is blank and the cancel button stays usable.
    await browser.evaluate("document.querySelector('[data-review-comment=\\\"11\\\"]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('[data-review-composer]') !== null");
    const opened = await browser.evaluate(`(() => {
      const row = document.querySelector('[data-review-composer]');
      const area = row.querySelector('[data-review-thread-draft]');
      return {
        row: row.getAttribute('data-review-composer'),
        label: area.getAttribute('aria-label'),
        value: area.value,
        focused: document.activeElement === area,
        send: row.querySelector('[data-review-thread-send]').disabled,
        cancel: row.querySelector('[data-review-thread-cancel]').disabled,
        inContext: row.parentElement.contains(document.querySelector('[data-review-comment=\\\"11\\\"]')),
      };
    })()`);
    assert.deepEqual(opened, {
      row: 'docs/a.md:11',
      label: 'New thread on docs/a.md:11',
      value: '',
      focused: true,
      send: true,
      cancel: false,
      inContext: true,
    });

    // Typing persists the thread draft under the file/line key without
    // touching the summary or reply drafts.
    const body = 'missing semicolon';
    await browser.send('Input.insertText', { text: body });
    await browser.waitFor(`document.querySelector('[data-review-thread-draft]').value === ${JSON.stringify(body)}`);
    const typed = await browser.evaluate(`(() => ({
      keys: Object.keys(localStorage),
      stored: JSON.parse(localStorage.getItem('operon.review.thread.v1:rev-1:r2:d-abc:docs%2Fa.md:11')),
      send: document.querySelector('[data-review-thread-send]').disabled,
    }))()`);
    assert.deepEqual(typed.keys, ['operon.review.thread.v1:rev-1:r2:d-abc:docs%2Fa.md:11']);
    assert.deepEqual(typed.stored, {
      version: 1, reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', file: 'docs/a.md', line: 11, draft: body,
    });
    assert.equal(typed.send, false);

    // A reload closes the composer, and reopening the same line restores
    // its draft from storage.
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-review-panel]') !== null");
    assert.equal(await browser.evaluate("document.querySelector('[data-review-composer]') !== null"), false);
    await browser.evaluate("document.querySelector('[data-review-comment=\\\"11\\\"]').focus()");
    await pressEnter(browser);
    await browser.waitFor(`document.querySelector('[data-review-thread-draft]')?.value === ${JSON.stringify(body)}`);
    const restored = await browser.evaluate(`(() => ({
      value: document.querySelector('[data-review-thread-draft]').value,
      send: document.querySelector('[data-review-thread-send]').disabled,
    }))()`);
    assert.deepEqual(restored, { value: body, send: false });

    // Enter on the send button posts review.thread through the real action
    // path; only after acceptance is the draft discarded and the composer
    // closed with focus back on the line's comment button.
    await browser.evaluate("document.querySelector('[data-review-thread-send]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 1);
    assert.equal(forwarded[0]!.actionId, 'review.thread');
    assert.deepEqual(forwarded[0]!.args, {
      viewId: 'run.review', reviewId: 'rev-1', revision: 'r2', digest: 'd-abc',
      file: 'docs/a.md', line: 11, body,
    });
    assert.equal(typeof forwarded[0]!.evaluationId, 'string');
    assert.equal(frames.some((f) => f.hop === 'pep→gateway' && (f.payload as Record<string, unknown>).effect === 'permit'), true);
    await browser.waitFor("document.querySelector('[data-review-composer]') === null");
    const afterSend = await browser.evaluate(`(() => ({
      keys: Object.keys(localStorage),
      focused: document.activeElement?.getAttribute('data-review-comment'),
      alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
    }))()`);
    assert.deepEqual(afterSend, { keys: [], focused: '11', alert: null });

    // Cancel discards the draft, closes the composer and returns focus to
    // the comment button of that line.
    await browser.evaluate("document.querySelector('[data-review-comment=\\\"10\\\"]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('[data-review-composer]')?.getAttribute('data-review-composer') === 'docs/a.md:10'");
    await browser.send('Input.insertText', { text: 'temporary note' });
    await browser.waitFor("document.querySelector('[data-review-thread-send]').disabled === false");
    await browser.evaluate("document.querySelector('[data-review-thread-cancel]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('[data-review-composer]') === null");
    const afterCancel = await browser.evaluate(`(() => ({
      keys: Object.keys(localStorage),
      focused: document.activeElement?.getAttribute('data-review-comment'),
    }))()`);
    assert.deepEqual(afterCancel, { keys: [], focused: '10' });

    // A live push that ends the agent session keeps an open composer and its
    // draft editable, disables sending, leaves cancel usable and disables
    // every line comment button; the accessibility tree exposes the states.
    await browser.evaluate("document.querySelector('[data-review-comment=\\\"11\\\"]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('[data-review-composer]') !== null");
    const kept = 'still under review';
    await browser.send('Input.insertText', { text: kept });
    await browser.waitFor(`document.querySelector('[data-review-thread-draft]').value === ${JSON.stringify(kept)}`);
    gateway.push({
      sessionId: handle,
      viewId: 'run.review',
      payload: reviewPayload(2, { agentAlive: false }),
    });
    await browser.waitFor("document.querySelector('[data-review-panel]') !== null && document.querySelector('[role=\\\"note\\\"]') !== null");
    const gone = await browser.evaluate(`(() => {
      const row = document.querySelector('[data-review-composer]');
      return {
        row: row?.getAttribute('data-review-composer'),
        value: row?.querySelector('[data-review-thread-draft]').value,
        send: row?.querySelector('[data-review-thread-send]').disabled,
        cancel: row?.querySelector('[data-review-thread-cancel]').disabled,
        comments: [...document.querySelectorAll('[data-review-comment]')].map((b) => b.disabled),
      };
    })()`);
    assert.deepEqual(gone, {
      row: 'docs/a.md:11',
      value: kept,
      send: true,
      cancel: false,
      comments: [true, true],
    });
    const ax = normalizeAx(await browser.axTree());
    const commentHeader = ax.find((n) => n.role === 'columnheader' && n.name === 'Comment');
    assert.ok(commentHeader, 'the comment column header stays in the accessibility tree');
    const commentButtons = ax.filter((n) => n.role === 'button' && n.name.startsWith('Comment on '));
    assert.equal(commentButtons.length, 2);
    assert.equal(commentButtons.every((n) => n.props.disabled === true), true);
    const addButton = ax.find((n) => n.role === 'button' && n.name === 'Add comment');
    assert.equal(addButton!.props.disabled, true);
    const textbox = ax.find((n) => n.role === 'textbox' && n.name === 'New thread on docs/a.md:11');
    assert.ok(textbox, 'the inline composer textbox keeps its accessible name');
    assert.equal(textbox.props.disabled, undefined, 'the draft stays editable after the session ended');
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
});

test('the review surface batches pending comments, restores them after reload and submits one review.pending action', { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-review-pending-'));
  const forwarded: { actionId?: string | undefined; args?: unknown; evaluationId?: string | undefined }[] = [];
  const frames: Frame[] = [];
  const board = createReviewBoard({ review: reviewDoc() });
  let lsn = 1;
  let handle = '';
  let gatewayRef: ReturnType<typeof createHost>['gateway'] | null = null;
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
        id: 'review.actions',
        effect: 'permit',
        subject: { roles: ['operator'] },
        action: { names: ['review.pending', 'review.decide'] },
        resource: { types: ['review'] },
      },
    ],
    views: new ViewRegistry(),
    bus: new LinkageBus({ capacity: 8 }),
    frames,
    dispatch: ({ actionId, args, evaluationId }) => {
      forwarded.push({ actionId, args, evaluationId });
      const snapshot = board.apply({ actionId, args, actor: 'user-1' });
      lsn += 1;
      gatewayRef!.push({
        sessionId: handle,
        viewId: 'run.review',
        payload: { kind: 'agent.run', lsn, data: { runId: 'r1', review: snapshot } },
      });
      return { performed: true };
    },
  });
  const boot = host.openSession({ sub: 'user-1', roles: ['operator'], tenant: 't1' });
  handle = boot.handle;
  gatewayRef = host.gateway;
  gatewayRef.push({ sessionId: handle, viewId: 'run.review', payload: reviewPayload(1) });
  const server = await startShellServer({ gateway: gatewayRef, bootSession: handle });
  const pendingKey = 'operon.review.pending.v1:rev-1:r2:d-abc';
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-review-panel]') !== null");

    const initial = await browser.evaluate(`(() => {
      const section = document.querySelector('[data-review-pending]');
      return {
        label: section.getAttribute('aria-label'),
        role: section.getAttribute('role'),
        count: section.querySelector('[data-review-pending-count]').textContent,
        empty: section.textContent.includes('No pending comments'),
        submit: section.querySelector('[data-review-pending-submit]').disabled,
        items: section.querySelectorAll('[data-review-pending-item]').length,
      };
    })()`);
    assert.deepEqual(initial, {
      label: 'Pending review', role: 'region', count: '0', empty: true, submit: true, items: 0,
    });

    // Add the first comment to the pending review from the inline composer.
    await browser.evaluate("document.querySelector('[data-review-comment=\\\"11\\\"]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('[data-review-composer]') !== null");
    assert.equal(await browser.evaluate("document.querySelector('[data-review-pending-add]').disabled"), true);
    await browser.send('Input.insertText', { text: 'first pending note' });
    await browser.waitFor("document.querySelector('[data-review-pending-add]').disabled === false");
    await browser.evaluate("document.querySelector('[data-review-pending-add]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('[data-review-composer]') === null");
    const afterFirst = await browser.evaluate(`(() => ({
      keys: Object.keys(localStorage),
      stored: JSON.parse(localStorage.getItem(${JSON.stringify(pendingKey)})),
      count: document.querySelector('[data-review-pending-count]').textContent,
      items: [...document.querySelectorAll('[data-review-pending-item]')].map((li) => li.getAttribute('data-review-pending-item')),
      submit: document.querySelector('[data-review-pending-submit]').disabled,
      focused: document.activeElement?.getAttribute('data-review-comment'),
    }))()`);
    assert.deepEqual(afterFirst, {
      keys: [pendingKey],
      stored: {
        version: 1,
        reviewId: 'rev-1',
        revision: 'r2',
        digest: 'd-abc',
        items: [{ file: 'docs/a.md', line: 11, body: 'first pending note' }],
      },
      count: '1',
      items: ['docs/a.md:11'],
      submit: false,
      focused: '11',
    });

    // Switch files and queue a second comment; the batch stays ordered by
    // file and line regardless of insertion order.
    await browser.evaluate("document.querySelector('[data-review-file=\\\"src/b.mjs\\\"]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('section[aria-label=\"Review document\"] h2').textContent === 'src/b.mjs'");
    await browser.evaluate("document.querySelector('[data-review-comment=\\\"2\\\"]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('[data-review-composer]')?.getAttribute('data-review-composer') === 'src/b.mjs:2'");
    await browser.send('Input.insertText', { text: 'second pending note' });
    await browser.waitFor("document.querySelector('[data-review-pending-add]').disabled === false");
    await browser.evaluate("document.querySelector('[data-review-pending-add]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelectorAll('[data-review-pending-item]').length === 2");
    const afterSecond = await browser.evaluate(`(() => ({
      items: [...document.querySelectorAll('[data-review-pending-item]')].map((li) => li.getAttribute('data-review-pending-item')),
      stored: JSON.parse(localStorage.getItem(${JSON.stringify(pendingKey)})).items,
      focused: document.activeElement?.getAttribute('data-review-comment'),
    }))()`);
    assert.deepEqual(afterSecond.items, ['docs/a.md:11', 'src/b.mjs:2']);
    assert.deepEqual((afterSecond.stored as { file: string; line: number }[]).map((item) => `${item.file}:${item.line}`), ['docs/a.md:11', 'src/b.mjs:2']);
    assert.equal(afterSecond.focused, '2');

    // Reload: the pending batch is restored from storage.
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[data-review-pending-item]').length === 2");
    const restored = await browser.evaluate(`(() => ({
      items: [...document.querySelectorAll('[data-review-pending-item]')].map((li) => li.getAttribute('data-review-pending-item')),
      submit: document.querySelector('[data-review-pending-submit]').disabled,
      composer: document.querySelector('[data-review-composer]') !== null,
    }))()`);
    assert.deepEqual(restored, { items: ['docs/a.md:11', 'src/b.mjs:2'], submit: false, composer: false });

    // Removing one pending comment persists the remaining batch and moves
    // focus to the next remove control.
    await browser.evaluate(`(() => {
      const button = [...document.querySelectorAll('[data-review-pending-remove]')]
        .find((b) => b.getAttribute('data-review-pending-file') === 'docs/a.md' && b.getAttribute('data-review-pending-remove') === '11');
      button.focus();
    })()`);
    await pressEnter(browser);
    await browser.waitFor("document.querySelectorAll('[data-review-pending-item]').length === 1");
    const afterRemove = await browser.evaluate(`(() => ({
      items: [...document.querySelectorAll('[data-review-pending-item]')].map((li) => li.getAttribute('data-review-pending-item')),
      stored: JSON.parse(localStorage.getItem(${JSON.stringify(pendingKey)})).items,
      focused: document.activeElement?.getAttribute('data-review-pending-remove'),
      focusedFile: document.activeElement?.getAttribute('data-review-pending-file'),
    }))()`);
    assert.deepEqual(afterRemove, {
      items: ['src/b.mjs:2'],
      stored: [{ file: 'src/b.mjs', line: 2, body: 'second pending note' }],
      focused: '2',
      focusedFile: 'src/b.mjs',
    });

    // Queue one more comment so the batch action carries two anchors.
    await browser.evaluate("document.querySelector('[data-review-comment=\\\"10\\\"]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('[data-review-composer]')?.getAttribute('data-review-composer') === 'docs/a.md:10'");
    await browser.send('Input.insertText', { text: 'third pending note' });
    await browser.waitFor("document.querySelector('[data-review-pending-add]').disabled === false");
    await browser.evaluate("document.querySelector('[data-review-pending-add]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelectorAll('[data-review-pending-item]').length === 2");
    assert.deepEqual(
      await browser.evaluate("[...document.querySelectorAll('[data-review-pending-item]')].map((li) => li.getAttribute('data-review-pending-item'))"),
      ['docs/a.md:10', 'src/b.mjs:2'],
    );

    // Submit the whole pending review with one action; the host board adds
    // both threads, recomputes openCount and pushes the new snapshot live.
    await browser.evaluate("document.querySelector('[data-review-pending-submit]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 1);
    assert.equal(forwarded[0]!.actionId, 'review.pending');
    assert.deepEqual(forwarded[0]!.args, {
      viewId: 'run.review',
      reviewId: 'rev-1',
      revision: 'r2',
      digest: 'd-abc',
      threads: [
        { file: 'docs/a.md', line: 10, body: 'third pending note' },
        { file: 'src/b.mjs', line: 2, body: 'second pending note' },
      ],
    });
    assert.equal(typeof forwarded[0]!.evaluationId, 'string');
    assert.equal(frames.some((f) => f.hop === 'pep→gateway' && (f.payload as Record<string, unknown>).effect === 'permit'), true);
    await browser.waitFor("document.querySelector('[data-lsn=\\\"2\\\"]') !== null");
    const afterBatch = await browser.evaluate(`(() => ({
      pendingCount: document.querySelector('[data-review-pending-count]').textContent,
      submit: document.querySelector('[data-review-pending-submit]').disabled,
      stored: localStorage.getItem(${JSON.stringify(pendingKey)}),
      openCount: document.querySelector('[data-review-open-count]').textContent,
      threads: [...document.querySelectorAll('[data-thread-id]')].map((li) => ({
        id: li.getAttribute('data-thread-id'),
        status: li.getAttribute('data-thread-status'),
        text: li.textContent,
      })),
      focused: document.activeElement?.getAttribute('data-review-comment'),
    }))()`);
    assert.equal(afterBatch.pendingCount, '0');
    assert.equal(afterBatch.submit, true);
    assert.equal(afterBatch.stored, null);
    assert.equal(afterBatch.openCount, '3');
    const afterBatchThreads = afterBatch.threads as { id: string; status: string; text: string }[];
    assert.deepEqual(afterBatchThreads.map((t) => [t.id, t.status]), [
      ['th-3', 'open'], ['th-1', 'open'], ['th-2', 'closed'], ['th-4', 'open'],
    ]);
    assert.ok(afterBatchThreads[0]!.text.includes('third pending note'));
    assert.ok(afterBatchThreads[3]!.text.includes('second pending note'));
    assert.equal(afterBatch.focused, '10');
    const snapshot = board.snapshot();
    assert.equal(snapshot.openCount, 3);
    assert.deepEqual(snapshot.threads[2]!, {
      id: 'th-3',
      status: 'open',
      anchor: { file: 'docs/a.md', line: 10, quote: 'same' },
      replies: [{ author: 'user-1', body: 'third pending note' }],
      resolvedBy: null,
    });
    assert.deepEqual(snapshot.threads[3]!.anchor, { file: 'src/b.mjs', line: 2, quote: 'const b = 2;' });

    // Approving advances the host state to approved; the pushed snapshot
    // disables every decision button in the UI.
    await browser.evaluate("document.querySelector('[data-review-decide=\\\"approve\\\"]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 2);
    assert.equal(forwarded[1]!.actionId, 'review.decide');
    assert.deepEqual(forwarded[1]!.args, {
      viewId: 'run.review', reviewId: 'rev-1', revision: 'r2', digest: 'd-abc', decision: 'approve', note: '',
    });
    await browser.waitFor("document.querySelector('[data-lsn=\\\"3\\\"]') !== null");
    const decided = await browser.evaluate(`(() => ({
      status: document.querySelector('[data-review-status]').textContent,
      statusAttr: document.querySelector('[data-review-status]').getAttribute('data-review-status'),
      disabled: [...document.querySelectorAll('[data-review-decide]')].map((b) => b.disabled),
    }))()`);
    assert.deepEqual(decided, { status: 'Approved', statusAttr: 'approved', disabled: [true, true, true] });
    assert.equal(board.snapshot().status, 'approved');
    assert.equal(frames.filter((f) => f.hop === 'pep→gateway' && (f.payload as Record<string, unknown>).effect === 'permit').length >= 2, true);
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
});

test('review drafts synchronise through the gateway route across devices and are removed when submitted', { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-review-sync-'));
  const forwarded: { actionId?: string | undefined; args?: unknown; evaluationId?: string | undefined }[] = [];
  const frames: Frame[] = [];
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
        id: 'review.submit.operator',
        effect: 'permit',
        subject: { roles: ['operator'] },
        action: { names: ['review.submit'] },
        resource: { types: ['review'] },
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
  const handle = boot.handle;
  const { gateway } = host;
  gateway.push({ sessionId: handle, viewId: 'run.review', payload: reviewPayload(1) });
  const server = await startShellServer({ gateway, bootSession: handle });
  const draftStoreKey = 'operon.review.draft.v1:rev-1:r2:d-abc';
  const subject = { sub: 'user-1', tenant: 't1' };
  const storedDraft = () => {
    const entries = host.drafts.list(subject).entries;
    return entries[draftStoreKey] === undefined ? null : JSON.parse(entries[draftStoreKey]).draft;
  };
  const removedRev = () => host.drafts.list(subject).tombstones[draftStoreKey] ?? null;
  let first: Browser | null = null;
  let second: Browser | null = null;
  let third: Browser | null = null;
  try {
    // Device one writes a draft; the gateway stores it per user on disk,
    // keyed by a digest, never by the session handle or subject.
    first = await launchBrowser();
    await first.navigate(`${server.url}/${shellIndex}`);
    await first.waitFor("document.querySelector('[data-review-panel]') !== null");
    await first.evaluate("document.querySelector('[data-review-draft]').focus()");
    await first.send('Input.insertText', { text: 'cross device draft' });
    await until(() => storedDraft() === 'cross device draft');
    const raw = readFileSync(join(dir, 'drafts.json'), 'utf8');
    assert.equal(raw.includes(handle), false);
    assert.equal(raw.includes('user-1'), false);
    assert.equal(raw.includes('cross device draft'), true);

    // A second profile has empty localStorage and still finds the draft.
    second = await launchBrowser();
    await second.navigate(`${server.url}/${shellIndex}`);
    await second.waitFor("document.querySelector('[data-review-panel]') !== null");
    await second.waitFor("document.querySelector('[data-review-draft]').value === 'cross device draft'");
    const pulled = await second.evaluate(`(() => ({
      value: document.querySelector('[data-review-draft]').value,
      disabled: document.querySelector('[data-review-send]').disabled,
      stored: JSON.parse(localStorage.getItem(${JSON.stringify(draftStoreKey)})).draft,
    }))()`);
    assert.deepEqual(pulled, { value: 'cross device draft', disabled: false, stored: 'cross device draft' });

    // Device two edits; device one's reload pulls the newer server value over
    // its older local copy.
    await second.evaluate(`(() => {
      const area = document.querySelector('[data-review-draft]');
      area.value = 'second device edit';
      area.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await until(() => storedDraft() === 'second device edit');
    await first.navigate(`${server.url}/${shellIndex}`);
    await first.waitFor("document.querySelector('[data-review-panel]') !== null");
    await first.waitFor("document.querySelector('[data-review-draft]').value === 'second device edit'");

    // Device two clears its draft; the server records a tombstone, and device
    // one's reload removes the stale local copy instead of resurrecting it.
    await second.evaluate(`(() => {
      const area = document.querySelector('[data-review-draft]');
      area.value = '';
      area.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await until(() => storedDraft() === null && removedRev() !== null);
    await first.navigate(`${server.url}/${shellIndex}`);
    await first.waitFor("document.querySelector('[data-review-panel]') !== null");
    await first.waitFor("document.querySelector('[data-review-draft]').value === ''");
    const converged = await first.evaluate(`(() => ({
      value: document.querySelector('[data-review-draft]').value,
      stored: localStorage.getItem(${JSON.stringify(draftStoreKey)}),
      disabled: document.querySelector('[data-review-send]').disabled,
      alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
    }))()`);
    assert.deepEqual(converged, { value: '', stored: null, disabled: true, alert: null });

    // A fresh draft after the deletion clears the tombstone and becomes the
    // review sent from device one.
    await first.evaluate("document.querySelector('[data-review-draft]').focus()");
    await first.send('Input.insertText', { text: 'final device note' });
    await until(() => storedDraft() === 'final device note' && removedRev() === null);

    // Sending the review discards the local draft and deletes the server copy:
    // a fresh third profile sees an empty composer and no stored entry.
    await first.evaluate("document.querySelector('[data-review-send]').focus()");
    await pressEnter(first);
    await until(() => forwarded.length === 1);
    assert.equal((forwarded[0]!.args as Record<string, unknown>).comments, 'final device note');
    await until(() => storedDraft() === null && removedRev() !== null);
    const cleared = await first.evaluate(`(() => ({
      value: document.querySelector('[data-review-draft]').value,
      keys: Object.keys(localStorage),
      alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
    }))()`);
    assert.deepEqual(cleared, { value: '', keys: [], alert: null });

    third = await launchBrowser();
    await third.navigate(`${server.url}/${shellIndex}`);
    await third.waitFor("document.querySelector('[data-review-panel]') !== null");
    await third.waitFor("document.querySelector('[data-review-draft]').value === ''");
    const fresh = await third.evaluate(`(() => ({
      keys: Object.keys(localStorage),
      disabled: document.querySelector('[data-review-send]').disabled,
    }))()`);
    assert.deepEqual(fresh, { keys: [], disabled: true });
  } finally {
    for (const browser of [first, second, third]) if (browser) await browser.close();
    await server.close();
  }
});

test('a skill candidate review annotates steps inline, keeps drafts and decides through the action path', { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-candidate-review-'));
  const steps = [
    { op: 'fetch', tool: 'orders.get' },
    { guard: 'amount <= limit', op: 'verify' },
  ];
  const store = new ReviewStore();
  const flow = createSkillReview({ store, reviewId: 'rev-skill' });
  const wiki = new SkillWiki();
  const board = createSkillReviewHost({
    flow,
    wiki,
    skill: { path: ['refund', 'policy'], name: 'refund.policy', steps },
    revision: 'r1',
    author: 'alice',
  });
  const digest = board.snapshot().digest;
  assert.deepEqual(board.register(), { ok: false, code: 'E_SKILL_REVIEW_REQUIRED' });
  assert.equal(wiki.list().length, 0);
  const forwarded: { actionId?: string | undefined; args?: unknown; evaluationId?: string | undefined }[] = [];
  const frames: Frame[] = [];
  let lsn = 1;
  let registered: unknown = null;
  let handle = '';
  let gatewayRef: ReturnType<typeof createHost>['gateway'] | null = null;
  const payload = () => ({
    kind: 'skill.candidate',
    lsn,
    data: { name: 'refund.policy', steps, review: board.snapshot() },
  });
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
        id: 'review.actions',
        effect: 'permit',
        subject: { roles: ['operator'] },
        action: { names: ['review.thread', 'review.reply', 'review.resolve', 'review.decide'] },
        resource: { types: ['review'] },
      },
    ],
    views: new ViewRegistry(),
    bus: new LinkageBus({ capacity: 8 }),
    frames,
    dispatch: ({ actionId, args, evaluationId }) => {
      forwarded.push({ actionId, args, evaluationId });
      board.apply({ actionId, args, actor: 'user-1' });
      if (actionId === 'review.decide' && board.snapshot().status === 'approved') {
        registered = board.register();
      }
      lsn += 1;
      gatewayRef!.push({ sessionId: handle, viewId: 'skill.candidate', payload: payload() });
      return { performed: true };
    },
  });
  const boot = host.openSession({ sub: 'user-1', roles: ['operator'], tenant: 't1' });
  handle = boot.handle;
  gatewayRef = host.gateway;
  gatewayRef.push({ sessionId: handle, viewId: 'skill.candidate', payload: payload() });
  const server = await startShellServer({ gateway: gatewayRef, bootSession: handle });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-review-panel]') !== null");
    const initial = await browser.evaluate(`(() => ({
      headers: [...document.querySelectorAll('th')].map((th) => th.textContent),
      rows: [...document.querySelectorAll('[data-candidate-step]')].map((tr) => ({
        step: tr.getAttribute('data-candidate-step'),
        line: tr.getAttribute('data-candidate-line'),
        threads: tr.getAttribute('data-candidate-threads'),
        text: tr.textContent,
      })),
      tables: document.querySelectorAll('table').length,
      commentDisabled: [...document.querySelectorAll('[data-review-comment]')].map((b) => b.disabled),
    }))()`);
    assert.deepEqual(initial.headers, ['Line', 'Pointer', 'Step', 'Open threads', 'Comment']);
    assert.equal(initial.tables, 1);
    assert.deepEqual(
      (initial.rows as { step: string; line: string; threads: string; text: string }[])
        .map((row) => [row.step, row.line, row.threads]),
      [['/steps/0', '1', '0'], ['/steps/1', '2', '0']],
    );
    assert.equal((initial.rows as { text: string }[])[1]!.text.includes('{"guard":"amount <= limit","op":"verify"}'), true);
    assert.deepEqual(initial.commentDisabled, [false, false]);

    // Opening the composer on a candidate step loads its saved draft key.
    await browser.evaluate("document.querySelector('[data-review-comment=\\\"2\\\"]').focus()");
    await pressEnter(browser);
    await browser.waitFor("document.querySelector('[data-review-composer=\\\"skill.steps:2\\\"]') !== null");
    await browser.send('Input.insertText', { text: 'tighten the guard' });
    await browser.waitFor("document.querySelector('[data-review-thread-send]').disabled === false");
    const threadKey = `operon.review.thread.v1:rev-skill:r1:${digest}:skill.steps:2`;
    const typed = await browser.evaluate(`(() => ({
      keys: Object.keys(localStorage),
      stored: JSON.parse(localStorage.getItem(${JSON.stringify(threadKey)})),
    }))()`);
    assert.deepEqual(typed, {
      keys: [threadKey],
      stored: { version: 1, reviewId: 'rev-skill', revision: 'r1', digest, file: 'skill.steps', line: 2, draft: 'tighten the guard' },
    });
    await browser.evaluate("document.querySelector('[data-review-thread-send]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 1);
    assert.equal(forwarded[0]!.actionId, 'review.thread');
    assert.deepEqual(forwarded[0]!.args, {
      viewId: 'skill.candidate',
      reviewId: 'rev-skill',
      revision: 'r1',
      digest,
      file: 'skill.steps',
      line: 2,
      body: 'tighten the guard',
    });
    await browser.waitFor("document.querySelector('[data-candidate-step=\\\"/steps/1\\\"]').getAttribute('data-candidate-threads') === '1'");
    const afterThread = await browser.evaluate(`(() => ({
      open: document.querySelector('[data-review-open-count]').textContent,
      threads: [...document.querySelectorAll('[data-thread-id]')].map((li) => ({
        id: li.getAttribute('data-thread-id'),
        status: li.getAttribute('data-thread-status'),
        text: li.textContent,
      })),
      keys: Object.keys(localStorage),
      focused: document.activeElement?.getAttribute('data-review-comment'),
      composer: document.querySelector('[data-review-composer]') !== null,
    }))()`);
    assert.equal(afterThread.open, '1');
    const threads = afterThread.threads as { id: string; status: string; text: string }[];
    assert.equal(threads.length, 1);
    assert.equal(threads[0]!.id, 'th-1');
    assert.equal(threads[0]!.text.includes('skill.steps:2'), true);
    assert.equal(threads[0]!.text.includes('tighten the guard'), true);
    assert.deepEqual(afterThread.keys, []);
    assert.equal(afterThread.focused, '2');
    assert.equal(afterThread.composer, false);
    assert.deepEqual(board.snapshot().threads[0]!.anchor, {
      file: 'skill.steps', line: 2, quote: '{"guard":"amount <= limit","op":"verify"}',
    });

    await browser.evaluate("document.querySelector('[data-review-reply=\\\"th-1\\\"]').focus()");
    await browser.send('Input.insertText', { text: 'tightened' });
    await browser.waitFor("document.querySelector('[data-review-reply-send=\\\"th-1\\\"]').disabled === false");
    await browser.evaluate("document.querySelector('[data-review-reply-send=\\\"th-1\\\"]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 2);
    assert.equal(forwarded[1]!.actionId, 'review.reply');
    await browser.waitFor("[...document.querySelectorAll('[data-thread-id]')].some((li) => li.textContent.includes('tightened'))");

    await browser.evaluate("document.querySelector('[data-review-resolve=\\\"th-1\\\"]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 3);
    assert.equal(forwarded[2]!.actionId, 'review.resolve');
    await browser.waitFor("document.querySelector('[data-candidate-step=\\\"/steps/1\\\"]').getAttribute('data-candidate-threads') === '0'");
    assert.equal(board.snapshot().threads[0]!.status, 'closed');

    await browser.evaluate("document.querySelector('[data-review-decide=\\\"approve\\\"]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 4);
    assert.equal(forwarded[3]!.actionId, 'review.decide');
    await browser.waitFor("document.querySelector('[data-review-status]').textContent === 'Approved'");
    const decided = await browser.evaluate(`(() => ({
      disabled: [...document.querySelectorAll('[data-review-decide]')].map((b) => b.disabled),
      labels: [...document.querySelectorAll('[data-review-comment]')].map((b) => b.getAttribute('aria-label')),
    }))()`);
    assert.deepEqual(decided.disabled, [true, true, true]);
    assert.deepEqual(decided.labels, ['Comment on skill.steps:1', 'Comment on skill.steps:2']);
    assert.equal(board.snapshot().status, 'approved');
    assert.equal((registered as { ok: boolean }).ok, true);
    assert.equal(wiki.list().length, 1);
    assert.equal(wiki.list()[0]!.name, 'refund.policy');
    assert.equal(flow.status().state, 'approved');
    assert.equal(store.openThreads().length, 0);
    const ax = normalizeAx(await browser.axTree());
    assert.ok(ax.some((n) => n.role === 'columnheader' && n.name === 'Comment'));
    assert.ok(ax.some((n) => n.role === 'button' && n.name === 'Comment on skill.steps:2'));
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
});

test('a skill review decision note drives request-changes through the host flow and clears its draft', { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-candidate-note-'));
  const steps = [
    { op: 'fetch', tool: 'orders.get' },
    { guard: 'amount <= limit', op: 'verify' },
  ];
  const store = new ReviewStore();
  const flow = createSkillReview({ store, reviewId: 'rev-skill' });
  const wiki = new SkillWiki();
  const board = createSkillReviewHost({
    flow,
    wiki,
    skill: { path: ['refund', 'policy'], name: 'refund.policy', steps },
    revision: 'r1',
    author: 'alice',
  });
  const digest = board.snapshot().digest;
  const forwarded: { actionId?: string | undefined; args?: unknown; evaluationId?: string | undefined }[] = [];
  const frames: Frame[] = [];
  let lsn = 1;
  let handle = '';
  let gatewayRef: ReturnType<typeof createHost>['gateway'] | null = null;
  const payload = () => ({
    kind: 'skill.candidate',
    lsn,
    data: { name: 'refund.policy', steps, review: board.snapshot() },
  });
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
        id: 'review.decide.operator',
        effect: 'permit',
        subject: { roles: ['operator'] },
        action: { names: ['review.decide'] },
        resource: { types: ['review'] },
      },
    ],
    views: new ViewRegistry(),
    bus: new LinkageBus({ capacity: 8 }),
    frames,
    dispatch: ({ actionId, args, evaluationId }) => {
      forwarded.push({ actionId, args, evaluationId });
      board.apply({ actionId, args, actor: 'user-1' });
      lsn += 1;
      gatewayRef!.push({ sessionId: handle, viewId: 'skill.candidate', payload: payload() });
      return { performed: true };
    },
  });
  const boot = host.openSession({ sub: 'user-1', roles: ['operator'], tenant: 't1' });
  handle = boot.handle;
  gatewayRef = host.gateway;
  gatewayRef.push({ sessionId: handle, viewId: 'skill.candidate', payload: payload() });
  const server = await startShellServer({ gateway: gatewayRef, bootSession: handle });
  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-review-panel]') !== null");
    const initial = await browser.evaluate(`(() => {
      const note = document.querySelector('[data-review-note]');
      return {
        tag: note.tagName,
        label: note.getAttribute('aria-label'),
        value: note.value,
        decisions: [...document.querySelectorAll('[data-review-decide]')].map((b) => [
          b.getAttribute('data-review-decide'), b.disabled,
        ]),
      };
    })()`);
    assert.deepEqual(initial, {
      tag: 'TEXTAREA',
      label: 'Decision note',
      value: '',
      decisions: [['approve', false], ['request-changes', true], ['comment', true]],
    });

    // A disabled non-approval decision ignores the click entirely.
    await browser.evaluate("document.querySelector('[data-review-decide=\\\"request-changes\\\"]').click()");
    assert.equal(forwarded.length, 0);

    // Typing a reason stores it under the note draft key and enables the
    // non-approval decisions; a reload restores both.
    await browser.evaluate("document.querySelector('[data-review-note]').focus()");
    const noteText = 'tighten the guard';
    await browser.send('Input.insertText', { text: noteText });
    await browser.waitFor(`document.querySelector('[data-review-note]').value === ${JSON.stringify(noteText)}`);
    const noteKey = `operon.review.note.v1:rev-skill:r1:${digest}`;
    const typed = await browser.evaluate(`(() => ({
      keys: Object.keys(localStorage),
      stored: JSON.parse(localStorage.getItem(${JSON.stringify(noteKey)})),
      disabled: [...document.querySelectorAll('[data-review-decide]')].map((b) => b.disabled),
    }))()`);
    assert.deepEqual(typed.keys, [noteKey]);
    assert.deepEqual(typed.stored, {
      version: 1, reviewId: 'rev-skill', revision: 'r1', digest, draft: noteText,
    });
    assert.deepEqual(typed.disabled, [false, false, false]);

    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor(`document.querySelector('[data-review-note]')?.value === ${JSON.stringify(noteText)}`);
    const restored = await browser.evaluate(`(() => ({
      disabled: [...document.querySelectorAll('[data-review-decide]')].map((b) => b.disabled),
    }))()`);
    assert.deepEqual(restored.disabled, [false, false, false]);
    const ax = normalizeAx(await browser.axTree());
    assert.equal(ax.find((n) => n.role === 'textbox' && n.name === 'Decision note')?.props.disabled, undefined);

    // Enter on Request changes posts the decision with its note; the host
    // applies it to the real skill review flow and pushes changes-requested.
    await browser.evaluate("document.querySelector('[data-review-decide=\\\"request-changes\\\"]').focus()");
    await pressEnter(browser);
    await until(() => forwarded.length === 1);
    assert.equal(forwarded[0]!.actionId, 'review.decide');
    assert.deepEqual(forwarded[0]!.args, {
      viewId: 'skill.candidate',
      reviewId: 'rev-skill',
      revision: 'r1',
      digest,
      decision: 'request-changes',
      note: noteText,
    });
    assert.equal(frames.some((f) => f.hop === 'pep→gateway' && (f.payload as Record<string, unknown>).effect === 'permit'), true);
    await browser.waitFor("document.querySelector('[data-lsn=\\\"2\\\"]') !== null");
    await browser.waitFor("document.querySelector('[data-review-status]').textContent === 'Changes requested'");
    const decided = await browser.evaluate(`(() => ({
      status: document.querySelector('[data-review-status]').getAttribute('data-review-status'),
      note: document.querySelector('[data-review-note]').value,
      disabled: [...document.querySelectorAll('[data-review-decide]')].map((b) => b.disabled),
      keys: Object.keys(localStorage),
      alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
    }))()`);
    assert.deepEqual(decided, {
      status: 'changes-requested', note: '', disabled: [true, true, true], keys: [], alert: null,
    });
    const snapshot = board.snapshot();
    assert.equal(snapshot.status, 'changes-requested');
    assert.equal(flow.status().state, 'changes-requested');
    assert.deepEqual(flow.status().lastDecision, {
      actor: 'user-1', decision: 'request-changes', note: noteText, revision: 'r1', digest,
    });
    assert.throws(
      () => board.apply({ actionId: 'review.decide', actor: 'user-1', args: {
        viewId: 'skill.candidate', reviewId: 'rev-skill', revision: 'r1', digest, decision: 'approve',
      } }),
      (error: unknown) => (error as { code?: unknown } | null)?.code === 'E_HOST_REVIEW',
    );
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
});
