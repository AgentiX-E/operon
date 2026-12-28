// C2SP ML-DSA-44 transparency-log cosignatures (signature type 0x06).
//
// c2sp.org/signed-note v1.1.0 assigns signature type 0x06 to timestamped
// ML-DSA-44 checkpoint cosignatures, and c2sp.org/tlog-cosignature v1.1.0
// defines the `subtree/v1` CosignedSubtree structure that both checkpoint
// cosignatures and subtree cosignatures sign with FIPS 204 ML-DSA-44. An
// ML-DSA-44 cosigner is a post-quantum witness: its signed input commits to
// the cosigner name and log origin, and its key id is the leading four bytes
// of SHA-256(name || 0x0A || 0x06 || 1312-byte public key).
//
// A checkpoint cosignature signs CosignedSubtree with start zero, the
// checkpoint tree size as end, and the tree hash, with the generation time as
// an eight-byte big-endian timestamp. Extension lines are not covered. A
// subtree cosignature signs a valid subtree range without a timestamp. The
// note signature payload is the four-byte key id, the eight-byte timestamp,
// and the 2420-byte ML-DSA-44 signature; public key material and subtree
// signatures are canonical base64, and every malformed input fails closed.

import { createHash, randomBytes } from 'node:crypto';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { encodeTransparencyCheckpointNote, parseTransparencySignedNote } from './transparency-witness.js';
import type {
  ParsedTransparencyNote, TransparencyCosignature, TransparencyNoteSigner,
} from './transparency-witness.js';
import { isTransparencySubtree } from './transparency-subtree.js';

export const TRANSPARENCY_MLDSA_SCHEMA_VERSION = 1;
export const TRANSPARENCY_MLDSA_SIGNATURE_TYPE = 0x06;
export const TRANSPARENCY_MLDSA_LENGTHS = Object.freeze({
  publicKey: 1312,
  secretKey: 2560,
  signature: 2420,
  seed: 32,
  keyId: 4,
  timestamp: 8,
});
export const TRANSPARENCY_MLDSA_ERRORS = Object.freeze({
  MALFORMED: SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
  FORGED: SANDBOX_ERRORS.APPROVAL_FORGED,
});

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const MAX_FUTURE_SKEW_SECONDS = 86_400;
const DEFAULT_MAX_FUTURE_SKEW_SECONDS = 300;
const NAME_FORBIDDEN = /[\p{C}\p{Z}+]/u;
const KEY_ID = /^[0-9a-f]{8}$/;
const LOWER_HEX = /^[0-9a-f]+$/;
const HASH_HEX = /^[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const EM_DASH = '\u2014';
const SUBTREE_LABEL = Buffer.from('subtree/v1\n\0', 'latin1');
const PAYLOAD_BYTES = TRANSPARENCY_MLDSA_LENGTHS.keyId
  + TRANSPARENCY_MLDSA_LENGTHS.timestamp + TRANSPARENCY_MLDSA_LENGTHS.signature;

export interface TransparencyMldsaKeyPair {
  readonly publicKey: string;
  readonly secretKey: string;
}

export interface TransparencyMldsaVKeyOptions {
  readonly name: string;
  readonly publicKey: string;
}

export interface TransparencyMldsaVKey {
  readonly keyType: 'ml-dsa-44';
  readonly name: string;
  readonly keyId: string;
  readonly publicKey: string;
  readonly text: string;
}

export interface TransparencyMldsaCosignerOptions {
  readonly name: string;
  readonly secretKey: string;
  readonly now?: () => number;
}

export interface TransparencyMldsaNoteSignerOptions {
  readonly origin: string;
  readonly secretKey: string;
  readonly now?: () => number;
}

export interface TransparencyMldsaSubtree {
  readonly origin: string;
  readonly start: number;
  readonly end: number;
  readonly hash: string;
}

export interface TransparencyMldsaCosigner {
  readonly name: string;
  readonly keyId: string;
  readonly publicKey: string;
  cosign(note: unknown): string;
  cosignSubtree(subtree: unknown): string;
}

export interface TransparencyMldsaCosignatureOptions {
  readonly now?: () => number;
  readonly maxFutureSkewSeconds?: number;
}

export interface TransparencyMldsaCosignatureInput {
  readonly cosigner: string;
  readonly timestamp: number;
  readonly origin: string;
  readonly start: number;
  readonly end: number;
  readonly hash: string;
}

export interface TransparencyMldsaSubtreeCosignatureInput {
  readonly name: string;
  readonly publicKey: string;
  readonly origin: string;
  readonly start: number;
  readonly end: number;
  readonly hash: string;
  readonly signature: string;
}

export interface VerifiedTransparencyMldsaSubtreeCosignature {
  readonly name: string;
  readonly keyId: string;
  readonly origin: string;
  readonly start: number;
  readonly end: number;
  readonly hash: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_MLDSA_ERRORS.MALFORMED, message);

const forged = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_MLDSA_ERRORS.FORGED, message);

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

function nameOf(value: unknown, label: string): string {
  if (typeof value !== 'string') throw bad(`${label} must be a string`);
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes === 0 || bytes > 255) throw bad(`${label} must be 1..255 UTF-8 bytes`);
  if (NAME_FORBIDDEN.test(value)) {
    throw bad(`${label} must not contain spaces, control characters, or "+"`);
  }
  return value;
}

function bytesOfHex(value: unknown, bytes: number, label: string): Buffer {
  if (typeof value !== 'string' || value.length !== bytes * 2 || !LOWER_HEX.test(value)) {
    throw bad(`${label} must be ${bytes} bytes of lowercase hex`);
  }
  return Buffer.from(value, 'hex');
}

function hashOf(value: unknown, label: string): Buffer {
  if (typeof value !== 'string' || !HASH_HEX.test(value)) {
    throw bad(`${label} must be a lowercase 64-character SHA-256 hex digest`);
  }
  return Buffer.from(value, 'hex');
}

function base64BytesOf(value: unknown, bytes: number, label: string): Buffer {
  if (typeof value !== 'string' || value.length === 0 || !BASE64.test(value)) {
    throw bad(`${label} must be canonical base64`);
  }
  const buffer = Buffer.from(value, 'base64');
  if (buffer.toString('base64') !== value) throw bad(`${label} must be canonical base64`);
  if (buffer.length !== bytes) throw bad(`${label} must decode to ${bytes} bytes`);
  return buffer;
}

function integerOf(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw bad(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function clockOf(value: unknown, label: string): () => number {
  if (value === undefined) return Date.now;
  if (typeof value !== 'function') throw bad(`${label} must be a function`);
  return value as () => number;
}

function secondsNowOf(clock: () => number, label: string): number {
  const milliseconds = clock();
  if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds)
    || milliseconds < 0 || milliseconds > MAX_SAFE) {
    throw bad(`${label} clock must return epoch milliseconds within the safe range`);
  }
  return Math.floor(milliseconds / 1000);
}

function maxFutureSkewOf(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_FUTURE_SKEW_SECONDS;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)
    || value < 0 || value > MAX_FUTURE_SKEW_SECONDS) {
    throw bad(`transparency ML-DSA maxFutureSkewSeconds must be an integer between 0 and ${MAX_FUTURE_SKEW_SECONDS}`);
  }
  return value;
}

function keyIdOf(name: string, rawPublic: Buffer): Buffer {
  return createHash('sha256')
    .update(name, 'utf8')
    .update('\n')
    .update(Buffer.from([TRANSPARENCY_MLDSA_SIGNATURE_TYPE]))
    .update(rawPublic)
    .digest()
    .subarray(0, TRANSPARENCY_MLDSA_LENGTHS.keyId);
}

function subtreeRangeOf(
  startValue: unknown, endValue: unknown, label: string,
): { readonly start: number; readonly end: number } {
  const start = integerOf(startValue, `${label} start`);
  const end = integerOf(endValue, `${label} end`);
  if (!isTransparencySubtree(start, end)) {
    throw bad(`${label} must be a valid subtree with start <= end`);
  }
  return { start, end };
}

function cosignedSubtreeBytesOf(fields: {
  readonly cosigner: string;
  readonly timestamp: number;
  readonly origin: string;
  readonly start: number;
  readonly end: number;
  readonly hash: Buffer;
}): Buffer {
  const name = Buffer.from(fields.cosigner, 'utf8');
  const origin = Buffer.from(fields.origin, 'utf8');
  const buffer = Buffer.alloc(
    SUBTREE_LABEL.length + 1 + name.length + 8 + 1 + origin.length + 8 + 8 + 32,
  );
  let offset = 0;
  SUBTREE_LABEL.copy(buffer, offset);
  offset += SUBTREE_LABEL.length;
  buffer.writeUInt8(name.length, offset);
  offset += 1;
  name.copy(buffer, offset);
  offset += name.length;
  buffer.writeBigUInt64BE(BigInt(fields.timestamp), offset);
  offset += 8;
  buffer.writeUInt8(origin.length, offset);
  offset += 1;
  origin.copy(buffer, offset);
  offset += origin.length;
  buffer.writeBigUInt64BE(BigInt(fields.start), offset);
  offset += 8;
  buffer.writeBigUInt64BE(BigInt(fields.end), offset);
  offset += 8;
  fields.hash.copy(buffer, offset);
  return buffer;
}

/**
 * Encode the FIPS 204 ML-DSA-44 input for a CosignedSubtree statement as
 * lowercase hex. A checkpoint cosignature uses start 0, the tree size as end,
 * and its timestamp; a subtree cosignature carries timestamp 0 and a valid
 * subtree range.
 */
export function encodeTransparencyMldsaCosignatureInput(options: unknown): string {
  const record = closedRecord(
    options, ['cosigner', 'timestamp', 'origin', 'start', 'end', 'hash'], [],
    'transparency ML-DSA cosignature input options',
  );
  const cosigner = nameOf(record.cosigner, 'transparency ML-DSA cosignature input cosigner');
  const timestamp = integerOf(record.timestamp, 'transparency ML-DSA cosignature input timestamp');
  const origin = nameOf(record.origin, 'transparency ML-DSA cosignature input origin');
  const { start, end } = subtreeRangeOf(
    record.start, record.end, 'transparency ML-DSA cosignature input subtree',
  );
  if (start > 0 && timestamp !== 0) {
    throw bad('transparency ML-DSA subtree signature input must not carry a timestamp');
  }
  const hash = hashOf(record.hash, 'transparency ML-DSA cosignature input hash');
  return cosignedSubtreeBytesOf({ cosigner, timestamp, origin, start, end, hash }).toString('hex');
}

/** Generate an ML-DSA-44 key pair; the seed is 32 bytes when supplied. */
export function createTransparencyMldsaKeyPair(seed?: unknown): TransparencyMldsaKeyPair {
  let seedBytes: Uint8Array;
  if (seed === undefined) {
    seedBytes = randomBytes(TRANSPARENCY_MLDSA_LENGTHS.seed);
  } else if (seed instanceof Uint8Array && seed.length === TRANSPARENCY_MLDSA_LENGTHS.seed) {
    seedBytes = seed;
  } else {
    throw bad(`transparency ML-DSA seed must be ${TRANSPARENCY_MLDSA_LENGTHS.seed} bytes`);
  }
  const pair = ml_dsa44.keygen(seedBytes);
  return Object.freeze({
    publicKey: Buffer.from(pair.publicKey).toString('hex'),
    secretKey: Buffer.from(pair.secretKey).toString('hex'),
  });
}

/** Compute the C2SP signature type 0x06 key id for an ML-DSA-44 public key. */
export function transparencyMldsaKeyId(name: unknown, publicKey: unknown): string {
  const validName = nameOf(name, 'transparency ML-DSA key name');
  const raw = bytesOfHex(
    publicKey, TRANSPARENCY_MLDSA_LENGTHS.publicKey, 'transparency ML-DSA public key',
  );
  return keyIdOf(validName, raw).toString('hex');
}

/** Encode an ML-DSA-44 public key as a C2SP signed-note verifier key (type 0x06). */
export function encodeTransparencyMldsaVKey(options: unknown): string {
  const record = closedRecord(
    options, ['name', 'publicKey'], [], 'transparency ML-DSA vkey options',
  );
  const name = nameOf(record.name, 'transparency ML-DSA vkey name');
  const raw = bytesOfHex(
    record.publicKey, TRANSPARENCY_MLDSA_LENGTHS.publicKey, 'transparency ML-DSA vkey publicKey',
  );
  const keyId = keyIdOf(name, raw).toString('hex');
  const material = Buffer.concat([
    Buffer.from([TRANSPARENCY_MLDSA_SIGNATURE_TYPE]), raw,
  ]).toString('base64');
  return `${name}+${keyId}+${material}`;
}

/** Parse a C2SP signed-note ML-DSA-44 verifier key (type 0x06) strictly. */
export function parseTransparencyMldsaVKey(vkey: unknown): TransparencyMldsaVKey {
  if (typeof vkey !== 'string' || vkey.length === 0) {
    throw bad('transparency ML-DSA vkey must be a non-empty string');
  }
  const first = vkey.indexOf('+');
  if (first <= 0) throw bad('transparency ML-DSA vkey must be name+keyid+material');
  const second = vkey.indexOf('+', first + 1);
  if (second < 0) throw bad('transparency ML-DSA vkey must be name+keyid+material');
  const name = nameOf(vkey.slice(0, first), 'transparency ML-DSA vkey name');
  const keyId = vkey.slice(first + 1, second);
  if (!KEY_ID.test(keyId)) {
    throw bad('transparency ML-DSA vkey key id must be 8 lowercase hex characters');
  }
  const material = base64BytesOf(
    vkey.slice(second + 1),
    1 + TRANSPARENCY_MLDSA_LENGTHS.publicKey,
    'transparency ML-DSA vkey material',
  );
  if (material[0] !== TRANSPARENCY_MLDSA_SIGNATURE_TYPE) {
    throw bad('transparency ML-DSA vkey must use signature type 0x06');
  }
  const raw = material.subarray(1);
  const derived = keyIdOf(name, raw).toString('hex');
  if (derived !== keyId) {
    throw bad('transparency ML-DSA vkey key id does not match its name and public key');
  }
  return Object.freeze({
    keyType: 'ml-dsa-44',
    name,
    keyId,
    publicKey: raw.toString('hex'),
    text: `${name}+${keyId}+${material.toString('base64')}`,
  });
}

/**
 * Build an ML-DSA-44 cosigner that emits timestamped type 0x06 checkpoint
 * cosignatures and timestamp-free subtree cosignatures. The secret key stays
 * inside the closure; callers receive only signed text.
 */
export function createTransparencyMldsaCosigner(
  options: unknown,
): TransparencyMldsaCosigner {
  const record = closedRecord(
    options, ['name', 'secretKey'], ['now'], 'transparency ML-DSA cosigner options',
  );
  const name = nameOf(record.name, 'transparency ML-DSA cosigner name');
  const secretKey = bytesOfHex(
    record.secretKey, TRANSPARENCY_MLDSA_LENGTHS.secretKey,
    'transparency ML-DSA cosigner secretKey',
  );
  const rawPublic = Buffer.from(ml_dsa44.getPublicKey(secretKey));
  const keyIdBytes = keyIdOf(name, rawPublic);
  const keyId = keyIdBytes.toString('hex');
  const publicKey = rawPublic.toString('hex');
  const clock = clockOf(record.now, 'transparency ML-DSA cosigner now');
  return Object.freeze({
    name,
    keyId,
    publicKey,
    cosign(note: unknown): string {
      const parsed = parseTransparencySignedNote(note);
      const timestamp = secondsNowOf(clock, 'transparency ML-DSA cosigner');
      const input = cosignedSubtreeBytesOf({
        cosigner: name,
        timestamp,
        origin: parsed.checkpoint.origin,
        start: 0,
        end: parsed.checkpoint.treeSize,
        hash: Buffer.from(parsed.checkpoint.rootHash, 'hex'),
      });
      const signature = ml_dsa44.sign(input, secretKey);
      const timestampBytes = Buffer.alloc(TRANSPARENCY_MLDSA_LENGTHS.timestamp);
      timestampBytes.writeBigUInt64BE(BigInt(timestamp));
      const payload = Buffer.concat([keyIdBytes, timestampBytes, Buffer.from(signature)]);
      return `${EM_DASH} ${name} ${payload.toString('base64')}\n`;
    },
    cosignSubtree(tree: unknown): string {
      const input = closedRecord(
        tree, ['origin', 'start', 'end', 'hash'], [], 'transparency ML-DSA subtree request',
      );
      const origin = nameOf(input.origin, 'transparency ML-DSA subtree origin');
      const { start, end } = subtreeRangeOf(
        input.start, input.end, 'transparency ML-DSA subtree',
      );
      const hash = hashOf(input.hash, 'transparency ML-DSA subtree hash');
      const message = cosignedSubtreeBytesOf({
        cosigner: name, timestamp: 0, origin, start, end, hash,
      });
      return Buffer.from(ml_dsa44.sign(message, secretKey)).toString('base64');
    },
  });
}

/**
 * Build an ML-DSA-44 log signer that authenticates a log over C2SP
 * signed-note checkpoints. c2sp.org/tlog-checkpoint v1.1.0 allows signature
 * type 0x06 either for a cosigner or for the log itself, with the cosigner
 * name set to the log origin and the same CosignedSubtree input (start zero,
 * the tree size as end, the root hash, and the current timestamp). Extension
 * lines are part of the note body but are not covered by the signature. The
 * secret key stays inside the closure, and the returned public key is the
 * 2624-character lowercase hex encoding of the 1312-byte ML-DSA-44 key.
 */
export function createTransparencyMldsaNoteSigner(
  options: unknown,
): TransparencyNoteSigner {
  const record = closedRecord(
    options, ['origin', 'secretKey'], ['now'], 'transparency ML-DSA note signer options',
  );
  const origin = nameOf(record.origin, 'transparency ML-DSA note signer origin');
  const secretKey = bytesOfHex(
    record.secretKey, TRANSPARENCY_MLDSA_LENGTHS.secretKey,
    'transparency ML-DSA note signer secretKey',
  );
  const rawPublic = Buffer.from(ml_dsa44.getPublicKey(secretKey));
  const keyIdBytes = keyIdOf(origin, rawPublic);
  const clock = clockOf(record.now, 'transparency ML-DSA note signer now');
  return Object.freeze({
    origin,
    keyId: keyIdBytes.toString('hex'),
    publicKey: rawPublic.toString('hex'),
    signCheckpoint(checkpoint: unknown): string {
      const input = closedRecord(
        checkpoint, ['treeSize', 'rootHash'], ['extensions'],
        'transparency ML-DSA note signer checkpoint',
      );
      const treeSize = integerOf(
        input.treeSize, 'transparency ML-DSA note signer checkpoint treeSize',
      );
      const rootHash = hashOf(input.rootHash, 'transparency ML-DSA note signer checkpoint rootHash');
      const body = encodeTransparencyCheckpointNote({
        origin,
        treeSize,
        rootHash: rootHash.toString('hex'),
        ...(input.extensions === undefined ? {} : { extensions: input.extensions }),
      });
      const timestamp = secondsNowOf(clock, 'transparency ML-DSA note signer');
      const message = cosignedSubtreeBytesOf({
        cosigner: origin, timestamp, origin, start: 0, end: treeSize, hash: rootHash,
      });
      const signature = ml_dsa44.sign(message, secretKey);
      const timestampBytes = Buffer.alloc(TRANSPARENCY_MLDSA_LENGTHS.timestamp);
      timestampBytes.writeBigUInt64BE(BigInt(timestamp));
      const payload = Buffer.concat([keyIdBytes, timestampBytes, Buffer.from(signature)]);
      return `${body}\n${EM_DASH} ${origin} ${payload.toString('base64')}\n`;
    },
  });
}

/**
 * Verify trusted ML-DSA-44 checkpoint cosignatures present on a parsed note.
 * Unknown witnesses are ignored; a matching trusted witness with an invalid,
 * malformed, or future-dated cosignature fails closed.
 */
export function verifyTransparencyMldsaCosignatures(
  parsed: ParsedTransparencyNote,
  witnesses: unknown,
  options?: TransparencyMldsaCosignatureOptions,
): readonly TransparencyCosignature[] {
  if (!isRecord(witnesses)) throw bad('transparency ML-DSA witnesses must be an object');
  const record: Record<string, unknown> = options === undefined
    ? {}
    : closedRecord(options, [], ['now', 'maxFutureSkewSeconds'], 'transparency ML-DSA cosignature options');
  const clock = clockOf(record.now, 'transparency ML-DSA cosignature now');
  const maxFutureSkew = maxFutureSkewOf(record.maxFutureSkewSeconds);
  const cosigners: TransparencyCosignature[] = [];
  for (const [name, publicKey] of Object.entries(witnesses)) {
    const validName = nameOf(name, 'transparency ML-DSA witness name');
    const raw = bytesOfHex(
      publicKey, TRANSPARENCY_MLDSA_LENGTHS.publicKey,
      `transparency ML-DSA witness key for ${name}`,
    );
    const keyId = keyIdOf(validName, raw).toString('hex');
    const matching = parsed.signatures.filter(
      (signature) => signature.name === validName && signature.keyId === keyId,
    );
    if (matching.length === 0) continue;
    const signature = matching[0]!;
    const payload = Buffer.from(signature.signature, 'base64');
    if (payload.length !== PAYLOAD_BYTES) {
      throw forged(`transparency ML-DSA cosignature payload must be ${PAYLOAD_BYTES} bytes`);
    }
    const rawTimestamp = payload.readBigUInt64BE(TRANSPARENCY_MLDSA_LENGTHS.keyId);
    if (rawTimestamp > BigInt(MAX_SAFE)) {
      throw forged('transparency ML-DSA cosignature timestamp exceeds the safe integer range');
    }
    const timestamp = Number(rawTimestamp);
    const input = cosignedSubtreeBytesOf({
      cosigner: validName,
      timestamp,
      origin: parsed.checkpoint.origin,
      start: 0,
      end: parsed.checkpoint.treeSize,
      hash: Buffer.from(parsed.checkpoint.rootHash, 'hex'),
    });
    const valid = ml_dsa44.verify(
      payload.subarray(TRANSPARENCY_MLDSA_LENGTHS.keyId + TRANSPARENCY_MLDSA_LENGTHS.timestamp),
      input,
      raw,
    );
    if (!valid) throw forged('transparency ML-DSA cosignature signature is invalid');
    const nowSeconds = secondsNowOf(clock, 'transparency ML-DSA cosignature');
    if (timestamp > nowSeconds + maxFutureSkew) {
      throw forged('transparency ML-DSA cosignature timestamp is in the future');
    }
    cosigners.push(Object.freeze({ name: validName, keyId, timestamp }));
  }
  return Object.freeze(cosigners);
}

export interface VerifiedTransparencyMldsaCosignatureLine {
  readonly name: string;
  readonly keyId: string;
  readonly timestamp: number;
}

/**
 * Verify one timestamped type 0x06 checkpoint cosignature line against a
 * signed-note checkpoint and a single ML-DSA-44 key. The witness calls this
 * both to validate the line its own cosigner produced and to verify the
 * reference checkpoint of a sign-subtree request.
 */
export function verifyTransparencyMldsaCosignatureLine(
  input: unknown,
): VerifiedTransparencyMldsaCosignatureLine {
  const record = closedRecord(
    input, ['name', 'publicKey', 'note', 'line'], [],
    'transparency ML-DSA cosignature line verification',
  );
  const name = nameOf(record.name, 'transparency ML-DSA cosignature line name');
  const raw = bytesOfHex(
    record.publicKey, TRANSPARENCY_MLDSA_LENGTHS.publicKey,
    'transparency ML-DSA cosignature line publicKey',
  );
  const parsed = parseTransparencySignedNote(record.note);
  const prefix = `${EM_DASH} ${name} `;
  if (typeof record.line !== 'string' || !record.line.startsWith(prefix)
    || !record.line.endsWith('\n') || record.line.indexOf('\n') !== record.line.length - 1) {
    throw forged('transparency ML-DSA cosignature line must be one signature line for its name');
  }
  const payloadText = record.line.slice(prefix.length, -1);
  if (payloadText.length === 0 || !BASE64.test(payloadText)
    || Buffer.from(payloadText, 'base64').toString('base64') !== payloadText) {
    throw forged('transparency ML-DSA cosignature line payload must be canonical base64');
  }
  const payload = Buffer.from(payloadText, 'base64');
  if (payload.length !== PAYLOAD_BYTES) {
    throw forged(`transparency ML-DSA cosignature payload must be ${PAYLOAD_BYTES} bytes`);
  }
  const keyId = keyIdOf(name, raw);
  if (!payload.subarray(0, TRANSPARENCY_MLDSA_LENGTHS.keyId).equals(keyId)) {
    throw forged('transparency ML-DSA cosignature payload key id does not match its key');
  }
  const rawTimestamp = payload.readBigUInt64BE(TRANSPARENCY_MLDSA_LENGTHS.keyId);
  if (rawTimestamp > BigInt(MAX_SAFE)) {
    throw forged('transparency ML-DSA cosignature timestamp exceeds the safe integer range');
  }
  const timestamp = Number(rawTimestamp);
  const message = cosignedSubtreeBytesOf({
    cosigner: name,
    timestamp,
    origin: parsed.checkpoint.origin,
    start: 0,
    end: parsed.checkpoint.treeSize,
    hash: Buffer.from(parsed.checkpoint.rootHash, 'hex'),
  });
  if (!ml_dsa44.verify(
    payload.subarray(TRANSPARENCY_MLDSA_LENGTHS.keyId + TRANSPARENCY_MLDSA_LENGTHS.timestamp),
    message,
    raw,
  )) {
    throw forged('transparency ML-DSA cosignature line signature is invalid');
  }
  return Object.freeze({ name, keyId: keyId.toString('hex'), timestamp });
}

/** Verify a base64 subtree cosignature against a C2SP CosignedSubtree statement. */
export function verifyTransparencyMldsaSubtreeCosignature(
  input: unknown,
): VerifiedTransparencyMldsaSubtreeCosignature {
  const record = closedRecord(
    input, ['name', 'publicKey', 'origin', 'start', 'end', 'hash', 'signature'], [],
    'transparency ML-DSA subtree verification options',
  );
  const name = nameOf(record.name, 'transparency ML-DSA subtree name');
  const raw = bytesOfHex(
    record.publicKey, TRANSPARENCY_MLDSA_LENGTHS.publicKey, 'transparency ML-DSA subtree publicKey',
  );
  const origin = nameOf(record.origin, 'transparency ML-DSA subtree origin');
  const { start, end } = subtreeRangeOf(
    record.start, record.end, 'transparency ML-DSA subtree',
  );
  const hash = hashOf(record.hash, 'transparency ML-DSA subtree hash');
  const signature = base64BytesOf(
    record.signature, TRANSPARENCY_MLDSA_LENGTHS.signature,
    'transparency ML-DSA subtree signature',
  );
  const message = cosignedSubtreeBytesOf({
    cosigner: name, timestamp: 0, origin, start, end, hash,
  });
  if (!ml_dsa44.verify(signature, message, raw)) {
    throw forged('transparency ML-DSA subtree cosignature signature is invalid');
  }
  return Object.freeze({
    name, keyId: keyIdOf(name, raw).toString('hex'), origin, start, end,
    hash: hash.toString('hex'),
  });
}
