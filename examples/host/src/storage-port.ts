// The host's three stores carried by the nine-method StoragePort.
//
// The host ports (sessions, decisions, drafts) are synchronous by contract; a
// StoragePort is asynchronous by contract (for example a Raft append over a
// socket). This module bridges the two without a second state machine:
//
//   * the committed log is the source of truth. Every mutation is one
//     self-describing record (`host.session.issued`, `host.session.revoked`,
//     `host.decision.recorded`, `host.draft.written`, `host.draft.deleted`),
//     and the in-memory state is the deterministic fold of those records;
//   * reads answer synchronously from the fold, so a host keeps its synchronous
//     request path and still reads its own writes;
//   * writes apply to the fold, then queue one `append` with a host-unique,
//     content-scoped idempotency key. `flush()` waits for the queue and the
//     host awaits it before answering (the gateway's settle hook);
//   * a refused append seals the stores — every later call fails with
//     `E_HOST_STORAGE` instead of serving state that was never committed —
//     until `reload()` rebuilds the fold from the committed log.
//
// Handles and subject identities never enter the log in plaintext: session
// records carry the handle digest, draft records carry the subject bucket
// digest, and both are validated on replay so a damaged or foreign log is
// refused instead of silently treated as empty.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { STORAGE_METHODS } from '@agentix-e/operon-specs';
import type { JsonValue, Position, StoragePort } from '@agentix-e/operon-specs';
import { HOST_ERRORS, fail } from './errors.js';
import { DEFAULT_SESSION_TTL_MS, normalizeSubject } from './sessions.js';
import type { IssuedSession, SessionStore, SessionSubject } from './sessions.js';
import type { FileDecisionStore, HostDecision } from './decisions.js';
import {
  DRAFT_MAX_ENTRIES, draftBucketDigest, isValidDraftKey,
} from './drafts.js';
import type { DraftListState, DraftRecord, FileDraftStore } from './drafts.js';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { DRAFT_KEY_MAX, DRAFT_VALUE_MAX } = __gateway;

export const STORAGE_PORT_DEFAULTS = Object.freeze({
  handleBytes: 24,
  maxDraftEntries: DRAFT_MAX_ENTRIES,
  readPageSize: 256,
  readTimeoutMs: 30_000,
});

export interface HostStoragePortsOptions {
  port?: unknown;
  /** Fixed fence epoch; defaults to the epoch reported by `position()`. */
  epoch?: unknown;
  /** Prefix for idempotency keys so a retried append never cross-talks. */
  hostId?: unknown;
  ttlMs?: unknown;
  clock?: unknown;
  handleBytes?: unknown;
  handleSource?: unknown;
  maxDraftEntries?: unknown;
  readPageSize?: unknown;
  readTimeoutMs?: unknown;
}

export interface HostStoragePorts {
  readonly port: StoragePort;
  readonly hostId: string;
  /** Resolves once the committed log has been folded into the in-memory state. */
  readonly ready: Promise<void>;
  readonly sessions: SessionStore;
  readonly decisions: FileDecisionStore;
  readonly drafts: FileDraftStore;
  /** Waits for queued appends; rejects with the first sink error. */
  flush(): Promise<void>;
  /** Rebuilds the state from the committed log and clears a sealed state. */
  reload(): Promise<void>;
}

interface StoredSession {
  subject: SessionSubject;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

interface DraftBucketState {
  seq: number;
  entries: Record<string, DraftRecord>;
  tombstones: Record<string, number>;
}

interface RawRecord {
  position: number;
  body: unknown;
}

const DIGEST = /^[0-9a-f]{64}$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const positiveNumber = (value: unknown): value is number => finiteNumber(value) && value > 0;
const positiveInteger = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;
const nonNegativeInteger = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

const handleDigest = (handle: string): string => createHash('sha256').update(handle).digest('hex');
const emptyDictionary = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Own-property definition keeps prototype member names ordinary data (see drafts.ts). */
function define<T>(object: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(object, key, {
    value, enumerable: true, writable: true, configurable: true,
  });
}

/**
 * Build the three synchronous host stores on top of an injected nine-method
 * StoragePort. The returned `ready` promise must resolve before the stores are
 * used; calling a store earlier is a named `E_HOST_STORAGE` refusal.
 */
export function createHostStoragePorts(options: HostStoragePortsOptions = {}): HostStoragePorts {
  const raw: unknown = options;
  if (!isPlainObject(raw)) fail(HOST_ERRORS.INPUT, 'storage port host stores need an options object');
  const {
    port: inputPort,
    epoch: explicitEpoch,
    hostId: inputHostId = randomUUID(),
    ttlMs = DEFAULT_SESSION_TTL_MS,
    clock = Date.now,
    handleBytes = STORAGE_PORT_DEFAULTS.handleBytes,
    handleSource,
    maxDraftEntries = STORAGE_PORT_DEFAULTS.maxDraftEntries,
    readPageSize = STORAGE_PORT_DEFAULTS.readPageSize,
    readTimeoutMs = STORAGE_PORT_DEFAULTS.readTimeoutMs,
  } = raw;

  if (!isPlainObject(inputPort)) fail(HOST_ERRORS.INPUT, 'host stores need a storage port object');
  for (const method of STORAGE_METHODS) {
    if (typeof inputPort[method] !== 'function') {
      fail(HOST_ERRORS.INPUT, `a host storage port provides ${method}()`);
    }
  }
  if (explicitEpoch !== undefined && !nonNegativeInteger(explicitEpoch)) {
    fail(HOST_ERRORS.INPUT, 'a storage port epoch is a non-negative integer');
  }
  if (!nonEmpty(inputHostId)) fail(HOST_ERRORS.INPUT, 'a storage port host id is a non-empty string');
  if (!positiveNumber(ttlMs)) fail(HOST_ERRORS.INPUT, 'a session ttl is a positive number of milliseconds');
  if (typeof clock !== 'function') fail(HOST_ERRORS.INPUT, 'a session store needs a clock function');
  if (!Number.isInteger(handleBytes) || (handleBytes as number) < 16 || (handleBytes as number) > 64) {
    fail(HOST_ERRORS.INPUT, 'session handles use 16..64 random bytes');
  }
  if (handleSource !== undefined && typeof handleSource !== 'function') {
    fail(HOST_ERRORS.INPUT, 'a session handle source is a function');
  }
  if (!positiveInteger(maxDraftEntries)) fail(HOST_ERRORS.INPUT, 'a draft entry cap is a positive integer');
  if (!positiveInteger(readPageSize)) fail(HOST_ERRORS.INPUT, 'a storage read page is a positive integer');
  if (!positiveNumber(readTimeoutMs)) fail(HOST_ERRORS.INPUT, 'a storage read timeout is a positive number of milliseconds');

  const storage = inputPort as unknown as StoragePort;
  const hostId = inputHostId as string;
  const defaultTtl = ttlMs as number;
  const readClock = clock as () => number;
  const handleSize = handleBytes as number;
  const readHandle = handleSource as ((size: number) => unknown) | undefined;
  const draftCap = maxDraftEntries as number;
  const pageSize = readPageSize as number;
  const readBudgetMs = readTimeoutMs as number;

  let sessionsState = new Map<string, StoredSession>();
  let decisionsState = new Map<string, HostDecision>();
  let draftsState = new Map<string, DraftBucketState>();
  let loaded = false;
  let sealed = false;
  let firstFailure: unknown = null;
  let epoch: number | undefined = explicitEpoch as number | undefined;
  let events = 0;
  let queue: Promise<void> = Promise.resolve();

  function guard(): void {
    if (!loaded) fail(HOST_ERRORS.STORAGE, 'the host storage port has not finished loading');
    if (sealed) fail(HOST_ERRORS.STORAGE, 'the host storage port is sealed after a failed append');
  }

  function now(): number {
    const value = readClock();
    if (!Number.isFinite(value)) fail(HOST_ERRORS.SESSION_STORE, 'the session clock returned a non-finite time');
    return value;
  }

  function enqueue(body: Record<string, unknown>): void {
    events += 1;
    const key = `${hostId}:${events}`;
    const payload = copy(body) as unknown as JsonValue;
    queue = queue.then(async () => {
      if (sealed) return;
      try {
        await storage.append({
          epoch: epoch as number,
          expectedPosition: null,
          idempotency: { key, scope: 'content' },
          body: payload,
        });
      } catch (error) {
        if (firstFailure === null) firstFailure = error;
        sealed = true;
      }
    });
  }

  function malformed(position: number, detail: string): never {
    return fail(HOST_ERRORS.STORAGE, 'the host storage log carries a malformed record', { position, detail });
  }

  function replayRecord(position: number, body: unknown): void {
    if (!isPlainObject(body) || !nonEmpty(body.kind)) malformed(position, 'a record needs a kind');
    const record = body as Record<string, unknown>;
    switch (record.kind) {
      case 'host.session.issued': {
        const { digest, subject, createdAt, expiresAt } = record;
        if (typeof digest !== 'string' || !DIGEST.test(digest) || sessionsState.has(digest)) {
          malformed(position, 'session digest');
        }
        if (!isPlainObject(subject) || !nonEmpty(subject.sub) || !Array.isArray(subject.roles)
          || (subject.roles as unknown[]).some((role) => !nonEmpty(role))) {
          malformed(position, 'session subject');
        }
        for (const field of ['tenant', 'email', 'department']) {
          const value = subject[field];
          if (value !== null && typeof value !== 'string') malformed(position, `session ${field}`);
        }
        if (!finiteNumber(createdAt) || !finiteNumber(expiresAt) || expiresAt <= createdAt) {
          malformed(position, 'session times');
        }
        sessionsState.set(digest, {
          subject: {
            sub: subject.sub,
            roles: [...subject.roles as string[]],
            tenant: subject.tenant as string | null,
            email: subject.email as string | null,
            department: subject.department as string | null,
          },
          createdAt,
          expiresAt,
          revokedAt: null,
        });
        return;
      }
      case 'host.session.revoked': {
        const { digest, revokedAt } = record;
        if (typeof digest !== 'string' || !DIGEST.test(digest)) malformed(position, 'session digest');
        const session = sessionsState.get(digest);
        if (!session || session.revokedAt !== null || !finiteNumber(revokedAt)) {
          malformed(position, 'session revocation');
        }
        session.revokedAt = revokedAt;
        return;
      }
      case 'host.decision.recorded': {
        const { decision } = record;
        if (!isPlainObject(decision) || !nonEmpty(decision.evaluationId) || !nonEmpty(decision.effect)) {
          malformed(position, 'decision');
        }
        decisionsState.set(decision.evaluationId, copy(decision as HostDecision));
        return;
      }
      case 'host.draft.written': {
        const { digest, key, value, rev } = record;
        if (typeof digest !== 'string' || !DIGEST.test(digest)) malformed(position, 'draft digest');
        if (!isValidDraftKey(key)) malformed(position, 'draft key');
        if (typeof value !== 'string' || value.length > DRAFT_VALUE_MAX) malformed(position, 'draft value');
        if (!positiveInteger(rev)) malformed(position, 'draft revision');
        const bucket = draftsState.get(digest)
          ?? { seq: 0, entries: emptyDictionary<DraftRecord>(), tombstones: emptyDictionary<number>() };
        if (rev !== bucket.seq + 1) malformed(position, 'draft revision');
        if (!Object.hasOwn(bucket.entries, key) && Object.keys(bucket.entries).length >= draftCap) {
          malformed(position, 'draft cap');
        }
        delete bucket.tombstones[key];
        bucket.seq = rev;
        define(bucket.entries, key, { value, rev });
        draftsState.set(digest, bucket);
        return;
      }
      case 'host.draft.deleted': {
        const { digest, key, rev } = record;
        if (typeof digest !== 'string' || !DIGEST.test(digest)) malformed(position, 'draft digest');
        if (!isValidDraftKey(key)) malformed(position, 'draft key');
        if (!positiveInteger(rev)) malformed(position, 'draft revision');
        const bucket = draftsState.get(digest);
        if (!bucket || !Object.hasOwn(bucket.entries, key) || rev !== bucket.seq + 1) {
          malformed(position, 'draft deletion');
        }
        delete bucket.entries[key];
        bucket.seq = rev;
        define(bucket.tombstones, key, rev);
        const names = Object.keys(bucket.tombstones);
        if (names.length > draftCap) {
          names.sort((a, b) => (bucket.tombstones[a] as number) - (bucket.tombstones[b] as number));
          for (const old of names.slice(0, names.length - draftCap)) delete bucket.tombstones[old];
        }
        return;
      }
      default:
        fail(HOST_ERRORS.STORAGE, 'the host storage log carries an unknown record kind', {
          position, kind: record.kind,
        });
    }
  }

  async function collect(): Promise<RawRecord[]> {
    const collected: RawRecord[] = [];
    const deadline = Date.now() + readBudgetMs;
    let after = -1 as Position;
    for (;;) {
      const page: unknown = await storage.read({ after, limit: pageSize, requireApplied: true });
      if (!isPlainObject(page)) fail(HOST_ERRORS.STORAGE, 'the storage port returned a malformed read page');
      const { records, position, barrier } = page;
      if (!Array.isArray(records) || !nonNegativeInteger(position)
        || (barrier !== 'satisfied' && barrier !== 'pending')) {
        fail(HOST_ERRORS.STORAGE, 'the storage port returned a malformed read page');
      }
      if (barrier === 'pending') {
        if (Date.now() >= deadline) fail(HOST_ERRORS.STORAGE, 'the storage port stayed pending past the barrier');
        await new Promise((resolve) => setTimeout(resolve, 5));
        continue;
      }
      let cursor: number = after as unknown as number;
      for (const entry of records) {
        if (!isPlainObject(entry) || !Number.isInteger(entry.position)) {
          fail(HOST_ERRORS.STORAGE, 'the storage port returned a malformed read page');
        }
        const at = entry.position as number;
        if (at <= cursor || at > position) {
          fail(HOST_ERRORS.STORAGE, 'the storage port returned a malformed read page');
        }
        if (!('body' in entry)) fail(HOST_ERRORS.STORAGE, 'the storage port returned a malformed read page');
        collected.push({ position: at, body: entry.body });
        cursor = at;
      }
      if (records.length === 0 || cursor >= position) break;
      after = cursor as Position;
    }
    return collected;
  }

  async function load(): Promise<void> {
    loaded = false;
    await queue;
    const report: unknown = await storage.position();
    if (!isPlainObject(report) || !nonNegativeInteger(report.epoch)) {
      fail(HOST_ERRORS.STORAGE, 'the storage port reported a malformed epoch');
    }
    const nextEpoch = explicitEpoch === undefined ? (report.epoch as number) : (explicitEpoch as number);
    const records = await collect();
    const nextSessions = new Map<string, StoredSession>();
    const nextDecisions = new Map<string, HostDecision>();
    const nextDrafts = new Map<string, DraftBucketState>();
    const previous = { sessionsState, decisionsState, draftsState };
    sessionsState = nextSessions;
    decisionsState = nextDecisions;
    draftsState = nextDrafts;
    try {
      for (const record of records) replayRecord(record.position, record.body);
    } catch (error) {
      sessionsState = previous.sessionsState;
      decisionsState = previous.decisionsState;
      draftsState = previous.draftsState;
      throw error;
    }
    events = records.length;
    epoch = nextEpoch;
    firstFailure = null;
    sealed = false;
    loaded = true;
  }

  const ready = load();
  void ready.catch(() => {});

  async function flush(): Promise<void> {
    await ready;
    await queue;
    if (firstFailure !== null) throw firstFailure;
  }

  async function reload(): Promise<void> {
    await load();
  }

  function freshHandle(): string {
    const candidate = readHandle === undefined
      ? randomBytes(handleSize).toString('base64url')
      : readHandle(handleSize);
    if (!nonEmpty(candidate)) fail(HOST_ERRORS.SESSION_STORE, 'the session handle source returned an empty handle');
    return candidate;
  }

  const sessions: SessionStore = Object.freeze({
    issue(subject: unknown, issueOptions: { ttlMs?: unknown } = {}): IssuedSession {
      guard();
      const normalized = normalizeSubject(subject);
      const ttl = issueOptions?.ttlMs ?? defaultTtl;
      if (!positiveNumber(ttl)) fail(HOST_ERRORS.INPUT, 'a session ttl is a positive number of milliseconds');
      let handle = freshHandle();
      let digest = handleDigest(handle);
      while (sessionsState.has(digest)) {
        handle = freshHandle();
        digest = handleDigest(handle);
      }
      const createdAt = now();
      const expiresAt = createdAt + ttl;
      const stored: SessionSubject = {
        sub: normalized.sub,
        roles: [...normalized.roles],
        tenant: normalized.tenant,
        email: normalized.email,
        department: normalized.department,
      };
      sessionsState.set(digest, { subject: stored, createdAt, expiresAt, revokedAt: null });
      enqueue({
        kind: 'host.session.issued', digest, subject: stored, createdAt, expiresAt,
      });
      return Object.freeze({ handle, expiresAt });
    },

    get(handle: unknown): Readonly<SessionSubject> | null {
      guard();
      if (!nonEmpty(handle)) return null;
      const record = sessionsState.get(handleDigest(handle));
      if (!record) return null;
      const at = now();
      if (record.revokedAt !== null || at >= record.expiresAt) return null;
      return normalizeSubject(record.subject);
    },

    revoke(handle: unknown): boolean {
      guard();
      if (!nonEmpty(handle)) return false;
      const digest = handleDigest(handle);
      const record = sessionsState.get(digest);
      const at = now();
      if (!record || record.revokedAt !== null || at >= record.expiresAt) return false;
      record.revokedAt = at;
      enqueue({ kind: 'host.session.revoked', digest, revokedAt: at });
      return true;
    },
  });

  const decisions: FileDecisionStore = Object.freeze({
    put(decision: unknown): Readonly<HostDecision> {
      guard();
      if (!isPlainObject(decision) || !nonEmpty(decision.evaluationId) || !nonEmpty(decision.effect)) {
        fail(HOST_ERRORS.INPUT, 'a decision carries an evaluationId and an effect');
      }
      const record = copy(decision as HostDecision);
      decisionsState.set(record.evaluationId, record);
      enqueue({ kind: 'host.decision.recorded', decision: copy(record) });
      return Object.freeze(copy(record));
    },

    get(evaluationId: unknown): Readonly<HostDecision> | null {
      guard();
      if (!nonEmpty(evaluationId)) return null;
      const stored = decisionsState.get(evaluationId);
      return stored === undefined ? null : Object.freeze(copy(stored));
    },
  });

  const drafts: FileDraftStore = Object.freeze({
    list(subject: unknown): DraftListState {
      guard();
      const digest = draftBucketDigest(subject);
      const bucket = draftsState.get(digest);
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
    },

    set(subject: unknown, key: unknown, value: unknown): boolean {
      guard();
      const digest = draftBucketDigest(subject);
      if (!isValidDraftKey(key)) {
        fail(HOST_ERRORS.INPUT, "a draft key is 1.." + DRAFT_KEY_MAX + " characters of [A-Za-z0-9._:%~!*'()-]");
      }
      if (typeof value !== 'string') fail(HOST_ERRORS.INPUT, 'a draft value is a string');
      if (value.length > DRAFT_VALUE_MAX) {
        fail(HOST_ERRORS.INPUT, 'a draft value holds at most ' + DRAFT_VALUE_MAX + ' characters');
      }
      const bucket = draftsState.get(digest)
        ?? { seq: 0, entries: emptyDictionary<DraftRecord>(), tombstones: emptyDictionary<number>() };
      if (!Object.hasOwn(bucket.entries, key) && Object.keys(bucket.entries).length >= draftCap) return false;
      delete bucket.tombstones[key];
      const rev = bucket.seq + 1;
      bucket.seq = rev;
      define(bucket.entries, key, { value, rev });
      draftsState.set(digest, bucket);
      enqueue({
        kind: 'host.draft.written', digest, key, value, rev,
      });
      return true;
    },

    delete(subject: unknown, key: unknown): boolean {
      guard();
      const digest = draftBucketDigest(subject);
      if (!isValidDraftKey(key)) {
        fail(HOST_ERRORS.INPUT, "a draft key is 1.." + DRAFT_KEY_MAX + " characters of [A-Za-z0-9._:%~!*'()-]");
      }
      const bucket = draftsState.get(digest);
      if (!bucket || !Object.hasOwn(bucket.entries, key)) return false;
      delete bucket.entries[key];
      const rev = bucket.seq + 1;
      bucket.seq = rev;
      define(bucket.tombstones, key, rev);
      const names = Object.keys(bucket.tombstones);
      if (names.length > draftCap) {
        names.sort((a, b) => (bucket.tombstones[a] as number) - (bucket.tombstones[b] as number));
        for (const old of names.slice(0, names.length - draftCap)) delete bucket.tombstones[old];
      }
      enqueue({
        kind: 'host.draft.deleted', digest, key, rev,
      });
      return true;
    },
  });

  return Object.freeze({
    port: storage, hostId, ready, sessions, decisions, drafts, flush, reload,
  });
}
