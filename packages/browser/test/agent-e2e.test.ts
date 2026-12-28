// Real Chrome E2E for the browser-side agent runtime.
//
// The page is served over real HTTP, loaded by an ordinary Chrome started
// with `--headless=new --dump-dom` and no remote debugging port at all: no
// CDP session exists. The page itself imports the built browser runtime, runs
// a local step plus a gateway-delegated step, exercises browser-local memory
// over localStorage and reports the result in the DOM that Chrome dumps.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowserExecutable } from '../dist/page-control.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const MIME: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8' };

const page = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Operon browser agent</title>
  <script type="importmap">
    {"imports": {"@agentix-e/operon-agent": "/packages/agent/dist/index.js", "@agentix-e/operon-specs": "/packages/specs/dist/index.js", "@agentix-e/operon-oak": "/packages/oak/dist/index.js"}}
  </script>
</head>
<body>
  <pre id="out">pending</pre>
  <script type="module">
    import { createBrowserAgentRuntime, createWebStorageStore } from '/packages/browser/dist/index.js';
    const out = document.getElementById('out');
    try {
      const program = {
        dsl: 'browser-e2e',
        digest: 'browser-e2e-1',
        instructions: [
          { pc: 0, id: 's0', kind: 'set', value: 'local' },
          { pc: 1, id: 's1', kind: 'call', tool: 'add', args: { a: 1, b: 2 } },
        ],
      };
      const runtime = createBrowserAgentRuntime({
        runId: 'browser-e2e-run',
        program,
        transport: { endpoint: location.origin + '/delegate', session: 'sess-e2e' },
        memory: { store: createWebStorageStore(window.localStorage, 'e2e'), deviceId: 'dev-e2e', owner: 'owner-e2e' },
      });
      const outcome = await runtime.run();
      const before = await runtime.recall({ query: 'alpha', ticket: { schema: 'operon.memory.ticket/1', token: 't1' } });
      await runtime.propose({ text: 'alpha browser note' });
      const after = await runtime.recall({ query: 'alpha', ticket: { schema: 'operon.memory.ticket/1', token: 't2' } });
      out.textContent = [
        'status=' + outcome.status,
        'journal=' + outcome.journal.position + ':' + outcome.journal.digest,
        'delegated=' + outcome.counts.delegated,
        'step=' + JSON.stringify(outcome.state.values['step.1']),
        'hasMemory=' + runtime.hasMemory,
        'before=' + (before && before.ok ? before.counts.total : -1),
        'after=' + (after && after.ok ? after.items.map((item) => item.text).join(',') : 'none'),
      ].join('|');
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

test('real Chrome without CDP runs the browser agent runtime, delegates and recalls local memory', { timeout: 60000 }, async (t) => {
  const executable = findBrowserExecutable();
  if (executable === null) {
    t.skip('NOT RUN: no Chromium or Chrome executable found; set OPERON_BROWSER_BIN');
    return;
  }
  const delegated: Array<{ session: string | undefined; runId: string | undefined }> = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': MIME['.html'] });
      res.end(page);
      return;
    }
    if (url.pathname === '/delegate') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { runId?: string };
        delegated.push({ session: req.headers['x-operon-session'] as string | undefined, runId: body.runId });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: { sum: 3 }, authority: { position: 5, digest: 'srv-5' } }));
      });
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
  const dir = mkdtempSync(join(tmpdir(), 'operon-browser-agent-e2e-'));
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
    assert.match(out, /status=completed/);
    assert.match(out, /journal=5:srv-5/);
    assert.match(out, /delegated=1/);
    assert.match(out, /step=\{"sum":3\}/);
    assert.match(out, /hasMemory=true/);
    assert.match(out, /before=0/);
    assert.match(out, /after=alpha browser note/);
    assert.deepEqual(delegated, [{ session: 'sess-e2e', runId: 'browser-e2e-run' }]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
