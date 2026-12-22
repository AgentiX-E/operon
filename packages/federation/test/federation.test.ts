import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEDERATION_ERRORS, assertParity, createFederation, createReference, createSite,
} from '../dist/index.js';
import type { FederationOptions } from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null | undefined)?.code;
const detailsOf = (err: unknown): Record<string, unknown> => (err as { details?: Record<string, unknown> } | null | undefined)?.details ?? {};
const isCode = (code: string) => (err: unknown) => codeOf(err) === code;
const pair = (options: { epoch?: number } = {}) => {
  const home = createSite({ epoch: options.epoch ?? 1 });
  const mirror = createSite({ epoch: options.epoch ?? 1, role: 'mirror' });
  return { home, mirror, edge: createFederation({ home, mirror }) };
};

test('the edge refuses malformed or role-swapped site wiring', () => {
  const home = createSite();
  const mirror = createSite({ role: 'mirror' });
  assert.throws(() => createFederation(asValue<FederationOptions>(null)), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.throws(() => createFederation(asValue<FederationOptions>({ home, mirror: null })), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.throws(() => createFederation(asValue<FederationOptions>({ home: { read() {} }, mirror })),
    (err: unknown) => codeOf(err) === FEDERATION_ERRORS.SCHEMA && detailsOf(err).site === 'home');
  assert.throws(() => createFederation({ home: mirror, mirror: home }), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.throws(() => createFederation({ home, mirror: home }), isCode(FEDERATION_ERRORS.SCHEMA));
});

test('writes land on the home and replicate to the read-only mirror once', () => {
  const { home, mirror, edge } = pair();
  const first = edge.write({ effect: 'a' });
  edge.write({ effect: 'b' });
  assert.equal(first.epoch, 1);
  assert.equal(home.read().lsn, 2);
  assert.equal(mirror.read().lsn, 0);

  const shipped = edge.replicate();
  assert.deepEqual(shipped, { transferred: 2, blocked: false, watermark: 2, homeLsn: 2 });
  assert.equal(mirror.read().lsn, 2);

  const idle = edge.replicate();
  assert.deepEqual(idle, { transferred: 0, blocked: false, watermark: 2, homeLsn: 2 });

  edge.write({ effect: 'c' });
  const tail = edge.replicate();
  assert.equal(tail.transferred, 1);

  const projection = edge.read();
  assert.deepEqual(projection, {
    role: 'mirror', epoch: 1, mirrorEpoch: 1, maxEpoch: 1, lsn: 3, watermark: 3, homeLsn: 3,
    partitioned: false, degraded: false,
  });
  assert.equal(Object.isFrozen(projection), true);
});

test('a partition blocks shipping while the mirror keeps serving a degraded read', () => {
  const { mirror, edge } = pair();
  edge.write('committed');
  edge.replicate();
  assert.equal(edge.setPartition(true).partitioned, true);
  edge.write('in-flight');

  const blocked = edge.replicate();
  assert.deepEqual(blocked, { transferred: 0, blocked: true, watermark: 1, homeLsn: 2 });
  assert.deepEqual(edge.read(), {
    role: 'mirror', epoch: 1, mirrorEpoch: 1, maxEpoch: 1, lsn: 1, watermark: 1, homeLsn: 2,
    partitioned: true, degraded: true,
  });

  assert.equal(edge.setPartition(false).partitioned, false);
  assert.equal(edge.replicate().transferred, 1);
  assert.equal(mirror.read().lsn, 2);
  assert.equal(edge.read().degraded, false);
  assert.throws(() => edge.setPartition(asValue<boolean>('yes')), isCode(FEDERATION_ERRORS.SCHEMA));
});

test('promotion swaps roles behind an epoch fence once the prefix is caught up', () => {
  const { home, mirror, edge } = pair();
  assert.throws(() => edge.promote(1), isCode(FEDERATION_ERRORS.PROMOTION));
  assert.throws(() => edge.promote(2.5), isCode(FEDERATION_ERRORS.PROMOTION));
  edge.write('before');
  assert.throws(() => edge.promote(2),
    (err: unknown) => codeOf(err) === FEDERATION_ERRORS.PROMOTION && detailsOf(err).homeLsn === 1 && detailsOf(err).mirrorLsn === 0);
  edge.replicate();

  const promoted = edge.promote(2);
  assert.deepEqual(promoted, { epoch: 2, lsn: 1 });
  assert.equal(mirror.read().role, 'home');
  assert.equal(mirror.read().epoch, 2);
  assert.equal(mirror.read().maxEpoch, 2);
  assert.equal(home.read().role, 'mirror');
  assert.equal(home.read().maxEpoch, 2);

  assert.throws(() => home.append('returning home'),
    (err: unknown) => codeOf(err) === FEDERATION_ERRORS.EPOCH_FENCED && detailsOf(err).maxEpoch === 2);
  const stale = createReference({ epoch: 1, lsn: 2, content: 'stale' });
  assert.throws(() => home.accept(stale, 'stale'), isCode(FEDERATION_ERRORS.EPOCH_FENCED));

  const next = edge.write('after');
  assert.equal(next.epoch, 2);
  assert.equal(next.lsn, 2);
  assert.equal(edge.replicate().transferred, 1);
  assert.equal(home.read().lsn, 2);
  assert.equal(home.read().epoch, 2);
  assert.equal(edge.read().epoch, 2);
  assert.equal(edge.read().homeLsn, 2);
});

test('identical decision streams across two data centers have zero parity divergence', () => {
  const a = pair();
  const b = pair();
  for (const edge of [a.edge, b.edge]) {
    edge.write({ run: 'r1', step: 'plan' });
    edge.write({ run: 'r1', step: 'apply' });
    edge.replicate();
  }
  assert.equal(a.edge.replicate().transferred, 0);
  assert.equal(a.mirror.read().lsn, b.mirror.read().lsn);
  assert.equal(a.mirror.read().epoch, b.mirror.read().epoch);

  const decision = (side: ReturnType<typeof pair>): Record<string, unknown> => Object.fromEntries(side.mirror.entries().map((entry) => [entry.reference.lsn, entry.reference.digest]));
  const parity = assertParity(decision(a), decision(b));
  assert.equal(parity.agree, true);
  assert.equal(parity.left, parity.right);
  assert.throws(() => assertParity(decision(a), { ...decision(b), 2: 'diverged' }), isCode(FEDERATION_ERRORS.PARITY));
});
