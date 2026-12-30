// One member of a real three-process mTLS Raft cluster that serves the
// transparency log route group over mutual TLS.
//
// Each process owns its SQLite Raft log and mTLS listeners. The transparency
// log state is a decision-register key: every append is compared-and-set
// through the replicated log, and the decision register travels with the Raft
// snapshot, so a restart restores the whole tree and its checkpoint signatures
// never commit an entry that lost its ordered position.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RaftAdapter, raftAdapterPort } from '@agentix-e/db-cluster';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createTransparencyLog, createTransparencySigner } = __sandbox;
import {
  createCluster, createClusterDecisionLog, createClusterServer, createClusterTransparencyPorts,
} from '@agentix-e/operon-cluster';

const env = process.env;
const id = Number(env.OPERON_TLOG_E2E_ID);
const raftPort = Number(env.OPERON_TLOG_E2E_RAFT_PORT);
const httpPort = Number(env.OPERON_TLOG_E2E_HTTP_PORT);
const peers = JSON.parse(env.OPERON_TLOG_E2E_PEERS ?? '[]');
const dir = env.OPERON_TLOG_E2E_DIR ?? '';
const certPath = env.OPERON_TLOG_E2E_CERT ?? '';
const keyPath = env.OPERON_TLOG_E2E_KEY ?? '';
const caPath = env.OPERON_TLOG_E2E_CA ?? '';
const adminToken = env.OPERON_TLOG_E2E_ADMIN_TOKEN ?? '';
const readToken = env.OPERON_TLOG_E2E_READ_TOKEN ?? '';
const logId = env.OPERON_TLOG_E2E_LOG_ID ?? '';
const keyId = env.OPERON_TLOG_E2E_KEY_ID ?? '';
const signerKeyPath = env.OPERON_TLOG_E2E_SIGNER_KEY ?? '';

if (!Number.isInteger(id) || id < 1 || !Number.isInteger(raftPort) || !Number.isInteger(httpPort)
  || !dir || !certPath || !keyPath || !caPath || !adminToken || !readToken
  || !logId || !keyId || !signerKeyPath) {
  console.error('transparency node environment is incomplete');
  process.exit(2);
}

const cert = readFileSync(certPath, 'utf8');
const key = readFileSync(keyPath, 'utf8');
const ca = readFileSync(caPath, 'utf8');
const others = peers
  .filter((peer) => peer.id !== id)
  .map((peer) => ({ id: peer.id, host: '127.0.0.1', port: peer.raftPort }));

// See budget-node.mjs: a 2 s election window with a 500 ms heartbeat keeps the
// classic heartbeat/election ratio while tolerating scheduler stalls under
// parallel test runs, so in-flight decisions do not hit the commit timeout.
const adapter = new RaftAdapter({
  id,
  peers: others.map((peer) => peer.id),
  // Six-second election window (120 × 50 ms) with a 1.5 s heartbeat: under
  // V8 coverage instrumentation the parallel node:test pool can starve a
  // process's event loop long enough for a 2 s window to fire a spurious
  // election, turning a healthy leader's append into a refusal.
  electionTick: 120,
  heartbeatTick: 30,
  tickIntervalMs: 50,
  storagePath: join(dir, 'raft.db'),
  snapshotInterval: 8,
  environment: 'development',
});
const decisionLog = createClusterDecisionLog({
  port: raftAdapterPort(adapter, { appliedTimeoutMs: 60000 }),
  // A whole-cluster commit waits on the Raft round trip; under coverage
  // instrumentation the Node--test worker pool runs dozens of files in
  // parallel, so a 15 s commit ceiling is reached while the tick loop is
  // merely starved. 60 s keeps the failure mode a real lost quorum, not a
  // scheduler stall.
  timeoutMs: 60000,
});
adapter.setApplicationSnapshotHandlers({
  takeSnapshot: () => Buffer.from(decisionLog.register.encode(), 'utf8'),
  installSnapshot: (data) => {
    decisionLog.register.decode(data.toString('utf8'));
  },
});

try {
  await adapter.init(
    (data, index) => {
      if (index !== undefined) decisionLog.absorbProposed(String(data), index);
    },
    {
      node: { id, host: '127.0.0.1', port: raftPort },
      peers: others,
      tls: { cert, key, ca },
      connectTimeoutMs: 5000,
      initialRetryMs: 100,
      maxRetryMs: 2000,
    },
  );
} catch (error) {
  console.error(`transparency node ${id} failed to initialise Raft: ${String(error)}`);
  process.exit(1);
}

const signer = createTransparencySigner({
  logId,
  keyId,
  privateKey: readFileSync(signerKeyPath, 'utf8'),
});
const transparencyLog = createTransparencyLog({
  log: decisionLog,
  signer,
  key: 'operon.cluster.transparency/v1',
  maxAttempts: 16,
  maxEntries: 256,
});
const cluster = createCluster({
  verify: (token) => {
    if (token === adminToken) return { sub: 'transparency-admin', scopes: ['admin'] };
    if (token === readToken) return { sub: 'transparency-reader', scopes: ['read'] };
    return null;
  },
  position: async () => {
    try {
      return Number(await adapter.getAppliedIndex());
    } catch {
      return 0;
    }
  },
  ports: createClusterTransparencyPorts({ log: transparencyLog }),
});
const server = createClusterServer({ cluster, host: '127.0.0.1', port: httpPort, tls: { key, cert, ca } });
const address = await server.listen();
process.stdout.write(`${JSON.stringify({ id, url: address.url, raftPort })}\n`);

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  try {
    await server.closeNow();
  } catch {
    // The listener may already be closed during a crash drill.
  }
  try {
    await adapter.stop();
  } catch {
    // A killed transport must not keep the process alive on shutdown.
  }
  process.exit(0);
};
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
