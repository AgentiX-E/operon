import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPABILITY_BITS, PROFILES, PROCESS_ROLES, BASE_BINS, NODE_ERRORS,
  isBit, processesUnder, processCount, resolveCapabilities,
  capabilityEcho, assertEcho, ambiguousBins, allBins,
} from '../dist/index.js';

const isCode = (code: string) => (err: unknown): boolean =>
  Boolean(err) && (err as { code?: unknown }).code === code;

test('capability bits are the closed four, profiles are monotone and processes partition cleanly', () => {
  assert.deepEqual([...CAPABILITY_BITS], ['agent', 'gateway', 'sandbox', 'skills']);
  assert.equal(isBit('agent'), true);
  assert.equal(isBit('workflow'), false);
  assert.equal(isBit('agentRuns'), false);
  // core subset of memory subset of full
  for (const bit of PROFILES.core!) assert.equal(PROFILES.memory!.includes(bit), true);
  for (const bit of PROFILES.memory!) assert.equal(PROFILES.full!.includes(bit), true);
  assert.deepEqual(ambiguousBins(), []);
  assert.deepEqual(
    ambiguousBins({ agent: [{ bin: 'bin/x' }], gateway: [{ bin: 'bin/x' }, { bin: 'bin/y' }] }),
    [{ bin: 'bin/x', bits: ['agent', 'gateway'] }],
  );
  const bins = allBins().map((row) => row.bin);
  assert.equal(new Set(bins).size, bins.length);
  assert.equal(bins.includes('bin/operon-node'), true);
  assert.equal(bins.includes('bin/agent-worker'), true);
  const base = allBins().filter((row) => row.bit === null).map((row) => row.bin);
  assert.deepEqual(base, BASE_BINS.map((row) => row.bin).sort((a, b) => a.localeCompare(b)));
  assert.deepEqual(Object.keys(PROCESS_ROLES).sort(), ['agent', 'gateway', 'sandbox', 'skills']);
});

test('profiles resolve to exact process counts and sorted bits', () => {
  assert.equal(processCount(['agent', 'sandbox']), 3);
  assert.equal(processCount(['agent', 'sandbox', 'skills']), 4);
  assert.equal(processCount(['agent', 'gateway', 'sandbox', 'skills']), 5);
  assert.equal(processCount([]), 0);
  assert.deepEqual(processesUnder(['agent']).map((row) => row.role), ['agentRuns', 'agentDispatch']);

  const core = resolveCapabilities('core');
  assert.deepEqual([...core.bits], ['agent', 'sandbox']);
  assert.equal(core.count, 3);
  assert.equal(Object.isFrozen(core), true);
  assert.deepEqual([...resolveCapabilities().bits], ['agent', 'sandbox']);
  assert.deepEqual([...resolveCapabilities(null).bits], ['agent', 'sandbox']);
  assert.deepEqual([...resolveCapabilities('memory').bits], ['agent', 'sandbox', 'skills']);
  assert.deepEqual([...resolveCapabilities('full').bits], ['agent', 'gateway', 'sandbox', 'skills']);
});

test('object capability input records declared and switched-off bits and accepts an empty set', () => {
  const picked = resolveCapabilities({ skills: true, agent: false, gateway: 'yes' });
  assert.deepEqual([...picked.bits], ['skills']);
  assert.deepEqual(picked.declared, ['agent', 'gateway', 'skills']);
  assert.deepEqual(picked.off, ['agent', 'gateway']);
  assert.equal(picked.count, 1);
  const empty = resolveCapabilities({});
  assert.deepEqual([...empty.bits], []);
  assert.deepEqual(empty.declared, []);
  assert.equal(empty.count, 0);
});

test('unknown profiles, unknown bits and wrong shapes are refused with named codes', () => {
  assert.throws(() => resolveCapabilities('turbo'), isCode(NODE_ERRORS.CAPABILITY_PROFILE_UNKNOWN));
  assert.throws(() => resolveCapabilities(undefined, { defaultProfile: 'turbo' }), isCode(NODE_ERRORS.CAPABILITY_PROFILE_UNKNOWN));
  assert.throws(() => resolveCapabilities({ agent: true, workflow: true }), isCode(NODE_ERRORS.CAPABILITY_UNKNOWN));
  assert.throws(() => resolveCapabilities(['agent']), isCode(NODE_ERRORS.CAPABILITY_UNKNOWN));
  assert.throws(() => resolveCapabilities(3), isCode(NODE_ERRORS.CAPABILITY_UNKNOWN));
  assert.throws(() => processesUnder(['agent', 'nope']), isCode(NODE_ERRORS.CAPABILITY_UNKNOWN));
});

test('capability echo always carries four boolean keys and assertEcho refuses drift', () => {
  const echo = capabilityEcho(['skills', 'agent']);
  assert.deepEqual(Object.keys(echo), ['agent', 'gateway', 'sandbox', 'skills']);
  assert.deepEqual(echo, { agent: true, gateway: false, sandbox: false, skills: true });
  assert.deepEqual(assertEcho({ ...echo, gateway: false }), { ...echo, gateway: false });
  assert.throws(() => assertEcho({ agent: true }), (err: unknown) => {
    const e = err as { code?: unknown; details: { extra?: unknown; missing?: unknown } };
    assert.equal(e.code, NODE_ERRORS.CAPABILITY_MISSING);
    assert.deepEqual(e.details.extra, []);
    assert.deepEqual(e.details.missing, ['gateway', 'sandbox', 'skills']);
    return true;
  });
  assert.throws(() => assertEcho({ ...echo, agentRuns: true }), (err: unknown) => {
    const e = err as { code?: unknown; details: { extra?: unknown } };
    assert.equal(e.code, NODE_ERRORS.CAPABILITY_MISSING);
    assert.deepEqual(e.details.extra, ['agentRuns']);
    return true;
  });
  assert.throws(() => assertEcho(null), isCode(NODE_ERRORS.CAPABILITY_MISSING));
});
