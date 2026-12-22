import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOCKS, SANDBOX_TIERS, NODE_ERRORS,
  createAssembly, validateStoragePort, createNodeStorage,
} from '../dist/index.js';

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
