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
import { HOST_ERRORS, fail } from './errors.mjs';
import { writeAtomicJson } from './atomic.mjs';
import { DRAFT_KEY_MAX, DRAFT_VALUE_MAX } from '../src/index.mjs';

export const DRAFT_FILE_VERSION = 2;
export const DRAFT_MAX_ENTRIES = 256;

const DIGEST = /^[0-9a-f]{64}$/;
const KEY_CHARS = /^[A-Za-z0-9._:%~!*'()-]+$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const validKey = (key) => typeof key === 'string'
  && key.length >= 1 && key.length <= DRAFT_KEY_MAX && KEY_CHARS.test(key);
const closed = (object, keys) => Object.keys(object).length === keys.length
  && keys.every((key) => Object.hasOwn(object, key));
const define = (object, key, value) => Object.defineProperty(object, key, {
  value, enumerable: true, writable: true, configurable: true,
});

const digestOf = (subject) => createHash('sha256')
  .update(`${subject.sub}\u0000${subject.tenant ?? ''}`)
  .digest('hex');

function normalizeSubject(subject) {
  if (!isPlainObject(subject) || !nonEmpty(subject.sub)) {
    fail(HOST_ERRORS.INPUT, 'a draft subject carries a non-empty sub');
  }
  if (subject.tenant !== undefined && subject.tenant !== null && typeof subject.tenant !== 'string') {
    fail(HOST_ERRORS.INPUT, 'a draft subject tenant is a string when present');
  }
  return subject;
}

const emptyData = () => ({ version: DRAFT_FILE_VERSION, users: Object.create(null) });

function normaliseBucket(digest, raw, maxEntries, file) {
  const malformed = (detail) => fail(HOST_ERRORS.DRAFT_STORE, detail, { file, digest });
  if (!isPlainObject(raw) || !closed(raw, ['entries', 'seq', 'tombstones'])) {
    malformed('the draft store file carries a malformed bucket');
  }
  const { seq, entries, tombstones } = raw;
  if (!Number.isInteger(seq) || seq < 0 || !isPlainObject(entries) || !isPlainObject(tombstones)) {
    malformed('the draft store file carries a malformed bucket');
  }
  const entryList = Object.entries(entries);
  const tombstoneList = Object.entries(tombstones);
  if (entryList.length > maxEntries || tombstoneList.length > maxEntries) {
    malformed('the draft store file exceeds the per-user entry cap');
  }
  const seen = new Set();
  const live = Object.create(null);
  for (const [key, record] of entryList) {
    if (!validKey(key) || !isPlainObject(record) || !closed(record, ['rev', 'value'])) {
      malformed('the draft store file carries a malformed entry');
    }
    const { rev, value } = record;
    if (!Number.isInteger(rev) || rev < 1 || rev > seq || seen.has(rev)) {
      malformed('the draft store file carries a malformed entry');
    }
    if (typeof value !== 'string' || value.length > DRAFT_VALUE_MAX) {
      malformed('the draft store file carries a malformed entry');
    }
    seen.add(rev);
    define(live, key, { value, rev });
  }
  const removed = Object.create(null);
  for (const [key, rev] of tombstoneList) {
    if (!validKey(key) || !Number.isInteger(rev) || rev < 1 || rev > seq) {
      malformed('the draft store file carries a malformed tombstone');
    }
    if (seen.has(rev) || Object.hasOwn(live, key)) {
      malformed('the draft store file carries a malformed tombstone');
    }
    seen.add(rev);
    define(removed, key, rev);
  }
  return { seq, entries: live, tombstones: removed };
}

function loadFile(file, maxEntries) {
  if (!existsSync(file)) return emptyData();
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail(HOST_ERRORS.DRAFT_STORE, 'the draft store file is not valid JSON', { file });
  }
  if (!isPlainObject(parsed) || !closed(parsed, ['version', 'users'])
    || parsed.version !== DRAFT_FILE_VERSION || !isPlainObject(parsed.users)) {
    fail(HOST_ERRORS.DRAFT_STORE, 'the draft store file has an unknown shape', { file });
  }
  const users = Object.create(null);
  for (const [digest, bucket] of Object.entries(parsed.users)) {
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
export function createFileDraftStore({ file, maxEntries = DRAFT_MAX_ENTRIES } = {}) {
  if (!nonEmpty(file)) fail(HOST_ERRORS.INPUT, 'a draft store needs a file path');
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    fail(HOST_ERRORS.INPUT, 'a draft entry cap is a positive integer');
  }
  const data = loadFile(file, maxEntries);

  /** The user's revision, live entries and tombstones, all frozen copies. */
  function list(subject) {
    const digest = digestOf(normalizeSubject(subject));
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
  function set(subject, key, value) {
    const digest = digestOf(normalizeSubject(subject));
    if (!validKey(key)) fail(HOST_ERRORS.INPUT, "a draft key is 1.." + DRAFT_KEY_MAX + " characters of [A-Za-z0-9._:%~!*'()-]");
    if (typeof value !== 'string') fail(HOST_ERRORS.INPUT, 'a draft value is a string');
    if (value.length > DRAFT_VALUE_MAX) fail(HOST_ERRORS.INPUT, 'a draft value holds at most ' + DRAFT_VALUE_MAX + ' characters');
    const bucket = data.users[digest]
      ?? { seq: 0, entries: Object.create(null), tombstones: Object.create(null) };
    if (!Object.hasOwn(bucket.entries, key) && Object.keys(bucket.entries).length >= maxEntries) return false;
    delete bucket.tombstones[key];
    const rev = bucket.seq + 1;
    bucket.seq = rev;
    define(bucket.entries, key, { value, rev });
    define(data.users, digest, bucket);
    writeAtomicJson(file, data);
    return true;
  }

  /** Delete one live draft, leaving a tombstone; true only when it existed. */
  function del(subject, key) {
    const digest = digestOf(normalizeSubject(subject));
    if (!validKey(key)) fail(HOST_ERRORS.INPUT, "a draft key is 1.." + DRAFT_KEY_MAX + " characters of [A-Za-z0-9._:%~!*'()-]");
    const bucket = data.users[digest];
    if (!bucket || !Object.hasOwn(bucket.entries, key)) return false;
    delete bucket.entries[key];
    const rev = bucket.seq + 1;
    bucket.seq = rev;
    define(bucket.tombstones, key, rev);
    const names = Object.keys(bucket.tombstones);
    if (names.length > maxEntries) {
      names.sort((a, b) => bucket.tombstones[a] - bucket.tombstones[b]);
      for (const old of names.slice(0, names.length - maxEntries)) delete bucket.tombstones[old];
    }
    writeAtomicJson(file, data);
    return true;
  }

  return Object.freeze({ list, set, delete: del });
}
