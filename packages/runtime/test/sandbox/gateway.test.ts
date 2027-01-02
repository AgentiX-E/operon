import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createProviderRegistry, createSandboxGateway, SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';
import type { SandboxProvider } from '../../dist/sandbox/index.js';

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;

const request = () => ({ opId: 'op-1', command: ['echo', 'hi'] });

function registryWith(providers: Record<string, SandboxProvider>) {
  const registry = createProviderRegistry();
  for (const [id, provider] of Object.entries(providers)) registry.register(id, provider);
  registry.freeze();
  return registry;
}

test('sandbox gateway refuses disabled state, bad config and invalid requests before providers', async () => {
  const provider = { run: async () => ({ exitCode: 0 }) };
  assert.throws(() => createSandboxGateway({}), TypeError);
  assert.throws(() => createSandboxGateway({ registry: registryWith({ a: provider }) }), TypeError);
  assert.throws(() => createSandboxGateway({ registry: registryWith({ a: provider }), providerId: 'a', declaredTier: 'J+R' }), RangeError);
  assert.throws(
    () => createSandboxGateway({ registry: registryWith({ a: provider }), providerId: 'a', declaredTier: 'J' }),
    isCode(SANDBOX_ERRORS.TIER_NOT_PRODUCTION),
  );

  let calls = 0;
  const counted = { run: async () => { calls += 1; return { exitCode: 0 }; } };
  const disabled = createSandboxGateway({ registry: registryWith({ a: counted }), providerId: 'a', enabled: false });
  await assert.rejects(disabled.run(request()), isCode(SANDBOX_ERRORS.DISABLED));
  assert.equal(calls, 0);

  const gateway = createSandboxGateway({ registry: registryWith({ a: counted }), providerId: 'a', declaredTier: 'J+D', available: ['J+D'] });
  await assert.rejects(gateway.run({ unknown: true }), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  await assert.rejects(gateway.run({ opId: '' }), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  await assert.rejects(gateway.run({ opId: 'x' }), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  await assert.rejects(gateway.run({ opId: 'x', command: [] }), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  await assert.rejects(gateway.run({ opId: 'x', command: [1] }), isCode(SANDBOX_ERRORS.REQUEST_INVALID));
  await assert.rejects(gateway.run(null), isCode(SANDBOX_ERRORS.REQUEST_INVALID));

  const missingProvider = createSandboxGateway({ registry: registryWith({ a: counted }), providerId: 'ghost', declaredTier: 'J+D', available: ['J+D'] });
  await assert.rejects(missingProvider.run(request()), isCode(SANDBOX_ERRORS.PROVIDER_UNKNOWN));
  assert.equal(calls, 0);

  const defaulted = createSandboxGateway({ registry: registryWith({ a: counted }), providerId: 'a' });
  assert.equal((await defaulted.run(request())).checks.effectiveTier, 'J+D');
  assert.equal(calls, 1);
});

test('request validation fills closed defaults and freezes collections', async () => {
  let received: Record<string, unknown> = {};
  const provider: SandboxProvider = { run: async (req) => { received = req as Record<string, unknown>; return { exitCode: 0 }; } };
  const gateway = createSandboxGateway({
    registry: registryWith({ a: provider }),
    providerId: 'a',
    declaredTier: 'J+D',
    available: ['J+D'],
  });
  await gateway.run({ opId: 'op-1', command: ['true'] });
  assert.deepEqual(received, {
    opId: 'op-1',
    skillDigest: null,
    runtime: 'host',
    intent: null,
    capabilities: [],
    command: ['true'],
    stdinBytes: null,
    mounts: [],
    limits: {},
    network: 'none',
    closureEpoch: 0,
    environment: null,
  });
  assert.equal(Object.isFrozen(received), true);
  assert.equal(Object.isFrozen(received.command), true);
  assert.equal(Object.isFrozen(received.capabilities), true);
  assert.equal(Object.isFrozen(received.mounts), true);
  assert.equal(Object.isFrozen(received.limits), true);

  await gateway.run({
    opId: 'op-2',
    skillDigest: 'digest',
    runtime: 'bwrap',
    intent: 'read',
    capabilities: ['fs'],
    command: ['ls'],
    stdinBytes: 'in',
    mounts: ['/work'],
    limits: { wallMs: 5 },
    network: 'none',
    closureEpoch: 3,
  });
  assert.equal(received.runtime, 'bwrap');
  assert.equal(received.skillDigest, 'digest');
  assert.deepEqual(received.limits, { wallMs: 5 });
  assert.equal(received.closureEpoch, 3);
  assert.equal(received.capabilities[0], 'fs');
});

test('gateway returns a candidate payload with normalized bytes, tier checks and no applied or digest', async () => {
  const fixture = () => ({
    exitCode: 0,
    stdout: 'hello\n',
    stderr: '',
    artifacts: [{ path: '/work/a', digest: 'd' }],
    sbomDigest: 'sbom-1',
    attestation: 'att-1',
  });
  const registry = registryWith({
    'tier-a': { run: async () => fixture() },
    'tier-b': { run: async () => fixture() },
  });
  const clock = () => ({ queueTick: 1, runTick: 2 });
  const gatewayA = createSandboxGateway({
    registry, providerId: 'tier-a', declaredTier: 'J+D', available: ['J', 'J+D'], clock,
  });
  const gatewayB = createSandboxGateway({
    registry, providerId: 'tier-b', declaredTier: 'J+D', available: ['J', 'J+D'], clock,
  });
  const a = await gatewayA.run({ opId: 'op', command: ['echo', 'hi'] });
  const b = await gatewayB.run({ opId: 'op', command: ['echo', 'hi'] });

  assert.equal(a.exitCode, 0);
  assert.equal(Buffer.from(a.stdoutBytes).toString(), 'hello\n');
  assert.equal(a.stderrBytes.length, 0);
  assert.deepEqual(a.artifacts, [{ path: '/work/a', digest: 'd' }]);
  assert.equal(a.sbomDigest, 'sbom-1');
  assert.equal(a.attestation, 'att-1');
  assert.equal(a.providerId, 'tier-a');
  assert.deepEqual(a.checks, { effectiveTier: 'J+D', degraded: false, providerId: 'tier-a' });
  assert.deepEqual(a.timings, { queueTick: 1, runTick: 2 });
  assert.equal(Object.hasOwn(a, 'applied'), false);
  assert.equal(Object.hasOwn(a, 'digest'), false);
  // Normalization: the two providers differ only in providerId / checks.providerId.
  assert.deepEqual(
    { ...a, providerId: null, checks: { ...a.checks, providerId: null } },
    { ...b, providerId: null, checks: { ...b.checks, providerId: null } },
  );

  // Missing fields default and non-numeric exit codes become 1.
  const sparse = createSandboxGateway({
    registry: registryWith({ p: { run: async () => ({}) } }),
    providerId: 'p',
    declaredTier: 'J+D',
    available: ['J'],
    profile: 'development',
  });
  const result = await sparse.run({ opId: 'op', command: ['true'] });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdoutBytes.length, 0);
  assert.equal(result.stderrBytes.length, 0);
  assert.deepEqual(result.artifacts, []);
  assert.equal(result.sbomDigest, '');
  assert.equal(result.attestation, '');
  assert.deepEqual(result.checks, { effectiveTier: 'J', degraded: true, providerId: 'p' });

  // Binary output passes through unchanged.
  const binary = createSandboxGateway({
    registry: registryWith({ p: { run: async () => ({ exitCode: 2, stdout: new Uint8Array([1, 2]), stderr: null }) } }),
    providerId: 'p',
    declaredTier: 'J+D',
    available: ['J+D'],
  });
  const raw = await binary.run({ opId: 'op', command: ['true'] });
  assert.deepEqual([...raw.stdoutBytes], [1, 2]);
  assert.equal(raw.stderrBytes.length, 0);
});

test('gateway preserves sandbox refusals and wraps provider crashes', async () => {
  const refusal = new SandboxError(SANDBOX_ERRORS.LOCKED, 'locked inside provider');
  const passthrough = createSandboxGateway({
    registry: registryWith({ p: { run: async () => { throw refusal; } } }),
    providerId: 'p',
    declaredTier: 'J+D',
    available: ['J+D'],
  });
  await assert.rejects(passthrough.run(request()), (err) => err === refusal);

  const crashing = createSandboxGateway({
    registry: registryWith({ p: { run: async () => { throw new Error('boom'); } } }),
    providerId: 'p',
    declaredTier: 'J+D',
    available: ['J+D'],
  });
  await assert.rejects(crashing.run(request()), (err) => err instanceof SandboxError && err.code === SANDBOX_ERRORS.CRASH && err.details.providerId === 'p');
});

test('gateway normalizes malformed artifact entries instead of forwarding them', async () => {
  const gateway = createSandboxGateway({
    registry: registryWith({
      p: {
        run: async () => ({
          exitCode: 0,
          artifacts: [{ path: 'a', digest: 'd' }, { path: 7, digest: null }, null],
        }),
      },
    }),
    providerId: 'p',
    declaredTier: 'J+D',
    available: ['J+D'],
  });
  const result = await gateway.run(request());
  assert.deepEqual(result.artifacts, [
    { path: 'a', digest: 'd' },
    { path: '', digest: '' },
    { path: '', digest: '' },
  ]);
});
