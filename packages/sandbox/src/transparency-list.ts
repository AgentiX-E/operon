// C2SP transparency log lists (tlog-list, logs/v0).
//
// A log list is a line-terminated directory of transparency logs: a `logs/v0`
// header followed by fixed-order records of `vkey`, optional `origin`, `qpd`
// (add-checkpoint requests allowed per day), and `contact`, separated by
// comments and blank lines. c2sp.org/tlog-list defines this format so clients
// can discover log verification keys and published rate limits instead of
// pinning them. This module parses and formats lists strictly, validates every
// vkey (Ed25519 type 0x01 or ML-DSA-44 type 0x06 in the log role) and origin,
// and verifies a signed checkpoint against the listed log key.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { parseTransparencyVKey } from './transparency-policy.js';
import type { TransparencyVKey } from './transparency-policy.js';
import {
  parseTransparencySignedNote, verifyTransparencyLogSignatures,
} from './transparency-witness.js';
import type { TransparencyNoteCheckpoint } from './transparency-witness.js';

export const TRANSPARENCY_LIST_SCHEMA = 'logs/v0';
export const TRANSPARENCY_LIST_LIMITS = Object.freeze({
  maxLogs: 1_024,
  maxLineBytes: 8_192,
  maxBytes: 1_048_576,
});
export const TRANSPARENCY_LIST_ERRORS = Object.freeze({
  MALFORMED: SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
  UNKNOWN_LOG: 'E_TRANSPARENCY_UNKNOWN_LOG',
});

const MAX_FUTURE_SKEW_SECONDS = 86_400;
const MAX_QPD = 2_147_483_648;
const NAME_FORBIDDEN = /[\p{C}\p{Z}+]/u;
const QPD = /^[1-9][0-9]*$/;
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/;

export interface TransparencyListLog {
  readonly key: TransparencyVKey;
  readonly origin: string;
  readonly explicitOrigin: boolean;
  readonly qpd: number;
  readonly contact: string;
}

export interface TransparencyList {
  readonly schema: typeof TRANSPARENCY_LIST_SCHEMA;
  readonly logs: readonly TransparencyListLog[];
}

export interface TransparencyListCheckpointOptions {
  readonly now?: () => number;
  readonly maxFutureSkewSeconds?: number;
}

export interface VerifiedTransparencyListCheckpoint {
  readonly checkpoint: TransparencyNoteCheckpoint;
  readonly logOrigin: string;
  readonly log: TransparencyListLog;
  readonly logSignerKeyIds: readonly string[];
}

interface PendingLog {
  readonly key: TransparencyVKey;
  origin: string;
  explicitOrigin: boolean;
  qpd: number | null;
}

type ListStage = 'header' | 'vkey' | 'after-vkey' | 'after-origin' | 'after-qpd';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_LIST_ERRORS.MALFORMED, message);

const unknownLog = (message: string): SandboxError =>
  new SandboxError(TRANSPARENCY_LIST_ERRORS.UNKNOWN_LOG, message);

function optionsRecordOf(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw bad(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (key !== 'now' && key !== 'maxFutureSkewSeconds') {
      throw bad(`${label} does not accept ${key}`);
    }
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

function isWellFormedText(value: string): boolean {
  return (value as unknown as { isWellFormed(): boolean }).isWellFormed();
}

function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

function qpdTokenOf(value: string, label: string): number {
  if (!QPD.test(value)) {
    throw bad(`${label} must be a positive decimal integer without leading zeros`);
  }
  const qpd = Number(value);
  if (!Number.isSafeInteger(qpd) || qpd >= MAX_QPD) {
    throw bad(`${label} must be in the range [1, 2^31)`);
  }
  return qpd;
}

function qpdNumberOf(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value >= MAX_QPD) {
    throw bad(`${label} must be an integer in the range [1, 2^31)`);
  }
  return value;
}

function trimmedLineOf(raw: string, lineNumber: number): string | null {
  if (Buffer.byteLength(raw, 'utf8') > TRANSPARENCY_LIST_LIMITS.maxLineBytes) {
    throw bad(`transparency list line ${lineNumber} exceeds ${TRANSPARENCY_LIST_LIMITS.maxLineBytes} bytes`);
  }
  let start = 0;
  while (start < raw.length && isSpace(raw.charCodeAt(start))) start += 1;
  if (start === raw.length) return null;
  if (raw.charCodeAt(start) === 0x23) return null;
  let end = raw.length;
  while (end > start && isSpace(raw.charCodeAt(end - 1))) end -= 1;
  return raw.slice(start, end);
}

function directiveOf(line: string): { readonly key: string; readonly value: string } {
  let index = 0;
  while (index < line.length && !isSpace(line.charCodeAt(index))) index += 1;
  const key = line.slice(0, index);
  while (index < line.length && isSpace(line.charCodeAt(index))) index += 1;
  return { key, value: line.slice(index) };
}

function singleTokenOf(value: string, label: string, lineNumber: number): string {
  if (value.length === 0) {
    throw bad(`transparency list line ${lineNumber}: ${label} must have a value`);
  }
  for (let index = 0; index < value.length; index += 1) {
    if (isSpace(value.charCodeAt(index))) {
      throw bad(`transparency list line ${lineNumber}: ${label} must be a single token`);
    }
  }
  return value;
}

function canonicalLogOf(
  value: unknown, index: number, origins: Set<string>,
): TransparencyListLog {
  const label = `transparency list log[${index}]`;
  if (!isRecord(value)) throw bad(`${label} must be an object`);
  const keyRecord = value.key;
  if (!isRecord(keyRecord) || typeof keyRecord.text !== 'string') {
    throw bad(`${label} needs a log vkey`);
  }
  const key = parseTransparencyVKey(keyRecord.text, 'log');
  const explicitOrigin = value.explicitOrigin;
  if (typeof explicitOrigin !== 'boolean') {
    throw bad(`${label} explicitOrigin must be a boolean`);
  }
  let origin: string;
  if (explicitOrigin) {
    origin = nameOf(value.origin, `${label} origin`);
  } else {
    if (value.origin !== key.name) {
      throw bad(`${label} origin must equal the vkey key name when explicitOrigin is false`);
    }
    origin = key.name;
  }
  if (origins.has(origin)) throw bad(`${label} origin ${origin} is already listed`);
  origins.add(origin);
  const qpd = qpdNumberOf(value.qpd, `${label} qpd`);
  const contact = value.contact;
  if (typeof contact !== 'string' || contact.length === 0) {
    throw bad(`${label} contact must be a non-empty string`);
  }
  if (isSpace(contact.charCodeAt(0)) || isSpace(contact.charCodeAt(contact.length - 1))) {
    throw bad(`${label} contact must not start or end with whitespace`);
  }
  if (CONTROL.test(contact) || contact.includes('\n')) {
    throw bad(`${label} contact must not contain control characters or newlines`);
  }
  if (Buffer.byteLength(`contact ${contact}`, 'utf8') > TRANSPARENCY_LIST_LIMITS.maxLineBytes) {
    throw bad(`${label} contact exceeds ${TRANSPARENCY_LIST_LIMITS.maxLineBytes} bytes`);
  }
  return Object.freeze({ key, origin, explicitOrigin, qpd, contact });
}

function listEntriesOf(list: unknown): readonly TransparencyListLog[] {
  if (!isRecord(list) || list.schema !== TRANSPARENCY_LIST_SCHEMA || !Array.isArray(list.logs)) {
    throw bad('transparency list must be a parsed logs/v0 list');
  }
  const entries = list.logs as readonly unknown[];
  if (entries.length > TRANSPARENCY_LIST_LIMITS.maxLogs) {
    throw bad(`transparency list must list at most ${TRANSPARENCY_LIST_LIMITS.maxLogs} logs`);
  }
  const origins = new Set<string>();
  return Object.freeze(entries.map((entry, index) => canonicalLogOf(entry, index, origins)));
}

function checkpointOptionsOf(options: unknown): TransparencyListCheckpointOptions {
  const record = options === undefined
    ? {}
    : optionsRecordOf(options, 'transparency list verification options');
  let now: (() => number) | undefined;
  if (record.now !== undefined) {
    if (typeof record.now !== 'function') {
      throw bad('transparency list verification now must be a function');
    }
    now = record.now as () => number;
  }
  let maxFutureSkewSeconds: number | undefined;
  if (record.maxFutureSkewSeconds !== undefined) {
    const skew = record.maxFutureSkewSeconds;
    if (typeof skew !== 'number' || !Number.isInteger(skew)
      || skew < 0 || skew > MAX_FUTURE_SKEW_SECONDS) {
      throw bad(`transparency list verification maxFutureSkewSeconds must be an integer between 0 and ${MAX_FUTURE_SKEW_SECONDS}`);
    }
    maxFutureSkewSeconds = skew;
  }
  return {
    ...(now === undefined ? {} : { now }),
    ...(maxFutureSkewSeconds === undefined ? {} : { maxFutureSkewSeconds }),
  };
}

/**
 * Parse a c2sp.org/tlog-list (`logs/v0`) document strictly. The input is
 * octet-strict text: space (0x20) and tab (0x09) are trimmed from line ends,
 * blank lines and `#` comments are ignored, and every log record must appear
 * in the fixed `vkey`, optional `origin`, `qpd`, `contact` order.
 */
export function parseTransparencyList(text: unknown): TransparencyList {
  if (typeof text !== 'string') throw bad('transparency list must be a string');
  if (Buffer.byteLength(text, 'utf8') > TRANSPARENCY_LIST_LIMITS.maxBytes) {
    throw bad(`transparency list exceeds ${TRANSPARENCY_LIST_LIMITS.maxBytes} bytes`);
  }
  if (CONTROL.test(text)) {
    throw bad('transparency list may only contain tab, newline, and printable characters');
  }
  if (!isWellFormedText(text)) throw bad('transparency list must be well-formed UTF-8 text');
  const logs: TransparencyListLog[] = [];
  const origins = new Set<string>();
  let stage: ListStage = 'header';
  let pending: PendingLog | null = null;
  const rawLines = text.split('\n');
  for (let index = 0; index < rawLines.length; index += 1) {
    const lineNumber = index + 1;
    const line = trimmedLineOf(rawLines[index]!, lineNumber);
    if (line === null) continue;
    if (stage === 'header') {
      if (line !== TRANSPARENCY_LIST_SCHEMA) {
        throw bad(`transparency list must start with ${TRANSPARENCY_LIST_SCHEMA}`);
      }
      stage = 'vkey';
      continue;
    }
    const { key: directive, value } = directiveOf(line);
    if (stage === 'vkey') {
      if (directive !== 'vkey') {
        throw bad(`transparency list line ${lineNumber}: expected a vkey line`);
      }
      if (logs.length >= TRANSPARENCY_LIST_LIMITS.maxLogs) {
        throw bad(`transparency list must list at most ${TRANSPARENCY_LIST_LIMITS.maxLogs} logs`);
      }
      const key = parseTransparencyVKey(singleTokenOf(value, 'vkey', lineNumber), 'log');
      pending = { key, origin: key.name, explicitOrigin: false, qpd: null };
      stage = 'after-vkey';
      continue;
    }
    const entry = pending!;
    if (stage === 'after-vkey' && directive === 'origin') {
      entry.origin = nameOf(
        singleTokenOf(value, 'origin', lineNumber), `transparency list line ${lineNumber} origin`,
      );
      entry.explicitOrigin = true;
      stage = 'after-origin';
      continue;
    }
    if (stage === 'after-vkey' || stage === 'after-origin') {
      if (directive !== 'qpd') {
        throw bad(`transparency list line ${lineNumber}: expected a qpd line`);
      }
      entry.qpd = qpdTokenOf(
        singleTokenOf(value, 'qpd', lineNumber), `transparency list line ${lineNumber} qpd`,
      );
      stage = 'after-qpd';
      continue;
    }
    if (directive !== 'contact') {
      throw bad(`transparency list line ${lineNumber}: expected a contact line`);
    }
    if (value.length === 0) {
      throw bad(`transparency list line ${lineNumber}: contact must not be empty`);
    }
    if (origins.has(entry.origin)) {
      throw bad(`transparency list line ${lineNumber}: origin ${entry.origin} is already listed`);
    }
    origins.add(entry.origin);
    logs.push(Object.freeze({
      key: entry.key,
      origin: entry.origin,
      explicitOrigin: entry.explicitOrigin,
      qpd: entry.qpd!,
      contact: value,
    }));
    pending = null;
    stage = 'vkey';
  }
  if (stage === 'header') {
    throw bad(`transparency list must start with ${TRANSPARENCY_LIST_SCHEMA}`);
  }
  if (stage !== 'vkey') throw bad('transparency list ends inside a log entry');
  return Object.freeze({
    schema: TRANSPARENCY_LIST_SCHEMA,
    logs: Object.freeze(logs),
  });
}

/** Serialize a parsed logs/v0 list into its canonical line-based form. */
export function formatTransparencyList(list: unknown): string {
  const entries = listEntriesOf(list);
  const lines: string[] = [TRANSPARENCY_LIST_SCHEMA];
  for (const entry of entries) {
    lines.push(`vkey ${entry.key.text}`);
    if (entry.explicitOrigin) lines.push(`origin ${entry.origin}`);
    lines.push(`qpd ${entry.qpd}`, `contact ${entry.contact}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Verify a signed checkpoint against a parsed logs/v0 list. The checkpoint
 * origin must be listed; the listed log vkey is parsed again from its canonical
 * text and its signature must verify (Ed25519 type 0x01 over the note body, or
 * ML-DSA-44 type 0x06 with a timestamp within the future-skew bound).
 */
export function verifyTransparencyListCheckpoint(
  note: unknown, list: unknown, options?: TransparencyListCheckpointOptions,
): VerifiedTransparencyListCheckpoint {
  const entries = listEntriesOf(list);
  const verifyOptions = checkpointOptionsOf(options);
  const parsed = parseTransparencySignedNote(note);
  const origin = parsed.checkpoint.origin;
  const log = entries.find((entry) => entry.origin === origin);
  if (log === undefined) {
    throw unknownLog(`transparency log origin ${origin} is not listed`);
  }
  const verified = verifyTransparencyLogSignatures(
    parsed, { [origin]: log.key.publicKey }, verifyOptions,
  );
  return Object.freeze({
    checkpoint: parsed.checkpoint,
    logOrigin: origin,
    log,
    logSignerKeyIds: verified.signerKeyIds,
  });
}
