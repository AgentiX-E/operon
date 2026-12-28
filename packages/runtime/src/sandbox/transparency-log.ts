// Append-only transparency log with RFC 6962 / RFC 9162 Merkle proofs.
//
// A signed audit receipt proves one decision; it does not prove that a log
// operator showed every observer the same history. This module anchors
// records in a Merkle hash tree whose leaves are domain-separated entries
// (0x00 prefix) and whose internal nodes are domain-separated pairs (0x01
// prefix), publishes Ed25519-signed checkpoints (signed tree heads), and
// produces the minimal inclusion path and consistency proof. The state lives
// behind the same consensus decision-log port the spend ledger uses, so every
// replica reads and compares-and-sets through one ordered log; no replica can
// fork the tree or hide an append from another state domain.
//
// Verifiers are pure and receive only public data: a checkpoint, a leaf hash,
// proof nodes, and the trusted log keys. They never trust a server's claims
// about tree size or history.

import {
  createHash, createPrivateKey, createPublicKey, sign as signBytes, verify as verifyBytes,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { ConsensusDecisionLog } from './consensus-spend.js';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { canonical, hash } from './hash.js';

export const TRANSPARENCY_LOG_SCHEMA_VERSION = 1;
export const TRANSPARENCY_LOG_DEFAULTS = Object.freeze({
  key: 'operon.sandbox.transparency-log/v1',
  maxAttempts: 8,
  maxEntries: 4096,
  maxEntryBytes: 65_536,
});
export const TRANSPARENCY_LOG_MAX_ATTEMPTS = 64;
export const TRANSPARENCY_LOG_ERRORS = Object.freeze({
  MALFORMED: SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
  FORGED: SANDBOX_ERRORS.APPROVAL_FORGED,
  MISMATCH: SANDBOX_ERRORS.APPROVAL_MISMATCH,
  FULL: 'E_TRANSPARENCY_LOG_FULL',
  CONTENDED: 'E_SANDBOX_CONSENSUS_CONTENDED',
});

const CHECKPOINT_DOMAIN = 'operon.transparency.checkpoint/v1\n';
const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);
const LOG_ID = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
const KEY_ID = LOG_ID;
const KIND = /^[a-z][a-z0-9_.:-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{16,512}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_TIME_MS = 8_640_000_000_000_000;
const MAX_PROOF_NODES = 64;
const MAX_JSON_DEPTH = 64;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

export interface TransparencyLogEntryInput {
  readonly kind: string;
  readonly payload: unknown;
}

export interface TransparencyLogEntry {
  readonly kind: string;
  readonly payload: unknown;
  readonly recordedAt: string;
}

export interface TransparencyLogState {
  readonly schemaVersion: typeof TRANSPARENCY_LOG_SCHEMA_VERSION;
  readonly entries: readonly TransparencyLogEntry[];
}

export interface TransparencyLogCheckpoint {
  readonly logId: string;
  readonly treeSize: number;
  readonly rootHash: string;
  readonly issuedAt: string;
}

export interface SignedTransparencyCheckpoint extends TransparencyLogCheckpoint {
  readonly keyId: string;
  readonly signature: string;
}

export interface TransparencyAppendResult {
  readonly index: number;
  readonly treeSize: number;
  readonly leafHash: string;
  readonly rootHash: string;
  readonly checkpoint: SignedTransparencyCheckpoint;
}

export interface TransparencyLogLeaf {
  readonly index: number;
  readonly entry: TransparencyLogEntry;
  readonly leafHash: string;
}

export interface TransparencyInclusionProof {
  readonly index: number;
  readonly treeSize: number;
  readonly leafHash: string;
  readonly rootHash: string;
  readonly path: readonly string[];
}

export interface TransparencyConsistencyProof {
  readonly first: number;
  readonly second: number;
  readonly firstRootHash: string;
  readonly secondRootHash: string;
  readonly path: readonly string[];
}

/**
 * A checkpoint signer. The private key never leaves the implementation of
 * `sign`; `createTransparencySigner` produces an Ed25519 signer over a
 * PEM-encoded PKCS#8 key, while tests and hosts may inject any implementation.
 */
export interface TransparencySigner {
  readonly logId: string;
  readonly keyId: string;
  sign(input: string): string;
}

export interface Ed25519TransparencySignerOptions {
  readonly logId: string;
  readonly keyId: string;
  readonly privateKey: string;
}

export interface TransparencyVerifierOptions {
  readonly logId: string;
  readonly trustedKeys: Readonly<Record<string, string>>;
}

export interface TransparencyVerifier {
  readonly logId: string;
  verify(signed: unknown): TransparencyLogCheckpoint;
}

export interface TransparencyLogOptions {
  readonly log: ConsensusDecisionLog;
  readonly signer: TransparencySigner;
  readonly key?: string;
  readonly maxAttempts?: number;
  readonly maxEntries?: number;
  readonly maxEntryBytes?: number;
  readonly now?: () => number;
}

export interface TransparencyLog {
  append(input: TransparencyLogEntryInput): Promise<TransparencyAppendResult>;
  leaf(index: number): Promise<TransparencyLogLeaf | null>;
  inclusionProof(index: number, treeSize?: number): Promise<TransparencyInclusionProof>;
  consistencyProof(first: number, second: number): Promise<TransparencyConsistencyProof>;
  checkpoint(): Promise<SignedTransparencyCheckpoint>;
  digest(): Promise<string>;
}

interface ParsedInclusionProof {
  readonly index: number;
  readonly treeSize: number;
  readonly leafHash: Buffer;
  readonly rootHash: Buffer;
  readonly path: readonly Buffer[];
}

interface ParsedConsistencyProof {
  readonly first: number;
  readonly second: number;
  readonly firstRootHash: Buffer;
  readonly secondRootHash: Buffer;
  readonly path: readonly Buffer[];
}

type HashedEntry = TransparencyLogEntry;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_LOG_ERRORS.MALFORMED, message);

const forged = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_LOG_ERRORS.FORGED, message);

const mismatch = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_LOG_ERRORS.MISMATCH, message);

function closedRecord(
  value: unknown, keys: readonly string[], label: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw bad(`${label} must be an object`);
  if (Object.keys(value).length !== keys.length) {
    throw bad(`${label} must carry exactly ${keys.join(', ')}`);
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) throw bad(`${label} needs ${key}`);
  }
  return value;
}

function idOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || !KEY_ID.test(value)) {
    throw bad(`${label} must match ${KEY_ID.source}`);
  }
  return value;
}

function kindOf(value: unknown): string {
  if (typeof value !== 'string' || !KIND.test(value)) {
    throw bad(`transparency log kind must match ${KIND.source}`);
  }
  return value;
}

function hexOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || !HASH.test(value)) {
    throw bad(`${label} must be a lowercase 64-character SHA-256 hex digest`);
  }
  return value;
}

function hexBufferOf(value: unknown, label: string): Buffer {
  return Buffer.from(hexOf(value, label), 'hex');
}

function integerOf(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw bad(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function isoOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) {
    throw bad(`${label} must be a canonical ISO-8601 UTC timestamp`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw bad(`${label} must be a canonical ISO-8601 UTC timestamp`);
  if (new Date(parsed).toISOString() !== value) {
    throw bad(`${label} must be a canonical ISO-8601 UTC timestamp`);
  }
  return value;
}

function timeOf(value: unknown, label: string): string {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_TIME_MS) {
    throw bad(`${label} must return an epoch millisecond within the Date range`);
  }
  return new Date(value).toISOString();
}

function checkJsonValue(value: unknown, depth: number): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw bad('transparency log payload numbers must be finite');
    return;
  }
  if (depth >= MAX_JSON_DEPTH) throw bad('transparency log payload is nested too deeply');
  if (Array.isArray(value)) {
    for (const item of value) checkJsonValue(item, depth + 1);
    return;
  }
  if (!isRecord(value)) throw bad('transparency log payload must be JSON data');
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw bad('transparency log payload objects must be plain objects');
  }
  for (const key of Object.keys(value)) checkJsonValue(value[key], depth + 1);
}

function entryOf(value: unknown, maxEntryBytes: number | null, label: string): TransparencyLogEntry {
  const record = closedRecord(value, ['kind', 'payload', 'recordedAt'], label);
  const kind = kindOf(record.kind);
  const recordedAt = isoOf(record.recordedAt, `${label} recordedAt`);
  checkJsonValue(record.payload, 0);
  const encoded = canonical({ kind, payload: record.payload, recordedAt });
  if (maxEntryBytes !== null && Buffer.byteLength(encoded, 'utf8') > maxEntryBytes) {
    throw bad(`${label} exceeds ${maxEntryBytes} canonical bytes`);
  }
  // Parse the canonical encoding back so the stored entry is a detached plain
  // JSON value: mutating an input payload after append cannot alter the tree.
  const stored = JSON.parse(encoded) as TransparencyLogEntry;
  return { kind: stored.kind, payload: stored.payload, recordedAt: stored.recordedAt };
}

function entryInputOf(value: unknown): TransparencyLogEntryInput {
  const record = closedRecord(value, ['kind', 'payload'], 'transparency log entry input');
  const kind = kindOf(record.kind);
  checkJsonValue(record.payload, 0);
  return { kind, payload: record.payload };
}

function entryInputValue(entry: TransparencyLogEntry): unknown {
  return { kind: entry.kind, payload: entry.payload, recordedAt: entry.recordedAt };
}

function parseState(
  value: unknown, maxEntries: number, maxEntryBytes: number,
): TransparencyLogState {
  const record = closedRecord(value, ['schemaVersion', 'entries'], 'transparency log state');
  if (record.schemaVersion !== TRANSPARENCY_LOG_SCHEMA_VERSION) {
    throw bad('transparency log state schemaVersion must be 1');
  }
  if (!Array.isArray(record.entries)) throw bad('transparency log state entries must be an array');
  if (record.entries.length > maxEntries) {
    throw bad(`transparency log state holds more than ${maxEntries} entries`);
  }
  const entries: TransparencyLogEntry[] = [];
  for (const raw of record.entries) {
    entries.push(entryOf(raw, maxEntryBytes, 'transparency log stored entry'));
  }
  return { schemaVersion: TRANSPARENCY_LOG_SCHEMA_VERSION, entries };
}

function logOf(value: unknown): ConsensusDecisionLog {
  if (
    !isRecord(value) || typeof value.read !== 'function' || typeof value.compareAndSet !== 'function'
  ) {
    throw bad('transparency log consensus port must expose read and compareAndSet');
  }
  return value as unknown as ConsensusDecisionLog;
}

function signerOf(value: unknown): TransparencySigner {
  const record = closedRecord(value, ['logId', 'keyId', 'sign'], 'transparency signer');
  idOf(record.logId, 'transparency signer logId');
  idOf(record.keyId, 'transparency signer keyId');
  if (typeof record.sign !== 'function') {
    throw bad('transparency signer must expose sign()');
  }
  return record as unknown as TransparencySigner;
}

function integerOption(value: unknown, fallback: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw bad(`transparency log ${name} must be an integer between 1 and ${max}`);
  }
  return value;
}

function optionKeysOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw bad('transparency log options must be an object');
  const allowed = new Set([
    'log', 'signer', 'key', 'maxAttempts', 'maxEntries', 'maxEntryBytes', 'now',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw bad(`transparency log options do not accept ${key}`);
  }
  return value;
}

function pathHashesOf(value: unknown, label: string): Buffer[] {
  if (!Array.isArray(value)) throw bad(`${label} must be an array`);
  if (value.length > MAX_PROOF_NODES) {
    throw bad(`${label} must carry at most ${MAX_PROOF_NODES} nodes`);
  }
  const nodes: Buffer[] = [];
  for (const node of value) nodes.push(hexBufferOf(node, `${label} node`));
  return nodes;
}

function parseInclusionProof(value: unknown): ParsedInclusionProof {
  const record = closedRecord(
    value, ['index', 'treeSize', 'leafHash', 'rootHash', 'path'], 'transparency inclusion proof',
  );
  const index = integerOf(record.index, 0, MAX_SAFE, 'transparency inclusion proof index');
  const treeSize = integerOf(record.treeSize, 1, MAX_SAFE, 'transparency inclusion proof treeSize');
  if (index >= treeSize) throw bad('transparency inclusion proof index must be below treeSize');
  return {
    index,
    treeSize,
    leafHash: hexBufferOf(record.leafHash, 'transparency inclusion proof leafHash'),
    rootHash: hexBufferOf(record.rootHash, 'transparency inclusion proof rootHash'),
    path: pathHashesOf(record.path, 'transparency inclusion proof path'),
  };
}

function parseConsistencyProof(value: unknown): ParsedConsistencyProof {
  const record = closedRecord(
    value,
    ['first', 'second', 'firstRootHash', 'secondRootHash', 'path'],
    'transparency consistency proof',
  );
  const first = integerOf(record.first, 1, MAX_SAFE, 'transparency consistency proof first');
  const second = integerOf(record.second, 1, MAX_SAFE, 'transparency consistency proof second');
  if (first > second) throw bad('transparency consistency proof first must not exceed second');
  return {
    first,
    second,
    firstRootHash: hexBufferOf(record.firstRootHash, 'transparency consistency proof firstRootHash'),
    secondRootHash: hexBufferOf(record.secondRootHash, 'transparency consistency proof secondRootHash'),
    path: pathHashesOf(record.path, 'transparency consistency proof path'),
  };
}

function checkpointOf(value: unknown): TransparencyLogCheckpoint {
  const record = closedRecord(
    value, ['logId', 'treeSize', 'rootHash', 'issuedAt'], 'transparency checkpoint',
  );
  return {
    logId: idOf(record.logId, 'transparency checkpoint logId'),
    treeSize: integerOf(record.treeSize, 0, MAX_SAFE, 'transparency checkpoint treeSize'),
    rootHash: hexOf(record.rootHash, 'transparency checkpoint rootHash'),
    issuedAt: isoOf(record.issuedAt, 'transparency checkpoint issuedAt'),
  };
}

function sha256(parts: readonly Buffer[]): Buffer {
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part);
  return digest.digest();
}

function leafHashBuffer(entry: HashedEntry): Buffer {
  return sha256([LEAF_PREFIX, Buffer.from(canonical(entryInputValue(entry)), 'utf8')]);
}

function leafHashesOf(entries: readonly HashedEntry[]): Buffer[] {
  return entries.map((entry) => leafHashBuffer(entry));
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
  return sha256([
    NODE_PREFIX,
    mthRange(leaves, start, start + split),
    mthRange(leaves, start + split, end),
  ]);
}

function rootOf(leaves: readonly Buffer[]): Buffer {
  return leaves.length === 0 ? sha256([]) : mthRange(leaves, 0, leaves.length);
}

function inclusionPathOf(
  leaves: readonly Buffer[], index: number, start: number, end: number,
): Buffer[] {
  const count = end - start;
  if (count === 1) return [];
  const split = largestPowerOfTwoBelow(count);
  if (index < start + split) {
    return [
      ...inclusionPathOf(leaves, index, start, start + split),
      mthRange(leaves, start + split, end),
    ];
  }
  return [
    ...inclusionPathOf(leaves, index, start + split, end),
    mthRange(leaves, start, start + split),
  ];
}

function subproofOf(
  leaves: readonly Buffer[], start: number, size: number, prefix: number, complete: boolean,
): Buffer[] {
  if (prefix === size) {
    return complete ? [] : [mthRange(leaves, start, start + size)];
  }
  const split = largestPowerOfTwoBelow(size);
  if (prefix <= split) {
    return [
      ...subproofOf(leaves, start, split, prefix, complete),
      mthRange(leaves, start + split, start + size),
    ];
  }
  return [
    ...subproofOf(leaves, start + split, size - split, prefix - split, false),
    mthRange(leaves, start, start + split),
  ];
}

function isPowerOfTwo(value: number): boolean {
  let power = 1;
  while (power < value) power *= 2;
  return power === value;
}

function nodeHash(left: Buffer, right: Buffer): Buffer {
  return sha256([NODE_PREFIX, left, right]);
}

/** Hash one canonical log entry into its Merkle leaf hash (hex). */
export function transparencyLeafHash(entry: unknown): string {
  return leafHashBuffer(entryOf(entry, null, 'transparency log entry')).toString('hex');
}

/** The exact byte string a checkpoint signer signs for one unsigned head. */
export function transparencyCheckpointInput(checkpoint: unknown): string {
  return CHECKPOINT_DOMAIN + canonical(checkpointOf(checkpoint));
}

/** Build an Ed25519 checkpoint signer over a PEM-encoded PKCS#8 private key. */
export function createTransparencySigner(
  options: Ed25519TransparencySignerOptions,
): TransparencySigner {
  const record = closedRecord(
    options, ['logId', 'keyId', 'privateKey'], 'transparency signer options',
  );
  const logId = idOf(record.logId, 'transparency signer logId');
  const keyId = idOf(record.keyId, 'transparency signer keyId');
  if (typeof record.privateKey !== 'string' || record.privateKey.length === 0) {
    throw bad('transparency signer privateKey must be a PEM string');
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(record.privateKey);
  } catch {
    throw bad('transparency signer privateKey is not a valid PEM key');
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw bad('transparency signer privateKey must be an Ed25519 key');
  }
  return Object.freeze({
    logId,
    keyId,
    sign(input: string): string {
      if (typeof input !== 'string' || input.length === 0) {
        throw bad('transparency signer input must be a non-empty string');
      }
      return signBytes(null, Buffer.from(input, 'utf8'), key).toString('base64url');
    },
  });
}

/** Verify signed checkpoints against one log identity and its trusted keys. */
export function createTransparencyVerifier(
  options: TransparencyVerifierOptions,
): TransparencyVerifier {
  const record = closedRecord(options, ['logId', 'trustedKeys'], 'transparency verifier options');
  const logId = idOf(record.logId, 'transparency verifier logId');
  if (!isRecord(record.trustedKeys)) {
    throw bad('transparency verifier trustedKeys must be an object');
  }
  const keys = new Map<string, KeyObject>();
  for (const [keyId, pem] of Object.entries(record.trustedKeys)) {
    idOf(keyId, 'transparency verifier key id');
    if (typeof pem !== 'string' || pem.length === 0) {
      throw bad('transparency verifier trusted keys must be PEM strings');
    }
    let key: KeyObject;
    try {
      key = createPublicKey(pem);
    } catch {
      throw bad('transparency verifier trusted key is not a valid PEM key');
    }
    if (key.asymmetricKeyType !== 'ed25519') {
      throw bad('transparency verifier trusted keys must be Ed25519 keys');
    }
    keys.set(keyId, key);
  }
  return Object.freeze({
    logId,
    verify(signed: unknown): TransparencyLogCheckpoint {
      const record = closedRecord(
        signed,
        ['logId', 'treeSize', 'rootHash', 'issuedAt', 'keyId', 'signature'],
        'signed transparency checkpoint',
      );
      const checkpoint = checkpointOf({
        logId: record.logId,
        treeSize: record.treeSize,
        rootHash: record.rootHash,
        issuedAt: record.issuedAt,
      });
      if (checkpoint.logId !== logId) throw forged('signed checkpoint names another log');
      const keyId = idOf(record.keyId, 'signed transparency checkpoint keyId');
      const key = keys.get(keyId);
      if (key === undefined) throw forged('signed checkpoint names an untrusted key');
      const signature = record.signature;
      if (typeof signature !== 'string' || !SIGNATURE.test(signature)) {
        throw bad('signed checkpoint signature must be base64url');
      }
      const valid = verifyBytes(
        null,
        Buffer.from(transparencyCheckpointInput(checkpoint), 'utf8'),
        key,
        Buffer.from(signature, 'base64url'),
      );
      if (!valid) throw forged('signed checkpoint signature is invalid');
      return checkpoint;
    },
  });
}

/**
 * Verify an inclusion proof against the root hash and tree size it names.
 * Throws `E_EGRESS_BAD_REQUEST` for malformed proofs and
 * `E_APPROVAL_MISMATCH` when the path does not reconstruct the root.
 */
export function verifyTransparencyInclusion(proof: unknown): void {
  const parsed = parseInclusionProof(proof);
  let fn = parsed.index;
  let sn = parsed.treeSize - 1;
  let current = parsed.leafHash;
  for (const sibling of parsed.path) {
    if (sn === 0) throw mismatch('transparency inclusion proof path is longer than the tree');
    if (fn % 2 === 1 || fn === sn) {
      current = nodeHash(sibling, current);
      if (fn % 2 === 0) {
        while (fn % 2 === 0) {
          fn = Math.floor(fn / 2);
          sn = Math.floor(sn / 2);
        }
      }
    } else {
      current = nodeHash(current, sibling);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  if (sn !== 0) throw mismatch('transparency inclusion proof path is too short');
  if (!current.equals(parsed.rootHash)) {
    throw mismatch('transparency inclusion proof does not reconstruct the root hash');
  }
}

/**
 * Verify that the tree named by `second` extends the tree named by `first`
 * without rewriting any leaf. Throws `E_EGRESS_BAD_REQUEST` for malformed
 * proofs and `E_APPROVAL_MISMATCH` when consistency cannot be shown.
 */
export function verifyTransparencyConsistency(proof: unknown): void {
  const parsed = parseConsistencyProof(proof);
  if (parsed.first === parsed.second) {
    if (parsed.path.length !== 0 || !parsed.firstRootHash.equals(parsed.secondRootHash)) {
      throw mismatch('transparency equal-size consistency proof must be empty with one root');
    }
    return;
  }
  if (parsed.path.length === 0) {
    throw mismatch('transparency consistency proof needs nodes for a growing tree');
  }
  const nodes: Buffer[] = parsed.path.slice();
  if (isPowerOfTwo(parsed.first)) nodes.unshift(parsed.firstRootHash);
  let fn = parsed.first - 1;
  let sn = parsed.second - 1;
  while (fn % 2 === 1) {
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  let firstHash = nodes[0]!;
  let secondHash = nodes[0]!;
  for (let index = 1; index < nodes.length; index += 1) {
    const node = nodes[index]!;
    if (sn === 0) throw mismatch('transparency consistency proof path is longer than the tree');
    if (fn % 2 === 1 || fn === sn) {
      firstHash = nodeHash(node, firstHash);
      secondHash = nodeHash(node, secondHash);
      if (fn % 2 === 0) {
        while (fn % 2 === 0) {
          fn = Math.floor(fn / 2);
          sn = Math.floor(sn / 2);
        }
      }
    } else {
      secondHash = nodeHash(secondHash, node);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  if (sn !== 0) throw mismatch('transparency consistency proof path is too short');
  if (!firstHash.equals(parsed.firstRootHash)) {
    throw mismatch('transparency consistency proof does not reconstruct the first root');
  }
  if (!secondHash.equals(parsed.secondRootHash)) {
    throw mismatch('transparency consistency proof does not reconstruct the second root');
  }
}

/**
 * Create a transparency log whose state document lives behind `log`.
 *
 * Every append reads the current state through the consensus port, validates
 * it, appends one detached canonical entry, and orders the new tree with
 * compare-and-set. A lost compare replays the append against the winner, so no
 * entry index or checkpoint signature is ever reported for an unordered write.
 */
export function createTransparencyLog(options: TransparencyLogOptions): TransparencyLog {
  const record = optionKeysOf(options);
  const log = logOf(record.log);
  const signer = signerOf(record.signer);
  const key = record.key === undefined
    ? TRANSPARENCY_LOG_DEFAULTS.key : record.key;
  if (typeof key !== 'string' || key.trim().length === 0 || key.length > 256) {
    throw bad('transparency log key must be a non-empty string of at most 256 characters');
  }
  const maxAttempts = integerOption(
    record.maxAttempts,
    TRANSPARENCY_LOG_DEFAULTS.maxAttempts,
    TRANSPARENCY_LOG_MAX_ATTEMPTS,
    'maxAttempts',
  );
  const maxEntries = integerOption(
    record.maxEntries, TRANSPARENCY_LOG_DEFAULTS.maxEntries, 1_000_000, 'maxEntries',
  );
  const maxEntryBytes = integerOption(
    record.maxEntryBytes, TRANSPARENCY_LOG_DEFAULTS.maxEntryBytes, 1_048_576, 'maxEntryBytes',
  );
  if (record.now !== undefined && typeof record.now !== 'function') {
    throw bad('transparency log now must be a function');
  }
  const clock: () => number = record.now === undefined ? Date.now : record.now as () => number;

  const emptyState = (): TransparencyLogState => ({
    schemaVersion: TRANSPARENCY_LOG_SCHEMA_VERSION, entries: [],
  });

  const current = async (): Promise<{ raw: unknown; state: TransparencyLogState }> => {
    const raw = await log.read<unknown>(key);
    return {
      raw,
      state: raw === undefined ? emptyState() : parseState(raw, maxEntries, maxEntryBytes),
    };
  };

  const signCheckpoint = (
    unsigned: TransparencyLogCheckpoint,
  ): SignedTransparencyCheckpoint => {
    const input = transparencyCheckpointInput(unsigned);
    const signature = signer.sign(input);
    if (typeof signature !== 'string' || !SIGNATURE.test(signature)) {
      throw bad('transparency signer must return a base64url signature');
    }
    return {
      logId: unsigned.logId,
      treeSize: unsigned.treeSize,
      rootHash: unsigned.rootHash,
      issuedAt: unsigned.issuedAt,
      keyId: signer.keyId,
      signature,
    };
  };

  const signedHead = (treeSize: number, rootHash: string, issuedAt: string): SignedTransparencyCheckpoint =>
    signCheckpoint({ logId: signer.logId, treeSize, rootHash, issuedAt });

  return Object.freeze({
    async append(input: TransparencyLogEntryInput): Promise<TransparencyAppendResult> {
      const entryInput = entryInputOf(input);
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const { raw, state } = await current();
        if (state.entries.length >= maxEntries) {
          throw new SandboxError(
            TRANSPARENCY_LOG_ERRORS.FULL,
            `transparency log already holds ${maxEntries} entries`,
          );
        }
        const recordedAt = timeOf(clock(), 'transparency log now');
        const entry = entryOf(
          { kind: entryInput.kind, payload: entryInput.payload, recordedAt },
          maxEntryBytes,
          'transparency log entry',
        );
        const entries = [...state.entries, entry];
        const nextState: TransparencyLogState = {
          schemaVersion: TRANSPARENCY_LOG_SCHEMA_VERSION, entries,
        };
        const outcome = await log.compareAndSet<unknown>(key, raw, nextState);
        if (outcome.applied) {
          const leaves = leafHashesOf(entries);
          const leafHash = leaves[leaves.length - 1]!.toString('hex');
          const rootHash = rootOf(leaves).toString('hex');
          return {
            index: entries.length - 1,
            treeSize: entries.length,
            leafHash,
            rootHash,
            checkpoint: signedHead(entries.length, rootHash, recordedAt),
          };
        }
      }
      throw new SandboxError(
        TRANSPARENCY_LOG_ERRORS.CONTENDED,
        `transparency decision was not ordered after ${maxAttempts} attempts`,
        { key, maxAttempts },
      );
    },

    async leaf(index: number): Promise<TransparencyLogLeaf | null> {
      const position = integerOf(index, 0, MAX_SAFE, 'transparency log leaf index');
      const { state } = await current();
      if (position >= state.entries.length) return null;
      const entry = state.entries[position]!;
      return {
        index: position,
        entry,
        leafHash: leafHashBuffer(entry).toString('hex'),
      };
    },

    async inclusionProof(index: number, treeSize?: number): Promise<TransparencyInclusionProof> {
      const position = integerOf(index, 0, MAX_SAFE, 'transparency log leaf index');
      const { state } = await current();
      const size = treeSize === undefined
        ? state.entries.length
        : integerOf(treeSize, 1, MAX_SAFE, 'transparency log treeSize');
      if (size > state.entries.length) {
        throw bad('transparency log treeSize exceeds the current tree');
      }
      if (position >= size) {
        throw bad('transparency log leaf index must be below the requested treeSize');
      }
      const leaves = leafHashesOf(state.entries.slice(0, size));
      return {
        index: position,
        treeSize: size,
        leafHash: leaves[position]!.toString('hex'),
        rootHash: rootOf(leaves).toString('hex'),
        path: inclusionPathOf(leaves, position, 0, size).map((node) => node.toString('hex')),
      };
    },

    async consistencyProof(first: number, second: number): Promise<TransparencyConsistencyProof> {
      const from = integerOf(first, 1, MAX_SAFE, 'transparency log first');
      const to = integerOf(second, 1, MAX_SAFE, 'transparency log second');
      if (from > to) throw bad('transparency log first must not exceed second');
      const { state } = await current();
      if (to > state.entries.length) {
        throw bad('transparency log second exceeds the current tree');
      }
      const leaves = leafHashesOf(state.entries.slice(0, to));
      const firstRootHash = rootOf(leaves.slice(0, from)).toString('hex');
      const secondRootHash = rootOf(leaves).toString('hex');
      return {
        first: from,
        second: to,
        firstRootHash,
        secondRootHash,
        path: from === to
          ? []
          : subproofOf(leaves, 0, to, from, true).map((node) => node.toString('hex')),
      };
    },

    async checkpoint(): Promise<SignedTransparencyCheckpoint> {
      const { state } = await current();
      const leaves = leafHashesOf(state.entries);
      const rootHash = rootOf(leaves).toString('hex');
      const issuedAt = timeOf(clock(), 'transparency log now');
      return signedHead(state.entries.length, rootHash, issuedAt);
    },

    async digest(): Promise<string> {
      const { state } = await current();
      return hash(state);
    },
  });
}
