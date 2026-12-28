// C2SP transparency log mirror protocol (c2sp.org/tlog-mirror v0.1.0).
//
// A mirror is a cosigner that stores a copy of a transparency log and makes
// it available again. Unlike a witness, which only returns a cosignature over
// the latest checkpoint, a mirror must authenticate every uploaded entry
// against a log-signed pending checkpoint before it commits a new mirror
// checkpoint. This module implements the mirror state machine: it accepts
// checkpoints through the witness-compatible `POST /add-checkpoint` endpoint
// (without signing them), authenticates entry packages uploaded through
// `POST /add-entries` using PLANTS subtree consistency proofs against the
// pending checkpoint, stores them behind the same consensus decision-log port
// the other transparency modules use, and returns the mirror's own
// cosignatures only after every package has verified. Entry packages are
// aligned to 256-entry tiles, tickets are HMAC-authenticated so a mirror can
// recover interrupted uploads without trusting client-supplied state, and all
// state transitions use compare-and-set so concurrent uploads cannot roll a
// checkpoint back.

import {
  createHash, createHmac, randomBytes, timingSafeEqual,
} from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConsensusDecisionLog } from './consensus-spend.js';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { verifyTransparencyConsistency } from './transparency-log.js';
import { verifyTransparencySubtreeConsistency } from './transparency-subtree.js';
import {
  parseTransparencyAddCheckpointRequest, parseTransparencySignedNote,
  parseTransparencySignSubtreeRequest, signTransparencySubtreeCosignature,
  transparencyOriginHash, validateTransparencyCosigner,
  validateTransparencyCosignatureLine, validateTransparencyLogs,
  verifyTransparencyLogSignatures,
} from './transparency-witness.js';
import type {
  ParsedTransparencyAddCheckpointRequest, ParsedTransparencyNote,
  ParsedTransparencySignSubtreeRequest, ValidatedTransparencyCosigner,
} from './transparency-witness.js';

export const TRANSPARENCY_MIRROR_SCHEMA_VERSION = 1;
export const TRANSPARENCY_MIRROR_DEFAULTS = Object.freeze({
  key: 'operon.sandbox.transparency-mirror/v1',
  maxAttempts: 8,
  maxNoteBytes: 65_536,
  maxHttpBodyBytes: 4_194_304,
  maxPackages: 32,
  maxEntries: 16_384,
});
export const TRANSPARENCY_MIRROR_MAX_ATTEMPTS = 64;
export const TRANSPARENCY_MIRROR_LIMITS = Object.freeze({
  tileWidth: 256,
  maxPackagesPerRequest: 32,
  maxEntries: 65_536,
  historyLimit: 16,
  maxProofNodes: 63,
});
export const TRANSPARENCY_MIRROR_ERRORS = Object.freeze({
  MALFORMED: SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
  FORGED: SANDBOX_ERRORS.APPROVAL_FORGED,
  MISMATCH: SANDBOX_ERRORS.APPROVAL_MISMATCH,
  UNKNOWN_LOG: 'E_TRANSPARENCY_UNKNOWN_LOG',
  CONTENDED: 'E_SANDBOX_CONSENSUS_CONTENDED',
});
export const TRANSPARENCY_MIRROR_STATUS = Object.freeze({
  OK: 200,
  ACCEPTED: 202,
  BAD_REQUEST: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNPROCESSABLE: 422,
});

const PLAIN = 'text/plain; charset=utf-8';
const LOG_SIZE_TYPE = 'text/x.tlog.size';
const INFO_TYPE = 'text/x.tlog.mirror-info';
const EMPTY_ROOT = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const TILE_WIDTH = TRANSPARENCY_MIRROR_LIMITS.tileWidth;
const HISTORY_LIMIT = TRANSPARENCY_MIRROR_LIMITS.historyLimit;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const TICKET_VERSION = 'mirror-ticket/v1';
const ORIGIN_HASH = /^\/([0-9a-f]{64})\/checkpoint$/;
const HEX = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,15})$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const NAME_FORBIDDEN = /[\p{C}\p{Z}+]/u;
const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);
const EM_DASH = '\u2014';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_MIRROR_ERRORS.MALFORMED, message);

export interface TransparencyMirrorResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface TransparencyMirrorHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: unknown;
  readonly body?: unknown;
}

export interface TransparencyMirrorCheckpoint {
  readonly origin: string;
  readonly treeSize: number;
  readonly rootHash: string;
  readonly note: string;
}

export interface TransparencyMirrorOptions {
  readonly state: ConsensusDecisionLog;
  readonly logs: unknown;
  readonly cosigner: unknown;
  readonly key?: string;
  readonly maxAttempts?: number;
  readonly maxNoteBytes?: number;
  readonly maxPackages?: number;
  readonly maxEntries?: number;
  readonly minimumIndex?: number;
  readonly ticketSecret?: string;
}

export interface TransparencyMirror {
  addCheckpoint(body: unknown): Promise<TransparencyMirrorResponse>;
  addEntries(body: unknown, contentEncoding?: unknown): Promise<TransparencyMirrorResponse>;
  signSubtree(body: unknown): Promise<TransparencyMirrorResponse>;
  handle(request: TransparencyMirrorHttpRequest): Promise<TransparencyMirrorResponse>;
  checkpoint(origin: string): Promise<TransparencyMirrorCheckpoint | null>;
  nextEntry(origin: string): Promise<number | null>;
}

export interface TransparencyMirrorTlsOptions {
  readonly key: string;
  readonly cert: string;
  readonly ca?: string | null;
}

export interface TransparencyMirrorServerOptions {
  readonly mirror: TransparencyMirror;
  readonly host?: string;
  readonly port?: number;
  readonly tls?: TransparencyMirrorTlsOptions | null;
  readonly maxBodyBytes?: number;
}

export interface TransparencyMirrorServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

interface MirrorCheckpointRecord {
  readonly treeSize: number;
  readonly rootHash: string;
  readonly logNote: string;
}

interface MirrorCommitted {
  readonly record: MirrorCheckpointRecord;
  readonly cosignature: string;
}

interface MirrorState {
  readonly origin: string;
  readonly minimumIndex: number;
  readonly mirror: MirrorCommitted | null;
  readonly pending: MirrorCheckpointRecord;
  readonly history: readonly MirrorCheckpointRecord[];
  readonly entries: ReadonlyMap<number, Buffer>;
}

interface MirrorUploadHeader {
  readonly origin: string;
  readonly uploadStart: number;
  readonly uploadEnd: number;
  readonly ticket: Buffer;
  readonly payload: Buffer;
}

interface ParsedMirrorPackage {
  readonly entries: readonly Buffer[];
  readonly hashes: readonly string[];
  readonly nextOffset: number;
}

interface MirrorInfoBody {
  readonly treeSize: number;
  readonly nextEntry: number;
  readonly ticket: string;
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

function rootHexOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || !HEX.test(value)) {
    throw bad(`${label} must be a lowercase 64-character SHA-256 hex digest`);
  }
  return value;
}

function base64Of(value: unknown, label: string): Buffer {
  if (typeof value !== 'string' || !BASE64.test(value)) {
    throw bad(`${label} must be canonical base64`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw bad(`${label} must be canonical base64`);
  return bytes;
}

function checkpointRecordOf(
  value: unknown, origin: string, label: string,
): MirrorCheckpointRecord {
  const record = recordOf(value, ['treeSize', 'rootHash', 'logNote'], [], label);
  const treeSize = integerOf(record.treeSize, 0, MAX_SAFE, `${label} treeSize`);
  const rootHash = rootHexOf(record.rootHash, `${label} rootHash`);
  if (typeof record.logNote !== 'string') throw bad(`${label} logNote must be a string`);
  const parsed = parseTransparencySignedNote(record.logNote);
  if (parsed.checkpoint.origin !== origin || parsed.checkpoint.treeSize !== treeSize
    || parsed.checkpoint.rootHash !== rootHash) {
    throw bad(`${label} logNote disagrees with its recorded head`);
  }
  return Object.freeze({ treeSize, rootHash, logNote: record.logNote });
}

function parseMirrorState(
  raw: unknown, originHash: string, minimumIndex: number,
): MirrorState {
  const record = recordOf(
    raw,
    ['schemaVersion', 'origin', 'minimumIndex', 'mirror', 'mirrorCosignature',
      'pending', 'history', 'entries'],
    [], 'mirror stored state',
  );
  if (record.schemaVersion !== TRANSPARENCY_MIRROR_SCHEMA_VERSION) {
    throw bad('mirror stored state schemaVersion must be 1');
  }
  const origin = nameOf(record.origin, 'mirror stored state origin');
  if (transparencyOriginHash(origin) !== originHash) {
    throw bad('mirror stored state origin does not hash to its record key');
  }
  if (record.minimumIndex !== minimumIndex) {
    throw bad('mirror stored state minimumIndex does not match the configured value');
  }
  let mirror: MirrorCommitted | null = null;
  if (record.mirror === null) {
    if (record.mirrorCosignature !== null) {
      throw bad('mirror stored state without a mirror checkpoint cannot carry a cosignature');
    }
  } else {
    if (typeof record.mirrorCosignature !== 'string') {
      throw bad('mirror stored state mirror cosignature must be a string');
    }
    const mirrorRecord = checkpointRecordOf(
      record.mirror, origin, 'mirror stored mirror checkpoint',
    );
    parseTransparencySignedNote(`${mirrorRecord.logNote}${record.mirrorCosignature}`);
    mirror = Object.freeze({ record: mirrorRecord, cosignature: record.mirrorCosignature });
  }
  if (record.pending === null) throw bad('mirror stored state needs a pending checkpoint');
  const pending = checkpointRecordOf(record.pending, origin, 'mirror stored pending checkpoint');
  if (!Array.isArray(record.history)
    || record.history.length > TRANSPARENCY_MIRROR_LIMITS.historyLimit) {
    throw bad(`mirror stored history must be an array of at most ${HISTORY_LIMIT} checkpoints`);
  }
  const history = record.history.map(
    (item) => checkpointRecordOf(item, origin, 'mirror stored history checkpoint'),
  );
  if (!Array.isArray(record.entries)) throw bad('mirror stored entries must be an array');
  const entries = new Map<number, Buffer>();
  for (const item of record.entries) {
    const entry = recordOf(item, ['index', 'data'], [], 'mirror stored entry');
    const index = integerOf(entry.index, minimumIndex, MAX_SAFE, 'mirror stored entry index');
    if (index >= pending.treeSize) {
      throw bad('mirror stored entry index must be below the pending checkpoint tree size');
    }
    if (entries.has(index)) throw bad('mirror stored state repeats an entry index');
    entries.set(index, base64Of(entry.data, 'mirror stored entry data'));
  }
  return Object.freeze({
    origin,
    minimumIndex,
    mirror,
    pending,
    history: Object.freeze(history),
    entries,
  });
}

function plainStateOf(state: MirrorState): unknown {
  return {
    schemaVersion: TRANSPARENCY_MIRROR_SCHEMA_VERSION,
    origin: state.origin,
    minimumIndex: state.minimumIndex,
    mirror: state.mirror === null ? null : state.mirror.record,
    mirrorCosignature: state.mirror === null ? null : state.mirror.cosignature,
    pending: state.pending,
    history: state.history,
    entries: [...state.entries.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([index, data]) => ({ index, data: data.toString('base64') })),
  };
}

function nextEntryOf(
  mirrorTreeSize: number, minimumIndex: number, entries: ReadonlyMap<number, Buffer>,
): number {
  let next = Math.max(minimumIndex, mirrorTreeSize);
  while (entries.has(next)) next += 1;
  return next;
}

function findCheckpoint(state: MirrorState, treeSize: number): MirrorCheckpointRecord | null {
  if (state.pending.treeSize === treeSize) return state.pending;
  if (state.mirror !== null && state.mirror.record.treeSize === treeSize) {
    return state.mirror.record;
  }
  for (let index = state.history.length - 1; index >= 0; index -= 1) {
    const candidate = state.history[index]!;
    if (candidate.treeSize === treeSize) return candidate;
  }
  return null;
}

function ticketFor(secret: Buffer, originHash: string, treeSize: number): string {
  const token = `${TICKET_VERSION}|${originHash}|${treeSize}`;
  const mac = createHmac('sha256', secret).update(token, 'utf8').digest('hex');
  return Buffer.from(`${token}|${mac}`, 'utf8').toString('base64');
}

function decodeTicket(ticket: Buffer, secret: Buffer, originHash: string): number | null {
  const text = ticket.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(ticket)) return null;
  const parts = text.split('|');
  if (parts.length !== 4) return null;
  const [version, hash, sizeText, macText] = parts as [string, string, string, string];
  if (version !== TICKET_VERSION || hash !== originHash
    || !DECIMAL.test(sizeText) || !HEX.test(macText)) {
    return null;
  }
  const treeSize = Number(sizeText);
  if (!Number.isSafeInteger(treeSize)) return null;
  const expected = createHmac('sha256', secret)
    .update(`${version}|${hash}|${sizeText}`, 'utf8').digest();
  const actual = Buffer.from(macText, 'hex');
  if (!timingSafeEqual(actual, expected)) return null;
  return treeSize;
}

function sha256(parts: readonly Buffer[]): Buffer {
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part);
  return digest.digest();
}

function leafHashOf(data: Buffer): Buffer {
  return sha256([LEAF_PREFIX, data]);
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

function parseUploadHeader(body: Buffer): MirrorUploadHeader {
  if (body.length < 20) throw bad('mirror add-entries body is truncated');
  const originSize = body[0]!;
  const prefixLength = 1 + originSize + 8 + 8 + 2;
  if (body.length < prefixLength) throw bad('mirror add-entries header is truncated');
  const originBytes = body.subarray(1, 1 + originSize);
  const originText = originBytes.toString('utf8');
  if (!Buffer.from(originText, 'utf8').equals(originBytes)) {
    throw bad('mirror add-entries origin must be valid UTF-8');
  }
  const origin = nameOf(originText, 'mirror add-entries origin');
  let offset = 1 + originSize;
  const rawStart = body.readBigUInt64BE(offset);
  offset += 8;
  const rawEnd = body.readBigUInt64BE(offset);
  offset += 8;
  if (rawStart > BigInt(MAX_SAFE) || rawEnd > BigInt(MAX_SAFE)) {
    throw bad('mirror add-entries upload range exceeds the safe integer range');
  }
  const uploadStart = Number(rawStart);
  const uploadEnd = Number(rawEnd);
  if (uploadStart > uploadEnd) throw bad('mirror add-entries upload start exceeds upload end');
  const ticketSize = body.readUInt16BE(offset);
  offset += 2;
  const ticketEnd = offset + ticketSize;
  if (body.length < ticketEnd) throw bad('mirror add-entries ticket is truncated');
  return Object.freeze({
    origin,
    uploadStart,
    uploadEnd,
    ticket: body.subarray(offset, ticketEnd),
    payload: body.subarray(ticketEnd),
  });
}

function parsePackage(
  payload: Buffer, offset: number, count: number,
): ParsedMirrorPackage | null {
  let cursor = offset;
  const entries: Buffer[] = [];
  for (let index = 0; index < count; index += 1) {
    if (cursor + 2 > payload.length) return null;
    const length = payload.readUInt16BE(cursor);
    cursor += 2;
    if (cursor + length > payload.length) return null;
    entries.push(Buffer.from(payload.subarray(cursor, cursor + length)));
    cursor += length;
  }
  if (cursor >= payload.length) return null;
  const numHashes = payload[cursor]!;
  cursor += 1;
  if (numHashes > TRANSPARENCY_MIRROR_LIMITS.maxProofNodes) return null;
  if (cursor + numHashes * 32 > payload.length) return null;
  const hashes: string[] = [];
  for (let index = 0; index < numHashes; index += 1) {
    hashes.push(payload.subarray(cursor, cursor + 32).toString('hex'));
    cursor += 32;
  }
  return Object.freeze({
    entries: Object.freeze(entries),
    hashes: Object.freeze(hashes),
    nextOffset: cursor,
  });
}

function decodeUploadBody(body: unknown, contentEncoding: unknown): Buffer {
  if (!(body instanceof Uint8Array)) throw bad('mirror add-entries body must be bytes');
  const bytes = Buffer.from(body);
  if (contentEncoding === undefined) return bytes;
  if (typeof contentEncoding !== 'string' || contentEncoding.toLowerCase() !== 'gzip') {
    throw bad('mirror add-entries content-encoding must be gzip');
  }
  try {
    return gunzipSync(bytes);
  } catch {
    throw bad('mirror add-entries gzip body is invalid');
  }
}

function plainResponse(status: number, body: string): TransparencyMirrorResponse {
  return Object.freeze({
    status,
    headers: Object.freeze({ 'content-type': PLAIN }),
    body,
  });
}

function methodNotAllowed(allow: string): TransparencyMirrorResponse {
  return Object.freeze({
    status: 405,
    headers: Object.freeze({ allow, 'content-type': PLAIN }),
    body: 'method not allowed\n',
  });
}

function infoResponse(status: number, info: MirrorInfoBody): TransparencyMirrorResponse {
  return Object.freeze({
    status,
    headers: Object.freeze({ 'content-type': INFO_TYPE }),
    body: `${info.treeSize}\n${info.nextEntry}\n${info.ticket}\n`,
  });
}

function headerOf(headers: unknown, name: string): string | undefined {
  if (headers === undefined) return undefined;
  if (!isRecord(headers)) throw bad('mirror request headers must be an object');
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    if (typeof value !== 'string') throw bad('mirror request header values must be strings');
    return value;
  }
  return undefined;
}

function parseSignedCheckpoint(note: string): ParsedTransparencyNote {
  return parseTransparencySignedNote(note);
}

/**
 * Create a C2SP transparency log mirror. State per source log lives behind the
 * injected consensus decision log: the latest log-signed pending checkpoint,
 * the committed mirror checkpoint with its cosignature, a bounded history of
 * recent pending checkpoints, and the stored entries. Every update is applied
 * with compare-and-set so concurrent uploads and checkpoint updates never roll
 * the mirror checkpoint back.
 */
export function createTransparencyMirror(
  options: TransparencyMirrorOptions,
): TransparencyMirror {
  const record = recordOf(
    options, ['state', 'logs', 'cosigner'],
    ['key', 'maxAttempts', 'maxNoteBytes', 'maxPackages', 'maxEntries',
      'minimumIndex', 'ticketSecret'],
    'transparency mirror options',
  );
  if (!isRecord(record.state) || typeof record.state.read !== 'function'
    || typeof record.state.compareAndSet !== 'function') {
    throw bad('transparency mirror state must expose read and compareAndSet');
  }
  const state = record.state as unknown as ConsensusDecisionLog;
  const logs = validateTransparencyLogs(record.logs);
  const cosigner: ValidatedTransparencyCosigner = validateTransparencyCosigner(record.cosigner);
  const key = record.key === undefined ? TRANSPARENCY_MIRROR_DEFAULTS.key : record.key;
  if (typeof key !== 'string' || key.trim().length === 0 || key.length > 256) {
    throw bad('transparency mirror key must be a non-empty string of at most 256 characters');
  }
  const maxAttempts = record.maxAttempts === undefined
    ? TRANSPARENCY_MIRROR_DEFAULTS.maxAttempts
    : integerOf(record.maxAttempts, 1, TRANSPARENCY_MIRROR_MAX_ATTEMPTS,
      'transparency mirror maxAttempts');
  const maxNoteBytes = record.maxNoteBytes === undefined
    ? TRANSPARENCY_MIRROR_DEFAULTS.maxNoteBytes
    : integerOf(record.maxNoteBytes, 256, TRANSPARENCY_MIRROR_DEFAULTS.maxNoteBytes,
      'transparency mirror maxNoteBytes');
  const maxPackages = record.maxPackages === undefined
    ? TRANSPARENCY_MIRROR_DEFAULTS.maxPackages
    : integerOf(record.maxPackages, 1, TRANSPARENCY_MIRROR_LIMITS.maxPackagesPerRequest,
      'transparency mirror maxPackages');
  const maxEntries = record.maxEntries === undefined
    ? TRANSPARENCY_MIRROR_DEFAULTS.maxEntries
    : integerOf(record.maxEntries, 1, TRANSPARENCY_MIRROR_LIMITS.maxEntries,
      'transparency mirror maxEntries');
  const minimumIndex = record.minimumIndex === undefined
    ? 0
    : integerOf(record.minimumIndex, 0, MAX_SAFE, 'transparency mirror minimumIndex');
  if (minimumIndex % TILE_WIDTH !== 0) {
    throw bad('transparency mirror minimumIndex must be a multiple of 256');
  }
  let ticketSecret: Buffer;
  if (record.ticketSecret === undefined) {
    ticketSecret = randomBytes(32);
  } else {
    if (typeof record.ticketSecret !== 'string'
      || record.ticketSecret.length === 0 || record.ticketSecret.length > 1024) {
      throw bad('transparency mirror ticketSecret must be a non-empty string of at most 1024 characters');
    }
    ticketSecret = createHash('sha256').update(record.ticketSecret, 'utf8').digest();
  }
  const stateKey = (originHash: string): string => `${key}:${originHash}`;

  const addCheckpoint = async (raw: unknown): Promise<TransparencyMirrorResponse> => {
    let request: ParsedTransparencyAddCheckpointRequest;
    try {
      request = parseTransparencyAddCheckpointRequest(raw, maxNoteBytes);
    } catch {
      return plainResponse(
        TRANSPARENCY_MIRROR_STATUS.BAD_REQUEST, 'malformed add-checkpoint request\n',
      );
    }
    const { oldSize, proofHashes, note } = request;
    const origin = note.checkpoint.origin;
    if (!Object.hasOwn(logs, origin)) {
      return plainResponse(TRANSPARENCY_MIRROR_STATUS.NOT_FOUND, 'unknown log origin\n');
    }
    let verified: ReturnType<typeof verifyTransparencyLogSignatures>;
    try {
      verified = verifyTransparencyLogSignatures(note, logs);
    } catch {
      return plainResponse(
        TRANSPARENCY_MIRROR_STATUS.FORBIDDEN,
        'checkpoint carries no valid signature from a trusted log key\n',
      );
    }
    if (oldSize > note.checkpoint.treeSize) {
      return plainResponse(
        TRANSPARENCY_MIRROR_STATUS.BAD_REQUEST,
        'old size exceeds the checkpoint tree size\n',
      );
    }
    const originHash = transparencyOriginHash(origin);
    const recordKey = stateKey(originHash);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const rawState = await state.read<unknown>(recordKey);
      const current = rawState === undefined
        ? null : parseMirrorState(rawState, originHash, minimumIndex);
      const latestSize = current === null ? 0 : current.pending.treeSize;
      if (oldSize !== latestSize) {
        return Object.freeze({
          status: TRANSPARENCY_MIRROR_STATUS.CONFLICT,
          headers: Object.freeze({ 'content-type': LOG_SIZE_TYPE }),
          body: `${latestSize}\n`,
        });
      }
      const treeSize = note.checkpoint.treeSize;
      if (treeSize === 0 && note.checkpoint.rootHash !== EMPTY_ROOT) {
        return plainResponse(
          TRANSPARENCY_MIRROR_STATUS.UNPROCESSABLE,
          'zero-size checkpoint must carry the empty tree root\n',
        );
      }
      if (oldSize === 0) {
        if (proofHashes.length !== 0) {
          return plainResponse(
            TRANSPARENCY_MIRROR_STATUS.UNPROCESSABLE,
            'consistency proof for an empty tree must be empty\n',
          );
        }
      } else {
        try {
          verifyTransparencyConsistency({
            first: oldSize,
            second: treeSize,
            firstRootHash: current!.pending.rootHash,
            secondRootHash: note.checkpoint.rootHash,
            path: proofHashes,
          });
        } catch {
          return plainResponse(
            TRANSPARENCY_MIRROR_STATUS.UNPROCESSABLE,
            'checkpoint is not consistent with the latest pending checkpoint\n',
          );
        }
      }
      const logNote = `${note.body}\n${verified.signatureLines.join('')}`;
      const newPending: MirrorCheckpointRecord = Object.freeze({
        treeSize,
        rootHash: note.checkpoint.rootHash,
        logNote,
      });
      const nextState: MirrorState = current === null
        ? {
          origin,
          minimumIndex,
          mirror: null,
          pending: newPending,
          history: Object.freeze([]),
          entries: new Map(),
        }
        : {
          ...current,
          pending: newPending,
          history: Object.freeze([...current.history, current.pending].slice(-HISTORY_LIMIT)),
        };
      const outcome = await state.compareAndSet<unknown>(
        recordKey, rawState, plainStateOf(nextState),
      );
      if (outcome.applied) {
        return plainResponse(TRANSPARENCY_MIRROR_STATUS.OK, '');
      }
    }
    throw new SandboxError(
      TRANSPARENCY_MIRROR_ERRORS.CONTENDED,
      `mirror checkpoint was not ordered after ${maxAttempts} attempts`,
      { origin, maxAttempts },
    );
  };

  const addEntries = async (
    raw: unknown, contentEncoding?: unknown,
  ): Promise<TransparencyMirrorResponse> => {
    let body: Buffer;
    try {
      body = decodeUploadBody(raw, contentEncoding);
    } catch {
      return plainResponse(
        TRANSPARENCY_MIRROR_STATUS.BAD_REQUEST, 'malformed add-entries request\n',
      );
    }
    let header: MirrorUploadHeader;
    try {
      header = parseUploadHeader(body);
    } catch {
      return plainResponse(
        TRANSPARENCY_MIRROR_STATUS.BAD_REQUEST, 'malformed add-entries request\n',
      );
    }
    const { origin, uploadStart, uploadEnd, ticket, payload } = header;
    if (!Object.hasOwn(logs, origin)) {
      return plainResponse(TRANSPARENCY_MIRROR_STATUS.NOT_FOUND, 'unknown log origin\n');
    }
    const originHash = transparencyOriginHash(origin);
    const recordKey = stateKey(originHash);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const rawState = await state.read<unknown>(recordKey);
      if (rawState === undefined) {
        return plainResponse(
          TRANSPARENCY_MIRROR_STATUS.UNPROCESSABLE,
          'mirror has no pending checkpoint for this log\n',
        );
      }
      const current = parseMirrorState(rawState, originHash, minimumIndex);
      const pending = current.pending;
      let selected: MirrorCheckpointRecord | null;
      const conflictInfo = (treeSize: number): TransparencyMirrorResponse => {
        const next = nextEntryOf(
          current.mirror === null ? 0 : current.mirror.record.treeSize,
          minimumIndex, current.entries,
        );
        return infoResponse(TRANSPARENCY_MIRROR_STATUS.CONFLICT, {
          treeSize,
          nextEntry: next,
          ticket: ticketFor(ticketSecret, originHash, treeSize),
        });
      };
      if (ticket.length === 0) {
        selected = findCheckpoint(current, uploadEnd);
        if (selected === null) return conflictInfo(pending.treeSize);
      } else {
        const ticketSize = decodeTicket(ticket, ticketSecret, originHash);
        if (ticketSize === null || ticketSize !== uploadEnd) {
          return conflictInfo(pending.treeSize);
        }
        selected = findCheckpoint(current, uploadEnd);
        if (selected === null) return conflictInfo(pending.treeSize);
      }
      const mirrorSize = current.mirror === null ? 0 : current.mirror.record.treeSize;
      if (uploadEnd < mirrorSize) return conflictInfo(pending.treeSize);
      const nextBefore = nextEntryOf(mirrorSize, minimumIndex, current.entries);
      if (uploadStart > nextBefore) return conflictInfo(uploadEnd);
      if (uploadStart < minimumIndex) return conflictInfo(uploadEnd);
      if (Math.min(uploadEnd, nextBefore) - uploadStart > maxPackages * TILE_WIDTH) {
        return conflictInfo(uploadEnd);
      }
      if (uploadEnd - minimumIndex > maxEntries) return conflictInfo(uploadEnd);
      const roundedStart = Math.floor(uploadStart / TILE_WIDTH) * TILE_WIDTH;
      const roundedEnd = Math.ceil(uploadEnd / TILE_WIDTH) * TILE_WIDTH;
      const numPackages = uploadStart === uploadEnd
        ? 0 : (roundedEnd - roundedStart) / TILE_WIDTH;
      if (numPackages > maxPackages) return conflictInfo(uploadEnd);
      const entries = new Map(current.entries);
      let offset = 0;
      let verifiedCount = 0;
      let failure: string | null = null;
      for (let packageIndex = 0; packageIndex < numPackages; packageIndex += 1) {
        const subtreeStart = roundedStart + packageIndex * TILE_WIDTH;
        const packageStart = Math.max(uploadStart, subtreeStart);
        const packageEnd = Math.min(uploadEnd, subtreeStart + TILE_WIDTH);
        const parsed = parsePackage(payload, offset, packageEnd - packageStart);
        if (parsed === null) break;
        const leaves: Buffer[] = [];
        let missing = false;
        for (let index = subtreeStart; index < packageEnd; index += 1) {
          if (index >= packageStart) {
            leaves.push(leafHashOf(parsed.entries[index - packageStart]!));
          } else {
            const existing = current.entries.get(index);
            if (existing === undefined) {
              missing = true;
              break;
            }
            leaves.push(leafHashOf(existing));
          }
        }
        if (missing) {
          failure = 'mirror cannot reconstruct the subtree for this package\n';
          break;
        }
        try {
          verifyTransparencySubtreeConsistency({
            start: subtreeStart,
            end: packageEnd,
            treeSize: uploadEnd,
            subtreeHash: mthRange(leaves, 0, leaves.length).toString('hex'),
            rootHash: selected.rootHash,
            path: parsed.hashes,
          });
        } catch {
          failure = 'package subtree consistency proof does not verify\n';
          break;
        }
        for (let index = 0; index < parsed.entries.length; index += 1) {
          const entryIndex = packageStart + index;
          if (!entries.has(entryIndex)) entries.set(entryIndex, parsed.entries[index]!);
        }
        verifiedCount += 1;
        offset = parsed.nextOffset;
      }
      if (failure !== null) {
        if (verifiedCount === 0) {
          return plainResponse(TRANSPARENCY_MIRROR_STATUS.UNPROCESSABLE, failure);
        }
        const nextState: MirrorState = { ...current, entries };
        const outcome = await state.compareAndSet<unknown>(
          recordKey, rawState, plainStateOf(nextState),
        );
        if (!outcome.applied) continue;
        return plainResponse(TRANSPARENCY_MIRROR_STATUS.UNPROCESSABLE, failure);
      }
      if (verifiedCount !== numPackages) {
        if (verifiedCount === 0) {
          return plainResponse(
            TRANSPARENCY_MIRROR_STATUS.BAD_REQUEST,
            'add-entries request carries no verifiable package\n',
          );
        }
        const nextState: MirrorState = { ...current, entries };
        const outcome = await state.compareAndSet<unknown>(
          recordKey, rawState, plainStateOf(nextState),
        );
        if (!outcome.applied) continue;
        return infoResponse(TRANSPARENCY_MIRROR_STATUS.ACCEPTED, {
          treeSize: uploadEnd,
          nextEntry: nextEntryOf(mirrorSize, minimumIndex, entries),
          ticket: ticketFor(ticketSecret, originHash, uploadEnd),
        });
      }
      if (offset !== payload.length) {
        return plainResponse(
          TRANSPARENCY_MIRROR_STATUS.BAD_REQUEST,
          'add-entries request carries trailing bytes\n',
        );
      }
      const cosignature = validateTransparencyCosignatureLine(
        cosigner.cosign(selected.logNote),
        cosigner,
        selected.logNote,
        parseSignedCheckpoint(selected.logNote).checkpoint,
      );
      const committed: MirrorState = {
        ...current,
        mirror: Object.freeze({ record: selected, cosignature }),
        entries,
      };
      const outcome = await state.compareAndSet<unknown>(
        recordKey, rawState, plainStateOf(committed),
      );
      if (!outcome.applied) continue;
      return plainResponse(TRANSPARENCY_MIRROR_STATUS.OK, cosignature);
    }
    throw new SandboxError(
      TRANSPARENCY_MIRROR_ERRORS.CONTENDED,
      `mirror entries were not ordered after ${maxAttempts} attempts`,
      { origin, maxAttempts },
    );
  };

  const signSubtree = async (raw: unknown): Promise<TransparencyMirrorResponse> => {
    if (cosigner.kind !== 'ml-dsa-44') {
      return plainResponse(TRANSPARENCY_MIRROR_STATUS.NOT_FOUND, 'not found\n');
    }
    let request: ParsedTransparencySignSubtreeRequest;
    try {
      request = parseTransparencySignSubtreeRequest(raw, maxNoteBytes);
    } catch {
      return plainResponse(
        TRANSPARENCY_MIRROR_STATUS.BAD_REQUEST, 'malformed sign-subtree request\n',
      );
    }
    const { start, end, subtreeHash, path, note, noteText } = request;
    const origin = note.checkpoint.origin;
    if (!Object.hasOwn(logs, origin)) {
      return plainResponse(TRANSPARENCY_MIRROR_STATUS.NOT_FOUND, 'unknown log origin\n');
    }
    if (end > note.checkpoint.treeSize) {
      return plainResponse(
        TRANSPARENCY_MIRROR_STATUS.BAD_REQUEST,
        'subtree end exceeds the checkpoint tree size\n',
      );
    }
    if (note.signatures.length !== 1) {
      return plainResponse(
        TRANSPARENCY_MIRROR_STATUS.BAD_REQUEST,
        'reference checkpoint must carry exactly one signature\n',
      );
    }
    const signature = note.signatures[0]!;
    if (signature.name !== cosigner.name || signature.keyId !== cosigner.keyId) {
      return plainResponse(
        TRANSPARENCY_MIRROR_STATUS.FORBIDDEN,
        'reference checkpoint is not signed by this mirror\n',
      );
    }
    try {
      validateTransparencyCosignatureLine(
        `${EM_DASH} ${signature.name} ${signature.signature}\n`,
        cosigner, noteText, note.checkpoint,
      );
    } catch {
      return plainResponse(
        TRANSPARENCY_MIRROR_STATUS.FORBIDDEN, 'reference checkpoint signature is invalid\n',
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
        TRANSPARENCY_MIRROR_STATUS.UNPROCESSABLE,
        'subtree consistency proof does not verify\n',
      );
    }
    const line = signTransparencySubtreeCosignature(cosigner, {
      origin, start, end, hash: subtreeHash,
    });
    return plainResponse(TRANSPARENCY_MIRROR_STATUS.OK, `${line}\n`);
  };

  const readCheckpoint = async (origin: string): Promise<TransparencyMirrorCheckpoint | null> => {
    const originHash = transparencyOriginHash(origin);
    const rawState = await state.read<unknown>(stateKey(originHash));
    if (rawState === undefined) return null;
    const current = parseMirrorState(rawState, originHash, minimumIndex);
    if (current.mirror === null) return null;
    return Object.freeze({
      origin: current.origin,
      treeSize: current.mirror.record.treeSize,
      rootHash: current.mirror.record.rootHash,
      note: `${current.mirror.record.logNote}${current.mirror.cosignature}`,
    });
  };

  const readNextEntry = async (origin: string): Promise<number | null> => {
    const originHash = transparencyOriginHash(origin);
    const rawState = await state.read<unknown>(stateKey(originHash));
    if (rawState === undefined) return null;
    const current = parseMirrorState(rawState, originHash, minimumIndex);
    return nextEntryOf(
      current.mirror === null ? 0 : current.mirror.record.treeSize,
      minimumIndex, current.entries,
    );
  };

  const handle = async (
    request: TransparencyMirrorHttpRequest,
  ): Promise<TransparencyMirrorResponse> => {
    if (!isRecord(request) || typeof request.method !== 'string'
      || typeof request.path !== 'string') {
      throw bad('mirror request must carry string method and path');
    }
    if (request.path === '/add-checkpoint') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      const body = request.body instanceof Uint8Array
        ? Buffer.from(request.body).toString('utf8') : request.body;
      return addCheckpoint(body);
    }
    if (request.path === '/add-entries') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      return addEntries(request.body, headerOf(request.headers, 'content-encoding'));
    }
    if (request.path === '/sign-subtree') {
      if (cosigner.kind !== 'ml-dsa-44') {
        return plainResponse(TRANSPARENCY_MIRROR_STATUS.NOT_FOUND, 'not found\n');
      }
      if (request.method !== 'POST') return methodNotAllowed('POST');
      const body = request.body instanceof Uint8Array
        ? Buffer.from(request.body).toString('utf8') : request.body;
      return signSubtree(body);
    }
    const match = ORIGIN_HASH.exec(request.path);
    if (match !== null) {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const originHash = match[1]!;
      const rawState = await state.read<unknown>(stateKey(originHash));
      if (rawState === undefined) {
        return plainResponse(TRANSPARENCY_MIRROR_STATUS.NOT_FOUND, 'unknown log\n');
      }
      const current = parseMirrorState(rawState, originHash, minimumIndex);
      if (current.mirror === null) {
        return plainResponse(TRANSPARENCY_MIRROR_STATUS.NOT_FOUND, 'no mirror checkpoint\n');
      }
      return plainResponse(
        TRANSPARENCY_MIRROR_STATUS.OK,
        `${current.mirror.record.logNote}${current.mirror.cosignature}`,
      );
    }
    return plainResponse(TRANSPARENCY_MIRROR_STATUS.NOT_FOUND, 'not found\n');
  };

  return Object.freeze({
    addCheckpoint,
    addEntries,
    signSubtree,
    handle,
    checkpoint: readCheckpoint,
    nextEntry: readNextEntry,
  });
}

function tlsMaterialOf(value: unknown): { key: string; cert: string; ca: string | null } | null {
  if (value === undefined || value === null) return null;
  const record = recordOf(value, ['key', 'cert'], ['ca'], 'transparency mirror tls options');
  if (typeof record.key !== 'string' || record.key.trim().length === 0
    || typeof record.cert !== 'string' || record.cert.trim().length === 0) {
    throw bad('transparency mirror tls key and cert must be non-empty PEM strings');
  }
  if (record.ca !== undefined && record.ca !== null
    && (typeof record.ca !== 'string' || record.ca.trim().length === 0)) {
    throw bad('transparency mirror tls ca must be a non-empty PEM string or null');
  }
  return { key: record.key, cert: record.cert, ca: (record.ca as string | undefined) ?? null };
}

/**
 * Start the mirror HTTP surface: `POST /add-checkpoint`, `POST /add-entries`
 * (binary bodies, including `Content-Encoding: gzip`) and
 * `GET /<origin hash>/checkpoint` on a bounded `node:http` listener (or
 * `node:https` with optional mutual TLS when `tls` is supplied).
 */
export async function startTransparencyMirrorServer(
  options: TransparencyMirrorServerOptions,
): Promise<TransparencyMirrorServer> {
  const record = recordOf(
    options, ['mirror'], ['host', 'port', 'tls', 'maxBodyBytes'],
    'transparency mirror server options',
  );
  if (!isRecord(record.mirror) || typeof record.mirror.handle !== 'function') {
    throw bad('transparency mirror server needs a mirror with handle()');
  }
  const mirror = record.mirror as unknown as TransparencyMirror;
  const host = record.host === undefined ? '127.0.0.1' : record.host;
  if (typeof host !== 'string' || host.length === 0) {
    throw bad('transparency mirror server host must be a non-empty string');
  }
  const port = record.port === undefined
    ? 0 : integerOf(record.port, 0, 65_535, 'transparency mirror server port');
  const maxBodyBytes = record.maxBodyBytes === undefined
    ? TRANSPARENCY_MIRROR_DEFAULTS.maxHttpBodyBytes
    : integerOf(record.maxBodyBytes, 1, 67_108_864, 'transparency mirror server maxBodyBytes');
  const tls = tlsMaterialOf(record.tls);

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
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
        const result = await mirror.handle({
          method: req.method as string,
          path: req.url as string,
          headers: req.headers,
          body: Buffer.concat(chunks),
        });
        res.writeHead(result.status, {
          ...result.headers,
          'content-length': String(Buffer.byteLength(result.body, 'utf8')),
        });
        res.end(result.body);
      } catch {
        res.writeHead(500, { 'content-type': PLAIN });
        res.end('mirror internal error\n');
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
