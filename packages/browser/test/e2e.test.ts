import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { BROWSER_ERRORS, BROWSER_LIMITS, findBrowserNodes } from '@agentix-e/operon-specs';
import {
  BrowserError,
  createBrowserRuntime,
  createCdpBrowserProvider,
  findBrowserExecutable,
  launchBrowserProcess,
  type LaunchedBrowser,
} from '../dist/page-control.js';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

interface Fixture {
  readonly origin: string;
  readonly secondOrigin: string;
  close(): Promise<void>;
}

async function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

async function startFixture(): Promise<Fixture> {
  let secondOrigin = '';
  const second = createServer((request, response) => {
    if (request.url === '/landing') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><head><title>Second Origin</title></head><body><h1>Second</h1></body></html>');
      return;
    }
    response.writeHead(404);
    response.end('not found');
  });
  secondOrigin = await listen(second);
  const first = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/hang') return;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (url.pathname === '/') {
      response.end('<!doctype html><html><head><title>Operon Fixture</title></head><body>'
        + '<h1>Home</h1><a href="/form">Open form</a>'
        + '<button id="increment" onclick="this.dataset.n=String(Number(this.dataset.n||0)+1);'
        + 'this.textContent=\'Count \'+this.dataset.n">Increment</button>'
        + '</body></html>');
      return;
    }
    if (url.pathname === '/form') {
      response.end('<!doctype html><html><head><title>Form</title></head><body><h1>Form page</h1>'
        + '<form action="/result" method="get"><label>Query <input name="q" id="q"></label>'
        + '<button type="submit">Send</button></form></body></html>');
      return;
    }
    if (url.pathname === '/result') {
      const q = url.searchParams.get('q') ?? '';
      response.end(`<!doctype html><html><head><title>Result</title></head><body><h1>Result</h1>`
        + `<p>query: ${escapeHtml(q)}</p></body></html>`);
      return;
    }
    if (url.pathname === '/tall') {
      response.end('<!doctype html><html><head><title>Tall</title></head><body><h1>Top</h1>'
        + '<div style="height:2400px"></div><p>Bottom marker</p></body></html>');
      return;
    }
    if (url.pathname === '/heal') {
      response.end('<!doctype html><html><head><title>Heal</title></head><body><h1>Heal page</h1>'
        + '<button id="arm" onclick="setTimeout(function(){var old=document.getElementById(\'go\');'
        + 'var fresh=old.cloneNode(true); old.replaceWith(fresh);'
        + 'document.getElementById(\'state\').textContent=\'swapped\';}, 600)">Arm</button>'
        + '<button id="go" onclick="document.getElementById(\'state\').textContent=\'clicked\'">Continue</button>'
        + '<p id="state">idle</p></body></html>');
      return;
    }
    if (url.pathname === '/offsite') {
      response.end(`<!doctype html><html><head><title>Offsite</title></head><body>`
        + `<a href="${secondOrigin}/landing">Leave</a></body></html>`);
      return;
    }
    response.end('<!doctype html><html><head><title>Fallback</title></head><body>fallback</body></html>');
  });
  const origin = await listen(first);
  return {
    origin,
    secondOrigin,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => first.close(() => resolve()));
      await new Promise<void>((resolve) => second.close(() => resolve()));
    },
  };
}

function requireRef(nodes: Parameters<typeof findBrowserNodes>[0], query: string, role?: string): string {
  const matches = findBrowserNodes(nodes, query, 20)
    .filter((match) => role === undefined || match.node.role === role);
  assert.equal(matches.length > 0, true, `no node matched ${query}${role === undefined ? '' : ` with role ${role}`}`);
  return (matches[0]?.node.ref ?? '') as string;
}

test('real Chromium E2E: observe, click, type, submit, secret redaction, back, scroll and origin guard', async (t) => {
  const executable = findBrowserExecutable();
  if (executable === null) {
    t.skip('NOT RUN: no Chromium or Chrome executable found; set OPERON_BROWSER_BIN');
    return;
  }
  const fixture = await startFixture();
  let browser: LaunchedBrowser | null = null;
  let provider: ReturnType<typeof createCdpBrowserProvider> | null = null;
  try {
    browser = await launchBrowserProcess({ executable, noSandbox: true, timeoutMs: 60000 });
    provider = createCdpBrowserProvider({ endpoint: browser.endpoint });

    const raw = await provider.open({});
    const blank = await raw.observe();
    assert.equal(blank.url, 'about:blank');
    await raw.close();

    const runtime = createBrowserRuntime({
      provider,
      allowedOrigins: [fixture.origin],
      secrets: { passphrase: 'opensesame' },
      maxActions: 20,
      maxNodes: 80,
      maxTextChars: 800,
      actionTimeoutMs: 15000,
    });
    const runner = await runtime.open({ viewport: { width: 1024, height: 768 } });

    const home = (await runner.act({ kind: 'navigate', url: `${fixture.origin}/` })).observation;
    assert.equal(home.title, 'Operon Fixture');
    assert.match(home.text, /Home/);
    assert.equal(home.truncated, false);

    const increment = (await runner.act({ kind: 'click', ref: requireRef(home.nodes, 'Increment') })).observation;
    assert.match(increment.text, /Count 1/);

    const form = (await runner.act({ kind: 'click', ref: requireRef(increment.nodes, 'Open form') })).observation;
    assert.equal(form.title, 'Form');
    assert.match(form.text, /Form page/);

    const queryRef = requireRef(form.nodes, 'Query', 'textbox');
    const typed = (await runner.act({ kind: 'type', ref: queryRef, text: 'operon' })).observation;
    const result = (await runner.act({ kind: 'press', key: 'Enter' })).observation;
    assert.equal(result.title, 'Result');
    assert.match(result.text, /query: operon/);
    assert.equal(typed.title, 'Form');

    const back = (await runner.act({ kind: 'back' })).observation;
    assert.equal(back.title, 'Form');

    const secretTyped = (await runner.act({
      kind: 'type', ref: requireRef(back.nodes, 'Query', 'textbox'), secret: 'passphrase',
    })).observation;
    const queryNode = findBrowserNodes(secretTyped.nodes, 'Query', 20)
      .map((match) => match.node)
      .find((node) => node.role === 'textbox');
    // Going back restored the earlier typed query in the input, then the secret appended and was redacted.
    assert.equal(queryNode?.value, 'operon<secret:passphrase>');
    assert.equal(JSON.stringify(secretTyped).includes('opensesame'), false);

    const offsite = (await runner.act({ kind: 'navigate', url: `${fixture.origin}/offsite` })).observation;
    assert.equal(offsite.title, 'Offsite');
    await assert.rejects(
      runner.act({ kind: 'click', ref: requireRef(offsite.nodes, 'Leave') }),
      (error: BrowserError) => {
        assert.equal(error.code, BROWSER_ERRORS.NAVIGATION_BLOCKED);
        return true;
      },
    );
    await assert.rejects(runner.observe(), (error: BrowserError) => error.code === BROWSER_ERRORS.NAVIGATION_BLOCKED);

    const tall = (await runner.act({ kind: 'navigate', url: `${fixture.origin}/tall` })).observation;
    assert.equal(tall.title, 'Tall');
    const scrolled = (await runner.act({ kind: 'scroll', direction: 'down', amount: 300 })).observation;
    assert.equal(scrolled.title, 'Tall');
    await assert.rejects(
      runner.act({ kind: 'navigate', url: `${fixture.secondOrigin}/landing` }),
      (error: BrowserError) => error.code === BROWSER_ERRORS.ORIGIN_NOT_ALLOWED,
    );

    const trace = runner.trace();
    assert.deepEqual(trace.map((entry) => entry.action), [
      `navigate ${fixture.origin}/`,
      `click ${requireRef(home.nodes, 'Increment')}`,
      `click ${requireRef(increment.nodes, 'Open form')}`,
      `type ${queryRef} text(6)`,
      'press Enter',
      'back',
      `type ${requireRef(back.nodes, 'Query', 'textbox')} secret:passphrase(10)`,
      `navigate ${fixture.origin}/offsite`,
      `click ${requireRef(offsite.nodes, 'Leave')}`,
      `navigate ${fixture.origin}/tall`,
      'scroll down 300',
    ]);
    assert.equal(trace[8]?.ok, false);
    assert.equal(trace[8]?.error, BROWSER_ERRORS.NAVIGATION_BLOCKED);
    assert.equal(trace.filter((entry) => entry.ok).length, 10);
    assert.equal(runner.verifyTrace().ok, true);
    assert.deepEqual(runner.stats(), { actions: 11, observations: 10, failures: 1, secretsTyped: 1, healed: 0 });
    assert.equal(JSON.stringify(trace).includes('opensesame'), false);

    await runner.close();
    assert.equal(runner.verifyTrace().ok, true);
  } finally {
    if (provider !== null) await provider.dispose();
    if (browser !== null) await browser.close();
    await fixture.close();
  }
});

test('real Chromium E2E: a detached element reference is healed once by role and name', async (t) => {
  const executable = findBrowserExecutable();
  if (executable === null) {
    t.skip('NOT RUN: no Chromium or Chrome executable found; set OPERON_BROWSER_BIN');
    return;
  }
  const fixture = await startFixture();
  let browser: LaunchedBrowser | null = null;
  let provider: ReturnType<typeof createCdpBrowserProvider> | null = null;
  try {
    browser = await launchBrowserProcess({ executable, noSandbox: true, timeoutMs: 60000 });
    provider = createCdpBrowserProvider({ endpoint: browser.endpoint });
    const runtime = createBrowserRuntime({
      provider,
      allowedOrigins: [fixture.origin],
      maxNodes: 80,
      maxTextChars: 800,
      actionTimeoutMs: 15000,
    });
    const runner = await runtime.open({ viewport: { width: 1024, height: 768 } });
    const heal = (await runner.act({ kind: 'navigate', url: `${fixture.origin}/heal` })).observation;
    assert.equal(heal.title, 'Heal');
    assert.match(heal.text, /idle/);

    const armed = (await runner.act({ kind: 'click', ref: requireRef(heal.nodes, 'Arm', 'button') })).observation;
    assert.match(armed.text, /idle/);
    const staleRef = requireRef(armed.nodes, 'Continue', 'button');
    // The page replaces the Continue node while the reference is still fresh.
    await new Promise<void>((resolve) => setTimeout(resolve, 900));
    const healed = await runner.act({ kind: 'click', ref: staleRef });
    assert.match(healed.observation.text, /clicked/);
    const trace = runner.trace();
    const last = trace[trace.length - 1];
    assert.equal(last?.ok, true);
    assert.equal(last?.action, `click ${staleRef}`);
    assert.equal(typeof last?.healed, 'string');
    assert.equal(runner.stats().healed, 1);
    assert.equal(runner.stats().failures, 0);
    assert.equal(runner.verifyTrace().ok, true);
    await runner.close();
  } finally {
    if (provider !== null) await provider.dispose();
    if (browser !== null) await browser.close();
    await fixture.close();
  }
});

test('real Chromium E2E: tabs open, switch and close across isolated page sessions', async (t) => {
  const executable = findBrowserExecutable();
  if (executable === null) {
    t.skip('NOT RUN: no Chromium or Chrome executable found; set OPERON_BROWSER_BIN');
    return;
  }
  const fixture = await startFixture();
  const origin = fixture.origin;
  let browser: LaunchedBrowser | null = null;
  let provider: ReturnType<typeof createCdpBrowserProvider> | null = null;
  try {
    browser = await launchBrowserProcess({ executable, noSandbox: true, timeoutMs: 60000 });
    provider = createCdpBrowserProvider({ endpoint: browser.endpoint });
    const runtime = createBrowserRuntime({
      provider,
      allowedOrigins: [origin],
      maxActions: 12,
      actionTimeoutMs: 15000,
    });
    const runner = await runtime.open({ viewport: { width: 1024, height: 768 } });
    const home = (await runner.act({ kind: 'navigate', url: `${origin}/` })).observation;
    assert.equal(home.title, 'Operon Fixture');

    const second = (await runner.act({ kind: 'tab', op: 'open', url: `${origin}/form` })).observation;
    assert.equal(second.title, 'Form');
    assert.match(second.text, /Form page/);

    const backToFirst = (await runner.act({ kind: 'tab', op: 'switch', index: 0 })).observation;
    assert.equal(backToFirst.title, 'Operon Fixture');
    assert.match(backToFirst.text, /Home/);

    await assert.rejects(
      runner.act({ kind: 'tab', op: 'switch', index: 5 }),
      (error: BrowserError) => error.code === BROWSER_ERRORS.CDP_ERROR,
    );
    const closedSecond = (await runner.act({ kind: 'tab', op: 'close', index: 1 })).observation;
    assert.equal(closedSecond.title, 'Operon Fixture');
    await assert.rejects(
      runner.act({ kind: 'tab', op: 'close', index: 0 }),
      (error: BrowserError) => error.code === BROWSER_ERRORS.CDP_ERROR,
    );
    assert.equal(runner.verifyTrace().ok, true);
    assert.equal(runner.stats().actions, 6);
    assert.equal(runner.stats().failures, 2);
    await runner.close();
  } finally {
    if (provider !== null) await provider.dispose();
    if (browser !== null) await browser.close();
    await fixture.close();
  }
});

test('real Chromium E2E: screenshot captures a bounded PNG of the current viewport', async (t) => {
  const executable = findBrowserExecutable();
  if (executable === null) {
    t.skip('NOT RUN: no Chromium or Chrome executable found; set OPERON_BROWSER_BIN');
    return;
  }
  const fixture = await startFixture();
  let browser: LaunchedBrowser | null = null;
  let provider: ReturnType<typeof createCdpBrowserProvider> | null = null;
  try {
    browser = await launchBrowserProcess({ executable, noSandbox: true, timeoutMs: 60000 });
    provider = createCdpBrowserProvider({ endpoint: browser.endpoint });
    const runtime = createBrowserRuntime({
      provider,
      allowedOrigins: [fixture.origin],
      maxActions: 5,
      actionTimeoutMs: 15000,
    });
    const runner = await runtime.open({ viewport: { width: 800, height: 600 } });
    await runner.act({ kind: 'navigate', url: `${fixture.origin}/` });
    const home = await runner.act({ kind: 'screenshot' });
    const homeShot = home.screenshot;
    assert.equal(homeShot?.mime, 'image/png');
    assert.equal(homeShot?.width, 800);
    assert.equal(homeShot?.height, 600);
    assert.equal(homeShot?.bytes, Buffer.from(homeShot?.data ?? '', 'base64').length);
    assert.equal(Buffer.from(homeShot?.data ?? '', 'base64').subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ), true);
    assert.equal(home.observation.url, `${fixture.origin}/`);
    assert.equal((homeShot?.bytes ?? 0) <= BROWSER_LIMITS.maxScreenshotBytes, true);
    assert.equal(Object.isFrozen(homeShot), true);

    await runner.act({ kind: 'navigate', url: `${fixture.origin}/form` });
    const form = await runner.act({ kind: 'screenshot' });
    const formShot = form.screenshot;
    assert.equal(form.observation.title, 'Form');
    assert.notEqual(formShot?.data, homeShot?.data);
    assert.equal(formShot?.bytes, Buffer.from(formShot?.data ?? '', 'base64').length);

    assert.equal(runner.stats().actions, 4);
    assert.equal(runner.stats().failures, 0);
    const entry = runner.trace()[3];
    assert.equal(entry?.action, `screenshot 800x600 image/png ${formShot?.bytes}b`);
    assert.equal(entry?.ok, true);
    assert.equal(runner.verifyTrace().ok, true);
    await runner.close();
  } finally {
    if (provider !== null) await provider.dispose();
    if (browser !== null) await browser.close();
    await fixture.close();
  }
});

test('CDP provider reports connection failures and handshake timeouts', async () => {
  const closedPort = await new Promise<number>((resolve) => {
    const server = createNetServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
  const refused = createBrowserRuntime({
    provider: createCdpBrowserProvider({ endpoint: `ws://127.0.0.1:${closedPort}/devtools/browser/x`, timeoutMs: 500 }),
  });
  await assert.rejects(refused.open(), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.CONNECT_FAILED);
    return true;
  });

  const sockets: Socket[] = [];
  const silent = createNetServer((socket) => { sockets.push(socket); });
  const port = await new Promise<number>((resolve) => {
    silent.listen(0, '127.0.0.1', () => resolve((silent.address() as AddressInfo).port));
  });
  try {
    const hanging = createBrowserRuntime({
      provider: createCdpBrowserProvider({ endpoint: `ws://127.0.0.1:${port}/devtools/browser/x`, timeoutMs: 150 }),
    });
    await assert.rejects(hanging.open(), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.CONNECT_FAILED);
      assert.match(error.message, /timed out connecting/);
      return true;
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  }
});
