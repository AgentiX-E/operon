// Browser host page end-to-end: the reference page in examples/browser-host is
// an Operon host that runs the agent loop inside a real browser tab — no CDP
// session for the runtime itself — and reaches its host through the network.
//
// One HTTP origin serves the page and the package builds, routes /gateway/*
// through the real gateway (including the asynchronous delegate route) and
// proxies /node/* to a real node listener with a journal-backed memory host.
// The page is driven in headless Chromium: the clicks, the DOM, the fetch
// calls and the localStorage store are the browser's own.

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
import { MEMORY_PROVIDER_CONTRACT, MEMORY_SCHEMA_VERSIONS } from '@agentix-e/operon-specs';
import { launchBrowser } from '../../../scripts/test-support/browser.ts';

const { Gateway, ViewRegistry, LinkageBus } = __gateway;
type GatewayLike = __gateway.Gateway;

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const pageRoot = resolve(repoRoot, 'examples', 'browser-host') + sep;
const pagePath = 'examples/browser-host/index.html';
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

interface PageServer {
  readonly url: string;
  readonly requests: string[];
  close(): Promise<void>;
}

const readBody = async (req: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * Serve the page, the package builds, the gateway routes and a reverse proxy to
 * the node listener. The page talks to one origin, the shape a host serves in
 * production; every hop inside it is a real HTTP request.
 */
async function startPageServer(input: {
  readonly gateway: GatewayLike;
  readonly nodeUrl: string;
  readonly session: string;
}): Promise<PageServer> {
  const requests: string[] = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    requests.push(`${req.method ?? 'GET'} ${pathname}`);
    if (pathname.startsWith('/gateway/')) {
      const raw = await readBody(req);
      let body: unknown = null;
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          sendJson(res, 400, { code: 'E_PAGE_HARNESS_JSON' });
          return;
        }
      }
      const answer = await input.gateway.handleAsync({
        method: req.method,
        path: pathname,
        headers: req.headers as Record<string, string | undefined>,
        body,
      });
      res.writeHead(answer.status, { 'content-type': 'application/json', ...(answer.headers ?? {}) });
      res.end(JSON.stringify(answer.body));
      return;
    }
    if (pathname.startsWith('/node/')) {
      const body = await readBody(req);
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers[name] = value;
      }
      headers['content-length'] = String(body.length);
      const forwarded = pathname === '/node/memory/propose'
        ? '/node/memory/propose'
        : pathname === '/node/memory/recall'
          ? '/node/memory/recall'
          : pathname === '/node/memory/tickets'
            ? '/node/memory/tickets'
            : null;
      if (forwarded === null) {
        sendJson(res, 400, { code: 'E_PAGE_HARNESS_PROXY_TARGET' });
        return;
      }
      const target = new URL(`${input.nodeUrl.replace(/\/$/, '')}${forwarded}`);
      const answer = await new Promise<{ status: number; text: string }>((settle, reject) => {
        const forward = http.request(target, { method: req.method, headers }, (reply) => {
          const chunks: Buffer[] = [];
          reply.on('data', (chunk: Buffer) => chunks.push(chunk));
          reply.on('end', () => settle({
            status: reply.statusCode ?? 502,
            text: Buffer.concat(chunks).toString('utf8'),
          }));
        });
        forward.on('error', reject);
        forward.end(body);
      });
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(answer.text);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      res.end('GET only');
      return;
    }
    const allowed = pathname.startsWith('/packages/') || pathname.startsWith('/examples/browser-host/');
    const file = resolve(repoRoot, pathname.slice(1));
    const underPackages = `${resolve(repoRoot) + sep}packages${sep}`;
    if (!allowed || !(file.startsWith(underPackages) || file.startsWith(pageRoot))
      || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    if (pathname === `/${pagePath}`) {
      const html = readFileSync(file, 'utf8')
        .replace('<meta name="operon-session" content="">', `<meta name="operon-session" content="${input.session}">`);
      res.writeHead(200, { 'content-type': MIME['.html'] });
      res.end(html);
      return;
    }
    res.writeHead(200, { 'content-type': MIME[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
  return new Promise<PageServer>((settle, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      settle({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise<void>((done) => {
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}

const proposeRow = (id: string | null, text: string): Record<string, unknown> => ({
  contract: MEMORY_PROVIDER_CONTRACT,
  schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
  entry: { id, text },
  owner: null,
  deviceId: null,
  context: null,
});

test('the browser host page runs the loop in a real tab, delegates through the gateway and keeps dual-end memory', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-browser-page-'));
  const storage = createNodeStorage({ file: join(dir, 'journal.json') });
  let ticketCount = 0;
  const memoryHost = createNodeMemoryHost({
    storage, deviceId: 'dev-host', now: () => 1000, token: () => `t-${++ticketCount}`,
  });
  const node = createNodeServer({ storage, memory: memoryHost });
  const nodeAddress = await node.listen();

  const delegated: Array<{ runId: string; effect: Record<string, unknown> }> = [];
  const views = new ViewRegistry();
  views.register({ viewId: 'run.state', project: () => ({ ok: true }) });
  const gateway = new Gateway({
    views,
    bus: new LinkageBus({ capacity: 8 }),
    agentDelegate: {
      delegate: (request: __gateway.AgentDelegateRequest) => {
        delegated.push({ runId: request.runId, effect: request.effect as Record<string, unknown> });
        const args = (request.effect.args ?? {}) as { a?: number; b?: number };
        return {
          ok: true,
          value: (args.a ?? 0) + (args.b ?? 0),
          authority: { position: 4, digest: 'server-4' },
        };
      },
    },
  });
  gateway.openSession('sess-page');

  // A note already on the far side so the recall has to merge both ends.
  const seeded = await fetch(`${nodeAddress.url}/node/memory/propose`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-operon-session': 'sess-page' },
    body: JSON.stringify(proposeRow('srv-1', 'alpha server note')),
  });
  assert.equal(seeded.status, 200);

  const page = await startPageServer({ gateway, nodeUrl: nodeAddress.url, session: 'sess-page' });
  const browser = await launchBrowser();
  try {
    await browser.navigate(`${page.url}/${pagePath}`);
    await browser.waitFor("document.getElementById('status')?.dataset.status === 'ready'");

    // One click runs the program: local steps plus a forked remote branch.
    await browser.evaluate("document.getElementById('run').click()");
    await browser.waitFor("document.getElementById('status')?.dataset.status === 'completed'");
    const run = await browser.evaluate(`(() => {
      const rows = [...document.querySelectorAll('#trace-body tr')].map((row) =>
        [...row.querySelectorAll('td')].map((cell) => cell.textContent));
      return {
        status: document.getElementById('status').textContent,
        rows,
        alertHidden: document.getElementById('alert').hidden,
      };
    })()`) as { status: string; rows: string[][]; alertHidden: boolean };
    assert.equal(run.rows.length, 3);
    assert.deepEqual(run.rows.map((row) => row[0]), ['0', '1', '2']);
    assert.equal(run.rows[1]![1], 'fork');
    assert.equal(run.rows[1]![3], '#4 server-4');
    assert.match(run.status, /1 delegated/);
    assert.match(run.status, /journal at position 5/);
    assert.equal(run.alertHidden, true);
    assert.equal(delegated.length, 1);
    assert.equal(delegated[0]!.runId, 'browser-host');
    assert.equal(delegated[0]!.effect.tool, 'add');

    // Remember writes the near store and forwards the shared proposal to the host.
    await browser.evaluate("document.getElementById('note').value = 'alpha browser note'; document.getElementById('remember').click()");
    await browser.waitFor("document.getElementById('memory-status')?.dataset.state === 'stored'");
    const remembered = await browser.evaluate("document.getElementById('memory-status').textContent") as string;
    assert.match(remembered, /stored — id /);
    const stored = await fetch(`${nodeAddress.url}/node/memory/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-operon-session': 'sess-page' },
      body: JSON.stringify({
        contract: MEMORY_PROVIDER_CONTRACT,
        schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
        scope: 'remote',
        query: 'alpha',
        limit: 10,
        ticket: null,
        owner: null,
        deviceId: null,
        context: null,
      }),
    });
    const far = await stored.json() as { items: Array<{ text: string }> };
    assert.ok(far.items.some((item) => item.text === 'alpha browser note'), 'the shared proposal reached the host');

    // Recall takes a host ticket and merges the device store with the host memory.
    await browser.evaluate("document.getElementById('query').value = 'alpha'; document.getElementById('recall').click()");
    await browser.waitFor("document.getElementById('memory-status')?.dataset.state === 'recalled'");
    const recall = await browser.evaluate(`(() => ({
      status: document.getElementById('memory-status').textContent,
      items: [...document.querySelectorAll('#memory-items li')].map((item) => ({
        origin: item.dataset.origin, text: item.textContent })),
    }))()`) as { status: string; items: Array<{ origin: string; text: string }> };
    assert.ok(recall.items.some((item) => item.text === 'alpha server note' && item.origin === 'remote'));
    assert.ok(recall.items.some((item) => item.text === 'alpha browser note' && item.origin === 'local'));
    assert.match(recall.status, /local merged/);
    assert.equal(ticketCount, 1);
  } finally {
    await browser.close();
    await page.close();
    await node.close();
  }
});

test('a browser host page with an unknown session fails closed with a named code and never reaches the host memory', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-browser-page-refused-'));
  const storage = createNodeStorage({ file: join(dir, 'journal.json') });
  const memoryHost = createNodeMemoryHost({ storage, deviceId: 'dev-host', now: () => 1000, token: () => 't-1' });
  const node = createNodeServer({ storage, memory: memoryHost });
  const nodeAddress = await node.listen();

  const views = new ViewRegistry();
  views.register({ viewId: 'run.state', project: () => ({ ok: true }) });
  const gateway = new Gateway({
    views,
    bus: new LinkageBus({ capacity: 8 }),
    agentDelegate: { delegate: () => ({ ok: true, value: 1, authority: { position: 1, digest: 'd' } }) },
  });
  gateway.openSession('sess-page');

  const page = await startPageServer({ gateway, nodeUrl: nodeAddress.url, session: 'sess-unknown' });
  const browser = await launchBrowser();
  try {
    await browser.navigate(`${page.url}/${pagePath}`);
    await browser.waitFor("document.getElementById('status')?.dataset.status === 'ready'");
    await browser.evaluate("document.getElementById('run').click()");
    await browser.waitFor("document.getElementById('status')?.dataset.status === 'failed'");
    const refused = await browser.evaluate(`(() => ({
      status: document.getElementById('status').textContent,
      code: document.getElementById('alert').dataset.error,
      rows: [...document.querySelectorAll('#trace-body tr')].map((row) => row.querySelector('td')?.textContent),
    }))()`) as { status: string; code: string; rows: Array<string | null> };
    // The local step before the fork committed and is traced; the delegated
    // branch failed closed, so the run ends without an authority receipt.
    assert.deepEqual(refused.rows, ['0']);
    assert.equal(refused.status, 'failed — E_BROWSER_AGENT_TRANSPORT');
    assert.equal(refused.code, 'E_BROWSER_AGENT_TRANSPORT');
    assert.equal(page.requests.some((line) => line === 'POST /gateway/agent/delegate'), true);
    assert.equal(page.requests.some((line) => line.startsWith('POST /node/')), false,
      'the page never asks the host for memory before its run is admitted');
  } finally {
    await browser.close();
    await page.close();
    await node.close();
  }
});
