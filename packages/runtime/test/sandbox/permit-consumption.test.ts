import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEgressPolicy, createMemoryWhitelistStore, SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;

test('single-use permits are consumed atomically, reusable and legacy permits stay', () => {
  const store = createMemoryWhitelistStore();
  store.upsert({
    host: 'permits.test', port: 443, methods: ['POST'], argumentDigests: ['d1', 'd2'],
    singleUse: true, epoch: 'e1', expiresAt: null, grantedBy: 'release', note: 'single',
  });
  store.upsert({
    host: 'reusable.test', port: 443, methods: ['POST'], argumentDigests: ['r1'],
    singleUse: false, epoch: 'e1', expiresAt: null, grantedBy: 'release', note: 'reusable',
  });
  store.upsert({
    host: 'legacy.test', port: 443, methods: ['POST'], argumentDigests: ['l1'],
    expiresAt: null, grantedBy: 'release', note: 'no flags',
  });
  store.upsert({
    host: 'noepoch.test', port: 443, methods: ['POST'], argumentDigests: ['n1'],
    singleUse: true, expiresAt: null, grantedBy: 'release', note: 'single without epoch',
  });
  store.upsert({
    host: 'bad-single.test', port: 443, methods: ['POST'], argumentDigests: ['b1'],
    singleUse: 'yes', expiresAt: null, grantedBy: 'release', note: 'malformed',
  });
  store.upsert({
    host: 'no-digest.test', port: 443, methods: ['POST'], singleUse: true,
    expiresAt: null, grantedBy: 'release', note: 'single without digest list',
  });
  store.upsert({
    host: 'bad-epoch.test', port: 443, methods: ['POST'], argumentDigests: ['e1d'],
    epoch: 7, expiresAt: null, grantedBy: 'release', note: 'malformed epoch',
  });
  store.upsert({
    host: 'empty-epoch.test', port: 443, methods: ['POST'], argumentDigests: ['e2d'],
    epoch: '', expiresAt: null, grantedBy: 'release', note: 'empty epoch',
  });
  const policy = createEgressPolicy({
    store, ask: () => ({ decision: 'deny' }), now: () => 1000, epoch: 'e1',
  });

  const call = (host: string, digest?: string) => policy.authorize({
    runId: 'r1', url: `https://${host}/a`, method: 'POST', argumentDigest: digest,
  });

  assert.equal(call('permits.test', 'd1').allowed, true);
  let entries = store.read().entries as Array<Record<string, unknown>>;
  assert.deepEqual((entries.find((e) => e.host === 'permits.test') as Record<string, unknown>).argumentDigests, ['d2']);
  assert.throws(() => call('permits.test', 'd1'), isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED));
  assert.equal(call('permits.test', 'd2').allowed, true);
  entries = store.read().entries as Array<Record<string, unknown>>;
  assert.equal(entries.some((e) => e.host === 'permits.test'), false);

  assert.equal(call('reusable.test', 'r1').allowed, true);
  assert.equal(call('reusable.test', 'r1').allowed, true);
  assert.equal(call('legacy.test', 'l1').allowed, true);
  assert.equal(call('legacy.test', 'l1').allowed, true);
  assert.equal(call('noepoch.test', 'n1').allowed, true);
  assert.throws(() => call('noepoch.test', 'n1'), isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED));

  for (const [host, digest] of [
    ['bad-single.test', 'b1'],
    ['no-digest.test', 'x'],
    ['bad-epoch.test', 'e1d'],
    ['empty-epoch.test', 'e2d'],
  ] as Array<[string, string]>) {
    assert.throws(() => call(host, digest), isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED), host);
  }
  // Entries without a digest requirement ignore the digest entirely.
  const plain = createMemoryWhitelistStore();
  plain.upsert({ host: 'plain.test', port: 443, expiresAt: null, grantedBy: 'human', note: 'open' });
  const plainPolicy = createEgressPolicy({ store: plain, ask: () => ({ decision: 'deny' }) });
  assert.equal(plainPolicy.authorize({
    runId: 'r2', url: 'https://plain.test/x', method: 'GET',
  }).allowed, true);
});

test('epoch rotation refuses old permits without consuming them and validates epoch options', () => {
  let current = 'e1';
  const store = createMemoryWhitelistStore();
  store.upsert({
    host: 'rot.test', port: 443, methods: ['POST'], argumentDigests: ['d1'],
    singleUse: true, epoch: 'e1', expiresAt: null, grantedBy: 'release', note: 'epoch-bound',
  });
  const policy = createEgressPolicy({
    store, ask: () => ({ decision: 'deny' }), now: () => 1000, epoch: () => current,
  });
  assert.equal(policy.authorize({
    runId: 'r1', url: 'https://rot.test/a', method: 'POST', argumentDigest: 'd1',
  }).allowed, true);
  assert.equal((store.read().entries as unknown[]).length, 0);

  store.upsert({
    host: 'rot.test', port: 443, methods: ['POST'], argumentDigests: ['d1'],
    singleUse: true, epoch: 'e1', expiresAt: null, grantedBy: 'release', note: 'epoch-bound-2',
  });
  current = 'e2';
  assert.throws(() => policy.authorize({
    runId: 'r2', url: 'https://rot.test/a', method: 'POST', argumentDigest: 'd1',
  }), isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED));
  assert.equal((store.read().entries as unknown[]).length, 1);

  const badEpochPolicy = createEgressPolicy({
    store, epoch: () => 7 as unknown as string,
  });
  assert.throws(() => badEpochPolicy.authorize({
    runId: 'r3', url: 'https://other.test/a', method: 'GET',
  }), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  const blankEpochPolicy = createEgressPolicy({ store, epoch: () => '  ' });
  assert.throws(() => blankEpochPolicy.authorize({
    runId: 'r4', url: 'https://other.test/a', method: 'GET',
  }), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => createEgressPolicy({ store, epoch: '' }), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => createEgressPolicy({ store, epoch: '  ' }), isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
  assert.throws(() => createEgressPolicy({ store, epoch: 7 as unknown as string }),
    isCode(SANDBOX_ERRORS.EGRESS_BAD_REQUEST));
});

test('a single-use permit already consumed by a concurrent writer is refused', () => {
  const permit = {
    host: 'race.test', port: 443, methods: ['POST'], argumentDigests: ['d1'],
    singleUse: true, expiresAt: null, grantedBy: 'release', note: 'race',
  };
  let updates = 0;
  const racingStore = {
    read: () => ({ schemaVersion: 1, entries: [permit] }),
    update: (mutator: (state: { schemaVersion: number; entries: unknown[] }) => unknown) => {
      updates += 1;
      // Another process consumed the permit between our read and update.
      return mutator({ schemaVersion: 1, entries: [] });
    },
  };
  const policy = createEgressPolicy({
    store: racingStore as never, ask: () => ({ decision: 'deny' }), now: () => 1000,
  });
  assert.throws(() => policy.authorize({
    runId: 'r1', url: 'https://race.test/a', method: 'POST', argumentDigest: 'd1',
  }), isCode(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED));
  assert.equal(updates, 1);
});
