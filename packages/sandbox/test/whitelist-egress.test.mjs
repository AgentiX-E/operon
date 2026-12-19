import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createMemoryWhitelistStore, createFileWhitelistStore, digestState, emptyWhitelistState,
  validateWhitelistState, WHITELIST_SCHEMA_VERSION,
  createEgressPolicy, createEgressRule, normalizeHost, normalizeUrl, isPrivateHost, EGRESS_DECISIONS,
  SandboxError, SANDBOX_ERRORS,
} from '../src/index.mjs';

const isCode = (code) => (err) => err instanceof SandboxError && err.code === code;

test('host names normalize once: lowercase, trailing dots stripped, IPv6 bracketed', () => {
  assert.equal(normalizeHost('  Example.COM... '), 'example.com');
  assert.equal(normalizeHost('2001:db8::1'), '[2001:db8::1]');
  assert.equal(normalizeHost('[2001:DB8::1]'), '[2001:db8::1]');
  assert.throws(() => normalizeHost(''), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => normalizeHost(5), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => normalizeHost('[::1'), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  // Long runs of trailing dots are stripped in linear time, not by a regex.
  assert.equal(normalizeHost(`example.com${'.'.repeat(200_000)}`), 'example.com');
});

test('private address detection covers IPv4, IPv6, mapped and literals', () => {
  for (const host of [
    'localhost', '::1', '10.0.0.1', '127.8.9.10', '169.254.1.1', '172.16.0.1', '172.31.255.255',
    '192.168.1.1', '198.18.0.1', '198.19.255.255', '::ffff:127.0.0.1', 'fc00::1', 'fd12:3456::1',
    'fe80::1', 'febf::1',
  ]) {
    assert.equal(isPrivateHost(host), true, host);
  }
  for (const host of ['8.8.8.8', 'example.com', '172.32.0.1', '198.20.0.1', '999.1.1.1', '1.2.3', '2001:db8::1']) {
    assert.equal(isPrivateHost(host), false, host);
  }
});

test('URL normalization keeps scheme, explicit port and effective port separate', () => {
  assert.deepEqual(normalizeUrl('https://api.example.com/v1'), {
    host: 'api.example.com', port: null, effectivePort: 443, explicitPort: false, url: 'https://api.example.com/v1',
  });
  assert.deepEqual(normalizeUrl('http://api.example.com:8080/x'), {
    host: 'api.example.com', port: 8080, effectivePort: 8080, explicitPort: true, url: 'http://api.example.com:8080/x',
  });
  assert.equal(normalizeUrl('https://[::1]:8443/').host, '[::1]');
  assert.equal(normalizeUrl('http://example.com/').effectivePort, 80);
  assert.throws(() => normalizeUrl(''), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => normalizeUrl(7), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => normalizeUrl('not a url'), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => normalizeUrl('ftp://example.com'), isCode(SANDBOX_ERRORS.EGRESS_BAD_SCHEME));
});

test('egress rule validation refuses bad hosts, ports and deadlines', () => {
  const now = Date.parse('2026-06-01T12:00:00Z');
  const rule = createEgressRule({ host: 'Example.com.', expiresAt: '2026-06-01T12:01:00Z' }, now);
  assert.deepEqual(rule, {
    host: 'example.com', port: null, expiresAt: '2026-06-01T12:01:00Z', grantedBy: 'human', note: null,
  });
  assert.equal(Object.isFrozen(rule), true);
  assert.equal(createEgressRule({ host: 'example.com', port: 8443, note: 'n', grantedBy: 'ops' }, now).port, 8443);
  assert.throws(() => createEgressRule(null, now), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => createEgressRule([], now), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => createEgressRule({ host: 'x', port: 0 }, now), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => createEgressRule({ host: 'x', port: 70000 }, now), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => createEgressRule({ host: 'x', port: 1.5 }, now), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => createEgressRule({ host: 'x', expiresAt: 'tomorrow' }, now), isCode(SANDBOX_ERRORS.EGRESS_BAD_DEADLINE));
  assert.throws(() => createEgressRule({ host: 'x', expiresAt: '2026-06-01T12:00:00Z' }, now), isCode(SANDBOX_ERRORS.EGRESS_BAD_DEADLINE));
});

test('memory whitelist store updates through one entry point and clones values', () => {
  const store = createMemoryWhitelistStore();
  const empty = store.read();
  assert.deepEqual(empty, { schemaVersion: WHITELIST_SCHEMA_VERSION, entries: [] });
  const changed = store.update((state) => ({ ...state, entries: [...state.entries, createEgressRule({ host: 'a.example' }, 0)] }));
  assert.equal(changed.entries.length, 1);
  const read = store.read();
  read.entries.push({ host: 'mutated' });
  assert.equal(store.read().entries.length, 1);
  assert.equal(store.digest(), digestState(store.read()));
  assert.deepEqual(validateWhitelistState(empty), empty);
  assert.throws(() => validateWhitelistState({ schemaVersion: 2, entries: [] }), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => validateWhitelistState({ schemaVersion: 1, entries: 'no' }), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => validateWhitelistState(null), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.deepEqual(emptyWhitelistState(), { schemaVersion: 1, entries: [] });
});

test('file whitelist store persists atomically, rejects a live lock and reclaims a stale one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-sb-'));
  try {
    const file = join(dir, 'egress.json');
    const lockFile = `${file}.lock`;
    const store = createFileWhitelistStore(file);
    assert.deepEqual(store.read(), { schemaVersion: 1, entries: [] });
    assert.equal(store.digest(), digestState(emptyWhitelistState()));

    store.update((state) => ({ ...state, entries: [...state.entries, createEgressRule({ host: 'a.example' }, 0)] }));
    assert.equal(existsSync(file), true);
    assert.equal(existsSync(lockFile), false);
    assert.equal(store.read().entries.length, 1);
    assert.equal(store.digest(), digestState(JSON.parse(readFileSync(file, 'utf8'))));

    // A live lock refuses without touching the file.
    const before = readFileSync(file, 'utf8');
    writeFileSync(lockFile, 'held');
    assert.throws(
      () => store.update((state) => ({ ...state, entries: [] })),
      isCode(SANDBOX_ERRORS.LOCKED),
    );
    assert.equal(readFileSync(file, 'utf8'), before);
    rmSync(lockFile);

    // A stale lock is reclaimed and removed.
    writeFileSync(lockFile, 'stale');
    const past = new Date(Date.now() - 60_000);
    utimesSync(lockFile, past, past);
    store.update((state) => ({ ...state, entries: [...state.entries, createEgressRule({ host: 'b.example' }, 0)] }));
    assert.equal(existsSync(lockFile), false);
    assert.equal(store.read().entries.length, 2);

    // A corrupted state file is refused rather than silently overwritten.
    writeFileSync(file, JSON.stringify({ schemaVersion: 9, entries: [] }));
    assert.throws(() => store.read(), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('egress policy: whitelist first, private addresses always refused, no channel fails closed', () => {
  assert.throws(() => createEgressPolicy({}), TypeError);
  let nowMs = Date.parse('2026-06-01T12:00:00Z');
  const store = createMemoryWhitelistStore();
  store.update((state) => ({
    ...state,
    entries: [
      createEgressRule({ host: '127.0.0.1' }, nowMs),
      createEgressRule({ host: 'api.example.com', port: 8443 }, nowMs),
      createEgressRule({ host: 'temp.example.com', expiresAt: '2026-06-01T12:01:00Z' }, nowMs),
    ],
  }));
  const policy = createEgressPolicy({ store, now: () => nowMs });
  assert.equal(policy.authorize({ runId: 'r1', url: 'https://api.example.com:8443/v1' }).via, 'whitelist');

  assert.throws(() => policy.authorize(), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => policy.authorize({ runId: '', url: 'https://a.example' }), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => policy.authorize({ runId: 'r1', url: 'https://a.example', method: 5 }), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => policy.authorize({ runId: 'r1', url: 'file:///etc/passwd' }), isCode(SANDBOX_ERRORS.EGRESS_BAD_SCHEME));
  // Private address is refused even when the host is whitelisted.
  assert.throws(() => policy.authorize({ runId: 'r1', url: 'http://127.0.0.1/x' }), isCode(SANDBOX_ERRORS.EGRESS_PRIVATE_ADDRESS));
  // Ports do not blur: 8443 is open, 443 is not.
  assert.throws(
    () => policy.authorize({ runId: 'r1', url: 'https://api.example.com/v1' }),
    isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE),
  );
  // Expiry is judged at decision time.
  assert.equal(policy.authorize({ runId: 'r1', url: 'https://temp.example.com/' }).via, 'whitelist');
  nowMs = Date.parse('2026-06-01T12:01:00Z');
  assert.throws(
    () => policy.authorize({ runId: 'r1', url: 'https://temp.example.com/' }),
    isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE),
  );
  // A null-port rule matches the default port only, not an explicit :8443.
  const defaultStore = createMemoryWhitelistStore();
  defaultStore.update((state) => ({ ...state, entries: [createEgressRule({ host: 'default.example.com' }, nowMs)] }));
  const defaultPolicy = createEgressPolicy({ store: defaultStore, now: () => nowMs });
  assert.equal(defaultPolicy.authorize({ runId: 'r1', url: 'https://default.example.com/x' }).via, 'whitelist');
  assert.throws(
    () => defaultPolicy.authorize({ runId: 'r1', url: 'https://default.example.com:8443/x' }),
    isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE),
  );
  const explicitStore = createMemoryWhitelistStore();
  explicitStore.update((state) => ({ ...state, entries: [createEgressRule({ host: 'explicit.example.com', port: 443 }, nowMs)] }));
  const explicitPolicy = createEgressPolicy({ store: explicitStore, now: () => nowMs });
  assert.equal(explicitPolicy.authorize({ runId: 'r1', url: 'https://explicit.example.com/x' }).via, 'whitelist');
});

test('egress four verdicts: allow-once, deny remembered, allow-forever and allow-until', () => {
  const nowMs = Date.parse('2026-06-01T12:00:00Z');
  const store = createMemoryWhitelistStore();
  const decisions = [];
  const asked = [];
  const policy = createEgressPolicy({
    store,
    now: () => nowMs,
    ask: (request) => {
      asked.push(request);
      return decisions.shift();
    },
  });

  // allow-once is bound to the method the human saw.
  decisions.push({ decision: 'allow-once' });
  assert.equal(policy.authorize({ runId: 'r1', url: 'https://api.example.com/pets', method: 'get' }).via, 'ask');
  assert.equal(store.read().entries.length, 0);
  assert.equal(policy.authorize({ runId: 'r1', url: 'https://api.example.com/pets', method: 'GET' }).via, 'allow-once');
  assert.equal(policy.isAllowOnceActive('r1|api.example.com|443|GET'), true);
  assert.equal(asked.length, 1);
  decisions.push({ decision: 'deny' });
  assert.throws(
    () => policy.authorize({ runId: 'r1', url: 'https://api.example.com/pets', method: 'DELETE' }),
    isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED),
  );
  assert.deepEqual(policy.deniedHosts('r1'), ['api.example.com']);
  assert.deepEqual(policy.deniedHosts('other'), []);
  // The denial is remembered for this run: no second prompt.
  assert.throws(
    () => policy.authorize({ runId: 'r1', url: 'https://api.example.com/other', method: 'POST' }),
    isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED),
  );
  assert.equal(asked.length, 2);

  // Unknown or missing decisions are refused.
  decisions.push({ decision: 'maybe' });
  assert.throws(
    () => policy.authorize({ runId: 'r2', url: 'https://b.example.com/' }),
    isCode(SANDBOX_ERRORS.EGRESS_BAD_DECISION),
  );
  decisions.push(null);
  assert.throws(
    () => policy.authorize({ runId: 'r2', url: 'https://b.example.com/' }),
    isCode(SANDBOX_ERRORS.EGRESS_BAD_DECISION),
  );

  // allow-forever writes through the single update().
  decisions.push({ decision: 'allow-forever', note: 'trusted feed' });
  assert.equal(policy.authorize({ runId: 'r2', url: 'https://b.example.com:8443/feed' }).via, 'allow-forever');
  assert.equal(store.read().entries.length, 1);
  assert.deepEqual(store.read().entries[0], {
    host: 'b.example.com', port: 8443, expiresAt: null, grantedBy: 'human', note: 'trusted feed',
  });
  assert.equal(policy.authorize({ runId: 'r2', url: 'https://b.example.com:8443/next' }).via, 'whitelist');

  // allow-until requires a future deadline.
  decisions.push({ decision: 'allow-until' });
  assert.throws(
    () => policy.authorize({ runId: 'r3', url: 'https://c.example.com/' }),
    isCode(SANDBOX_ERRORS.EGRESS_BAD_DEADLINE),
  );
  decisions.push({ decision: 'allow-until', deadline: '2020-01-01T00:00:00Z' });
  assert.throws(
    () => policy.authorize({ runId: 'r3', url: 'https://c.example.com/' }),
    isCode(SANDBOX_ERRORS.EGRESS_BAD_DEADLINE),
  );
  assert.equal(store.read().entries.length, 1);
  decisions.push({ decision: 'allow-until', deadline: '2026-06-01T12:01:00Z' });
  assert.equal(policy.authorize({ runId: 'r3', url: 'https://c.example.com/' }).via, 'allow-until');
  assert.equal(store.read().entries.length, 2);
  assert.equal(store.read().entries[1].expiresAt, '2026-06-01T12:01:00Z');
  assert.equal(store.read().entries[1].port, null);
});

test('file whitelist store surfaces unexpected lock path failures unmodified', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-sb-'));
  try {
    const file = join(dir, 'egress.json');
    // A lock filename beyond NAME_MAX fails with ENAMETOOLONG, which must
    // surface untouched rather than be misreported as a held lock.
    const store = createFileWhitelistStore(file, { lockFile: join(dir, `${'x'.repeat(300)}.lock`) });
    assert.throws(
      () => store.update((state) => ({ ...state, entries: [] })),
      (err) => !(err instanceof SandboxError) && err.code === 'ENAMETOOLONG',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('egress policy defaults its clock to Date.now', () => {
  const store = createMemoryWhitelistStore();
  store.update((state) => ({
    ...state,
    entries: [createEgressRule({ host: 'clock.example.com', expiresAt: '2099-01-01T00:00:00Z' }, 0)],
  }));
  const policy = createEgressPolicy({ store });
  assert.equal(policy.authorize({ runId: 'r1', url: 'https://clock.example.com/' }).via, 'whitelist');
  const stale = createMemoryWhitelistStore();
  stale.update((state) => ({
    ...state,
    entries: [createEgressRule({ host: 'stale.example.com', expiresAt: '2000-01-01T00:00:00Z' }, 0)],
  }));
  const stalePolicy = createEgressPolicy({ store: stale });
  assert.throws(
    () => stalePolicy.authorize({ runId: 'r1', url: 'https://stale.example.com/' }),
    isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE),
  );
});
