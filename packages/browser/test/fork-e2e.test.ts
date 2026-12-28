// Real Chrome E2E for bifurcated execution: one `fork` step runs a local
// branch inside the browser and two remote branches delegated over real HTTP
// to a real node journal host, while the combined dual memory (browser Web
// Storage near store plus the node journal far store) is recalled at the same
// time; the aggregate is recorded on the fork trace and the server journal
// stays the sole authority.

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
import type { Position } from '@agentix-e/operon-specs';
import {
  createNodeAgentDelegate, createNodeMemoryHost, createNodeServer, createNodeStorage,
} from '../../node/dist/index.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const MIME: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8' };

const page = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Operon fork E2E</title>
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
      const proposed = await createBrowserAgentRuntime({
        runId: 'probe',
        program: { dsl: 'probe', digest: 'probe-1', instructions: [] },
        transport: { endpoint: location.origin + '/node/agent/delegate', session: 'sess-e2e' },
        memory: {
          store: createWebStorageStore(window.localStorage, 'fork-e2e'),
          deviceId: 'dev-e2e', owner: 'owner-e2e', remote, share: true,
        },
      }).propose({ text: 'alpha shared browser note' });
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
      const events = [];
      const runtime = createBrowserAgentRuntime({
        runId: 'fork-e2e-run',
        onEvent: (event) => {
          events.push((event.namespace ? event.namespace.join('/') + ':' : '') + event.type);
        },
        program: {
          dsl: 'fork-e2e', digest: 'fork-e2e-1',
          instructions: [
            { pc: 0, id: 's0', kind: 'set', value: { seed: 1 } },
            {
              pc: 1, id: 's1', kind: 'fork', mode: 'parallel',
              branches: [
                {
                  id: 'local-note', side: 'local',
                  steps: [
                    { kind: 'set', id: 'local-value', value: 'alpha local' },
                    { kind: 'emit', event: 'browser.local', args: { side: 'local' } },
                    {
                      kind: 'fork', mode: 'serial',
                      branches: [
                        { id: 'nested-remote', side: 'remote', effect: { type: 'tool', tool: 'inner', args: { k: 1 } } },
                        { id: 'nested-local', side: 'local', steps: [{ kind: 'set', id: 'nested-value', value: 'nested' }] },
                      ],
                    },
                  ],
                },
                { id: 'remote-tool', side: 'remote', effect: { type: 'tool', tool: 'lookup', args: { q: 'alpha' } } },
                { id: 'remote-run', side: 'remote', effect: { type: 'run', command: ['echo', 'alpha'] } },
              ],
              memory: { query: 'alpha', ticket },
            },
          ],
        },
        transport: { endpoint: location.origin + '/node/agent/delegate', session: 'sess-e2e' },
        memory: {
          store: createWebStorageStore(window.localStorage, 'fork-e2e'),
          deviceId: 'dev-e2e', owner: 'owner-e2e', remote, share: true,
        },
      });
      const result = await runtime.run();
      const entry = result.trace.find((item) => item.route === 'fork');
      const aggregate = entry ? entry.value : null;
      out.textContent = [
        'proposed=' + proposed.admitted,
        'server=' + srv.id,
        'status=' + result.status,
        'code=' + result.code,
        'delegated=' + result.counts.delegated,
        'steps=' + result.state.steps,
        'journal=' + result.journal.position,
        'trace=' + result.trace.length,
        'branches=' + (aggregate ? aggregate.branches.map((branch) => branch.id + ':' + branch.side + ':' + JSON.stringify(branch.value)).join('|') : ''),
        'memory=' + (aggregate ? JSON.stringify(aggregate.memory) : 'none'),
        'events=' + events.length + '|' + events.join(','),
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

test('real Chrome runs a bilateral fork with combined dual memory over real HTTP', { timeout: 60000 }, async (t) => {
  const executable = findBrowserExecutable();
  if (executable === null) {
    t.skip('NOT RUN: no Chromium or Chrome executable found; set OPERON_BROWSER_BIN');
    return;
  }
  const storage = createNodeStorage();
  const memory = createNodeMemoryHost({ storage, deviceId: 'dev-e2e', owner: 'owner-e2e', token: () => 't-e2e' });
  const executions: string[] = [];
  const agentDelegate = createNodeAgentDelegate({
    storage,
    execute: (request) => {
      const effect = request.effect;
      const branch = String((request.step as Record<string, unknown>).branch);
      executions.push(branch);
      return effect.type === 'tool'
        ? { ok: true, value: { from: 'tool', branch, args: effect.args ?? null } }
        : { ok: true, value: { from: 'run', branch, command: effect.command ?? [] } };
    },
  });
  const nodeServer = createNodeServer({ storage, memory, agentDelegate });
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
  const dir = mkdtempSync(join(tmpdir(), 'operon-browser-fork-e2e-'));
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
    assert.match(out, /proposed=true;server=srv-1;status=completed;code=null;delegated=3;steps=6;journal=[1-9]\d*;trace=2/);
    assert.match(out, /local-note:local:.*"local-value":"alpha local".*"nested-value":"nested"/);
    assert.match(out, /"branch":"nested-remote","args":\{"k":1\}/);
    assert.match(out, /remote-tool:remote:\{"from":"tool","branch":"remote-tool","args":\{"q":"alpha"\}\}/);
    assert.match(out, /remote-run:remote:\{"from":"run","branch":"remote-run","command":\["echo","alpha"\]\}/);
    assert.match(out, /memory=\{"ok":true,"schema":"operon\.memory\.envelope\/1","query":"alpha","items":\[\{"id":"[^"]+","text":"alpha shared browser note","origin":"local"/);
    assert.match(out, /"counts":\{"local":1,"remote":1,"total":2,"unusable":0,"duplicates":1,"truncated":0\}/);
    assert.match(out, /events=15\|/);
    assert.match(out, /local-note:RUN_STARTED/);
    assert.match(out, /local-note:STATE_SNAPSHOT/);
    assert.match(out, /remote-tool:RUN_STARTED/);
    assert.match(out, /remote-run:RUN_FINISHED/);
    const eventsAt = out.indexOf('events=15|');
    const branchEvents = out.slice(eventsAt + 'events=15|'.length).split('<')[0]!.split(',');
    assert.equal(branchEvents.length, 15);
    const nestedRemoteStart = branchEvents.indexOf('local-note/fork.2/nested-remote:RUN_STARTED');
    const nestedRemoteFinish = branchEvents.indexOf('local-note/fork.2/nested-remote:RUN_FINISHED');
    const nestedLocalStart = branchEvents.indexOf('local-note/fork.2/nested-local:RUN_STARTED');
    const nestedLocalFinish = branchEvents.indexOf('local-note/fork.2/nested-local:RUN_FINISHED');
    assert.ok(nestedRemoteStart >= 0 && nestedRemoteStart < nestedRemoteFinish);
    assert.ok(nestedRemoteFinish < nestedLocalStart && nestedLocalStart < nestedLocalFinish);
    assert.ok(branchEvents.indexOf('local-note:RUN_FINISHED') > nestedLocalFinish);
    assert.equal(branchEvents.filter((entry) => entry.endsWith(':STATE_SNAPSHOT')).length, 5);
    // Parallel branches start before any branch settles: every top-level
    // branch emits its RUN_STARTED while the others are still in flight.
    const firstSnapshot = branchEvents.findIndex((entry) => entry.endsWith(':STATE_SNAPSHOT'));
    for (const branch of ['local-note', 'remote-tool', 'remote-run']) {
      assert.ok(branchEvents.indexOf(`${branch}:RUN_STARTED`) < firstSnapshot, branch);
    }
    assert.deepEqual(executions.sort(), ['nested-remote', 'remote-run', 'remote-tool']);
    const journal = await storage.read({ after: 0 as Position });
    const records = journal.records as Array<{ body?: { kind?: unknown } }>;
    const effects = records.filter((record) => record.body !== null && typeof record.body === 'object' && record.body.kind === 'agent.effect');
    assert.equal(effects.length, 3);
  } finally {
    await nodeServer.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
