import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as sandbox from '../../dist/sandbox/index.js';
import {
  createMemoryWhitelistStore, createFileWhitelistStore, digestState, emptyWhitelistState,
  validateWhitelistState, WHITELIST_SCHEMA_VERSION,
  createEgressPolicy, createEgressRule, normalizeHost, normalizeUrl, isPrivateHost, isPrivateAddress,
  createEgressGuard,
  SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;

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
    'localhost', '::1', '::', '10.0.0.1', '127.8.9.10', '169.254.1.1', '172.16.0.1', '172.31.255.255',
    '192.168.1.1', '198.18.0.1', '198.19.255.255', '::ffff:127.0.0.1', 'fc00::1', 'fd12:3456::1',
    'fe80::1', 'febf::1', '0.0.0.0', '100.64.0.1', '100.127.255.255', '192.0.0.1', '192.0.2.1',
    '192.88.99.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1',
  ]) {
    assert.equal(isPrivateHost(host), true, host);
  }
  for (const host of [
    '8.8.8.8', 'example.com', '172.32.0.1', '198.20.0.1', '999.1.1.1', '1.2.3', '2001:db8::1',
    '100.128.0.1', '192.0.3.1', '198.51.101.1', '203.0.114.1', '::ffff:8.8.8.8',
  ]) {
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
  const decisions: unknown[] = [];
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
  const allowUntilEntry = store.read().entries[1] as Record<string, unknown>;
  assert.equal(allowUntilEntry.expiresAt, '2026-06-01T12:01:00Z');
  assert.equal(allowUntilEntry.port, null);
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
      (err) => !(err instanceof SandboxError) && (err as { code?: string }).code === 'ENAMETOOLONG',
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

test('private address detection fails closed on non-IP input and covers mapped forms', () => {
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('2001:db8::1'), false);
  assert.equal(isPrivateAddress('fc00::1'), true);
  assert.equal(isPrivateAddress('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateAddress('::ffff:8.8.8.8'), false);
  assert.equal(isPrivateAddress('not-an-ip'), true);
  assert.equal(isPrivateAddress(5), true);
});

test('egress guard pins resolved addresses and refuses any private answer', async () => {
  assert.throws(() => createEgressGuard(), TypeError);
  assert.throws(() => createEgressGuard({ policy: {} } as never), TypeError);
  const store = createMemoryWhitelistStore();
  store.update((state) => ({
    ...state,
    entries: [
      createEgressRule({ host: 'api.example.com' }, 0),
      createEgressRule({ host: '8.8.8.8' }, 0),
      createEgressRule({ host: '2001:db8::1' }, 0),
    ],
  }));
  const policy = createEgressPolicy({ store, now: () => 0 });
  assert.throws(() => createEgressGuard({ policy }), TypeError);

  const publicAnswers = [
    { address: '93.184.216.34', family: 4 },
    { address: '93.184.216.35', family: 4 },
  ];
  let asked = 0;
  const guard = createEgressGuard({
    policy,
    resolve: async (host) => {
      asked += 1;
      assert.equal(host, 'api.example.com');
      return publicAnswers;
    },
  });
  const decision = await guard.authorize({ runId: 'r1', url: 'https://api.example.com/x' });
  assert.equal(decision.allowed, true);
  assert.equal(decision.via, 'whitelist');
  assert.equal(decision.host, 'api.example.com');
  assert.equal(decision.port, 443);
  assert.equal(decision.method, 'GET');
  assert.deepEqual(decision.pinned, publicAnswers);
  assert.equal(Object.isFrozen(decision), true);
  assert.equal(Object.isFrozen(decision.pinned), true);
  assert.equal(Object.isFrozen(decision.pinned[0]), true);
  assert.equal(asked, 1);

  // A public name that resolves to a private address is refused.
  const privateGuard = createEgressGuard({
    policy,
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  await assert.rejects(
    () => privateGuard.authorize({ runId: 'r1', url: 'https://api.example.com/' }),
    isCode(SANDBOX_ERRORS.EGRESS_PRIVATE_ADDRESS),
  );
  // Every answer must be public, not just the first.
  const mixedGuard = createEgressGuard({
    policy,
    resolve: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.7', family: 4 },
    ],
  });
  await assert.rejects(
    () => mixedGuard.authorize({ runId: 'r1', url: 'https://api.example.com/' }),
    isCode(SANDBOX_ERRORS.EGRESS_PRIVATE_ADDRESS),
  );

  // An IP literal is checked and pinned without asking the resolver.
  let resolvedLiterals = 0;
  const literalGuard = createEgressGuard({
    policy,
    resolve: () => {
      resolvedLiterals += 1;
      return [];
    },
  });
  const v4 = await literalGuard.authorize({ runId: 'r1', url: 'https://8.8.8.8/x' });
  assert.deepEqual(v4.pinned, [{ address: '8.8.8.8', family: 4 }]);
  const v6 = await literalGuard.authorize({ runId: 'r1', url: 'https://[2001:db8::1]/x' });
  assert.deepEqual(v6.pinned, [{ address: '2001:db8::1', family: 6 }]);
  assert.equal(resolvedLiterals, 0);

  // Policy refusals happen before DNS, so a denied host never triggers a lookup.
  let looked = 0;
  const refusedGuard = createEgressGuard({
    policy,
    resolve: () => {
      looked += 1;
      return publicAnswers;
    },
  });
  await assert.rejects(
    () => refusedGuard.authorize({ runId: 'r1', url: 'https://blocked.example.com/' }),
    isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE),
  );
  assert.equal(looked, 0);
});

test('egress guard refuses empty or malformed resolver answers', async () => {
  const store = createMemoryWhitelistStore();
  store.update((state) => ({ ...state, entries: [createEgressRule({ host: 'api.example.com' }, 0)] }));
  const policy = createEgressPolicy({ store, now: () => 0 });
  const badAnswers = [undefined, [], [null], [5], [{ address: 5 }], [{ address: '' }], [{ address: 'nope' }]];
  for (const answer of badAnswers) {
    const guard = createEgressGuard({ policy, resolve: async () => answer });
    await assert.rejects(
      () => guard.authorize({ runId: 'r1', url: 'https://api.example.com/' }),
      isCode(SANDBOX_ERRORS.EGRESS_DNS),
      JSON.stringify(answer),
    );
  }
});

test('method-scoped whitelist entries normalize, upsert and digest differently from host-wide grants', () => {
  const { normalizeWhitelistMethods, normalizeWhitelistEntry, upsertWhitelistEntry, digestOf } = sandbox;

  assert.equal(normalizeWhitelistMethods(undefined), null);
  assert.equal(normalizeWhitelistMethods(null), null);
  assert.deepEqual(normalizeWhitelistMethods(['post', ' GET ', 'get', 'Post']), ['GET', 'POST']);
  assert.equal(Object.isFrozen(normalizeWhitelistMethods(['GET'])), true);
  for (const bad of [[], 'GET', [5], [''], ['  ']]) {
    assert.throws(() => normalizeWhitelistMethods(bad), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  }

  const hostWide = normalizeWhitelistEntry({ host: 'a.example', port: 443, note: null });
  assert.deepEqual(hostWide, { host: 'a.example', port: 443, note: null });
  assert.equal(Object.isFrozen(hostWide), true);
  assert.deepEqual(normalizeWhitelistEntry({ host: 'a.example', methods: ['post', 'get'] }),
    { host: 'a.example', methods: ['GET', 'POST'] });
  assert.throws(() => normalizeWhitelistEntry(null), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  assert.throws(() => normalizeWhitelistEntry([]), isCode(SANDBOX_ERRORS.REQUEST_INVALID));

  assert.throws(() => digestOf('no'), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  const wide = [{ host: 'a.example', port: 443, expiresAt: null, grantedBy: 'human', note: null }];
  const scoped = [{ host: 'a.example', port: 443, methods: ['POST'], expiresAt: null, grantedBy: 'human', note: null }];
  assert.notEqual(digestOf(wide), digestOf(scoped));
  assert.equal(digestOf(wide), digestOf([{ ...wide[0], methods: null }]));
  assert.equal(digestOf(scoped), digestOf(scoped));

  assert.throws(() => upsertWhitelistEntry('no', scoped[0]), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  const wideBase = [{ host: 'wide.example', port: 443, expiresAt: null, grantedBy: 'human', note: 'wide' }];
  const scopedEntry = { host: 'a.example', port: 443, methods: ['post'], expiresAt: null, grantedBy: 'human', note: 'POST /a' };
  // A new origin is appended.
  const added = upsertWhitelistEntry(wideBase, scopedEntry);
  assert.equal(added.length, 2);
  assert.deepEqual((added[1] as Record<string, unknown>).methods, ['POST']);
  // A host-wide grant already covers a narrower request: nothing changes.
  const hostWideSame = [{ host: 'a.example', port: 443, expiresAt: null, grantedBy: 'human', note: 'wide' }];
  assert.deepEqual(upsertWhitelistEntry(hostWideSame, scopedEntry), hostWideSame);
  assert.deepEqual(upsertWhitelistEntry(added, wideBase[0]), added);
  // A narrower request that is already a subset is a no-op.
  assert.deepEqual(upsertWhitelistEntry(added, { host: 'a.example', port: 443, methods: ['post'], grantedBy: 'later', note: 'dup' }), added);

  // Widening a method scope unions methods, replaces grantedBy and merges notes.
  const widened = upsertWhitelistEntry(added, {
    host: 'a.example', port: 443, methods: ['GET', 'POST'], grantedBy: 'release:cs_api_2', note: 'GET /a',
  });
  assert.equal(widened.length, 2);
  assert.deepEqual(widened[1], {
    host: 'a.example', port: 443, expiresAt: null, grantedBy: 'release:cs_api_2', note: 'POST /a; GET /a',
    methods: ['GET', 'POST'],
  });
  // Incoming host-wide scope widens a method scope to every method.
  const hostWidened = upsertWhitelistEntry(added, { host: 'a.example', port: 443, grantedBy: 'ops', note: '' });
  assert.deepEqual(hostWidened[1], {
    host: 'a.example', port: 443, expiresAt: null, grantedBy: 'ops', note: 'POST /a',
  });
  // Notes merge to null when both sides are empty.
  const unannotated = [{ host: 'n.example', port: 443, methods: ['GET'], expiresAt: null, grantedBy: 'human', note: null }];
  assert.deepEqual(upsertWhitelistEntry(unannotated, {
    host: 'n.example', port: 443, methods: ['POST'], grantedBy: 'next', note: 5,
  })[0], {
    host: 'n.example', port: 443, methods: ['GET', 'POST'], expiresAt: null, grantedBy: 'next', note: null,
  });
  // Duplicate and empty notes collapse; entries before the match may be malformed.
  const withJunk = [null, added[0], added[1]];
  const merged = upsertWhitelistEntry(withJunk, {
    host: 'a.example', port: 443, methods: ['POST', 'DELETE'], grantedBy: 'again', note: 'POST /a',
  });
  assert.equal(merged.length, 3);
  const mergedEntry = merged[2] as Record<string, unknown>;
  assert.deepEqual(mergedEntry.methods, ['DELETE', 'POST']);
  assert.equal(mergedEntry.note, 'POST /a');

  // Port-less entries match port-less requests; non-object entries are skipped.
  const portless = [{ host: 'p.example', port: null, methods: ['GET'], expiresAt: null, grantedBy: 'human', note: null }];
  const portlessWidened = upsertWhitelistEntry(portless, {
    host: 'p.example', port: null, methods: ['POST'], grantedBy: 'op', note: null,
  });
  assert.deepEqual((portlessWidened[0] as Record<string, unknown>).methods, ['GET', 'POST']);
  assert.equal(upsertWhitelistEntry([null, 5], scopedEntry).length, 3);

  // Both store implementations expose upsert and persist the method scope.
  const memory = createMemoryWhitelistStore();
  const before = memory.digest();
  memory.upsert({
    host: 'a.example', port: null, methods: ['post'], expiresAt: null, grantedBy: 'release:cs_api_1', note: 'POST /a',
  });
  assert.notEqual(memory.digest(), before);
  assert.deepEqual((memory.read().entries[0] as Record<string, unknown>).methods, ['POST']);

  const dir = mkdtempSync(join(tmpdir(), 'operon-sb-'));
  try {
    const store = createFileWhitelistStore(join(dir, 'egress.json'));
    store.upsert({
      host: 'b.example', port: 443, methods: ['get'], expiresAt: null, grantedBy: 'release:cs_api_2', note: 'GET /b',
    });
    assert.equal(store.read().entries.length, 1);
    assert.deepEqual((store.read().entries[0] as Record<string, unknown>).methods, ['GET']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('egress policy enforces method scopes and keeps host-wide rules unchanged', () => {
  const nowMs = Date.parse('2026-06-01T12:00:00Z');
  const store = createMemoryWhitelistStore();
  store.update((state) => ({
    ...state,
    entries: [
      null,
      5,
      createEgressRule({ host: 'scoped.example.com', port: 443, methods: ['post'] }, nowMs),
      { host: 'legacy.example.com', port: 443, expiresAt: null, grantedBy: 'human', note: null, methods: [] },
    ],
  }));
  const policy = createEgressPolicy({
    store,
    now: () => nowMs,
    ask: () => ({ decision: 'deny' }),
  });
  assert.equal(policy.authorize({ runId: 'r1', url: 'https://scoped.example.com/x', method: 'post' }).via, 'whitelist');
  assert.throws(
    () => policy.authorize({ runId: 'r1', url: 'https://scoped.example.com/x', method: 'GET' }),
    isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED),
  );
  // An empty methods array keeps the historical host-wide meaning.
  assert.equal(policy.authorize({ runId: 'r2', url: 'https://legacy.example.com/x', method: 'DELETE' }).via, 'whitelist');
  // A malformed rule entry in the state file is skipped, not trusted.
  const malformed = createMemoryWhitelistStore();
  malformed.update((state) => ({ ...state, entries: [null, 5] }));
  const malformedPolicy = createEgressPolicy({ store: malformed, now: () => nowMs });
  assert.throws(
    () => malformedPolicy.authorize({ runId: 'r3', url: 'https://scoped.example.com/x' }),
    isCode(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE),
  );

  assert.throws(
    () => createEgressRule({ host: 'x.example', methods: [] }, nowMs),
    isCode(SANDBOX_ERRORS.REQUEST_INVALID),
  );
  assert.deepEqual(createEgressRule({ host: 'm.example', methods: ['post', 'get'] }, nowMs).methods, ['GET', 'POST']);
});

test('file whitelist store refuses syntactically corrupt state by name and releases its lock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-sb-corrupt-'));
  try {
    const file = join(dir, 'egress.json');
    const lockFile = `${file}.lock`;
    writeFileSync(file, '{"schemaVersion":1,"entries":[');
    const store = createFileWhitelistStore(file);
    assert.throws(() => store.read(), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
    assert.throws(() => store.digest(), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
    assert.throws(() => store.update((state) => state), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
    assert.equal(existsSync(lockFile), false);
    assert.equal(readFileSync(file, 'utf8'), '{"schemaVersion":1,"entries":[');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
