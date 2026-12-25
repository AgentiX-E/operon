import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRemoteAgentDelegate, DELEGATE_ERRORS } from '@agentix-e/operon-gateway';
import { createBrowserAgentRuntime } from '@agentix-e/operon-browser';

const HERE = dirname(fileURLToPath(import.meta.url));
const TLS_DIR = join(HERE, 'fixtures', 'tls');
const CLUSTER_SCRIPT = join(HERE, 'fixtures', 'delegate-cluster.mjs');
const GATEWAY_SCRIPT = join(HERE, 'fixtures', 'delegate-cluster-gateway.mjs');

interface Started {
  child: ChildProcess;
  ready: Record<string, string>;
  stop: () => Promise<void>;
}

function start(script: string, env: Record<string, string>): Promise<Started> {
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, ...env, OPERON_E2E_TLS_DIR: TLS_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const errors: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk.toString('utf8')));
  const stop = (): Promise<void> => new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
  });
  return new Promise((resolve, reject) => {
    let buffered = '';
    let settled = false;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      buffered += chunk.toString('utf8');
      const newline = buffered.indexOf('\n');
      if (newline === -1) return;
      try {
        const ready = JSON.parse(buffered.slice(0, newline)) as Record<string, string>;
        settled = true;
        resolve({ child, ready, stop });
      } catch (error) {
        settled = true;
        reject(error);
      }
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      void stop().then(() => reject(new Error(`child ${script} exited (${String(code)}/${String(signal)}): ${errors.join('')}`)));
    });
  });
}

const PROGRAM = {
  dsl: 'cluster-e2e',
  digest: 'cluster-e2e-1',
  instructions: [
    { pc: 0, id: 's0', kind: 'set', value: 'local-before' },
    { pc: 1, id: 's1', kind: 'call', tool: 'add', args: { a: 4, b: 5 } },
    { pc: 2, id: 's2', kind: 'set', value: 'local-after' },
  ],
};

test('a cluster process hosts the delegate route and the browser loop closes over it with mTLS and bearer auth', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-cluster-delegate-e2e-'));
  const cluster = await start(CLUSTER_SCRIPT, { OPERON_E2E_DIR: dir });
  let gateway: Started | null = null;
  let wrongGateway: Started | null = null;
  try {
    const clusterUrl = cluster.ready.url as string;
    assert.match(clusterUrl, /^https:\/\/127\.0\.0\.1:\d+$/);
    gateway = await start(GATEWAY_SCRIPT, { OPERON_E2E_CLUSTER_URL: clusterUrl, OPERON_E2E_TOKEN: 'svc-token' });
    const transport = {
      endpoint: `${gateway.ready.url as string}/gateway/agent/delegate`,
      session: gateway.ready.session as string,
    };

    const runtime = createBrowserAgentRuntime({ runId: 'run-cluster', program: PROGRAM, transport });
    const outcome = await runtime.run();
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.counts.delegated, 1);
    const entry = outcome.trace[1];
    assert.equal(entry?.route, 'delegated');
    assert.deepEqual(entry?.value, { tool: 'add', args: { a: 4, b: 5 }, effects: 1 });
    assert.equal(entry?.authority?.position, 1);
    assert.equal(outcome.journal.position, 2);

    const replay = await createBrowserAgentRuntime({ runId: 'run-cluster', program: PROGRAM, transport }).run();
    assert.equal(replay.ok, true);
    assert.deepEqual(replay.trace[1]?.value, { tool: 'add', args: { a: 4, b: 5 }, effects: 1 });
    assert.deepEqual(replay.trace[1]?.authority, entry?.authority);

    const denied = await createBrowserAgentRuntime({
      runId: 'run-cluster-deny',
      program: {
        dsl: 'deny',
        digest: 'deny-1',
        instructions: [{ pc: 0, id: 'd0', kind: 'call', tool: 'deny', args: {} }],
      },
      transport,
    }).run();
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'E_TOOL_DENIED');

    // The cluster rejects a token that verifies to nobody; the refusal code
    // travels back through gateway and browser host unchanged.
    wrongGateway = await start(GATEWAY_SCRIPT, { OPERON_E2E_CLUSTER_URL: clusterUrl, OPERON_E2E_TOKEN: 'wrong-token' });
    const unauthorized = await createBrowserAgentRuntime({
      runId: 'run-cluster-unauthorized',
      program: PROGRAM,
      transport: {
        endpoint: `${wrongGateway.ready.url as string}/gateway/agent/delegate`,
        session: wrongGateway.ready.session as string,
      },
    }).run();
    assert.equal(unauthorized.ok, false);
    assert.equal(unauthorized.code, 'E_CLUSTER_TOKEN_INVALID');

    // Without client certificate material the cluster listener refuses the call.
    const anonymous = createRemoteAgentDelegate({
      endpoint: `${clusterUrl}/agents/agent-e2e/delegate`,
      headers: { authorization: 'Bearer svc-token' },
      interpret: (body) => (body as { results: unknown[] }).results[0],
      timeoutMs: 2000,
    });
    assert.deepEqual(await anonymous.delegate({
      opId: 'c'.repeat(64),
      runId: 'anon',
      pc: 0,
      step: { pc: 0, id: 'a0', kind: 'call', tool: 'add' },
      effect: { type: 'tool', tool: 'add', args: {} },
    }, 'sess-cluster'), { ok: false, code: DELEGATE_ERRORS.TRANSPORT });
  } finally {
    if (wrongGateway !== null) await wrongGateway.stop();
    if (gateway !== null) await gateway.stop();
    await cluster.stop();
  }
});
