import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import https from 'node:https';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { createRemoteAgentDelegate, DELEGATE_ERRORS } = __gateway;
import { createBrowserAgentRuntime, BROWSER_ERRORS } from '@agentix-e/operon-browser';

const HERE = dirname(fileURLToPath(import.meta.url));
const TLS_DIR = join(HERE, 'fixtures', 'tls');
const HOST_SCRIPT = join(HERE, 'fixtures', 'delegate-host.mjs');
const GATEWAY_SCRIPT = join(HERE, '..', '..', 'runtime', 'test', 'gateway', 'fixtures', 'delegate-gateway.mjs');
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');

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

const CLIENT_TLS = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });

interface PositionBody {
  ok: boolean;
  storage: { position: number; appliedPosition: number };
}

function nodePosition(url: string): Promise<PositionBody> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      ...CLIENT_TLS,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as PositionBody));
    });
    req.on('error', reject);
  });
}

const PROGRAM = {
  dsl: 'delegate-e2e',
  digest: 'delegate-e2e-1',
  instructions: [
    { pc: 0, id: 's0', kind: 'set', value: 'local-before' },
    { pc: 1, id: 's1', kind: 'call', tool: 'add', args: { a: 1, b: 2 } },
    { pc: 2, id: 's2', kind: 'set', value: 'local-after' },
  ],
};

test('two independent processes close the browser -> gateway -> node loop over real mutual TLS', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-delegate-e2e-'));
  const host = await start(HOST_SCRIPT, { OPERON_E2E_DIR: dir });
  let gateway: Started | null = null;
  try {
    const nodeUrl = host.ready.url as string;
    assert.match(nodeUrl, /^https:\/\/127\.0\.0\.1:\d+$/);
    gateway = await start(GATEWAY_SCRIPT, { OPERON_E2E_NODE_URL: nodeUrl });
    const gatewayUrl = gateway.ready.url as string;
    assert.match(gatewayUrl, /^http:\/\/127\.0\.0\.1:\d+$/);

    const transport = { endpoint: `${gatewayUrl}/gateway/agent/delegate`, session: gateway.ready.session as string };

    const runtime = createBrowserAgentRuntime({ runId: 'run-e2e', program: PROGRAM, transport });
    const outcome = await runtime.run();
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.counts.delegated, 1);
    assert.equal(outcome.counts.commits, 3);
    const entry = outcome.trace[1];
    assert.equal(entry?.route, 'delegated');
    assert.equal(entry?.effectType, 'tool');
    assert.deepEqual(entry?.value, { tool: 'add', args: { a: 1, b: 2 }, executions: 1 });
    assert.equal(entry?.authority?.position, 1);
    assert.match(entry?.authority?.digest ?? '', /^[0-9a-f]{64}$/);
    // The server authority rebased the local journal to position 1 and the
    // trailing local step committed at position 2.
    assert.equal(outcome.journal.position, 2);

    // A fresh runtime (a new page load) repeats the same operation key: the
    // node journal replays the committed value instead of executing again.
    const reloaded = createBrowserAgentRuntime({ runId: 'run-e2e', program: PROGRAM, transport });
    const replay = await reloaded.run();
    assert.equal(replay.ok, true);
    assert.deepEqual(replay.trace[1]?.value, { tool: 'add', args: { a: 1, b: 2 }, executions: 1 });
    assert.deepEqual(replay.trace[1]?.authority, entry?.authority);
    assert.equal(replay.journal.position, 2);

    const position = await nodePosition(`${nodeUrl}/node/position`);
    assert.equal(position.ok, true);
    assert.equal(position.storage.position, 1, 'the journal holds exactly one effect record');

    // A host refusal keeps its own code through gateway, transport and browser host.
    const denied = createBrowserAgentRuntime({
      runId: 'run-deny',
      program: {
        dsl: 'deny',
        digest: 'deny-1',
        instructions: [{ pc: 0, id: 'd0', kind: 'call', tool: 'deny', args: {} }],
      },
      transport,
    });
    const refusal = await denied.run();
    assert.equal(refusal.ok, false);
    assert.equal(refusal.status, 'failed');
    assert.equal(refusal.code, 'E_TOOL_DENIED');
    assert.equal(refusal.counts.commits, 0);

    // The node host answers only a client that presents a certificate signed by
    // its CA; the same envelope without TLS material is a transport failure.
    const anonymous = createRemoteAgentDelegate({
      endpoint: `${nodeUrl}/node/agent/delegate`,
      timeoutMs: 2000,
    });
    const unauthenticated = await anonymous.delegate({
      opId: 'e'.repeat(64),
      runId: 'run-anon',
      pc: 0,
      step: { pc: 0, id: 'a0', kind: 'call', tool: 'add' },
      effect: { type: 'tool', tool: 'add', args: {} },
    }, 'sess-e2e');
    assert.deepEqual(unauthenticated, { ok: false, code: DELEGATE_ERRORS.TRANSPORT });

    // A gateway session that the gateway does not know never reaches the host.
    const unknownSession = createBrowserAgentRuntime({
      runId: 'run-unknown',
      program: PROGRAM,
      transport: { endpoint: `${gatewayUrl}/gateway/agent/delegate`, session: 'sess-unknown' },
    });
    const refused = await unknownSession.run();
    assert.equal(refused.ok, false);
    assert.equal(refused.code, BROWSER_ERRORS.AGENT_TRANSPORT);
  } finally {
    if (gateway !== null) await gateway.stop();
    await host.stop();
  }
});
