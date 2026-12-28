// The host's draft store: review drafts on disk, one bucket per user.
//
// Drafts are user text (an unsent review comment, a pending reply), so the
// store keeps them as written. What it never keeps in plaintext is *who*: the
// bucket key is a SHA-256 digest of subject and tenant, and the gateway port
// resolves an opaque session handle to that subject before reaching here. A
// copy of the file therefore does not map drafts to accounts, and a revoked
// session cannot read or overwrite them.
//
// Each user bucket is a small state machine: a monotonic `seq` revision, live
// entries carrying their last revision, and tombstones for keys that were
// deleted. A tombstone lets another device that still holds a stale local copy
// converge on the deletion instead of resurrecting the draft on its next pull.
// Tombstones share the per-user cap and the oldest are pruned first.
//
// The file is read once at construction and validated in full: a damaged or
// over-capacity file is refused, never treated as empty, so the next write can
// not erase every user's drafts.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { HOST_ERRORS, fail } from './errors.js';
import { writeAtomicJson } from './atomic.js';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { DRAFT_KEY_MAX, DRAFT_VALUE_MAX } = __gateway;

export const DRAFT_FILE_VERSION = 2;
export const DRAFT_MAX_ENTRIES = 256;

export interface DraftSubject {
  sub: string;
  tenant?: string | null;
  [key: string]: unknown;
}

export interface DraftRecord {
  value: string;
  rev: number;
}

export interface DraftBucket {
  seq: number;
  entries: Record<string, DraftRecord>;
  tombstones: Record<string, number>;
}

export interface DraftListState {
  readonly revision: number;
  readonly entries: Readonly<Record<string, string>>;
  readonly tombstones: Readonly<Record<string, number>>;
}

export interface FileDraftStore {
  list(subject: unknown): DraftListState;
  set(subject: unknown, key: unknown, value: unknown): boolean;
  delete(subject: unknown, key: unknown): boolean;
}

export interface FileDraftStoreOptions {
  file?: unknown;
  maxEntries?: unknown;
}

interface DraftFile {
  version: number;
  users: Record<string, DraftBucket>;
}

const DIGEST = /^[0-9a-f]{64}$/;
const KEY_CHARS = /^[A-Za-z0-9._:%~!*'()-]+$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
export const isValidDraftKey = (key: unknown): key is string => typeof key === 'string'
  && key.length >= 1 && key.length <= DRAFT_KEY_MAX && KEY_CHARS.test(key);
const validKey = isValidDraftKey;
const closed = (object: Record<string, unknown>, keys: string[]): boolean => Object.keys(object).length === keys.length
  && keys.every((key) => Object.hasOwn(object, key));
const define = <T>(object: Record<string, T>, key: string, value: T): void => {
  Object.defineProperty(object, key, {
    value, enumerable: true, writable: true, configurable: true,
  });
};

const digestOfNormalized = (subject: DraftSubject): string => createHash('sha256')
  .update(`${subject.sub}\u0000${subject.tenant ?? ''}`)
  .digest('hex');

export function normalizeDraftSubject(subject: unknown): DraftSubject {
  if (!isPlainObject(subject) || !nonEmpty(subject.sub)) {
    fail(HOST_ERRORS.INPUT, 'a draft subject carries a non-empty sub');
  }
  if (subject.tenant !== undefined && subject.tenant !== null && typeof subject.tenant !== 'string') {
    fail(HOST_ERRORS.INPUT, 'a draft subject tenant is a string when present');
  }
  return subject as DraftSubject;
}

/** The per-user bucket key: SHA-256 over sub and tenant, never either plaintext. */
export function draftBucketDigest(subject: unknown): string {
  return digestOfNormalized(normalizeDraftSubject(subject));
}

const emptyData = (): DraftFile => ({ version: DRAFT_FILE_VERSION, users: Object.create(null) as Record<string, DraftBucket> });

function normaliseBucket(digest: string, raw: unknown, maxEntries: number, file: string): DraftBucket {
  const malformed = (detail: string): never => fail(HOST_ERRORS.DRAFT_STORE, detail, { file, digest });
  if (!isPlainObject(raw) || !closed(raw, ['entries', 'seq', 'tombstones'])) {
    malformed('the draft store file carries a malformed bucket');
  }
  const record = raw as Record<string, unknown>;
  const { seq, entries, tombstones } = record;
  if (!Number.isInteger(seq) || (seq as number) < 0 || !isPlainObject(entries) || !isPlainObject(tombstones)) {
    malformed('the draft store file carries a malformed bucket');
  }
  const entryList = Object.entries(entries as Record<string, unknown>);
  const tombstoneList = Object.entries(tombstones as Record<string, unknown>);
  if (entryList.length > maxEntries || tombstoneList.length > maxEntries) {
    malformed('the draft store file exceeds the per-user entry cap');
  }
  const seen = new Set<number>();
  const live = Object.create(null) as Record<string, DraftRecord>;
  for (const [key, entry] of entryList) {
    if (!validKey(key) || !isPlainObject(entry) || !closed(entry, ['rev', 'value'])) {
      malformed('the draft store file carries a malformed entry');
    }
    const { rev, value } = entry as Record<string, unknown>;
    if (!Number.isInteger(rev) || (rev as number) < 1 || (rev as number) > (seq as number) || seen.has(rev as number)) {
      malformed('the draft store file carries a malformed entry');
    }
    if (typeof value !== 'string' || value.length > DRAFT_VALUE_MAX) {
      malformed('the draft store file carries a malformed entry');
    }
    seen.add(rev as number);
    define(live, key, { value: value as string, rev: rev as number });
  }
  const removed = Object.create(null) as Record<string, number>;
  for (const [key, rev] of tombstoneList) {
    if (!validKey(key) || !Number.isInteger(rev) || (rev as number) < 1 || (rev as number) > (seq as number)) {
      malformed('the draft store file carries a malformed tombstone');
    }
    if (seen.has(rev as number) || Object.hasOwn(live, key)) {
      malformed('the draft store file carries a malformed tombstone');
    }
    seen.add(rev as number);
    define(removed, key, rev as number);
  }
  return { seq: seq as number, entries: live, tombstones: removed };
}

function loadFile(file: string, maxEntries: number): DraftFile {
  if (!existsSync(file)) return emptyData();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail(HOST_ERRORS.DRAFT_STORE, 'the draft store file is not valid JSON', { file });
  }
  if (!isPlainObject(parsed) || !closed(parsed, ['version', 'users'])
    || parsed.version !== DRAFT_FILE_VERSION || !isPlainObject(parsed.users)) {
    fail(HOST_ERRORS.DRAFT_STORE, 'the draft store file has an unknown shape', { file });
  }
  const users = Object.create(null) as Record<string, DraftBucket>;
  for (const [digest, bucket] of Object.entries(parsed.users as Record<string, unknown>)) {
    if (!DIGEST.test(digest)) {
      fail(HOST_ERRORS.DRAFT_STORE, 'the draft store file carries a malformed bucket', { file, digest });
    }
    define(users, digest, normaliseBucket(digest, bucket, maxEntries, file));
  }
  return { version: DRAFT_FILE_VERSION, users };
}

/**
 * A file-backed draft store keyed by a subject `{ sub, tenant }`. The gateway
 * never reaches it directly: the host resolves a session handle to a subject
 * first, which is what makes revocation cut off drafts on still-open streams.
 */
export function createFileDraftStore(options: FileDraftStoreOptions = {}): FileDraftStore {
  const { file, maxEntries = DRAFT_MAX_ENTRIES } = options;
  if (!nonEmpty(file)) fail(HOST_ERRORS.INPUT, 'a draft store needs a file path');
  if (typeof maxEntries !== 'number' || !Number.isInteger(maxEntries) || maxEntries <= 0) {
    fail(HOST_ERRORS.INPUT, 'a draft entry cap is a positive integer');
  }
  const filePath = file as string;
  const cap = maxEntries as number;
  const data = loadFile(filePath, cap);

  /** The user's revision, live entries and tombstones, all frozen copies. */
  function list(subject: unknown): DraftListState {
    const digest = digestOfNormalized(normalizeDraftSubject(subject));
    const bucket = data.users[digest];
    if (!bucket) {
      return Object.freeze({
        revision: 0, entries: Object.freeze({}), tombstones: Object.freeze({}),
      });
    }
    return Object.freeze({
      revision: bucket.seq,
      entries: Object.freeze(Object.fromEntries(
        Object.entries(bucket.entries).map(([key, record]) => [key, record.value]),
      )),
      tombstones: Object.freeze(Object.fromEntries(Object.entries(bucket.tombstones))),
    });
  }

  /** Store a bounded draft string. False when the user is at the entry cap. */
  function set(subject: unknown, key: unknown, value: unknown): boolean {
    const digest = digestOfNormalized(normalizeDraftSubject(subject));
    if (!validKey(key)) fail(HOST_ERRORS.INPUT, "a draft key is 1.." + DRAFT_KEY_MAX + " characters of [A-Za-z0-9._:%~!*'()-]");
    if (typeof value !== 'string') fail(HOST_ERRORS.INPUT, 'a draft value is a string');
    if (value.length > DRAFT_VALUE_MAX) fail(HOST_ERRORS.INPUT, 'a draft value holds at most ' + DRAFT_VALUE_MAX + ' characters');
    const bucket = data.users[digest]
      ?? { seq: 0, entries: Object.create(null) as Record<string, DraftRecord>, tombstones: Object.create(null) as Record<string, number> };
    if (!Object.hasOwn(bucket.entries, key) && Object.keys(bucket.entries).length >= cap) return false;
    delete bucket.tombstones[key];
    const rev = bucket.seq + 1;
    bucket.seq = rev;
    define(bucket.entries, key, { value, rev });
    define(data.users, digest, bucket);
    writeAtomicJson(filePath, data);
    return true;
  }

  /** Delete one live draft, leaving a tombstone; true only when it existed. */
  function del(subject: unknown, key: unknown): boolean {
    const digest = digestOfNormalized(normalizeDraftSubject(subject));
    if (!validKey(key)) fail(HOST_ERRORS.INPUT, "a draft key is 1.." + DRAFT_KEY_MAX + " characters of [A-Za-z0-9._:%~!*'()-]");
    const bucket = data.users[digest];
    if (!bucket || !Object.hasOwn(bucket.entries, key)) return false;
    delete bucket.entries[key];
    const rev = bucket.seq + 1;
    bucket.seq = rev;
    define(bucket.tombstones, key, rev);
    const names = Object.keys(bucket.tombstones);
    if (names.length > cap) {
      names.sort((a, b) => (bucket.tombstones[a] as number) - (bucket.tombstones[b] as number));
      for (const old of names.slice(0, names.length - cap)) delete bucket.tombstones[old];
    }
    writeAtomicJson(filePath, data);
    return true;
  }

  return Object.freeze({ list, set, delete: del });
}
