import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateClusterCerts, getFreePorts } from '@agentix-e/db-cluster/testing';

const HERE = dirname(fileURLToPath(import.meta.url));
const NODE_SCRIPT = join(HERE, 'fixtures', 'budget-node.mjs');
const ADMIN_TOKEN = 'budget-admin-token';
const READ_TOKEN = 'budget-read-token';

interface EnvelopeBody {
  readonly results: readonly unknown[];
  readonly applied: number;
  readonly degraded: boolean;
  readonly checks: Record<string, unknown>;
  readonly explain: Record<string, unknown>;
}

interface ProblemBody {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
}

interface HttpReply {
  readonly status: number;
  readonly body: unknown;
}

interface RunningNode {
  readonly id: number;
  readonly child: ChildProcess;
  readonly url: string;
  readonly httpPort: number;
  readonly raftPort: number;
  readonly dir: string;
  stderr: string;
  exited: Promise<void>;
}

interface NodeSpec {
  readonly id: number;
  readonly httpPort: number;
  readonly raftPort: number;
  readonly peers: ReadonlyArray<{ readonly id: number; readonly raftPort: number }>;
  readonly dir: string;
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function spawnNode(spec: NodeSpec): Promise<RunningNode> {
  const child = spawn(process.execPath, [NODE_SCRIPT], {
    env: {
      ...process.env,
      OPERON_BUDGET_E2E_ID: String(spec.id),
      OPERON_BUDGET_E2E_HTTP_PORT: String(spec.httpPort),
      OPERON_BUDGET_E2E_RAFT_PORT: String(spec.raftPort),
      OPERON_BUDGET_E2E_PEERS: JSON.stringify(spec.peers),
      OPERON_BUDGET_E2E_DIR: spec.dir,
      OPERON_BUDGET_E2E_CERT: spec.cert,
      OPERON_BUDGET_E2E_KEY: spec.key,
      OPERON_BUDGET_E2E_CA: spec.ca,
      OPERON_BUDGET_E2E_ADMIN_TOKEN: ADMIN_TOKEN,
      OPERON_BUDGET_E2E_READ_TOKEN: READ_TOKEN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  return new Promise((resolve, reject) => {
    let buffered = '';
    let settled = false;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      buffered += chunk.toString('utf8');
      for (;;) {
        const newline = buffered.indexOf('\n');
        if (newline === -1) return;
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const ready = parsed as { url?: unknown; id?: unknown };
        if (typeof ready.url !== 'string' || ready.id !== spec.id) continue;
        settled = true;
        resolve({
          id: spec.id, child, url: ready.url.replace('//127.0.0.1', '//localhost'),
          httpPort: spec.httpPort, raftPort: spec.raftPort,
          dir: spec.dir, get stderr() { return stderr; }, exited,
        });
        return;
      }
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      reject(new Error(`budget node ${spec.id} exited before ready (${String(code)}/${String(signal)}): ${stderr}`));
    });
  });
}

async function stopNode(node: RunningNode, signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
  if (node.child.exitCode === null && node.child.signalCode === null) {
    node.child.kill(signal);
    await node.exited;
  }
}

interface RequestOptions {
  readonly token?: 'admin' | 'read' | null;
  readonly body?: unknown;
  readonly idem?: string;
}

let tlsClient: { readonly cert: string; readonly key: string; readonly ca: string } | null = null;
let requestCount = 0;

function httpCall(
  url: string, method: string, { token = 'admin', body, idem }: RequestOptions = {},
): Promise<HttpReply> {
  if (tlsClient === null) throw new Error('TLS client material is not configured');
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = httpsRequest(url, {
      method,
      cert: tlsClient!.cert,
      key: tlsClient!.key,
      ca: tlsClient!.ca,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try {
          parsed = text.length === 0 ? null : JSON.parse(text);
        } catch {
          parsed = text;
        }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    const headers: Record<string, string> = {};
    if (token !== null) headers.authorization = `Bearer ${token === 'admin' ? ADMIN_TOKEN : READ_TOKEN}`;
    if (payload !== null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(payload));
    }
    if (method !== 'GET') {
      requestCount += 1;
      headers['idempotency-key'] = idem ?? `e2e-auto-${requestCount}`;
    }
    for (const [name, value] of Object.entries(headers)) req.setHeader(name, value);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function probeLeader(nodes: readonly RunningNode[], timeoutMs = 45000): Promise<RunningNode> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const rows = await Promise.all(nodes.map(async (node) => {
      try {
        const reply = await httpCall(`${node.url}/control/budgets/digest`, 'GET', { token: 'read' });
        return { node, reply };
      } catch (error) {
        return { node, reply: null, error: String(error) };
      }
    }));
    const leaders = rows.filter((row) => row.reply?.status === 200);
    const followers = rows.filter((row) => row.reply?.status === 409
      && (row.reply.body as ProblemBody | null)?.code === 'E_NOT_ORDERED');
    if (leaders.length === 1 && followers.length === nodes.length - 1) {
      return leaders[0]!.node;
    }
    last = rows.map((row) => `${row.node.id}:${row.reply === null ? `unreachable(${String((row as { error?: unknown }).error ?? '')})` : row.reply.status}`
      + `${row.reply === null ? '' : `/${String((row.reply.body as ProblemBody | null)?.code ?? '')}`}`).join(' ');
    await sleep(150);
  }
  throw new Error(`no single leader converged: ${last}`);
}

async function onLeader(
  nodes: readonly RunningNode[], method: string, path: string, options: RequestOptions = {},
): Promise<{ readonly node: RunningNode; readonly reply: HttpReply }> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const leader = await probeLeader(nodes);
    const reply = await httpCall(`${leader.url}${path}`, method, options);
    const code = (reply.body as ProblemBody | null)?.code;
    if (reply.status === 409 && code === 'E_NOT_ORDERED') continue;
    return { node: leader, reply };
  }
  throw new Error('leader refused every routing attempt');
}

const envelopeOf = (reply: HttpReply): EnvelopeBody => reply.body as EnvelopeBody;
const problemOf = (reply: HttpReply): ProblemBody => reply.body as ProblemBody;

test('three mTLS Raft processes order a consensus spend budget across failover and a full restart', { timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'operon-budget-cluster-'));
  const certs = generateClusterCerts(3);
  const caPath = join(root, 'ca.pem');
  writeFileSync(caPath, certs.caPem);
  const files = certs.nodes.map((bundle, index) => {
    const cert = join(root, `node-${index + 1}.crt`);
    const key = join(root, `node-${index + 1}.key`);
    writeFileSync(cert, bundle.cert);
    writeFileSync(key, bundle.key);
    return { cert, key };
  });
  tlsClient = {
    cert: readFileSync(files[0]!.cert, 'utf8'),
    key: readFileSync(files[0]!.key, 'utf8'),
    ca: readFileSync(caPath, 'utf8'),
  };

  const ports = await getFreePorts(6);
  const httpPorts = ports.slice(0, 3);
  const raftPorts = ports.slice(3);
  const peers = [1, 2, 3].map((id, index) => ({ id, raftPort: raftPorts[index]! }));
  const specs: NodeSpec[] = [1, 2, 3].map((id, index) => ({
    id,
    httpPort: httpPorts[index]!,
    raftPort: raftPorts[index]!,
    peers,
    dir: join(root, `node-${id}`),
    cert: files[index]!.cert,
    key: files[index]!.key,
    ca: caPath,
  }));
  for (const spec of specs) mkdirSync(spec.dir, { recursive: true });

  let nodes: RunningNode[] = await Promise.all(specs.map((spec) => spawnNode(spec)));
  try {
    let leader = await probeLeader(nodes);

    const anonymous = await httpCall(`${leader.url}/control/budgets/digest`, 'GET', { token: null });
    assert.equal(anonymous.status, 401);
    assert.equal(problemOf(anonymous).code, 'E_CLUSTER_UNAUTHENTICATED');
    const forbidden = await httpCall(`${leader.url}/control/budgets/capabilities`, 'POST', {
      token: 'read', body: { capabilityId: 'e2e-budget', total: 10 },
    });
    assert.equal(forbidden.status, 403);
    assert.equal(problemOf(forbidden).code, 'E_CLUSTER_FORBIDDEN');
    const queryRefused = await httpCall(`${leader.url}/control/budgets/digest?extra=1`, 'GET', { token: 'read' });
    assert.equal(queryRefused.status, 400);
    assert.equal(problemOf(queryRefused).code, 'E_CLUSTER_BUDGET_INPUT');

    const registered = await onLeader(nodes, 'POST', '/control/budgets/capabilities', {
      body: { capabilityId: 'e2e-budget', total: 10 }, idem: 'e2e-register',
    });
    assert.equal(registered.reply.status, 200);
    const rootView = envelopeOf(registered.reply).results[0] as { remaining: number };
    assert.equal(rootView.remaining, 10);
    leader = registered.node;

    // Four concurrent reservations of four against ten: exactly two win and the
    // losers receive the named budget refusal rather than an overspend.
    const attempts = await Promise.all([0, 1, 2, 3].map((index) => httpCall(
      `${leader.url}/control/budgets/capabilities/e2e-budget/reserve`, 'POST', {
        body: { operationKey: `op-${index}`, amount: 4 }, idem: `e2e-reserve-${index}`,
      },
    )));
    const winners = attempts.filter((reply) => reply.status === 200);
    const losers = attempts.filter((reply) => reply.status === 409);
    assert.equal(winners.length, 2, JSON.stringify(attempts));
    assert.equal(losers.length, 2, JSON.stringify(attempts));
    for (const loser of losers) assert.equal(problemOf(loser).code, 'E_GATE_BUDGET');
    const reservations = winners.map((reply) => envelopeOf(reply).results[0] as {
      readonly capabilityId: string; readonly operationKey: string; readonly token: string;
    });
    assert.deepEqual(
      reservations.map((entry) => entry.capabilityId), ['e2e-budget', 'e2e-budget'],
    );
    const first = reservations[0]!;
    const second = reservations[1]!;

    const reservedState = await httpCall(`${leader.url}/control/budgets/state`, 'GET', { token: 'read' });
    assert.equal(reservedState.status, 200);
    const reservedValue = envelopeOf(reservedState).results[0] as {
      capabilities: Record<string, { total: number; reserved: number; consumed: number; allocated: number }>;
      operations: Record<string, Record<string, unknown>>;
    };
    assert.equal(reservedValue.capabilities['e2e-budget']!.reserved, 8);
    const reservedCap = reservedValue.capabilities['e2e-budget']!;
    assert.equal(reservedCap.total - reservedCap.consumed - reservedCap.reserved - reservedCap.allocated, 2);
    assert.equal(Object.keys(reservedValue.operations['e2e-budget']!).length, 2);

    const inspected = await httpCall(
      `${leader.url}/control/budgets/capabilities/e2e-budget/operations/${first.operationKey}`,
      'GET', { token: 'read' },
    );
    assert.equal(inspected.status, 200);
    assert.equal((envelopeOf(inspected).results[0] as { state: string }).state, 'reserved');
    const unknown = await httpCall(
      `${leader.url}/control/budgets/capabilities/e2e-budget/operations/absent`,
      'GET', { token: 'read' },
    );
    assert.deepEqual(envelopeOf(unknown).results, [null]);

    const forged = await httpCall(
      `${leader.url}/control/budgets/capabilities/e2e-budget/operations/${first.operationKey}/commit`,
      'POST', { body: { token: 'A'.repeat(24), outcome: 'executed' } },
    );
    assert.equal(forged.status, 403);
    assert.equal(problemOf(forged).code, 'E_APPROVAL_FORGED');
    const committed = await httpCall(
      `${leader.url}/control/budgets/capabilities/e2e-budget/operations/${first.operationKey}/commit`,
      'POST', { body: { token: first.token, outcome: 'executed' }, idem: 'e2e-commit-first' },
    );
    assert.equal(committed.status, 200);
    assert.equal((envelopeOf(committed).results[0] as { state: string }).state, 'executed');
    const replayCommit = await httpCall(
      `${leader.url}/control/budgets/capabilities/e2e-budget/operations/${first.operationKey}/commit`,
      'POST', { body: { token: first.token, outcome: 'executed' }, idem: 'e2e-commit-first-again' },
    );
    assert.equal(replayCommit.status, 409);
    assert.equal(problemOf(replayCommit).code, 'E_APPROVAL_REPLAY');

    const released = await httpCall(
      `${leader.url}/control/budgets/capabilities/e2e-budget/operations/${second.operationKey}/reconcile`,
      'POST', { body: { outcome: 'not-entered' }, idem: 'e2e-reconcile-second' },
    );
    assert.equal(released.status, 200);
    assert.equal((envelopeOf(released).results[0] as { state: string }).state, 'not-entered');

    const tail = await httpCall(
      `${leader.url}/control/budgets/capabilities/e2e-budget/reserve`, 'POST', {
        body: { operationKey: 'op-tail', amount: 6 }, idem: 'e2e-reserve-tail',
      },
    );
    assert.equal(tail.status, 200);
    const tailToken = (envelopeOf(tail).results[0] as { token: string }).token;
    const tailCommitted = await httpCall(
      `${leader.url}/control/budgets/capabilities/e2e-budget/operations/op-tail/commit`,
      'POST', { body: { token: tailToken, outcome: 'executed' }, idem: 'e2e-commit-tail' },
    );
    assert.equal(tailCommitted.status, 200);
    const exhausted = await httpCall(
      `${leader.url}/control/budgets/capabilities/e2e-budget/reserve`, 'POST', {
        body: { operationKey: 'op-over', amount: 1 }, idem: 'e2e-reserve-over',
      },
    );
    assert.equal(exhausted.status, 409);
    assert.equal(problemOf(exhausted).code, 'E_GATE_BUDGET');

    const finalDigestReply = await httpCall(`${leader.url}/control/budgets/digest`, 'GET', { token: 'read' });
    assert.equal(finalDigestReply.status, 200);
    const finalDigest = envelopeOf(finalDigestReply).results[0];
    assert.match(String(finalDigest), /^[0-9a-f]{64}$/);
    const finalStateReply = await httpCall(`${leader.url}/control/budgets/state`, 'GET', { token: 'read' });
    const finalState = envelopeOf(finalStateReply).results[0] as {
      capabilities: Record<string, { total: number; consumed: number; reserved: number; allocated: number }>;
    };
    assert.equal(finalState.capabilities['e2e-budget']!.consumed, 10);
    assert.equal(finalState.capabilities['e2e-budget']!.reserved, 0);
    const finalCap = finalState.capabilities['e2e-budget']!;
    assert.equal(finalCap.total - finalCap.consumed - finalCap.reserved - finalCap.allocated, 0);

    // Kill the leader: the two survivors elect a new one and serve the state
    // that was ordered before the failure.
    const failedLeader = leader;
    await stopNode(failedLeader);
    const survivors = nodes.filter((node) => node.id !== failedLeader.id);
    const nextLeader = await probeLeader(survivors);
    const failedOverDigest = await httpCall(`${nextLeader.url}/control/budgets/digest`, 'GET', { token: 'read' });
    assert.equal(failedOverDigest.status, 200);
    assert.equal(envelopeOf(failedOverDigest).results[0], finalDigest);
    const failedOverState = await httpCall(`${nextLeader.url}/control/budgets/state`, 'GET', { token: 'read' });
    const failedOverValue = envelopeOf(failedOverState).results[0] as {
      capabilities: Record<string, { consumed: number }>;
    };
    assert.equal(failedOverValue.capabilities['e2e-budget']!.consumed, 10);
    const afterFailover = await httpCall(
      `${nextLeader.url}/control/budgets/capabilities/e2e-budget/reserve`, 'POST', {
        body: { operationKey: 'op-after-failover', amount: 1 }, idem: 'e2e-reserve-after-failover',
      },
    );
    assert.equal(afterFailover.status, 409);
    assert.equal(problemOf(afterFailover).code, 'E_GATE_BUDGET');

    // Restart all three on the same directories and ports: the replicated
    // decisions must come back from the persisted Raft log and snapshots.
    for (const node of survivors) await stopNode(node);
    nodes = await Promise.all(specs.map((spec) => spawnNode(spec)));
    const restartedLeader = await probeLeader(nodes);
    const restartedDigest = await httpCall(
      `${restartedLeader.url}/control/budgets/digest`, 'GET', { token: 'read' },
    );
    assert.equal(restartedDigest.status, 200);
    assert.equal(envelopeOf(restartedDigest).results[0], finalDigest);
    const restartedState = await httpCall(
      `${restartedLeader.url}/control/budgets/state`, 'GET', { token: 'read' },
    );
    const restartedValue = envelopeOf(restartedState).results[0] as {
      capabilities: Record<string, { total: number; consumed: number; reserved: number; allocated: number }>;
    };
    assert.equal(restartedValue.capabilities['e2e-budget']!.consumed, 10);
    const restartedCap = restartedValue.capabilities['e2e-budget']!;
    assert.equal(restartedCap.total - restartedCap.consumed - restartedCap.reserved - restartedCap.allocated, 0);
    const afterRestart = await httpCall(
      `${restartedLeader.url}/control/budgets/capabilities/e2e-budget/reserve`, 'POST', {
        body: { operationKey: 'op-after-restart', amount: 1 }, idem: 'e2e-reserve-after-restart',
      },
    );
    assert.equal(afterRestart.status, 409);
    assert.equal(problemOf(afterRestart).code, 'E_GATE_BUDGET');
  } finally {
    await Promise.all(nodes.map((node) => stopNode(node)));
    tlsClient = null;
  }
});
