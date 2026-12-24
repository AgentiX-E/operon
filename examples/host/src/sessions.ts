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
import { HOST_ERRORS, fail } from './errors.js';
import { writeAtomicJson } from './atomic.js';

export const SESSION_FILE_VERSION = 1;
export const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export interface SessionSubject {
  sub: string;
  roles: readonly string[];
  tenant: string | null;
  email: string | null;
  department: string | null;
}

export interface IssuedSession {
  handle: string;
  expiresAt: number;
}

export interface SessionStore {
  issue(subject: unknown, options?: { ttlMs?: unknown }): IssuedSession;
  get(handle: unknown): Readonly<SessionSubject> | null;
  revoke(handle: unknown): boolean;
}

interface StoredSession {
  subject: SessionSubject;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

interface SessionFile {
  version: number;
  sessions: Record<string, StoredSession>;
}

export interface FileSessionStoreOptions {
  file?: unknown;
  ttlMs?: unknown;
  clock?: unknown;
  handleBytes?: unknown;
  /**
   * Optional handle generator for deterministic tests or embedded entropy
   * sources. It must return a non-empty string; duplicate handles drawn by the
   * store are redrawn until the digest is unused.
   */
  handleSource?: unknown;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const handleDigest = (handle: string): string => createHash('sha256').update(handle).digest('hex');

export function normalizeSubject(subject: unknown): Readonly<SessionSubject> {
  if (!isPlainObject(subject) || !nonEmpty(subject.sub)) {
    fail(HOST_ERRORS.INPUT, 'a session subject carries a non-empty sub');
  }
  const roles = subject.roles;
  if (roles !== undefined && (!Array.isArray(roles) || (roles as unknown[]).some((role) => !nonEmpty(role)))) {
    fail(HOST_ERRORS.INPUT, 'subject roles are an array of non-empty strings');
  }
  for (const field of ['tenant', 'email', 'department']) {
    const value = subject[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      fail(HOST_ERRORS.INPUT, `subject ${field} is a string or null`);
    }
  }
  return Object.freeze({
    sub: subject.sub,
    roles: Object.freeze([...new Set((roles ?? []) as string[])].sort()),
    tenant: (subject.tenant ?? null) as string | null,
    email: (subject.email ?? null) as string | null,
    department: (subject.department ?? null) as string | null,
  });
}

function sessionRecordOk(record: unknown): boolean {
  if (!isPlainObject(record) || !isPlainObject(record.subject)) return false;
  const subject = record.subject;
  if (!nonEmpty(subject.sub)) return false;
  const roles = subject.roles;
  if (!Array.isArray(roles) || !(roles as unknown[]).every((role) => nonEmpty(role))) return false;
  for (const field of ['tenant', 'email', 'department']) {
    const value = subject[field];
    if (value !== undefined && value !== null && typeof value !== 'string') return false;
  }
  if (!Number.isFinite(record.createdAt as number) || !Number.isFinite(record.expiresAt as number)) return false;
  return record.revokedAt === null || Number.isFinite(record.revokedAt as number);
}

function loadFile(file: string): SessionFile {
  if (!existsSync(file)) return { version: SESSION_FILE_VERSION, sessions: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail(HOST_ERRORS.SESSION_STORE, 'the session store file is not valid JSON', { file });
  }
  if (!isPlainObject(parsed) || parsed.version !== SESSION_FILE_VERSION || !isPlainObject(parsed.sessions)) {
    fail(HOST_ERRORS.SESSION_STORE, 'the session store file has an unknown shape', { file });
  }
  for (const [digest, record] of Object.entries(parsed.sessions)) {
    if (!sessionRecordOk(record)) {
      fail(HOST_ERRORS.SESSION_STORE, 'the session store file carries a malformed record', { file, digest });
    }
  }
  return parsed as unknown as SessionFile;
}

/**
 * A file-backed session store that satisfies the gateway's `sessions` port
 * (`get(handle)`) and adds issue / revoke for the host.
 */
export function createFileSessionStore(options: FileSessionStoreOptions = {}): SessionStore {
  const { file, ttlMs = DEFAULT_SESSION_TTL_MS, clock = Date.now, handleBytes = 24, handleSource } = options;
  if (!nonEmpty(file)) fail(HOST_ERRORS.INPUT, 'a session store needs a file path');
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) fail(HOST_ERRORS.INPUT, 'a session ttl is a positive number of milliseconds');
  if (typeof clock !== 'function') fail(HOST_ERRORS.INPUT, 'a session store needs a clock function');
  if (typeof handleBytes !== 'number' || !Number.isInteger(handleBytes) || handleBytes < 16 || handleBytes > 64) {
    fail(HOST_ERRORS.INPUT, 'session handles use 16..64 random bytes');
  }
  if (handleSource !== undefined && typeof handleSource !== 'function') {
    fail(HOST_ERRORS.INPUT, 'a session handle source is a function');
  }

  const readClock = clock as () => number;
  const filePath = file as string;
  const defaultTtl = ttlMs as number;
  const handleSize = handleBytes as number;
  const readHandle = handleSource as ((size: number) => unknown) | undefined;
  const data = loadFile(filePath);

  function freshHandle(): string {
    const candidate = readHandle === undefined ? randomBytes(handleSize).toString('base64url') : readHandle(handleSize);
    if (!nonEmpty(candidate)) fail(HOST_ERRORS.SESSION_STORE, 'the session handle source returned an empty handle');
    return candidate;
  }

  function now(): number {
    const value = readClock();
    if (!Number.isFinite(value)) fail(HOST_ERRORS.SESSION_STORE, 'the session clock returned a non-finite time');
    return value;
  }

  function live(record: StoredSession, at: number): boolean {
    return record.revokedAt === null && at < record.expiresAt;
  }

  function persist(): void {
    writeAtomicJson(filePath, data);
  }

  function issue(subject: unknown, issueOptions: { ttlMs?: unknown } = {}): IssuedSession {
    const normalized = normalizeSubject(subject);
    const ttl = issueOptions?.ttlMs ?? defaultTtl;
    if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) fail(HOST_ERRORS.INPUT, 'a session ttl is a positive number of milliseconds');
    let handle = freshHandle();
    let digest = handleDigest(handle);
    while (data.sessions[digest]) {
      handle = freshHandle();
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
  function get(handle: unknown): Readonly<SessionSubject> | null {
    if (!nonEmpty(handle)) return null;
    const record = data.sessions[handleDigest(handle)];
    if (!record || !live(record, now())) return null;
    return normalizeSubject(record.subject);
  }

  /** Revoke a live session. Returns true only when a live session changed state. */
  function revoke(handle: unknown): boolean {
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
