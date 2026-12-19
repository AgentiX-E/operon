import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchBrowser } from './browser.mjs';
import { until, normalizeAx, startShellServer } from './shell-harness.mjs';
import {
  ViewRegistry, LinkageBus,
} from '../../gateway/src/index.mjs';
import { createHost } from '../../gateway/host/index.mjs';

const shellIndex = 'packages/playgroud/shell/index.html';

// Headless Chromium needs the text payload on Enter to trigger a focused
// button's native activation, which is what a real keyboard sends.
async function pressEnter(browser) {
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

function reviewPayload(lsn, overrides = {}) {
  return {
    kind: 'agent.run',
    lsn,
    data: { runId: 'r1', review: { ...reviewDoc(), ...overrides } },
  };
}

function buildHost(dir) {
  const forwarded = [];
  const frames = [];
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
  let browser = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelector('[data-review-panel]') !== null");

    const dom = await browser.evaluate(`(() => {
      const panel = document.querySelector('[data-review-panel]');
      const nav = panel.querySelector('nav');
      const main = panel.querySelector('main');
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
      { tag: 'MAIN', label: 'Review document' },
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
    ]);
    assert.deepEqual(dom.cells, [
      ['10', '', '-old line'],
      ['11', '10', ' same'],
      ['', '11', '+new line'],
    ]);
    assert.equal(dom.openCountLabel, 'Open threads: 1');
    assert.equal(dom.openCount, '1');
    assert.deepEqual(dom.threadIds, ['th-1', 'th-2']);
    assert.deepEqual(dom.threadStatuses, ['open', 'closed']);
    assert.ok(dom.threadText.includes('fix this <b>now</b>'), 'thread markup stays text');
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
    assert.equal(ax.filter((n) => n.role === 'main').map((n) => n.name).includes('Review document'), true);
    assert.equal(ax.filter((n) => n.role === 'complementary').map((n) => n.name).includes('Threads'), true);
    assert.equal(ax.filter((n) => n.role === 'table').length, 1);
    assert.equal(ax.some((n) => n.role === 'columnheader' && n.name === 'Old line'), true);
    const axSend = ax.find((n) => n.role === 'button' && n.name === 'Send review');
    assert.equal(axSend.props.disabled, true);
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
    assert.equal(JSON.parse(typed.stored).draft, draftText);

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
    await browser.waitFor("document.querySelector('main h2').textContent === 'src/b.mjs'");
    const switched = await browser.evaluate(`(() => {
      const panel = document.querySelector('[data-review-panel]');
      return {
        heading: panel.querySelector('main h2').textContent,
        rows: [...panel.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent)),
        current: [...panel.querySelectorAll('[data-review-file]')].map((b) => b.getAttribute('aria-current')),
        focused: document.activeElement?.getAttribute('data-review-file'),
        draft: panel.querySelector('[data-review-draft]').value,
      };
    })()`);
    assert.equal(switched.heading, 'src/b.mjs');
    assert.deepEqual(switched.rows, [
      ['1', '1', ' const a = 1;'],
      ['', '2', '+const b = 2;'],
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
    assert.equal(forwarded[0].actionId, 'review.submit');
    assert.deepEqual(forwarded[0].args, {
      viewId: 'run.review',
      reviewId: 'rev-1',
      revision: 'r2',
      digest: 'd-abc',
      comments: draftText,
    });
    assert.equal(typeof forwarded[0].evaluationId, 'string');
    assert.equal(frames.some((f) => f.hop === 'pep→gateway' && f.payload.effect === 'permit'), true);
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
