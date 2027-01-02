// L5 browser-tab story E2E: one real Chrome tab, no CDP endpoint.
//
// Story: an ordinary Chrome tab (started with `--headless=new --dump-dom` and
// no remote debugging port) loads a page served over real HTTP, runs the
// browser-side agent runtime against a live DOM, and reports a single line of
// story facts into the DOM. The story covers: 18 perception ticks over a real
// DOM with 14 emitting ticks and 4 suppressed quiet ticks; a vision provider
// that fails and degrades closed while text perception keeps working; two
// session turns in one session plus isolation of a second session; and local
// memory recall after a proposal.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowserExecutable } from '@agentix-e/operon-browser/page-control';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const MIME: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8' };

const page = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Operon tab story</title>
  <script type="importmap">
    {"imports": {"@agentix-e/operon-runtime/browser": "/packages/runtime/dist/browser.js", "@agentix-e/operon-specs": "/packages/specs/dist/index.js"}}
  </script>
</head>
<body>
  <div id="app">
    <div id="text"><p>deploy queued</p></div>
    <input id="query" name="query" value="">
  </div>
  <pre id="out">pending</pre>
  <script type="module">
    import { createBrowserAgentRuntime, createWebStorageStore } from '/packages/browser/dist/index.js';
    const out = document.getElementById('out');
    const app = document.getElementById('app');
    const textRoot = document.getElementById('text');
    const lines = () => [...textRoot.querySelectorAll('p')].map((node) => node.textContent || '');
    const addLine = (value) => {
      const p = document.createElement('p');
      p.textContent = value;
      textRoot.appendChild(p);
    };
    const observation = () => ({
      url: () => location.href,
      title: () => document.title,
      text: () => lines().join('\\n'),
      lines: () => lines(),
      controls: () => [...app.querySelectorAll('input,select')].map((node) => ({
        ref: node.id, name: node.getAttribute('name') || node.id, value: node.value, disabled: node.disabled,
      })),
      nodeCount: () => app.querySelectorAll('*').length,
      htmlBytes: () => document.documentElement.outerHTML.length,
    });
    try {
      const runtime = createBrowserAgentRuntime({
        runId: 'tab-story-run',
        delegate: async () => ({ ok: true, value: { answer: 1 } }),
        memory: { store: createWebStorageStore(window.localStorage, 'tab-story'), deviceId: 'dev-tab', owner: 'owner-tab' },
        session: { id: 'tab-session-a', recallScope: 'session' },
        vision: {
          enabled: true,
          provider: {
            id: 'tab-vision', kind: 'custom', capabilities: ['caption'],
            annotate: () => { throw new Error('vision backend offline'); },
          },
        },
        proactive: { enabled: true },
      });
      const emitted = [];
      let suppressed = 0;
      for (let tick = 0; tick < 18; tick += 1) {
        if (tick === 1) addLine('deploy running');
        if (tick === 3) addLine('deploy finished');
        if (tick === 4) document.getElementById('query').value = 'alpha';
        if (tick === 6) textRoot.querySelector('p').textContent = 'deploy queued again';
        if (tick === 7) textRoot.querySelector('p').remove();
        if (tick === 8) {
          const select = document.createElement('select');
          select.id = 'env';
          select.setAttribute('name', 'env');
          select.innerHTML = '<option value="staging">staging</option><option value="prod">prod</option>';
          app.appendChild(select);
        }
        if (tick === 10) addLine('alpha added');
        if (tick === 11) addLine('beta added');
        if (tick === 12) document.getElementById('query').value = 'beta';
        if (tick === 14) addLine('gamma added');
        if (tick === 15) textRoot.querySelector('p').remove();
        if (tick === 16) document.getElementById('query').disabled = true;
        if (tick === 17) addLine('delta added');
        const envelope = runtime.perceive({ observation: observation() });
        if (envelope === null) suppressed += 1;
        else emitted.push(envelope.tick);
      }
      const vision = await runtime.annotateImage({ kind: 'image', source: { url: 'https://example.test/shot.png' } });
      addLine('after vision degrade');
      const afterDegrade = runtime.perceive({ observation: observation() });
      const ledger = runtime.session.ledger;
      const turnOne = ledger.append({ sessionId: 'tab-session-a', role: 'user', text: 'first turn alpha' });
      const turnTwo = ledger.append({ sessionId: 'tab-session-a', role: 'assistant', text: 'first reply alpha' });
      const contextA = ledger.recallContext({ sessionId: 'tab-session-a', scope: 'session' });
      const contextB = ledger.recallContext({ sessionId: 'tab-session-b', scope: 'session' });
      const before = await runtime.recall({ query: 'alpha', ticket: { schema: 'operon.memory.ticket/1', token: 't1' } });
      await runtime.propose({ text: 'alpha tab note' });
      const after = await runtime.recall({ query: 'alpha', ticket: { schema: 'operon.memory.ticket/1', token: 't2' } });
      out.textContent = [
        'emitted=' + emitted.length,
        'suppressed=' + suppressed,
        'ticks=' + emitted.join(','),
        'vision=' + vision.status + ':' + String(vision.annotation === null),
        'census=' + JSON.stringify(runtime.vision.census()),
        'afterDegrade=' + (afterDegrade === null ? 'null' : 'tick:' + afterDegrade.tick),
        'turns=' + ledger.turns('tab-session-a').length + ':' + turnOne.ordinal + ',' + turnTwo.ordinal,
        'contextA=' + contextA.sessionId + ':' + contextA.beforeTurn,
        'contextB=' + contextB.sessionId + ':' + contextB.beforeTurn + ':' + ledger.turns('tab-session-b').length,
        'recall=' + (before && before.ok ? before.counts.total : -1) + '>' + (after && after.ok ? after.items.map((item) => item.text).join(',') : 'none'),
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

test('one real Chrome tab without CDP runs an 18-tick perception story, vision degradation, two session turns and memory recall', { timeout: 90000 }, async (t) => {
  const executable = findBrowserExecutable();
  if (executable === null) {
    t.skip('NOT RUN: no Chromium or Chrome executable found; set OPERON_BROWSER_BIN');
    return;
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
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
  const dir = mkdtempSync(join(tmpdir(), 'operon-browser-tab-e2e-'));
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
      }, 60000);
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    assert.equal(dump.code, 0, dump.stderr);
    const out = dump.stdout;
    assert.match(out, /emitted=14\b/);
    assert.match(out, /suppressed=4\b/);
    assert.match(out, /ticks=0,1,3,4,6,7,8,10,11,12,14,15,16,17\b/);
    assert.match(out, /vision=degraded:true/);
    assert.match(out, /"degraded":1/);
    assert.match(out, /afterDegrade=tick:18/);
    assert.match(out, /turns=2:0,1/);
    assert.match(out, /contextA=tab-session-a:2/);
    assert.match(out, /contextB=tab-session-b:0:0/);
    assert.match(out, /recall=0(?:&gt;|>)alpha tab note/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
