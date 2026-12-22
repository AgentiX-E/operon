import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLUSTER_ERRORS, PROBLEM_CONTENT_TYPE, createCluster, createIdempotencyStore,
} from '../dist/index.js';
import type {
  ClusterOptions, ClusterRequest, ClusterResponse, PortContext, PortHandler,
} from '../dist/index.js';

interface ResponseBody {
  results?: unknown;
  code?: unknown;
  status?: unknown;
  retryable?: unknown;
  checks?: Record<string, unknown>;
  explain?: Record<string, unknown>;
  [key: string]: unknown;
}
const asValue = <T>(value: unknown): T => value as unknown as T;
const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;
const bodyOf = (response: ClusterResponse): ResponseBody => response.body as ResponseBody;
const token = { 'authorization': 'Bearer ok' };
const verify = async (value: string) => {
  if (value !== 'ok') throw new Error('bad token');
  return { sub: 'u1', tenant: 'acme', scopes: ['read', 'admin'] };
};
const headerOf = (response: ClusterResponse): unknown => response.headers['content-type'];

const portOf = (_capture: unknown, handler: PortHandler = (ctx) => ({ seen: ctx })) => ({
  workflows: {
    getRun: handler,
    createRun: handler,
  },
  sandbox: { stream: handler },
  control: { config: handler },
  tenants: { list: handler },
});

test('createCluster validates the assembly options', () => {
  assert.throws(() => createCluster(asValue<ClusterOptions>(null)), (err) => codeOf(err) === CLUSTER_ERRORS.CONFIG);
  assert.throws(() => createCluster(asValue<ClusterOptions>({ verify })), (err) => codeOf(err) === CLUSTER_ERRORS.CONFIG);
  assert.throws(() => createCluster(asValue<ClusterOptions>({ ports: {}, verify: 'no' })), (err) => codeOf(err) === CLUSTER_ERRORS.CONFIG);
  assert.throws(() => createCluster(asValue<ClusterOptions>({ ports: {}, verify, position: 7 })), (err) => codeOf(err) === CLUSTER_ERRORS.CONFIG);
  assert.throws(() => createCluster(asValue<ClusterOptions>({ ports: {}, verify, multiTenant: 'yes' })), (err) => codeOf(err) === CLUSTER_ERRORS.CONFIG);
  assert.throws(() => createCluster(asValue<ClusterOptions>({ ports: {}, verify, idempotency: {} })), (err) => codeOf(err) === CLUSTER_ERRORS.CONFIG);
  const cluster = createCluster({ ports: {}, verify, position: async () => 4 });
  assert.equal(typeof cluster.handle, 'function');
});

test('a read dispatches with authenticated principal, params, query and wraps a plain result in the envelope', async () => {
  let captured: PortContext = asValue(null);
  const cluster = createCluster({
    ports: portOf(null, (ctx) => { captured = ctx; return { state: 'running' }; }),
    verify,
    position: async () => 12,
  });
  const response = await cluster.handle({
    method: 'get',
    path: '/workflows/runs/r-1?view=full',
    headers: token,
  });
  assert.equal(response.status, 200);
  assert.equal(headerOf(response), 'application/json');
  assert.deepEqual(response.body, {
    results: [{ state: 'running' }],
    applied: 12,
    degraded: false,
    checks: {},
    explain: {},
  });
  assert.equal(captured.route.operation, 'workflows.getRun');
  assert.deepEqual(captured.params, { runId: 'r-1' });
  assert.deepEqual(captured.query, { view: 'full' });
  assert.equal(captured.body, null);
  assert.equal(captured.expectedLsn, null);
  assert.equal(captured.idempotencyKey, null);
  assert.equal(captured.principal.sub, 'u1');
});

test('a shaped port result keeps all five envelope fields and refuses extra keys', async () => {
  const shaped = createCluster({
    ports: portOf(null, () => ({
      results: [1, 2],
      applied: 9,
      degraded: true,
      checks: { readBarrier: 'stale' },
      explain: { projection: 'runs' },
    })),
    verify,
  });
  const response = await shaped.handle({ method: 'GET', path: '/workflows/runs/r-1', headers: token });
  assert.deepEqual(response.body, {
    results: [1, 2],
    applied: 9,
    degraded: true,
    checks: { readBarrier: 'stale' },
    explain: { projection: 'runs' },
  });
  const empty = createCluster({ ports: portOf(null, () => null), verify });
  const emptyResponse = await empty.handle({ method: 'GET', path: '/workflows/runs/r-1', headers: token });
  assert.deepEqual(bodyOf(emptyResponse).results, [null]);
  assert.equal(bodyOf(emptyResponse).applied, 0);
  const extra = createCluster({ ports: portOf(null, () => ({ results: [], applied: 0, degraded: false, checks: {}, explain: {}, extra: 1 })), verify });
  const extraResponse = await extra.handle({ method: 'GET', path: '/workflows/runs/r-1', headers: token });
  assert.equal(extraResponse.status, 500);
  assert.equal(bodyOf(extraResponse).code, CLUSTER_ERRORS.ENVELOPE_INVALID);
});

test('writes require an idempotency key, replay identical bodies, refuse different ones and abort on failure', async () => {
  let calls = 0;
  let fail = true;
  const cluster = createCluster({
    ports: portOf(null, (ctx) => {
      calls += 1;
      if (fail) throw Object.assign(new Error('cas lost'), { code: 'E_WORKFLOW_CAS_CONFLICT' });
      return { runId: 'run-1', seenLsn: ctx.expectedLsn };
    }),
    verify,
    position: () => 20,
  });
  const write = (body: unknown, key = 'k-1') => cluster.handle({
    method: 'POST',
    path: '/workflows/ns/name/ref/runs',
    headers: { ...token, 'Idempotency-Key': key },
    body,
  });

  const noKey = await cluster.handle({
    method: 'POST', path: '/workflows/ns/name/ref/runs', headers: token, body: { expectedLsn: 1 },
  });
  assert.equal(noKey.status, 400);
  assert.equal(bodyOf(noKey).code, CLUSTER_ERRORS.IDEMPOTENCY_REQUIRED);
  assert.equal(headerOf(noKey), PROBLEM_CONTENT_TYPE);

  const cas = await write({ expectedLsn: 19 });
  assert.equal(cas.status, 409);
  assert.equal(bodyOf(cas).code, 'E_WORKFLOW_CAS_CONFLICT');
  assert.equal(calls, 1);
  fail = false;
  const ok = await write({ expectedLsn: 19 });
  assert.equal(ok.status, 200);
  assert.deepEqual(bodyOf(ok).results, [{ runId: 'run-1', seenLsn: 19 }]);
  assert.equal(calls, 2);
  const replay = await write({ expectedLsn: 19 });
  assert.equal(replay.status, 200);
  assert.deepEqual(bodyOf(replay).results, bodyOf(ok).results);
  assert.equal(bodyOf(replay).checks!.idempotentDuplicate, true);
  assert.equal(replay.headers['idempotent-replayed'], 'true');
  assert.equal(calls, 2);
  const conflict = await write({ expectedLsn: 20 });
  assert.equal(conflict.status, 422);
  assert.equal(bodyOf(conflict).code, CLUSTER_ERRORS.IDEMPOTENCY_CONFLICT);
  assert.equal(calls, 2);

  const badLsn = await write({ expectedLsn: 'later' }, 'k-2');
  assert.equal(badLsn.status, 400);
  assert.equal(bodyOf(badLsn).code, CLUSTER_ERRORS.CAS_FORMAT);
  assert.equal(calls, 2);
});

test('in-flight duplicate and handler refusals map to problem responses', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const cluster = createCluster({
    ports: portOf(null, async () => { await gate; return 'done'; }),
    verify,
    position: () => 1,
  });
  const request = () => cluster.handle({
    method: 'POST',
    path: '/workflows/ns/name/ref/runs',
    headers: { ...token, 'Idempotency-Key': 'inflight' },
    body: {},
  });
  const first = request();
  await new Promise((resolve) => setImmediate(resolve));
  const second = await request();
  assert.equal(second.status, 409);
  assert.equal(bodyOf(second).code, CLUSTER_ERRORS.IDEMPOTENCY_INFLIGHT);
  assert.equal(bodyOf(second).retryable, true);
  release();
  assert.equal((await first).status, 200);

  const missingGroup = createCluster({ ports: {}, verify });
  const noGroup = await missingGroup.handle({ method: 'GET', path: '/workflows/runs/r-1', headers: token });
  assert.equal(noGroup.status, 500);
  assert.equal(bodyOf(noGroup).code, CLUSTER_ERRORS.NOT_WIRED);
  const missingHandler = createCluster({ ports: { workflows: {} }, verify });
  const noHandler = await missingHandler.handle({ method: 'GET', path: '/workflows/runs/r-1', headers: token });
  assert.equal(noHandler.status, 500);
  assert.equal(bodyOf(noHandler).code, CLUSTER_ERRORS.NOT_WIRED);
  const wrongType = createCluster(asValue<ClusterOptions>({ ports: { workflows: { getRun: 7 } }, verify }));
  assert.equal((await wrongType.handle({ method: 'GET', path: '/workflows/runs/r-1', headers: token })).status, 500);
});

test('malformed requests, routing refusals, authentication refusals and tenant scope refusals are problems', async () => {
  const cluster = createCluster({ ports: portOf(null), verify, position: () => 3 });
  const invalid = await cluster.handle(asValue<ClusterRequest>(null));
  assert.equal(invalid.status, 400);
  assert.equal(bodyOf(invalid).code, CLUSTER_ERRORS.REQUEST_INVALID);
  assert.equal(bodyOf(await cluster.handle({ method: '', path: '/x' })).code, CLUSTER_ERRORS.REQUEST_INVALID);
  assert.equal(bodyOf(await cluster.handle(asValue<ClusterRequest>({ method: 'GET', path: 7 }))).code, CLUSTER_ERRORS.REQUEST_INVALID);
  assert.equal(bodyOf(await cluster.handle({ method: 'GET', path: 'nope' })).code, CLUSTER_ERRORS.ROUTE_UNKNOWN);
  assert.equal((await cluster.handle({ method: 'PATCH', path: '/workflows/ns/name/ref' })).status, 405);
  const unauth = await cluster.handle({ method: 'GET', path: '/workflows/runs/r-1' });
  assert.equal(unauth.status, 401);
  assert.equal(bodyOf(unauth).code, CLUSTER_ERRORS.UNAUTHENTICATED);
  const badToken = await cluster.handle({
    method: 'GET', path: '/workflows/runs/r-1', headers: { authorization: 'Bearer bad' },
  });
  assert.equal(badToken.status, 401);
  assert.equal(bodyOf(badToken).code, CLUSTER_ERRORS.TOKEN_INVALID);

  const tenant = createCluster({ ports: portOf(null), verify, multiTenant: true, position: () => 3 });
  const noHeader = await tenant.handle({ method: 'GET', path: '/control/config', headers: token });
  assert.equal(noHeader.status, 403);
  assert.equal(bodyOf(noHeader).code, CLUSTER_ERRORS.TENANT_SCOPE);
  const scoped = await tenant.handle({
    method: 'GET', path: '/control/config', headers: { ...token, 'X-Tenant-Id': 'acme' },
  });
  assert.equal(scoped.status, 200);

  const platformToken = { authorization: 'Bearer root' };
  const platformVerify = async () => ({ sub: 'root', tenant: null, scopes: ['platform'] });
  const platform = createCluster({ ports: portOf(null), verify: platformVerify, multiTenant: true });
  const tenants = await platform.handle({ method: 'GET', path: '/control/tenants', headers: platformToken });
  assert.equal(tenants.status, 200);
});

test('an SSE port result is serialized as frames after the Last-Event-ID cursor', async () => {
  const events = [
    { seq: 1, type: 'run.step', data: { id: 'a' } },
    { seq: 3, type: 'run.finished', data: { ok: true } },
  ];
  const cluster = createCluster({ ports: portOf(null, () => ({ sse: events })), verify });
  const all = await cluster.handle({ method: 'GET', path: '/sandbox/stream', headers: token });
  assert.equal(all.status, 200);
  assert.equal(all.headers['content-type'], 'text/event-stream');
  assert.match(all.body as string, /^id: 1\nevent: run\.step/);
  const resumed = await cluster.handle({
    method: 'GET', path: '/sandbox/stream', headers: { ...token, 'Last-Event-ID': '1' },
  });
  assert.equal((resumed.body as string).includes('id: 1'), false);
  assert.match(resumed.body as string, /id: 3\nevent: run\.finished/);
  const bad = await cluster.handle({
    method: 'GET', path: '/sandbox/stream', headers: { ...token, 'Last-Event-ID': 'x' },
  });
  assert.equal(bad.status, 400);
  assert.equal(bodyOf(bad).code, CLUSTER_ERRORS.CURSOR_INVALID);
});

test('idempotency keys are scoped to the authenticated caller', async () => {
  let calls = 0;
  const verifyTwo = async (value: string) => (value === 'bob'
    ? { sub: 'u2', tenant: 'other', scopes: ['admin'] }
    : { sub: 'u1', tenant: 'acme', scopes: ['admin'] });
  const cluster = createCluster({
    ports: portOf(null, (ctx) => { calls += 1; return { by: ctx.principal.sub }; }),
    verify: verifyTwo,
    position: () => 1,
  });
  const request = (tokenValue: string) => cluster.handle({
    method: 'POST',
    path: '/workflows/ns/name/ref/runs',
    headers: { authorization: `Bearer ${tokenValue}`, 'Idempotency-Key': 'shared-key' },
    body: { expectedLsn: 0 },
  });
  const alice = await request('alice');
  const bob = await request('bob');
  assert.deepEqual(bodyOf(alice).results, [{ by: 'u1' }]);
  assert.deepEqual(bodyOf(bob).results, [{ by: 'u2' }]);
  assert.equal(calls, 2);
  assert.equal(bodyOf(bob).checks!.idempotentDuplicate, undefined);

  const tenantless = createCluster({
    ports: portOf(null, () => ({ root: true })),
    verify: async () => ({ sub: 'root', tenant: null, scopes: ['admin'] }),
  });
  const rootWrite = await tenantless.handle({
    method: 'POST',
    path: '/workflows/ns/name/ref/runs',
    headers: { authorization: 'Bearer root', 'Idempotency-Key': 'root-key' },
    body: {},
  });
  assert.equal(rootWrite.status, 200);
});

test('an injected idempotency store is used as-is', async () => {
  const store = createIdempotencyStore({ ttl: 50, now: () => 0 });
  const cluster = createCluster({ ports: portOf(null, () => ({ ok: true })), verify, idempotency: store });
  const response = await cluster.handle({
    method: 'POST',
    path: '/workflows/ns/name/ref/runs',
    headers: { ...token, 'Idempotency-Key': 'injected' },
    body: {},
  });
  assert.equal(response.status, 200);
  assert.equal(store.size, 1);
});
