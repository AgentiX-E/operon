// C2SP offline-verifiable transparency-log proofs (tlog-proof v1).
//
// A tlog proof, also called a spicy signature, is a detached, self-contained
// proof that one log entry is included in a checkpointed Merkle tree and that
// the checkpoint was cosigned by witnesses strong enough for a trust policy
// (c2sp.org/tlog-policy). It composes the entry index, the RFC 6962 inclusion
// path, optional opaque extra data, and the signed checkpoint verbatim.
//
// Verification is offline: the caller supplies the expected leaf hash and the
// parsed trust policy; this module verifies the checkpoint signatures and
// policy quorum, then binds the leaf hash to the checkpoint root through the
// inclusion path. No network access, log server, or witness is consulted.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { verifyTransparencyInclusion } from './transparency-log.js';
import { parseTransparencySignedNote } from './transparency-witness.js';
import type { TransparencyNoteCheckpoint } from './transparency-witness.js';
import { verifyTransparencyPolicyCheckpoint } from './transparency-policy.js';
import type {
  TransparencyPolicy, TransparencyPolicyCosigner,
} from './transparency-policy.js';

export const TRANSPARENCY_PROOF_SCHEMA = 'c2sp.org/tlog-proof@v1';
export const TRANSPARENCY_PROOF_LIMITS = Object.freeze({
  maxProofHashes: 64,
  maxExtraBytes: 32_768,
  maxProofBytes: 131_072,
});
export const TRANSPARENCY_PROOF_ERRORS = Object.freeze({
  MALFORMED: SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
  MISMATCH: SANDBOX_ERRORS.APPROVAL_MISMATCH,
});

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const MAX_FUTURE_SKEW_SECONDS = 86_400;
const HEX = /^[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const INDEX = /^index (0|[1-9][0-9]{0,15})$/;
const CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F]/;
const EXTRA_PREFIX = 'extra ';

export interface ParsedTransparencyProof {
  readonly extra: string | null;
  readonly index: number;
  readonly inclusionPath: readonly string[];
  readonly note: string;
}

export interface TransparencyProofInput {
  readonly index: number;
  readonly path: readonly string[];
  readonly note: string;
  readonly extra?: string | Uint8Array;
}

export interface TransparencyProofVerificationOptions {
  readonly leafHash: string;
  readonly policy: TransparencyPolicy;
  readonly now?: () => number;
  readonly maxFutureSkewSeconds?: number;
}

export interface VerifiedTransparencyProof {
  readonly extra: string | null;
  readonly index: number;
  readonly leafHash: string;
  readonly checkpoint: TransparencyNoteCheckpoint;
  readonly logOrigin: string;
  readonly logSignerKeyIds: readonly string[];
  readonly cosigners: readonly TransparencyPolicyCosigner[];
  readonly quorum: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_PROOF_ERRORS.MALFORMED, message);

function closedRecord(
  value: unknown, required: readonly string[], optional: readonly string[], label: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw bad(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw bad(`${label} does not accept ${key}`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw bad(`${label} needs ${key}`);
  }
  return value;
}

function safeIntegerOf(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || !Number.isSafeInteger(value) || value < min || value > max) {
    throw bad(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function hexHashOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || !HEX.test(value)) {
    throw bad(`${label} must be a lowercase 64-character SHA-256 hex digest`);
  }
  return value;
}

function base64Buffer(value: unknown, label: string, bytes?: number): Buffer {
  if (typeof value !== 'string' || value.length === 0 || !BASE64.test(value)) {
    throw bad(`${label} must be canonical base64`);
  }
  const buffer = Buffer.from(value, 'base64');
  if (buffer.toString('base64') !== value) throw bad(`${label} must be canonical base64`);
  if (bytes !== undefined && buffer.length !== bytes) {
    throw bad(`${label} must decode to ${bytes} bytes`);
  }
  return buffer;
}

/** Encode a C2SP tlog-proof v1 document from an inclusion path and signed note. */
export function encodeTransparencyProof(options: TransparencyProofInput): string {
  const record = closedRecord(
    options, ['index', 'path', 'note'], ['extra'], 'transparency proof options',
  );
  const index = safeIntegerOf(record.index, 0, MAX_SAFE, 'transparency proof index');
  if (!Array.isArray(record.path) || record.path.length > TRANSPARENCY_PROOF_LIMITS.maxProofHashes) {
    throw bad(`transparency proof path must carry at most ${TRANSPARENCY_PROOF_LIMITS.maxProofHashes} hashes`);
  }
  const path = record.path.map((entry, position) =>
    hexHashOf(entry, `transparency proof path[${position}]`));
  if (typeof record.note !== 'string') throw bad('transparency proof note must be a string');
  parseTransparencySignedNote(record.note);
  let extraLine = '';
  if (record.extra !== undefined) {
    const extra = record.extra;
    let bytes: Buffer;
    if (typeof extra === 'string') bytes = Buffer.from(extra, 'utf8');
    else if (extra instanceof Uint8Array) bytes = Buffer.from(extra);
    else throw bad('transparency proof extra must be a string or Uint8Array');
    if (bytes.length === 0) throw bad('transparency proof extra must not be empty');
    if (bytes.length > TRANSPARENCY_PROOF_LIMITS.maxExtraBytes) {
      throw bad(`transparency proof extra exceeds ${TRANSPARENCY_PROOF_LIMITS.maxExtraBytes} bytes`);
    }
    extraLine = `${EXTRA_PREFIX}${bytes.toString('base64')}\n`;
  }
  const hashes = path.map((hash) => `${Buffer.from(hash, 'hex').toString('base64')}\n`).join('');
  return `${TRANSPARENCY_PROOF_SCHEMA}\n${extraLine}index ${index}\n${hashes}\n${record.note}`;
}

/** Parse a C2SP tlog-proof v1 document strictly; signatures are verified separately. */
export function parseTransparencyProof(text: unknown): ParsedTransparencyProof {
  if (typeof text !== 'string' || text.length === 0) {
    throw bad('transparency proof must be a non-empty string');
  }
  if (Buffer.byteLength(text, 'utf8') > TRANSPARENCY_PROOF_LIMITS.maxProofBytes) {
    throw bad(`transparency proof exceeds ${TRANSPARENCY_PROOF_LIMITS.maxProofBytes} bytes`);
  }
  if (CONTROL.test(text)) {
    throw bad('transparency proof may only contain printable characters and newlines');
  }
  if (!text.endsWith('\n')) throw bad('transparency proof must end with a newline');
  const lines = text.slice(0, -1).split('\n');
  let at = 0;
  if (lines[at] !== TRANSPARENCY_PROOF_SCHEMA) {
    throw bad(`transparency proof must start with ${TRANSPARENCY_PROOF_SCHEMA}`);
  }
  at += 1;
  let extra: string | null = null;
  const candidate = lines[at];
  if (candidate !== undefined && candidate.startsWith(EXTRA_PREFIX)) {
    const encoded = candidate.slice(EXTRA_PREFIX.length);
    const bytes = base64Buffer(encoded, 'transparency proof extra');
    if (bytes.length > TRANSPARENCY_PROOF_LIMITS.maxExtraBytes) {
      throw bad(`transparency proof extra exceeds ${TRANSPARENCY_PROOF_LIMITS.maxExtraBytes} bytes`);
    }
    extra = encoded;
    at += 1;
  }
  const indexLine = lines[at];
  if (indexLine === undefined || !INDEX.test(indexLine)) {
    throw bad('transparency proof must carry a canonical "index <number>" line');
  }
  const index = Number(indexLine.slice('index '.length));
  if (!Number.isSafeInteger(index)) {
    throw bad('transparency proof index exceeds the safe integer range');
  }
  at += 1;
  const inclusionPath: string[] = [];
  while (at < lines.length && lines[at] !== '') {
    if (inclusionPath.length >= TRANSPARENCY_PROOF_LIMITS.maxProofHashes) {
      throw bad(`transparency proof path must carry at most ${TRANSPARENCY_PROOF_LIMITS.maxProofHashes} hashes`);
    }
    const hash = base64Buffer(lines[at], `transparency proof path[${inclusionPath.length}]`, 32);
    inclusionPath.push(hash.toString('hex'));
    at += 1;
  }
  if (at >= lines.length) {
    throw bad('transparency proof is missing the blank line before its checkpoint');
  }
  at += 1;
  if (at >= lines.length) throw bad('transparency proof is missing its checkpoint');
  const note = `${lines.slice(at).join('\n')}\n`;
  parseTransparencySignedNote(note);
  return Object.freeze({
    extra, index, inclusionPath: Object.freeze(inclusionPath), note,
  });
}

function proofOptionsOf(options: unknown): {
  readonly leafHash: string;
  readonly policy: unknown;
  readonly now: (() => number) | undefined;
  readonly maxFutureSkewSeconds: number | undefined;
} {
  const record = closedRecord(
    options, ['leafHash', 'policy'], ['now', 'maxFutureSkewSeconds'],
    'transparency proof verification options',
  );
  const leafHash = hexHashOf(record.leafHash, 'transparency proof verification leafHash');
  let now: (() => number) | undefined;
  if (record.now !== undefined) {
    if (typeof record.now !== 'function') {
      throw bad('transparency proof verification now must be a function');
    }
    now = record.now as () => number;
  }
  let maxFutureSkewSeconds: number | undefined;
  if (record.maxFutureSkewSeconds !== undefined) {
    maxFutureSkewSeconds = safeIntegerOf(
      record.maxFutureSkewSeconds, 0, MAX_FUTURE_SKEW_SECONDS,
      'transparency proof verification maxFutureSkewSeconds',
    );
  }
  return { leafHash, policy: record.policy, now, maxFutureSkewSeconds };
}

/**
 * Verify a C2SP tlog-proof against an expected leaf hash (lowercase SHA-256
 * hex) and a parsed tlog-policy. The checkpoint signatures and quorum are
 * checked first, then the inclusion path binds the leaf hash to the signed root.
 */
export function verifyTransparencyProof(
  proof: unknown, options: TransparencyProofVerificationOptions,
): VerifiedTransparencyProof {
  const { leafHash, policy, now, maxFutureSkewSeconds } = proofOptionsOf(options);
  const parsed = parseTransparencyProof(proof);
  const verified = verifyTransparencyPolicyCheckpoint(parsed.note, policy, {
    ...(now === undefined ? {} : { now }),
    ...(maxFutureSkewSeconds === undefined ? {} : { maxFutureSkewSeconds }),
  });
  verifyTransparencyInclusion({
    index: parsed.index,
    treeSize: verified.checkpoint.treeSize,
    leafHash,
    rootHash: verified.checkpoint.rootHash,
    path: parsed.inclusionPath,
  });
  return Object.freeze({
    extra: parsed.extra,
    index: parsed.index,
    leafHash,
    checkpoint: verified.checkpoint,
    logOrigin: verified.logOrigin,
    logSignerKeyIds: verified.logSignerKeyIds,
    cosigners: verified.cosigners,
    quorum: verified.quorum,
  });
}
