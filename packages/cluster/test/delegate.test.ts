import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCluster, ClusterError, CLUSTER_ERRORS, CLUSTER_ROUTES, PROBLEM_CONTENT_TYPE,
} from '../dist/index.js';
import type {
  ClusterRequest, ClusterResponse, Envelope, PortContext, VerifyResult,
} from '../dist/index.js';

const OP = 'b'.repeat(64);
const envelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  opId: OP,
  runId: 'run-cluster',
  pc: 1,
  step: { pc: 1, id: 's1', kind: 'call', tool: 'lookup' },
  effect: { type: 'tool', tool: 'lookup', args: {} },
  ...overrides,
});

const verify = (token: string): VerifyResult => {
  if (token === 'admin-token') return { sub: 'svc-gateway', scopes: ['admin'] };
  if (token === 'read-token') return { sub: 'reader', scopes: ['read'] };
  return null;
};

const envelopeOf = (response: ClusterResponse): Envelope<unknown> => response.body as Envelope<unknown>;

const delegatePath = (id = 'agent-1'): string => `/agents/${id}/delegate`;

test('the cluster route table exposes the agent delegate operation as an admin write', () => {
  const route = CLUSTER_ROUTES.find((entry) => entry.operation === 'agents.delegate');
  assert.deepEqual(route, {
    method: 'POST',
    path: '/agents/{id}/delegate',
    operation: 'agents.delegate',
    scope: 'admin',
    write: true,
    idempotent: false,
    tenantScoped: true,
  });
});

test('the cluster forwards the closed envelope to its agents.delegate port under an admin principal', async () => {
  const seen: PortContext[] = [];
  const receipt = { ok: true as const, value: { answer: 42 }, authority: { position: 3, digest: 'd3' } };
  const cluster = createCluster({
    verify,
    position: () => 3,
    ports: {
      agents: {
        delegate: (context: PortContext) => {
          seen.push(context);
          return receipt;
        },
      },
    },
  });
  const response: ClusterResponse = await cluster.handle({
    method: 'POST',
    path: delegatePath(),
    headers: { authorization: 'Bearer admin-token', 'x-operon-session': 'sess-1' },
    body: envelope(),
  });
  assert.equal(response.status, 200);
  const body = envelopeOf(response);
  assert.equal(body.results.length, 1);
  assert.deepEqual(body.results[0], receipt);
  assert.equal(body.applied, 3);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.params.id, 'agent-1');
  assert.deepEqual(seen[0]!.body, envelope());
  assert.equal(seen[0]!.headers['x-operon-session'], 'sess-1');
  assert.equal(seen[0]!.principal.sub, 'svc-gateway');
});

test('the delegate route refuses missing, invalid and under-scoped credentials as problem documents', async () => {
  let calls = 0;
  const cluster = createCluster({
    verify,
    ports: { agents: { delegate: () => { calls += 1; return { ok: true }; } } },
  });
  const call = (headers: Record<string, string>) => cluster.handle({
    method: 'POST', path: delegatePath(), headers, body: envelope(),
  });

  const anonymous = await call({});
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers['content-type'], PROBLEM_CONTENT_TYPE);
  assert.equal((anonymous.body as unknown as { code: string }).code, CLUSTER_ERRORS.UNAUTHENTICATED);

  const unknown = await call({ authorization: 'Bearer nope' });
  assert.equal(unknown.status, 401);
  assert.equal((unknown.body as unknown as { code: string }).code, CLUSTER_ERRORS.TOKEN_INVALID);

  const readOnly = await call({ authorization: 'Bearer read-token' });
  assert.equal(readOnly.status, 403);
  assert.equal((readOnly.body as unknown as { code: string }).code, CLUSTER_ERRORS.FORBIDDEN);

  const wrongMethod = await cluster.handle({
    method: 'GET', path: delegatePath(), headers: { authorization: 'Bearer admin-token' },
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal((wrongMethod.body as unknown as { code: string }).code, CLUSTER_ERRORS.METHOD_NOT_ALLOWED);
  assert.equal(calls, 0);
});

test('an unwired or failing delegate port stays a named cluster refusal', async () => {
  const unwired = createCluster({ verify, ports: {} });
  const missing = await unwired.handle({
    method: 'POST', path: delegatePath(), headers: { authorization: 'Bearer admin-token' }, body: envelope(),
  });
  assert.equal(missing.status, 500);
  assert.equal((missing.body as unknown as { code: string }).code, CLUSTER_ERRORS.NOT_WIRED);

  const failing = createCluster({
    verify,
    ports: { agents: { delegate: () => { throw new ClusterError(CLUSTER_ERRORS.JOB_INVALID, 'bad job'); } } },
  });
  const refused = await failing.handle({
    method: 'POST', path: delegatePath(), headers: { authorization: 'Bearer admin-token' }, body: envelope(),
  });
  assert.equal(refused.status, 400);
  assert.equal((refused.body as unknown as { code: string }).code, CLUSTER_ERRORS.JOB_INVALID);
});

test('a multi-tenant cluster requires x-tenant-id to agree with the principal on the delegate route', async () => {
  const cluster = createCluster({
    verify: (token: string): VerifyResult => (token === 'tenant-token'
      ? { sub: 'svc', tenant: 't1', scopes: ['admin'] } : null),
    multiTenant: true,
    ports: { agents: { delegate: () => ({ ok: true, value: null, authority: { position: 1, digest: 'd' } }) } },
  });
  const request = (headers: Record<string, string>): ClusterRequest => ({
    method: 'POST', path: delegatePath(), headers: { authorization: 'Bearer tenant-token', ...headers }, body: envelope(),
  });
  const missing = await cluster.handle(request({}));
  assert.equal(missing.status, 403);
  assert.equal((missing.body as unknown as { code: string }).code, CLUSTER_ERRORS.TENANT_SCOPE);

  const ok = await cluster.handle(request({ 'x-tenant-id': 't1' }));
  assert.equal(ok.status, 200);
  assert.equal((envelopeOf(ok).results[0] as { ok: boolean }).ok, true);
});
