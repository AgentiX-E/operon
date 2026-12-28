// Real Chrome E2E for the dual memory: browser installs a near store in
// localStorage and a far port over real HTTP; the same-origin `/node/*`
// proxy forwards to a real `createNodeServer` with a journal-backed memory
// host. The page proposes a shared note (near store + same id on the far
// side), proposes a server-only note directly, redeems a server ticket and
// recalls one merged envelope carrying both origins.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http, { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowserExecutable } from '../dist/page-control.js';
import { createNodeMemoryHost, createNodeServer, createNodeStorage } from '../../node/dist/index.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const MIME: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8' };

const page = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Operon dual memory</title>
  <script type="importmap">
    {"imports": {"@agentix-e/operon-agent": "/packages/agent/dist/index.js", "@agentix-e/operon-specs": "/packages/specs/dist/index.js", "@agentix-e/operon-oak": "/packages/oak/dist/index.js"}}
  </script>
</head>
<body>
  <pre id="out">pending</pre>
  <script type="module">
    import { createBrowserAgentRuntime, createWebStorageStore, createHttpMemoryRemote } from '/packages/browser/dist/index.js';
    const out = document.getElementById('out');
    try {
      const remote = createHttpMemoryRemote({ baseUrl: location.origin, session: 'sess-e2e' });
      const runtime = createBrowserAgentRuntime({
        runId: 'memory-e2e-run',
        program: { dsl: 'memory-e2e', digest: 'memory-e2e-1', instructions: [] },
        transport: { endpoint: location.origin + '/delegate', session: 'sess-e2e' },
        memory: {
          store: createWebStorageStore(window.localStorage, 'e2e'),
          deviceId: 'dev-e2e', owner: 'owner-e2e', remote, share: true,
        },
      });
      const proposed = await runtime.propose({ text: 'alpha shared browser note' });
      const srv = await remote.propose({
        contract: 'operon.memory.provider',
        schema: 'operon.memory.request/1',
        entry: { id: 'srv-1', text: 'alpha server note' },
        owner: 'owner-e2e', deviceId: 'dev-e2e', context: null,
      });
      const issued = await fetch(location.origin + '/node/memory/tickets', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operon-session': 'sess-e2e' },
        body: JSON.stringify({ query: 'alpha' }),
      });
      const ticket = (await issued.json()).ticket;
      const recalled = await runtime.recall({ query: 'alpha', ticket });
      out.textContent = [
        'proposed=' + proposed.admitted + ':' + proposed.reason,
        'server=' + srv.admitted + ':' + srv.id,
        'recalled=' + (recalled.ok ? 'ok' : 'degraded'),
        'local=' + (recalled.ok ? recalled.local.status : '-'),
        'items=' + (recalled.ok ? recalled.items.map((item) => item.origin + ':' + item.text).join('|') : ''),
        'counts=' + (recalled.ok ? JSON.stringify(recalled.counts) : ''),
      ].join(';');
    } catch (error) {
      out.textContent = 'error=' + (error && error.message ? error.message : String(error));
    }
  </script>
</body>
</html>`;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('real Chrome merges browser-local and node journal memory over real HTTP', { timeout: 60000 }, async (t) => {
  const executable = findBrowserExecutable();
  if (executable === null) {
    t.skip('NOT RUN: no Chromium or Chrome executable found; set OPERON_BROWSER_BIN');
    return;
  }
  const storage = createNodeStorage();
  const memory = createNodeMemoryHost({ storage, deviceId: 'dev-e2e', owner: 'owner-e2e', token: () => 't-e2e' });
  const nodeServer = createNodeServer({ storage, memory });
  const nodeAddress = await nodeServer.listen();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/node/')) {
      const upstream = http.request(`${nodeAddress.url}${req.url}`, {
        method: req.method, headers: req.headers,
      }, (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      });
      upstream.on('error', () => {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end('{}');
      });
      req.pipe(upstream);
      return;
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': MIME['.html'] });
      res.end(page);
      return;
    }
    const file = url.pathname.startsWith('/packages/') ? join(repoRoot, url.pathname) : '';
    try {
      if (file !== '' && statSync(file).isFile()) {
        res.writeHead(200, { 'content-type': MIME[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream' });
        res.end(readFileSync(file));
        return;
      }
    } catch {
      // fall through to 404
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  const dir = mkdtempSync(join(tmpdir(), 'operon-browser-memory-e2e-'));
  try {
    const origin = await listen(server);
    const dump = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(executable, [
        '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
        `--user-data-dir=${dir}`, '--dump-dom', '--virtual-time-budget=10000', `${origin}/`,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('chrome --dump-dom timed out'));
      }, 45000);
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    assert.equal(dump.code, 0, dump.stderr);
    const out = dump.stdout;
    assert.match(out, /proposed=true:stored/);
    assert.match(out, /server=true:srv-1/);
    assert.match(out, /recalled=ok/);
    assert.match(out, /local=merged/);
    assert.match(out, /items=local:alpha shared browser note\|remote:alpha server note/);
    assert.match(out, /counts=\{"local":1,"remote":1,"total":2,"unusable":0,"duplicates":1,"truncated":0\}/);
  } finally {
    await nodeServer.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
