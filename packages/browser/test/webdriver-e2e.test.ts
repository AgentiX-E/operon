import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { findBrowserNodes, type BrowserNode } from '@agentix-e/operon-specs';
import {
  createBrowserRuntime,
  createWebDriverBrowserProvider,
  findBrowserExecutable,
  findWebDriverExecutable,
  launchWebDriverProcess,
  FIREFOX_BINARY_NAMES,
  EDGE_BINARY_NAMES,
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
  const second = createServer((request, response) => {
    if (request.url === '/second') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><head><title>Second</title></head>'
        + '<body><h1>Second page</h1></body></html>');
      return;
    }
    response.writeHead(404);
    response.end('not found');
  });
  const secondOrigin = await listen(second);
  const first = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (url.pathname === '/') {
      response.end('<!doctype html><html><head><title>WebDriver Fixture</title></head><body>'
        + '<h1>Home</h1>'
        + '<button id="inc" onclick="document.getElementById(\'count\').textContent=\'Count 1\'">Increment</button>'
        + '<span id="count">Count 0</span>'
        + '<p><label>Query <input id="q" name="q"></label></p>'
        + '<a href="/form">Open form</a>'
        + '</body></html>');
      return;
    }
    if (url.pathname === '/form') {
      response.end('<!doctype html><html><head><title>Form</title></head><body><h1>Form</h1>'
        + '<form action="/result" method="get"><input name="q" placeholder="Search">'
        + '<button type="submit">Send</button></form></body></html>');
      return;
    }
    if (url.pathname === '/result') {
      const q = url.searchParams.get('q') ?? '';
      response.end('<!doctype html><html><head><title>Result</title></head><body><h1>Result</h1>'
        + `<p>query: ${escapeHtml(q)}</p></body></html>`);
      return;
    }
    if (url.pathname === '/tall') {
      response.end('<!doctype html><html><head><title>Tall</title></head><body><h1>Tall</h1>'
        + '<div style="height:2400px"></div><p>Bottom marker</p></body></html>');
      return;
    }
    response.end('<!doctype html><html><head><title>Missing</title></head><body><h1>Missing</h1></body></html>');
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

function requireNode(nodes: readonly BrowserNode[], name: string, role?: string): BrowserNode {
  const matches = findBrowserNodes(nodes, name, 20)
    .filter((match) => role === undefined || match.node.role === role);
  assert.equal(matches.length > 0, true, `no node matched ${name}${role === undefined ? '' : ` with role ${role}`}`);
  return matches[0]?.node as BrowserNode;
}

interface DriverJourney {
  readonly browserName: string;
  readonly driverPath: string;
  readonly capabilities: Record<string, unknown>;
}

// A cold driver start and its first /session call can exceed 20 seconds on a
// loaded shared CI runner (observed on run 52902925533), and a brand-new Edge
// build can stall its first headless session open entirely (runs 52995197308,
// 52998685562 and 53002957115), so each WebDriver command and the driver launch
// get a 45-second budget, each runtime action gets a 45-second budget, and an
// open timeout is retried once on a fresh driver before a 240-second test fails.
const DRIVER_COMMAND_TIMEOUT_MS = 45000;
const RUNTIME_ACTION_TIMEOUT_MS = 45000;
const JOURNEY_TEST_TIMEOUT_MS = 240000;
const OPEN_ATTEMPTS = 3;

interface JourneySession {
  readonly provider: ReturnType<typeof createWebDriverBrowserProvider>;
  readonly launched: Awaited<ReturnType<typeof launchWebDriverProcess>>;
  readonly runner: Awaited<ReturnType<ReturnType<typeof createBrowserRuntime>['open']>>;
}

async function openJourney(target: DriverJourney, fixture: Fixture): Promise<JourneySession> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= OPEN_ATTEMPTS; attempt += 1) {
    const launched = await launchWebDriverProcess({
      executable: target.driverPath,
      timeoutMs: DRIVER_COMMAND_TIMEOUT_MS,
    });
    const provider = createWebDriverBrowserProvider({
      endpoint: launched.endpoint,
      browserName: target.browserName,
      capabilities: target.capabilities,
      timeoutMs: DRIVER_COMMAND_TIMEOUT_MS,
    });
    const runtime = createBrowserRuntime({
      provider,
      allowedOrigins: [fixture.origin, fixture.secondOrigin],
      actionTimeoutMs: RUNTIME_ACTION_TIMEOUT_MS,
    });
    try {
      const runner = await runtime.open();
      return { provider, launched, runner };
    } catch (error) {
      lastError = error;
      await provider.dispose();
      await launched.close();
      if (!(error instanceof Error) || !/timed out/.test(error.message)) throw error;
    }
  }
  throw lastError;
}

async function runDriverJourney(target: DriverJourney): Promise<void> {
  const fixture = await startFixture();
  let session: JourneySession;
  try {
    session = await openJourney(target, fixture);
  } catch (error) {
    await fixture.close();
    throw error;
  }
  const { provider, launched, runner } = session;
  try {
    const opened = await runner.observe();
    assert.equal(opened.observation.url, 'about:blank');
    const initial = await runner.act({ kind: 'navigate', url: `${fixture.origin}/` });
    assert.equal(initial.observation.url, `${fixture.origin}/`);
    assert.equal(initial.observation.title, 'WebDriver Fixture');
    assert.equal(requireNode(initial.observation.nodes, 'Home', 'heading').role, 'heading');
    const query = requireNode(initial.observation.nodes, 'Query', 'textbox');
    const increment = requireNode(initial.observation.nodes, 'Increment', 'button');

    const clicked = await runner.act({ kind: 'click', ref: increment.ref });
    assert.match(clicked.observation.text, /Count 1/);

    const typed = await runner.act({ kind: 'type', ref: query.ref, text: 'hello' });
    assert.equal(requireNode(typed.observation.nodes, 'Query', 'textbox').value, 'hello');

    const linked = await runner.act({
      kind: 'click',
      ref: requireNode(typed.observation.nodes, 'Open form', 'link').ref,
    });
    assert.equal(linked.observation.url, `${fixture.origin}/form`);
    assert.equal(linked.observation.title, 'Form');

    const search = requireNode(linked.observation.nodes, 'Search', 'textbox');
    const filled = await runner.act({ kind: 'type', ref: search.ref, text: 'world' });
    const sent = await runner.act({
      kind: 'click',
      ref: requireNode(filled.observation.nodes, 'Send', 'button').ref,
    });
    assert.equal(sent.observation.url, `${fixture.origin}/result?q=world`);
    assert.match(sent.observation.text, /query: world/);

    const backed = await runner.act({ kind: 'back' });
    assert.equal(backed.observation.url, `${fixture.origin}/form`);

    const tall = await runner.act({ kind: 'navigate', url: `${fixture.origin}/tall` });
    assert.equal(tall.observation.title, 'Tall');
    await runner.act({ kind: 'scroll', direction: 'down' });
    await runner.act({ kind: 'scroll', direction: 'up', amount: 200 });
    const shot = await runner.act({ kind: 'screenshot' });
    assert.equal(shot.screenshot?.mime, 'image/png');
    assert.equal((shot.screenshot?.width ?? 0) > 0, true);
    assert.equal((shot.screenshot?.height ?? 0) > 0, true);
    assert.equal(Buffer.from(shot.screenshot?.data ?? '', 'base64').length, shot.screenshot?.bytes);

    const tabOpened = await runner.act({ kind: 'tab', op: 'open', url: `${fixture.secondOrigin}/second` });
    assert.equal(tabOpened.observation.title, 'Second');
    const back0 = await runner.act({ kind: 'tab', op: 'switch', index: 0 });
    assert.equal(back0.observation.title, 'Tall');
    const closed = await runner.act({ kind: 'tab', op: 'close', index: 1 });
    assert.equal(closed.observation.title, 'Tall');

    assert.equal(runner.verifyTrace().ok, true);
    assert.equal(runner.stats().failures, 0);
    await runner.close();
  } finally {
    await provider.dispose();
    await launched.close();
    await fixture.close();
  }
}

test('real WebDriver E2E: a driver-launched Chrome (no CDP endpoint) runs the full action set', { timeout: JOURNEY_TEST_TIMEOUT_MS }, async (t) => {
  const browser = findBrowserExecutable();
  const driver = process.env.OPERON_WEBDRIVER_BIN ?? findWebDriverExecutable({ browser: 'chrome' });
  if (browser === null || driver === null) {
    t.skip('NOT RUN: no Chrome or chromedriver found; set OPERON_BROWSER_BIN and OPERON_WEBDRIVER_BIN');
    return;
  }
  await runDriverJourney({
    browserName: 'chrome',
    driverPath: driver,
    capabilities: {
      'goog:chromeOptions': {
        binary: browser,
        args: ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--window-size=1280,800'],
      },
    },
  });
});

test('real WebDriver E2E: a geckodriver-launched Firefox runs the full action set', { timeout: JOURNEY_TEST_TIMEOUT_MS }, async (t) => {
  const firefoxEnv: Readonly<Record<string, string | undefined>> = {
    ...process.env,
    OPERON_BROWSER_BIN: process.env.OPERON_FIREFOX_BIN,
    OPERON_WEBDRIVER_BIN: process.env.OPERON_GECKODRIVER_BIN,
  };
  const browser = findBrowserExecutable({ env: firefoxEnv, names: FIREFOX_BINARY_NAMES });
  const driver = findWebDriverExecutable({ browser: 'firefox', env: firefoxEnv });
  if (browser === null || driver === null) {
    t.skip('NOT RUN: no Firefox or geckodriver found; set OPERON_FIREFOX_BIN and OPERON_GECKODRIVER_BIN');
    return;
  }
  await runDriverJourney({
    browserName: 'firefox',
    driverPath: driver,
    capabilities: {
      'moz:firefoxOptions': {
        binary: browser,
        args: ['-headless'],
      },
    },
  });
});

test('real WebDriver E2E: an msedgedriver-launched Microsoft Edge runs the full action set', { timeout: JOURNEY_TEST_TIMEOUT_MS }, async (t) => {
  const edgeEnv: Readonly<Record<string, string | undefined>> = {
    ...process.env,
    OPERON_BROWSER_BIN: process.env.OPERON_EDGE_BIN,
    OPERON_WEBDRIVER_BIN: process.env.OPERON_MSEDGEDRIVER_BIN,
  };
  const browser = findBrowserExecutable({ env: edgeEnv, names: EDGE_BINARY_NAMES });
  const driver = findWebDriverExecutable({ browser: 'edge', env: edgeEnv });
  if (browser === null || driver === null) {
    t.skip('NOT RUN: no Microsoft Edge or msedgedriver found; set OPERON_EDGE_BIN and OPERON_MSEDGEDRIVER_BIN');
    return;
  }
  await runDriverJourney({
    browserName: 'MicrosoftEdge',
    driverPath: driver,
    capabilities: {
      'ms:edgeOptions': {
        binary: browser,
        // Shared-runner Edge cold starts can block in first-run/component
        // setup; disable the onboarding and update jobs so a session open
        // only waits for the browser process.
        args: [
          '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
          '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
          '--disable-component-update', '--disable-sync', '--disable-extensions',
          '--metrics-recording-only', '--window-size=1280,800',
        ],
      },
    },
  });
});
