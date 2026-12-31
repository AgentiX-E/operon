// Split-origin browser host end-to-end: the page is served by a static origin
// while the gateway and the node memory host listen on two further origins.
// A real browser enforces the same-origin policy on both API origins, so this
// test only passes when both HTTP adapters answer the preflight and name the
// page's exact origin — and fails closed when a listener has no policy.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
import { createNodeMemoryHost, createNodeServer, createNodeStorage } from '@agentix-e/operon-node';
import { launchBrowser } from '../../../scripts/test-support/browser.ts';

type GatewayLike = __gateway.Gateway;

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const pagePath = 'examples/browser-host/index.html';
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

interface StaticPage {
  readonly url: string;
  close(): Promise<void>;
}

/**
 * Serve the page and the built modules from one origin. The API origins are
 * read per request so the static origin can bind before the API listeners
 * name it in their allowlists.
 */
async function startPageOrigin(input: {
  readonly session: string;
  readonly api: { gatewayUrl: string; memoryUrl: string };
}): Promise<StaticPage> {
  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('GET only');
      return;
    }
    if (!pathname.startsWith('/packages/') && !pathname.startsWith('/examples/browser-host/')) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const file = resolve(repoRoot, pathname.slice(1));
    const underPackages = `${resolve(repoRoot) + sep}packages${sep}`;
    const underPage = `${resolve(repoRoot) + sep}examples${sep}browser-host${sep}`;
    if (!(file.startsWith(underPackages) || file.startsWith(underPage))
      || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    if (pathname === `/${pagePath}`) {
      const html = readFileSync(file, 'utf8')
        .replace('<meta name="operon-session" content="">', `<meta name="operon-session" content="${input.session}">`)
        .replace('<meta name="operon-gateway" content="">', `<meta name="operon-gateway" content="${input.api.gatewayUrl}">`)
        .replace('<meta name="operon-memory" content="">', `<meta name="operon-memory" content="${input.api.memoryUrl}">`);
      res.writeHead(200, { 'content-type': MIME['.html'] });
      res.end(html);
      return;
    }
    res.writeHead(200, { 'content-type': MIME[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  return new Promise<StaticPage>((settle, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      settle({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise<void>((done) => {
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}

/** Build one gateway whose delegate port records each call. */
function buildGateway(delegated: string[]): GatewayLike {
  const views = new __gateway.ViewRegistry();
  views.register({ viewId: 'run.state', project: () => ({ ok: true }) });
  const gateway = new __gateway.Gateway({
    views,
    bus: new __gateway.LinkageBus({ capacity: 8 }),
    agentDelegate: {
      delegate: (request: __gateway.AgentDelegateRequest) => {
        delegated.push(request.runId);
        const args = (request.effect.args ?? {}) as { a?: number; b?: number };
        return { ok: true, value: (args.a ?? 0) + (args.b ?? 0), authority: { position: 4, digest: 'server-4' } };
      },
    },
  });
  gateway.openSession('sess-page');
  return gateway;
}

test('split origins: a page on one origin reaches the gateway and the node memory host through CORS', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-browser-cross-'));
  const storage = createNodeStorage({ file: join(dir, 'journal.json') });
  let ticketCount = 0;
  const memoryHost = createNodeMemoryHost({
    storage, deviceId: 'dev-host', now: () => 1000, token: () => `t-${++ticketCount}`,
  });
  const api = { gatewayUrl: '', memoryUrl: '' };
  const page = await startPageOrigin({ session: 'sess-page', api });
  const delegated: string[] = [];
  const gateway = buildGateway(delegated);
  const node = createNodeServer({ storage, memory: memoryHost, cors: { origins: [page.url] } });
  const nodeAddress = await node.listen();
  const gatewayServer = __gateway.createGatewayServer({ gateway, cors: { origins: [page.url] } });
  const gatewayAddress = await gatewayServer.listen();
  api.gatewayUrl = gatewayAddress.url;
  api.memoryUrl = nodeAddress.url;
  const browser = await launchBrowser();
  try {
    await browser.navigate(`${page.url}/${pagePath}`);
    await browser.waitFor("document.getElementById('status')?.dataset.status === 'ready'");
    await browser.evaluate("document.getElementById('run').click()");
    await browser.waitFor("document.getElementById('status')?.dataset.status === 'completed'");
    const run = await browser.evaluate(`(() => ({
      status: document.getElementById('status').textContent,
      rows: [...document.querySelectorAll('#trace-body tr')].map((row) =>
        [...row.querySelectorAll('td')].map((cell) => cell.textContent)),
      alertHidden: document.getElementById('alert').hidden,
    }))()`) as { status: string; rows: string[][]; alertHidden: boolean };
    assert.equal(run.rows.length, 3);
    assert.equal(run.rows[1]![1], 'fork');
    assert.equal(run.rows[1]![3], '#4 server-4');
    assert.match(run.status, /1 delegated/);
    assert.equal(run.alertHidden, true);
    assert.deepEqual(delegated, ['browser-host']);

    // Remember forwards a shared proposal to the node origin (cross-origin POST).
    await browser.evaluate(
      "document.getElementById('note').value = 'alpha cross note'; document.getElementById('remember').click()",
    );
    await browser.waitFor("document.getElementById('memory-status')?.dataset.state === 'stored'");

    // Recall takes a node ticket and merges the local store with the host items.
    await browser.evaluate(
      "document.getElementById('query').value = 'alpha'; document.getElementById('recall').click()",
    );
    await browser.waitFor("document.getElementById('memory-status')?.dataset.state === 'recalled'");
    const recall = await browser.evaluate(`(() => ({
      status: document.getElementById('memory-status').textContent,
      items: [...document.querySelectorAll('#memory-items li')].map((item) => ({
        origin: item.dataset.origin, text: item.textContent })),
    }))()`) as { status: string; items: Array<{ origin: string; text: string }> };
    assert.ok(recall.items.some((item) => item.text === 'alpha cross note' && item.origin === 'local'));
    assert.match(recall.status, /local merged/);
    assert.equal(ticketCount, 1);
  } finally {
    await browser.close();
    await page.close();
    await gatewayServer.closeNow();
    await node.close();
  }
});

test('split origins: a listener with no CORS policy refuses the browser before the delegate route runs', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-browser-cross-off-'));
  const storage = createNodeStorage({ file: join(dir, 'journal.json') });
  const memoryHost = createNodeMemoryHost({ storage, deviceId: 'dev-host', now: () => 1000, token: () => 't-1' });
  const api = { gatewayUrl: '', memoryUrl: '' };
  const page = await startPageOrigin({ session: 'sess-page', api });
  const node = createNodeServer({ storage, memory: memoryHost, cors: { origins: [page.url] } });
  const nodeAddress = await node.listen();
  const delegated: string[] = [];
  // Deliberately no cors option: the adapter emits no CORS header at all.
  const gateway = buildGateway(delegated);
  const gatewayServer = __gateway.createGatewayServer({ gateway });
  const gatewayAddress = await gatewayServer.listen();
  api.gatewayUrl = gatewayAddress.url;
  api.memoryUrl = nodeAddress.url;
  const browser = await launchBrowser();
  try {
    await browser.navigate(`${page.url}/${pagePath}`);
    await browser.waitFor("document.getElementById('status')?.dataset.status === 'ready'");
    await browser.evaluate("document.getElementById('run').click()");
    await browser.waitFor("document.getElementById('status')?.dataset.status === 'failed'");
    const refused = await browser.evaluate(`(() => ({
      status: document.getElementById('status').textContent,
      code: document.getElementById('alert').dataset.error,
    }))()`) as { status: string; code: string };
    assert.equal(refused.status, 'failed — E_BROWSER_AGENT_TRANSPORT');
    assert.equal(refused.code, 'E_BROWSER_AGENT_TRANSPORT');
    assert.deepEqual(delegated, [], 'the browser blocked the request before the delegate port ran');
  } finally {
    await browser.close();
    await page.close();
    await gatewayServer.closeNow();
    await node.close();
  }
});
