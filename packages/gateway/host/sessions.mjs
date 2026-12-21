// The host's session store: opaque handles in, subjects out, on disk.
//
// A browser holds a session handle; the gateway resolves it to a subject only
// through this port. Two properties matter:
//
//   - the handle is never stored. The file keeps its SHA-256 digest, so a copy
//     of the file does not let anyone log in (the digest is not reversible and
//     a login attempt hashes the presented handle first);
//   - sessions have an expiry and can be revoked. Both are checked on every
//     resolve against the host's injected clock, so the host owns time.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { HOST_ERRORS, fail } from './errors.mjs';
import { writeAtomicJson } from './atomic.mjs';

export const SESSION_FILE_VERSION = 1;
export const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const handleDigest = (handle) => createHash('sha256').update(handle).digest('hex');

function normalizeSubject(subject) {
  if (!isPlainObject(subject) || !nonEmpty(subject.sub)) {
    fail(HOST_ERRORS.INPUT, 'a session subject carries a non-empty sub');
  }
  if (subject.roles !== undefined && (!Array.isArray(subject.roles) || subject.roles.some((role) => !nonEmpty(role)))) {
    fail(HOST_ERRORS.INPUT, 'subject roles are an array of non-empty strings');
  }
  for (const field of ['tenant', 'email', 'department']) {
    if (subject[field] !== undefined && subject[field] !== null && typeof subject[field] !== 'string') {
      fail(HOST_ERRORS.INPUT, `subject ${field} is a string or null`);
    }
  }
  return Object.freeze({
    sub: subject.sub,
    roles: Object.freeze([...new Set(subject.roles ?? [])].sort()),
    tenant: subject.tenant ?? null,
    email: subject.email ?? null,
    department: subject.department ?? null,
  });
}

function loadFile(file) {
  if (!existsSync(file)) return { version: SESSION_FILE_VERSION, sessions: {} };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail(HOST_ERRORS.SESSION_STORE, 'the session store file is not valid JSON', { file });
  }
  if (!isPlainObject(parsed) || parsed.version !== SESSION_FILE_VERSION || !isPlainObject(parsed.sessions)) {
    fail(HOST_ERRORS.SESSION_STORE, 'the session store file has an unknown shape', { file });
  }
  for (const [digest, record] of Object.entries(parsed.sessions)) {
    const shaped = isPlainObject(record) && isPlainObject(record.subject)
      && nonEmpty(record.subject.sub)
      && Array.isArray(record.subject.roles) && record.subject.roles.every(nonEmpty)
      && ['tenant', 'email', 'department'].every((field) => record.subject[field] === undefined
        || record.subject[field] === null || typeof record.subject[field] === 'string');
    if (!shaped || !Number.isFinite(record.createdAt) || !Number.isFinite(record.expiresAt)
      || !(record.revokedAt === null || Number.isFinite(record.revokedAt))) {
      fail(HOST_ERRORS.SESSION_STORE, 'the session store file carries a malformed record', { file, digest });
    }
  }
  return parsed;
}

/**
 * A file-backed session store that satisfies the gateway's `sessions` port
 * (`get(handle)`) and adds issue / revoke for the host.
 */
export function createFileSessionStore({ file, ttlMs = DEFAULT_SESSION_TTL_MS, clock = Date.now, handleBytes = 24 } = {}) {
  if (!nonEmpty(file)) fail(HOST_ERRORS.INPUT, 'a session store needs a file path');
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) fail(HOST_ERRORS.INPUT, 'a session ttl is a positive number of milliseconds');
  if (typeof clock !== 'function') fail(HOST_ERRORS.INPUT, 'a session store needs a clock function');
  if (!Number.isInteger(handleBytes) || handleBytes < 16 || handleBytes > 64) {
    fail(HOST_ERRORS.INPUT, 'session handles use 16..64 random bytes');
  }

  const data = loadFile(file);

  function now() {
    const value = clock();
    if (!Number.isFinite(value)) fail(HOST_ERRORS.SESSION_STORE, 'the session clock returned a non-finite time');
    return value;
  }

  function live(record, at) {
    return record.revokedAt === null && at < record.expiresAt;
  }

  function persist() {
    writeAtomicJson(file, data);
  }

  function issue(subject, options = {}) {
    const normalized = normalizeSubject(subject);
    const ttl = options?.ttlMs ?? ttlMs;
    if (!Number.isFinite(ttl) || ttl <= 0) fail(HOST_ERRORS.INPUT, 'a session ttl is a positive number of milliseconds');
    let handle = randomBytes(handleBytes).toString('base64url');
    let digest = handleDigest(handle);
    while (data.sessions[digest]) {
      handle = randomBytes(handleBytes).toString('base64url');
      digest = handleDigest(handle);
    }
    const createdAt = now();
    const expiresAt = createdAt + ttl;
    data.sessions[digest] = {
      subject: {
        sub: normalized.sub,
        roles: [...normalized.roles],
        tenant: normalized.tenant,
        email: normalized.email,
        department: normalized.department,
      },
      createdAt,
      expiresAt,
      revokedAt: null,
    };
    persist();
    return Object.freeze({ handle, expiresAt });
  }

  /** The gateway port: a live session's subject, or null. */
  function get(handle) {
    if (!nonEmpty(handle)) return null;
    const record = data.sessions[handleDigest(handle)];
    if (!record || !live(record, now())) return null;
    return normalizeSubject(record.subject);
  }

  /** Revoke a live session. Returns true only when a live session changed state. */
  function revoke(handle) {
    if (!nonEmpty(handle)) return false;
    const record = data.sessions[handleDigest(handle)];
    const at = now();
    if (!record || !live(record, at)) return false;
    record.revokedAt = at;
    persist();
    return true;
  }

  return Object.freeze({ issue, get, revoke });
}
