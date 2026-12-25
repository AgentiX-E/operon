// Real multi-process skill delegation: a browser host in a Node runtime
// proposes delegated tool effects over the gateway to an independent cluster
// process; the cluster runs a registered API skill against a real loopback
// HTTP API, journals the receipt once, and replays it without re-execution.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBrowserAgentRuntime } from '@agentix-e/operon-browser';

const HERE = dirname(fileURLToPath(import.meta.url));
const TLS_DIR = join(HERE, 'fixtures', 'tls');
const CLUSTER_SCRIPT = join(HERE, 'fixtures', 'skill-delegate-cluster.mjs');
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

const hitsOf = (dir: string): number => {
  const file = join(dir, 'skill-hits.txt');
  return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
};

const SKILL_FORK_PROGRAM = {
  dsl: 'cluster-skill-e2e',
  digest: 'cluster-skill-e2e-1',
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
            { kind: 'set', id: 'note', value: 'skill-local' },
            {
              kind: 'fork',
              mode: 'serial',
              branches: [
                {
                  id: 'remote-skill',
                  side: 'remote',
                  effect: { type: 'tool', tool: 'orders.create', args: { amount: '5' } },
                },
                { id: 'nested-local', side: 'local', steps: [{ kind: 'set', id: 'inner', value: 7 }] },
              ],
            },
          ],
        },
      ],
    },
  ],
};

test('independent cluster and gateway processes execute a delegated skill once and replay its receipt over mTLS', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-skill-delegate-e2e-'));
  const cluster = await start(CLUSTER_SCRIPT, { OPERON_E2E_DIR: dir });
  let gateway: Started | null = null;
  try {
    gateway = await start(GATEWAY_SCRIPT, { OPERON_E2E_CLUSTER_URL: cluster.ready.url as string, OPERON_E2E_TOKEN: 'svc-token' });
    const transport = {
      endpoint: `${gateway.ready.url as string}/gateway/agent/delegate`,
      session: gateway.ready.session as string,
    };
    const outcome = await createBrowserAgentRuntime({
      runId: 'run-cluster-skill', program: SKILL_FORK_PROGRAM, transport,
    }).run();
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.counts.delegated, 1);
    assert.equal(outcome.counts.commits, 1);
    assert.equal(outcome.journal.position, 1);
    assert.equal(hitsOf(dir), 2, 'the two-step skill hits the API once per step');

    const aggregate = outcome.trace[0]!.value as Record<string, unknown>;
    const outerValue = (aggregate.branches as Array<Record<string, unknown>>)[0]!.value as Record<string, unknown>;
    const nested = (outerValue.values as Record<string, unknown>)['fork.1'] as Record<string, unknown>;
    const nestedBranches = nested.branches as Array<Record<string, unknown>>;
    const skillValue = nestedBranches[0]!.value as Record<string, unknown>;
    assert.equal(skillValue.schema, 'operon.apiskill.runtime/v1');
    assert.equal(skillValue.ok, true);
    assert.equal(skillValue.calls, 2);
    assert.deepEqual(skillValue.steps, [
      { stepId: 'create-order', operationId: 'createOrder', status: 201, attempts: 1, ok: true },
      { stepId: 'pay-order', operationId: 'payOrder', status: 200, attempts: 1, ok: true },
    ]);

    // The cluster journal and its in-process cache answer the replay; neither
    // the skill runtime nor the loopback API runs again.
    const replay = await createBrowserAgentRuntime({
      runId: 'run-cluster-skill', program: SKILL_FORK_PROGRAM, transport,
    }).run();
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.deepEqual(replay.trace[0]!.value, outcome.trace[0]!.value);
    assert.deepEqual(replay.journal, outcome.journal);
    assert.equal(hitsOf(dir), 2, 'replay must not execute the skill again');

    // An unregistered tool is refused before the skill runtime or API runs.
    const unknown = await createBrowserAgentRuntime({
      runId: 'run-cluster-skill-unknown',
      program: {
        dsl: 'cluster-skill-unknown',
        digest: 'cluster-skill-unknown-1',
        instructions: [{ pc: 0, id: 'd0', kind: 'call', tool: 'orders.unknown', args: {} }],
      },
      transport,
    }).run();
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'E_SKILL_DELEGATE_UNKNOWN_TOOL');
    assert.equal(hitsOf(dir), 2);

    // A registered tool whose arguments the host policy refuses is denied
    // with its own code and writes no journal entry.
    const denied = await createBrowserAgentRuntime({
      runId: 'run-cluster-skill-deny',
      program: {
        dsl: 'cluster-skill-deny',
        digest: 'cluster-skill-deny-1',
        instructions: [{ pc: 0, id: 'd1', kind: 'call', tool: 'orders.create', args: { item: 'forbidden', amount: '5' } }],
      },
      transport,
    }).run();
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'E_SKILL_DELEGATE_DENIED');
    assert.equal(denied.counts.commits, 0);
    assert.equal(hitsOf(dir), 2);

    // A namespaced registration shares the bare tool name behind source/tool
    // and executes once through the same cluster and gateway processes.
    const namespaced = await createBrowserAgentRuntime({
      runId: 'run-cluster-skill-ns',
      program: {
        dsl: 'cluster-skill-ns',
        digest: 'cluster-skill-ns-1',
        instructions: [{ pc: 0, id: 'n0', kind: 'call', tool: 'orders-api/orders.create', args: { amount: '5' } }],
      },
      transport,
    }).run();
    assert.equal(namespaced.ok, true, JSON.stringify(namespaced));
    assert.equal(namespaced.counts.delegated, 1);
    assert.equal(namespaced.counts.commits, 1);
    const namespacedValue = namespaced.trace[0]!.value as Record<string, unknown>;
    assert.equal(namespacedValue.schema, 'operon.apiskill.runtime/v1');
    assert.equal(namespacedValue.calls, 2);
    assert.equal(hitsOf(dir), 4);

    // Step-up and approval refusals keep their named codes across the wire and
    // never run the skill, append a journal entry or touch the API.
    const scoped = await createBrowserAgentRuntime({
      runId: 'run-cluster-skill-scoped',
      program: {
        dsl: 'cluster-skill-scoped',
        digest: 'cluster-skill-scoped-1',
        instructions: [{ pc: 0, id: 's0', kind: 'call', tool: 'orders.create', args: { item: 'scoped' } }],
      },
      transport,
    }).run();
    assert.equal(scoped.ok, false);
    assert.equal(scoped.code, 'E_SKILL_DELEGATE_INSUFFICIENT_SCOPE');
    assert.equal(scoped.counts.commits, 0);
    const approval = await createBrowserAgentRuntime({
      runId: 'run-cluster-skill-approval',
      program: {
        dsl: 'cluster-skill-approval',
        digest: 'cluster-skill-approval-1',
        instructions: [{ pc: 0, id: 'p0', kind: 'call', tool: 'orders.create', args: { item: 'approval' } }],
      },
      transport,
    }).run();
    assert.equal(approval.ok, false);
    assert.equal(approval.code, 'E_SKILL_DELEGATE_APPROVAL_REQUIRED');
    assert.equal(approval.counts.commits, 0);
    assert.equal(hitsOf(dir), 4);
  } finally {
    if (gateway !== null) await gateway.stop();
    await cluster.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
