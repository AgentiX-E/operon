import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  FEDERATION_ERRORS, createReference, createSite,
} from '../dist/index.js';
import type { SiteOptions } from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const isCode = (code: string) => (err: unknown) => {
  const failure = err as { code?: unknown; message?: string } | null | undefined;
  assert.equal(failure?.code, code, `expected ${code}, got ${String(failure?.code)}: ${String(failure?.message)}`);
  return true;
};

const withTempDir = async <T>(fn: (dir: string) => T | Promise<T>): Promise<T> => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-federation-site-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const writeLedger = (file: string, value: unknown) => {
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};

test('a file-backed site writes its initial ledger and restores it on reopen', async () => {
  await withTempDir((dir) => {
    const file = join(dir, 'nested', 'site.json');
    const site = createSite({ epoch: 2, role: 'home', file });
    assert.equal(existsSync(file), true);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      version: 1, role: 'home', epoch: 2, maxEpoch: 2, entries: [],
    });
    assert.deepEqual(site.read(), { role: 'home', epoch: 2, maxEpoch: 2, lsn: 0 });

    const ref = site.append({ order: 1 });
    assert.equal(ref.lsn, 1);
    assert.equal(ref.epoch, 2);
    const reopened = createSite({ role: 'mirror', epoch: 9, file });
    assert.deepEqual(reopened.read(), { role: 'home', epoch: 2, maxEpoch: 2, lsn: 1 });
    assert.deepEqual(reopened.entries(), [{ reference: ref, content: { order: 1 } }]);
    const second = reopened.append({ order: 2 });
    assert.equal(second.lsn, 2);
    assert.equal(createSite({ file }).read().lsn, 2);
  });
});

test('a file-backed mirror persists accepts, duplicates, fences and role transitions', async () => {
  await withTempDir((dir) => {
    const home = createSite({ epoch: 1 });
    const first = home.append('one');
    const second = home.append('two');
    const file = join(dir, 'mirror.json');
    const mirror = createSite({ role: 'mirror', epoch: 1, file });
    assert.deepEqual(mirror.accept(first, 'one'), { applied: true, duplicate: false, lsn: 1, watermark: 1 });
    assert.deepEqual(mirror.accept(first, 'one'), { applied: false, duplicate: true, lsn: 1, watermark: 1 });
    assert.equal(createSite({ file }).read().lsn, 1);

    const loudFile = join(dir, 'loud.json');
    const loud = createSite({ role: 'mirror', epoch: 1, file: loudFile });
    assert.deepEqual(loud.accept(first, 'one'), { applied: true, duplicate: false, lsn: 1, watermark: 1 });
    assert.deepEqual(loud.accept(second, 'two'), { applied: true, duplicate: false, lsn: 2, watermark: 2 });
    assert.equal(createSite({ file: loudFile }).read().lsn, 2);

    const promotedFile = join(dir, 'promoted.json');
    const promoted = createSite({ role: 'mirror', epoch: 1, file: promotedFile });
    promoted.accept(first, 'one');
    promoted.accept(second, 'two');
    promoted.assumeHome(3);
    const reopenedHome = createSite({ file: promotedFile });
    assert.deepEqual(reopenedHome.read(), { role: 'home', epoch: 3, maxEpoch: 3, lsn: 2 });
    assert.equal(reopenedHome.append('three').lsn, 3);
    assert.equal(createSite({ file: promotedFile }).read().lsn, 3);

    const fencedFile = join(dir, 'fenced.json');
    const fenced = createSite({ epoch: 2, file: fencedFile });
    fenced.append('kept');
    fenced.assumeMirror(4);
    const reopened = createSite({ file: fencedFile });
    assert.deepEqual(reopened.read(), { role: 'mirror', epoch: 2, maxEpoch: 4, lsn: 1 });
    assert.throws(() => reopened.append('late'), isCode(FEDERATION_ERRORS.EPOCH_FENCED));
  });
});

test('a file-backed site refuses malformed file options and non-JSON content', async () => {
  await withTempDir((dir) => {
    const file = join(dir, 'site.json');
    for (const bad of ['', 7, false, {}]) {
      assert.throws(() => createSite(asValue<SiteOptions>({ file: bad })), isCode(FEDERATION_ERRORS.SCHEMA));
    }
    const site = createSite({ file });
    assert.throws(() => site.append({ toJSON: () => 1 }), isCode(FEDERATION_ERRORS.REFERENCE_INVALID));
    assert.throws(() => site.append({ toJSON: () => undefined }), isCode(FEDERATION_ERRORS.REFERENCE_INVALID));
    assert.equal(site.read().lsn, 0);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.length, 0);

    const ref = createReference({ epoch: 1, lsn: 1, content: { toJSON: () => 1 } });
    const mirror = createSite({ role: 'mirror', file: join(dir, 'mirror.json') });
    assert.throws(() => mirror.accept(ref, { toJSON: () => 1 }), isCode(FEDERATION_ERRORS.REFERENCE_INVALID));
    assert.equal(mirror.read().lsn, 0);
  });
});

test('a file-backed site refuses every malformed ledger shape', async () => {
  await withTempDir((dir) => {
    const base = { version: 1, role: 'home', epoch: 1, maxEpoch: 1, entries: [] };
    const check = (name: string, value: unknown) => {
      const file = join(dir, `${name}.json`);
      writeLedger(file, value);
      assert.throws(() => createSite({ file }), isCode(FEDERATION_ERRORS.SCHEMA), name);
    };
    mkdirSync(join(dir, 'directory.json'));
    assert.throws(() => createSite({ file: join(dir, 'directory.json') }), isCode(FEDERATION_ERRORS.SCHEMA));
    check('syntax', '{nope');
    check('array', '[]');
    check('null', null);
    check('version', { ...base, version: 2 });
    check('role', { ...base, role: 'leader' });
    check('epoch-zero', { ...base, epoch: 0 });
    check('epoch-fraction', { ...base, epoch: 1.5 });
    check('epoch-string', { ...base, epoch: '1' });
    check('max-zero', { ...base, maxEpoch: 0 });
    check('max-fraction', { ...base, maxEpoch: 1.5 });
    check('max-below', { ...base, epoch: 2, maxEpoch: 1 });
    check('max-string', { ...base, maxEpoch: '1' });
    check('entries', { ...base, entries: {} });

    const ref = createReference({ epoch: 1, lsn: 1, content: 'one' });
    check('entry-null', { ...base, entries: [null] });
    check('entry-no-content', { ...base, entries: [{ reference: ref }] });
    check('entry-no-reference', { ...base, entries: [{ content: 'one' }] });
    check('entry-reference', { ...base, entries: [{ reference: {}, content: 'one' }] });
    check('entry-lsn', { ...base, entries: [{ reference: createReference({ epoch: 1, lsn: 2, content: 'one' }), content: 'one' }] });
    check('entry-digest', { ...base, entries: [{ reference: ref, content: 'other' }] });

    const goodFile = join(dir, 'good.json');
    writeLedger(goodFile, { ...base, entries: [{ reference: ref, content: 'one' }] });
    assert.deepEqual(createSite({ file: goodFile }).entries(), [{ reference: ref, content: 'one' }]);
  });
});

test('a file-backed site fails closed and rolls back when persistence fails', async () => {
  await withTempDir((dir) => {
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory');
    assert.throws(() => createSite({ file: join(blocker, 'site.json') }),
      isCode(FEDERATION_ERRORS.CONFIG));

    const breakDir = (file: string) => {
      rmSync(dirname(file), { recursive: true, force: true });
      writeFileSync(dirname(file), 'blocked');
    };

    const homeFile = join(dir, 'home', 'site.json');
    const home = createSite({ epoch: 1, file: homeFile });
    breakDir(homeFile);
    assert.throws(() => home.append('lost'), isCode(FEDERATION_ERRORS.CONFIG));
    assert.equal(home.read().lsn, 0);
    assert.throws(() => home.assumeHome(2), isCode(FEDERATION_ERRORS.CONFIG));
    assert.deepEqual(home.read(), { role: 'home', epoch: 1, maxEpoch: 1, lsn: 0 });
    assert.throws(() => home.assumeMirror(3), isCode(FEDERATION_ERRORS.CONFIG));
    assert.deepEqual(home.read(), { role: 'home', epoch: 1, maxEpoch: 1, lsn: 0 });

    const mirrorFile = join(dir, 'mirror', 'site.json');
    const mirror = createSite({ role: 'mirror', file: mirrorFile });
    const ref = createReference({ epoch: 2, lsn: 1, content: 'two' });
    breakDir(mirrorFile);
    assert.throws(() => mirror.accept(ref, 'two'), isCode(FEDERATION_ERRORS.CONFIG));
    assert.deepEqual(mirror.read(), { role: 'mirror', epoch: 1, maxEpoch: 1, lsn: 0 });
  });
});
