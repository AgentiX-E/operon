// Real federated skill delegation: the home site executes a registered API
// skill once against a real loopback HTTP API; the receipt replicates to the
// mirror, and after promotion the mirror replays it without running the skill
// or the API again.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import https from 'node:https';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBrowserAgentRuntime } from '@agentix-e/operon-browser';

const HERE = dirname(fileURLToPath(import.meta.url));
const TLS_DIR = join(HERE, 'fixtures', 'tls');
const FEDERATION_SCRIPT = join(HERE, 'fixtures', 'skill-delegate-federation.mjs');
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

const SKILL_PROGRAM = {
  dsl: 'federation-skill-e2e',
  digest: 'federation-skill-e2e-1',
  instructions: [
    {
      pc: 0,
      id: 'f0',
      kind: 'fork',
      mode: 'parallel',
      branches: [
        { id: 'local', side: 'local', steps: [{ kind: 'set', id: 'note', value: 'federation-skill' }] },
        {
          id: 'remote-skill',
          side: 'remote',
          effect: { type: 'tool', tool: 'orders.create', args: { amount: '5' } },
        },
      ],
    },
  ],
};

const hitsOf = (dir: string, label: string): number => {
  const file = join(dir, `${label}.skill-hits.txt`);
  return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
};

test('independent federation sites run a delegated skill on home and replay it after promotion without re-execution', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-federation-skill-e2e-'));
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
    const homeTransport = { endpoint: `${homeGateway.ready.url}/gateway/agent/delegate`, session: 'sess-federation' };
    const mirrorTransport = { endpoint: `${mirrorGateway.ready.url}/gateway/agent/delegate`, session: 'sess-federation' };

    const outcome = await createBrowserAgentRuntime({
      runId: 'run-federation-skill', program: SKILL_PROGRAM, transport: homeTransport,
    }).run();
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.counts.delegated, 1);
    assert.equal(outcome.counts.commits, 1);
    assert.equal(hitsOf(dir, 'home'), 2);
    const aggregate = outcome.trace[0]!.value as Record<string, unknown>;
    const branches = aggregate.branches as Array<Record<string, unknown>>;
    const skillValue = branches[1]!.value as Record<string, unknown>;
    assert.equal(skillValue.schema, 'operon.apiskill.runtime/v1');
    assert.equal(skillValue.ok, true);
    assert.equal(skillValue.calls, 2);
    assert.equal(readFileSync(join(dir, 'home.executions'), 'utf8').trim().split('\n').length, 1);
    assert.equal(existsSync(join(dir, 'mirror.executions')), false);
    assert.equal(hitsOf(dir, 'mirror'), 0);

    const homeEntries = await request(`${homeUrl}/federation/entries`);
    const entries = homeEntries.json.entries as Array<Record<string, unknown>>;
    assert.equal(entries.length, 1);
    const record = entries[0] as { reference: Record<string, unknown>; content: Record<string, unknown> };
    assert.equal(record.content.kind, 'agent.effect');

    // Before promotion the mirror refuses delegation and never runs the skill.
    const premature = await createBrowserAgentRuntime({
      runId: 'run-federation-skill', program: SKILL_PROGRAM, transport: mirrorTransport,
    }).run();
    assert.equal(premature.ok, false);
    assert.equal(premature.code, 'E_FEDERATION_NOT_HOME');
    assert.equal(hitsOf(dir, 'mirror'), 0);

    const accepted = await request(`${mirrorUrl}/federation/accept`, 'POST', {
      reference: record.reference, content: record.content,
    });
    assert.equal(accepted.status, 200);
    const promoted = await request(`${mirrorUrl}/federation/promote`, 'POST', { epoch: 2 });
    assert.equal(promoted.status, 200);
    assert.deepEqual(promoted.json.result, { role: 'home', epoch: 2, maxEpoch: 2, lsn: 1 });

    // The promoted mirror replays the replicated receipt: same aggregate and
    // authority, with zero skill or API execution on the mirror.
    const replay = await createBrowserAgentRuntime({
      runId: 'run-federation-skill', program: SKILL_PROGRAM, transport: mirrorTransport,
    }).run();
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.deepEqual(replay.trace[0]!.value, outcome.trace[0]!.value);
    assert.deepEqual(replay.journal, outcome.journal);
    assert.equal(hitsOf(dir, 'mirror'), 0);
    assert.equal(existsSync(join(dir, 'mirror.executions')), false);

    // A refused skill call on the promoted home (now the mirror) keeps its
    // named code, appends no entry, and touches no API.
    const denied = await createBrowserAgentRuntime({
      runId: 'run-federation-skill-deny',
      program: {
        dsl: 'federation-skill-deny',
        digest: 'federation-skill-deny-1',
        instructions: [{ pc: 0, id: 'd0', kind: 'call', tool: 'orders.create', args: { item: 'forbidden', amount: '5' } }],
      },
      transport: mirrorTransport,
    }).run();
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'E_SKILL_DELEGATE_DENIED');
    assert.equal(hitsOf(dir, 'mirror'), 0);

    // A namespaced registration executes once on the promoted home.
    const namespaced = await createBrowserAgentRuntime({
      runId: 'run-federation-skill-ns',
      program: {
        dsl: 'federation-skill-ns',
        digest: 'federation-skill-ns-1',
        instructions: [{ pc: 0, id: 'n0', kind: 'call', tool: 'orders-api/orders.create', args: { amount: '5' } }],
      },
      transport: mirrorTransport,
    }).run();
    assert.equal(namespaced.ok, true, JSON.stringify(namespaced));
    assert.equal(namespaced.counts.commits, 1);
    assert.equal(hitsOf(dir, 'mirror'), 2);
    assert.equal(readFileSync(join(dir, 'mirror.executions'), 'utf8').trim().split('\n').length, 1);

    // Step-up and approval refusals keep their named codes and append nothing.
    for (const [runId, item, code] of [
      ['run-federation-skill-scoped', 'scoped', 'E_SKILL_DELEGATE_INSUFFICIENT_SCOPE'],
      ['run-federation-skill-approval', 'approval', 'E_SKILL_DELEGATE_APPROVAL_REQUIRED'],
    ] as const) {
      const refused = await createBrowserAgentRuntime({
        runId,
        program: {
          dsl: runId,
          digest: `${runId}-1`,
          instructions: [{ pc: 0, id: 'r0', kind: 'call', tool: 'orders.create', args: { item } }],
        },
        transport: mirrorTransport,
      }).run();
      assert.equal(refused.ok, false);
      assert.equal(refused.code, code);
      assert.equal(refused.counts.commits, 0);
    }
    assert.equal(hitsOf(dir, 'mirror'), 2);
    const mirrorEntries = await request(`${mirrorUrl}/federation/entries`);
    assert.equal((mirrorEntries.json.entries as unknown[]).length, 2);
  } finally {
    for (const child of children.reverse()) await child.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
