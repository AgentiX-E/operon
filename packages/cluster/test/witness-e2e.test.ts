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
const { createTransparencyGossipMonitor, createTransparencyNoteSigner, transparencyOriginHash, verifyTransparencyCosignedCheckpoint } = __sandbox;
type SignedTransparencyCheckpoint = __sandbox.SignedTransparencyCheckpoint;
type TransparencyConsistencyProof = __sandbox.TransparencyConsistencyProof;

const HERE = dirname(fileURLToPath(import.meta.url));
const NODE_SCRIPT = join(HERE, 'fixtures', 'witness-node.mjs');
const ADMIN_TOKEN = 'witness-admin-token';
const READ_TOKEN = 'witness-read-token';
const LOG_ID = 'operon.e2e.witness-log';
const UNKNOWN_LOG_ID = 'operon.e2e.unknown-log';
const KEY_ID = 'witness-e2e-log-key';
const WITNESS_NAME = 'operon.e2e.witness';
const EMPTY_ROOT = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const EM_DASH = '\u2014';
const COSIGNED_PREFIX = `${EM_DASH} ${WITNESS_NAME} `;

interface EnvelopeBody {
  readonly results: readonly unknown[];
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

interface WitnessReply {
  readonly status: number;
  readonly body: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

interface RunningNode {
  readonly id: number;
  readonly child: ChildProcess;
  readonly url: string;
  readonly witnessUrl: string;
  readonly httpPort: number;
  readonly raftPort: number;
  readonly witnessPort: number;
  readonly dir: string;
  stderr: string;
  exited: Promise<void>;
}

interface NodeSpec {
  readonly id: number;
  readonly httpPort: number;
  readonly raftPort: number;
  readonly witnessPort: number;
  readonly peers: ReadonlyArray<{ readonly id: number; readonly raftPort: number }>;
  readonly dir: string;
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
  readonly logSignerKey: string;
  readonly witnessKey: string;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const envelopeOf = (reply: HttpReply): EnvelopeBody => reply.body as EnvelopeBody;
const problemOf = (reply: HttpReply): ProblemBody => reply.body as ProblemBody;
const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const hexToBase64 = (hex: string): string => Buffer.from(hex, 'hex').toString('base64');

function spawnNode(spec: NodeSpec): Promise<RunningNode> {
  const child = spawn(process.execPath, [NODE_SCRIPT], {
    env: {
      ...process.env,
      OPERON_WITNESS_E2E_ID: String(spec.id),
      OPERON_WITNESS_E2E_RAFT_PORT: String(spec.raftPort),
      OPERON_WITNESS_E2E_HTTP_PORT: String(spec.httpPort),
      OPERON_WITNESS_E2E_WITNESS_PORT: String(spec.witnessPort),
      OPERON_WITNESS_E2E_PEERS: JSON.stringify(spec.peers),
      OPERON_WITNESS_E2E_DIR: spec.dir,
      OPERON_WITNESS_E2E_CERT: spec.cert,
      OPERON_WITNESS_E2E_KEY: spec.key,
      OPERON_WITNESS_E2E_CA: spec.ca,
      OPERON_WITNESS_E2E_ADMIN_TOKEN: ADMIN_TOKEN,
      OPERON_WITNESS_E2E_READ_TOKEN: READ_TOKEN,
      OPERON_WITNESS_E2E_LOG_ID: LOG_ID,
      OPERON_WITNESS_E2E_KEY_ID: KEY_ID,
      OPERON_WITNESS_E2E_LOG_SIGNER_KEY: spec.logSignerKey,
      OPERON_WITNESS_E2E_WITNESS_NAME: WITNESS_NAME,
      OPERON_WITNESS_E2E_WITNESS_KEY: spec.witnessKey,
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
        const ready = parsed as { url?: unknown; witnessUrl?: unknown; id?: unknown };
        if (typeof ready.url !== 'string' || typeof ready.witnessUrl !== 'string'
          || ready.id !== spec.id) continue;
        settled = true;
        const localhost = (value: string): string => value.replace('//127.0.0.1', '//localhost');
        resolve({
          id: spec.id, child, url: localhost(ready.url),
          witnessUrl: localhost(ready.witnessUrl as string),
          httpPort: spec.httpPort, raftPort: spec.raftPort, witnessPort: spec.witnessPort,
          dir: spec.dir, get stderr() { return stderr; }, exited,
        });
        return;
      }
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      reject(new Error(`witness node ${spec.id} exited before ready (${String(code)}/${String(signal)}): ${stderr}`));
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
      headers['idempotency-key'] = idem ?? `witness-e2e-auto-${requestCount}`;
    }
    for (const [name, value] of Object.entries(headers)) req.setHeader(name, value);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function witnessCall(
  url: string, method: string, body = '', clientCert = true,
): Promise<WitnessReply> {
  if (tlsClient === null) throw new Error('TLS client material is not configured');
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, {
      method,
      ...(clientCert ? { cert: tlsClient!.cert, key: tlsClient!.key } : {}),
      ca: tlsClient!.ca,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          headers: res.headers,
        });
      });
    });
    req.on('error', reject);
    if (method !== 'GET') {
      req.setHeader('content-type', 'text/plain; charset=utf-8');
      req.setHeader('content-length', String(Buffer.byteLength(body)));
    }
    if (body.length !== 0) req.write(body);
    req.end();
  });
}

/** Build a C2SP witness add-checkpoint request with an optional consistency proof. */
function addCheckpointRequest(
  oldSize: number, note: string, proofBase64: readonly string[] = [],
): string {
  const header = [`old ${oldSize}`, ...proofBase64].join('\n');
  return `${header}\n\n${note}`;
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
    const problemCode = problemOf(reply).code;
    if ((reply.status === 409 && problemCode === 'E_NOT_ORDERED')
      || (reply.status === 503 && problemCode === 'E_DECISION_UNAVAILABLE')) continue;
    return { node: leader, reply };
  }
  throw new Error('leader refused every routing attempt');
}

let activeWitnessPool: readonly RunningNode[] = [];

/** Call the witness surface of the current leader, retrying a retryable 503. */
async function onWitness(path: string, method: string, body = ''): Promise<WitnessReply> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const leader = await probeLeader(activeWitnessPool);
    const reply = await witnessCall(`${leader.witnessUrl}${path}`, method, body);
    if (reply.status === 503) {
      await sleep(150);
      continue;
    }
    return reply;
  }
  throw new Error('witness refused every routing attempt');
}

async function appendEntry(
  nodes: readonly RunningNode[], kind: string, idem: string,
): Promise<{ readonly node: RunningNode; readonly appended: Appended }> {
  const result = await onLeader(nodes, 'POST', '/control/transparency/entries', {
    body: { kind, payload: { marker: idem } }, idem,
  });
  assert.equal(result.reply.status, 200, JSON.stringify(result.reply));
  return { node: result.node, appended: envelopeOf(result.reply).results[0] as Appended };
}

async function consistencyProof(
  leaderUrl: string, first: number, second: number,
): Promise<TransparencyConsistencyProof> {
  const reply = await httpCall(
    `${leaderUrl}/control/transparency/proofs/consistency/${first}/${second}`, 'GET', { token: 'read' },
  );
  assert.equal(reply.status, 200, `consistency ${first}->${second}: ${JSON.stringify(reply)}`);
  return envelopeOf(reply).results[0] as TransparencyConsistencyProof;
}

test('three mTLS Raft processes share a witness that cosigns checkpoints and exposes split-view evidence', { timeout: 180000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'operon-witness-cluster-'));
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
  const forgedKey = generateKeyPairSync('ed25519');
  const witnessKey = generateKeyPairSync('ed25519');
  const logPrivatePem = logKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const logPublicPem = logKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const forgedPrivatePem = forgedKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const witnessPublicPem = witnessKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const logSignerKeyPath = join(root, 'log-signer-key.pem');
  const witnessKeyPath = join(root, 'witness-key.pem');
  writeFileSync(logSignerKeyPath, logPrivatePem);
  writeFileSync(
    witnessKeyPath, witnessKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  );

  const noteSigner = createTransparencyNoteSigner({ origin: LOG_ID, privateKey: logPrivatePem });
  const forgedSigner = createTransparencyNoteSigner({ origin: LOG_ID, privateKey: forgedPrivatePem });
  const unknownSigner = createTransparencyNoteSigner({ origin: UNKNOWN_LOG_ID, privateKey: logPrivatePem });
  const originHash = transparencyOriginHash(LOG_ID);
  const trusted = {
    logs: { [LOG_ID]: logPublicPem },
    witnesses: { [WITNESS_NAME]: witnessPublicPem },
  };

  const ports = await getFreePorts(9);
  const httpPorts = ports.slice(0, 3);
  const raftPorts = ports.slice(3, 6);
  const witnessPorts = ports.slice(6, 9);
  const peers = [1, 2, 3].map((id, index) => ({ id, raftPort: raftPorts[index]! }));
  const specs: NodeSpec[] = [1, 2, 3].map((id, index) => ({
    id,
    httpPort: httpPorts[index]!,
    raftPort: raftPorts[index]!,
    witnessPort: witnessPorts[index]!,
    peers,
    dir: join(root, `node-${id}`),
    cert: files[index]!.cert,
    key: files[index]!.key,
    ca: caPath,
    logSignerKey: logSignerKeyPath,
    witnessKey: witnessKeyPath,
  }));
  for (const spec of specs) mkdirSync(spec.dir, { recursive: true });

  let nodes: RunningNode[] = await Promise.all(specs.map((spec) => spawnNode(spec)));
  activeWitnessPool = nodes;
  try {
    let leader = await probeLeader(nodes);
    const addUrl = `${leader.witnessUrl}/add-checkpoint`;

    // The witness listener enforces mutual TLS: a client without the cluster CA
    // certificate cannot even complete a request.
    await assert.rejects(() => witnessCall(addUrl, 'POST', 'old 0\n\n', false));

    // Closed witness surface: wrong methods, unknown path, missing state, malformed body.
    const wrongMethodAdd = await onWitness('/add-checkpoint', 'GET');
    assert.equal(wrongMethodAdd.status, 405);
    assert.equal(wrongMethodAdd.headers.allow, 'POST');
    const wrongMethodMonitor = await onWitness(`/${originHash}/checkpoint`, 'POST', '');
    assert.equal(wrongMethodMonitor.status, 405);
    assert.equal(wrongMethodMonitor.headers.allow, 'GET');
    const unknownPath = await witnessCall(`${leader.witnessUrl}/unknown`, 'GET');
    assert.equal(unknownPath.status, 404);
    assert.equal(unknownPath.body, 'not found\n');
    const unknownMonitor = await onWitness(`/${originHash}/checkpoint`, 'GET');
    assert.equal(unknownMonitor.status, 404);
    assert.equal(unknownMonitor.body, 'unknown log\n');
    const malformed = await onWitness('/add-checkpoint', 'POST', 'not a witness request');
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body, 'malformed add-checkpoint request\n');

    // Checkpoint verification refuses tampering before it reaches any state.
    const zeroNote = noteSigner.signCheckpoint({ treeSize: 0, rootHash: EMPTY_ROOT });
    const badEmptyNote = noteSigner.signCheckpoint({ treeSize: 0, rootHash: 'ab'.repeat(32) });
    const unknownNote = unknownSigner.signCheckpoint({ treeSize: 0, rootHash: EMPTY_ROOT });
    const forgedNote = forgedSigner.signCheckpoint({ treeSize: 0, rootHash: EMPTY_ROOT });

    const unknownOrigin = await onWitness('/add-checkpoint', 'POST', addCheckpointRequest(0, unknownNote));
    assert.equal(unknownOrigin.status, 404);
    assert.equal(unknownOrigin.body, 'unknown log origin\n');
    const forgedReply = await onWitness('/add-checkpoint', 'POST', addCheckpointRequest(0, forgedNote));
    assert.equal(forgedReply.status, 403);
    assert.equal(forgedReply.body, 'checkpoint carries no valid signature from a trusted log key\n');
    const missingProofTrick = await onWitness(
      '/add-checkpoint', 'POST', addCheckpointRequest(0, zeroNote, [Buffer.alloc(32, 7).toString('base64')]),
    );
    assert.equal(missingProofTrick.status, 422);
    assert.equal(missingProofTrick.body, 'consistency proof for an empty tree must be empty\n');
    const wrongEmpty = await onWitness('/add-checkpoint', 'POST', addCheckpointRequest(0, badEmptyNote));
    assert.equal(wrongEmpty.status, 422);
    assert.equal(wrongEmpty.body, 'zero-size checkpoint must carry the empty tree root\n');
    const oversizedOld = await onWitness('/add-checkpoint', 'POST', addCheckpointRequest(1, zeroNote));
    assert.equal(oversizedOld.status, 400);
    assert.equal(oversizedOld.body, 'old size exceeds the checkpoint tree size\n');

    // A valid genesis checkpoint is cosigned once and persisted in the shared log.
    const genesis = await onWitness('/add-checkpoint', 'POST', addCheckpointRequest(0, zeroNote));
    assert.equal(genesis.status, 200);
    assert.ok(genesis.body.startsWith(COSIGNED_PREFIX), JSON.stringify(genesis.body));
    assert.ok(genesis.body.endsWith('\n'));
    const genesisMonitor = await onWitness(`/${originHash}/checkpoint`, 'GET');
    assert.equal(genesisMonitor.status, 200);
    assert.equal(genesisMonitor.headers['content-type'], 'text/plain; charset=utf-8');
    const verifiedGenesis = verifyTransparencyCosignedCheckpoint(genesisMonitor.body, trusted);
    assert.equal(verifiedGenesis.checkpoint.origin, LOG_ID);
    assert.equal(verifiedGenesis.checkpoint.treeSize, 0);
    assert.equal(verifiedGenesis.checkpoint.rootHash, EMPTY_ROOT);
    assert.equal(verifiedGenesis.logSigners.length, 1);
    assert.equal(verifiedGenesis.cosigners.length, 1);
    assert.equal(verifiedGenesis.cosigners[0]!.name, WITNESS_NAME);
    assert.ok(verifiedGenesis.cosigners[0]!.timestamp > 0);

    // Append two ordered log entries and cosign the growing tree with proofs.
    const first = await appendEntry(nodes, 'permit.issued', 'witness-e2e-1');
    leader = await probeLeader(nodes);
    assert.equal(first.appended.treeSize, 1);
    const second = await appendEntry(nodes, 'budget.reserved', 'witness-e2e-2');
    leader = await probeLeader(nodes);
    assert.equal(second.appended.treeSize, 2);
    assert.notEqual(second.appended.rootHash, first.appended.rootHash);

    const note1 = noteSigner.signCheckpoint({ treeSize: 1, rootHash: first.appended.rootHash });
    const note2 = noteSigner.signCheckpoint({ treeSize: 2, rootHash: second.appended.rootHash });
    const size1 = await onWitness(
      '/add-checkpoint', 'POST', addCheckpointRequest(0, note1),
    );
    assert.equal(size1.status, 200);
    const stateAt1 = await onWitness(
      `/${originHash}/checkpoint`, 'GET',
    );
    assert.equal(stateAt1.status, 200);
    const verified1 = verifyTransparencyCosignedCheckpoint(stateAt1.body, trusted);
    assert.equal(verified1.checkpoint.treeSize, 1);
    assert.equal(verified1.checkpoint.rootHash, first.appended.rootHash);

    // Stale old sizes report the latest head in text/x.tlog.size.
    const staleHead = await onWitness(
      '/add-checkpoint', 'POST', addCheckpointRequest(0, note2),
    );
    assert.equal(staleHead.status, 409);
    assert.equal(staleHead.headers['content-type'], 'text/x.tlog.size');
    assert.equal(staleHead.body, '1\n');

    // Equal-size forks, unproven growth, and bad consistency proofs are refused
    // without advancing the stored head.
    const forkNote = noteSigner.signCheckpoint({ treeSize: 1, rootHash: 'cd'.repeat(32) });
    const forkReply = await onWitness(
      '/add-checkpoint', 'POST', addCheckpointRequest(1, forkNote),
    );
    assert.equal(forkReply.status, 422);
    assert.equal(forkReply.body, 'checkpoint is not consistent with the latest cosigned checkpoint\n');
    const unproven = await onWitness(
      '/add-checkpoint', 'POST', addCheckpointRequest(1, note2),
    );
    assert.equal(unproven.status, 422);
    assert.equal(unproven.body, 'checkpoint is not consistent with the latest cosigned checkpoint\n');
    const badProof = await onWitness(
      '/add-checkpoint', 'POST',
      addCheckpointRequest(1, note2, [Buffer.alloc(32, 9).toString('base64')]),
    );
    assert.equal(badProof.status, 422);
    const unchanged = await onWitness(`/${originHash}/checkpoint`, 'GET');
    assert.equal(
      verifyTransparencyCosignedCheckpoint(unchanged.body, trusted).checkpoint.rootHash,
      first.appended.rootHash,
    );

    const proof12 = await consistencyProof(leader.url, 1, 2);
    assert.equal(proof12.firstRootHash, first.appended.rootHash);
    assert.equal(proof12.secondRootHash, second.appended.rootHash);
    const proof12Lines = proof12.path.map(hexToBase64);
    const size2 = await onWitness(
      '/add-checkpoint', 'POST',
      addCheckpointRequest(1, note2, proof12Lines),
    );
    assert.equal(size2.status, 200);
    const stateAt2 = await onWitness(`/${originHash}/checkpoint`, 'GET');
    const verified2 = verifyTransparencyCosignedCheckpoint(stateAt2.body, trusted);
    assert.equal(verified2.checkpoint.treeSize, 2);
    assert.equal(verified2.checkpoint.rootHash, second.appended.rootHash);
    const repeatedStale = await onWitness(
      '/add-checkpoint', 'POST', addCheckpointRequest(0, note2),
    );
    assert.equal(repeatedStale.status, 409);
    assert.equal(repeatedStale.body, '2\n');

    // Extend to size 4, then race two equal claims for the same CAS transition:
    // exactly one cosignature is issued and the loser learns the committed head.
    const third = await appendEntry(nodes, 'authz.decision', 'witness-e2e-3');
    const fourth = await appendEntry(nodes, 'audit.checkpoint', 'witness-e2e-4');
    leader = await probeLeader(nodes);
    assert.equal(third.appended.treeSize, 3);
    assert.equal(fourth.appended.treeSize, 4);
    const note3 = noteSigner.signCheckpoint({ treeSize: 3, rootHash: third.appended.rootHash });
    const note4 = noteSigner.signCheckpoint({ treeSize: 4, rootHash: fourth.appended.rootHash });
    const proof23 = await consistencyProof(leader.url, 2, 3);
    const size3 = await onWitness(
      '/add-checkpoint', 'POST',
      addCheckpointRequest(2, note3, proof23.path.map(hexToBase64)),
    );
    assert.equal(size3.status, 200);
    const proof34 = await consistencyProof(leader.url, 3, 4);
    const proof34Lines = proof34.path.map(hexToBase64);
    const raceBody = addCheckpointRequest(3, note4, proof34Lines);
    const [raceLeft, raceRight] = await Promise.all([
      onWitness('/add-checkpoint', 'POST', raceBody),
      onWitness('/add-checkpoint', 'POST', raceBody),
    ]);
    const raceStatuses = [raceLeft.status, raceRight.status].sort((left, right) => left - right);
    assert.deepEqual(raceStatuses, [200, 409]);
    const raceConflict = raceLeft.status === 409 ? raceLeft : raceRight;
    const raceWinner = raceLeft.status === 200 ? raceLeft : raceRight;
    assert.equal(raceConflict.body, '4\n');
    assert.equal(raceConflict.headers['content-type'], 'text/x.tlog.size');
    assert.ok(raceWinner.body.startsWith(COSIGNED_PREFIX));
    const stateAt4 = await onWitness(`/${originHash}/checkpoint`, 'GET');
    const verified4 = verifyTransparencyCosignedCheckpoint(stateAt4.body, trusted);
    assert.equal(verified4.checkpoint.treeSize, 4);
    assert.equal(verified4.checkpoint.rootHash, fourth.appended.rootHash);

    // Offline quorum policy: one witness satisfies quorum 1 but fails quorum 2,
    // and any edit to the cosigned note invalidates both signatures.
    assert.throws(
      () => verifyTransparencyCosignedCheckpoint(stateAt4.body, { ...trusted, minWitnesses: 2 }),
      (error) => codeOf(error) === 'E_TRANSPARENCY_WITNESS_QUORUM',
    );
    const tampered = stateAt4.body.replace('\n4\n', '\n5\n');
    assert.notEqual(tampered, stateAt4.body);
    assert.throws(
      () => verifyTransparencyCosignedCheckpoint(tampered, trusted),
      (error) => codeOf(error) === 'E_APPROVAL_FORGED',
    );

    // Kill the leader: the survivor that takes over serves the same cosigned head
    // from replicated Raft state and accepts only consistent growth.
    const failedLeader = leader;
    await stopNode(failedLeader);
    const survivors = nodes.filter((node) => node.id !== failedLeader.id);
    activeWitnessPool = survivors;
    await probeLeader(survivors);
    const failoverMonitor = await onWitness(
      `/${originHash}/checkpoint`, 'GET',
    );
    assert.equal(failoverMonitor.status, 200);
    const verifiedFailover = verifyTransparencyCosignedCheckpoint(failoverMonitor.body, trusted);
    assert.equal(verifiedFailover.checkpoint.treeSize, 4);
    assert.equal(verifiedFailover.checkpoint.rootHash, fourth.appended.rootHash);
    const rollback = await onWitness(
      '/add-checkpoint', 'POST', addCheckpointRequest(3, note4, proof34Lines),
    );
    assert.equal(rollback.status, 409);
    assert.equal(rollback.body, '4\n');

    const fifth = await appendEntry(survivors, 'permit.revoked', 'witness-e2e-5');
    const leaderAfterFailover = await probeLeader(survivors);
    assert.equal(fifth.appended.treeSize, 5);
    const note5 = noteSigner.signCheckpoint({ treeSize: 5, rootHash: fifth.appended.rootHash });
    const proof45 = await consistencyProof(leaderAfterFailover.url, 4, 5);
    const size5 = await onWitness(
      '/add-checkpoint', 'POST',
      addCheckpointRequest(4, note5, proof45.path.map(hexToBase64)),
    );
    assert.equal(size5.status, 200);
    const stateAt5 = await onWitness(
      `/${originHash}/checkpoint`, 'GET',
    );
    assert.equal(stateAt5.status, 200);
    const verified5 = verifyTransparencyCosignedCheckpoint(stateAt5.body, trusted);
    assert.equal(verified5.checkpoint.treeSize, 5);
    assert.equal(verified5.checkpoint.rootHash, fifth.appended.rootHash);
    const note5Cosigned = stateAt5.body;

    // Stop all members and restart on the same directories: the tree and the
    // witness's latest cosigned head both come back from Raft persistence.
    for (const node of survivors) await stopNode(node);
    nodes = await Promise.all(specs.map((spec) => spawnNode(spec)));
    activeWitnessPool = nodes;
    await probeLeader(nodes);
    const restartedMonitor = await onWitness(
      `/${originHash}/checkpoint`, 'GET',
    );
    assert.equal(restartedMonitor.status, 200);
    const verifiedRestarted = verifyTransparencyCosignedCheckpoint(restartedMonitor.body, trusted);
    assert.equal(verifiedRestarted.checkpoint.treeSize, 5);
    assert.equal(verifiedRestarted.checkpoint.rootHash, fifth.appended.rootHash);
    const restartedStale = await onWitness(
      '/add-checkpoint', 'POST',
      addCheckpointRequest(4, note5, proof45.path.map(hexToBase64)),
    );
    assert.equal(restartedStale.status, 409);
    assert.equal(restartedStale.body, '5\n');

    const sixth = await appendEntry(nodes, 'audit.event', 'witness-e2e-6');
    const finalLeader = await probeLeader(nodes);
    assert.equal(sixth.appended.treeSize, 6);
    const note6 = noteSigner.signCheckpoint({ treeSize: 6, rootHash: sixth.appended.rootHash });
    const proof56 = await consistencyProof(finalLeader.url, 5, 6);
    const proof56Base64 = proof56.path.map(hexToBase64);
    const size6 = await onWitness(
      '/add-checkpoint', 'POST',
      addCheckpointRequest(5, note6, proof56Base64),
    );
    assert.equal(size6.status, 200);
    const stateAt6 = await onWitness(
      `/${originHash}/checkpoint`, 'GET',
    );
    const verified6 = verifyTransparencyCosignedCheckpoint(stateAt6.body, trusted);
    assert.equal(verified6.checkpoint.treeSize, 6);
    assert.equal(verified6.checkpoint.rootHash, sixth.appended.rootHash);
    const note6Cosigned = stateAt6.body;

    // Gossip monitoring over the real cosigned checkpoints: a proven extension
    // is consistent, an unsigned-in-time larger head is unproven, and a signed
    // equal-size fork produces frozen equivocation evidence.
    const gossip = createTransparencyGossipMonitor({ logs: { [LOG_ID]: logPublicPem } });
    const accepted = gossip.observe({ source: 'witness-a', note: note5Cosigned });
    assert.equal(accepted.status, 'accepted');
    assert.deepEqual(accepted.checkpoint, {
      origin: LOG_ID, treeSize: 5, rootHash: fifth.appended.rootHash,
    });
    const consistent = gossip.observe({
      source: 'witness-b',
      note: note6Cosigned,
      proof: { first: 5, second: 6, path: proof56Base64 },
    });
    assert.equal(consistent.status, 'consistent');
    assert.equal(consistent.checkpoint.treeSize, 6);
    assert.equal(gossip.head(LOG_ID)?.rootHash, sixth.appended.rootHash);

    const unprovenGossip = gossip.observe({
      source: 'witness-c',
      note: noteSigner.signCheckpoint({ treeSize: 7, rootHash: 'ef'.repeat(32) }),
    });
    assert.equal(unprovenGossip.status, 'unproven');
    assert.equal(unprovenGossip.evidence, null);
    assert.equal(gossip.head(LOG_ID)?.treeSize, 6);

    const splitNote = noteSigner.signCheckpoint({ treeSize: 6, rootHash: 'cd'.repeat(32) });
    const split = gossip.observe({ source: 'split-view', note: splitNote });
    assert.equal(split.status, 'equivocation');
    assert.equal(split.evidence?.reason, 'root-mismatch');
    assert.equal(split.evidence?.origin, LOG_ID);
    assert.equal(split.evidence?.first.source, 'witness-b');
    assert.equal(split.evidence?.first.treeSize, 6);
    assert.equal(split.evidence?.first.rootHash, sixth.appended.rootHash);
    assert.equal(split.evidence?.first.note, note6Cosigned);
    assert.equal(split.evidence?.second.source, 'split-view');
    assert.equal(split.evidence?.second.treeSize, 6);
    assert.equal(split.evidence?.second.rootHash, 'cd'.repeat(32));
    assert.equal(split.evidence?.second.note, splitNote);
    assert.ok(typeof split.evidence?.detectedAt === 'string');
    const duplicateSplit = gossip.observe({ source: 'split-view', note: splitNote });
    assert.equal(duplicateSplit.evidence, split.evidence);
    assert.equal(gossip.evidence().length, 1);
    assert.equal(gossip.head(LOG_ID)?.treeSize, 6);
    assert.throws(
      () => gossip.observe({
        source: 'forged',
        note: forgedSigner.signCheckpoint({ treeSize: 6, rootHash: sixth.appended.rootHash }),
      }),
      (error) => codeOf(error) === 'E_APPROVAL_FORGED',
    );
    assert.equal(gossip.head(LOG_ID)?.treeSize, 6);
  } finally {
    await Promise.all(nodes.map((node) => stopNode(node)));
    tlsClient = null;
  }
});
