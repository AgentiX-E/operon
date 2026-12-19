// The host's draft store: review drafts on disk, one bucket per user.
//
// Drafts are user text (an unsent review comment, a pending reply), so the
// store keeps them as written. What it never keeps in plaintext is *who*: the
// bucket key is a SHA-256 digest of subject and tenant, and the gateway port
// resolves an opaque session handle to that subject before reaching here. A
// copy of the file therefore does not map drafts to accounts, and a revoked
// session cannot read or overwrite them.
//
// The file is read once at construction and validated in full: a damaged or
// over-capacity file is refused, never treated as empty, so the next write can
// not erase every user's drafts.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { HOST_ERRORS, fail } from './errors.mjs';
import { writeAtomicJson } from './atomic.mjs';
import { DRAFT_KEY_MAX, DRAFT_VALUE_MAX } from '../src/index.mjs';

export const DRAFT_FILE_VERSION = 1;
export const DRAFT_MAX_ENTRIES = 256;

const DIGEST = /^[0-9a-f]{64}$/;
const KEY_CHARS = /^[A-Za-z0-9._:%~!*'()-]+$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const validKey = (key) => typeof key === 'string'
  && key.length >= 1 && key.length <= DRAFT_KEY_MAX && KEY_CHARS.test(key);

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

function loadFile(file, maxEntries) {
  if (!existsSync(file)) return { version: DRAFT_FILE_VERSION, users: {} };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail(HOST_ERRORS.DRAFT_STORE, 'the draft store file is not valid JSON', { file });
  }
  if (!isPlainObject(parsed) || parsed.version !== DRAFT_FILE_VERSION || !isPlainObject(parsed.users)) {
    fail(HOST_ERRORS.DRAFT_STORE, 'the draft store file has an unknown shape', { file });
  }
  for (const [digest, bucket] of Object.entries(parsed.users)) {
    if (!DIGEST.test(digest) || !isPlainObject(bucket)) {
      fail(HOST_ERRORS.DRAFT_STORE, 'the draft store file carries a malformed bucket', { file, digest });
    }
    const entries = Object.entries(bucket);
    if (entries.length > maxEntries) {
      fail(HOST_ERRORS.DRAFT_STORE, 'the draft store file exceeds the per-user entry cap', { file, digest });
    }
    for (const [key, value] of entries) {
      if (!validKey(key) || typeof value !== 'string' || value.length > DRAFT_VALUE_MAX) {
        fail(HOST_ERRORS.DRAFT_STORE, 'the draft store file carries a malformed entry', { file, digest, key });
      }
    }
  }
  return parsed;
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

  /** The user's drafts, or an empty frozen map. */
  function list(subject) {
    const digest = digestOf(normalizeSubject(subject));
    const bucket = data.users[digest];
    return Object.freeze(bucket ? Object.fromEntries(Object.entries(bucket)) : {});
  }

  /** Store a bounded draft string. False when the user is at the entry cap. */
  function set(subject, key, value) {
    const digest = digestOf(normalizeSubject(subject));
    if (!validKey(key)) fail(HOST_ERRORS.INPUT, "a draft key is 1.." + DRAFT_KEY_MAX + " characters of [A-Za-z0-9._:%~!*'()-]");
    if (typeof value !== 'string') fail(HOST_ERRORS.INPUT, 'a draft value is a string');
    if (value.length > DRAFT_VALUE_MAX) fail(HOST_ERRORS.INPUT, 'a draft value holds at most ' + DRAFT_VALUE_MAX + ' characters');
    const existing = data.users[digest];
    const bucket = existing ?? Object.create(null);
    if (!Object.hasOwn(bucket, key) && Object.keys(bucket).length >= maxEntries) return false;
    Object.defineProperty(bucket, key, { value, enumerable: true, writable: true, configurable: true });
    data.users[digest] = bucket;
    writeAtomicJson(file, data);
    return true;
  }

  /** Delete one draft; true only when it existed. */
  function del(subject, key) {
    const digest = digestOf(normalizeSubject(subject));
    if (!validKey(key)) fail(HOST_ERRORS.INPUT, "a draft key is 1.." + DRAFT_KEY_MAX + " characters of [A-Za-z0-9._:%~!*'()-]");
    const bucket = data.users[digest];
    if (!bucket || !Object.hasOwn(bucket, key)) return false;
    delete bucket[key];
    if (Object.keys(bucket).length === 0) delete data.users[digest];
    writeAtomicJson(file, data);
    return true;
  }

  return Object.freeze({ list, set, delete: del });
}
