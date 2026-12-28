import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ISOLATION_TIERS, ISOLATION_TO_PROVIDER_TIER, TIERS,
  assertIsolationTier, createProviderRegistry, createSandboxGateway, createSandboxPortGroup,
  providerTierForIsolation, resolveIsolationAdmission, SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';

interface FixtureOptions {
  readonly provider?: { run: (request: unknown) => Promise<Record<string, unknown>> };
  readonly profile?: 'production' | 'development';
  readonly declaredTier?: string;
  readonly available?: string[];
  readonly withRegistry?: boolean;
}

function fixture(options: FixtureOptions = {}) {
  const registry = createProviderRegistry();
  const provider = options.provider ?? { run: async () => ({ exitCode: 0 }) };
  registry.register('p', provider);
  registry.freeze();
  const gateway = createSandboxGateway({
    registry,
    providerId: 'p',
    declaredTier: 'J+D',
    available: ['J+D'],
  });
  const group = createSandboxPortGroup({
    gateway,
    registry: options.withRegistry === false ? undefined : registry,
    ...(options.declaredTier === undefined ? {} : { declaredTier: options.declaredTier }),
    ...(options.available === undefined ? {} : { available: options.available }),
    ...(options.profile === undefined ? {} : { profile: options.profile }),
  });
  return { group, registry };
}

test('the isolation ladder maps onto provider combinations without widening them', () => {
  assert.deepEqual([...ISOLATION_TIERS], ['S0', 'S1', 'S2', 'S3', 'S4']);
  assert.deepEqual(ISOLATION_TO_PROVIDER_TIER, {
    S0: 'J', S1: 'J', S2: 'J+D', S3: 'J+D', S4: 'J+D+R',
  });
  for (const tier of ISOLATION_TIERS) {
    assert.ok(TIERS.includes(providerTierForIsolation(tier)));
  }
  assert.equal(providerTierForIsolation('S4'), 'J+D+R');
  assert.throws(() => assertIsolationTier('S9'), RangeError);
  assert.throws(() => providerTierForIsolation('s3'), RangeError);
});

test('isolation admission admits in development and refuses J-derived tiers in production', () => {
  const s3 = resolveIsolationAdmission({ declared: 'S3', available: ['J+D'] });
  assert.equal(s3.isolationTier, 'S3');
  assert.equal(s3.providerTier, 'J+D');
  assert.equal(s3.declaredTier, 'J+D');
  assert.equal(s3.effectiveTier, 'J+D');
  assert.equal(s3.degraded, false);

  const s4 = resolveIsolationAdmission({ declared: 'S4', available: ['J+D+R'] });
  assert.equal(s4.effectiveTier, 'J+D+R');

  const dev = resolveIsolationAdmission({ declared: 'S0', available: ['J'], profile: 'development' });
  assert.equal(dev.providerTier, 'J');
  assert.equal(dev.effectiveTier, 'J');
  assert.equal(dev.profile, 'development');

  assert.throws(
    () => resolveIsolationAdmission({ declared: 'S0', available: ['J'] }),
    (error: unknown) => error instanceof SandboxError && error.code === SANDBOX_ERRORS.TIER_NOT_PRODUCTION,
  );
  // A host that offers neither the declared tier nor J cannot run the request
  // at all; a host that can fall back to J is refused in production rather
  // than silently losing the runtime sandbox.
  assert.throws(
    () => resolveIsolationAdmission({ declared: 'S4', available: ['J+D'] }),
    (error: unknown) => error instanceof SandboxError && error.code === SANDBOX_ERRORS.UNAVAILABLE,
  );
  assert.throws(
    () => resolveIsolationAdmission({ declared: 'S4', available: ['J+D', 'J'] }),
    (error: unknown) => error instanceof SandboxError && error.code === SANDBOX_ERRORS.TIER_NOT_PRODUCTION,
  );
  assert.throws(() => resolveIsolationAdmission({ declared: 'S7', available: ['J+D'] }), RangeError);
});

test('port group composition validates its options and admits at construction', () => {
  const { group } = fixture();
  assert.equal(typeof group.run, 'function');
  assert.throws(() => createSandboxPortGroup(null as never), TypeError);
  assert.throws(() => createSandboxPortGroup([] as never), TypeError);
  assert.throws(() => createSandboxPortGroup({ gateway: {} as never }), TypeError);
  assert.throws(
    () => fixture({ declaredTier: 'S0', available: ['J'] }),
    (error: unknown) => error instanceof SandboxError && error.code === SANDBOX_ERRORS.TIER_NOT_PRODUCTION,
  );
});

test('port group read handlers report tiers, admission and providers', () => {
  const { group, registry } = fixture();
  assert.deepEqual(group.health(), {
    ok: true, status: 'ok', tiers: [...TIERS], isolationTiers: [...ISOLATION_TIERS],
  });

  const capabilities = group.capabilities();
  assert.equal(capabilities.declaredTier, 'J+D');
  assert.equal(capabilities.effectiveTier, 'J+D');
  assert.equal(capabilities.isolationTier, 'S3');
  assert.equal(capabilities.providerTier, 'J+D');
  assert.equal(capabilities.degraded, false);
  assert.deepEqual(capabilities.providers, registry.list());
  assert.deepEqual(capabilities.tiers, [...TIERS]);
  assert.deepEqual(capabilities.isolationTiers, [...ISOLATION_TIERS]);

  assert.deepEqual(group.providers(), { providers: ['p'] });
});

test('port group without a registry reports an empty provider list', () => {
  const { group } = fixture({ withRegistry: false });
  assert.deepEqual(group.providers(), { providers: [] });
  assert.equal((group.capabilities().providers as string[]).length, 0);
  assert.equal(group.capabilities().isolationTier, 'S3');
});

test('port group resolve maps a requested isolation tier or refuses on the wire', () => {
  const { group } = fixture();
  assert.deepEqual(group.resolve({ body: { isolationTier: 'S2' } }), {
    declaredTier: 'J+D', effectiveTier: 'J+D', degraded: false, profile: 'production',
    isolationTier: 'S2', providerTier: 'J+D',
  });
  const degraded = fixture({ profile: 'development', declaredTier: 'S3', available: ['J+D', 'J'] }).group;
  assert.deepEqual(degraded.resolve({ body: { isolationTier: 'S4' } }), {
    declaredTier: 'J+D+R', effectiveTier: 'J', degraded: true, profile: 'development',
    isolationTier: 'S4', providerTier: 'J+D+R',
  });

  const refusal = (body: unknown, code: string) => assert.throws(
    () => group.resolve({ body }),
    (error: unknown) => error instanceof SandboxError && error.code === code,
  );
  refusal(null, SANDBOX_ERRORS.REQUEST_INVALID);
  refusal([], SANDBOX_ERRORS.REQUEST_INVALID);
  refusal({}, SANDBOX_ERRORS.REQUEST_INVALID);
  refusal({ isolationTier: '' }, SANDBOX_ERRORS.REQUEST_INVALID);
  refusal({ isolationTier: 7 }, SANDBOX_ERRORS.REQUEST_INVALID);
  // Unknown tiers surface as the request refusal, never as a 500.
  refusal({ isolationTier: 'S9' }, SANDBOX_ERRORS.REQUEST_INVALID);

  const development = fixture({ profile: 'development', declaredTier: 'S0', available: ['J'] }).group;
  // S0 resolves to J, which is admitted in development and refused in
  // production, so the refusal path must keep the sandbox error code.
  assert.equal(development.resolve({ body: { isolationTier: 'S0' } }).providerTier, 'J');
  const falling = fixture({ available: ['J+D', 'J'] }).group;
  assert.throws(
    () => falling.resolve({ body: { isolationTier: 'S0' } }),
    (error: unknown) => error instanceof SandboxError && error.code === SANDBOX_ERRORS.TIER_NOT_PRODUCTION,
  );
  // Production refuses an S0 request before availability is even consulted.
  assert.throws(
    () => group.resolve({ body: { isolationTier: 'S0' } }),
    (error: unknown) => error instanceof SandboxError && error.code === SANDBOX_ERRORS.TIER_NOT_PRODUCTION,
  );
});

test('port group run delegates to the gateway and serialises bytes twice', async () => {
  const { group } = fixture({
    provider: {
      run: async () => ({
        exitCode: 3,
        stdout: 'out',
        stderr: 'err',
        artifacts: [{ path: 'a.txt', digest: 'd' }],
        sbomDigest: 'sbom',
        attestation: 'att',
      }),
    },
  });
  const result = await group.run({ body: { opId: 'op', command: ['echo', 'hi'] } });
  assert.equal(result.exitCode, 3);
  assert.equal(result.stdout, 'out');
  assert.equal(result.stderr, 'err');
  assert.equal(result.stdoutBytes, Buffer.from('out').toString('base64'));
  assert.equal(result.stderrBytes, Buffer.from('err').toString('base64'));
  assert.deepEqual(result.artifacts, [{ path: 'a.txt', digest: 'd' }]);
  assert.equal(result.sbomDigest, 'sbom');
  assert.equal(result.attestation, 'att');
  assert.equal(result.providerId, 'p');
  assert.deepEqual(result.checks, { effectiveTier: 'J+D', degraded: false, providerId: 'p' });

  await assert.rejects(
    group.run({ body: { opId: 'op', command: [] } }),
    (error: unknown) => error instanceof SandboxError && error.code === SANDBOX_ERRORS.REQUEST_INVALID,
  );
});
