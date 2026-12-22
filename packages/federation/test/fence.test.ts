import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEDERATION_ERRORS, createCausalClock, createFederation, createSite, createSiteFence,
} from '../dist/index.js';
import type {
  CarriageStamp, CausalClockOptions, FederationOptions, SiteFenceOptions, StampCoordinates,
} from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null | undefined)?.code;
const detailsOf = (err: unknown): Record<string, unknown> => (err as { details?: Record<string, unknown> } | null | undefined)?.details ?? {};
const isCode = (code: string) => (err: unknown) => codeOf(err) === code;

test('createSiteFence validates its home and epoch', () => {
  const bad = [null, {}, { home: '', epoch: 1 }, { home: 7, epoch: 1 }, { home: 'home', epoch: 1.5 }, { home: 'home', epoch: -1 }];
  for (const options of bad) {
    assert.throws(() => createSiteFence(asValue<SiteFenceOptions>(options)), isCode(FEDERATION_ERRORS.SCHEMA));
  }
});

test('the fence admits only the current home at the current epoch', () => {
  const fence = createSiteFence({ home: 'home-a', epoch: 2 });
  assert.deepEqual(fence.state(), { home: 'home-a', epoch: 2, promotions: 0 });
  assert.deepEqual(fence.admit({ home: 'home-a', epoch: 2 }), { home: 'home-a', epoch: 2 });
  for (const bad of [undefined, null, [], {}, { home: '', epoch: 2 }, { home: 5, epoch: 2 },
    { home: 'home-a', epoch: -1 }, { home: 'home-a', epoch: 1.5 }]) {
    assert.throws(() => fence.admit(asValue<StampCoordinates>(bad)), isCode(FEDERATION_ERRORS.SCHEMA));
  }
  assert.throws(() => fence.admit({ home: 'home-b', epoch: 2 }),
    (err: unknown) => codeOf(err) === FEDERATION_ERRORS.NOT_HOME && detailsOf(err).expected === 'home-a');
  assert.throws(() => fence.admit({ home: 'home-a', epoch: 1 }),
    (err: unknown) => codeOf(err) === FEDERATION_ERRORS.EPOCH_FENCED && detailsOf(err).cause === 'E_CARRIAGE_EPOCH_STALE');
  assert.throws(() => fence.admit({ home: 'home-a', epoch: 3 }),
    (err: unknown) => codeOf(err) === FEDERATION_ERRORS.EPOCH_FENCED && detailsOf(err).cause === 'E_CARRIAGE_EPOCH_UNLEASED');
});

test('promotion moves the fence home at a strictly higher epoch', () => {
  const fence = createSiteFence({ home: 'home-a', epoch: 2 });
  assert.throws(() => fence.promote('home-a', 3),
    (err: unknown) => codeOf(err) === FEDERATION_ERRORS.PROMOTION && detailsOf(err).home === 'home-a');
  assert.throws(() => fence.promote('home-b', 2), isCode(FEDERATION_ERRORS.PROMOTION));
  assert.throws(() => fence.promote('home-b', 1), isCode(FEDERATION_ERRORS.PROMOTION));
  assert.throws(() => fence.promote('', 3), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.throws(() => fence.promote('home-b', -1), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.deepEqual(fence.promote('home-b', 3), { home: 'home-b', epoch: 3, promotions: 1 });
  assert.deepEqual(fence.admit({ home: 'home-b', epoch: 3 }), { home: 'home-b', epoch: 3 });
  assert.throws(() => fence.admit({ home: 'home-a', epoch: 3 }), isCode(FEDERATION_ERRORS.NOT_HOME));
  assert.deepEqual(fence.state(), { home: 'home-b', epoch: 3, promotions: 1 });
});

test('createCausalClock validates its coordinates', () => {
  const bad = [
    null, { nodeId: '' }, { nodeId: 5 }, { initialWall: '1' }, { initialWall: -1n },
    { initialLogical: -1 }, { initialLogical: 1.5 },
  ];
  for (const options of bad) {
    assert.throws(() => createCausalClock(asValue<CausalClockOptions>(options)), isCode(FEDERATION_ERRORS.SCHEMA));
  }
});

test('ticks are strictly monotonic, comparable and serialized in canonical keys', () => {
  const clock = createCausalClock({ nodeId: 'dc-a', initialWall: 4_000_000_000_000n, initialLogical: 0 });
  const first = clock.tick();
  const second = clock.tick();
  assert.equal(first.wallTime, 4_000_000_000_000n);
  assert.equal(first.nodeId, 'dc-a');
  assert.equal(second.logical, first.logical + 1);
  assert.equal(clock.compare(first, first), 0);
  assert.equal(clock.compare(first, second), -1);
  assert.equal(clock.compare(second, first), 1);
  assert.match(first.key, /^[0-9a-f]{16}:[0-9a-f]{8}:[0-9a-f]+$/);
  assert.notEqual(first.key, second.key);
  assert.equal(Object.isFrozen(first), true);

  const remote = { wallTime: 5_000_000_000_000n, logical: 7, nodeId: 'dc-b' };
  const after = clock.observe(remote);
  assert.equal(clock.compare(remote, after), -1);
  assert.equal(Object.isFrozen(after), true);
  for (const bad of [undefined, null, [], {}, { wallTime: 1 }, { wallTime: 1n, logical: -1, nodeId: 'x' },
    { wallTime: 1n, logical: 1.5, nodeId: 'x' }, { wallTime: 1n, logical: 0, nodeId: '' },
    { wallTime: 1n, logical: 0, nodeId: 5 }]) {
    assert.throws(() => clock.observe(asValue<CarriageStamp>(bad)), isCode(FEDERATION_ERRORS.SCHEMA));
    assert.throws(() => clock.compare(asValue<CarriageStamp>(bad), after), isCode(FEDERATION_ERRORS.SCHEMA));
  }
});

test('createFederation validates and uses injected clocks across writes, replication and promotion', () => {
  const home = createSite({ epoch: 1 });
  const mirror = createSite({ epoch: 1, role: 'mirror' });
  const withClock = (clock: unknown): FederationOptions => asValue<FederationOptions>({ home, mirror, clock });
  assert.throws(() => createFederation(withClock('bad')), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.throws(() => createFederation(withClock({})), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.throws(() => createFederation(withClock({ tick() {} })), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.throws(() => createFederation(withClock({ tick() {}, observe() {} })), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.throws(() => createFederation({ home, mirror, nodeId: '' }), isCode(FEDERATION_ERRORS.SCHEMA));

  const clock = createCausalClock({ nodeId: 'dc-a', initialWall: 4_000_000_000_000n, initialLogical: 0 });
  const initial = createCausalClock({ nodeId: 'dc-a', initialWall: 4_000_000_000_000n, initialLogical: 0 });
  const edge = createFederation({ home, mirror, clock });
  const start = edge.causal();
  assert.equal(start.nodeId, 'dc-a');
  assert.equal(start.home, 'home');
  assert.equal(start.epoch, 1);
  assert.equal(Object.isFrozen(start), true);

  edge.write('one');
  const afterWrite = edge.causal();
  assert.equal(afterWrite.logical, start.logical + 1);
  assert.equal(initial.compare(start, afterWrite), -1);

  const idle = edge.replicate();
  assert.equal(idle.transferred, 1);
  const afterReplicate = edge.causal();
  assert.equal(afterReplicate.logical, afterWrite.logical + 1);
  const idleAgain = edge.replicate();
  assert.equal(idleAgain.transferred, 0);
  assert.equal(edge.causal().key, afterReplicate.key);

  edge.setPartition(true);
  edge.write('blocked');
  const afterBlockedWrite = edge.causal();
  assert.equal(initial.compare(afterReplicate, afterBlockedWrite), -1);
  const blocked = edge.replicate();
  assert.equal(blocked.blocked, true);
  assert.equal(edge.causal().key, afterBlockedWrite.key);
  edge.setPartition(false);
  assert.equal(edge.replicate().transferred, 1);

  const promoted = edge.promote(2);
  assert.deepEqual(promoted, { epoch: 2, lsn: 2 });
  const afterPromote = edge.causal();
  assert.equal(afterPromote.home, 'mirror');
  assert.equal(afterPromote.epoch, 2);
  assert.equal(initial.compare(afterReplicate, afterPromote), -1);

  const observed = edge.observe({ wallTime: 6_000_000_000_000n, logical: 3, nodeId: 'dc-b' });
  assert.equal(observed.home, 'mirror');
  assert.ok(observed.wallTime >= 6_000_000_000_000n);
  assert.throws(() => edge.observe(asValue<CarriageStamp>({ wallTime: 1n })), isCode(FEDERATION_ERRORS.SCHEMA));
});
