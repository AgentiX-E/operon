import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOCKS, SANDBOX_TIERS, NODE_ERRORS,
  createAssembly, validateStoragePort, createNodeStorage,
} from '../dist/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { ISOLATION_TIERS, resolveIsolationAdmission, SANDBOX_ERRORS } = __sandbox;

const isCode = (code: string) => (err: unknown): boolean =>
  Boolean(err) && (err as { code?: unknown }).code === code;

test('the assembly root echoes the four capability bits and runs its lifecycle hooks once', async () => {
  const storage = createNodeStorage();
  const calls: Array<[string, ...unknown[]]> = [];
  const assembly = createAssembly({
    storage,
    onReady: async (info: { capabilities: Readonly<Record<string, boolean>>; clock: string; sandboxTier: string }) =>
      calls.push(['ready', info]),
    onClose: async () => calls.push(['close']),
  });
  assert.equal(Object.isFrozen(assembly), true);
  assert.equal(assembly.state, 'created');
  assert.equal(Object.isFrozen(assembly.capabilities), true);
  assert.deepEqual(assembly.capabilities, { agent: true, gateway: false, sandbox: true, skills: false });
  assert.equal(assembly.deployment.count, 3);
  assert.equal(assembly.storage, storage);
  assert.equal(assembly.clock, 'logical');
  assert.equal(assembly.sandboxTier, 'S0');

  const ready = await assembly.ready();
  assert.equal(ready, assembly.capabilities);
  assert.equal(assembly.state, 'ready');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]![1], {
    capabilities: assembly.capabilities,
    clock: 'logical',
    sandboxTier: 'S0',
  });
  await assembly.ready();
  assert.equal(calls.length, 1);
  assert.equal(await assembly.close(), true);
  assert.equal(assembly.state, 'closed');
  assert.equal(calls.at(-1)![0], 'close');
  assert.equal(await assembly.close(), false);
  await assert.rejects(assembly.ready(), isCode(NODE_ERRORS.STOPPED));
});

test('the assembly root accepts explicit profiles, bits, clock and tier and defaults its hooks', async () => {
  const storage = createNodeStorage();
  const assembly = createAssembly({
    capabilities: 'full',
    storage,
    clock: 'injected',
    sandboxTier: 'S4',
  });
  assert.deepEqual(assembly.capabilities, { agent: true, gateway: true, sandbox: true, skills: true });
  assert.equal(assembly.deployment.count, 5);
  assert.equal(CLOCKS.includes('injected'), true);
  assert.deepEqual([...SANDBOX_TIERS], ['S0', 'S1', 'S2', 'S3', 'S4']);
  assert.deepEqual(await assembly.ready(), assembly.capabilities);
  assert.equal(await assembly.close(), true);

  const picks = createAssembly({ capabilities: { skills: true }, storage });
  assert.deepEqual(picks.capabilities, { agent: false, gateway: false, sandbox: false, skills: true });
});

test('the assembly root refuses an echo that drifts from its own deployment', () => {
  const assembly = createAssembly({ storage: createNodeStorage() });
  assert.deepEqual(assembly.assertEcho({ ...assembly.capabilities }), assembly.capabilities);
  assert.throws(
    () => assembly.assertEcho({ ...assembly.capabilities, skills: true }),
    (err: unknown) => {
      const e = err as { code?: unknown; details: { bit?: unknown; expected?: unknown; actual?: unknown } };
      assert.equal(e.code, NODE_ERRORS.CAPABILITY_MISSING);
      assert.equal(e.details.bit, 'skills');
      assert.equal(e.details.expected, false);
      assert.equal(e.details.actual, true);
      return true;
    },
  );
  assert.throws(() => assembly.assertEcho({ agent: true }), isCode(NODE_ERRORS.CAPABILITY_MISSING));
});

test('the assembly root validates the storage port and every assembly field', () => {
  const storage = createNodeStorage();
  assert.equal(validateStoragePort(storage), storage);
  assert.throws(() => createAssembly(null), isCode(NODE_ERRORS.ASSEMBLY_SCHEMA));
  assert.throws(() => createAssembly({ capabilities: 'core' }), isCode(NODE_ERRORS.STORAGE_PORT));
  assert.throws(() => validateStoragePort(null), isCode(NODE_ERRORS.STORAGE_PORT));
  assert.throws(() => validateStoragePort({}), (err: unknown) => {
    const e = err as { code?: unknown; details: { missing: unknown[] } };
    assert.equal(e.code, NODE_ERRORS.STORAGE_PORT);
    assert.equal(e.details.missing.length, 9);
    return true;
  });
  assert.throws(() => validateStoragePort('port'), isCode(NODE_ERRORS.STORAGE_PORT));
  assert.throws(() => createAssembly({ storage, clock: 'wall' }), isCode(NODE_ERRORS.ASSEMBLY_SCHEMA));
  assert.throws(() => createAssembly({ storage, sandboxTier: 'S9' }), isCode(NODE_ERRORS.ASSEMBLY_SCHEMA));
  assert.throws(() => createAssembly({ storage, onReady: 'later' }), isCode(NODE_ERRORS.ASSEMBLY_SCHEMA));
  assert.throws(() => createAssembly({ storage, onClose: null }), isCode(NODE_ERRORS.ASSEMBLY_SCHEMA));
  assert.throws(() => createAssembly({ storage, capabilities: 'turbo' }), isCode(NODE_ERRORS.CAPABILITY_PROFILE_UNKNOWN));
});

test('the assembly root prechecks sandboxTier through the injected admission port', () => {
  const storage = createNodeStorage();
  // The request field and the sandbox ladder are the same closed set: a tier
  // added to one without the other would be a silent mismatch on the wire.
  assert.deepEqual([...SANDBOX_TIERS], [...ISOLATION_TIERS]);

  const admitted = createAssembly({
    storage,
    sandboxTier: 'S3',
    sandboxAdmission: {
      available: ['J+D'],
      profile: 'production',
      resolve: resolveIsolationAdmission,
    },
  });
  assert.deepEqual(admitted.sandboxAdmission, {
    declaredTier: 'J+D',
    effectiveTier: 'J+D',
    degraded: false,
    profile: 'production',
    isolationTier: 'S3',
    providerTier: 'J+D',
  });
  assert.equal(Object.isFrozen(admitted.sandboxAdmission), true);

  const fallback = createAssembly({
    storage,
    sandboxTier: 'S4',
    sandboxAdmission: {
      available: ['J+D', 'J+D+R'],
      resolve: resolveIsolationAdmission,
    },
  });
  assert.equal(fallback.sandboxAdmission?.effectiveTier, 'J+D+R');
  assert.equal(fallback.sandboxAdmission?.degraded, false);

  const dev = createAssembly({
    storage,
    sandboxTier: 'S0',
    sandboxAdmission: {
      available: ['J', 'J+D'],
      profile: 'development',
      resolve: resolveIsolationAdmission,
    },
  });
  assert.deepEqual(dev.sandboxAdmission, {
    declaredTier: 'J',
    effectiveTier: 'J',
    degraded: false,
    profile: 'development',
    isolationTier: 'S0',
    providerTier: 'J',
  });

  // Without an injected port the assembly keeps shape validation only.
  assert.equal(createAssembly({ storage }).sandboxAdmission, null);
});

test('the assembly root names a refused sandbox tier and keeps the port cause', () => {
  const storage = createNodeStorage();
  assert.throws(
    () => createAssembly({
      storage,
      sandboxTier: 'S0',
      sandboxAdmission: { available: ['J+D'], resolve: resolveIsolationAdmission },
    }),
    (err: unknown) => {
      const e = err as { code?: unknown; message: string; details: Record<string, unknown> };
      assert.equal(e.code, NODE_ERRORS.SANDBOX_TIER);
      assert.equal(e.details.cause, SANDBOX_ERRORS.TIER_NOT_PRODUCTION);
      assert.equal(e.details.declared, 'S0');
      assert.deepEqual(e.details.available, ['J+D']);
      assert.equal(e.details.profile, 'production');
      assert.match(e.message, /sandbox tier S0 is not admissible/);
      return true;
    },
  );
  assert.throws(
    () => createAssembly({
      storage,
      sandboxTier: 'S2',
      sandboxAdmission: { available: ['J+D+R'], resolve: resolveIsolationAdmission },
    }),
    (err: unknown) => (err as { details?: Record<string, unknown> }).details?.cause === SANDBOX_ERRORS.UNAVAILABLE,
  );
  // A port that throws without a code (a range error typed by the operator)
  // still becomes one named node refusal; the cause is null, not invented.
  assert.throws(
    () => createAssembly({
      storage,
      sandboxAdmission: { available: ['J+D'], resolve: () => { throw new RangeError('bad tier'); } },
    }),
    (err: unknown) => {
      const e = err as { code?: unknown; details?: Record<string, unknown> };
      assert.equal(e.code, NODE_ERRORS.SANDBOX_TIER);
      assert.equal(e.details?.cause, null);
      return true;
    },
  );
  assert.throws(
    () => createAssembly({
      storage,
      sandboxAdmission: { available: ['J+D'], resolve: () => { throw 'not-an-error'; } },
    }),
    (err: unknown) => {
      const e = err as { message?: unknown };
      assert.match(String(e.message), /not-an-error/);
      return true;
    },
  );
});

test('the assembly root validates the sandbox admission port and its result shape', () => {
  const storage = createNodeStorage();
  const schema = (value: unknown) => isCode(NODE_ERRORS.ASSEMBLY_SCHEMA)(value);
  assert.throws(() => createAssembly({ storage, sandboxAdmission: null }), schema);
  assert.throws(() => createAssembly({ storage, sandboxAdmission: [] }), schema);
  assert.throws(() => createAssembly({ storage, sandboxAdmission: {} }), schema);
  assert.throws(() => createAssembly({ storage, sandboxAdmission: { resolve: 'yes' } }), schema);
  assert.throws(
    () => createAssembly({ storage, sandboxAdmission: { resolve: () => ({}), available: 'J+D' } }),
    schema,
  );
  assert.throws(
    () => createAssembly({ storage, sandboxAdmission: { resolve: () => ({}), available: [7] } }),
    schema,
  );
  assert.throws(
    () => createAssembly({
      storage,
      sandboxAdmission: { resolve: () => ({}), available: ['J+D'], profile: 'staging' },
    }),
    schema,
  );
  assert.throws(
    () => createAssembly({
      storage,
      sandboxAdmission: { resolve: () => ({}), available: ['J+D'], profile: 7 },
    }),
    schema,
  );
  const malformed = [
    null,
    'ok',
    {},
    { declaredTier: 'J+D', effectiveTier: 'J+D', degraded: 'no', profile: 'production', isolationTier: 'S3', providerTier: 'J+D' },
    { declaredTier: 'J+D', effectiveTier: 7, degraded: false, profile: 'production', isolationTier: 'S3', providerTier: 'J+D' },
    { declaredTier: 'J+D', effectiveTier: 'J+D', degraded: false, profile: 'production', isolationTier: 'S9', providerTier: 'J+D' },
    { declaredTier: 'J', effectiveTier: 'J+D', degraded: false, profile: 'production', isolationTier: 'S3', providerTier: 'J+D' },
  ];
  for (const result of malformed) {
    assert.throws(
      () => createAssembly({
        storage,
        sandboxTier: 'S3',
        sandboxAdmission: { available: ['J+D'], resolve: () => result as never },
      }),
      isCode(NODE_ERRORS.SANDBOX_TIER),
    );
  }
  // A port that is not an object with resolve() is a schema mistake, and the
  // profile defaults to production, the conservative reading.
  const admitted = createAssembly({
    storage,
    sandboxTier: 'S3',
    sandboxAdmission: {
      available: ['J+D'],
      resolve: (args: { declared: string; available: string[]; profile: 'production' | 'development' }) => {
        assert.equal(args.profile, 'production');
        assert.equal(args.declared, 'S3');
        assert.deepEqual(args.available, ['J+D']);
        return {
          declaredTier: 'J+D', effectiveTier: 'J+D', degraded: false,
          profile: 'production', isolationTier: 'S3', providerTier: 'J+D',
        };
      },
    },
  });
  assert.equal(admitted.sandboxAdmission?.profile, 'production');
});
