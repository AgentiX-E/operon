import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { createRemoteAgentDelegate, DELEGATE_ERRORS } = __gateway;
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

const FORK_PROGRAM = {
  dsl: 'cluster-fork-e2e',
  digest: 'cluster-fork-e2e-1',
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
            { kind: 'set', id: 'note', value: 'cluster-local' },
            {
              kind: 'fork',
              mode: 'serial',
              branches: [
                { id: 'nested-tool', side: 'remote', effect: { type: 'tool', tool: 'add', args: { a: 1, b: 2 } } },
                { id: 'nested-local', side: 'local', steps: [{ kind: 'set', id: 'inner', value: 7 }] },
              ],
            },
          ],
        },
        { id: 'outer-run', side: 'remote', effect: { type: 'run', command: ['echo', 'cluster'] } },
      ],
    },
  ],
};

test('independent cluster and gateway processes schedule nested fork branches over mTLS with replay-stable receipts', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-cluster-fork-e2e-'));
  const cluster = await start(CLUSTER_SCRIPT, { OPERON_E2E_DIR: dir });
  let gateway: Started | null = null;
  try {
    gateway = await start(GATEWAY_SCRIPT, { OPERON_E2E_CLUSTER_URL: cluster.ready.url as string, OPERON_E2E_TOKEN: 'svc-token' });
    const transport = {
      endpoint: `${gateway.ready.url as string}/gateway/agent/delegate`,
      session: gateway.ready.session as string,
    };
    const outcome = await createBrowserAgentRuntime({ runId: 'run-cluster-fork', program: FORK_PROGRAM, transport }).run();
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.counts.delegated, 2);
    // One top-level fork step plus three local steps (set, nested fork, inner set).
    assert.equal(outcome.state.steps, 4);
    assert.equal(outcome.state.toolCalls, 1);
    assert.equal(outcome.trace.length, 1);
    assert.equal(outcome.trace[0]!.route, 'fork');
    assert.equal(outcome.trace[0]!.authority?.position, 2);
    assert.equal(outcome.journal.position, 2);

    const aggregate = outcome.trace[0]!.value as Record<string, unknown>;
    assert.equal(aggregate.schema, 'operon.agent.fork/1');
    const branches = aggregate.branches as Array<Record<string, unknown>>;
    assert.deepEqual(branches.map((branch) => branch.id), ['outer-local', 'outer-run']);
    const outerValue = branches[0]!.value as Record<string, unknown>;
    assert.equal((outerValue.values as Record<string, unknown>).note, 'cluster-local');
    const nested = (outerValue.values as Record<string, unknown>)['fork.1'] as Record<string, unknown>;
    assert.equal(nested.mode, 'serial');
    const nestedBranches = nested.branches as Array<Record<string, unknown>>;
    assert.deepEqual(nestedBranches.map((branch) => branch.id), ['nested-tool', 'nested-local']);
    const nestedValue = nestedBranches[0]!.value as Record<string, unknown>;
    assert.equal(nestedValue.tool, 'add');
    assert.deepEqual(nestedValue.args, { a: 1, b: 2 });
    assert.deepEqual(nestedBranches[1]!.value, { values: { inner: 7 }, effects: [{ type: 'set', id: 'inner', value: 7 }], steps: 1 });
    const outerRunValue = branches[1]!.value as Record<string, unknown>;
    assert.deepEqual([nestedValue.effects, outerRunValue.effects].sort(), [1, 2]);

    // A second runtime replays the same path-scoped operation keys: the
    // cluster journal returns the committed receipts without re-executing.
    const replay = await createBrowserAgentRuntime({ runId: 'run-cluster-fork', program: FORK_PROGRAM, transport }).run();
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.deepEqual(replay.trace[0]!.value, outcome.trace[0]!.value);
    assert.deepEqual(replay.journal, outcome.journal);
  } finally {
    if (gateway !== null) await gateway.stop();
    await cluster.stop();
  }
});
