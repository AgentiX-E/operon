// Resource-side DPoP authorization for API-skill operations (RFC 9449 §7).
//
// When a catalog operation's OAuth2 credential is DPoP-bound (`dpop: true` in
// the host credential registry) its access token must travel in the `DPoP`
// authorization scheme together with a per-request proof JWT bound to the HTTP
// method (`htm`), the normalized target URL without query or fragment (`htu`)
// and the access token hash (`ath`). A resource server that requires a nonce
// answers `401` with `WWW-Authenticate: DPoP error="use_dpop_nonce"` and a
// `DPoP-Nonce` header; the request is repeated with a fresh proof whose
// `nonce` claim carries that value, and every successful response may rotate
// the nonce through the same header for the next request.
//
// The private key never leaves the injected signer: this module hands it the
// closed proof input and receives the compact proof. Malformed signers,
// tokens, targets, nonces, headers and responses fail closed with
// `E_API_SKILL_INPUT` and no header is produced.

import { inputError, isObject } from './internal.js';

export const DPOP_RESOURCE_SCHEME = 'DPoP';
export const DPOP_RESOURCE_DEFAULTS = Object.freeze({ maxNonceRetries: 1 });

export interface DpopResourceProofInput {
  method: string;
  url: string;
  accessToken: string;
  nonce?: string;
}

/** Structural DPoP signer port; a sandbox `createDpopProver` satisfies it. */
export interface DpopResourceSigner {
  readonly jkt: string;
  prove(input: DpopResourceProofInput): string;
}

/** Closed authorization header pair for one DPoP-bound resource request. */
export interface DpopResourceHeaders {
  readonly authorization: string;
  readonly dpop: string;
}

export interface DpopResourceHeaderOptions {
  dpop: DpopResourceSigner;
  accessToken: string;
  method: string;
  url: string;
  nonce?: string;
}

const JKT = /^[A-Za-z0-9_-]{43}$/;
const NONCE = /^[A-Za-z0-9._~-]{16,128}$/;
const TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/;
const METHOD = /^[A-Z][A-Z0-9-]*$/;
const AUTH_PARAM = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([!#$%&'*+.^_`|~0-9A-Za-z-]+))$/;

/** Validate a DPoP signer port: an object exposing `prove` and a 43-character `jkt`. */
export function requireDpopResourceSigner(value: unknown, label: string): DpopResourceSigner {
  if (!isObject(value) || typeof value.prove !== 'function') {
    throw inputError(`${label} must expose prove`);
  }
  if (typeof value.jkt !== 'string' || !JKT.test(value.jkt)) {
    throw inputError(`${label} must expose a 43-character base64url key thumbprint jkt`);
  }
  return value as unknown as DpopResourceSigner;
}

function normalizedMethod(value: unknown): string {
  if (typeof value !== 'string') {
    throw inputError('dpop resource method must be a valid HTTP method');
  }
  const method = value.trim().toUpperCase();
  if (!METHOD.test(method)) {
    throw inputError('dpop resource method must be a valid HTTP method');
  }
  return method;
}

function normalizedHtu(value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw inputError('dpop resource url must be an absolute URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw inputError('dpop resource url must be an absolute URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw inputError('dpop resource url must use http or https');
  }
  return `${parsed.origin}${parsed.pathname}`;
}

function normalizedNonce(value: unknown): string {
  if (typeof value !== 'string' || !NONCE.test(value)) {
    throw inputError('dpop nonce must be 16..128 base64url characters');
  }
  return value;
}

/**
 * Build the closed authorization header pair for one request:
 * `authorization: DPoP <accessToken>` and `dpop: <proof>`. The proof input
 * carries the upper-case method and the normalized `htu` (origin and path, no
 * query or fragment) so any signer produces a proof bound to this request.
 */
export function dpopResourceHeaders(options: unknown): DpopResourceHeaders {
  if (!isObject(options)) throw inputError('dpop resource options must be an object');
  const signer = requireDpopResourceSigner(options.dpop, 'dpop resource signer');
  const accessToken = options.accessToken;
  if (typeof accessToken !== 'string' || !TOKEN.test(accessToken)) {
    throw inputError('dpop resource access token must be a bearer token string');
  }
  const proofInput: DpopResourceProofInput = {
    method: normalizedMethod(options.method),
    url: normalizedHtu(options.url),
    accessToken,
  };
  if (options.nonce !== undefined) proofInput.nonce = normalizedNonce(options.nonce);
  const proof: unknown = signer.prove(proofInput);
  if (typeof proof !== 'string' || proof === '' || /[\r\n]/.test(proof)) {
    throw inputError('dpop resource signer must return a single-line proof');
  }
  return Object.freeze({
    authorization: `${DPOP_RESOURCE_SCHEME} ${accessToken}`,
    dpop: proof,
  });
}

function responseHeader(headers: unknown, name: string): string | null {
  if (!isObject(headers)) return null;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) {
      const value = headers[key];
      return typeof value === 'string' ? value : null;
    }
  }
  return null;
}

/**
 * Read the `DPoP-Nonce` response header used by resource servers to hand out
 * or rotate nonces. Absent headers return null; a malformed value fails closed.
 */
export function dpopResourceNonce(response: unknown): string | null {
  if (!isObject(response)) return null;
  const raw = responseHeader(response.headers, 'dpop-nonce');
  return raw === null ? null : normalizedNonce(raw);
}

function authParam(fragment: string): { name: string; value: string } | null {
  const match = AUTH_PARAM.exec(fragment);
  if (match === null) return null;
  const value = match[2] !== undefined
    ? match[2].replace(/\\(.)/g, '$1')
    : match[3] as string;
  return { name: (match[1] as string).toLowerCase(), value };
}

// Return the `error` parameter of the DPoP challenge in one WWW-Authenticate
// value, or null when no DPoP challenge is present. Fragments split on commas
// outside quoted strings; a fragment without `name=` starts a new challenge.
function dpopChallengeError(header: string): string | null {
  const fragments: string[] = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < header.length; index += 1) {
    const ch = header[index];
    if (ch === '"') {
      quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      fragments.push(header.slice(start, index));
      start = index + 1;
    }
  }
  fragments.push(header.slice(start));
  let current: string | null = null;
  let error: string | null = null;
  for (const raw of fragments) {
    const text = raw.trim();
    if (text === '') continue;
    const equal = text.indexOf('=');
    const space = text.search(/\s/);
    if (equal !== -1 && (space === -1 || equal < space)) {
      if (current !== 'dpop') continue;
      const param = authParam(text);
      if (param !== null && param.name === 'error') error = param.value;
      continue;
    }
    current = (space === -1 ? text : text.slice(0, space)).toLowerCase();
    if (current !== 'dpop') continue;
    const rest = space === -1 ? '' : text.slice(space + 1).trim();
    const param = rest === '' ? null : authParam(rest);
    if (param !== null && param.name === 'error') error = param.value;
  }
  return error;
}

/**
 * Return the nonce of a resource-server nonce challenge (`401` with a DPoP
 * `WWW-Authenticate` challenge carrying `error="use_dpop_nonce"` and a valid
 * `DPoP-Nonce` header), or null for any other response. A challenge without a
 * usable nonce fails closed.
 */
export function dpopResourceChallenge(response: unknown): string | null {
  if (!isObject(response) || response.status !== 401) return null;
  const header = responseHeader(response.headers, 'www-authenticate');
  if (header === null || dpopChallengeError(header) !== 'use_dpop_nonce') return null;
  const nonce = responseHeader(response.headers, 'dpop-nonce');
  if (nonce === null) {
    throw inputError('dpop nonce challenge must carry a valid DPoP-Nonce header');
  }
  return normalizedNonce(nonce);
}
