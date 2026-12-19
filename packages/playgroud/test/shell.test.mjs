import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './browser.mjs';
import {
  ViewRegistry, LinkageBus, Gateway, createActionPath, createDispatcher, encodeStream,
} from '../../gateway/src/index.mjs';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const shellIndex = 'packages/playgroud/shell/index.html';
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, { timeout = 10000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(interval);
  }
  throw new Error('timed out waiting for condition');
}

const planPayload = (lsn, steps) => ({
  kind: 'agent.plan',
  lsn,
  data: { steps },
  actions: [{ id: 'run', labelKey: 'action.run.label', requires: 'run.write' }],
  redacted: ['token'],
});

/**
 * Serve the shell and its package sources over a real socket and route every
 * /gateway/* path through the real gateway (the same Gateway.handle the
 * node:http adapter calls). The shell page is booted with a server-rendered
 * session handle, as a host would render it.
 */
function startShellServer({ gateway, bootSession }) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    requests.push({ method: req.method, path: pathname, query: url.search, headers: req.headers });
    if (pathname.startsWith('/gateway/')) {
      let body = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString('utf8');
        body = raw.length > 0 ? JSON.parse(raw) : null;
      }
      const result = gateway.handle({ method: req.method, path: pathname, headers: req.headers, body });
      if (result.headers?.['content-type'] === 'text/event-stream') {
        res.writeHead(result.status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.end(encodeStream(result.body));
        return;
      }
      res.writeHead(result.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result.body));
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('GET only');
      return;
    }
    if (!pathname.startsWith('/packages/')) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const file = resolve(repoRoot, pathname.slice(1));
    if (!file.startsWith(`${resolve(repoRoot) + sep}packages${sep}`) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    if (pathname === `/${shellIndex}`) {
      const html = readFileSync(file, 'utf8');
      const injected = url.searchParams.get('anonymous') === '1'
        ? html
        : html.replace(
          '<meta name="operon-session" content="">',
          `<meta name="operon-session" content="${bootSession}">`,
        );
      res.writeHead(200, { 'content-type': MIME['.html'] });
      res.end(injected);
      return;
    }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  return new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolveListen({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((done) => {
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}

function buildGateway() {
  const sessions = new Map([['sess-shell', { sub: 'user-1', roles: ['operator'], tenant: 't1' }]]);
  const decisions = new Map();
  const forwarded = [];
  const frames = [];
  let evaluation = 0;
  const actions = createActionPath({
    sessions,
    frames,
    pep: {
      authorize: ({ action }) => ({
        effect: 'permit',
        evaluationId: `eval-${++evaluation}`,
        actorScope: 'tenant:t1',
        action,
      }),
    },
    decisions: { put: (decision) => decisions.set(decision.evaluationId, decision) },
    dispatcher: createDispatcher({
      decisions: { get: (id) => decisions.get(id) ?? null },
      frames,
      run: (payload) => {
        forwarded.push(payload);
        return { performed: true };
      },
    }),
  });
  const gateway = new Gateway({ views: new ViewRegistry(), bus: new LinkageBus({ capacity: 8 }), actions });
  gateway.openSession('sess-shell');
  return { gateway, forwarded, frames };
}

test('the example shell renders a plan view in a real browser and posts selections through the real gateway', { timeout: 60000 }, async () => {
  const { gateway, forwarded, frames } = buildGateway();
  const first = gateway.push({
    sessionId: 'sess-shell',
    viewId: 'run.plan',
    payload: planPayload(1, [{ path: 'do.0', kind: 'do' }, { path: 'do.0/do.1', kind: 'call' }]),
  });
  assert.equal(first.seq, 1);
  const server = await startShellServer({ gateway, bootSession: 'sess-shell' });
  let browser = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[role=\"treeitem\"]').length === 2");

    const dom = await browser.evaluate(`(() => {
      const section = document.querySelector('section[data-view-kind="agent.plan"]');
      const items = [...document.querySelectorAll('[role="treeitem"]')];
      const buttons = [...document.querySelectorAll('[data-action-id]')];
      return {
        lang: section.getAttribute('lang'),
        dir: section.getAttribute('dir'),
        alert: document.querySelector('[role="alert"]')?.getAttribute('data-error') ?? null,
        heading: document.querySelector('h1').textContent,
        treeLabel: document.querySelector('[role="tree"]').getAttribute('aria-label'),
        groups: document.querySelectorAll('[role="group"]').length,
        items: items.map((el) => ({
          id: el.getAttribute('data-step-id'),
          level: el.getAttribute('aria-level'),
          pos: el.getAttribute('aria-posinset'),
          size: el.getAttribute('aria-setsize'),
          tabindex: el.getAttribute('tabindex'),
          expanded: el.getAttribute('aria-expanded'),
          label: el.getAttribute('aria-label'),
          text: el.querySelector('span')?.textContent ?? '',
        })),
        buttons: buttons.map((el) => ({ id: el.getAttribute('data-action-id'), text: el.textContent })),
        note: document.querySelector('[role="note"] p')?.textContent ?? null,
        bodyLabel: document.querySelector('[data-region-id="body"]').getAttribute('aria-label'),
      };
    })()`);
    assert.equal(dom.alert, null);
    assert.equal(dom.lang, 'en');
    assert.equal(dom.dir, 'ltr');
    assert.equal(dom.heading, 'Plan');
    assert.equal(dom.bodyLabel, 'Plan structure');
    assert.equal(dom.treeLabel, 'Plan structure');
    assert.equal(dom.groups, 1);
    assert.deepEqual(dom.items, [
      { id: 'do.0', level: '1', pos: '1', size: '1', tabindex: '0', expanded: 'true', label: 'Do', text: 'Do' },
      { id: 'do.0/do.1', level: '2', pos: '1', size: '1', tabindex: '-1', expanded: null, label: 'Call', text: 'Call' },
    ]);
    assert.deepEqual(dom.buttons, [{ id: 'run', text: 'Run' }]);
    assert.equal(dom.note, 'token');

    // Left/Right open and close branches per WAI-ARIA APG tree view:
    // Left closes an open parent without moving focus, Right opens a closed
    // parent without moving focus, Right on an open parent moves to its first
    // child, and Left on a leaf moves to its parent.
    await browser.evaluate("document.querySelector('[data-step-id=\"do.0\"]').focus()");
    await browser.pressKey({ key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    await browser.waitFor(
      "document.querySelectorAll('[role=\"treeitem\"]').length === 1"
      + " && document.activeElement?.getAttribute('data-step-id') === 'do.0'"
      + " && document.querySelector('[data-step-id=\"do.0\"]').getAttribute('aria-expanded') === 'false'",
    );
    assert.equal(await browser.evaluate("document.querySelectorAll('[role=\"group\"]').length"), 0);
    await browser.pressKey({ key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await browser.waitFor(
      "document.querySelectorAll('[role=\"treeitem\"]').length === 2"
      + " && document.activeElement?.getAttribute('data-step-id') === 'do.0'"
      + " && document.querySelector('[data-step-id=\"do.0\"]').getAttribute('aria-expanded') === 'true'",
    );
    // Real keyboard events move roving focus to the first child on Right.
    await browser.pressKey({ key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await browser.waitFor("document.activeElement?.getAttribute('data-step-id') === 'do.0/do.1'");
    const tabindexAfterMove = await browser.evaluate(
      "[...document.querySelectorAll('[role=\"treeitem\"]')].map((el) => el.getAttribute('tabindex'))",
    );
    assert.deepEqual(tabindexAfterMove, ['-1', '0']);
    // Left on the leaf returns to its parent; Down moves back to the child.
    await browser.pressKey({ key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    await browser.waitFor("document.activeElement?.getAttribute('data-step-id') === 'do.0'");
    await browser.pressKey({ key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
    await browser.waitFor("document.activeElement?.getAttribute('data-step-id') === 'do.0/do.1'");

    // Enter selects through the linkage bus and the real gateway action path.
    await browser.pressKey({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await until(() => forwarded.length === 1);
    assert.equal(forwarded[0].actionId, 'view.select');
    assert.deepEqual(forwarded[0].args, {
      viewId: 'run.plan',
      selection: { stepId: 'do.0/do.1' },
    });
    const actionRequest = server.requests.find((r) => r.path === '/gateway/actions');
    assert.equal(actionRequest.method, 'POST');
    assert.equal(actionRequest.headers['x-operon-session'], 'sess-shell');
    assert.equal(actionRequest.headers.authorization, undefined);
    assert.ok(frames.some((frame) => frame.hop === 'pep→gateway'));

    // A caught-up client resumes at its cursor instead of forcing snapshots:
    // the gateway reports the session's latest position on an empty resume.
    await until(() => server.requests.filter(
      (r) => r.path === '/gateway/stream' && r.headers['last-event-id'] === '1',
    ).length >= 2);
    const streamRequests = server.requests.filter((r) => r.path === '/gateway/stream');
    const fresh = streamRequests.filter((r) => r.headers['last-event-id'] === undefined);
    assert.equal(fresh.length, 1, 'only the initial stream request starts without a cursor');
    const alerts = await browser.evaluate("document.querySelector('[role=\"alert\"]')?.getAttribute('data-error') ?? null");
    assert.equal(alerts, null);

    // A live delta from the real gateway reaches the browser on the next resume.
    const second = gateway.push({
      sessionId: 'sess-shell',
      viewId: 'run.plan',
      payload: planPayload(2, [
        { path: 'do.0', kind: 'do' },
        { path: 'do.0/do.1', kind: 'call' },
        { path: 'do.2', kind: 'listen' },
      ]),
    });
    assert.equal(second.seq, 2);
    await browser.waitFor("document.querySelectorAll('[role=\"treeitem\"]').length === 3");
    const labelsAfterDelta = await browser.evaluate(
      "[...document.querySelectorAll('[role=\"treeitem\"]')].map((el) => el.querySelector('span').textContent)",
    );
    assert.deepEqual(labelsAfterDelta, ['Do', 'Call', 'Listen']);
    const shapeAfterDelta = await browser.evaluate(
      "[...document.querySelectorAll('[role=\"treeitem\"]')].map((el) => ({"
      + " id: el.getAttribute('data-step-id'), level: el.getAttribute('aria-level'),"
      + " pos: el.getAttribute('aria-posinset'), size: el.getAttribute('aria-setsize') }))",
    );
    assert.deepEqual(shapeAfterDelta, [
      { id: 'do.0', level: '1', pos: '1', size: '2' },
      { id: 'do.0/do.1', level: '2', pos: '1', size: '1' },
      { id: 'do.2', level: '1', pos: '2', size: '2' },
    ]);
    await until(() => server.requests.some(
      (r) => r.path === '/gateway/stream' && r.headers['last-event-id'] === '2',
    ));

    // Type-ahead moves focus to the next visible label with the typed prefix;
    // a non-matching continuation falls back to the latest character.
    await browser.evaluate("document.querySelector('[data-step-id=\"do.0\"]').focus()");
    await browser.pressKey({ key: 'l', code: 'KeyL', windowsVirtualKeyCode: 76 });
    await browser.waitFor("document.activeElement?.getAttribute('data-step-id') === 'do.2'");
    await browser.pressKey({ key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67 });
    await browser.waitFor("document.activeElement?.getAttribute('data-step-id') === 'do.0/do.1'");
    await browser.evaluate("document.querySelector('[data-step-id=\"do.2\"]').focus()");
    await browser.pressKey({ key: 'd', code: 'KeyD', windowsVirtualKeyCode: 68 });
    await browser.pressKey({ key: 'o', code: 'KeyO', windowsVirtualKeyCode: 79 });
    await browser.waitFor("document.activeElement?.getAttribute('data-step-id') === 'do.0'");

    // Boot without a session handle renders the named refusal instead of a blank page.
    await browser.navigate(`${server.url}/${shellIndex}?anonymous=1`);
    await browser.waitFor("document.querySelector('[role=\"alert\"]')?.getAttribute('data-error') ?? null");
    const refused = await browser.evaluate(
      "document.querySelector('[role=\"alert\"]').getAttribute('data-error')",
    );
    assert.equal(refused, 'E_PLAYGROUND_SESSION');
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
});
