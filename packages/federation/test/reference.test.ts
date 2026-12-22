import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEDERATION_ERRORS, assertParity, createReference, decisionDigest, verifyReference,
} from '../dist/index.js';
import type { ReferenceInput } from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null | undefined)?.code;
const isCode = (code: string) => (err: unknown) => codeOf(err) === code;

test('a reference is a frozen immutable value with a content and field digest', () => {
  const ref = createReference({ epoch: 1, lsn: 3, content: { b: 1, a: [2, 3] } });
  assert.equal(Object.isFrozen(ref), true);
  assert.deepEqual(Object.keys(ref).sort(), ['contentDigest', 'digest', 'epoch', 'lsn']);
  assert.equal(ref.epoch, 1);
  assert.equal(ref.lsn, 3);
  assert.equal(ref.digest.length, 64);
  const reordered = createReference({ epoch: 1, lsn: 3, content: { a: [2, 3], b: 1 } });
  assert.deepEqual(reordered, ref);
  assert.notEqual(createReference({ epoch: 2, lsn: 3, content: { a: [2, 3], b: 1 } }).digest, ref.digest);
  assert.notEqual(createReference({ epoch: 1, lsn: 4, content: { a: [2, 3], b: 1 } }).digest, ref.digest);
  assert.equal(createReference({ epoch: 1, lsn: 1, content: null }).contentDigest.length, 64);
});

test('malformed reference inputs are refused with one named code', () => {
  const bad = [
    null,
    [],
    { epoch: 0, lsn: 1, content: 1 },
    { epoch: 1.5, lsn: 1, content: 1 },
    { epoch: '1', lsn: 1, content: 1 },
    { epoch: 1, lsn: 0, content: 1 },
    { epoch: 1, lsn: 1.2, content: 1 },
    { epoch: 1, lsn: 1 },
  ];
  for (const input of bad) {
    assert.throws(() => createReference(asValue<ReferenceInput>(input)), isCode(FEDERATION_ERRORS.REFERENCE_INVALID));
  }
});

test('verifyReference accepts only a complete well-formed reference with an honest digest', () => {
  const ref = createReference({ epoch: 2, lsn: 5, content: 'payload' });
  const verified = verifyReference(ref);
  assert.deepEqual(verified, ref);
  assert.equal(Object.isFrozen(verified), true);

  const invalid = [
    null,
    ['x'],
    { epoch: 2, lsn: 5, contentDigest: ref.contentDigest, digest: ref.digest, extra: true },
    { epoch: 2, lsn: 5, contentDigest: ref.contentDigest },
    { epoch: 0, lsn: 5, contentDigest: ref.contentDigest, digest: ref.digest },
    { epoch: 2, lsn: 5.5, contentDigest: ref.contentDigest, digest: ref.digest },
    { epoch: 2, lsn: 5, contentDigest: 'zz', digest: ref.digest },
    { epoch: 2, lsn: 5, contentDigest: ref.contentDigest, digest: 7 },
    { epoch: 2, lsn: 6, contentDigest: ref.contentDigest, digest: ref.digest },
  ];
  for (const candidate of invalid) {
    assert.throws(() => verifyReference(candidate), isCode(FEDERATION_ERRORS.REFERENCE_INVALID));
  }
});

test('decision digests are canonical and parity refusals name both sides', () => {
  const left = { decision: 'allow', branches: [{ id: 'b', weight: 1 }, { id: 'a', weight: 2 }] };
  const right = { branches: [{ id: 'b', weight: 1 }, { id: 'a', weight: 2 }], decision: 'allow' };
  assert.equal(decisionDigest(left), decisionDigest(right));
  const parity = assertParity(left, right);
  assert.equal(parity.agree, true);
  assert.equal(parity.left, parity.right);

  assert.throws(
    () => assertParity(left, { ...right, decision: 'deny' }),
    (err: unknown) => {
      const failure = err as { code?: unknown; details?: { left?: unknown; right?: unknown } };
      return failure.code === FEDERATION_ERRORS.PARITY && failure.details?.left === decisionDigest(left)
        && failure.details?.right !== failure.details?.left;
    },
  );
});
