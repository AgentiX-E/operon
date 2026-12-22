import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEDERATION_ERRORS, createReference, createSite,
} from '../dist/index.js';
import type { SiteOptions } from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null | undefined)?.code;
const detailsOf = (err: unknown): Record<string, unknown> => (err as { details?: Record<string, unknown> } | null | undefined)?.details ?? {};
const isCode = (code: string) => (err: unknown) => codeOf(err) === code;

test('a site rejects malformed options and starts with an empty log', () => {
  assert.throws(() => createSite(asValue<SiteOptions>(null)), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.throws(() => createSite({ epoch: 0 }), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.throws(() => createSite({ epoch: 1.5 }), isCode(FEDERATION_ERRORS.SCHEMA));
  assert.throws(() => createSite(asValue<SiteOptions>({ role: 'leader' })), isCode(FEDERATION_ERRORS.SCHEMA));
  const site = createSite();
  assert.deepEqual(site.read(), { role: 'home', epoch: 1, maxEpoch: 1, lsn: 0 });
  assert.equal(Object.isFrozen(site.read()), true);
  const mirror = createSite({ epoch: 3, role: 'mirror' });
  assert.deepEqual(mirror.read(), { role: 'mirror', epoch: 3, maxEpoch: 3, lsn: 0 });
});

test('the home appends sequential immutable references and exposes a frozen entry copy', () => {
  const home = createSite({ epoch: 2 });
  const first = home.append({ step: 1 });
  const second = home.append({ step: 2 });
  assert.equal(first.lsn, 1);
  assert.equal(second.lsn, 2);
  assert.equal(first.epoch, 2);
  assert.equal(home.read().lsn, 2);
  const entries = home.entries();
  assert.equal(Object.isFrozen(entries), true);
  assert.equal(Object.isFrozen(entries[0]), true);
  assert.deepEqual(entries.map((entry) => entry.reference.lsn), [1, 2]);
  assert.deepEqual(entries[1]!.content, { step: 2 });
  assert.throws(() => home.append(undefined), isCode(FEDERATION_ERRORS.REFERENCE_INVALID));
});

test('only a mirror accepts references and only a home appends them', () => {
  const home = createSite();
  const mirror = createSite({ role: 'mirror' });
  const ref = home.append('one');
  assert.throws(() => mirror.append('nope'), isCode(FEDERATION_ERRORS.NOT_HOME));
  assert.throws(() => home.accept(ref, 'one'), isCode(FEDERATION_ERRORS.NOT_MIRROR));
});

test('a mirror applies in order, folds a duplicate reference and refuses divergence', () => {
  const home = createSite();
  const mirror = createSite({ role: 'mirror' });
  const first = home.append('one');
  const second = home.append('two');

  assert.deepEqual(mirror.accept(first, 'one'), { applied: true, duplicate: false, lsn: 1, watermark: 1 });
  assert.deepEqual(mirror.accept(first, 'one'), { applied: false, duplicate: true, lsn: 1, watermark: 1 });
  assert.throws(() => mirror.accept(createReference({ epoch: 1, lsn: 1, content: 'other' }), 'other'),
    isCode(FEDERATION_ERRORS.REPLICATION_CONFLICT));
  assert.throws(() => mirror.accept(second, 'wrong content'), isCode(FEDERATION_ERRORS.REFERENCE_INVALID));

  assert.deepEqual(mirror.accept(second, 'two'), { applied: true, duplicate: false, lsn: 2, watermark: 2 });
});

test('a mirror refuses a gap and a reference carried by a fenced epoch', () => {
  const home = createSite();
  const mirror = createSite({ role: 'mirror' });
  const first = home.append('one');
  const second = home.append('two');
  assert.throws(() => mirror.accept(second, 'two'),
    (err: unknown) => codeOf(err) === FEDERATION_ERRORS.SEQUENCE && detailsOf(err).expected === 1 && detailsOf(err).actual === 2);
  assert.deepEqual(mirror.accept(first, 'one').applied, true);

  mirror.assumeMirror(3);
  const stale = createReference({ epoch: 2, lsn: 2, content: 'two' });
  assert.throws(() => mirror.accept(stale, 'two'),
    (err: unknown) => codeOf(err) === FEDERATION_ERRORS.EPOCH_FENCED && detailsOf(err).maxEpoch === 3);
  const current = createReference({ epoch: 3, lsn: 2, content: 'two' });
  assert.equal(mirror.accept(current, 'two').applied, true);
  assert.equal(mirror.read().epoch, 3);
});

test('role handover follows epoch order and fences the demoted home', () => {
  const home = createSite({ epoch: 1 });
  const mirror = createSite({ epoch: 1, role: 'mirror' });
  assert.throws(() => home.assumeHome(0), isCode(FEDERATION_ERRORS.PROMOTION));
  assert.throws(() => home.assumeHome(1.5), isCode(FEDERATION_ERRORS.PROMOTION));
  assert.equal(home.assumeHome(1).epoch, 1);

  assert.throws(() => mirror.assumeMirror(0), isCode(FEDERATION_ERRORS.PROMOTION));
  assert.throws(() => mirror.assumeMirror(asValue<number>('2')), isCode(FEDERATION_ERRORS.PROMOTION));

  home.assumeMirror(4);
  assert.deepEqual(home.read(), { role: 'mirror', epoch: 1, maxEpoch: 4, lsn: 0 });
  assert.throws(() => home.append('late'),
    (err: unknown) => codeOf(err) === FEDERATION_ERRORS.EPOCH_FENCED && detailsOf(err).maxEpoch === 4);

  const fresh = createSite({ role: 'mirror' });
  assert.deepEqual(fresh.assumeHome(2), { role: 'home', epoch: 2, maxEpoch: 2, lsn: 0 });
  assert.throws(() => fresh.assumeHome(1), isCode(FEDERATION_ERRORS.PROMOTION));
  assert.equal(fresh.append('now').epoch, 2);
});
