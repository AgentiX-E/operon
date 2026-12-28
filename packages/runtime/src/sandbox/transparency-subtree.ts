// Merkle subtree validity and subtree consistency proofs.
//
// draft-ietf-plants-merkle-tree-certs-07 section 4.1 defines a subtree
// [start, end) of an n-leaf Merkle tree as the Merkle tree over the leaf
// range D[start:end), where start is a multiple of BIT_CEIL(end - start).
// Section 4.4 defines the subtree consistency proof: a short list of sibling
// hashes that lets a verifier holding only the subtree hash and the root hash
// rebuild both, proving that the subtree leaves are exactly the leaves of the
// full tree at that range. This module evaluates the section 4.4.3
// verification algorithm over public hex digests; it never trusts the server
// or proof producer for tree size, range, or hash values.

import { createHash } from 'node:crypto';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';

export const TRANSPARENCY_SUBTREE_ERRORS = Object.freeze({
  MALFORMED: SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
  MISMATCH: SANDBOX_ERRORS.APPROVAL_MISMATCH,
});

const HASH_HEX = /^[0-9a-f]{64}$/;
const MAX_PATH_NODES = 64;
const NODE_PREFIX = Buffer.from([0x01]);
const EMPTY_HASH = createHash('sha256').digest();

export interface TransparencySubtreeConsistencyProof {
  readonly start: number;
  readonly end: number;
  readonly treeSize: number;
  readonly subtreeHash: string;
  readonly rootHash: string;
  readonly path: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_SUBTREE_ERRORS.MALFORMED, message);

const mismatch = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_SUBTREE_ERRORS.MISMATCH, message);

function integerOf(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw bad(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function hashOf(value: unknown, label: string): Buffer {
  if (typeof value !== 'string' || !HASH_HEX.test(value)) {
    throw bad(`${label} must be a lowercase 64-character SHA-256 hex digest`);
  }
  return Buffer.from(value, 'hex');
}

function pathOf(value: unknown, label: string): Buffer[] {
  if (!Array.isArray(value) || value.length > MAX_PATH_NODES) {
    throw bad(`${label} must be an array of at most ${MAX_PATH_NODES} hashes`);
  }
  const nodes: Buffer[] = [];
  for (const node of value) nodes.push(hashOf(node, `${label} node`));
  return nodes;
}

function nodeHash(left: Buffer, right: Buffer): Buffer {
  return createHash('sha256').update(NODE_PREFIX).update(left).update(right).digest();
}

function bitCeilOf(size: number): number {
  let power = 1;
  while (power < size) power *= 2;
  return power;
}

/** Whether [start, end) is a valid Merkle subtree per draft-ietf-plants-merkle-tree-certs-07. */
export function isTransparencySubtree(start: unknown, end: unknown): boolean {
  if (typeof start !== 'number' || typeof end !== 'number') return false;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  if (start < 0 || start > end) return false;
  return start % bitCeilOf(end - start) === 0;
}

/**
 * Verify a subtree consistency proof per draft-ietf-plants-merkle-tree-certs-07
 * section 4.4.3. Throws `E_EGRESS_BAD_REQUEST` when the proof document or the
 * subtree range is malformed, and `E_APPROVAL_MISMATCH` when the proof does not
 * rebuild both the subtree hash and the root hash.
 */
export function verifyTransparencySubtreeConsistency(proof: unknown): void {
  if (!isRecord(proof)) throw bad('transparency subtree consistency proof must be an object');
  const keys = ['start', 'end', 'treeSize', 'subtreeHash', 'rootHash', 'path'];
  for (const key of Object.keys(proof)) {
    if (!keys.includes(key)) throw bad(`transparency subtree consistency proof does not accept ${key}`);
  }
  for (const key of keys) {
    if (!Object.hasOwn(proof, key)) {
      throw bad(`transparency subtree consistency proof needs ${key}`);
    }
  }
  const start = integerOf(proof.start, 'transparency subtree consistency proof start');
  const end = integerOf(proof.end, 'transparency subtree consistency proof end');
  const treeSize = integerOf(proof.treeSize, 'transparency subtree consistency proof treeSize');
  const subtreeHash = hashOf(proof.subtreeHash, 'transparency subtree consistency proof subtreeHash');
  const rootHash = hashOf(proof.rootHash, 'transparency subtree consistency proof rootHash');
  const path = pathOf(proof.path, 'transparency subtree consistency proof path');
  if (!isTransparencySubtree(start, end)) {
    throw bad('transparency subtree consistency proof range is not a valid subtree');
  }
  if (end > treeSize) {
    throw bad('transparency subtree consistency proof end must not exceed treeSize');
  }
  if (start === end) {
    if (path.length !== 0 || !subtreeHash.equals(EMPTY_HASH)) {
      throw mismatch('empty subtree consistency proof must be empty with the empty tree hash');
    }
    return;
  }
  // Section 4.4.3 steps 3-9.
  let fn = start;
  let sn = end - 1;
  let tn = treeSize - 1;
  if (sn === tn) {
    while (fn !== sn) {
      fn = Math.floor(fn / 2);
      sn = Math.floor(sn / 2);
      tn = Math.floor(tn / 2);
    }
  } else {
    // Step 5: shift until fn equals sn or LSB(sn) is clear.
    while (fn !== sn && sn % 2 === 1) {
      fn = Math.floor(fn / 2);
      sn = Math.floor(sn / 2);
      tn = Math.floor(tn / 2);
    }
  }
  let firstHash: Buffer;
  let rootCandidate: Buffer;
  let remaining: readonly Buffer[];
  if (fn === sn) {
    firstHash = subtreeHash;
    rootCandidate = subtreeHash;
    remaining = path;
  } else {
    if (path.length === 0) {
      throw mismatch('transparency subtree consistency proof is too short');
    }
    firstHash = path[0]!;
    rootCandidate = path[0]!;
    remaining = path.slice(1);
  }
  for (const node of remaining) {
    if (tn === 0) {
      throw mismatch('transparency subtree consistency proof is longer than the tree');
    }
    if (sn % 2 === 1 || sn === tn) {
      if (fn < sn) firstHash = nodeHash(node, firstHash);
      rootCandidate = nodeHash(node, rootCandidate);
      while (sn % 2 === 0) {
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
        tn = Math.floor(tn / 2);
      }
    } else {
      rootCandidate = nodeHash(rootCandidate, node);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
    tn = Math.floor(tn / 2);
  }
  if (tn !== 0) {
    throw mismatch('transparency subtree consistency proof is too short');
  }
  if (!firstHash.equals(subtreeHash)) {
    throw mismatch('transparency subtree consistency proof does not reconstruct the subtree hash');
  }
  if (!rootCandidate.equals(rootHash)) {
    throw mismatch('transparency subtree consistency proof does not reconstruct the root hash');
  }
}
