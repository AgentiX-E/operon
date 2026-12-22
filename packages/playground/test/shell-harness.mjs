// Shared harness for the shell end-to-end tests: a real HTTP server over a
// real socket, the shell sources served from the repository, and a readable
// projection of Chromium's accessibility tree.

import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeStream } from '../../gateway/dist/index.js';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const shellIndex = 'packages/playground/shell/index.html';
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(predicate, { timeout = 10000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(interval);
  }
  throw new Error('timed out waiting for condition');
}

/** A readable view of Chromium's accessibility tree: role, name and states. */
export function normalizeAx(nodes) {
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
export function startShellServer({ gateway, bootSession }) {
  const requests = [];
  let blocked = false;
  let blockedCount = 0;
  const server = createServer(async (req, res) => {
    if (blocked) {
      blockedCount += 1;
      req.socket.destroy();
      return;
    }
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
        setBlocked: (value) => { blocked = Boolean(value); },
        blockedRequests: () => blockedCount,
        close: () => new Promise((done) => {
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}

