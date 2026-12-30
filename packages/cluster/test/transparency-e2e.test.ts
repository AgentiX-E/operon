import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateClusterCerts, getFreePorts } from '@agentix-e/db-cluster/testing';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createTransparencyVerifier, transparencyLeafHash, verifyTransparencyConsistency, verifyTransparencyInclusion } = __sandbox;
type SignedTransparencyCheckpoint = __sandbox.SignedTransparencyCheckpoint;
type TransparencyConsistencyProof = __sandbox.TransparencyConsistencyProof;
type TransparencyInclusionProof = __sandbox.TransparencyInclusionProof;
type TransparencyLogEntry = __sandbox.TransparencyLogEntry;
type TransparencyLogLeaf = __sandbox.TransparencyLogLeaf;

const HERE = dirname(fileURLToPath(import.meta.url));
const NODE_SCRIPT = join(HERE, 'fixtures', 'transparency-node.mjs');
const ADMIN_TOKEN = 'transparency-admin-token';
const READ_TOKEN = 'transparency-read-token';
const LOG_ID = 'operon.e2e.transparency';
const KEY_ID = 'e2e-log-key';
const ZERO_HASH = '0'.repeat(64);
const EMPTY_ROOT = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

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

interface Appended {
  readonly index: number;
  readonly treeSize: number;
  readonly leafHash: string;
  readonly rootHash: string;
  readonly checkpoint: SignedTransparencyCheckpoint;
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
  readonly signerKey: string;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const envelopeOf = (reply: HttpReply): EnvelopeBody => reply.body as EnvelopeBody;
const problemOf = (reply: HttpReply): ProblemBody => reply.body as ProblemBody;
const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

function spawnNode(spec: NodeSpec): Promise<RunningNode> {
  const child = spawn(process.execPath, [NODE_SCRIPT], {
    env: {
      ...process.env,
      OPERON_TLOG_E2E_ID: String(spec.id),
      OPERON_TLOG_E2E_HTTP_PORT: String(spec.httpPort),
      OPERON_TLOG_E2E_RAFT_PORT: String(spec.raftPort),
      OPERON_TLOG_E2E_PEERS: JSON.stringify(spec.peers),
      OPERON_TLOG_E2E_DIR: spec.dir,
      OPERON_TLOG_E2E_CERT: spec.cert,
      OPERON_TLOG_E2E_KEY: spec.key,
      OPERON_TLOG_E2E_CA: spec.ca,
      OPERON_TLOG_E2E_ADMIN_TOKEN: ADMIN_TOKEN,
      OPERON_TLOG_E2E_READ_TOKEN: READ_TOKEN,
      OPERON_TLOG_E2E_LOG_ID: LOG_ID,
      OPERON_TLOG_E2E_KEY_ID: KEY_ID,
      OPERON_TLOG_E2E_SIGNER_KEY: spec.signerKey,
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
      reject(new Error(`transparency node ${spec.id} exited before ready (${String(code)}/${String(signal)}): ${stderr}`));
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
      headers['idempotency-key'] = idem ?? `tlog-e2e-auto-${requestCount}`;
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
        const reply = await httpCall(
          `${node.url}/control/transparency/checkpoint`, 'GET', { token: 'read' },
        );
        return { node, reply };
      } catch (error) {
        return { node, reply: null, error: String(error) };
      }
    }));
    const leaders = rows.filter((row) => row.reply?.status === 200);
    const followers = rows.filter((row) => row.reply?.status === 409
      && problemOf(row.reply).code === 'E_NOT_ORDERED');
    if (leaders.length === 1 && followers.length === nodes.length - 1) {
      return leaders[0]!.node;
    }
    last = rows.map((row) => `${row.node.id}:${row.reply === null
      ? `unreachable(${String((row as { error?: unknown }).error ?? '')})`
      : `${row.reply.status}/${String((row.reply.body as ProblemBody | null)?.code ?? '')}`}`).join(' ');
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
    const problemCode = (reply.body as ProblemBody | null)?.code;
    if ((reply.status === 409 && problemCode === 'E_NOT_ORDERED')
      || (reply.status === 503 && problemCode === 'E_DECISION_UNAVAILABLE')) continue;
    return { node: leader, reply };
  }
  throw new Error('leader refused every routing attempt');
}

test('three mTLS Raft processes order a transparency log with verifiable proofs across failover and restart', { timeout: 150000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'operon-transparency-cluster-'));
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

  const logKey = generateKeyPairSync('ed25519');
  const signerKeyPath = join(root, 'signer-key.pem');
  writeFileSync(signerKeyPath, logKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const verifier = createTransparencyVerifier({
    logId: LOG_ID,
    trustedKeys: {
      [KEY_ID]: logKey.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    },
  });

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
    signerKey: signerKeyPath,
  }));
  for (const spec of specs) mkdirSync(spec.dir, { recursive: true });

  let nodes: RunningNode[] = await Promise.all(specs.map((spec) => spawnNode(spec)));
  try {
    let leader = await probeLeader(nodes);

    const anonymous = await httpCall(`${leader.url}/control/transparency/checkpoint`, 'GET', { token: null });
    assert.equal(anonymous.status, 401);
    assert.equal(problemOf(anonymous).code, 'E_CLUSTER_UNAUTHENTICATED');
    const forbidden = await httpCall(`${leader.url}/control/transparency/entries`, 'POST', {
      token: 'read', body: { kind: 'audit.event', payload: { n: 0 } },
    });
    assert.equal(forbidden.status, 403);
    assert.equal(problemOf(forbidden).code, 'E_CLUSTER_FORBIDDEN');
    const queryRefused = await httpCall(
      `${leader.url}/control/transparency/checkpoint?extra=1`, 'GET', { token: 'read' },
    );
    assert.equal(queryRefused.status, 400);
    assert.equal(problemOf(queryRefused).code, 'E_CLUSTER_TRANSPARENCY_INPUT');

    const emptyReply = await httpCall(
      `${leader.url}/control/transparency/checkpoint`, 'GET', { token: 'read' },
    );
    assert.equal(emptyReply.status, 200);
    const emptyHead = envelopeOf(emptyReply).results[0] as SignedTransparencyCheckpoint;
    assert.equal(verifier.verify(emptyHead).treeSize, 0);
    assert.equal(emptyHead.rootHash, EMPTY_ROOT);

    const firstBody = {
      kind: 'permit.issued', payload: { permitId: 'permit-e2e-1', action: 'read:orders' },
    };
    const firstAppend = await onLeader(nodes, 'POST', '/control/transparency/entries', {
      body: firstBody, idem: 'tlog-e2e-first',
    });
    assert.equal(firstAppend.reply.status, 200);
    const first = envelopeOf(firstAppend.reply).results[0] as Appended;
    assert.equal(first.index, 0);
    assert.equal(first.treeSize, 1);
    assert.equal(first.rootHash, first.leafHash);
    assert.deepEqual(verifier.verify(first.checkpoint), {
      logId: LOG_ID,
      treeSize: 1,
      rootHash: first.rootHash,
      issuedAt: first.checkpoint.issuedAt,
    });
    assert.equal(first.leafHash, transparencyLeafHash({
      ...firstBody, recordedAt: first.checkpoint.issuedAt,
    }));
    leader = firstAppend.node;

    const secondBody = {
      kind: 'budget.reserved', payload: { capabilityId: 'cap-e2e-1', operationKey: 'op-1', amount: 4 },
    };
    const secondAppend = await onLeader(nodes, 'POST', '/control/transparency/entries', {
      body: secondBody, idem: 'tlog-e2e-second',
    });
    assert.equal(secondAppend.reply.status, 200);
    const second = envelopeOf(secondAppend.reply).results[0] as Appended;
    assert.equal(second.index, 1);
    assert.equal(second.treeSize, 2);
    assert.equal(verifier.verify(second.checkpoint).rootHash, second.rootHash);
    leader = secondAppend.node;

    const proofReply = await httpCall(
      `${leader.url}/control/transparency/proofs/inclusion/0`, 'GET', { token: 'read' },
    );
    assert.equal(proofReply.status, 200);
    const proof = envelopeOf(proofReply).results[0] as TransparencyInclusionProof;
    assert.equal(proof.treeSize, 2);
    assert.deepEqual(proof.path, [second.leafHash]);
    assert.doesNotThrow(() => verifyTransparencyInclusion(proof));
    const historicalReply = await httpCall(
      `${leader.url}/control/transparency/proofs/inclusion/0?treeSize=1`, 'GET', { token: 'read' },
    );
    assert.equal(historicalReply.status, 200);
    assert.equal(
      (envelopeOf(historicalReply).results[0] as TransparencyInclusionProof).rootHash, first.rootHash,
    );

    // Four concurrent appends against one leader: every winner gets a unique
    // ordered index and every losing compare replays against the winner.
    const concurrent = await Promise.all([0, 1, 2, 3].map((offset) => httpCall(
      `${leader.url}/control/transparency/entries`, 'POST', {
        body: {
          kind: 'authz.decision',
          payload: { decision: offset % 2 === 0 ? 'allow' : 'deny', subject: `user-${offset}` },
        },
        idem: `tlog-e2e-concurrent-${offset}`,
      },
    )));
    for (const reply of concurrent) assert.equal(reply.status, 200, JSON.stringify(reply));
    const concurrentResults = concurrent
      .map((reply) => envelopeOf(reply).results[0] as Appended)
      .sort((left, right) => left.index - right.index);
    assert.deepEqual(concurrentResults.map((entry) => entry.index), [2, 3, 4, 5]);
    assert.deepEqual(concurrentResults.map((entry) => entry.treeSize), [3, 4, 5, 6]);
    for (const entry of concurrentResults) {
      assert.equal(verifier.verify(entry.checkpoint).rootHash, entry.rootHash);
    }

    const finalHeadReply = await httpCall(
      `${leader.url}/control/transparency/checkpoint`, 'GET', { token: 'read' },
    );
    assert.equal(finalHeadReply.status, 200);
    const finalHead = envelopeOf(finalHeadReply).results[0] as SignedTransparencyCheckpoint;
    assert.equal(verifier.verify(finalHead).treeSize, 6);
    assert.equal(concurrentResults[concurrentResults.length - 1]!.index, 5);
    assert.equal(finalHead.rootHash, concurrentResults[concurrentResults.length - 1]!.rootHash);
    assert.equal(finalHead.treeSize, 6);

    const leafReply = await httpCall(
      `${leader.url}/control/transparency/entries/0`, 'GET', { token: 'read' },
    );
    assert.equal(leafReply.status, 200);
    const stored = envelopeOf(leafReply).results[0] as TransparencyLogLeaf;
    assert.equal(stored.index, 0);
    assert.equal(stored.leafHash, first.leafHash);
    assert.equal(stored.entry.kind, firstBody.kind);
    assert.deepEqual(stored.entry.payload, firstBody.payload);
    assert.equal(stored.entry.recordedAt, first.checkpoint.issuedAt);
    assert.equal(transparencyLeafHash(stored.entry), first.leafHash);
    const missingReply = await httpCall(
      `${leader.url}/control/transparency/entries/99`, 'GET', { token: 'read' },
    );
    assert.equal(missingReply.status, 200);
    assert.deepEqual(envelopeOf(missingReply).results, [null]);

    for (let index = 0; index < 6; index += 1) {
      const reply = await httpCall(
        `${leader.url}/control/transparency/proofs/inclusion/${index}`, 'GET', { token: 'read' },
      );
      assert.equal(reply.status, 200);
      const candidate = envelopeOf(reply).results[0] as TransparencyInclusionProof;
      assert.equal(candidate.treeSize, 6);
      assert.equal(candidate.rootHash, finalHead.rootHash);
      assert.doesNotThrow(() => verifyTransparencyInclusion(candidate));
    }

    const consistencyReply = await httpCall(
      `${leader.url}/control/transparency/proofs/consistency/1/6`, 'GET', { token: 'read' },
    );
    assert.equal(consistencyReply.status, 200);
    const consistency = envelopeOf(consistencyReply).results[0] as TransparencyConsistencyProof;
    assert.equal(consistency.firstRootHash, first.rootHash);
    assert.equal(consistency.secondRootHash, finalHead.rootHash);
    assert.doesNotThrow(() => verifyTransparencyConsistency(consistency));
    const equalReply = await httpCall(
      `${leader.url}/control/transparency/proofs/consistency/6/6`, 'GET', { token: 'read' },
    );
    assert.equal(equalReply.status, 200);
    assert.deepEqual((envelopeOf(equalReply).results[0] as TransparencyConsistencyProof).path, []);

    // Counterfactuals: tampered proofs and checkpoints never verify.
    assert.throws(
      () => verifyTransparencyInclusion({ ...proof, path: [ZERO_HASH] }),
      (error) => codeOf(error) === 'E_APPROVAL_MISMATCH',
    );
    assert.throws(
      () => verifyTransparencyConsistency({ ...consistency, secondRootHash: ZERO_HASH }),
      (error) => codeOf(error) === 'E_APPROVAL_MISMATCH',
    );
    assert.throws(
      () => verifier.verify({ ...finalHead, treeSize: 7 }),
      (error) => codeOf(error) === 'E_APPROVAL_FORGED',
    );

    // Closed route inputs and domain refusals through the real HTTP edge.
    for (const [method, path, options, status, code] of [
      ['GET', '/control/transparency/entries/-1', { token: 'read' }, 400, 'E_CLUSTER_TRANSPARENCY_INPUT'],
      ['GET', '/control/transparency/entries/abc', { token: 'read' }, 400, 'E_CLUSTER_TRANSPARENCY_INPUT'],
      ['GET', '/control/transparency/proofs/inclusion/0?treeSize=0', { token: 'read' }, 400, 'E_CLUSTER_TRANSPARENCY_INPUT'],
      ['GET', '/control/transparency/proofs/inclusion/0?extra=1', { token: 'read' }, 400, 'E_CLUSTER_TRANSPARENCY_INPUT'],
      ['POST', '/control/transparency/entries', { body: { kind: 'audit.event', payload: 1, extra: 1 } }, 400, 'E_CLUSTER_TRANSPARENCY_INPUT'],
      ['POST', '/control/transparency/entries', { body: { kind: 'audit.event' } }, 400, 'E_CLUSTER_TRANSPARENCY_INPUT'],
      ['POST', '/control/transparency/entries', { body: { kind: 'Bad Kind', payload: 1 } }, 400, 'E_EGRESS_BAD_REQUEST'],
      ['GET', '/control/transparency/proofs/consistency/1/9', { token: 'read' }, 400, 'E_EGRESS_BAD_REQUEST'],
      ['GET', '/control/transparency/proofs/consistency/2/1', { token: 'read' }, 400, 'E_EGRESS_BAD_REQUEST'],
    ] as Array<readonly [string, string, RequestOptions, number, string]>) {
      const reply = await httpCall(`${leader.url}${path}`, method, options);
      assert.equal(reply.status, status, `${method} ${path}`);
      assert.equal(problemOf(reply).code, code, `${method} ${path}`);
    }

    // Kill the leader: the survivors elect a new leader and serve the same
    // signed tree, then extend it.
    const failedLeader = leader;
    await stopNode(failedLeader);
    const survivors = nodes.filter((node) => node.id !== failedLeader.id);
    const nextLeader = await probeLeader(survivors);
    const failoverHeadReply = await httpCall(
      `${nextLeader.url}/control/transparency/checkpoint`, 'GET', { token: 'read' },
    );
    assert.equal(failoverHeadReply.status, 200);
    const failoverHead = envelopeOf(failoverHeadReply).results[0] as SignedTransparencyCheckpoint;
    assert.equal(verifier.verify(failoverHead).treeSize, 6);
    assert.equal(failoverHead.rootHash, finalHead.rootHash);

    const failoverAppend = await onLeader(survivors, 'POST', '/control/transparency/entries', {
      body: { kind: 'permit.revoked', payload: { permitId: 'permit-e2e-1' } },
      idem: 'tlog-e2e-failover',
    });
    assert.equal(failoverAppend.reply.status, 200);
    const seventh = envelopeOf(failoverAppend.reply).results[0] as Appended;
    assert.equal(seventh.index, 6);
    assert.equal(seventh.treeSize, 7);
    const failoverProofReply = await httpCall(
      `${failoverAppend.node.url}/control/transparency/proofs/inclusion/0`, 'GET', { token: 'read' },
    );
    assert.equal(failoverProofReply.status, 200);
    assert.doesNotThrow(() => verifyTransparencyInclusion(
      envelopeOf(failoverProofReply).results[0],
    ));
    const failoverConsistencyReply = await httpCall(
      `${failoverAppend.node.url}/control/transparency/proofs/consistency/6/7`, 'GET', { token: 'read' },
    );
    assert.equal(failoverConsistencyReply.status, 200);
    const failoverConsistency = envelopeOf(failoverConsistencyReply).results[0] as TransparencyConsistencyProof;
    assert.equal(failoverConsistency.firstRootHash, finalHead.rootHash);
    assert.equal(failoverConsistency.secondRootHash, seventh.rootHash);
    assert.doesNotThrow(() => verifyTransparencyConsistency(failoverConsistency));

    // Restart all three on the same directories and ports: the tree and its
    // entries come back from the persisted Raft log and snapshots.
    for (const node of survivors) await stopNode(node);
    nodes = await Promise.all(specs.map((spec) => spawnNode(spec)));
    const restartedLeader = await probeLeader(nodes);
    const restartedHeadReply = await httpCall(
      `${restartedLeader.url}/control/transparency/checkpoint`, 'GET', { token: 'read' },
    );
    assert.equal(restartedHeadReply.status, 200);
    const restartedHead = envelopeOf(restartedHeadReply).results[0] as SignedTransparencyCheckpoint;
    assert.equal(verifier.verify(restartedHead).treeSize, 7);
    assert.equal(restartedHead.rootHash, seventh.rootHash);
    const restartedLeafReply = await httpCall(
      `${restartedLeader.url}/control/transparency/entries/0`, 'GET', { token: 'read' },
    );
    assert.equal(restartedLeafReply.status, 200);
    assert.equal(
      (envelopeOf(restartedLeafReply).results[0] as TransparencyLogLeaf).leafHash, first.leafHash,
    );
    const restartProofReply = await httpCall(
      `${restartedLeader.url}/control/transparency/proofs/inclusion/0`, 'GET', { token: 'read' },
    );
    assert.equal(restartProofReply.status, 200);
    assert.doesNotThrow(() => verifyTransparencyInclusion(envelopeOf(restartProofReply).results[0]));

    const finalAppend = await onLeader(nodes, 'POST', '/control/transparency/entries', {
      body: { kind: 'audit.checkpoint', payload: { marker: 'after-restart' } },
      idem: 'tlog-e2e-after-restart',
    });
    assert.equal(finalAppend.reply.status, 200);
    const eighth = envelopeOf(finalAppend.reply).results[0] as Appended;
    assert.equal(eighth.index, 7);
    assert.equal(eighth.treeSize, 8);
    const lastConsistencyReply = await httpCall(
      `${finalAppend.node.url}/control/transparency/proofs/consistency/7/8`, 'GET', { token: 'read' },
    );
    assert.equal(lastConsistencyReply.status, 200);
    const lastConsistency = envelopeOf(lastConsistencyReply).results[0] as TransparencyConsistencyProof;
    assert.equal(lastConsistency.firstRootHash, seventh.rootHash);
    assert.equal(lastConsistency.secondRootHash, eighth.rootHash);
    assert.doesNotThrow(() => verifyTransparencyConsistency(lastConsistency));
    const lastLeaf = (await httpCall(
      `${finalAppend.node.url}/control/transparency/entries/0`, 'GET', { token: 'read' },
    ));
    assert.equal(lastLeaf.status, 200);
    const lastInclusionReply = await httpCall(
      `${finalAppend.node.url}/control/transparency/proofs/inclusion/0`, 'GET', { token: 'read' },
    );
    assert.equal(lastInclusionReply.status, 200);
    const lastInclusion = envelopeOf(lastInclusionReply).results[0] as TransparencyInclusionProof;
    assert.equal(lastInclusion.rootHash, eighth.rootHash);
    assert.equal(lastInclusion.treeSize, 8);
    assert.doesNotThrow(() => verifyTransparencyInclusion(lastInclusion));
    const persistedEntry = (envelopeOf(lastLeaf).results[0] as {
      readonly entry: TransparencyLogEntry; readonly leafHash: string;
    });
    assert.equal(persistedEntry.leafHash, first.leafHash);
    assert.equal(transparencyLeafHash(persistedEntry.entry), first.leafHash);
  } finally {
    await Promise.all(nodes.map((node) => stopNode(node)));
    tlsClient = null;
  }
});
