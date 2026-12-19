import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TIERS, assertTier, resolveAdmission, createProviderRegistry, SandboxError, SANDBOX_ERRORS,
} from '../src/index.mjs';

const isCode = (code) => (err) => err instanceof SandboxError && err.code === code;

test('tiers are a closed set and typos are RangeErrors', () => {
  assert.deepEqual([...TIERS], ['J', 'J+D', 'J+D+R']);
  assert.equal(Object.isFrozen(TIERS), true);
  assert.equal(assertTier('J+D'), 'J+D');
  assert.throws(() => assertTier('J+R'), RangeError);
  assert.throws(() => assertTier(undefined), RangeError);
});

test('resolveAdmission refuses J in production at assembly and at resolve', () => {
  assert.throws(
    () => resolveAdmission({ declared: 'J', available: ['J'], profile: 'production' }),
    isCode(SANDBOX_ERRORS.TIER_NOT_PRODUCTION),
  );
  try {
    resolveAdmission({ declared: 'J+D', available: ['J'], profile: 'production' });
    assert.fail('expected refusal');
  } catch (err) {
    assert.equal(err.code, SANDBOX_ERRORS.TIER_NOT_PRODUCTION);
    assert.equal(err.details.phase, 'resolve');
    assert.equal(err.details.effectiveTier, 'J');
  }
});

test('resolveAdmission falls back to J only where it is available and allowed', () => {
  const exact = resolveAdmission({ declared: 'J+D', available: ['J', 'J+D', 'J+D+R'] });
  assert.deepEqual(exact, { declaredTier: 'J+D', effectiveTier: 'J+D', degraded: false, profile: 'production' });

  const degraded = resolveAdmission({ declared: 'J+D', available: ['J'], profile: 'development' });
  assert.equal(degraded.effectiveTier, 'J');
  assert.equal(degraded.degraded, true);

  const dev = resolveAdmission({ declared: 'J', available: ['J'], profile: 'development' });
  assert.equal(dev.effectiveTier, 'J');
  assert.equal(dev.degraded, false);

  assert.throws(
    () => resolveAdmission({ declared: 'J+D', available: ['J+D+R'] }),
    isCode(SANDBOX_ERRORS.UNAVAILABLE),
  );
  assert.throws(
    () => resolveAdmission({ declared: 'J+D', available: [] }),
    isCode(SANDBOX_ERRORS.UNAVAILABLE),
  );
  assert.throws(() => resolveAdmission({ declared: 'J+D', available: 'J+D' }), TypeError);
  assert.throws(() => resolveAdmission({ declared: 'J+D', available: ['J+R'] }), RangeError);
});

test('provider registry is writable only before freeze and refuses unknown ids', () => {
  const registry = createProviderRegistry();
  const provider = { run: async () => ({}) };
  assert.equal(registry.isFrozen(), false);
  registry.register('b-tier', provider);
  registry.register('a-tier', provider);
  assert.deepEqual(registry.list(), ['a-tier', 'b-tier']);
  assert.equal(registry.get('a-tier'), provider);
  assert.equal(registry.isFrozen(), false);
  assert.deepEqual(registry.freeze(), ['a-tier', 'b-tier']);
  assert.equal(registry.isFrozen(), true);

  assert.throws(
    () => registry.register('late', provider),
    isCode(SANDBOX_ERRORS.REGISTRY_FROZEN),
  );
  assert.throws(() => registry.get('missing'), isCode(SANDBOX_ERRORS.PROVIDER_UNKNOWN));

  const fresh = createProviderRegistry();
  assert.throws(() => fresh.register('', provider), TypeError);
  assert.throws(() => fresh.register(5, provider), TypeError);
  assert.throws(() => fresh.register('x', null), TypeError);
  assert.throws(() => fresh.register('x', {}), TypeError);
});
