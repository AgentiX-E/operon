import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createMemoryWhitelistStore, createFileWhitelistStore, createEgressPolicy, createEgressRule,
  normalizeWhitelistTenant, normalizeWhitelistEntry, normalizeWhitelistMethods,
  upsertWhitelistEntry, revokeWhitelistEntry, pruneExpiredWhitelistEntries,
  SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

test('TENANT scoped whitelist entries normalize, digest and isolate upserts', () => {
  assert.equal(normalizeWhitelistTenant(undefined), null);
  assert.equal(normalizeWhitelistTenant(null), null);
  assert.equal(normalizeWhitelistTenant('  team-a  '), 'team-a');
  for (const bad of ['', '   ', 5, {}]) {
    assert.throws(() => normalizeWhitelistTenant(bad), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  }

  const scoped = normalizeWhitelistEntry({
    host: 'a.example', port: 443, tenant: ' team-a ', methods: ['post', 'get'], grantedBy: 'x',
  });
  assert.deepEqual(scoped, {
    host: 'a.example', port: 443, tenant: 'team-a', methods: ['GET', 'POST'], grantedBy: 'x',
  });
  assert.equal(Object.isFrozen(scoped), true);
  assert.deepEqual(normalizeWhitelistEntry({ host: 'a.example', port: 443, note: null }),
    { host: 'a.example', port: 443, note: null });
  assert.throws(() => normalizeWhitelistEntry({ host: 'a.example', tenant: '' }),
    isCode(SANDBOX_ERRORS.REQUEST_INVALID));

  const base = [{ host: 'a.example', port: 443, tenant: 'team-a', grantedBy: 'x', note: null, methods: ['GET'] }];
  // A different tenant on the same origin is a separate grant, never merged.
  const isolated = upsertWhitelistEntry(base, {
    host: 'a.example', port: 443, tenant: 'team-b', methods: ['POST'], grantedBy: 'y',
  });
  assert.equal(isolated.length, 2);
  const isolatedSecond = isolated[1] as Record<string, unknown>;
  assert.equal(isolatedSecond.tenant, 'team-b');
  assert.deepEqual(isolatedSecond.methods, ['POST']);
  // Same tenant widens by union.
  const widened = upsertWhitelistEntry(isolated, {
    host: 'a.example', port: 443, tenant: 'team-a', methods: ['POST'], grantedBy: 'z', note: 'n',
  });
  assert.equal(widened.length, 2);
  const widenedFirst = widened[0] as Record<string, unknown>;
  assert.deepEqual(widenedFirst.methods, ['GET', 'POST']);
  assert.equal(widenedFirst.grantedBy, 'z');
  // A tenant-scoped grant never absorbs or is absorbed by an unscoped grant.
  const globalWide = upsertWhitelistEntry(widened, { host: 'a.example', port: 443, grantedBy: 'ops' });
  assert.equal(globalWide.length, 3);
  assert.equal('tenant' in (globalWide[2] as Record<string, unknown>), false);
  assert.notEqual(upsertWhitelistEntry(base, { ...base[0], tenant: 'team-b' }).length, base.length);

  const memory = createMemoryWhitelistStore();
  memory.upsert({ host: 'a.example', port: 443, tenant: 'team-a', methods: ['post'], grantedBy: 'x' });
  assert.equal((memory.read().entries[0] as Record<string, unknown>).tenant, 'team-a');
});

test('REVOKE removes whole origins or named methods and refuses to narrow a host-wide grant', () => {
  assert.throws(() => revokeWhitelistEntry('no', {}), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  for (const selector of [null, [], 'x']) {
    assert.throws(() => revokeWhitelistEntry([], selector), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  }
  for (const host of [undefined, '', '   ', 5]) {
    assert.throws(() => revokeWhitelistEntry([], { host, port: 443 }),
      isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  }
  assert.throws(() => revokeWhitelistEntry([], { host: 'a.example' }),
    isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  for (const port of [0, 70000, 1.5, '443']) {
    assert.throws(() => revokeWhitelistEntry([], { host: 'a.example', port }),
      isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  }
  assert.throws(() => revokeWhitelistEntry([], { host: 'a.example', port: 443, tenant: '' }),
    isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => revokeWhitelistEntry([], { host: 'a.example', port: 443, methods: [] }),
    isCode(SANDBOX_ERRORS.REQUEST_INVALID));

  const entries = [
    null,
    5,
    { host: 'a.example', port: 443, expiresAt: null, grantedBy: 'human', note: 'wide' },
    { host: 'b.example', port: 443, methods: ['GET', 'POST'], expiresAt: null, grantedBy: 'human', note: 'b' },
    { host: 'c.example', port: 443, tenant: 't1', methods: ['GET'], expiresAt: null, grantedBy: 'human', note: 'c' },
    { host: 'd.example', port: null, methods: ['POST'], expiresAt: null, grantedBy: 'human', note: 'd' },
  ];

  // Selectors normalize the host; malformed legacy entries are preserved.
  const withoutWide = revokeWhitelistEntry(entries, { host: ' A.EXAMPLE... ', port: 443 });
  assert.equal(withoutWide.length, entries.length - 1);
  assert.equal(withoutWide.some((entry) => isRecord(entry) && entry.host === 'a.example'), false);
  assert.equal(withoutWide[0], null);
  assert.equal(withoutWide[1], 5);

  // Method-scoped revocation subtracts, leaves untouched entries identical, and removes when empty.
  const narrowed = revokeWhitelistEntry(entries, { host: 'b.example', port: 443, methods: ['get'] });
  const narrowedEntry = narrowed.find((entry) => isRecord(entry) && entry.host === 'b.example') as Record<string, unknown>;
  assert.deepEqual(narrowedEntry.methods, ['POST']);
  assert.equal(Object.isFrozen(narrowedEntry), true);
  const unchanged = revokeWhitelistEntry(entries, { host: 'b.example', port: 443, methods: ['put'] });
  assert.equal(unchanged.find((entry) => isRecord(entry) && entry.host === 'b.example'),
    entries.find((entry) => isRecord(entry) && entry.host === 'b.example'));
  const removed = revokeWhitelistEntry(entries, { host: 'b.example', port: 443, methods: ['post', 'GET'] });
  assert.equal(removed.some((entry) => isRecord(entry) && entry.host === 'b.example'), false);

  // Tenant-scoped selectors touch only that tenant; unscoped selectors leave tenant entries alone.
  const tenantMiss = revokeWhitelistEntry(entries, { host: 'c.example', port: 443 });
  assert.equal(tenantMiss.length, entries.length);
  const tenantHit = revokeWhitelistEntry(entries, {
    host: 'c.example', port: 443, tenant: ' t1 ', methods: ['GET'],
  });
  assert.equal(tenantHit.some((entry) => isRecord(entry) && entry.host === 'c.example'), false);

  // Port-less entries are addressed with an explicit null port.
  const portless = revokeWhitelistEntry(entries, { host: 'd.example', port: null, methods: ['post'] });
  assert.equal(portless.some((entry) => isRecord(entry) && entry.host === 'd.example'), false);

  // A host-wide grant cannot be narrowed by subtraction.
  assert.throws(
    () => revokeWhitelistEntry(entries, { host: 'a.example', port: 443, methods: ['GET'] }),
    isCode(SANDBOX_ERRORS.WHITELIST_SCOPE),
  );

  const memory = createMemoryWhitelistStore();
  memory.upsert({ host: 'm.example', port: 443, methods: ['GET', 'POST'], grantedBy: 'x' });
  const before = memory.digest();
  memory.revoke({ host: 'm.example', port: 443, methods: ['get'] });
  assert.notEqual(memory.digest(), before);
  assert.deepEqual((memory.read().entries[0] as Record<string, unknown>).methods, ['POST']);

  const dir = mkdtempSync(join(tmpdir(), 'operon-wl-'));
  try {
    const file = createFileWhitelistStore(join(dir, 'egress.json'));
    file.upsert({ host: 'f.example', port: 443, tenant: 't9', methods: ['GET'], grantedBy: 'x' });
    assert.deepEqual(file.revoke({ host: 'f.example', port: 443, tenant: 't9' }).entries, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PRUNE expired whitelist grants honors time and preserves malformed entries', () => {
  assert.throws(() => pruneExpiredWhitelistEntries('no', 0), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  for (const now of [NaN, Infinity, -Infinity, '0']) {
    assert.throws(() => pruneExpiredWhitelistEntries([], now), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  }
  const nowMs = Date.parse('2026-06-01T12:00:00Z');
  const entries = [
    null,
    5,
    { host: 'expired.example', port: 443, expiresAt: '2026-06-01T12:00:00Z', grantedBy: 'x' },
    { host: 'future.example', port: 443, expiresAt: '2026-06-01T12:00:01Z', grantedBy: 'x' },
    { host: 'standing.example', port: 443, expiresAt: null, grantedBy: 'x' },
    { host: 'bad-date.example', port: 443, expiresAt: 'tomorrow', grantedBy: 'x' },
    { host: 'no-date.example', port: 443, grantedBy: 'x' },
  ];
  const pruned = pruneExpiredWhitelistEntries(entries, nowMs);
  assert.equal(pruned.length, entries.length - 1);
  assert.equal(pruned.some((entry) => isRecord(entry) && entry.host === 'expired.example'), false);
  assert.equal(pruned.some((entry) => isRecord(entry) && entry.host === 'bad-date.example'), true);

  const memory = createMemoryWhitelistStore();
  memory.upsert({ host: 'old.example', port: 443, expiresAt: '2000-01-01T00:00:00Z', grantedBy: 'x' });
  memory.upsert({ host: 'new.example', port: 443, expiresAt: '2099-01-01T00:00:00Z', grantedBy: 'x' });
  memory.pruneExpired(nowMs);
  assert.deepEqual(memory.read().entries.map((entry) => (entry as Record<string, unknown>).host), ['new.example']);
  memory.pruneExpired();
  assert.equal(memory.read().entries.length, 1);

  const dir = mkdtempSync(join(tmpdir(), 'operon-pr-'));
  try {
    const file = createFileWhitelistStore(join(dir, 'egress.json'));
    file.upsert({ host: 'old.example', port: 443, expiresAt: '2000-01-01T00:00:00Z', grantedBy: 'x' });
    assert.equal(file.pruneExpired().entries.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EGRESS tenant scopes isolate grants, allow-once, denials and human decisions', () => {
  const nowMs = Date.parse('2026-06-01T12:00:00Z');
  assert.throws(() => createEgressRule({ host: 'x', tenant: '' }, nowMs),
    isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => createEgressRule({ host: 'x', tenant: 5 }, nowMs),
    isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.deepEqual(createEgressRule({ host: 'x', tenant: ' t ' }, nowMs).tenant, 't');
  assert.equal('tenant' in createEgressRule({ host: 'x' }, nowMs), false);

  const store = createMemoryWhitelistStore();
  store.update((state) => ({
    ...state,
    entries: [
      createEgressRule({ host: 'global.example', port: 443 }, nowMs),
      createEgressRule({ host: 'shared.example', port: 443, tenant: 't1', methods: ['post'] }, nowMs),
      createEgressRule({ host: 'shared.example', port: 443, tenant: 't2', methods: ['get'] }, nowMs),
      { host: 'malformed.example', port: 443, tenant: 5, expiresAt: null, grantedBy: 'human' },
      { host: 'blank.example', port: 443, tenant: '   ', expiresAt: null, grantedBy: 'human' },
      { host: 'null.example', port: 443, tenant: null, expiresAt: null },
    ],
  }));
  const asked: Record<string, unknown>[] = [];
  let next: unknown = null;
  const policy = createEgressPolicy({
    store,
    now: () => nowMs,
    ask: (request) => {
      asked.push(request);
      return next;
    },
  });
  const closed = createEgressPolicy({ store, now: () => nowMs });

  // Global grants stay available to every tenant; tenant grants match only their own tenant.
  assert.equal(policy.authorize({ runId: 'r1', url: 'https://global.example/x', method: 'DELETE' }).via, 'whitelist');
  assert.equal(policy.authorize({
    runId: 'r1', url: 'https://shared.example/x', method: 'post', tenant: 't1',
  }).via, 'whitelist');
  assert.equal(policy.authorize({
    runId: 'r1', url: 'https://shared.example/x', method: 'get', tenant: 't2',
  }).via, 'whitelist');
  for (const tenant of [undefined, 't1', 't2']) {
    const method = tenant === 't1' ? 'GET' : 'POST';
    assert.throws(
      () => closed.authorize({ runId: 'r1', url: 'https://shared.example/x', method, tenant }),
      isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE),
    );
  }
  for (const tenant of ['', '   ', 5]) {
    assert.throws(() => policy.authorize({ runId: 'r1', url: 'https://shared.example/x', tenant }),
      isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  }
  // A malformed stored tenant is skipped rather than treated as global.
  assert.throws(() => closed.authorize({ runId: 'r1', url: 'https://malformed.example/x', tenant: 't1' }),
    isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE));
  assert.throws(() => closed.authorize({ runId: 'r1', url: 'https://blank.example/x' }),
    isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE));
  // An explicit null tenant is the same as an unscoped global grant.
  assert.equal(policy.authorize({ runId: 'r1', url: 'https://null.example/x', method: 'GET' }).via, 'whitelist');

  // allow-once is per tenant and per method.
  next = { decision: 'allow-once' };
  assert.equal(policy.authorize({
    runId: 'r2', url: 'https://once.example/a', method: 'GET', tenant: 't1',
  }).via, 'ask');
  assert.equal(asked.at(-1)?.tenant, 't1');
  assert.equal(policy.isAllowOnceActive('r2|t1|once.example|443|GET'), true);
  assert.equal(policy.authorize({
    runId: 'r2', url: 'https://once.example/a', method: 'GET', tenant: 't1',
  }).via, 'allow-once');
  assert.throws(() => closed.authorize({
    runId: 'r2', url: 'https://once.example/a', method: 'GET', tenant: 't2',
  }), isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE));

  // Denial memory is per tenant; another tenant still gets its own decision.
  next = { decision: 'deny' };
  assert.throws(() => policy.authorize({
    runId: 'r3', url: 'https://deny.example/x', method: 'GET', tenant: 't1',
  }), isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED));
  const asksAfterDeny = asked.length;
  assert.throws(() => policy.authorize({
    runId: 'r3', url: 'https://deny.example/y', method: 'POST', tenant: 't1',
  }), isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED));
  assert.equal(asked.length, asksAfterDeny);
  assert.deepEqual(policy.deniedHosts('r3', 't1'), ['deny.example']);
  assert.deepEqual(policy.deniedHosts('r3', 't2'), []);
  assert.deepEqual(policy.deniedHosts('r3'), []);
  assert.deepEqual(policy.deniedHosts('r3', null), []);
  assert.deepEqual(policy.deniedHosts('r3', ''), []);
  next = { decision: 'allow-once' };
  assert.equal(policy.authorize({
    runId: 'r3', url: 'https://deny.example/y', method: 'POST', tenant: 't2',
  }).via, 'ask');

  // A standing human grant is written for that tenant only.
  next = { decision: 'allow-forever', note: 'tenant feed' };
  assert.equal(policy.authorize({
    runId: 'r4', url: 'https://feed.example:8443/x', method: 'GET', tenant: 't3',
  }).via, 'allow-forever');
  const granted = store.read().entries.at(-1) as Record<string, unknown>;
  assert.equal(granted.tenant, 't3');
  assert.equal(policy.authorize({
    runId: 'r4', url: 'https://feed.example:8443/y', method: 'GET', tenant: 't3',
  }).via, 'whitelist');
  assert.throws(() => closed.authorize({
    runId: 'r4', url: 'https://feed.example:8443/y', method: 'GET', tenant: 't2',
  }), isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE));

  // Without a tenant the legacy unscoped key and request shape are unchanged.
  const legacyStore = createMemoryWhitelistStore();
  const legacyAsked: Record<string, unknown>[] = [];
  const legacy = createEgressPolicy({
    store: legacyStore,
    now: () => nowMs,
    ask: (request) => {
      legacyAsked.push(request);
      return { decision: 'allow-once' };
    },
  });
  assert.equal(legacy.authorize({ runId: 'r5', url: 'https://plain.example/x' }).via, 'ask');
  assert.equal(legacy.isAllowOnceActive('r5|plain.example|443|GET'), true);
  assert.equal('tenant' in (legacyAsked[0] as Record<string, unknown>), false);
  assert.deepEqual(normalizeWhitelistMethods(['get']), ['GET']);
});
