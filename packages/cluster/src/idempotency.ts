// The idempotency window for Idempotency-Key writes.
//
// A key is a promise about one request body: the same key with the same digest
// replays the stored result, the same key with a different digest is a named
// conflict, and a key still in flight refuses a duplicate until it settles.
// Entries expire on the injected logical clock, never on wall time.

import { ClusterError, CLUSTER_ERRORS } from './errors.js';
import type {
  IdempotencyDecision, IdempotencyEntryInput, IdempotencyStore, IdempotencyStoreOptions,
  StoredReply,
} from './types.js';

interface IdempotencyEntry {
  key: string;
  digest: string;
  state: 'pending' | 'complete';
  response: StoredReply | null;
  expiresAt: number;
}

export function createIdempotencyStore({ ttl = 300, now = () => 0 }: IdempotencyStoreOptions = {}): IdempotencyStore {
  if (!Number.isInteger(ttl) || ttl <= 0) {
    throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'ttl must be a positive integer');
  }
  if (typeof now !== 'function') {
    throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'now must be a function');
  }
  const entries = new Map<string, IdempotencyEntry>();

  const live = (key: string): IdempotencyEntry | null => {
    const entry = entries.get(key);
    if (entry === undefined) return null;
    if (now() >= entry.expiresAt) {
      entries.delete(key);
      return null;
    }
    return entry;
  };

  function enter({ key, digest }: IdempotencyEntryInput): IdempotencyDecision {
    if (typeof key !== 'string' || key.length === 0) {
      throw new ClusterError(CLUSTER_ERRORS.IDEMPOTENCY_REQUIRED, 'Idempotency-Key header is required');
    }
    if (typeof digest !== 'string' || digest.length === 0) {
      throw new ClusterError(CLUSTER_ERRORS.IDEMPOTENCY_REQUIRED, 'idempotency digest is required');
    }
    const existing = live(key);
    if (existing !== null) {
      if (existing.digest !== digest) {
        throw new ClusterError(CLUSTER_ERRORS.IDEMPOTENCY_CONFLICT,
          'Idempotency-Key was already used with a different payload', { key });
      }
      if (existing.state === 'pending') {
        throw new ClusterError(CLUSTER_ERRORS.IDEMPOTENCY_INFLIGHT,
          'a request with this Idempotency-Key is still in flight', { key });
      }
      return Object.freeze({ replay: existing.response, entered: false });
    }
    entries.set(key, { key, digest, state: 'pending', response: null, expiresAt: now() + ttl });
    return Object.freeze({ replay: null, entered: true });
  }

  function complete(key: string, response: StoredReply): StoredReply {
    const entry = entries.get(key);
    if (entry === undefined || entry.state !== 'pending') {
      throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'complete requires a pending entry', { key });
    }
    entry.state = 'complete';
    entry.response = response;
    entry.expiresAt = now() + ttl;
    return response;
  }

  function abort(key: string): boolean {
    const entry = entries.get(key);
    if (entry !== undefined && entry.state === 'pending') {
      entries.delete(key);
      return true;
    }
    return false;
  }

  return Object.freeze({
    enter,
    complete,
    abort,
    get size() {
      return entries.size;
    },
  });
}
