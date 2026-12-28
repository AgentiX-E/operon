import test from 'node:test';
import assert from 'node:assert/strict';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { ReviewStore } = __agent;
import {
  SKILL_MANIFEST_ERRORS, SKILL_MANIFEST_LIMITS, SKILL_MANIFEST_SCHEMA, SkillManifestError,
  buildSkillManifest, createSkillReview, fileDigest, skillReviewFiles,
  verifySkillManifestDigest, verifySkillManifestFiles,
} from '../../dist/skills/index.js';

const HEX64 = 'a'.repeat(64);
const codeOf = (code: string) => (error: unknown): boolean =>
  error instanceof SkillManifestError && error.code === code;
const input = (error: unknown): boolean => codeOf(SKILL_MANIFEST_ERRORS.INPUT)(error);

test('file digests follow SHA-256 over UTF-8 bytes and manifests sort by path', () => {
  assert.equal(fileDigest(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(fileDigest('hello'), '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  assert.notEqual(fileDigest('héllo'), fileDigest('hello'));

  const forward = buildSkillManifest([
    { path: 'skills/a.md', content: 'alpha' },
    { path: 'skills/b.md', content: 'beta' },
  ]);
  const reversed = buildSkillManifest([
    { path: 'skills/b.md', content: 'beta' },
    { path: 'skills/a.md', content: 'alpha' },
  ]);
  assert.equal(forward.schema, SKILL_MANIFEST_SCHEMA);
  assert.equal(forward.digest, reversed.digest);
  assert.match(forward.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(forward.files, [
    { path: 'skills/a.md', bytes: 5, sha256: fileDigest('alpha') },
    { path: 'skills/b.md', bytes: 4, sha256: fileDigest('beta') },
  ]);
  assert.equal(Object.isFrozen(forward), true);
  assert.equal(Object.isFrozen(forward.files), true);
  assert.equal(Object.isFrozen(forward.files[0]), true);
  assert.equal(verifySkillManifestDigest(forward), true);
  assert.equal(verifySkillManifestFiles(forward, [
    { path: 'skills/b.md', content: 'beta' },
    { path: 'skills/a.md', content: 'alpha' },
  ]), true);
});

test('manifest construction enforces the closed shape, path rules and byte limits', () => {
  assert.throws(() => buildSkillManifest(null), input);
  assert.throws(() => buildSkillManifest('files'), input);
  assert.throws(() => buildSkillManifest([]), input);
  assert.throws(() => buildSkillManifest(Array.from({ length: 129 }, (_, index) => ({
    path: `f${index}`, content: '',
  }))), input);
  for (const item of [null, [], 'x', { path: 'a' }, { path: 'a', content: 7 },
    { path: 'a', content: 'x', extra: true }]) {
    assert.throws(() => buildSkillManifest([item]), input, JSON.stringify(item));
  }
  const badPaths: unknown[] = ['', 'a'.repeat(257), '/a', 'a/', 'a\\b', 'a\u0001b', 'a\u007fb',
    'a//b', 'a/./b', 'a/../b', '../a', '..', '.', 7, null];
  for (const path of badPaths) {
    assert.throws(() => buildSkillManifest([{ path, content: 'x' }]), input, JSON.stringify(path));
  }
  assert.throws(() => buildSkillManifest([{ path: 'a', content: 'x' }, { path: 'a', content: 'y' }]), input);
  assert.throws(() => buildSkillManifest([{
    path: 'big', content: 'x'.repeat(SKILL_MANIFEST_LIMITS.contentBytes + 1),
  }]), input);
  const chunk = 'x'.repeat(900000);
  assert.throws(() => buildSkillManifest([0, 1, 2, 3, 4].map((index) => ({
    path: `chunk-${index}`, content: chunk,
  }))), input);

  const exact = buildSkillManifest([{ path: 'one', content: 'x'.repeat(SKILL_MANIFEST_LIMITS.contentBytes) }]);
  assert.equal(exact.files[0]!.bytes, SKILL_MANIFEST_LIMITS.contentBytes);
  const many = buildSkillManifest(Array.from({ length: 128 }, (_, index) => ({
    path: `f${index}`, content: '',
  })));
  assert.equal(many.files.length, 128);
});

test('manifest digest verification refuses any shape drift or tampering', () => {
  const manifest = buildSkillManifest([{ path: 'a.md', content: 'alpha' }]);
  const valid = manifest as unknown as Record<string, unknown>;
  assert.equal(verifySkillManifestDigest(null), false);
  assert.equal(verifySkillManifestDigest('manifest'), false);
  assert.equal(verifySkillManifestDigest([]), false);
  assert.equal(verifySkillManifestDigest({ ...valid, extra: 1 }), false);
  assert.equal(verifySkillManifestDigest({ digest: valid.digest, files: valid.files }), false);
  assert.equal(verifySkillManifestDigest({ aaa: 1, files: valid.files, schema: SKILL_MANIFEST_SCHEMA }), false);
  assert.equal(verifySkillManifestDigest({ digest: valid.digest, aaa: 1, schema: SKILL_MANIFEST_SCHEMA }), false);
  assert.equal(verifySkillManifestDigest({ digest: valid.digest, files: valid.files, aaa: 1 }), false);
  assert.equal(verifySkillManifestDigest({ ...valid, schema: 'operon.skills.manifest/2' }), false);
  assert.equal(verifySkillManifestDigest({ ...valid, digest: 7 }), false);
  assert.equal(verifySkillManifestDigest({ ...valid, digest: HEX64.toUpperCase() }), false);
  assert.equal(verifySkillManifestDigest({ ...valid, files: 'files' }), false);
  assert.equal(verifySkillManifestDigest({ ...valid, files: [] }), false);
  assert.equal(verifySkillManifestDigest({
    ...valid,
    files: Array.from({ length: 129 }, (_, index) => ({ path: `f${index}`, bytes: 0, sha256: HEX64 })),
  }), false);
  const entry = { path: 'a.md', bytes: 5, sha256: HEX64 };
  const entryCases: unknown[] = [
    null, [], 'entry', { bytes: 5, path: 'a.md' },
    { bytes: 5, patx: 'a.md', sha256: HEX64 },
    { bytes: 5, path: 'a.md', sha25x: HEX64 },
    { bytes: 5, paths: 'a.md', sha256: HEX64 },
    { ...entry, path: '../escape' },
    { ...entry, bytes: '5' },
    { ...entry, bytes: 5.5 },
    { ...entry, bytes: -1 },
    { ...entry, sha256: 'not-hex' },
    { ...entry, sha256: 5 },
  ];
  for (const bad of entryCases) {
    assert.equal(verifySkillManifestDigest({ ...valid, files: [bad] }), false, JSON.stringify(bad));
  }
  const flipped = `${manifest.digest[0] === 'a' ? 'b' : 'a'}${manifest.digest.slice(1)}`;
  assert.equal(verifySkillManifestDigest({ ...valid, digest: flipped }), false);
  assert.equal(verifySkillManifestDigest({ ...valid, files: [entry] }), false);
});

test('verifySkillManifestFiles binds the exact file set and fails closed', () => {
  const files = [{ path: 'a.md', content: 'alpha' }, { path: 'b.md', content: 'beta' }];
  const manifest = buildSkillManifest(files);
  assert.equal(verifySkillManifestFiles(manifest, files), true);
  assert.equal(verifySkillManifestFiles(manifest, [{ path: 'b.md', content: 'beta' }, { path: 'a.md', content: 'alpha' }]), true);
  assert.equal(verifySkillManifestFiles(manifest, [{ path: 'a.md', content: 'alpha' }, { path: 'b.md', content: 'BETA' }]), false);
  assert.equal(verifySkillManifestFiles(manifest, [{ path: 'a.md', content: 'alpha' }]), false);
  assert.equal(verifySkillManifestFiles(manifest, [...files, { path: 'c.md', content: '' }]), false);
  assert.equal(verifySkillManifestFiles(null, files), false);
  assert.equal(verifySkillManifestFiles(manifest, null), false);
  assert.equal(verifySkillManifestFiles(manifest, []), false);
  assert.equal(verifySkillManifestFiles(manifest, [{ path: '../x', content: 'x' }]), false);
});

test('a skill review submission pins its review files with a per-file manifest', () => {
  const skill = {
    path: ['refund', 'policy'],
    name: 'refund.policy',
    steps: [
      { op: 'fetch', tool: 'orders.get' },
      { op: 'verify', guard: 'amount <= limit' },
      { op: 'post', tool: 'refunds.create' },
    ],
  };
  const files = skillReviewFiles(skill);
  const review = createSkillReview({ store: new ReviewStore() });
  const opened = review.submit(skill, { revision: 'r1', author: 'alice' });
  assert.deepEqual(opened.manifest, buildSkillManifest(files));
  assert.equal(Object.isFrozen(opened.manifest), true);
  assert.equal(opened.manifest.files.length, 1);
  assert.equal(opened.manifest.files[0]!.sha256, fileDigest(files[0]!.content));
  assert.equal(verifySkillManifestFiles(opened.manifest, files), true);
  assert.equal(verifySkillManifestFiles(opened.manifest, [{ path: files[0]!.path, content: 'changed' }]), false);
});
