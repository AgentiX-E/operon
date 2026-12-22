import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLUSTER_ERRORS, SCOPES, readHeader, authenticate, authorize, readExpectedLsn,
} from '../dist/index.js';
import type { ClusterRoute, Principal } from '../dist/index.js';

const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;
const principalOf = (scopes: string[]) => async (): Promise<Principal> => ({ sub: 'u1', tenant: 'acme', scopes });
const routeOf = (scope: string, extra: { tenantScoped?: boolean } = {}): ClusterRoute => (
  { method: 'GET', path: '/x', operation: 'x.y', scope, write: false, idempotent: false, tenantScoped: extra.tenantScoped !== false }
);

test('readHeader is case-insensitive and tolerates array values', () => {
  assert.equal(readHeader({ 'X-Tenant-Id': 'acme' }, 'x-tenant-id'), 'acme');
  assert.equal(readHeader({ 'x-tenant-id': ['first', 'second'] }, 'X-Tenant-Id'), 'first');
  assert.equal(readHeader({ 'x-tenant-id': 7 }, 'x-tenant-id'), undefined);
  assert.equal(readHeader(null, 'x-tenant-id'), undefined);
  assert.equal(readHeader({}, 'authorization'), undefined);
});

test('authenticate accepts only a Bearer token whose verifier returns a valid principal', async () => {
  assert.deepEqual(SCOPES, ['read', 'admin', 'audit', 'platform']);
  const headers = { Authorization: 'Bearer tok-1' };
  const principal = await authenticate(headers, { verify: principalOf(['read', 'read']) });
  assert.deepEqual(principal, { sub: 'u1', tenant: 'acme', scopes: ['read'] });
  assert.equal(Object.isFrozen(principal), true);

  await assert.rejects(() => authenticate({}, { verify: principalOf(['read']) }),
    (err) => codeOf(err) === CLUSTER_ERRORS.UNAUTHENTICATED);
  await assert.rejects(() => authenticate({ authorization: 'Basic abc' }, { verify: principalOf(['read']) }),
    (err) => codeOf(err) === CLUSTER_ERRORS.AUTH_SCHEME);
  await assert.rejects(() => authenticate(headers, {}),
    (err) => codeOf(err) === CLUSTER_ERRORS.NOT_WIRED);
  await assert.rejects(() => authenticate(headers, { verify: async () => { throw new Error('boom'); } }),
    (err) => codeOf(err) === CLUSTER_ERRORS.TOKEN_INVALID);
  await assert.rejects(() => authenticate(headers, { verify: async () => null }),
    (err) => codeOf(err) === CLUSTER_ERRORS.TOKEN_INVALID);
  await assert.rejects(() => authenticate(headers, { verify: async () => ({ sub: '', scopes: [] }) }),
    (err) => codeOf(err) === CLUSTER_ERRORS.TOKEN_INVALID);
  await assert.rejects(() => authenticate(headers, { verify: async () => ({ sub: 'u1', scopes: 'read' }) }),
    (err) => codeOf(err) === CLUSTER_ERRORS.TOKEN_INVALID);
  await assert.rejects(() => authenticate(headers, { verify: async () => ({ sub: 'u1', scopes: ['write'] }) }),
    (err) => codeOf(err) === CLUSTER_ERRORS.TOKEN_INVALID);
  await assert.rejects(() => authenticate(headers, { verify: async () => ({ sub: 'u1', tenant: '', scopes: [] }) }),
    (err) => codeOf(err) === CLUSTER_ERRORS.TOKEN_INVALID);
  const noTenant = await authenticate(headers, { verify: async () => ({ sub: 'u2', scopes: [] }) });
  assert.equal(noTenant.tenant, null);
});

test('authorize checks scope implication and the multi-tenant header agreement', () => {
  const read = routeOf('read');
  const admin = routeOf('admin');
  const audit = routeOf('audit');
  const platform = routeOf('platform', { tenantScoped: false });
  const user: Principal = { sub: 'u1', tenant: 'acme', scopes: ['read'] };
  const operator: Principal = { sub: 'u2', tenant: 'acme', scopes: ['admin'] };
  const auditor: Principal = { sub: 'u3', tenant: 'acme', scopes: ['audit'] };
  const root: Principal = { sub: 'u4', tenant: null, scopes: ['platform'] };

  assert.equal(authorize(user, read, { headers: {}, params: {}, multiTenant: false }), user);
  assert.throws(() => authorize(user, admin, { headers: {}, params: {}, multiTenant: false }),
    (err) => codeOf(err) === CLUSTER_ERRORS.FORBIDDEN);
  assert.equal(authorize(operator, read, { headers: {}, params: {}, multiTenant: false }), operator);
  assert.equal(authorize(auditor, audit, { headers: {}, params: {}, multiTenant: false }), auditor);
  assert.equal(authorize(root, admin, { headers: {}, params: {}, multiTenant: false }), root);
  assert.equal(authorize(root, routeOf('audit', { tenantScoped: false }), { headers: {}, params: {}, multiTenant: true }), root);

  const scoped = { headers: { 'x-tenant-id': 'acme' }, params: { tenant: 'acme' }, multiTenant: true };
  assert.equal(authorize(user, read, scoped), user);
  assert.equal(authorize(root, platform, { headers: {}, params: {}, multiTenant: true }), root);
  assert.throws(() => authorize(user, read, { headers: {}, params: {}, multiTenant: true }),
    (err) => codeOf(err) === CLUSTER_ERRORS.TENANT_SCOPE);
  assert.equal(authorize(user, read, { headers: { 'x-tenant-id': ['acme'] }, params: { tenant: 'acme' }, multiTenant: true }), user);
  assert.throws(() => authorize(user, read, { headers: { 'x-tenant-id': 'other' }, params: {}, multiTenant: true }),
    (err) => codeOf(err) === CLUSTER_ERRORS.TENANT_SCOPE);
  assert.throws(() => authorize(user, read, { headers: { 'x-tenant-id': 'acme' }, params: { tenant: 'other' }, multiTenant: true }),
    (err) => codeOf(err) === CLUSTER_ERRORS.TENANT_SCOPE);
});

test('readExpectedLsn validates the format and never compares against a position', () => {
  assert.equal(readExpectedLsn(null), null);
  assert.equal(readExpectedLsn([]), null);
  assert.equal(readExpectedLsn({ body: true }), null);
  assert.equal(readExpectedLsn({ expectedLsn: 0 }), 0);
  assert.equal(readExpectedLsn({ expectedLsn: 42 }), 42);
  assert.throws(() => readExpectedLsn({ expectedLsn: '42' }), (err) => codeOf(err) === CLUSTER_ERRORS.CAS_FORMAT);
  assert.throws(() => readExpectedLsn({ expectedLsn: 1.5 }), (err) => codeOf(err) === CLUSTER_ERRORS.CAS_FORMAT);
  assert.throws(() => readExpectedLsn({ expectedLsn: -1 }), (err) => codeOf(err) === CLUSTER_ERRORS.CAS_FORMAT);
});
