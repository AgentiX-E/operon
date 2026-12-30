// Transparency-log witness cosigning and the C2SP witness HTTP protocol.
//
// A Merkle tree with signed checkpoints still lets a compromised log operator
// show different histories to different observers (a split view). RFC 6962
// and the C2SP transparency-log suite answer this with witnesses: independent
// parties that persist the latest tree head they verified, refuse to cosign a
// head that does not extend it, and return timestamped cosignatures over the
// checkpoint. A client that verifies a quorum of distinct trusted witness
// cosignatures is then protected against equivocation even if it only ever
// talks to one log.
//
// This module implements the wire formats of c2sp.org/tlog-checkpoint and
// c2sp.org/tlog-cosignature (Ed25519 log signatures and Ed25519 checkpoint
// cosignatures over the `cosignature/v1` domain-separated message) and the
// request/response semantics of c2sp.org/tlog-witness (`POST /add-checkpoint`,
// `POST /sign-subtree`, and `GET /<origin hash>/checkpoint`). A witness
// cosigner is either Ed25519 (checkpoints only) or ML-DSA-44 (checkpoints and
// timestamp-free subtree cosignatures); sign-subtree is exposed only for an
// ML-DSA-44 witness. The witness keeps its latest cosigned checkpoint per log
// in a `ConsensusDecisionLog` port and advances it with compare-and-set, so
// the check-then-persist step is atomic across replicas and a restarted
// witness never rolls its state back.

import {
  createHash, createPrivateKey, createPublicKey, sign as signBytes, verify as verifyBytes,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConsensusDecisionLog } from './consensus-spend.js';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { verifyTransparencyConsistency } from './transparency-log.js';
import { isTransparencySubtree, verifyTransparencySubtreeConsistency } from './transparency-subtree.js';
import {
  TRANSPARENCY_MLDSA_LENGTHS,
  transparencyMldsaKeyId, verifyTransparencyMldsaCosignatureLine,
  verifyTransparencyMldsaSubtreeCosignature,
} from './transparency-mldsa.js';

export const TRANSPARENCY_WITNESS_SCHEMA_VERSION = 1;
export const TRANSPARENCY_WITNESS_DEFAULTS = Object.freeze({
  key: 'operon.sandbox.transparency-witness/v1',
  maxAttempts: 8,
  maxNoteBytes: 65_536,
  maxHttpBodyBytes: 131_072,
  maxFutureSkewSeconds: 300,
});
export const TRANSPARENCY_WITNESS_MAX_ATTEMPTS = 64;
export const TRANSPARENCY_WITNESS_ERRORS = Object.freeze({
  MALFORMED: SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
  FORGED: SANDBOX_ERRORS.APPROVAL_FORGED,
  UNKNOWN_LOG: 'E_TRANSPARENCY_UNKNOWN_LOG',
  QUORUM: 'E_TRANSPARENCY_WITNESS_QUORUM',
  CONTENDED: 'E_SANDBOX_CONSENSUS_CONTENDED',
});
export const TRANSPARENCY_WITNESS_STATUS = Object.freeze({
  OK: 200,
  BAD_REQUEST: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNPROCESSABLE: 422,
});

const PLAIN = 'text/plain; charset=utf-8';
const LOG_SIZE_TYPE = 'text/x.tlog.size';
const EMPTY_ROOT = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const MAX_NOTE_SIGNATURES = 16;
const MAX_EXTENSIONS = 8;
const MAX_PROOF_NODES = 63;
const MAX_FUTURE_SKEW_SECONDS = 86_400;
const REQUEST_OVERHEAD_BYTES = 8_192;
const ORIGIN_HASH = /^\/([0-9a-f]{64})\/checkpoint$/;
const NAME_FORBIDDEN = /[\p{C}\p{Z}+]/u;
const HEX = /^[0-9a-f]{64}$/;
const KEY_ID = /^[0-9a-f]{8}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,15})$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MLDSA_PUBLIC_KEY = /^[0-9a-f]{2624}$/;
const EM_DASH = '\u2014';

// Refusal codes a consensus-backed witness state throws when this replica
// cannot order the write right now (lost leadership, quorum failure, timeout,
// or an exhausted compare-and-set). The witness HTTP surface reports them as a
// retryable 503 so a client can retry or move to the current leader, instead
// of an opaque 500 that looks like a permanent failure.
const RETRYABLE_WITNESS_CODES: ReadonlySet<string> = new Set([
  'E_NOT_ORDERED',
  'E_DECISION_UNAVAILABLE',
  'E_DECISION_TIMEOUT',
  'E_SANDBOX_CONSENSUS_CONTENDED',
]);

function retryableWitnessFailure(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && RETRYABLE_WITNESS_CODES.has(code);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_WITNESS_ERRORS.MALFORMED, message);

const forged = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_WITNESS_ERRORS.FORGED, message);

const unknownLog = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_WITNESS_ERRORS.UNKNOWN_LOG, message);

const quorumShortfall = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_WITNESS_ERRORS.QUORUM, message);

export interface TransparencyNoteCheckpoint {
  readonly origin: string;
  readonly treeSize: number;
  readonly rootHash: string;
  readonly extensions: readonly string[];
}

export interface TransparencyNoteSignature {
  readonly name: string;
  readonly keyId: string;
  readonly signature: string;
}

export interface ParsedTransparencyNote {
  readonly body: string;
  readonly checkpoint: TransparencyNoteCheckpoint;
  readonly signatures: readonly TransparencyNoteSignature[];
}

export interface TransparencyNoteSignerOptions {
  readonly origin: string;
  readonly privateKey: string;
}

export interface TransparencyNoteSigner {
  readonly origin: string;
  readonly keyId: string;
  readonly publicKey: string;
  signCheckpoint(checkpoint: unknown): string;
}

export interface TransparencyCosignerOptions {
  readonly name: string;
  readonly privateKey: string;
  readonly now?: () => number;
}

export interface TransparencyCosigner {
  readonly name: string;
  readonly keyId: string;
  readonly publicKey: string;
  cosign(note: unknown): string;
}

export interface TransparencyCosignature {
  readonly name: string;
  readonly keyId: string;
  readonly timestamp: number;
}

export interface TransparencyCosignatureOptions {
  readonly now?: () => number;
  readonly maxFutureSkewSeconds?: number;
}

export interface TransparencyCosignedCheckpointOptions {
  readonly logs: unknown;
  readonly witnesses: unknown;
  readonly minWitnesses?: number;
  readonly now?: () => number;
  readonly maxFutureSkewSeconds?: number;
}

export interface TransparencyCosignedCheckpoint {
  readonly checkpoint: TransparencyNoteCheckpoint;
  readonly logSigners: readonly string[];
  readonly cosigners: readonly TransparencyCosignature[];
}

export interface TransparencyWitnessResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface TransparencyWitnessHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

export interface TransparencyWitnessCheckpoint {
  readonly origin: string;
  readonly treeSize: number;
  readonly rootHash: string;
  readonly note: string;
}

export interface TransparencyWitnessOptions {
  readonly state: ConsensusDecisionLog;
  readonly logs: unknown;
  readonly cosigner: unknown;
  readonly key?: string;
  readonly maxAttempts?: number;
  readonly maxNoteBytes?: number;
}

export interface TransparencyWitness {
  addCheckpoint(body: unknown): Promise<TransparencyWitnessResponse>;
  signSubtree(body: unknown): Promise<TransparencyWitnessResponse>;
  handle(request: TransparencyWitnessHttpRequest): Promise<TransparencyWitnessResponse>;
  latest(origin: string): Promise<TransparencyWitnessCheckpoint | null>;
}

export interface TransparencyWitnessTlsOptions {
  readonly key: string;
  readonly cert: string;
  readonly ca?: string | null;
}

export interface TransparencyWitnessServerOptions {
  readonly witness: TransparencyWitness;
  readonly host?: string;
  readonly port?: number;
  readonly tls?: TransparencyWitnessTlsOptions | null;
  readonly maxBodyBytes?: number;
}

export interface TransparencyWitnessServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

interface WitnessStoredState {
  readonly schemaVersion: typeof TRANSPARENCY_WITNESS_SCHEMA_VERSION;
  readonly origin: string;
  readonly treeSize: number;
  readonly rootHash: string;
  readonly note: string;
}

export interface ParsedTransparencyAddCheckpointRequest {
  readonly oldSize: number;
  readonly proofHashes: readonly string[];
  readonly note: ParsedTransparencyNote;
  readonly noteText: string;
}

export interface ParsedTransparencySignSubtreeRequest {
  readonly start: number;
  readonly end: number;
  readonly subtreeHash: string;
  readonly path: readonly string[];
  readonly note: ParsedTransparencyNote;
  readonly noteText: string;
}

export interface TransparencySubtreeSigningInput {
  readonly origin: string;
  readonly start: number;
  readonly end: number;
  readonly hash: string;
}

export interface ValidatedTransparencyCosigner {
  readonly kind: 'ed25519' | 'ml-dsa-44';
  readonly name: string;
  readonly keyId: string;
  readonly cosign: (note: unknown) => string;
  readonly cosignSubtree: ((tree: unknown) => string) | null;
  readonly ed25519Key: KeyObject | null;
  readonly mldsaPublicKey: string | null;
}

function recordOf(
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

function integerOf(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw bad(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function optionalInteger(
  value: unknown, fallback: number, max: number, label: string,
): number {
  return value === undefined ? fallback : integerOf(value, 0, max, label);
}

function decimalOf(value: unknown, label: string): number {
  if (typeof value !== 'string' || !DECIMAL.test(value)) {
    throw bad(`${label} must be a canonical decimal integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw bad(`${label} exceeds the safe integer range`);
  return parsed;
}

function rootHexOf(value: unknown, label: string): string {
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

function ed25519PublicKey(pem: unknown, label: string): { key: KeyObject; raw: Buffer } {
  if (typeof pem !== 'string' || pem.trim().length === 0) {
    throw bad(`${label} must be a PEM public key`);
  }
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch {
    throw bad(`${label} is not a valid PEM public key`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw bad(`${label} must be an Ed25519 key`);
  const der = key.export({ type: 'spki', format: 'der' });
  return { key, raw: der.subarray(der.length - 32) };
}

function ed25519PrivateKey(pem: unknown, label: string): { key: KeyObject; rawPublic: Buffer } {
  if (typeof pem !== 'string' || pem.trim().length === 0) {
    throw bad(`${label} must be a PEM private key`);
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw bad(`${label} is not a valid PEM private key`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw bad(`${label} must be an Ed25519 key`);
  const publicKey = createPublicKey(key);
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return { key, rawPublic: der.subarray(der.length - 32) };
}

function publicPemOf(key: KeyObject): string {
  return key.export({ type: 'spki', format: 'pem' }).toString();
}

function keyIdBytesOf(role: string, name: string, rawPublic: Buffer): Buffer {
  const typeByte = role === 'log' ? 0x01 : 0x04;
  return createHash('sha256')
    .update(name, 'utf8')
    .update('\n')
    .update(Buffer.from([typeByte]))
    .update(rawPublic)
    .digest()
    .subarray(0, 4);
}

function extensionLinesOf(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > MAX_EXTENSIONS) {
    throw bad(`transparency checkpoint extensions must be an array of at most ${MAX_EXTENSIONS} lines`);
  }
  const lines: string[] = [];
  for (const line of value) {
    if (typeof line !== 'string' || line.length === 0 || /[\u0000-\u001F\u007F]/.test(line)) {
      throw bad('transparency checkpoint extension lines must be non-empty printable strings');
    }
    lines.push(line);
  }
  return Object.freeze(lines);
}

function checkpointOf(value: unknown): TransparencyNoteCheckpoint {
  const record = recordOf(
    value, ['origin', 'treeSize', 'rootHash'], ['extensions'], 'transparency checkpoint',
  );
  return Object.freeze({
    origin: nameOf(record.origin, 'transparency checkpoint origin'),
    treeSize: integerOf(record.treeSize, 0, MAX_SAFE, 'transparency checkpoint treeSize'),
    rootHash: rootHexOf(record.rootHash, 'transparency checkpoint rootHash'),
    extensions: extensionLinesOf(record.extensions),
  });
}

function bodyOf(checkpoint: TransparencyNoteCheckpoint): string {
  return [
    checkpoint.origin,
    String(checkpoint.treeSize),
    Buffer.from(checkpoint.rootHash, 'hex').toString('base64'),
    ...checkpoint.extensions,
  ].join('\n') + '\n';
}

function parseNoteWithLimit(note: unknown, maxNoteBytes: number): ParsedTransparencyNote {
  if (typeof note !== 'string' || note.length === 0) {
    throw bad('transparency note must be a non-empty string');
  }
  if (Buffer.byteLength(note, 'utf8') > maxNoteBytes) {
    throw bad(`transparency note exceeds ${maxNoteBytes} bytes`);
  }
  if (note.includes('\r')) throw bad('transparency note must use LF line endings');
  if (!note.endsWith('\n')) throw bad('transparency note must end with a newline');
  const lines = note.slice(0, -1).split('\n');
  const separator = lines.indexOf('');
  if (separator < 3) {
    throw bad('transparency note must carry a checkpoint body and a blank separator line');
  }
  const bodyLines = lines.slice(0, separator);
  const signatureLines = lines.slice(separator + 1);
  if (signatureLines.length === 0) {
    throw bad('transparency note must carry at least one signature line');
  }
  if (signatureLines.length > MAX_NOTE_SIGNATURES) {
    throw bad(`transparency note must carry at most ${MAX_NOTE_SIGNATURES} signature lines`);
  }
  const origin = nameOf(bodyLines[0], 'transparency note origin');
  const treeSize = decimalOf(bodyLines[1], 'transparency note tree size');
  const rootHash = base64Buffer(bodyLines[2], 'transparency note root hash', 32).toString('hex');
  const extensions = extensionLinesOf(bodyLines.slice(3));
  const signatures: TransparencyNoteSignature[] = [];
  const seen = new Set<string>();
  for (const line of signatureLines) {
    if (!line.startsWith(`${EM_DASH} `)) {
      throw bad('transparency note signature lines must start with an em dash and a space');
    }
    const rest = line.slice(2);
    const space = rest.indexOf(' ');
    if (space <= 0) throw bad('transparency note signature lines must be "— name base64"');
    const name = nameOf(rest.slice(0, space), 'transparency note signature name');
    const payloadText = rest.slice(space + 1);
    const payload = base64Buffer(payloadText, 'transparency note signature payload');
    if (payload.length < 4) {
      throw bad('transparency note signature payload must carry a 4-byte key id');
    }
    const keyId = payload.subarray(0, 4).toString('hex');
    const duplicate = `${name}\u0000${keyId}`;
    if (seen.has(duplicate)) {
      throw bad('transparency note repeats a signature line for one key name and id');
    }
    seen.add(duplicate);
    signatures.push(Object.freeze({ name, keyId, signature: payloadText }));
  }
  const checkpoint = Object.freeze({ origin, treeSize, rootHash, extensions });
  return Object.freeze({
    body: bodyLines.join('\n') + '\n',
    checkpoint,
    signatures: Object.freeze(signatures),
  });
}

function validateLogKey(value: unknown, label: string): string {
  if (typeof value === 'string' && MLDSA_PUBLIC_KEY.test(value)) return value;
  ed25519PublicKey(value, label);
  return value as string;
}

export function validateTransparencyLogs(value: unknown): Readonly<Record<string, string | readonly string[]>> {
  if (!isRecord(value)) throw bad('transparency log keys must be an object');
  const origins = Object.keys(value);
  if (origins.length === 0) throw bad('transparency log keys must name at least one origin');
  const result: Record<string, string | readonly string[]> = {};
  for (const origin of origins) {
    nameOf(origin, 'transparency log origin');
    const entry = value[origin];
    const label = `transparency log key for ${origin}`;
    if (typeof entry === 'string') {
      result[origin] = validateLogKey(entry, label);
    } else if (Array.isArray(entry) && entry.length > 0) {
      const keys: string[] = [];
      for (const key of entry) keys.push(validateLogKey(key, label));
      result[origin] = Object.freeze(keys);
    } else {
      throw bad(`transparency log keys for ${origin} must be a PEM or ML-DSA-44 public key string or a non-empty array`);
    }
  }
  return Object.freeze(result);
}

export function validateTransparencyCosigner(value: unknown): ValidatedTransparencyCosigner {
  const record = recordOf(
    value, ['name', 'keyId', 'publicKey', 'cosign'], ['cosignSubtree'],
    'transparency witness cosigner',
  );
  const name = nameOf(record.name, 'transparency witness cosigner name');
  if (typeof record.keyId !== 'string' || !KEY_ID.test(record.keyId)) {
    throw bad('transparency witness cosigner keyId must be 8 lowercase hex characters');
  }
  if (typeof record.cosign !== 'function') {
    throw bad('transparency witness cosigner must expose cosign()');
  }
  if (typeof record.publicKey === 'string' && /^[0-9a-f]{2624}$/.test(record.publicKey)) {
    const derived = createHash('sha256')
      .update(name, 'utf8')
      .update('\n')
      .update(Buffer.from([0x06]))
      .update(Buffer.from(record.publicKey, 'hex'))
      .digest()
      .subarray(0, 4)
      .toString('hex');
    if (derived !== record.keyId) {
      throw bad('transparency ML-DSA witness cosigner keyId does not match its name and public key');
    }
    if (typeof record.cosignSubtree !== 'function') {
      throw bad('transparency ML-DSA witness cosigner must expose cosignSubtree()');
    }
    return {
      kind: 'ml-dsa-44',
      name,
      keyId: record.keyId,
      cosign: record.cosign as (note: unknown) => string,
      cosignSubtree: record.cosignSubtree as (tree: unknown) => string,
      ed25519Key: null,
      mldsaPublicKey: record.publicKey,
    };
  }
  if (record.cosignSubtree !== undefined) {
    throw bad('transparency Ed25519 witness cosigner cannot sign subtrees');
  }
  const { key, raw } = ed25519PublicKey(record.publicKey, 'transparency witness cosigner publicKey');
  const derived = keyIdBytesOf('cosigner', name, raw).toString('hex');
  if (derived !== record.keyId) {
    throw bad('transparency witness cosigner keyId does not match its name and public key');
  }
  return {
    kind: 'ed25519',
    name,
    keyId: record.keyId,
    cosign: record.cosign as (note: unknown) => string,
    cosignSubtree: null,
    ed25519Key: key,
    mldsaPublicKey: null,
  };
}

function cosignatureInput(checkpoint: TransparencyNoteCheckpoint, timestamp: number): string {
  return [
    'cosignature/v1',
    `time ${timestamp}`,
    checkpoint.origin,
    String(checkpoint.treeSize),
    Buffer.from(checkpoint.rootHash, 'hex').toString('base64'),
    ...checkpoint.extensions,
  ].join('\n') + '\n';
}

function verifyCosignaturePayload(
  checkpoint: TransparencyNoteCheckpoint, payload: Buffer, key: KeyObject,
): number {
  if (payload.length !== 76) throw forged('transparency cosignature payload must be 76 bytes');
  const rawTimestamp = payload.readBigUInt64BE(4);
  if (rawTimestamp > BigInt(MAX_SAFE)) {
    throw forged('transparency cosignature timestamp exceeds the safe integer range');
  }
  const timestamp = Number(rawTimestamp);
  const valid = verifyBytes(
    null,
    Buffer.from(cosignatureInput(checkpoint, timestamp), 'utf8'),
    key,
    payload.subarray(12),
  );
  if (!valid) throw forged('transparency cosignature signature is invalid');
  return timestamp;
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

/** Compute the C2SP signed-note key id for a log signature or cosigner key. */
export function transparencyNoteKeyId(
  role: unknown, name: unknown, publicKeyPem: unknown,
): string {
  if (role !== 'log' && role !== 'cosigner') {
    throw bad('transparency note key role must be "log" or "cosigner"');
  }
  const validName = nameOf(name, 'transparency note key name');
  const { raw } = ed25519PublicKey(publicKeyPem, 'transparency note key public key');
  return keyIdBytesOf(role, validName, raw).toString('hex');
}

/** Format the C2SP checkpoint body (origin, size, root base64, extensions). */
export function encodeTransparencyCheckpointNote(checkpoint: unknown): string {
  return bodyOf(checkpointOf(checkpoint));
}

/** Parse a C2SP signed-note checkpoint strictly; cryptography is verified separately. */
export function parseTransparencySignedNote(note: unknown): ParsedTransparencyNote {
  return parseNoteWithLimit(note, TRANSPARENCY_WITNESS_DEFAULTS.maxNoteBytes);
}

/**
 * Build an Ed25519 log signer that emits C2SP signed-note checkpoints.
 * The private key stays inside the closure; callers receive only signed text.
 */
export function createTransparencyNoteSigner(
  options: TransparencyNoteSignerOptions,
): TransparencyNoteSigner {
  const record = recordOf(
    options, ['origin', 'privateKey'], [], 'transparency note signer options',
  );
  const origin = nameOf(record.origin, 'transparency note signer origin');
  const { key, rawPublic } = ed25519PrivateKey(
    record.privateKey, 'transparency note signer privateKey',
  );
  const keyIdBytes = keyIdBytesOf('log', origin, rawPublic);
  const publicKey = publicPemOf(createPublicKey(key));
  return Object.freeze({
    origin,
    keyId: keyIdBytes.toString('hex'),
    publicKey,
    signCheckpoint(checkpoint: unknown): string {
      const recordInput = recordOf(
        checkpoint, ['treeSize', 'rootHash'], ['extensions'], 'transparency note signer checkpoint',
      );
      const body = bodyOf(checkpointOf({
        origin,
        treeSize: recordInput.treeSize,
        rootHash: recordInput.rootHash,
        ...(recordInput.extensions === undefined ? {} : { extensions: recordInput.extensions }),
      }));
      const signature = signBytes(null, Buffer.from(body, 'utf8'), key);
      const payload = Buffer.concat([keyIdBytes, signature]);
      return `${body}\n${EM_DASH} ${origin} ${payload.toString('base64')}\n`;
    },
  });
}

/**
 * Build an Ed25519 checkpoint cosigner (a witness key) that signs the
 * `cosignature/v1` message with an 8-byte big-endian timestamp.
 */
export function createTransparencyCosigner(
  options: TransparencyCosignerOptions,
): TransparencyCosigner {
  const record = recordOf(
    options, ['name', 'privateKey'], ['now'], 'transparency cosigner options',
  );
  const name = nameOf(record.name, 'transparency cosigner name');
  const { key, rawPublic } = ed25519PrivateKey(
    record.privateKey, 'transparency cosigner privateKey',
  );
  const clock = clockOf(record.now, 'transparency cosigner now');
  const keyIdBytes = keyIdBytesOf('cosigner', name, rawPublic);
  const publicKey = publicPemOf(createPublicKey(key));
  return Object.freeze({
    name,
    keyId: keyIdBytes.toString('hex'),
    publicKey,
    cosign(note: unknown): string {
      const parsed = parseNoteWithLimit(note, TRANSPARENCY_WITNESS_DEFAULTS.maxNoteBytes);
      const timestamp = secondsNowOf(clock, 'transparency cosigner');
      const signature = signBytes(
        null, Buffer.from(cosignatureInput(parsed.checkpoint, timestamp), 'utf8'), key,
      );
      const timestampBytes = Buffer.alloc(8);
      timestampBytes.writeBigUInt64BE(BigInt(timestamp));
      const payload = Buffer.concat([keyIdBytes, timestampBytes, signature]);
      return `${EM_DASH} ${name} ${payload.toString('base64')}\n`;
    },
  });
}

/**
 * Verify that a parsed note carries a valid log signature from one of the
 * trusted keys for its origin. Ed25519 keys use the type 0x01 signature over
 * the note text; ML-DSA-44 keys (2624-character lowercase hex, type 0x06) use
 * a timestamped CosignedSubtree signature whose cosigner name is the log
 * origin. Unknown signatures are ignored; a signature whose name and key id
 * match a trusted key must verify or the note is refused. ML-DSA-44
 * timestamps must not exceed the allowed future skew. Returns the verified
 * signer key ids and the canonical signature lines.
 */
export function verifyTransparencyLogSignatures(
  parsed: ParsedTransparencyNote, logs: unknown, options?: TransparencyCosignatureOptions,
): { readonly origin: string; readonly signerKeyIds: readonly string[]; readonly signatureLines: readonly string[] } {
  const optionRecord = options === undefined
    ? {}
    : recordOf(options, [], ['now', 'maxFutureSkewSeconds'], 'transparency log signature options');
  const clock = clockOf(optionRecord.now, 'transparency log signature now');
  const maxFutureSkew = optionalInteger(
    optionRecord.maxFutureSkewSeconds,
    TRANSPARENCY_WITNESS_DEFAULTS.maxFutureSkewSeconds,
    MAX_FUTURE_SKEW_SECONDS,
    'transparency log signature maxFutureSkewSeconds',
  );
  const trusted = validateTransparencyLogs(logs);
  const origin = parsed.checkpoint.origin;
  if (!Object.hasOwn(trusted, origin)) {
    throw unknownLog(`transparency log origin ${origin} is not trusted`);
  }
  const entry = trusted[origin]!;
  const pems = typeof entry === 'string' ? [entry] : entry;
  const signerKeyIds: string[] = [];
  const signatureLines: string[] = [];
  for (const pem of pems) {
    if (MLDSA_PUBLIC_KEY.test(pem)) {
      const keyId = transparencyMldsaKeyId(origin, pem);
      const matching = parsed.signatures.filter(
        (signature) => signature.name === origin && signature.keyId === keyId,
      );
      if (matching.length === 0) continue;
      const signature = matching[0]!;
      const payload = base64Buffer(signature.signature, 'transparency note signature payload');
      const expectedBytes = TRANSPARENCY_MLDSA_LENGTHS.keyId
        + TRANSPARENCY_MLDSA_LENGTHS.timestamp + TRANSPARENCY_MLDSA_LENGTHS.signature;
      if (payload.length !== expectedBytes) {
        throw forged(`trusted transparency log ML-DSA signature payload must be ${expectedBytes} bytes`);
      }
      const line = `${EM_DASH} ${origin} ${signature.signature}\n`;
      let timestamp: number;
      try {
        timestamp = verifyTransparencyMldsaCosignatureLine({
          name: origin, publicKey: pem, note: `${parsed.body}\n${line}`, line,
        }).timestamp;
      } catch {
        throw forged('trusted transparency log ML-DSA signature is invalid');
      }
      const nowSeconds = secondsNowOf(clock, 'transparency log signature');
      if (timestamp > nowSeconds + maxFutureSkew) {
        throw forged('trusted transparency log ML-DSA signature timestamp is in the future');
      }
      signerKeyIds.push(keyId);
      signatureLines.push(line);
      continue;
    }
    const { key, raw } = ed25519PublicKey(pem, `transparency log key for ${origin}`);
    const keyId = keyIdBytesOf('log', origin, raw).toString('hex');
    const matching = parsed.signatures.filter(
      (signature) => signature.name === origin && signature.keyId === keyId,
    );
    if (matching.length === 0) continue;
    const signature = matching[0]!;
    const payload = base64Buffer(signature.signature, 'transparency note signature payload');
    if (payload.length !== 68) {
      throw forged('trusted transparency log signature payload must be 68 bytes');
    }
    const valid = verifyBytes(
      null, Buffer.from(parsed.body, 'utf8'), key, payload.subarray(4),
    );
    if (!valid) throw forged('trusted transparency log signature is invalid');
    signerKeyIds.push(keyId);
    signatureLines.push(`${EM_DASH} ${origin} ${signature.signature}\n`);
  }
  if (signerKeyIds.length === 0) {
    throw forged('transparency checkpoint has no valid signature from a trusted log key');
  }
  return Object.freeze({
    origin,
    signerKeyIds: Object.freeze(signerKeyIds),
    signatureLines: Object.freeze(signatureLines),
  });
}

/**
 * Verify trusted Ed25519 checkpoint cosignatures present on a parsed note.
 * Unknown witnesses are ignored; a matching trusted witness with an invalid,
 * malformed, or future-dated cosignature fails closed.
 */
export function verifyTransparencyNoteCosignatures(
  parsed: ParsedTransparencyNote, witnesses: unknown, options?: TransparencyCosignatureOptions,
): readonly TransparencyCosignature[] {
  if (!isRecord(witnesses)) throw bad('transparency witnesses must be an object');
  const record = options === undefined
    ? {} : recordOf(options, [], ['now', 'maxFutureSkewSeconds'], 'transparency cosignature options');
  const clock = clockOf(record.now, 'transparency cosignature now');
  const maxFutureSkew = optionalInteger(
    record.maxFutureSkewSeconds,
    TRANSPARENCY_WITNESS_DEFAULTS.maxFutureSkewSeconds,
    MAX_FUTURE_SKEW_SECONDS,
    'transparency cosignature maxFutureSkewSeconds',
  );
  const cosigners: TransparencyCosignature[] = [];
  for (const [name, pem] of Object.entries(witnesses)) {
    const validName = nameOf(name, 'transparency witness name');
    const { key, raw } = ed25519PublicKey(pem, `transparency witness key for ${name}`);
    const keyId = keyIdBytesOf('cosigner', validName, raw).toString('hex');
    const matching = parsed.signatures.filter(
      (signature) => signature.name === validName && signature.keyId === keyId,
    );
    if (matching.length === 0) continue;
    const signature = matching[0]!;
    const payload = base64Buffer(signature.signature, 'transparency note signature payload');
    const timestamp = verifyCosignaturePayload(parsed.checkpoint, payload, key);
    const nowSeconds = secondsNowOf(clock, 'transparency cosignature');
    if (timestamp > nowSeconds + maxFutureSkew) {
      throw forged('transparency cosignature timestamp is in the future');
    }
    cosigners.push(Object.freeze({ name: validName, keyId, timestamp }));
  }
  return Object.freeze(cosigners);
}

/**
 * Verify a C2SP signed-note checkpoint together with a quorum of distinct
 * trusted witness cosignatures. Fails closed with `E_TRANSPARENCY_WITNESS_QUORUM`
 * when fewer than `minWitnesses` trusted witnesses cosigned the checkpoint.
 */
export function verifyTransparencyCosignedCheckpoint(
  note: unknown, options: TransparencyCosignedCheckpointOptions,
): TransparencyCosignedCheckpoint {
  const record = recordOf(
    options, ['logs', 'witnesses'], ['minWitnesses', 'now', 'maxFutureSkewSeconds'],
    'transparency cosigned checkpoint options',
  );
  const minWitnesses = record.minWitnesses === undefined
    ? 1
    : integerOf(record.minWitnesses, 1, MAX_NOTE_SIGNATURES, 'transparency minWitnesses');
  const parsed = parseNoteWithLimit(note, TRANSPARENCY_WITNESS_DEFAULTS.maxNoteBytes);
  const cosignatureOptions = {
    ...(record.now === undefined ? {} : { now: record.now as () => number }),
    ...(record.maxFutureSkewSeconds === undefined
      ? {} : { maxFutureSkewSeconds: record.maxFutureSkewSeconds as number }),
  };
  const verified = verifyTransparencyLogSignatures(parsed, record.logs, cosignatureOptions);
  const cosigners = verifyTransparencyNoteCosignatures(
    parsed, record.witnesses, cosignatureOptions,
  );
  if (cosigners.length < minWitnesses) {
    throw quorumShortfall(
      `checkpoint carries ${cosigners.length} valid witness cosignatures but ${minWitnesses} are required`,
    );
  }
  return Object.freeze({
    checkpoint: parsed.checkpoint,
    logSigners: verified.signerKeyIds,
    cosigners,
  });
}

/** Lowercase hex SHA-256 of a log origin, used by the witness monitoring path. */
export function transparencyOriginHash(origin: unknown): string {
  return createHash('sha256')
    .update(nameOf(origin, 'transparency origin'), 'utf8')
    .digest('hex');
}

export function parseTransparencyAddCheckpointRequest(
  body: unknown, maxNoteBytes: number,
): ParsedTransparencyAddCheckpointRequest {
  if (typeof body !== 'string' || body.length === 0) {
    throw bad('witness add-checkpoint body must be a non-empty string');
  }
  if (Buffer.byteLength(body, 'utf8') > maxNoteBytes + REQUEST_OVERHEAD_BYTES) {
    throw bad('witness add-checkpoint body exceeds the request byte limit');
  }
  if (body.includes('\r')) throw bad('witness add-checkpoint body must use LF line endings');
  if (!body.endsWith('\n')) throw bad('witness add-checkpoint body must end with a newline');
  const lines = body.slice(0, -1).split('\n');
  const separator = lines.indexOf('');
  if (separator < 1) {
    throw bad('witness add-checkpoint needs an old line and an empty separator line');
  }
  const header = lines.slice(0, separator);
  const oldLine = header[0]!;
  if (!oldLine.startsWith('old ')) {
    throw bad('witness add-checkpoint first line must be "old <size>"');
  }
  const oldSize = decimalOf(oldLine.slice(4), 'witness add-checkpoint old size');
  const proofLines = header.slice(1);
  if (proofLines.length > MAX_PROOF_NODES) {
    throw bad(`witness add-checkpoint carries more than ${MAX_PROOF_NODES} proof nodes`);
  }
  const proofHashes = proofLines.map(
    (line) => base64Buffer(line, 'witness consistency proof node', 32).toString('hex'),
  );
  const noteText = lines.slice(separator + 1).join('\n') + '\n';
  const note = parseNoteWithLimit(noteText, maxNoteBytes);
  return { oldSize, proofHashes, note, noteText };
}

export function parseTransparencySignSubtreeRequest(
  body: unknown, maxNoteBytes: number,
): ParsedTransparencySignSubtreeRequest {
  if (typeof body !== 'string' || body.length === 0) {
    throw bad('transparency sign-subtree body must be a non-empty string');
  }
  if (Buffer.byteLength(body, 'utf8') > maxNoteBytes + REQUEST_OVERHEAD_BYTES) {
    throw bad('transparency sign-subtree body exceeds the request byte limit');
  }
  if (body.includes('\r')) throw bad('transparency sign-subtree body must use LF line endings');
  if (!body.endsWith('\n')) throw bad('transparency sign-subtree body must end with a newline');
  const lines = body.slice(0, -1).split('\n');
  const separator = lines.indexOf('');
  if (separator < 2) {
    throw bad('transparency sign-subtree needs a range line, a hash line, and an empty separator line');
  }
  const header = lines.slice(0, separator);
  const rangeLine = header[0]!;
  if (!rangeLine.startsWith('subtree ')) {
    throw bad('transparency sign-subtree first line must be "subtree <start> <end>"');
  }
  const rangeParts = rangeLine.slice('subtree '.length).split(' ');
  if (rangeParts.length !== 2) {
    throw bad('transparency sign-subtree range line must carry a start and an end');
  }
  const start = decimalOf(rangeParts[0], 'transparency sign-subtree start');
  const end = decimalOf(rangeParts[1], 'transparency sign-subtree end');
  if (!isTransparencySubtree(start, end)) {
    throw bad('transparency sign-subtree range must be a valid subtree');
  }
  const subtreeHash = base64Buffer(header[1], 'transparency sign-subtree hash', 32).toString('hex');
  const proofLines = header.slice(2);
  if (proofLines.length > MAX_PROOF_NODES) {
    throw bad(`transparency sign-subtree carries more than ${MAX_PROOF_NODES} proof nodes`);
  }
  const path = proofLines.map(
    (line) => base64Buffer(line, 'witness subtree consistency proof node', 32).toString('hex'),
  );
  const noteText = lines.slice(separator + 1).join('\n') + '\n';
  const note = parseNoteWithLimit(noteText, maxNoteBytes);
  return { start, end, subtreeHash, path, note, noteText };
}

function parseStoredState(
  raw: unknown, originHash: string, maxNoteBytes: number,
): WitnessStoredState {
  const record = recordOf(
    raw, ['schemaVersion', 'origin', 'treeSize', 'rootHash', 'note'], [], 'witness stored state',
  );
  if (record.schemaVersion !== TRANSPARENCY_WITNESS_SCHEMA_VERSION) {
    throw bad('witness stored state schemaVersion must be 1');
  }
  const origin = nameOf(record.origin, 'witness stored state origin');
  if (transparencyOriginHash(origin) !== originHash) {
    throw bad('witness stored state origin does not hash to its record key');
  }
  const treeSize = integerOf(record.treeSize, 0, MAX_SAFE, 'witness stored state treeSize');
  const rootHash = rootHexOf(record.rootHash, 'witness stored state rootHash');
  if (typeof record.note !== 'string') throw bad('witness stored state note must be a string');
  const parsed = parseNoteWithLimit(record.note, maxNoteBytes);
  if (parsed.checkpoint.origin !== origin || parsed.checkpoint.treeSize !== treeSize
    || parsed.checkpoint.rootHash !== rootHash) {
    throw bad('witness stored note disagrees with its recorded head');
  }
  return Object.freeze({
    schemaVersion: TRANSPARENCY_WITNESS_SCHEMA_VERSION, origin, treeSize, rootHash,
    note: record.note,
  });
}

function plainResponse(status: number, body: string): TransparencyWitnessResponse {
  return Object.freeze({
    status,
    headers: Object.freeze({ 'content-type': PLAIN }),
    body,
  });
}

function methodNotAllowed(allow: string): TransparencyWitnessResponse {
  return Object.freeze({
    status: 405,
    headers: Object.freeze({ allow, 'content-type': PLAIN }),
    body: 'method not allowed\n',
  });
}

/**
 * Ask an ML-DSA-44 cosigner for a timestamp-free subtree cosignature and
 * verify that the produced value authenticates the exact requested subtree
 * before returning it. Callers validate the range and consistency proof first.
 */
export function signTransparencySubtreeCosignature(
  cosigner: ValidatedTransparencyCosigner,
  request: TransparencySubtreeSigningInput,
): string {
  const { origin, start, end, hash } = request;
  let produced: unknown;
  try {
    produced = cosigner.cosignSubtree!({ origin, start, end, hash });
    if (typeof produced !== 'string') {
      throw new Error('subtree cosigner returned a non-string');
    }
    verifyTransparencyMldsaSubtreeCosignature({
      name: cosigner.name,
      publicKey: cosigner.mldsaPublicKey,
      origin,
      start,
      end,
      hash,
      signature: produced,
    });
  } catch {
    throw bad('transparency subtree cosigner produced an invalid subtree cosignature');
  }
  return produced;
}

export function validateTransparencyCosignatureLine(
  line: unknown, cosigner: ValidatedTransparencyCosigner, noteText: string,
  checkpoint: TransparencyNoteCheckpoint,
): string {
  const prefix = `${EM_DASH} ${cosigner.name} `;
  if (typeof line !== 'string' || !line.startsWith(prefix) || !line.endsWith('\n')
    || line.indexOf('\n') !== line.length - 1) {
    throw bad('transparency cosigner must return one signature line for its own name');
  }
  if (cosigner.kind === 'ml-dsa-44') {
    try {
      verifyTransparencyMldsaCosignatureLine({
        name: cosigner.name, publicKey: cosigner.mldsaPublicKey, note: noteText, line,
      });
    } catch {
      throw bad('transparency cosigner produced an invalid ML-DSA-44 cosignature');
    }
    return line;
  }
  const payload = base64Buffer(line.slice(prefix.length, -1), 'transparency cosigner payload', 76);
  if (payload.subarray(0, 4).toString('hex') !== cosigner.keyId) {
    throw bad('transparency cosigner payload key id does not match the configured key');
  }
  try {
    verifyCosignaturePayload(checkpoint, payload, cosigner.ed25519Key!);
  } catch {
    throw bad('transparency cosigner produced an invalid cosignature');
  }
  return line;
}

/**
 * Create a transparency-log witness. State is the latest cosigned checkpoint
 * per log, stored behind the injected consensus decision log and advanced with
 * compare-and-set, so checking the old size and persisting the new head happen
 * atomically even when several replicas serve the same witness identity.
 */
export function createTransparencyWitness(
  options: TransparencyWitnessOptions,
): TransparencyWitness {
  const record = recordOf(
    options, ['state', 'logs', 'cosigner'], ['key', 'maxAttempts', 'maxNoteBytes'],
    'transparency witness options',
  );
  if (!isRecord(record.state) || typeof record.state.read !== 'function'
    || typeof record.state.compareAndSet !== 'function') {
    throw bad('transparency witness state must expose read and compareAndSet');
  }
  const state = record.state as unknown as ConsensusDecisionLog;
  const logs = validateTransparencyLogs(record.logs);
  const cosigner = validateTransparencyCosigner(record.cosigner);
  const key = record.key === undefined ? TRANSPARENCY_WITNESS_DEFAULTS.key : record.key;
  if (typeof key !== 'string' || key.trim().length === 0 || key.length > 256) {
    throw bad('transparency witness key must be a non-empty string of at most 256 characters');
  }
  const maxAttempts = record.maxAttempts === undefined
    ? TRANSPARENCY_WITNESS_DEFAULTS.maxAttempts
    : integerOf(record.maxAttempts, 1, TRANSPARENCY_WITNESS_MAX_ATTEMPTS,
      'transparency witness maxAttempts');
  const maxNoteBytes = record.maxNoteBytes === undefined
    ? TRANSPARENCY_WITNESS_DEFAULTS.maxNoteBytes
    : integerOf(record.maxNoteBytes, 256, 1_048_576, 'transparency witness maxNoteBytes');
  const stateKey = (originHash: string): string => `${key}:${originHash}`;

  const addCheckpoint = async (raw: unknown): Promise<TransparencyWitnessResponse> => {
    let request: ParsedTransparencyAddCheckpointRequest;
    try {
      request = parseTransparencyAddCheckpointRequest(raw, maxNoteBytes);
    } catch {
      return plainResponse(TRANSPARENCY_WITNESS_STATUS.BAD_REQUEST, 'malformed add-checkpoint request\n');
    }
    const { oldSize, proofHashes, note, noteText } = request;
    const origin = note.checkpoint.origin;
    if (!Object.hasOwn(logs, origin)) {
      return plainResponse(TRANSPARENCY_WITNESS_STATUS.NOT_FOUND, 'unknown log origin\n');
    }
    let verified: ReturnType<typeof verifyTransparencyLogSignatures>;
    try {
      verified = verifyTransparencyLogSignatures(note, logs);
    } catch {
      return plainResponse(
        TRANSPARENCY_WITNESS_STATUS.FORBIDDEN,
        'checkpoint carries no valid signature from a trusted log key\n',
      );
    }
    if (oldSize > note.checkpoint.treeSize) {
      return plainResponse(
        TRANSPARENCY_WITNESS_STATUS.BAD_REQUEST,
        'old size exceeds the checkpoint tree size\n',
      );
    }
    const originHash = transparencyOriginHash(origin);
    const recordKey = stateKey(originHash);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const rawState = await state.read<unknown>(recordKey);
      const stored = rawState === undefined
        ? null : parseStoredState(rawState, originHash, maxNoteBytes);
      const latestSize = stored === null ? 0 : stored.treeSize;
      if (oldSize !== latestSize) {
        return Object.freeze({
          status: TRANSPARENCY_WITNESS_STATUS.CONFLICT,
          headers: Object.freeze({ 'content-type': LOG_SIZE_TYPE }),
          body: `${latestSize}\n`,
        });
      }
      const treeSize = note.checkpoint.treeSize;
      if (treeSize === 0 && note.checkpoint.rootHash !== EMPTY_ROOT) {
        return plainResponse(
          TRANSPARENCY_WITNESS_STATUS.UNPROCESSABLE,
          'zero-size checkpoint must carry the empty tree root\n',
        );
      }
      if (oldSize === 0) {
        if (proofHashes.length !== 0) {
          return plainResponse(
            TRANSPARENCY_WITNESS_STATUS.UNPROCESSABLE,
            'consistency proof for an empty tree must be empty\n',
          );
        }
      } else {
        try {
          verifyTransparencyConsistency({
            first: oldSize,
            second: treeSize,
            firstRootHash: stored!.rootHash,
            secondRootHash: note.checkpoint.rootHash,
            path: proofHashes,
          });
        } catch {
          return plainResponse(
            TRANSPARENCY_WITNESS_STATUS.UNPROCESSABLE,
            'checkpoint is not consistent with the latest cosigned checkpoint\n',
          );
        }
      }
      let cosignatureLine: string;
      try {
        cosignatureLine = validateTransparencyCosignatureLine(
          cosigner.cosign(noteText), cosigner, noteText, note.checkpoint,
        );
      } catch (error) {
        if (error instanceof SandboxError) throw error;
        throw bad('witness cosigner failed to produce a cosignature');
      }
      const cosignedNote = `${note.body}\n${verified.signatureLines.join('')}${cosignatureLine}`;
      const nextState: WitnessStoredState = Object.freeze({
        schemaVersion: TRANSPARENCY_WITNESS_SCHEMA_VERSION,
        origin,
        treeSize,
        rootHash: note.checkpoint.rootHash,
        note: cosignedNote,
      });
      const outcome = await state.compareAndSet<unknown>(recordKey, rawState, nextState);
      if (outcome.applied) {
        return Object.freeze({
          status: TRANSPARENCY_WITNESS_STATUS.OK,
          headers: Object.freeze({ 'content-type': PLAIN }),
          body: cosignatureLine,
        });
      }
    }
    throw new SandboxError(
      TRANSPARENCY_WITNESS_ERRORS.CONTENDED,
      `witness checkpoint was not ordered after ${maxAttempts} attempts`,
      { origin, maxAttempts },
    );
  };

  const signSubtree = async (raw: unknown): Promise<TransparencyWitnessResponse> => {
    if (cosigner.kind !== 'ml-dsa-44') {
      return plainResponse(TRANSPARENCY_WITNESS_STATUS.NOT_FOUND, 'not found\n');
    }
    let request: ParsedTransparencySignSubtreeRequest;
    try {
      request = parseTransparencySignSubtreeRequest(raw, maxNoteBytes);
    } catch {
      return plainResponse(
        TRANSPARENCY_WITNESS_STATUS.BAD_REQUEST, 'malformed sign-subtree request\n',
      );
    }
    const { start, end, subtreeHash, path, note, noteText } = request;
    const origin = note.checkpoint.origin;
    if (!Object.hasOwn(logs, origin)) {
      return plainResponse(TRANSPARENCY_WITNESS_STATUS.NOT_FOUND, 'unknown log origin\n');
    }
    if (end > note.checkpoint.treeSize) {
      return plainResponse(
        TRANSPARENCY_WITNESS_STATUS.BAD_REQUEST,
        'subtree end exceeds the checkpoint tree size\n',
      );
    }
    if (note.signatures.length !== 1) {
      return plainResponse(
        TRANSPARENCY_WITNESS_STATUS.BAD_REQUEST,
        'reference checkpoint must carry exactly one signature\n',
      );
    }
    const signature = note.signatures[0]!;
    if (signature.name !== cosigner.name || signature.keyId !== cosigner.keyId) {
      return plainResponse(
        TRANSPARENCY_WITNESS_STATUS.FORBIDDEN,
        'reference checkpoint is not signed by this witness\n',
      );
    }
    try {
      verifyTransparencyMldsaCosignatureLine({
        name: cosigner.name,
        publicKey: cosigner.mldsaPublicKey,
        note: noteText,
        line: `${EM_DASH} ${signature.name} ${signature.signature}\n`,
      });
    } catch {
      return plainResponse(
        TRANSPARENCY_WITNESS_STATUS.FORBIDDEN, 'reference checkpoint signature is invalid\n',
      );
    }
    try {
      verifyTransparencySubtreeConsistency({
        start,
        end,
        treeSize: note.checkpoint.treeSize,
        subtreeHash,
        rootHash: note.checkpoint.rootHash,
        path,
      });
    } catch {
      return plainResponse(
        TRANSPARENCY_WITNESS_STATUS.UNPROCESSABLE,
        'subtree consistency proof does not verify\n',
      );
    }
    const line = signTransparencySubtreeCosignature(cosigner, {
      origin, start, end, hash: subtreeHash,
    });
    return Object.freeze({
      status: TRANSPARENCY_WITNESS_STATUS.OK,
      headers: Object.freeze({ 'content-type': PLAIN }),
      body: `${line}\n`,
    });
  };

  const latest = async (origin: string): Promise<TransparencyWitnessCheckpoint | null> => {
    const originHash = transparencyOriginHash(origin);
    const raw = await state.read<unknown>(stateKey(originHash));
    if (raw === undefined) return null;
    const stored = parseStoredState(raw, originHash, maxNoteBytes);
    return Object.freeze({
      origin: stored.origin, treeSize: stored.treeSize, rootHash: stored.rootHash,
      note: stored.note,
    });
  };

  const handle = async (
    request: TransparencyWitnessHttpRequest,
  ): Promise<TransparencyWitnessResponse> => {
    if (!isRecord(request) || typeof request.method !== 'string'
      || typeof request.path !== 'string') {
      throw bad('witness request must carry string method and path');
    }
    if (request.path === '/add-checkpoint') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      return addCheckpoint(request.body);
    }
    if (request.path === '/sign-subtree') {
      if (cosigner.kind !== 'ml-dsa-44') {
        return plainResponse(TRANSPARENCY_WITNESS_STATUS.NOT_FOUND, 'not found\n');
      }
      if (request.method !== 'POST') return methodNotAllowed('POST');
      return signSubtree(request.body);
    }
    const match = ORIGIN_HASH.exec(request.path);
    if (match !== null) {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const originHash = match[1]!;
      const raw = await state.read<unknown>(stateKey(originHash));
      if (raw === undefined) {
        return plainResponse(TRANSPARENCY_WITNESS_STATUS.NOT_FOUND, 'unknown log\n');
      }
      const stored = parseStoredState(raw, originHash, maxNoteBytes);
      return plainResponse(TRANSPARENCY_WITNESS_STATUS.OK, stored.note);
    }
    return plainResponse(TRANSPARENCY_WITNESS_STATUS.NOT_FOUND, 'not found\n');
  };

  return Object.freeze({ addCheckpoint, signSubtree, handle, latest });
}

function tlsMaterialOf(value: unknown): { key: string; cert: string; ca: string | null } | null {
  if (value === undefined || value === null) return null;
  const record = recordOf(value, ['key', 'cert'], ['ca'], 'transparency witness tls options');
  if (typeof record.key !== 'string' || record.key.trim().length === 0
    || typeof record.cert !== 'string' || record.cert.trim().length === 0) {
    throw bad('transparency witness tls key and cert must be non-empty PEM strings');
  }
  if (record.ca !== undefined && record.ca !== null
    && (typeof record.ca !== 'string' || record.ca.trim().length === 0)) {
    throw bad('transparency witness tls ca must be a non-empty PEM string or null');
  }
  return { key: record.key, cert: record.cert, ca: (record.ca as string | undefined) ?? null };
}

/**
 * Start the witness HTTP surface: `POST /add-checkpoint` and
 * `GET /<origin hash>/checkpoint` on a bounded `node:http` listener (or
 * `node:https` with optional mutual TLS when `tls` is supplied).
 */
export async function startTransparencyWitnessServer(
  options: TransparencyWitnessServerOptions,
): Promise<TransparencyWitnessServer> {
  const record = recordOf(
    options, ['witness'], ['host', 'port', 'tls', 'maxBodyBytes'],
    'transparency witness server options',
  );
  if (!isRecord(record.witness) || typeof record.witness.handle !== 'function') {
    throw bad('transparency witness server needs a witness with handle()');
  }
  const witness = record.witness as unknown as TransparencyWitness;
  const host = record.host === undefined ? '127.0.0.1' : record.host;
  if (typeof host !== 'string' || host.length === 0) {
    throw bad('transparency witness server host must be a non-empty string');
  }
  const port = record.port === undefined
    ? 0 : integerOf(record.port, 0, 65_535, 'transparency witness server port');
  const maxBodyBytes = record.maxBodyBytes === undefined
    ? TRANSPARENCY_WITNESS_DEFAULTS.maxHttpBodyBytes
    : integerOf(record.maxBodyBytes, 1, 16_777_216, 'transparency witness server maxBodyBytes');
  const tls = tlsMaterialOf(record.tls);

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      let body = '';
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          const buffer = chunk as Buffer;
          size += buffer.length;
          if (size > maxBodyBytes) {
            res.writeHead(413, { 'content-type': PLAIN });
            res.end('request body too large\n');
            return;
          }
          chunks.push(buffer);
        }
        body = Buffer.concat(chunks).toString('utf8');
        const result = await witness.handle({
          method: req.method as string,
          path: req.url as string,
          body,
        });
        res.writeHead(result.status, {
          ...result.headers,
          'content-length': String(Buffer.byteLength(result.body, 'utf8')),
        });
        res.end(result.body);
      } catch (error) {
        if (retryableWitnessFailure(error)) {
          res.writeHead(503, { 'content-type': PLAIN, 'retry-after': '1' });
          res.end('witness temporarily unavailable\n');
          return;
        }
        res.writeHead(500, { 'content-type': PLAIN });
        res.end('witness internal error\n');
      }
    })();
  };

  const server = tls === null
    ? createHttpServer(listener)
    : createHttpsServer({
      key: tls.key,
      cert: tls.cert,
      ...(tls.ca === null ? {} : { ca: tls.ca, requestCert: true, rejectUnauthorized: true }),
    }, listener);
  const boundPort = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
  return Object.freeze({
    url: `${tls === null ? 'http' : 'https'}://${host}:${boundPort}`,
    port: boundPort,
    close(): Promise<void> {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  });
}
