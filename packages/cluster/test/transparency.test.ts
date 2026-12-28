import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  CLUSTER_ERRORS, createCluster, createClusterTransparencyPorts, problemOf, resolveRoute,
} from '../dist/index.js';
import type { Cluster, ClusterResponse } from '../dist/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createTransparencyLog, createTransparencySigner, createTransparencyVerifier, transparencyCheckpointInput, verifyTransparencyConsistency, verifyTransparencyInclusion } = __sandbox;
type ConsensusDecisionLog = __sandbox.ConsensusDecisionLog;
type TransparencyLog = __sandbox.TransparencyLog;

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

const envelopeOf = (response: ClusterResponse): EnvelopeBody =>
  response.body as EnvelopeBody;
const problemOfResponse = (response: ClusterResponse): ProblemBody =>
  response.body as ProblemBody;
const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

const LOG_ID = 'operon.cluster.transparency';
const KEY_ID = 'cluster-log-key';
const pair = generateKeyPairSync('ed25519');
const signer = createTransparencySigner({
  logId: LOG_ID,
  keyId: KEY_ID,
  privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
});
const verifier = createTransparencyVerifier({
  logId: LOG_ID,
  trustedKeys: {
    [KEY_ID]: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  },
});

function memoryDecisionLog(): ConsensusDecisionLog {
  const values = new Map<string, unknown>();
  return {
    async read<T>(key: string): Promise<T | undefined> {
      return values.has(key) ? values.get(key) as T : undefined;
    },
    async compareAndSet<T>(key: string, expect: T | undefined, next: T) {
      if (values.has(key) ? values.get(key) !== expect : expect !== undefined) {
        return { applied: false, value: undefined, attempts: 1 };
      }
      values.set(key, next);
      return { applied: true, value: next, attempts: 1 };
    },
  };
}

function buildLog(options: { maxEntries?: number } = {}): TransparencyLog {
  let tick = 1_700_000_000_000;
  return createTransparencyLog({
    log: memoryDecisionLog(),
    signer,
    key: 'cluster.transparency.log',
    ...(options.maxEntries === undefined ? {} : { maxEntries: options.maxEntries }),
    now: () => {
      tick += 1000;
      return tick;
    },
  });
}

function clusterOver(log: TransparencyLog): Cluster {
  return createCluster({
    verify: (token) => {
      if (token === 'admin-token') return { sub: 'admin', scopes: ['admin'] };
      if (token === 'read-token') return { sub: 'reader', scopes: ['read'] };
      if (token === 'audit-token') return { sub: 'auditor', scopes: ['audit'] };
      return null;
    },
    ports: createClusterTransparencyPorts({ log }),
  });
}

let idempotency = 0;
interface CallOptions {
  readonly token?: string | null;
  readonly body?: unknown;
  readonly idem?: string;
}
async function call(
  cluster: Cluster, method: string, path: string, { token = 'admin-token', body, idem }: CallOptions = {},
): Promise<ClusterResponse> {
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET') {
    idempotency += 1;
    headers['idempotency-key'] = idem ?? `idem-${idempotency}`;
  }
  return cluster.handle({
    method,
    path,
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

test('transparency routes are frozen, scoped and resolve to the transparency group', () => {
  const expected: ReadonlyArray<readonly [string, string, string, string, string, boolean]> = [
    ['GET', '/control/transparency/checkpoint', 'transparency.checkpoint', 'read', '', false],
    ['POST', '/control/transparency/entries', 'transparency.append', 'admin', '', false],
    ['GET', '/control/transparency/entries/0', 'transparency.leaf', 'read', '0', false],
    ['GET', '/control/transparency/proofs/inclusion/2', 'transparency.inclusion', 'read', '2', false],
    ['GET', '/control/transparency/proofs/consistency/1/3', 'transparency.consistency', 'read', '1/3', false],
  ];
  for (const [method, path, operation, scope, param, idempotent] of expected) {
    const resolved = resolveRoute(method, path);
    assert.equal(resolved.route.operation, operation);
    assert.equal(resolved.route.scope, scope);
    assert.equal(resolved.route.idempotent, idempotent);
    if (param.includes('/')) {
      assert.deepEqual(resolved.params, { first: '1', second: '3' });
    } else if (param !== '') {
      assert.deepEqual(resolved.params, operation === 'transparency.leaf'
        ? { index: '0' } : { index: '2' });
    }
  }
});

test('transparency ports validate the log seam and closed options at assembly time', () => {
  const log = buildLog();
  const methods = ['append', 'leaf', 'inclusionProof', 'consistencyProof', 'checkpoint'] as const;
  assert.throws(
    () => createClusterTransparencyPorts(null as never), (e) => codeOf(e) === CLUSTER_ERRORS.CONFIG,
  );
  assert.throws(
    () => createClusterTransparencyPorts([] as never), (e) => codeOf(e) === CLUSTER_ERRORS.CONFIG,
  );
  assert.throws(
    () => createClusterTransparencyPorts({} as never), (e) => codeOf(e) === CLUSTER_ERRORS.CONFIG,
  );
  assert.throws(
    () => createClusterTransparencyPorts({ log: null } as never),
    (e) => codeOf(e) === CLUSTER_ERRORS.CONFIG,
  );
  assert.throws(
    () => createClusterTransparencyPorts({ log, extra: true } as never),
    (e) => codeOf(e) === CLUSTER_ERRORS.CONFIG,
  );
  for (const method of methods) {
    const broken: Record<string, unknown> = { ...log };
    delete broken[method];
    assert.throws(
      () => createClusterTransparencyPorts({ log: broken } as never),
      (e) => codeOf(e) === CLUSTER_ERRORS.CONFIG,
    );
  }
  const ports = createClusterTransparencyPorts({ log });
  assert.equal(Object.isFrozen(ports), true);
  assert.equal(Object.isFrozen(ports.transparency), true);
  assert.deepEqual(Object.keys(ports.transparency).sort(), [
    'append', 'checkpoint', 'consistency', 'inclusion', 'leaf',
  ]);
});

test('the transparency lifecycle runs through real cluster envelopes, proofs and signed checkpoints', async () => {
  const log = buildLog();
  const cluster = clusterOver(log);

  const anonymous = await call(cluster, 'GET', '/control/transparency/checkpoint', { token: null });
  assert.equal(anonymous.status, 401);
  assert.equal(problemOfResponse(anonymous).code, CLUSTER_ERRORS.UNAUTHENTICATED);
  const forbidden = await call(cluster, 'POST', '/control/transparency/entries', {
    token: 'read-token', body: { kind: 'audit.event', payload: { n: 1 } },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(problemOfResponse(forbidden).code, CLUSTER_ERRORS.FORBIDDEN);
  const auditForbidden = await call(cluster, 'POST', '/control/transparency/entries', {
    token: 'audit-token', body: { kind: 'audit.event', payload: { n: 1 } },
  });
  assert.equal(auditForbidden.status, 403);

  const emptyHead = await call(cluster, 'GET', '/control/transparency/checkpoint', { token: 'read-token' });
  assert.equal(emptyHead.status, 200);
  const emptyCheckpoint = envelopeOf(emptyHead).results[0];
  assert.equal(verifier.verify(emptyCheckpoint).treeSize, 0);

  const appended = await call(cluster, 'POST', '/control/transparency/entries', {
    body: { kind: 'permit.issued', payload: { permitId: 'p1' } },
  });
  assert.equal(appended.status, 200);
  const first = envelopeOf(appended).results[0] as {
    index: number; treeSize: number; leafHash: string; rootHash: string;
    checkpoint: { logId: string; treeSize: number; rootHash: string; issuedAt: string; keyId: string; signature: string };
  };
  assert.equal(first.index, 0);
  assert.equal(first.treeSize, 1);
  assert.deepEqual(verifier.verify(first.checkpoint), {
    logId: LOG_ID,
    treeSize: 1,
    rootHash: first.rootHash,
    issuedAt: first.checkpoint.issuedAt,
  });

  const secondAppend = await call(cluster, 'POST', '/control/transparency/entries', {
    body: { kind: 'budget.reserved', payload: { capabilityId: 'c1', amount: 3 } },
  });
  assert.equal(secondAppend.status, 200);
  const second = envelopeOf(secondAppend).results[0] as typeof first;
  assert.equal(second.index, 1);
  assert.equal(second.treeSize, 2);

  const leaf = await call(cluster, 'GET', '/control/transparency/entries/0', { token: 'read-token' });
  assert.equal(leaf.status, 200);
  const stored = envelopeOf(leaf).results[0] as {
    index: number; leafHash: string; entry: { kind: string; payload: unknown; recordedAt: string };
  };
  assert.equal(stored.index, 0);
  assert.equal(stored.leafHash, first.leafHash);
  assert.equal(stored.entry.kind, 'permit.issued');
  assert.deepEqual(stored.entry.payload, { permitId: 'p1' });
  assert.equal(stored.entry.recordedAt, first.checkpoint.issuedAt);
  const missingLeaf = await call(cluster, 'GET', '/control/transparency/entries/99', { token: 'read-token' });
  assert.equal(missingLeaf.status, 200);
  assert.deepEqual(envelopeOf(missingLeaf).results, [null]);

  const inclusion = await call(cluster, 'GET', '/control/transparency/proofs/inclusion/0', { token: 'read-token' });
  assert.equal(inclusion.status, 200);
  const proof = envelopeOf(inclusion).results[0];
  assert.equal((proof as { treeSize: number }).treeSize, 2);
  assert.doesNotThrow(() => verifyTransparencyInclusion(proof));

  const historicalInclusion = await call(
    cluster, 'GET', '/control/transparency/proofs/inclusion/0?treeSize=1', { token: 'read-token' },
  );
  assert.equal(historicalInclusion.status, 200);
  const historical = envelopeOf(historicalInclusion).results[0];
  assert.equal((historical as { treeSize: number }).treeSize, 1);
  assert.doesNotThrow(() => verifyTransparencyInclusion(historical));

  const consistency = await call(
    cluster, 'GET', '/control/transparency/proofs/consistency/1/2', { token: 'read-token' },
  );
  assert.equal(consistency.status, 200);
  const consistencyProof = envelopeOf(consistency).results[0];
  assert.doesNotThrow(() => verifyTransparencyConsistency(consistencyProof));

  const equal = await call(
    cluster, 'GET', '/control/transparency/proofs/consistency/2/2', { token: 'read-token' },
  );
  assert.equal(equal.status, 200);
  assert.deepEqual((envelopeOf(equal).results[0] as { path: string[] }).path, []);

  const finalHead = await call(cluster, 'GET', '/control/transparency/checkpoint', { token: 'read-token' });
  assert.equal(finalHead.status, 200);
  assert.equal(verifier.verify(envelopeOf(finalHead).results[0]).treeSize, 2);
});

test('transparency routes refuse malformed inputs and preserve domain refusal codes', async () => {
  const log = buildLog({ maxEntries: 1 });
  const cluster = clusterOver(log);
  const inputError = (response: ClusterResponse): void => {
    assert.equal(response.status, 400);
    assert.equal(problemOfResponse(response).code, CLUSTER_ERRORS.TRANSPARENCY_INPUT);
  };

  const badBodies: unknown[] = [
    null, [], 'body', 7,
    {},
    { kind: 'audit.event' },
    { payload: { n: 1 } },
    { kind: 'audit.event', payload: { n: 1 }, extra: 1 },
    { kind: 7, payload: { n: 1 } },
  ];
  for (const body of badBodies) {
    inputError(await call(cluster, 'POST', '/control/transparency/entries', { body }));
  }
  inputError(await call(cluster, 'POST', '/control/transparency/entries?dryRun=1', {
    body: { kind: 'audit.event', payload: { n: 1 } },
  }));
  inputError(await call(cluster, 'GET', '/control/transparency/checkpoint?extra=1', { token: 'read-token' }));
  for (const path of [
    '/control/transparency/entries/-1',
    '/control/transparency/entries/01',
    '/control/transparency/entries/abc',
    '/control/transparency/entries/1000000000000000',
  ]) {
    inputError(await call(cluster, 'GET', path, { token: 'read-token' }));
  }
  inputError(await call(cluster, 'GET', '/control/transparency/entries/0?extra=1', { token: 'read-token' }));
  for (const path of [
    '/control/transparency/proofs/inclusion/-1',
    '/control/transparency/proofs/inclusion/01',
    '/control/transparency/proofs/inclusion/0?treeSize=0',
    '/control/transparency/proofs/inclusion/0?treeSize=01',
    '/control/transparency/proofs/inclusion/0?treeSize=abc',
    '/control/transparency/proofs/inclusion/0?extra=1',
  ]) {
    inputError(await call(cluster, 'GET', path, { token: 'read-token' }));
  }
  for (const path of [
    '/control/transparency/proofs/consistency/0/1',
    '/control/transparency/proofs/consistency/01/1',
    '/control/transparency/proofs/consistency/1/0',
    '/control/transparency/proofs/consistency/1/abc',
    '/control/transparency/proofs/consistency/1/2?extra=1',
  ]) {
    inputError(await call(cluster, 'GET', path, { token: 'read-token' }));
  }

  const appended = await call(cluster, 'POST', '/control/transparency/entries', {
    body: { kind: 'audit.event', payload: { n: 1 } },
  });
  assert.equal(appended.status, 200);
  const full = await call(cluster, 'POST', '/control/transparency/entries', {
    body: { kind: 'audit.event', payload: { n: 2 } },
  });
  assert.equal(full.status, 409);
  assert.equal(problemOfResponse(full).code, 'E_TRANSPARENCY_LOG_FULL');
  assert.equal(problemOf({ code: 'E_TRANSPARENCY_LOG_FULL' }).status, 409);

  const badKind = await call(cluster, 'POST', '/control/transparency/entries', {
    body: { kind: 'Bad.Kind', payload: { n: 1 } },
  });
  assert.equal(badKind.status, 400);
  assert.equal(problemOfResponse(badKind).code, 'E_EGRESS_BAD_REQUEST');

  const future = await call(
    cluster, 'GET', '/control/transparency/proofs/inclusion/0?treeSize=2', { token: 'read-token' },
  );
  assert.equal(future.status, 400);
  assert.equal(problemOfResponse(future).code, 'E_EGRESS_BAD_REQUEST');
  const backwards = await call(
    cluster, 'GET', '/control/transparency/proofs/consistency/2/1', { token: 'read-token' },
  );
  assert.equal(backwards.status, 400);
  assert.equal(problemOfResponse(backwards).code, 'E_EGRESS_BAD_REQUEST');
  const beyond = await call(
    cluster, 'GET', '/control/transparency/proofs/consistency/1/9', { token: 'read-token' },
  );
  assert.equal(beyond.status, 400);
  assert.equal(problemOfResponse(beyond).code, 'E_EGRESS_BAD_REQUEST');

  // Direct port calls cover malformed parameter and query value types that a
  // URL cannot produce (missing params, non-string query values).
  const ports = createClusterTransparencyPorts({ log });
  const context = {
    route: resolveRoute('GET', '/control/transparency/entries/0').route,
    params: {}, query: {}, body: undefined, headers: {},
    principal: { sub: 'reader', tenant: null, scopes: ['read'] },
    expectedLsn: null, idempotencyKey: null,
  };
  assert.throws(
    () => ports.transparency.leaf!(context), (e) => codeOf(e) === CLUSTER_ERRORS.TRANSPARENCY_INPUT,
  );
  const badQueryContext = {
    ...context,
    params: { index: '0' },
    query: { treeSize: 5 as unknown as string },
  };
  assert.throws(
    () => ports.transparency.inclusion!(badQueryContext),
    (e) => codeOf(e) === CLUSTER_ERRORS.TRANSPARENCY_INPUT,
  );
  const badConsistencyContext = { ...context, params: { first: '1' } };
  assert.throws(
    () => ports.transparency.consistency!(badConsistencyContext),
    (e) => codeOf(e) === CLUSTER_ERRORS.TRANSPARENCY_INPUT,
  );
  const missingFirst = { ...context, params: { second: '2' } };
  assert.throws(
    () => ports.transparency.consistency!(missingFirst),
    (e) => codeOf(e) === CLUSTER_ERRORS.TRANSPARENCY_INPUT,
  );
});

test('transparency proof determinism survives identical payloads and distinct timestamps', async () => {
  const log = buildLog();
  const first = await log.append({ kind: 'audit.event', payload: { same: true } });
  const second = await log.append({ kind: 'audit.event', payload: { same: true } });
  assert.notEqual(first.leafHash, second.leafHash);
  assert.equal(first.checkpoint.signature, signer.sign(transparencyCheckpointInput({
    logId: LOG_ID, treeSize: 1, rootHash: first.rootHash, issuedAt: first.checkpoint.issuedAt,
  })));
  const root = createHash('sha256').update(Buffer.from([0x01]))
    .update(Buffer.from(first.leafHash, 'hex'))
    .update(Buffer.from(second.leafHash, 'hex'))
    .digest('hex');
  assert.equal(second.rootHash, root);
  assert.doesNotThrow(() => verifyTransparencyInclusion({
    index: 1,
    treeSize: 2,
    leafHash: second.leafHash,
    rootHash: root,
    path: [first.leafHash],
  }));
});
