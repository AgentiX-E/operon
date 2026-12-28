import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS, OAUTH2_FENCE_DEFAULTS, OAUTH2_FENCE_MAX_CLAIMS,
  createFencedOAuth2TokenSource,
} from '../../dist/skills/index.js';
import type {
  FencedOAuth2TokenSourceOptions, OAuth2FencedRefreshTokenWriteback,
  OAuth2RefreshRecord, OAuth2RefreshVault, OAuth2TokenLease, OAuth2TokenRequest,
} from '../../dist/skills/index.js';

const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;
const isInput = (err: unknown): boolean => codeOf(err) === API_SKILL_ERRORS.INPUT;
const missingRef = (ref: string) => (err: unknown): boolean =>
  codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
  && (err as { details: { ref: string } }).details.ref === ref;

interface MemoryVault {
  readonly vault: OAuth2RefreshVault;
  readonly records: Map<string, OAuth2RefreshRecord>;
  readonly casCalls: Array<{ credentialId: string; expected: number | null; next: OAuth2RefreshRecord }>;
  failRead(): void;
}

function memoryVault(initial?: Record<string, OAuth2RefreshRecord>): MemoryVault {
  const records = new Map<string, OAuth2RefreshRecord>(
    Object.entries(initial ?? {}).map(([id, record]) => [id, structuredClone(record)]),
  );
  const casCalls: Array<{ credentialId: string; expected: number | null; next: OAuth2RefreshRecord }> = [];
  let readFails = false;
  const vault: OAuth2RefreshVault = {
    read(credentialId) {
      if (readFails) throw new Error('vault read failed');
      const record = records.get(credentialId);
      return record === undefined ? undefined : structuredClone(record);
    },
    compareAndSet(credentialId, expected, next) {
      casCalls.push({ credentialId, expected, next: structuredClone(next) });
      const current = records.get(credentialId);
      const currentEpoch = current === undefined ? null : current.epoch;
      if (currentEpoch !== expected) return false;
      if (expected !== null && next.epoch <= expected) return false;
      if (expected === null && next.epoch <= 0) return false;
      records.set(credentialId, structuredClone(next));
      return true;
    },
  };
  return {
    vault,
    records,
    casCalls,
    failRead() { readFails = true; },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('fenced source validates every option and fails closed on malformed vault records', async () => {
  const base = memoryVault();
  const fetchToken = (): OAuth2TokenLease => ({ accessToken: 'at', expiresAt: 10_000 });
  const badOptions: unknown[] = [
    null,
    {},
    { fetchToken },
    { fetchToken, vault: null, holder: 'proc-a' },
    { fetchToken, vault: { read: () => undefined }, holder: 'proc-a' },
    { fetchToken, vault: { compareAndSet: () => true }, holder: 'proc-a' },
    { fetchToken, vault: base.vault, holder: '' },
    { fetchToken, vault: base.vault, holder: 'bad holder' },
    { fetchToken, vault: base.vault, holder: 7 },
    { fetchToken, vault: base.vault, holder: 'proc-a', writeRefreshToken: 'nope' },
    { fetchToken, vault: base.vault, holder: 'proc-a', now: 'nope' },
    { fetchToken, vault: base.vault, holder: 'proc-a', wait: 'nope' },
    { fetchToken, vault: base.vault, holder: 'proc-a', leaseMs: 0 },
    { fetchToken, vault: base.vault, holder: 'proc-a', leaseMs: '10' },
    { fetchToken, vault: base.vault, holder: 'proc-a', leaseMs: Number.NaN },
    { fetchToken, vault: base.vault, holder: 'proc-a', waitTimeoutMs: -1 },
    { fetchToken, vault: base.vault, holder: 'proc-a', pollIntervalMs: 0 },
    { fetchToken, vault: base.vault, holder: 'proc-a', refreshSkewMs: -1 },
    { fetchToken, vault: base.vault, holder: 'proc-a', maxClaims: '4' },
    { fetchToken, vault: base.vault, holder: 'proc-a', maxClaims: 1.5 },
    { fetchToken, vault: base.vault, holder: 'proc-a', maxClaims: 0 },
    { fetchToken, vault: base.vault, holder: 'proc-a', maxClaims: OAUTH2_FENCE_MAX_CLAIMS + 1 },
  ];
  for (const options of badOptions) {
    assert.throws(() => createFencedOAuth2TokenSource(options), isInput);
  }
  assert.equal(OAUTH2_FENCE_DEFAULTS.leaseMs, 30000);
  assert.equal(OAUTH2_FENCE_DEFAULTS.waitTimeoutMs, 5000);
  assert.equal(OAUTH2_FENCE_DEFAULTS.pollIntervalMs, 25);
  assert.equal(OAUTH2_FENCE_DEFAULTS.maxClaims, 4);
  assert.equal(OAUTH2_FENCE_DEFAULTS.refreshSkewMs, 60000);
  assert.equal(OAUTH2_FENCE_MAX_CLAIMS, 16);

  // Every malformed stored record fails closed before any token fetch.
  const malformed: unknown[] = [
    null,
    [],
    'record',
    { epoch: '1' },
    { epoch: -1 },
    { epoch: 1.5 },
    { epoch: 1, owner: 7, leaseExpiresAt: 10 },
    { epoch: 1, owner: 'bad owner', leaseExpiresAt: 10 },
    { epoch: 1, owner: 'proc-b' },
    { epoch: 1, owner: 'proc-b', leaseExpiresAt: '10' },
    { epoch: 1, owner: 'proc-b', leaseExpiresAt: Number.POSITIVE_INFINITY },
    { epoch: 1, leaseExpiresAt: 10 },
    { epoch: 1, expiresAt: 10 },
    { epoch: 1, accessToken: 7, expiresAt: 10 },
    { epoch: 1, accessToken: '', expiresAt: 10 },
    { epoch: 1, accessToken: 'a\nb', expiresAt: 10 },
    { epoch: 1, accessToken: 'at' },
    { epoch: 1, accessToken: 'at', expiresAt: Number.NaN },
    { epoch: 1, refreshToken: 7 },
    { epoch: 1, refreshToken: '' },
    { epoch: 1, refreshToken: 'a\rb' },
  ];
  for (const record of malformed) {
    let fetches = 0;
    const store = memoryVault();
    store.records.set('svc', record as OAuth2RefreshRecord);
    const source = createFencedOAuth2TokenSource({
      fetchToken: () => { fetches += 1; return { accessToken: 'at', expiresAt: 1000 }; },
      vault: store.vault,
      holder: 'proc-a',
      now: () => 0,
    });
    await assert.rejects(source.token('svc'), missingRef('svc'));
    assert.equal(fetches, 0);
  }

  // A throwing vault read and invalid credential ids also fail closed.
  const broken = memoryVault();
  broken.failRead();
  const readFailure = createFencedOAuth2TokenSource({
    fetchToken, vault: broken.vault, holder: 'proc-a', now: () => 0,
  });
  await assert.rejects(readFailure.token('svc'), missingRef('svc'));
  const healthy = createFencedOAuth2TokenSource({
    fetchToken, vault: base.vault, holder: 'proc-a', now: () => 0,
  });
  await assert.rejects(healthy.token('bad id'), isInput);
  assert.throws(() => healthy.invalidate(''), isInput);
  await assert.rejects(healthy.refresh('svc', ''), isInput);
  await assert.rejects(healthy.refresh('svc', 'a\nb'), isInput);
  await assert.rejects(healthy.refresh('svc', 7 as unknown as string), isInput);

  // A vault record with a full field set and a minimal record are accepted.
  let clock = 100;
  const full = memoryVault();
  full.records.set('svc', {
    epoch: 3, owner: 'proc-b', leaseExpiresAt: 200, accessToken: 'at-full', expiresAt: 1000,
    refreshToken: 'rt-full',
  });
  const adopting = createFencedOAuth2TokenSource({
    fetchToken: () => { throw new Error('must not fetch'); },
    vault: full.vault,
    holder: 'proc-a',
    now: () => clock,
    refreshSkewMs: 0,
  });
  assert.equal(await adopting.token('svc'), 'at-full');
  assert.deepEqual(full.records.get('svc'), {
    epoch: 3, owner: 'proc-b', leaseExpiresAt: 200, accessToken: 'at-full', expiresAt: 1000,
    refreshToken: 'rt-full',
  });
  clock = 1000;
  const minimal = memoryVault({ svc: { epoch: 2 } });
  let minimalFetches = 0;
  const claiming = createFencedOAuth2TokenSource({
    fetchToken: () => { minimalFetches += 1; return { accessToken: 'at-min', expiresAt: 5000 }; },
    vault: minimal.vault,
    holder: 'proc-a',
    now: () => clock,
    refreshSkewMs: 0,
  });
  assert.equal(await claiming.token('svc'), 'at-min');
  assert.equal(minimalFetches, 1);
  assert.deepEqual(minimal.records.get('svc'), {
    epoch: 4, accessToken: 'at-min', expiresAt: 5000,
  });
  assert.deepEqual(minimal.casCalls, [
    { credentialId: 'svc', expected: 2, next: { epoch: 3, owner: 'proc-a', leaseExpiresAt: 31_000 } },
    { credentialId: 'svc', expected: 3, next: { epoch: 4, accessToken: 'at-min', expiresAt: 5000 } },
  ]);
});

test('claim, commit, mirror fencing epoch and single-flight cache cover rotation', async () => {
  let clock = 1000;
  const store = memoryVault();
  const requests: OAuth2TokenRequest[] = [];
  const writes: OAuth2FencedRefreshTokenWriteback[] = [];
  let grant = 0;
  const source = createFencedOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      requests.push(request);
      grant += 1;
      return {
        accessToken: `at-${grant}`,
        expiresAt: clock + 1000,
        refreshToken: `rt-${grant}`,
      };
    },
    vault: store.vault,
    holder: 'proc-a',
    writeRefreshToken: (writeback: OAuth2FencedRefreshTokenWriteback) => { writes.push(writeback); },
    now: () => clock,
    refreshSkewMs: 100,
  });
  assert.equal(await source.token('svc'), 'at-1');
  assert.deepEqual(requests, [{ credentialId: 'svc', now: 1000 }]);
  assert.deepEqual(store.records.get('svc'), {
    epoch: 2, accessToken: 'at-1', expiresAt: 2000, refreshToken: 'rt-1',
  });
  assert.deepEqual(writes, [{ credentialId: 'svc', refreshToken: 'rt-1', now: 1000, fencingToken: 2 }]);
  assert.equal(store.casCalls.length, 2);

  // A cached fresh token needs no vault read and no fetch.
  clock = 1100;
  assert.equal(await source.token('svc'), 'at-1');
  assert.equal(requests.length, 1);
  assert.equal(store.casCalls.length, 2);

  // Past the skew window the concurrent acquisitions coalesce into one claim,
  // one fetch with the held refresh token and one fenced commit.
  clock = 1950;
  const shared = await Promise.all([source.token('svc'), source.token('svc'), source.token('svc')]);
  assert.deepEqual(shared, ['at-2', 'at-2', 'at-2']);
  assert.deepEqual(requests[1], { credentialId: 'svc', now: 1950, refreshToken: 'rt-1' });
  assert.deepEqual(store.records.get('svc'), {
    epoch: 4, accessToken: 'at-2', expiresAt: 2950, refreshToken: 'rt-2',
  });
  assert.deepEqual(writes[1], { credentialId: 'svc', refreshToken: 'rt-2', now: 1950, fencingToken: 4 });
  assert.equal(requests.length, 2);

  // Forced refresh with the cached token equal to the stale token rotates once.
  clock = 2950;
  assert.equal(await source.refresh('svc', 'at-2'), 'at-3');
  assert.deepEqual(requests[2], { credentialId: 'svc', now: 2950, refreshToken: 'rt-2' });
  assert.equal(writes.length, 3);
  assert.equal(writes[2]!.fencingToken, 6);

  // Concurrent forced refreshes of the same stale token share one claim.
  clock = 3950;
  const forced = await Promise.all([
    source.refresh('svc', 'at-3'),
    source.refresh('svc', 'at-3'),
  ]);
  assert.deepEqual(forced, ['at-4', 'at-4']);
  assert.equal(requests.length, 4);

  // A forced refresh of a token that was already replaced reuses the cache.
  clock = 4400;
  assert.equal(await source.refresh('svc', 'at-0'), 'at-4');
  assert.equal(requests.length, 4);

  // When the cached replacement is past the skew window the normal path runs.
  clock = 4900;
  assert.equal(await source.refresh('svc', 'at-0'), 'at-5');
  assert.deepEqual(requests[4], { credentialId: 'svc', now: 4900, refreshToken: 'rt-4' });

  // Invalidating drops local state only: the next call adopts the vault token.
  source.invalidate('svc');
  assert.equal(await source.token('svc'), 'at-5');
  assert.equal(requests.length, 5);
  assert.deepEqual(writes.at(-1), {
    credentialId: 'svc', refreshToken: 'rt-5', now: 4900, fencingToken: 10,
  });
});

test('a forced refresh joining an adopting single-flight re-claims instead of returning the stale token', async () => {
  let clock = 1000;
  const store = memoryVault({
    svc: { epoch: 5, accessToken: 'at-stale', expiresAt: 5000, refreshToken: 'rt-vault' },
  });
  const gate = deferred<void>();
  let firstRead = true;
  const gatedVault: OAuth2RefreshVault = {
    async read(credentialId) {
      if (firstRead) {
        firstRead = false;
        await gate.promise;
      }
      return store.vault.read(credentialId);
    },
    compareAndSet(credentialId, expected, next) {
      return store.vault.compareAndSet(credentialId, expected, next);
    },
  };
  const requests: OAuth2TokenRequest[] = [];
  const source = createFencedOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      requests.push(request);
      return { accessToken: 'at-new', expiresAt: 6000, refreshToken: 'rt-new' };
    },
    vault: gatedVault,
    holder: 'proc-a',
    now: () => clock,
    refreshSkewMs: 100,
  });
  const adopting = source.token('svc');
  const forced = source.refresh('svc', 'at-stale');
  gate.resolve();
  assert.equal(await adopting, 'at-stale');
  assert.equal(await forced, 'at-new');
  assert.deepEqual(requests, [{ credentialId: 'svc', now: 1000, refreshToken: 'rt-vault' }]);
  assert.deepEqual(store.records.get('svc'), {
    epoch: 7, accessToken: 'at-new', expiresAt: 6000, refreshToken: 'rt-new',
  });
});

test('a leased refresh blocks waiters until the commit, and a stale takeover is fenced', async () => {
  let clock = 1000;
  const store = memoryVault({
    svc: { epoch: 5, accessToken: 'at-old', expiresAt: 100, refreshToken: 'rt-old' },
  });
  const slow = deferred<OAuth2TokenLease>();
  const seen: string[] = [];
  const aWrites: OAuth2FencedRefreshTokenWriteback[] = [];
  const slowSource = createFencedOAuth2TokenSource({
    fetchToken: () => {
      seen.push('a-fetch');
      return slow.promise;
    },
    vault: store.vault,
    holder: 'proc-a',
    writeRefreshToken: (writeback: OAuth2FencedRefreshTokenWriteback) => { aWrites.push(writeback); },
    leaseMs: 50,
    waitTimeoutMs: 500,
    pollIntervalMs: 5,
    refreshSkewMs: 0,
    now: () => clock,
  });
  const first = slowSource.token('svc');
  // Let the claim transition land before inspecting the vault.
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(store.records.get('svc'), {
    epoch: 6, owner: 'proc-a', leaseExpiresAt: 1050, accessToken: 'at-old', expiresAt: 100,
    refreshToken: 'rt-old',
  });

  // The lease expires while the holder is still in flight; a second holder
  // takes over and commits.
  clock = 1100;
  const bWrites: OAuth2FencedRefreshTokenWriteback[] = [];
  let bFetches = 0;
  const fast = createFencedOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      seen.push(`b-fetch:${request.refreshToken}`);
      bFetches += 1;
      return { accessToken: 'at-b', expiresAt: 5000, refreshToken: 'rt-b' };
    },
    vault: store.vault,
    holder: 'proc-b',
    writeRefreshToken: (writeback: OAuth2FencedRefreshTokenWriteback) => { bWrites.push(writeback); },
    leaseMs: 50,
    now: () => clock,
    refreshSkewMs: 0,
  });
  assert.equal(await fast.token('svc'), 'at-b');
  assert.equal(bFetches, 1);
  assert.deepEqual(bWrites, [{ credentialId: 'svc', refreshToken: 'rt-b', now: 1100, fencingToken: 8 }]);
  assert.deepEqual(store.records.get('svc'), {
    epoch: 8, accessToken: 'at-b', expiresAt: 5000, refreshToken: 'rt-b',
  });

  // The stale holder returns and its commit CAS (expected epoch 6) is fenced.
  slow.resolve({ accessToken: 'at-a', expiresAt: 5000, refreshToken: 'rt-a' });
  await assert.rejects(first, missingRef('svc'));
  assert.equal(aWrites.length, 0);
  assert.deepEqual(store.records.get('svc'), {
    epoch: 8, accessToken: 'at-b', expiresAt: 5000, refreshToken: 'rt-b',
  });
  assert.deepEqual(seen, ['a-fetch', 'b-fetch:rt-old']);

  // Any later holder or the stale source itself adopts the committed token.
  let cFetches = 0;
  const later = createFencedOAuth2TokenSource({
    fetchToken: () => {
      cFetches += 1;
      return { accessToken: 'never', expiresAt: 9000 };
    },
    vault: store.vault,
    holder: 'proc-c',
    now: () => clock,
    refreshSkewMs: 0,
  });
  assert.equal(await later.token('svc'), 'at-b');
  assert.equal(await slowSource.token('svc'), 'at-b');
  assert.equal(cFetches, 0);
  assert.equal(seen.length, 2);
});

test('waiters poll an active lease with bounded polls, bounded timeout and the default timer', async () => {
  // A waiter that observes the lease holder's commit adopts without fetching.
  let clock = 100;
  const store = memoryVault({
    svc: { epoch: 1, owner: 'proc-b', leaseExpiresAt: 150, accessToken: 'at-old', expiresAt: 50 },
  });
  let fetches = 0;
  let waits = 0;
  const waitsObserved: number[] = [];
  const waiting = createFencedOAuth2TokenSource({
    fetchToken: () => { fetches += 1; return { accessToken: 'never', expiresAt: 5000 }; },
    vault: store.vault,
    holder: 'proc-a',
    waitTimeoutMs: 200,
    pollIntervalMs: 10,
    refreshSkewMs: 0,
    now: () => clock,
    wait: async (ms: number) => {
      waits += 1;
      waitsObserved.push(ms);
      clock += ms;
      if (waits === 2) {
        store.records.set('svc', { epoch: 3, accessToken: 'at-c', expiresAt: 5000, refreshToken: 'rt-c' });
      }
    },
  });
  assert.equal(await waiting.token('svc'), 'at-c');
  assert.equal(fetches, 0);
  assert.deepEqual(waitsObserved, [10, 10]);

  // A lease that outlasts the wait budget fails closed at the deadline.
  clock = 0;
  const stuck = memoryVault({
    svc: { epoch: 1, owner: 'proc-b', leaseExpiresAt: 1000, accessToken: 'at-old', expiresAt: 10 },
  });
  let timeoutWaits = 0;
  const timedOut = createFencedOAuth2TokenSource({
    fetchToken: () => ({ accessToken: 'never', expiresAt: 5000 }),
    vault: stuck.vault,
    holder: 'proc-a',
    waitTimeoutMs: 25,
    pollIntervalMs: 10,
    now: () => clock,
    wait: async (ms: number) => { timeoutWaits += 1; clock += ms; },
  });
  await assert.rejects(timedOut.token('svc'), missingRef('svc'));
  assert.equal(timeoutWaits, 3);

  // With a frozen clock the bounded poll count still terminates the wait.
  const frozen = memoryVault({
    svc: { epoch: 1, owner: 'proc-b', leaseExpiresAt: 1000, accessToken: 'at-old', expiresAt: 10 },
  });
  let frozenWaits = 0;
  const capped = createFencedOAuth2TokenSource({
    fetchToken: () => ({ accessToken: 'never', expiresAt: 5000 }),
    vault: frozen.vault,
    holder: 'proc-a',
    waitTimeoutMs: 100,
    pollIntervalMs: 25,
    now: () => 0,
    wait: async () => { frozenWaits += 1; },
  });
  await assert.rejects(capped.token('svc'), missingRef('svc'));
  assert.equal(frozenWaits, 5);

  // The default wait uses a real timer; a short wait budget still times out
  // against a live lease held by another process.
  const real = memoryVault({
    svc: {
      epoch: 1, owner: 'proc-b', leaseExpiresAt: Date.now() + 10_000,
      accessToken: 'at-old', expiresAt: 0,
    },
  });
  let realFetches = 0;
  const realSource = createFencedOAuth2TokenSource({
    fetchToken: () => {
      realFetches += 1;
      return { accessToken: 'at-real', expiresAt: Date.now() + 60_000 };
    },
    vault: real.vault,
    holder: 'proc-a',
    waitTimeoutMs: 15,
    pollIntervalMs: 5,
    refreshSkewMs: 0,
  });
  await assert.rejects(realSource.token('svc'), missingRef('svc'));
  assert.equal(realFetches, 0);
});

test('failed fetches, malformed leases and CAS failures release the claim and fail closed', async () => {
  let clock = 1000;
  const store = memoryVault({
    svc: { epoch: 1, accessToken: 'at-old', expiresAt: 0, refreshToken: 'rt-1' },
  });
  const requests: OAuth2TokenRequest[] = [];
  let attempt = 0;
  const source = createFencedOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      requests.push(request);
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error('token endpoint down'));
      if (attempt === 2) return { accessToken: '', expiresAt: 9000 } as OAuth2TokenLease;
      return { accessToken: 'at-final', expiresAt: 5000, refreshToken: 'rt-2' };
    },
    vault: store.vault,
    holder: 'proc-a',
    now: () => clock,
    refreshSkewMs: 0,
  });
  await assert.rejects(source.token('svc'), missingRef('svc'));
  assert.deepEqual(store.records.get('svc'), {
    epoch: 3, accessToken: 'at-old', expiresAt: 0, refreshToken: 'rt-1',
  });
  await assert.rejects(source.token('svc'), missingRef('svc'));
  assert.deepEqual(store.records.get('svc'), {
    epoch: 5, accessToken: 'at-old', expiresAt: 0, refreshToken: 'rt-1',
  });
  assert.equal(await source.token('svc'), 'at-final');
  assert.deepEqual(requests, [
    { credentialId: 'svc', now: 1000, refreshToken: 'rt-1' },
    { credentialId: 'svc', now: 1000, refreshToken: 'rt-1' },
    { credentialId: 'svc', now: 1000, refreshToken: 'rt-1' },
  ]);
  assert.deepEqual(store.records.get('svc'), {
    epoch: 7, accessToken: 'at-final', expiresAt: 5000, refreshToken: 'rt-2',
  });

  // A release CAS that fails (claim stolen) still fails closed.
  const releaseFails = memoryVault({ svc: { epoch: 1 } });
  let releaseCasCalls = 0;
  const flakyVault: OAuth2RefreshVault = {
    read: (id) => releaseFails.vault.read(id),
    compareAndSet: (id, expected, next) => {
      releaseCasCalls += 1;
      if (releaseCasCalls >= 2 && expected === 2) return false;
      return releaseFails.vault.compareAndSet(id, expected, next);
    },
  };
  const releaseFailure = createFencedOAuth2TokenSource({
    fetchToken: () => { throw new Error('sync failure'); },
    vault: flakyVault,
    holder: 'proc-a',
    now: () => clock,
    maxClaims: 1,
  });
  await assert.rejects(releaseFailure.token('svc'), missingRef('svc'));

  // Claim CAS returning false retries, and a throwing claim CAS exhausts the
  // bounded claim budget.
  const contention = memoryVault({ svc: { epoch: 1 } });
  let casAttempt = 0;
  const contendedVault: OAuth2RefreshVault = {
    read: (id) => contention.vault.read(id),
    compareAndSet: (id, expected, next) => {
      casAttempt += 1;
      if (casAttempt === 1) return false;
      return contention.vault.compareAndSet(id, expected, next);
    },
  };
  const contended = createFencedOAuth2TokenSource({
    fetchToken: () => ({ accessToken: 'at-c', expiresAt: 5000 }),
    vault: contendedVault,
    holder: 'proc-a',
    now: () => clock,
    refreshSkewMs: 0,
  });
  assert.equal(await contended.token('svc'), 'at-c');
  assert.equal(casAttempt, 3);

  const throwing = memoryVault();
  let throwingCalls = 0;
  const throwingVault: OAuth2RefreshVault = {
    read: (id) => throwing.vault.read(id),
    compareAndSet: () => {
      throwingCalls += 1;
      throw new Error('cas unavailable');
    },
  };
  const exhausted = createFencedOAuth2TokenSource({
    fetchToken: () => ({ accessToken: 'never', expiresAt: 5000 }),
    vault: throwingVault,
    holder: 'proc-a',
    now: () => clock,
    maxClaims: 2,
  });
  await assert.rejects(exhausted.token('svc'), missingRef('svc'));
  assert.equal(throwingCalls, 2);

  // A commit CAS that fails is a fenced stale holder: no mirror write happens.
  const fencedStore = memoryVault({ svc: { epoch: 1 } });
  let commitCasCalls = 0;
  const fencedWrites: OAuth2FencedRefreshTokenWriteback[] = [];
  const fencedVault: OAuth2RefreshVault = {
    read: (id) => fencedStore.vault.read(id),
    compareAndSet: (id, expected, next) => {
      commitCasCalls += 1;
      if (commitCasCalls === 2) return false;
      return fencedStore.vault.compareAndSet(id, expected, next);
    },
  };
  const fenced = createFencedOAuth2TokenSource({
    fetchToken: () => ({ accessToken: 'at-z', expiresAt: 5000, refreshToken: 'rt-z' }),
    vault: fencedVault,
    holder: 'proc-a',
    writeRefreshToken: (writeback: OAuth2FencedRefreshTokenWriteback) => { fencedWrites.push(writeback); },
    now: () => clock,
    refreshSkewMs: 0,
  });
  await assert.rejects(fenced.token('svc'), missingRef('svc'));
  assert.equal(fencedWrites.length, 0);
  assert.equal(commitCasCalls, 2);
});

test('mirror write-back failures fail closed and retry with the same fencing epoch', async () => {
  let clock = 1000;
  const store = memoryVault();
  const requests: OAuth2TokenRequest[] = [];
  const writes: OAuth2FencedRefreshTokenWriteback[] = [];
  let failuresLeft = 1;
  let grant = 0;
  const source = createFencedOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      requests.push(request);
      grant += 1;
      if (grant === 1) return { accessToken: 'at-1', expiresAt: 2000, refreshToken: 'rt-1' };
      if (grant === 2) return { accessToken: 'at-2', expiresAt: 3000 };
      return { accessToken: 'at-3', expiresAt: 4000, refreshToken: 'rt-2' };
    },
    vault: store.vault,
    holder: 'proc-a',
    writeRefreshToken: (writeback: OAuth2FencedRefreshTokenWriteback) => {
      writes.push(writeback);
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error('vault mirror locked');
      }
    },
    now: () => clock,
    refreshSkewMs: 60,
  });
  await assert.rejects(source.token('svc'), missingRef('svc'));
  assert.equal(requests.length, 1);
  assert.deepEqual(store.records.get('svc'), {
    epoch: 2, accessToken: 'at-1', expiresAt: 2000, refreshToken: 'rt-1',
  });
  assert.deepEqual(writes, [{ credentialId: 'svc', refreshToken: 'rt-1', now: 1000, fencingToken: 2 }]);

  // The next call retries the mirror with the same refresh token and fencing
  // epoch before adopting the already committed vault lease.
  clock = 1500;
  assert.equal(await source.token('svc'), 'at-1');
  assert.equal(requests.length, 1);
  assert.deepEqual(writes, [
    { credentialId: 'svc', refreshToken: 'rt-1', now: 1000, fencingToken: 2 },
    { credentialId: 'svc', refreshToken: 'rt-1', now: 1500, fencingToken: 2 },
  ]);

  // A lease that omits a refresh token keeps the held one and does not mirror
  // it again because it did not rotate.
  clock = 1950;
  assert.equal(await source.token('svc'), 'at-2');
  assert.deepEqual(requests[1], { credentialId: 'svc', now: 1950, refreshToken: 'rt-1' });
  assert.equal(writes.length, 2);
  assert.deepEqual(store.records.get('svc'), {
    epoch: 4, accessToken: 'at-2', expiresAt: 3000, refreshToken: 'rt-1',
  });

  // A rotation publishes the new refresh token together with the new epoch.
  clock = 2950;
  assert.equal(await source.token('svc'), 'at-3');
  assert.deepEqual(requests[2], { credentialId: 'svc', now: 2950, refreshToken: 'rt-1' });
  assert.deepEqual(writes.at(-1), {
    credentialId: 'svc', refreshToken: 'rt-2', now: 2950, fencingToken: 6,
  });

  // Without a mirror writer the vault commit is the durable authority, both
  // for a lease without a refresh token and for a rotated one.
  let clock2 = 10;
  const plainStore = memoryVault();
  let plainGrant = 0;
  const plain = createFencedOAuth2TokenSource({
    fetchToken: () => {
      plainGrant += 1;
      return plainGrant === 1
        ? { accessToken: 'p-1', expiresAt: 20 }
        : { accessToken: 'p-2', expiresAt: 30, refreshToken: 'p-rt' };
    },
    vault: plainStore.vault,
    holder: 'proc-a',
    now: () => clock2,
    refreshSkewMs: 0,
  });
  assert.equal(await plain.token('p'), 'p-1');
  clock2 = 20;
  assert.equal(await plain.token('p'), 'p-2');
  assert.deepEqual(plainStore.records.get('p'), {
    epoch: 4, accessToken: 'p-2', expiresAt: 30, refreshToken: 'p-rt',
  });
  assert.deepEqual(plainStore.casCalls[0], {
    credentialId: 'p',
    expected: null,
    next: { epoch: 1, owner: 'proc-a', leaseExpiresAt: 10 + OAUTH2_FENCE_DEFAULTS.leaseMs },
  });
});

test('option boundary shapes and the source contract hold for a single rotation', async () => {
  let clock = 0;
  const store = memoryVault();
  let grant = 0;
  let waits = 0;
  const source = createFencedOAuth2TokenSource({
    fetchToken: () => {
      grant += 1;
      return grant === 1
        ? { accessToken: 'at-1', expiresAt: 1000, refreshToken: 'rt-1' }
        : { accessToken: 'at-2', expiresAt: 2000, refreshToken: 'rt-2' };
    },
    vault: store.vault,
    holder: 'proc:a-b_c.9',
    writeRefreshToken: () => {},
    leaseMs: 5,
    waitTimeoutMs: 0,
    pollIntervalMs: 1,
    maxClaims: 1,
    refreshSkewMs: 0,
    now: () => clock,
    wait: async () => { waits += 1; },
  } satisfies FencedOAuth2TokenSourceOptions);
  assert.equal(await source.token('svc'), 'at-1');
  assert.equal(typeof source.refresh, 'function');
  assert.equal(typeof source.invalidate, 'function');
  assert.equal(waits, 0);
  clock = 999;
  assert.equal(await source.refresh('svc', 'at-1'), 'at-2');
  assert.equal(grant, 2);
  assert.equal(store.casCalls.length, 4);
});
