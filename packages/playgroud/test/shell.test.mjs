import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './browser.mjs';
import {
  ViewRegistry, LinkageBus, encodeStream,
} from '../../gateway/src/index.mjs';
import { createHost } from '../../gateway/host/index.mjs';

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

const wikiPayload = (lsn) => ({
  kind: 'skill.wiki',
  lsn,
  data: { pages: ['install', 'rollback'] },
});

/** A readable view of Chromium's accessibility tree: role, name and states. */
function normalizeAx(nodes) {
  return nodes
    .filter((node) => node.ignored !== true)
    .map((node) => ({
      role: (node.role?.value ?? '').replace(/[^a-z]/gi, '').toLowerCase(),
      name: node.name?.value ?? '',
      props: Object.fromEntries((node.properties ?? []).map((p) => [p.name, p.value?.value])),
    }));
}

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

/**
 * The real host assembly: file-backed sessions and decisions, the reference
 * PDP and a dispatcher. One rule permits an operator to select a view; every
 * other action — including the toolbar's `run` — falls through to the default
 * deny.
 */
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

test('the example shell renders panels in a real browser, passes the accessibility tree and posts selections through the real gateway', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-shell-'));
  const { gateway, forwarded, frames, handle } = buildHost(dir);
  const first = gateway.push({
    sessionId: handle,
    viewId: 'run.plan',
    payload: planPayload(1, [{ path: 'do.0', kind: 'do' }, { path: 'do.0/do.1', kind: 'call' }]),
  });
  assert.equal(first.seq, 1);
  const server = await startShellServer({ gateway, bootSession: handle });
  let browser = null;
  try {
    browser = await launchBrowser();
    await browser.navigate(`${server.url}/${shellIndex}`);
    await browser.waitFor("document.querySelectorAll('[role=\"treeitem\"]').length === 2");

    const dom = await browser.evaluate(`(() => {
      const section = document.querySelector('section[data-view-kind="agent.plan"]');
      const items = [...document.querySelectorAll('[role="treeitem"]')];
      const buttons = [...document.querySelectorAll('[data-action-id]')];
      const tabs = [...document.querySelectorAll('[data-panel-tab]')];
      const tabpanel = document.querySelector('[data-view-mount="run.plan"]');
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
        tablistLabel: document.querySelector('[role="tablist"]').getAttribute('aria-label'),
        tabs: tabs.map((el) => ({
          id: el.getAttribute('id'),
          text: el.textContent,
          controls: el.getAttribute('aria-controls'),
          selected: el.getAttribute('aria-selected'),
          tabindex: el.getAttribute('tabindex'),
          view: el.getAttribute('data-panel-tab'),
        })),
        panel: {
          role: tabpanel.getAttribute('role'),
          id: tabpanel.getAttribute('id'),
          labelledby: tabpanel.getAttribute('aria-labelledby'),
          tabindex: tabpanel.getAttribute('tabindex'),
          hidden: tabpanel.hasAttribute('hidden'),
        },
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
    assert.equal(dom.tablistLabel, 'Views');
    assert.deepEqual(dom.tabs, [{
      id: 'panel-tab-1', text: 'Plan', controls: 'panel-1', selected: 'true', tabindex: '0', view: 'run.plan',
    }]);
    assert.deepEqual(dom.panel, { role: 'tabpanel', id: 'panel-1', labelledby: 'panel-tab-1', tabindex: '0', hidden: false });

    // The real accessibility tree: a tree with an expanded parent and a tablist.
    const initialAx = normalizeAx(await browser.axTree());
    assert.equal(initialAx.filter((n) => n.role === 'tablist').length, 1);
    assert.equal(initialAx.find((n) => n.role === 'tablist').name, 'Views');
    const initialTabs = initialAx.filter((n) => n.role === 'tab');
    assert.deepEqual(initialTabs.map((n) => [n.name, n.props.selected]), [['Plan', true]]);
    const initialItems = initialAx.filter((n) => n.role === 'treeitem');
    assert.deepEqual(initialItems.map((n) => [n.name, n.props.expanded]), [['Do', true], ['Call', undefined]]);
    assert.equal(initialAx.some((n) => n.role === 'tabpanel'), true);

    // A second view arrives: the tablist is ordered by kind, the open panel
    // stays open, and the inactive panel is hidden from the accessibility tree.
    const second = gateway.push({ sessionId: handle, viewId: 'skill.wiki', payload: wikiPayload(1) });
    assert.equal(second.seq, 2);
    await browser.waitFor("document.querySelectorAll('[data-panel-tab]').length === 2");
    const twoTabs = await browser.evaluate(`(() => ({
      tabs: [...document.querySelectorAll('[data-panel-tab]')].map((el) => ({
        view: el.getAttribute('data-panel-tab'),
        text: el.textContent,
        selected: el.getAttribute('aria-selected'),
        tabindex: el.getAttribute('tabindex'),
        controls: el.getAttribute('aria-controls'),
      })),
      panels: [...document.querySelectorAll('[data-view-mount]')].map((el) => ({
        view: el.getAttribute('data-view-mount'),
        id: el.getAttribute('id'),
        role: el.getAttribute('role'),
        labelledby: el.getAttribute('aria-labelledby'),
        tabindex: el.getAttribute('tabindex'),
        hidden: el.hasAttribute('hidden'),
      })),
    }))()`);
    assert.deepEqual(twoTabs.tabs, [
      { view: 'run.plan', text: 'Plan', selected: 'true', tabindex: '0', controls: 'panel-1' },
      { view: 'skill.wiki', text: 'Skill wiki', selected: 'false', tabindex: '-1', controls: 'panel-2' },
    ]);
    assert.deepEqual(twoTabs.panels, [
      { view: 'run.plan', id: 'panel-1', role: 'tabpanel', labelledby: 'panel-tab-1', tabindex: '0', hidden: false },
      { view: 'skill.wiki', id: 'panel-2', role: 'tabpanel', labelledby: 'panel-tab-2', tabindex: '0', hidden: true },
    ]);
    const axTwo = normalizeAx(await browser.axTree());
    assert.deepEqual(axTwo.filter((n) => n.role === 'tab').map((n) => [n.name, n.props.selected]), [
      ['Plan', true], ['Skill wiki', false],
    ]);
    // The hidden panel's content (its data keys) is not in the accessibility tree.
    assert.equal(axTwo.some((n) => n.name === 'pages'), false);
    assert.equal(axTwo.filter((n) => n.role === 'tabpanel').length, 1);

    // Tabs move with the WAI-ARIA Tabs keys: ArrowRight wraps, End/Home clamp,
    // and selection never reorders the tabs.
    await browser.evaluate("document.querySelector('[data-panel-tab=\"run.plan\"]').focus()");
    await browser.pressKey({ key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await browser.waitFor(
      "document.activeElement?.getAttribute('data-panel-tab') === 'skill.wiki'"
      + " && document.querySelector('[data-view-mount=\"skill.wiki\"]').hasAttribute('hidden') === false",
    );
    const switched = await browser.evaluate(`(() => ({
      order: [...document.querySelectorAll('[data-panel-tab]')].map((el) => el.getAttribute('data-panel-tab')),
      selected: [...document.querySelectorAll('[data-panel-tab]')].map((el) => el.getAttribute('aria-selected')),
      tabindex: [...document.querySelectorAll('[data-panel-tab]')].map((el) => el.getAttribute('tabindex')),
      hidden: [...document.querySelectorAll('[data-view-mount]')].map((el) => el.hasAttribute('hidden')),
    }))()`);
    assert.deepEqual(switched, {
      order: ['run.plan', 'skill.wiki'],
      selected: ['false', 'true'],
      tabindex: ['-1', '0'],
      hidden: [true, false],
    });
    const axSwitched = normalizeAx(await browser.axTree());
    assert.equal(axSwitched.some((n) => n.name === 'pages'), true);
    assert.equal(axSwitched.some((n) => n.role === 'tree'), false);
    await browser.pressKey({ key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await browser.waitFor("document.activeElement?.getAttribute('data-panel-tab') === 'run.plan'");
    await browser.pressKey({ key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
    await browser.waitFor("document.activeElement?.getAttribute('data-panel-tab') === 'skill.wiki'");
    await browser.pressKey({ key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 });
    await browser.waitFor("document.activeElement?.getAttribute('data-panel-tab') === 'run.plan'");
    // Clicking a tab selects it too.
    await browser.evaluate("document.querySelector('[data-panel-tab=\"skill.wiki\"]').click()");
    await browser.waitFor("document.querySelector('[data-panel-tab=\"skill.wiki\"]').getAttribute('aria-selected') === 'true'");
    await browser.evaluate("document.querySelector('[data-panel-tab=\"run.plan\"]').click()");
    await browser.waitFor("document.querySelector('[data-panel-tab=\"run.plan\"]').getAttribute('aria-selected') === 'true'");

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
    // The collapsed branch leaves the real accessibility tree, not just the DOM.
    const collapsedAx = normalizeAx(await browser.axTree());
    assert.deepEqual(collapsedAx.filter((n) => n.role === 'treeitem').map((n) => [n.name, n.props.expanded]), [
      ['Do', false],
    ]);
    assert.equal(collapsedAx.some((n) => n.name === 'Call'), false);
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

    // A refused action (the default deny: no rule permits `run`) renders the
    // gateway's refusal and is not erased by the next healthy stream poll.
    await browser.evaluate("document.querySelector('[data-action-id=\"run\"]').click()");
    await browser.waitFor("document.querySelector('[role=\"alert\"]')?.getAttribute('data-error') === 'E_PERMISSION_DENIED'");
    await sleep(600);
    assert.equal(
      await browser.evaluate("document.querySelector('[role=\"alert\"]')?.getAttribute('data-error') ?? null"),
      'E_PERMISSION_DENIED',
    );
    assert.equal(forwarded.length, 0);
    const refused = server.requests.filter((r) => r.path === '/gateway/actions').at(-1);
    assert.equal(refused.method, 'POST');
    assert.equal(refused.headers['x-operon-session'], handle);

    // Enter selects through the linkage bus and the real gateway action path;
    // the permitted selection also clears the refusal alert.
    await browser.evaluate("document.querySelector('[data-step-id=\"do.0/do.1\"]').focus()");
    await browser.pressKey({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await until(() => forwarded.length === 1);
    assert.equal(forwarded[0].actionId, 'view.select');
    assert.deepEqual(forwarded[0].args, {
      viewId: 'run.plan',
      selection: { stepId: 'do.0/do.1' },
    });
    const selectRequest = server.requests.filter((r) => r.path === '/gateway/actions').at(-1);
    assert.equal(selectRequest.method, 'POST');
    assert.equal(selectRequest.headers['x-operon-session'], handle);
    assert.equal(selectRequest.headers.authorization, undefined);
    assert.ok(frames.some((frame) => frame.hop === 'pep→gateway'));
    await browser.waitFor("document.querySelector('[role=\"alert\"]') === null");

    // A caught-up client resumes at its cursor instead of forcing snapshots:
    // the gateway reports the session's latest position on an empty resume.
    await until(() => server.requests.filter(
      (r) => r.path === '/gateway/stream' && r.headers['last-event-id'] === '2',
    ).length >= 2);
    const streamRequests = server.requests.filter((r) => r.path === '/gateway/stream');
    const fresh = streamRequests.filter((r) => r.headers['last-event-id'] === undefined);
    assert.equal(fresh.length, 1, 'only the initial stream request starts without a cursor');
    const alerts = await browser.evaluate("document.querySelector('[role=\"alert\"]')?.getAttribute('data-error') ?? null");
    assert.equal(alerts, null);

    // A live delta from the real gateway reaches the browser on the next resume.
    const third = gateway.push({
      sessionId: handle,
      viewId: 'run.plan',
      payload: planPayload(2, [
        { path: 'do.0', kind: 'do' },
        { path: 'do.0/do.1', kind: 'call' },
        { path: 'do.2', kind: 'listen' },
      ]),
    });
    assert.equal(third.seq, 3);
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
      (r) => r.path === '/gateway/stream' && r.headers['last-event-id'] === '3',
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

    // The host stores session digests only: the handle used throughout this
    // test is not present in the session file.
    const sessionFile = readFileSync(join(dir, 'sessions.json'), 'utf8');
    assert.equal(sessionFile.includes(handle), false);

    // Boot without a session handle renders the named refusal instead of a blank page.
    await browser.navigate(`${server.url}/${shellIndex}?anonymous=1`);
    await browser.waitFor("document.querySelector('[role=\"alert\"]')?.getAttribute('data-error') ?? null");
    const refusedBoot = await browser.evaluate(
      "document.querySelector('[role=\"alert\"]').getAttribute('data-error')",
    );
    assert.equal(refusedBoot, 'E_PLAYGROUND_SESSION');
  } finally {
    if (browser) await browser.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
