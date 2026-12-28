// DPoP-bound OAuth2 token endpoint requests (RFC 9449 section 5).
//
// An authorization server that enforces DPoP on a token endpoint requires
// every token request to carry a `DPoP` proof JWT bound to the request method
// (`htm: POST`) and the token endpoint URL (`htu`, normalized without query or
// fragment) and to omit the access-token hash (`ath`). When the server answers
// with `error: "use_dpop_nonce"` and a `DPoP-Nonce` header the same request
// must be repeated with a fresh proof that carries the `nonce` claim; a nonce
// on a successful response rotates the value used by the next request.
//
// This adapter wraps a host-provided token fetcher so the product owns that
// proof lifecycle: it holds the latest server nonce, stamps a fresh proof for
// every attempt, forwards only closed request fields, bounds nonce-challenge
// retries, strips transport-only response fields and fails closed on malformed
// nonces, proofs or responses. The DPoP private key never leaves the injected
// signer; the compact proof is the only DPoP material handed to the fetcher.
//
// The signer is a structural port compatible with `createDpopProver` from
// the runtime `sandbox` engine (EdDSA or ES256), keeping this package
// independent of the sandbox package.

import { inputError, isObject } from './internal.js';
import type { OAuth2TokenLease, OAuth2TokenRequest } from './oauth.js';

export const OAUTH2_DPOP_DEFAULTS = Object.freeze({
  maxNonceRetries: 2,
});
export const OAUTH2_DPOP_MAX_NONCE_RETRIES = 8;
const JKT = /^[A-Za-z0-9_-]{43}$/;
const NONCE = /^[A-Za-z0-9._~-]{16,128}$/;

/** Structural DPoP signer port; a sandbox `createDpopProver` satisfies it. */
export interface OAuth2DpopSigner {
  readonly jkt: string;
  prove(input: { method: string; url: string; nonce?: string }): string;
}

/** Token request handed to the host fetcher together with its DPoP proof. */
export interface OAuth2DpopTokenRequest extends OAuth2TokenRequest {
  dpopProof: string;
}

/** Token lease that may carry the rotated `DPoP-Nonce` response header value. */
export interface OAuth2DpopTokenResponse extends OAuth2TokenLease {
  dpopNonce?: string;
}

export type OAuth2DpopTokenFetcher = (
  request: OAuth2DpopTokenRequest,
) => Promise<OAuth2DpopTokenResponse> | OAuth2DpopTokenResponse;

/** Thrown by a host fetcher when the server asked for a DPoP nonce. */
export class OAuth2DpopNonceChallenge extends Error {
  readonly nonce: string;

  constructor(nonce: string) {
    super('oauth2 token endpoint requires a DPoP nonce');
    this.name = 'OAuth2DpopNonceChallenge';
    this.nonce = nonce;
  }
}

export interface OAuth2DpopTokenFetcherOptions {
  endpoint: string;
  dpop: OAuth2DpopSigner;
  fetch: OAuth2DpopTokenFetcher;
  maxNonceRetries?: number;
}

function normalizedEndpoint(endpoint: unknown): string {
  if (typeof endpoint !== 'string' || endpoint === '') {
    throw inputError('oauth2 dpop endpoint must be a non-empty URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw inputError('oauth2 dpop endpoint must be an absolute URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw inputError('oauth2 dpop endpoint must use http or https');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw inputError('oauth2 dpop endpoint must not carry a query or fragment');
  }
  return `${parsed.origin}${parsed.pathname}`;
}

function nonceOf(value: unknown): string {
  if (typeof value !== 'string' || !NONCE.test(value)) {
    throw inputError('oauth2 dpop nonce must be 16..128 base64url characters');
  }
  return value;
}

/**
 * Wrap a token fetcher with the RFC 9449 token-endpoint DPoP lifecycle.
 * The returned fetcher is passed as `fetchToken` to `createOAuth2TokenSource`.
 */
export function createOAuth2DpopTokenFetcher(
  options: OAuth2DpopTokenFetcherOptions,
): (request: OAuth2TokenRequest) => Promise<OAuth2TokenLease> {
  if (!isObject(options)) throw inputError('oauth2 dpop fetcher options must be an object');
  const endpoint = normalizedEndpoint(options.endpoint);
  const signer = options.dpop;
  if (!isObject(signer) || typeof signer.prove !== 'function') {
    throw inputError('oauth2 dpop signer must expose prove');
  }
  if (typeof signer.jkt !== 'string' || !JKT.test(signer.jkt)) {
    throw inputError('oauth2 dpop signer must expose a valid key thumbprint jkt');
  }
  if (typeof options.fetch !== 'function') {
    throw inputError('oauth2 dpop fetcher needs a fetch function');
  }
  const maxNonceRetries = options.maxNonceRetries === undefined
    ? OAUTH2_DPOP_DEFAULTS.maxNonceRetries
    : options.maxNonceRetries;
  if (typeof maxNonceRetries !== 'number' || !Number.isSafeInteger(maxNonceRetries)
    || maxNonceRetries < 0 || maxNonceRetries > OAUTH2_DPOP_MAX_NONCE_RETRIES) {
    throw inputError(
      `oauth2 dpop maxNonceRetries must be an integer 0..${OAUTH2_DPOP_MAX_NONCE_RETRIES}`,
    );
  }
  const dial = options.fetch;
  let nonce: string | undefined;

  return async (request: OAuth2TokenRequest): Promise<OAuth2TokenLease> => {
    let remaining = maxNonceRetries;
    for (;;) {
      const proofInput: { method: string; url: string; nonce?: string } = {
        method: 'POST',
        url: endpoint,
      };
      if (nonce !== undefined) proofInput.nonce = nonce;
      const dpopProof = signer.prove(proofInput);
      if (typeof dpopProof !== 'string' || dpopProof === '' || /[\r\n]/.test(dpopProof)) {
        throw inputError('oauth2 dpop signer must return a single-line proof');
      }
      const forwarded: OAuth2DpopTokenRequest = {
        credentialId: request.credentialId,
        now: request.now,
        ...(request.refreshToken === undefined ? {} : { refreshToken: request.refreshToken }),
        dpopProof,
      };
      let response: OAuth2DpopTokenResponse;
      try {
        response = await dial(forwarded);
      } catch (error) {
        if (!(error instanceof OAuth2DpopNonceChallenge)) throw error;
        if (remaining === 0) throw error;
        nonce = nonceOf(error.nonce);
        remaining -= 1;
        continue;
      }
      if (!isObject(response)) return response;
      if (response.dpopNonce !== undefined) nonce = nonceOf(response.dpopNonce);
      const lease = response as OAuth2DpopTokenResponse;
      return {
        accessToken: lease.accessToken,
        expiresAt: lease.expiresAt,
        ...(lease.refreshToken === undefined ? {} : { refreshToken: lease.refreshToken }),
      };
    }
  };
}
