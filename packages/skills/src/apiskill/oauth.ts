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

import { API_SKILL_ERRORS, ApiSkillError, inputError, isObject } from './internal.js';

export const OAUTH2_TOKEN_DEFAULTS = Object.freeze({
  refreshSkewMs: 60000,
});

export interface OAuth2TokenLease {
  accessToken: string;
  expiresAt: number;
}

export interface OAuth2TokenRequest {
  credentialId: string;
  now: number;
}

export type OAuth2TokenFetcher = (
  request: OAuth2TokenRequest,
) => Promise<OAuth2TokenLease> | OAuth2TokenLease;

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
}

interface CachedToken {
  accessToken: string;
  expiresAt: number;
}

const CREDENTIAL_ID = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function unavailable(credentialId: string): ApiSkillError {
  return new ApiSkillError(API_SKILL_ERRORS.SECRET_MISSING, 'oauth2 token is not available', {
    ref: credentialId,
  });
}

function requireCredentialId(credentialId: unknown): string {
  if (typeof credentialId !== 'string' || !CREDENTIAL_ID.test(credentialId)) {
    throw inputError('oauth2 credential id must be a valid identifier');
  }
  return credentialId;
}

function validateLease(lease: unknown, credentialId: string, currentTime: number): CachedToken {
  if (!isObject(lease)) throw unavailable(credentialId);
  const accessToken = lease.accessToken;
  if (typeof accessToken !== 'string' || accessToken === '' || /[\r\n]/.test(accessToken)) {
    throw unavailable(credentialId);
  }
  const expiresAt = lease.expiresAt;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= currentTime) {
    throw unavailable(credentialId);
  }
  return { accessToken, expiresAt };
}

/**
 * Create a caching OAuth2 token source with early refresh and single-flight
 * coalescing. `fetchToken` is the only egress and stays provider-agnostic: the
 * host decides which token endpoint, client credentials or token exchange it
 * performs, and the source only validates and caches the resulting lease.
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
  const now = (options.now === undefined ? Date.now : options.now) as () => number;
  const cache = new Map<string, CachedToken>();
  const pending = new Map<string, Promise<CachedToken>>();

  const fetchLease = async (credentialId: string): Promise<CachedToken> => {
    let raw: unknown;
    try {
      raw = await fetchToken({ credentialId, now: now() });
    } catch {
      throw unavailable(credentialId);
    }
    return validateLease(raw, credentialId, now());
  };

  const token = async (credentialId: string): Promise<string> => {
    const id = requireCredentialId(credentialId);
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
    const id = requireCredentialId(credentialId);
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
    const id = requireCredentialId(credentialId);
    cache.delete(id);
    pending.delete(id);
  };

  return { token, refresh, invalidate };
}
