// Cross-process fenced OAuth2 refresh-token authority.
//
// Refresh-token rotation (RFC 9700 section 4.14) turns the token endpoint into
// a single-use grant: two processes that refresh the same credential at the
// same time would replay a consumed refresh token and trigger reuse detection
// for the whole token family. This module coordinates every process through a
// host-injected linearizable compare-and-set vault that owns the token state
// and a monotonic fencing epoch per credential.
//
// Every refresh is a two-step conditional transition: a claim CAS advances the
// epoch and leases the refresh to one holder, and a commit CAS advances the
// epoch again while publishing the rotated token lease. Because every
// transition requires the exact epoch it read, a holder whose lease expired and
// was taken over cannot commit a stale access or refresh token: its commit CAS
// fails, the rotated material is discarded and the call fails closed. Waiters
// poll the vault for the committed lease, adopt it without calling the token
// endpoint, and never replay the consumed refresh token. A failed or malformed
// fetch releases the claim through another conditional transition so another
// holder can proceed without waiting for the lease to expire.
//
// Token values stay inside the source, the vault and the injected fetcher:
// errors carry only the credential id. The optional durable mirror writer
// receives the commit epoch as a fencing token so a host-side credential store
// can reject an older writer.

import { inputError, isObject } from './internal.js';
import {
  OAUTH2_TOKEN_DEFAULTS, oauth2Unavailable, requireOAuth2CredentialId,
  validOAuth2RefreshToken, validateOAuth2Lease,
} from './oauth.js';
import type {
  OAuth2RefreshTokenWriteback, OAuth2TokenFetcher, OAuth2TokenLease, OAuth2TokenRequest,
  OAuth2TokenSource,
} from './oauth.js';

export const OAUTH2_FENCE_DEFAULTS = Object.freeze({
  leaseMs: 30000,
  waitTimeoutMs: 5000,
  pollIntervalMs: 25,
  maxClaims: 4,
  refreshSkewMs: OAUTH2_TOKEN_DEFAULTS.refreshSkewMs,
});
export const OAUTH2_FENCE_MAX_CLAIMS = 16;

const HOLDER = /^[A-Za-z0-9._:-]{1,128}$/;

/** Credential state committed to the cross-process vault. */
export interface OAuth2RefreshRecord {
  epoch: number;
  owner?: string;
  leaseExpiresAt?: number;
  accessToken?: string;
  expiresAt?: number;
  refreshToken?: string;
}

/**
 * Linearizable compare-and-set vault shared by every process that refreshes a
 * credential. `compareAndSet` succeeds only when the stored record's epoch
 * equals `expectedEpoch` (`null` requires no record) and `next.epoch` is
 * strictly greater than the expected epoch.
 */
export interface OAuth2RefreshVault {
  read(credentialId: string): Promise<OAuth2RefreshRecord | undefined> | OAuth2RefreshRecord | undefined;
  compareAndSet(
    credentialId: string,
    expectedEpoch: number | null,
    next: OAuth2RefreshRecord,
  ): Promise<boolean> | boolean;
}

/** Durable write-back carrying the commit epoch as its fencing token. */
export interface OAuth2FencedRefreshTokenWriteback extends OAuth2RefreshTokenWriteback {
  fencingToken: number;
}

export type OAuth2FencedRefreshTokenWriter = (
  writeback: OAuth2FencedRefreshTokenWriteback,
) => Promise<void> | void;

export interface FencedOAuth2TokenSourceOptions {
  fetchToken: OAuth2TokenFetcher;
  vault: OAuth2RefreshVault;
  holder: string;
  writeRefreshToken?: OAuth2FencedRefreshTokenWriter;
  leaseMs?: number;
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
  maxClaims?: number;
  refreshSkewMs?: number;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

function boundedNumber(value: unknown, fallback: number, minimum: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) {
    throw inputError(`oauth2 fence ${name} must be a finite number >= ${minimum}`);
  }
  return value;
}

function validateFenceRecord(raw: unknown, credentialId: string): OAuth2RefreshRecord | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) throw oauth2Unavailable(credentialId);
  const { epoch, owner, leaseExpiresAt, accessToken, expiresAt, refreshToken } = raw;
  if (typeof epoch !== 'number') throw oauth2Unavailable(credentialId);
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw oauth2Unavailable(credentialId);
  if (owner !== undefined) {
    if (typeof owner !== 'string' || !HOLDER.test(owner)) throw oauth2Unavailable(credentialId);
    if (typeof leaseExpiresAt !== 'number' || !Number.isFinite(leaseExpiresAt)) {
      throw oauth2Unavailable(credentialId);
    }
  } else if (leaseExpiresAt !== undefined) {
    throw oauth2Unavailable(credentialId);
  }
  if (accessToken === undefined) {
    if (expiresAt !== undefined) throw oauth2Unavailable(credentialId);
  } else {
    if (typeof accessToken !== 'string' || accessToken === '' || /[\r\n]/.test(accessToken)) {
      throw oauth2Unavailable(credentialId);
    }
    if (typeof expiresAt !== 'number') throw oauth2Unavailable(credentialId);
    if (!Number.isFinite(expiresAt)) throw oauth2Unavailable(credentialId);
  }
  if (refreshToken !== undefined && !validOAuth2RefreshToken(refreshToken)) {
    throw oauth2Unavailable(credentialId);
  }
  const ownerId = owner as string | undefined;
  const leaseUntil = leaseExpiresAt as number | undefined;
  const token = accessToken as string | undefined;
  const expires = expiresAt as number | undefined;
  const refresh = refreshToken as string | undefined;
  return {
    epoch,
    ...(ownerId === undefined ? {} : { owner: ownerId }),
    ...(leaseUntil === undefined ? {} : { leaseExpiresAt: leaseUntil }),
    ...(token === undefined ? {} : { accessToken: token }),
    ...(expires === undefined ? {} : { expiresAt: expires }),
    ...(refresh === undefined ? {} : { refreshToken: refresh }),
  };
}

/**
 * Create an OAuth2 token source whose refresh rotations are fenced across
 * processes by a shared compare-and-set vault.
 */
export function createFencedOAuth2TokenSource(options: unknown): OAuth2TokenSource {
  if (!isObject(options)) {
    throw inputError('oauth2 fenced token source options must be an object');
  }
  if (typeof options.fetchToken !== 'function') {
    throw inputError('oauth2 fenced token source needs a fetchToken function');
  }
  const vault = options.vault;
  if (!isObject(vault) || typeof vault.read !== 'function' || typeof vault.compareAndSet !== 'function') {
    throw inputError('oauth2 fenced token source needs a vault with read and compareAndSet');
  }
  if (typeof options.holder !== 'string' || !HOLDER.test(options.holder)) {
    throw inputError('oauth2 fence holder must be a 1..128 character identifier');
  }
  if (options.writeRefreshToken !== undefined && typeof options.writeRefreshToken !== 'function') {
    throw inputError('oauth2 fenced writeRefreshToken must be a function');
  }
  if (options.now !== undefined && typeof options.now !== 'function') {
    throw inputError('oauth2 fenced now must be a function');
  }
  if (options.wait !== undefined && typeof options.wait !== 'function') {
    throw inputError('oauth2 fenced wait must be a function');
  }
  const fetchToken = options.fetchToken as OAuth2TokenFetcher;
  const holder = options.holder;
  const leaseMs = boundedNumber(options.leaseMs, OAUTH2_FENCE_DEFAULTS.leaseMs, 1, 'leaseMs');
  const waitTimeoutMs = boundedNumber(
    options.waitTimeoutMs, OAUTH2_FENCE_DEFAULTS.waitTimeoutMs, 0, 'waitTimeoutMs',
  );
  const pollIntervalMs = boundedNumber(
    options.pollIntervalMs, OAUTH2_FENCE_DEFAULTS.pollIntervalMs, 1, 'pollIntervalMs',
  );
  const skew = boundedNumber(
    options.refreshSkewMs, OAUTH2_FENCE_DEFAULTS.refreshSkewMs, 0, 'refreshSkewMs',
  );
  const rawMaxClaims = options.maxClaims;
  let maxClaims: number = OAUTH2_FENCE_DEFAULTS.maxClaims;
  if (rawMaxClaims !== undefined) {
    if (typeof rawMaxClaims !== 'number' || !Number.isSafeInteger(rawMaxClaims)
      || rawMaxClaims < 1 || rawMaxClaims > OAUTH2_FENCE_MAX_CLAIMS) {
      throw inputError(`oauth2 fence maxClaims must be an integer 1..${OAUTH2_FENCE_MAX_CLAIMS}`);
    }
    maxClaims = rawMaxClaims;
  }
  const now = options.now === undefined ? Date.now : options.now as () => number;
  const wait = options.wait === undefined
    ? (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); })
    : options.wait as (ms: number) => Promise<void>;
  const writer = options.writeRefreshToken as OAuth2FencedRefreshTokenWriter | undefined;
  const store = vault as unknown as OAuth2RefreshVault;

  const cache = new Map<string, { accessToken: string; expiresAt: number }>();
  const pending = new Map<string, Promise<string>>();
  const mirrored = new Map<string, string>();
  const pendingMirror = new Map<string, { refreshToken: string; fencingToken: number }>();

  const readRecord = async (credentialId: string): Promise<OAuth2RefreshRecord | undefined> => {
    let raw: unknown;
    try {
      raw = await store.read(credentialId);
    } catch {
      throw oauth2Unavailable(credentialId);
    }
    return validateFenceRecord(raw, credentialId);
  };

  const transition = async (
    credentialId: string,
    expectedEpoch: number | null,
    next: OAuth2RefreshRecord,
  ): Promise<boolean> => {
    try {
      return await store.compareAndSet(credentialId, expectedEpoch, next) === true;
    } catch {
      return false;
    }
  };

  const persistMirror = async (
    credentialId: string,
    refreshToken: string,
    fencingToken: number,
  ): Promise<void> => {
    try {
      await writer!({ credentialId, refreshToken, now: now(), fencingToken });
    } catch {
      pendingMirror.set(credentialId, { refreshToken, fencingToken });
      throw oauth2Unavailable(credentialId);
    }
    mirrored.set(credentialId, refreshToken);
    pendingMirror.delete(credentialId);
  };

  const flushMirror = async (credentialId: string): Promise<void> => {
    const pendingWrite = pendingMirror.get(credentialId);
    if (pendingWrite === undefined) return;
    await persistMirror(credentialId, pendingWrite.refreshToken, pendingWrite.fencingToken);
  };

  const release = async (
    credentialId: string,
    claimed: OAuth2RefreshRecord,
    claimEpoch: number,
  ): Promise<void> => {
    const released: OAuth2RefreshRecord = {
      epoch: claimEpoch + 1,
      ...(claimed.accessToken === undefined ? {} : { accessToken: claimed.accessToken }),
      ...(claimed.expiresAt === undefined ? {} : { expiresAt: claimed.expiresAt }),
      ...(claimed.refreshToken === undefined ? {} : { refreshToken: claimed.refreshToken }),
    };
    await transition(credentialId, claimEpoch, released);
  };

  const acquire = async (credentialId: string, staleToken: string | undefined): Promise<string> => {
    const deadline = now() + waitTimeoutMs;
    const maxPolls = Math.max(1, Math.ceil(waitTimeoutMs / pollIntervalMs)) + 1;
    let claims = 0;
    let polls = 0;
    for (;;) {
      await flushMirror(credentialId);
      const record = await readRecord(credentialId);
      if (record !== undefined && record.accessToken !== undefined
        && record.expiresAt! - now() > skew && record.accessToken !== staleToken) {
        cache.set(credentialId, { accessToken: record.accessToken, expiresAt: record.expiresAt! });
        return record.accessToken;
      }
      const current = now();
      const leaseHeld = record !== undefined && record.owner !== undefined
        && record.leaseExpiresAt! > current;
      if (leaseHeld) {
        if (current >= deadline || polls >= maxPolls) throw oauth2Unavailable(credentialId);
        await wait(Math.min(pollIntervalMs, Math.max(1, deadline - current)));
        polls += 1;
        continue;
      }
      if (claims >= maxClaims) throw oauth2Unavailable(credentialId);
      const carried: OAuth2RefreshRecord = record === undefined
        ? { epoch: 0 }
        : {
          epoch: record.epoch,
          ...(record.accessToken === undefined ? {} : { accessToken: record.accessToken }),
          ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
          ...(record.refreshToken === undefined ? {} : { refreshToken: record.refreshToken }),
        };
      const claimEpoch = carried.epoch + 1;
      const claimed: OAuth2RefreshRecord = {
        ...carried,
        epoch: claimEpoch,
        owner: holder,
        leaseExpiresAt: current + leaseMs,
      };
      claims += 1;
      if (!(await transition(credentialId, record === undefined ? null : record.epoch, claimed))) {
        continue;
      }
      const request: OAuth2TokenRequest = {
        credentialId,
        now: now(),
        ...(claimed.refreshToken === undefined ? {} : { refreshToken: claimed.refreshToken }),
      };
      let raw: unknown;
      try {
        raw = await fetchToken(request);
      } catch {
        await release(credentialId, claimed, claimEpoch);
        throw oauth2Unavailable(credentialId);
      }
      let lease: OAuth2TokenLease;
      try {
        lease = validateOAuth2Lease(raw, credentialId, now());
      } catch (error) {
        await release(credentialId, claimed, claimEpoch);
        throw error;
      }
      const refreshToken = lease.refreshToken ?? claimed.refreshToken;
      const committed: OAuth2RefreshRecord = {
        epoch: claimEpoch + 1,
        accessToken: lease.accessToken,
        expiresAt: lease.expiresAt,
        ...(refreshToken === undefined ? {} : { refreshToken }),
      };
      if (!(await transition(credentialId, claimEpoch, committed))) {
        throw oauth2Unavailable(credentialId);
      }
      if (writer !== undefined && refreshToken !== undefined
        && mirrored.get(credentialId) !== refreshToken) {
        await persistMirror(credentialId, refreshToken, committed.epoch);
      }
      cache.set(credentialId, { accessToken: lease.accessToken, expiresAt: lease.expiresAt });
      return lease.accessToken;
    }
  };

  const ensure = (credentialId: string, staleToken: string | undefined): Promise<string> => {
    const inFlight = pending.get(credentialId);
    if (inFlight !== undefined) return inFlight;
    const started = acquire(credentialId, staleToken);
    pending.set(credentialId, started);
    return started.finally(() => {
      if (pending.get(credentialId) === started) pending.delete(credentialId);
    });
  };

  const token = async (credentialId: string): Promise<string> => {
    const id = requireOAuth2CredentialId(credentialId);
    const cached = cache.get(id);
    if (cached !== undefined) {
      if (cached.expiresAt - now() > skew) return cached.accessToken;
      cache.delete(id);
    }
    return ensure(id, undefined);
  };

  const refresh = async (credentialId: string, staleToken: string): Promise<string> => {
    const id = requireOAuth2CredentialId(credentialId);
    if (!validOAuth2RefreshToken(staleToken)) {
      throw inputError('oauth2 stale token must be a single-line string');
    }
    const cached = cache.get(id);
    if (cached !== undefined && cached.accessToken !== staleToken) {
      if (cached.expiresAt - now() > skew) return cached.accessToken;
      return token(id);
    }
    if (cached !== undefined) cache.delete(id);
    const first = await ensure(id, staleToken);
    if (first !== staleToken) return first;
    cache.delete(id);
    return ensure(id, staleToken);
  };

  const invalidate = (credentialId: string): void => {
    const id = requireOAuth2CredentialId(credentialId);
    cache.delete(id);
    pending.delete(id);
  };

  return { token, refresh, invalidate };
}
