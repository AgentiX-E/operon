import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  TRANSPARENCY_SUBTREE_ERRORS,
  isTransparencySubtree,
  verifyTransparencySubtreeConsistency,
} from '../../dist/sandbox/index.js';

const MALFORMED = TRANSPARENCY_SUBTREE_ERRORS.MALFORMED;
const MISMATCH = TRANSPARENCY_SUBTREE_ERRORS.MISMATCH;

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const isCode = (code: string) => (error: unknown): boolean => codeOf(error) === code;

const NODE_PREFIX = Buffer.from([0x01]);
const EMPTY_HASH = createHash('sha256').digest();

function sha256(parts: readonly Buffer[]): Buffer {
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part);
  return digest.digest();
}

function nodeHash(left: Buffer, right: Buffer): Buffer {
  return sha256([NODE_PREFIX, left, right]);
}

function largestPowerOfTwoBelow(value: number): number {
  let power = 1;
  while (power * 2 < value) power *= 2;
  return power;
}

function mthRange(leaves: readonly Buffer[], start: number, end: number): Buffer {
  const count = end - start;
  if (count === 1) return leaves[start]!;
  const split = largestPowerOfTwoBelow(count);
  return nodeHash(
    mthRange(leaves, start, start + split),
    mthRange(leaves, start + split, end),
  );
}

function subtreeSubproof(
  leaves: readonly Buffer[], start: number, end: number, complete: boolean,
): Buffer[] {
  const n = leaves.length;
  if (start === 0 && end === n) return complete ? [] : [mthRange(leaves, 0, n)];
  if (start === end) return [];
  const k = largestPowerOfTwoBelow(n);
  if (end <= k) {
    return [
      ...subtreeSubproof(leaves.slice(0, k), start, end, complete),
      mthRange(leaves, k, n),
    ];
  }
  if (k <= start) {
    return [
      ...subtreeSubproof(leaves.slice(k), start - k, end - k, complete),
      mthRange(leaves, 0, k),
    ];
  }
  return [
    ...subtreeSubproof(leaves.slice(k), 0, end - k, false),
    mthRange(leaves, 0, k),
  ];
}

function subtreeProof(leaves: readonly Buffer[], start: number, end: number): Buffer[] {
  return start === end ? [] : subtreeSubproof(leaves, start, end, true);
}

function leavesOf(count: number): Buffer[] {
  const leaves: Buffer[] = [];
  for (let index = 0; index < count; index += 1) {
    leaves.push(createHash('sha256').update(`operon.subtree.leaf/${index}`).digest());
  }
  return leaves;
}

function validRanges(n: number): Array<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  for (let start = 0; start <= n; start += 1) {
    for (let end = start; end <= n; end += 1) {
      if (isTransparencySubtree(start, end)) ranges.push([start, end]);
    }
  }
  return ranges;
}

function fixture(leaves: readonly Buffer[], start: number, end: number): {
  readonly start: number;
  readonly end: number;
  readonly treeSize: number;
  readonly subtreeHash: string;
  readonly rootHash: string;
  readonly path: string[];
} {
  const n = leaves.length;
  const subtreeHash = start === end
    ? EMPTY_HASH.toString('hex')
    : mthRange(leaves, start, end).toString('hex');
  return {
    start,
    end,
    treeSize: n,
    subtreeHash,
    rootHash: mthRange(leaves, 0, n).toString('hex'),
    path: subtreeProof(leaves, start, end).map((node) => node.toString('hex')),
  };
}

test('verifies subtree consistency proofs for every valid subtree of small and skewed trees', () => {
  for (let n = 1; n <= 12; n += 1) {
    const leaves = leavesOf(n);
    for (const [start, end] of validRanges(n)) {
      verifyTransparencySubtreeConsistency(fixture(leaves, start, end));
    }
  }
  const skewed = leavesOf(33);
  for (const [start, end] of [
    [0, 33], [0, 1], [0, 16], [0, 24], [0, 32], [1, 2], [2, 4], [12, 16],
    [16, 20], [16, 32], [20, 24], [30, 32], [31, 32], [32, 33], [17, 17], [0, 0],
  ] as Array<readonly [number, number]>) {
    assert.equal(isTransparencySubtree(start, end), true, `[${start}, ${end})`);
    verifyTransparencySubtreeConsistency(fixture(skewed, start, end));
  }
  // A binary-size tree of 64 leaves exercises deep proof paths and the full range.
  const deep = leavesOf(64);
  for (const [start, end] of [
    [0, 64], [0, 32], [32, 64], [32, 48], [48, 56], [56, 60], [60, 62], [62, 64],
    [0, 63], [28, 32], [40, 48], [0, 1], [63, 64],
  ] as Array<readonly [number, number]>) {
    verifyTransparencySubtreeConsistency(fixture(deep, start, end));
  }
  // An empty tree only admits the empty subtree.
  verifyTransparencySubtreeConsistency({
    start: 0, end: 0, treeSize: 0,
    subtreeHash: EMPTY_HASH.toString('hex'),
    rootHash: EMPTY_HASH.toString('hex'),
    path: [],
  });
  assert.ok(EMPTY_HASH.length === 32);
});

test('isTransparencySubtree enforces the alignment rule and safe integer bounds', () => {
  assert.equal(isTransparencySubtree(0, 0), true);
  assert.equal(isTransparencySubtree(7, 7), true);
  assert.equal(isTransparencySubtree(0, 7), true);
  assert.equal(isTransparencySubtree(4, 8), true);
  assert.equal(isTransparencySubtree(8, 13), true);
  assert.equal(isTransparencySubtree(4, 7), true);
  assert.equal(isTransparencySubtree(1, 2), true);
  assert.equal(isTransparencySubtree(1, 4), false);
  assert.equal(isTransparencySubtree(1, 3), false);
  assert.equal(isTransparencySubtree(2, 7), false);
  assert.equal(isTransparencySubtree(8, 12), true);
  assert.equal(isTransparencySubtree(12, 20), false);
  assert.equal(isTransparencySubtree(5, 4), false);
  assert.equal(isTransparencySubtree(-1, 0), false);
  assert.equal(isTransparencySubtree(0, -1), false);
  assert.equal(isTransparencySubtree(0.5, 1), false);
  assert.equal(isTransparencySubtree(0, 1.5), false);
  assert.equal(isTransparencySubtree(Number.NaN, 1), false);
  assert.equal(isTransparencySubtree(0, Number.POSITIVE_INFINITY), false);
  assert.equal(isTransparencySubtree('0', 1), false);
  assert.equal(isTransparencySubtree(0, '1'), false);
  assert.equal(isTransparencySubtree(0, null), false);
  assert.equal(isTransparencySubtree(undefined, 1), false);
  assert.equal(isTransparencySubtree(0, Number.MAX_SAFE_INTEGER), true);
  assert.equal(isTransparencySubtree(1, Number.MAX_SAFE_INTEGER), false);
  assert.equal(isTransparencySubtree(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), true);
  assert.equal(isTransparencySubtree(0, Number.MAX_SAFE_INTEGER + 1), false);
});

test('rejects malformed subtree consistency proof documents', () => {
  const leaves = leavesOf(9);
  const valid = fixture(leaves, 4, 8);
  assert.throws(() => verifyTransparencySubtreeConsistency(null), isCode(MALFORMED));
  assert.throws(() => verifyTransparencySubtreeConsistency(undefined), isCode(MALFORMED));
  assert.throws(() => verifyTransparencySubtreeConsistency([]), isCode(MALFORMED));
  assert.throws(() => verifyTransparencySubtreeConsistency('proof'), isCode(MALFORMED));
  for (const key of ['start', 'end', 'treeSize', 'subtreeHash', 'rootHash', 'path']) {
    const missing: Record<string, unknown> = { ...valid };
    delete missing[key];
    assert.throws(
      () => verifyTransparencySubtreeConsistency(missing), isCode(MALFORMED), `missing ${key}`,
    );
  }
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...valid, extra: 1 }), isCode(MALFORMED),
  );
  for (const [key, value] of [
    ['start', -1], ['start', 1.5], ['start', '4'], ['start', null], ['start', Number.MAX_SAFE_INTEGER + 1],
    ['end', -1], ['end', 4.5], ['end', '8'], ['end', undefined],
    ['treeSize', -1], ['treeSize', 9.5], ['treeSize', '9'], ['treeSize', []]] as Array<[string, unknown]>) {
    assert.throws(
      () => verifyTransparencySubtreeConsistency({ ...valid, [key]: value }),
      isCode(MALFORMED),
      `${key}=${String(value)}`,
    );
  }
  for (const key of ['subtreeHash', 'rootHash']) {
    for (const value of [null, 1, '', 'ab'.repeat(31), 'AB'.repeat(32), `${'ab'.repeat(32)} `]) {
      assert.throws(
        () => verifyTransparencySubtreeConsistency({ ...valid, [key]: value }),
        isCode(MALFORMED),
        `${key}=${String(value)}`,
      );
    }
  }
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...valid, path: 'nodes' }), isCode(MALFORMED),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...valid, path: new Array(65).fill(valid.path[0]) }),
    isCode(MALFORMED),
  );
  for (const node of [null, 4, '', 'AB'.repeat(32), 'ab'.repeat(31)]) {
    assert.throws(
      () => verifyTransparencySubtreeConsistency({ ...valid, path: [node] }), isCode(MALFORMED),
    );
  }
  // Invalid subtree alignment and ranges beyond the tree are malformed requests.
  const aligned = fixture(leaves, 4, 8);
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...aligned, start: 3, end: 8 }),
    isCode(MALFORMED),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...aligned, start: 6, end: 4 }),
    isCode(MALFORMED),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...aligned, end: 10 }),
    isCode(MALFORMED),
  );
  // A valid subtree that ends beyond a smaller tree is malformed, not a mismatch.
  assert.throws(
    () => verifyTransparencySubtreeConsistency({
      start: 8, end: 10, treeSize: 8,
      subtreeHash: 'ab'.repeat(32), rootHash: 'ab'.repeat(32), path: [],
    }),
    isCode(MALFORMED),
  );
});

test('rejects inconsistent, truncated, extended, and rewritten subtree proofs', () => {
  const leaves = leavesOf(14);
  const valid = fixture(leaves, 8, 13);
  // Sanity: the fixture proof is exactly the four nodes the draft example names.
  assert.equal(valid.path.length, 4);

  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...valid, subtreeHash: '00'.repeat(32) }),
    isCode(MISMATCH),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...valid, rootHash: '00'.repeat(32) }),
    isCode(MISMATCH),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...valid, path: valid.path.slice(0, -1) }),
    isCode(MISMATCH),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...valid, path: valid.path.slice(1) }),
    isCode(MISMATCH),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...valid, path: [] }),
    isCode(MISMATCH),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({
      ...valid, path: [...valid.path, valid.path[0]],
    }),
    isCode(MISMATCH),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({
      ...valid, path: [...valid.path.slice(0, -1), 'ff'.repeat(32)],
    }),
    isCode(MISMATCH),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({
      ...valid, path: [valid.path[1]!, valid.path[0]!, ...valid.path.slice(2)],
    }),
    isCode(MISMATCH),
  );
  // A proof for [8, 13) does not prove another range.
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...valid, end: 12, start: 8 }),
    isCode(MISMATCH),
  );
  // A proof for a subtree in a smaller tree does not bind to a different tree size.
  const grown = fixture(leavesOf(15), 8, 13);
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...grown, treeSize: 14 }),
    isCode(MISMATCH),
  );
  // Full-tree proofs must be empty and bind both hashes to the same root.
  const full = fixture(leaves, 0, 14);
  assert.deepEqual(full.path, []);
  verifyTransparencySubtreeConsistency(full);
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...full, subtreeHash: '11'.repeat(32) }),
    isCode(MISMATCH),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...full, path: ['22'.repeat(32)] }),
    isCode(MISMATCH),
  );
  // Empty subtree rules: empty proof and the empty tree hash, nothing else.
  const empty = fixture(leaves, 5, 5);
  verifyTransparencySubtreeConsistency(empty);
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...empty, subtreeHash: '33'.repeat(32) }),
    isCode(MISMATCH),
  );
  assert.throws(
    () => verifyTransparencySubtreeConsistency({ ...empty, path: ['44'.repeat(32)] }),
    isCode(MISMATCH),
  );
  // A single-leaf subtree proof equals the inclusion path and fails on a wrong leaf.
  const single = fixture(leaves, 5, 6);
  verifyTransparencySubtreeConsistency(single);
  assert.throws(
    () => verifyTransparencySubtreeConsistency({
      ...single, subtreeHash: leaves[6]!.toString('hex'),
    }),
    isCode(MISMATCH),
  );
});
