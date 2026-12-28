import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import https from 'node:https';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { createRemoteAgentDelegate, DELEGATE_ERRORS } = __gateway;
import { createBrowserAgentRuntime } from '@agentix-e/operon-browser';

const HERE = dirname(fileURLToPath(import.meta.url));
const TLS_DIR = join(HERE, 'fixtures', 'tls');
const FEDERATION_SCRIPT = join(HERE, 'fixtures', 'delegate-federation.mjs');
const GATEWAY_SCRIPT = join(HERE, 'fixtures', 'delegate-federation-gateway.mjs');
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');
const CLIENT_TLS = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });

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

interface JsonResponse {
  status: number | undefined;
  json: Record<string, unknown>;
}

function request(url: string, method = 'GET', payload?: unknown): Promise<JsonResponse> {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method,
      ...CLIENT_TLS,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }),
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, json: JSON.parse(text) as Record<string, unknown> });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const PROGRAM = {
  dsl: 'delegate-federation-e2e',
  digest: 'delegate-federation-e2e-1',
  instructions: [
    { pc: 0, id: 's0', kind: 'set', value: 'local-before' },
    { pc: 1, id: 's1', kind: 'call', tool: 'add', args: { a: 1, b: 2 } },
    { pc: 2, id: 's2', kind: 'set', value: 'local-after' },
  ],
};

const DENY_PROGRAM = {
  dsl: 'delegate-federation-deny',
  digest: 'delegate-federation-deny-1',
  instructions: [{ pc: 0, id: 'd0', kind: 'call', tool: 'deny', args: {} }],
};

test('independent federation and gateway processes replicate a delegate receipt and replay it after promotion', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-federation-delegate-e2e-'));
  const children: Started[] = [];
  try {
    const home = await start(FEDERATION_SCRIPT, { OPERON_E2E_DIR: dir, OPERON_E2E_LABEL: 'home', OPERON_E2E_ROLE: 'home' });
    children.push(home);
    const mirror = await start(FEDERATION_SCRIPT, { OPERON_E2E_DIR: dir, OPERON_E2E_LABEL: 'mirror', OPERON_E2E_ROLE: 'mirror' });
    children.push(mirror);
    const homeUrl = home.ready.url as string;
    const mirrorUrl = mirror.ready.url as string;
    assert.match(homeUrl, /^https:\/\/127\.0\.0\.1:\d+$/);
    assert.match(mirrorUrl, /^https:\/\/127\.0\.0\.1:\d+$/);

    const homeGateway = await start(GATEWAY_SCRIPT, { OPERON_E2E_FEDERATION_URL: homeUrl });
    children.push(homeGateway);
    const mirrorGateway = await start(GATEWAY_SCRIPT, { OPERON_E2E_FEDERATION_URL: mirrorUrl });
    children.push(mirrorGateway);
    const homeTransport = { endpoint: `${homeGateway.ready.url}/gateway/agent/delegate`, session: 'sess-federation' };
    const mirrorTransport = { endpoint: `${mirrorGateway.ready.url}/gateway/agent/delegate`, session: 'sess-federation' };

    const runtime = createBrowserAgentRuntime({ runId: 'run-e2e', program: PROGRAM, transport: homeTransport });
    const outcome = await runtime.run();
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.counts.delegated, 1);
    assert.equal(outcome.counts.commits, 3);
    const delegated = outcome.trace[1];
    assert.equal(delegated?.route, 'delegated');
    assert.deepEqual(delegated?.value, { tool: 'add', args: { a: 1, b: 2 }, origin: 'home' });
    assert.equal(delegated?.authority?.position, 1);
    assert.match(delegated?.authority?.digest ?? '', /^[0-9a-f]{64}$/);
    assert.equal(outcome.journal.position, 2);
    const homeExecutions = readFileSync(join(dir, 'home.executions'), 'utf8').trim().split('\n');
    assert.equal(homeExecutions.length, 1);
    assert.equal(existsSync(join(dir, 'mirror.executions')), false);

    // A refusal from the home executor keeps its code and never appends.
    const denied = createBrowserAgentRuntime({
      runId: 'run-deny', program: DENY_PROGRAM, transport: homeTransport,
    });
    const refusal = await denied.run();
    assert.equal(refusal.ok, false);
    assert.equal(refusal.status, 'failed');
    assert.equal(refusal.code, 'E_TOOL_DENIED');
    assert.equal(refusal.counts.commits, 0);

    const homeEntries = await request(`${homeUrl}/federation/entries`);
    assert.equal(homeEntries.status, 200);
    const entries = homeEntries.json.entries as Array<Record<string, unknown>>;
    assert.equal(entries.length, 1, 'only the committed effect is a home entry');
    const record = entries[0] as { reference: Record<string, unknown>; content: Record<string, unknown> };
    assert.equal(record.content.kind, 'agent.effect');
    assert.equal(record.content.opId, homeExecutions[0]);

    // Before promotion the mirror refuses delegation with the closed role code.
    const premature = createBrowserAgentRuntime({ runId: 'run-e2e', program: PROGRAM, transport: mirrorTransport });
    const prematureOutcome = await premature.run();
    assert.equal(prematureOutcome.ok, false);
    assert.equal(prematureOutcome.code, 'E_FEDERATION_NOT_HOME');
    assert.equal(existsSync(join(dir, 'mirror.executions')), false);

    const accepted = await request(`${mirrorUrl}/federation/accept`, 'POST', {
      reference: record.reference, content: record.content,
    });
    assert.equal(accepted.status, 200);
    assert.equal((accepted.json.result as { applied?: boolean }).applied, true);
    const promoted = await request(`${mirrorUrl}/federation/promote`, 'POST', { epoch: 2 });
    assert.equal(promoted.status, 200);
    assert.deepEqual(promoted.json.result, { role: 'home', epoch: 2, maxEpoch: 2, lsn: 1 });

    // A fresh browser runtime repeats the same operation key against the
    // promoted mirror: the replicated receipt is replayed, not re-executed.
    const replayed = createBrowserAgentRuntime({ runId: 'run-e2e', program: PROGRAM, transport: mirrorTransport });
    const replay = await replayed.run();
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.status, 'completed');
    assert.deepEqual(replay.trace[1]?.value, { tool: 'add', args: { a: 1, b: 2 }, origin: 'home' });
    assert.deepEqual(replay.trace[1]?.authority, delegated?.authority);
    assert.equal(existsSync(join(dir, 'mirror.executions')), false, 'promotion replay must not execute the effect again');
    const mirrorEntries = await request(`${mirrorUrl}/federation/entries`);
    assert.equal((mirrorEntries.json.entries as unknown[]).length, 1);

    // The federation listener verifies client certificates: the same envelope
    // without TLS material is a transport failure.
    const anonymous = createRemoteAgentDelegate({
      endpoint: `${homeUrl}/federation/agent/delegate`,
      timeoutMs: 2000,
    });
    const unauthenticated = await anonymous.delegate({
      opId: 'e'.repeat(64),
      runId: 'run-anon',
      pc: 0,
      step: { pc: 0, id: 'a0', kind: 'call', tool: 'add' },
      effect: { type: 'tool', tool: 'add', args: {} },
    }, 'sess-federation');
    assert.deepEqual(unauthenticated, { ok: false, code: DELEGATE_ERRORS.TRANSPORT });
  } finally {
    for (const child of children.reverse()) await child.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

const FORK_PROGRAM = {
  dsl: 'federation-fork-e2e',
  digest: 'federation-fork-e2e-1',
  instructions: [
    {
      pc: 0,
      id: 'f0',
      kind: 'fork',
      mode: 'parallel',
      branches: [
        {
          id: 'outer-local',
          side: 'local',
          steps: [
            { kind: 'set', id: 'note', value: 'federation-local' },
            {
              kind: 'fork',
              mode: 'serial',
              branches: [
                { id: 'nested-tool', side: 'remote', effect: { type: 'tool', tool: 'add', args: { a: 3, b: 4 } } },
                { id: 'nested-local', side: 'local', steps: [{ kind: 'set', id: 'inner', value: 9 }] },
              ],
            },
          ],
        },
        { id: 'outer-run', side: 'remote', effect: { type: 'run', command: ['echo', 'federation'] } },
      ],
    },
  ],
};

test('independent federation sites schedule nested fork branches over mTLS and replay them after promotion', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-federation-fork-e2e-'));
  const children: Started[] = [];
  try {
    const home = await start(FEDERATION_SCRIPT, { OPERON_E2E_DIR: dir, OPERON_E2E_LABEL: 'home', OPERON_E2E_ROLE: 'home' });
    children.push(home);
    const mirror = await start(FEDERATION_SCRIPT, { OPERON_E2E_DIR: dir, OPERON_E2E_LABEL: 'mirror', OPERON_E2E_ROLE: 'mirror' });
    children.push(mirror);
    const homeUrl = home.ready.url as string;
    const mirrorUrl = mirror.ready.url as string;
    const homeGateway = await start(GATEWAY_SCRIPT, { OPERON_E2E_FEDERATION_URL: homeUrl });
    children.push(homeGateway);
    const mirrorGateway = await start(GATEWAY_SCRIPT, { OPERON_E2E_FEDERATION_URL: mirrorUrl });
    children.push(mirrorGateway);
    const homeTransport = { endpoint: `${homeGateway.ready.url as string}/gateway/agent/delegate`, session: 'sess-federation' };
    const mirrorTransport = { endpoint: `${mirrorGateway.ready.url as string}/gateway/agent/delegate`, session: 'sess-federation' };

    const outcome = await createBrowserAgentRuntime({ runId: 'run-fork-e2e', program: FORK_PROGRAM, transport: homeTransport }).run();
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.counts.delegated, 2);
    assert.equal(outcome.state.steps, 4);
    assert.equal(outcome.trace.length, 1);
    assert.equal(outcome.trace[0]!.route, 'fork');
    assert.equal(outcome.trace[0]!.authority?.position, 2);
    assert.equal(outcome.journal.position, 2);

    const aggregate = outcome.trace[0]!.value as Record<string, unknown>;
    const branches = aggregate.branches as Array<Record<string, unknown>>;
    assert.deepEqual(branches.map((branch) => branch.id), ['outer-local', 'outer-run']);
    const outerValue = branches[0]!.value as Record<string, unknown>;
    const nested = (outerValue.values as Record<string, unknown>)['fork.1'] as Record<string, unknown>;
    const nestedBranches = nested.branches as Array<Record<string, unknown>>;
    assert.deepEqual(nestedBranches[0]!.value, { tool: 'add', args: { a: 3, b: 4 }, origin: 'home' });
    assert.deepEqual(nestedBranches[1]!.value, { values: { inner: 9 }, effects: [{ type: 'set', id: 'inner', value: 9 }], steps: 1 });
    assert.deepEqual(branches[1]!.value, { origin: 'home' });

    const executions = readFileSync(join(dir, 'home.executions'), 'utf8').trim().split('\n');
    assert.equal(executions.length, 2);
    assert.notEqual(executions[0], executions[1]);
    assert.equal(existsSync(join(dir, 'mirror.executions')), false);

    const homeEntries = await request(`${homeUrl}/federation/entries`);
    assert.equal(homeEntries.status, 200);
    const entries = homeEntries.json.entries as Array<{ reference: Record<string, unknown>; content: Record<string, unknown> }>;
    assert.equal(entries.length, 2);
    for (const entry of entries) {
      const accepted = await request(`${mirrorUrl}/federation/accept`, 'POST', entry);
      assert.equal(accepted.status, 200);
      assert.equal((accepted.json.result as { applied?: boolean }).applied, true);
    }
    const promoted = await request(`${mirrorUrl}/federation/promote`, 'POST', { epoch: 2 });
    assert.equal(promoted.status, 200);
    assert.deepEqual(promoted.json.result, { role: 'home', epoch: 2, maxEpoch: 2, lsn: 2 });

    const replay = await createBrowserAgentRuntime({ runId: 'run-fork-e2e', program: FORK_PROGRAM, transport: mirrorTransport }).run();
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.deepEqual(replay.trace[0]!.value, outcome.trace[0]!.value);
    assert.deepEqual(replay.journal, outcome.journal);
    assert.equal(existsSync(join(dir, 'mirror.executions')), false, 'promotion replay must not execute fork branches again');
    const mirrorEntries = await request(`${mirrorUrl}/federation/entries`);
    assert.equal((mirrorEntries.json.entries as unknown[]).length, 2);
  } finally {
    for (const child of children.reverse()) await child.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
