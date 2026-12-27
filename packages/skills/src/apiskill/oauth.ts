// OAuth2 access-token source for catalog operations.
//
// A catalog operation never carries a token value. When its auth references a
// credential whose registry entry is `{ type: 'oauth2' }`, the host injects a
// provider-agnostic `fetchToken` callback and the source owns the cache: one
// access token per credential id, refreshed ahead of expiry by a configurable
// skew (60 seconds by default, the same early-refresh window used by proxy
// auth handlers), and concurrent `token()` calls for one id are coalesced
// into a single refresh. `refresh(credentialId, staleToken)` is the forced
// path used after an upstream 401: it compares the rejected token with the
// cache so a token that was already rotated by another step is reused without
// another fetch, and concurrent forced refreshes of the same stale token join
// one in-flight fetch. Any refresh failure or malformed lease fails closed
// with `E_APISKILL_SECRET_MISSING` carrying only the credential id; resolved
// token values never enter errors, traces, digests or audit records.
//
// Refresh-token rotation write-back (RFC 9700 / OAuth 2.0 Security BCP): a
// lease may carry `refreshToken`; the source forwards the currently held
// refresh token in the next `fetchToken` request, never reuses a superseded
// refresh token, and writes every new or not-yet-persisted refresh token back
// through the optional `writeRefreshToken` port before the new access token is
// returned or cached. A write-back failure fails closed: the new access token
// is discarded from the cache, the superseded refresh token stays retired in
// memory, and the next call retries the write-back (or accepts a further
// rotation) instead of replaying a token the authorization server already
// consumed. A lease that introduces a refresh token without a write-back port
// fails closed as malformed configuration for that credential.

import { API_SKILL_ERRORS, ApiSkillError, inputError, isObject } from './internal.js';

export const OAUTH2_TOKEN_DEFAULTS = Object.freeze({
  refreshSkewMs: 60000,
});

export interface OAuth2TokenLease {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
}

export interface OAuth2TokenRequest {
  credentialId: string;
  now: number;
  refreshToken?: string;
}

export type OAuth2TokenFetcher = (
  request: OAuth2TokenRequest,
) => Promise<OAuth2TokenLease> | OAuth2TokenLease;

/** One durable refresh-token rotation the host must persist. */
export interface OAuth2RefreshTokenWriteback {
  credentialId: string;
  refreshToken: string;
  now: number;
}

export type OAuth2RefreshTokenWriter = (
  writeback: OAuth2RefreshTokenWriteback,
) => Promise<void> | void;

/** The minimal host-injected token port used by the skill runtime. */
export interface OperationTokenSource {
  token(credentialId: string): Promise<string>;
  refresh?(credentialId: string, staleToken: string): Promise<string>;
}

export interface OAuth2TokenSource extends OperationTokenSource {
  invalidate(credentialId: string): void;
  refresh(credentialId: string, staleToken: string): Promise<string>;
}

export interface OAuth2TokenSourceOptions {
  fetchToken: OAuth2TokenFetcher;
  refreshSkewMs?: number;
  now?: () => number;
  writeRefreshToken?: OAuth2RefreshTokenWriter;
}

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

const CREDENTIAL_ID = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** Fail-closed token unavailability carrying only the credential id. */
export function oauth2Unavailable(credentialId: string): ApiSkillError {
  return new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING, 'oauth2 token is not available', {
    ref: credentialId,
  });
}

/** Validate a credential identifier before any cache or vault access. */
export function requireOAuth2CredentialId(credentialId: unknown): string {
  if (typeof credentialId !== 'string' || !CREDENTIAL_ID.test(credentialId)) {
    throw inputError('oauth2 credential id must be a valid identifier');
  }
  return credentialId;
}

/** A refresh token is a non-empty single-line string. */
export function validOAuth2RefreshToken(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !/[\r\n]/.test(value);
}

/** Validate a token-endpoint lease and fail closed on any malformed field. */
export function validateOAuth2Lease(
  lease: unknown,
  credentialId: string,
  currentTime: number,
): OAuth2TokenLease {
  if (!isObject(lease)) throw oauth2Unavailable(credentialId);
  const accessToken = lease.accessToken;
  if (typeof accessToken !== 'string' || accessToken === '' || /[\r\n]/.test(accessToken)) {
    throw oauth2Unavailable(credentialId);
  }
  const expiresAt = lease.expiresAt;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= currentTime) {
    throw oauth2Unavailable(credentialId);
  }
  const refreshToken = lease.refreshToken;
  if (refreshToken !== undefined && !validOAuth2RefreshToken(refreshToken)) {
    throw oauth2Unavailable(credentialId);
  }
  return refreshToken === undefined
    ? { accessToken, expiresAt }
    : { accessToken, expiresAt, refreshToken };
}

/**
 * Create a caching OAuth2 token source with early refresh, single-flight
 * coalescing and fail-closed refresh-token rotation write-back. `fetchToken`
 * is the only egress and stays provider-agnostic: the host decides which token
 * endpoint, client credentials or token exchange it performs, and the source
 * only validates, rotates and caches the resulting lease.
 */
export function createOAuth2TokenSource(options: unknown): OAuth2TokenSource {
  if (!isObject(options) || typeof options.fetchToken !== 'function') {
    throw inputError('oauth2 token source needs a fetchToken function');
  }
  const fetchToken = options.fetchToken as OAuth2TokenFetcher;
  const skew = options.refreshSkewMs === undefined
    ? OAUTH2_TOKEN_DEFAULTS.refreshSkewMs : options.refreshSkewMs;
  if (typeof skew !== 'number' || !Number.isFinite(skew) || skew < 0) {
    throw inputError('oauth2 refreshSkewMs must be a non-negative number');
  }
  if (options.now !== undefined && typeof options.now !== 'function') {
    throw inputError('oauth2 token source now must be a function');
  }
  if (options.writeRefreshToken !== undefined && typeof options.writeRefreshToken !== 'function') {
    throw inputError('oauth2 writeRefreshToken must be a function');
  }
  const now = (options.now === undefined ? Date.now : options.now) as () => number;
  const writer = options.writeRefreshToken as OAuth2RefreshTokenWriter | undefined;
  const cache = new Map<string, CachedToken>();
  const pending = new Map<string, Promise<CachedToken>>();
  // Latest refresh token learned from the authorization server; superseded
  // values are dropped immediately so they can never be replayed.
  const heldRefreshTokens = new Map<string, string>();
  // Last refresh token durably persisted through `writeRefreshToken`.
  const writtenRefreshTokens = new Map<string, string>();

  const fetchLease = async (credentialId: string): Promise<CachedToken> => {
    const held = heldRefreshTokens.get(credentialId);
    const request: OAuth2TokenRequest = held === undefined
      ? { credentialId, now: now() }
      : { credentialId, now: now(), refreshToken: held };
    let raw: unknown;
    try {
      raw = await fetchToken(request);
    } catch {
      throw oauth2Unavailable(credentialId);
    }
    const lease = validateOAuth2Lease(raw, credentialId, now());
    if (lease.refreshToken !== undefined && lease.refreshToken !== held) {
      heldRefreshTokens.set(credentialId, lease.refreshToken);
    }
    const target = heldRefreshTokens.get(credentialId);
    if (target !== undefined && writtenRefreshTokens.get(credentialId) !== target) {
      if (writer === undefined) throw oauth2Unavailable(credentialId);
      try {
        await writer({ credentialId, refreshToken: target, now: now() });
      } catch {
        throw oauth2Unavailable(credentialId);
      }
      writtenRefreshTokens.set(credentialId, target);
    }
    return { accessToken: lease.accessToken, expiresAt: lease.expiresAt };
  };

  const token = async (credentialId: string): Promise<string> => {
    const id = requireOAuth2CredentialId(credentialId);
    const cached = cache.get(id);
    if (cached !== undefined) {
      if (cached.expiresAt - now() > skew) return cached.accessToken;
      cache.delete(id);
    }
    const inFlight = pending.get(id);
    if (inFlight !== undefined) return (await inFlight).accessToken;
    const started = fetchLease(id);
    pending.set(id, started);
    try {
      const lease = await started;
      if (pending.get(id) === started) cache.set(id, lease);
      return lease.accessToken;
    } finally {
      if (pending.get(id) === started) pending.delete(id);
    }
  };

  const refresh = async (credentialId: string, staleToken: string): Promise<string> => {
    const id = requireOAuth2CredentialId(credentialId);
    if (typeof staleToken !== 'string' || staleToken === '' || /[\r\n]/.test(staleToken)) {
      throw inputError('oauth2 stale token must be a single-line string');
    }
    const cached = cache.get(id);
    if (cached !== undefined && cached.accessToken !== staleToken) {
      if (cached.expiresAt - now() > skew) return cached.accessToken;
      return token(id);
    }
    if (cached !== undefined) cache.delete(id);
    return token(id);
  };

  const invalidate = (credentialId: string): void => {
    const id = requireOAuth2CredentialId(credentialId);
    cache.delete(id);
    pending.delete(id);
  };

  return { token, refresh, invalidate };
}
