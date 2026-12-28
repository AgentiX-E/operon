// Resource-server side of RFC 9449 DPoP (sections 4.3, 7, 7.1, 7.2, 8, 9).
//
// This module is the inbound counterpart of `dpop-proof.ts` and of the
// client-side `dpopResource*` helpers in the runtime `skills` engine. An HTTP
// resource accepts a DPoP-bound access token in `Authorization: DPoP <token>`
// together with a single `DPoP` proof header, validates the proof against the
// request (method, normalized URL, access-token hash, freshness, replay window
// and optional server nonce) and checks that the proof key thumbprint equals
// the token's `cnf.jkt` binding. Every refusal returns a closed decision object
// carrying the exact `WWW-Authenticate: DPoP` challenge (and `DPoP-Nonce` when
// a nonce has to be issued), so callers can serve external DPoP clients without
// reimplementing challenge formatting. `dpopServerMetadata` advertises
// `dpop_signing_alg_values_supported` for RFC 8414 authorization-server
// metadata. A refusal never echoes the access token, the proof or headers and
// never returns a principal unless the token, binding, proof and nonce all
// verify.

import { SandboxError } from './errors.js';
import {
  DPOP_DEFAULTS, DPOP_ERRORS, DPOP_PROOF_ALGS,
  createDpopNonceIssuer, createDpopVerifier, dpopHtuOf,
} from './dpop-proof.js';
import type { DpopNonceIssuer, DpopProofAlg, DpopVerification } from './dpop-proof.js';

export const DPOP_SERVER_SCHEME = 'DPoP';
export const DPOP_SERVER_METADATA_KEY = 'dpop_signing_alg_values_supported';
export const DPOP_SERVER_DEFAULTS = Object.freeze({
  maxAgeMs: DPOP_DEFAULTS.maxAgeMs,
  maxReplayEntries: DPOP_DEFAULTS.maxReplayEntries,
  nonceTtlMs: DPOP_DEFAULTS.nonceTtlMs,
  maxOutstandingNonces: DPOP_DEFAULTS.maxOutstandingNonces,
});
export const DPOP_CHALLENGE_ERRORS = Object.freeze([
  'invalid_token', 'invalid_dpop_proof', 'invalid_request', 'use_dpop_nonce',
] as const);
export type DpopServerErrorCode = (typeof DPOP_CHALLENGE_ERRORS)[number];

const METHOD = /^[A-Z][A-Z0-9-]*$/;
const JKT = /^[A-Za-z0-9_-]{43}$/;
const SEGMENT = /^[A-Za-z0-9_-]+$/;
const PRINTABLE = /^[\x20-\x7E]+$/;
const CONTROL = /[\u0000-\u001F\u007F]/;
const AUTHORIZATION = /^dpop +([A-Za-z0-9._~+/\-]+=*)$/i;

const bad = (message: string): SandboxError => new SandboxError(DPOP_ERRORS.MALFORMED, message);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function recordOf(
  value: unknown, required: readonly string[], optional: readonly string[], label: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw bad(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw bad(`${label} does not accept ${key}`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw bad(`${label} needs ${key}`);
  }
  return value;
}

function positiveIntegerOf(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw bad(`${label} must be a positive integer`);
  }
  return value;
}

function clockOf(value: unknown): () => number {
  if (value === undefined) return () => Date.now();
  if (typeof value !== 'function') throw bad('dpop server clock must be a function');
  const source = value as () => unknown;
  return () => {
    const ms = source();
    if (typeof ms !== 'number' || !Number.isFinite(ms)) {
      throw bad('dpop server clock must return a finite timestamp');
    }
    return ms;
  };
}

function normalizeAlgs(value: unknown, label: string): readonly DpopProofAlg[] {
  if (value === undefined) return DPOP_PROOF_ALGS;
  if (!Array.isArray(value) || value.length === 0) {
    throw bad(`${label} must be a non-empty array of DPoP algorithms`);
  }
  const algs: DpopProofAlg[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !(DPOP_PROOF_ALGS as readonly string[]).includes(entry)) {
      throw bad(`${label} contains an unsupported DPoP algorithm`);
    }
    if (algs.includes(entry as DpopProofAlg)) throw bad(`${label} repeats a DPoP algorithm`);
    algs.push(entry as DpopProofAlg);
  }
  return Object.freeze(algs);
}

export interface DpopChallengeOptions {
  readonly error?: DpopServerErrorCode;
  readonly errorDescription?: string;
  readonly algs?: readonly DpopProofAlg[];
}

/**
 * Format one RFC 9449 `WWW-Authenticate: DPoP` challenge value. `algs` is
 * always present as a quoted space-delimited list; an optional `error` (one of
 * the closed RFC 9449 challenge errors) and its printable ASCII
 * `error_description` precede it.
 */
export function dpopServerChallenge(options: DpopChallengeOptions = {}): string {
  const record = recordOf(options, [], ['error', 'errorDescription', 'algs'], 'dpop challenge');
  let error: DpopServerErrorCode | undefined;
  if (record.error !== undefined) {
    if (typeof record.error !== 'string'
      || !(DPOP_CHALLENGE_ERRORS as readonly string[]).includes(record.error)) {
      throw bad('dpop challenge error must be a registered DPoP challenge error');
    }
    error = record.error as DpopServerErrorCode;
  }
  let description: string | undefined;
  if (record.errorDescription !== undefined) {
    if (error === undefined) throw bad('dpop challenge errorDescription requires an error');
    const candidate = record.errorDescription;
    if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 200
      || !PRINTABLE.test(candidate)) {
      throw bad('dpop challenge errorDescription must be 1..200 printable ASCII characters');
    }
    description = candidate;
  }
  const algs = normalizeAlgs(record.algs, 'dpop challenge algs');
  const params: string[] = [];
  if (error !== undefined) params.push(`error="${error}"`);
  if (description !== undefined) {
    const escaped = description.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    params.push(`error_description="${escaped}"`);
  }
  params.push(`algs="${algs.join(' ')}"`);
  return `${DPOP_SERVER_SCHEME} ${params.join(', ')}`;
}

export interface DpopServerMetadata {
  readonly dpop_signing_alg_values_supported: readonly DpopProofAlg[];
}

/** Build the RFC 8414 / RFC 9449 section 5.1 DPoP metadata field for an authorization server. */
export function dpopServerMetadata(algs?: readonly DpopProofAlg[]): DpopServerMetadata {
  const normalized = normalizeAlgs(algs, 'dpop server metadata algs');
  return Object.freeze({ [DPOP_SERVER_METADATA_KEY]: normalized });
}

export interface DpopServerTokenClaims {
  readonly subject: string;
  readonly jkt: string;
}

export type DpopServerTokenVerifier = (token: string) => DpopServerTokenClaims | null;

export interface DpopResourceServerOptions {
  readonly tokens: DpopServerTokenVerifier;
  readonly nonces?: boolean | DpopNonceIssuer;
  readonly algs?: readonly DpopProofAlg[];
  readonly maxAgeMs?: number;
  readonly maxReplayEntries?: number;
  readonly now?: () => number;
}

export interface DpopServerRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}

export interface DpopServerPrincipal {
  readonly subject: string;
  readonly jkt: string;
  readonly jti: string;
  readonly htm: string;
  readonly htu: string;
  readonly iat: number;
}

export interface DpopServerGrant {
  readonly ok: true;
  readonly principal: DpopServerPrincipal;
  readonly headers: Readonly<Record<string, string>>;
}

export interface DpopServerDenial {
  readonly ok: false;
  readonly status: 400 | 401;
  readonly error: DpopServerErrorCode | null;
  readonly headers: Readonly<Record<string, string>>;
}

export type DpopServerAuthorization = DpopServerGrant | DpopServerDenial;

export interface DpopResourceServer {
  readonly algs: readonly DpopProofAlg[];
  readonly nonceRequired: boolean;
  authorize(request: DpopServerRequest): DpopServerAuthorization;
  metadata(): DpopServerMetadata;
}

function headersOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw bad('dpop resource request headers must be an object');
  return value;
}

function methodOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw bad('dpop resource request method must be a non-empty string');
  }
  const method = value.trim().toUpperCase();
  if (!METHOD.test(method)) throw bad('dpop resource request method is not a valid HTTP method');
  return method;
}

function headerValuesOf(headers: Record<string, unknown>, name: string): string[] {
  const values: string[] = [];
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== name) continue;
    const value = headers[key];
    if (value === undefined) continue;
    if (typeof value === 'string') {
      values.push(value);
      continue;
    }
    if (Array.isArray(value)) {
      if (!value.every((entry) => typeof entry === 'string')) {
        throw bad(`dpop resource request header ${name} must contain only strings`);
      }
      for (const entry of value) values.push(entry as string);
      continue;
    }
    throw bad(`dpop resource request header ${name} must be a string or an array of strings`);
  }
  return values;
}

function claimsOf(value: unknown): DpopServerTokenClaims | null {
  if (!isRecord(value)) return null;
  const subject = value.subject;
  if (typeof subject !== 'string' || subject.length === 0 || subject.length > 256
    || CONTROL.test(subject)) return null;
  const jkt = value.jkt;
  if (typeof jkt !== 'string' || !JKT.test(jkt)) return null;
  return Object.freeze({ subject, jkt });
}

interface DpopProofFacts {
  readonly alg: unknown;
  readonly nonce: unknown;
}

function proofFactsOf(proof: string): DpopProofFacts | null {
  const parts = proof.split('.');
  if (parts.length !== 3) return null;
  const [headerSegment, payloadSegment, signatureSegment] = parts as [string, string, string];
  if (!SEGMENT.test(headerSegment) || !SEGMENT.test(payloadSegment)
    || !SEGMENT.test(signatureSegment)) return null;
  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(Buffer.from(headerSegment, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(header) || !isRecord(payload)) return null;
  return { alg: header.alg, nonce: payload.nonce };
}

/**
 * Create a DPoP resource-server guard. `tokens` resolves an access token to
 * the `{ subject, jkt }` binding (a token without a binding is rejected); a
 * throwing resolver is treated as an invalid token. When `nonces` is `true`
 * the server owns a single-use nonce issuer (the injected clock drives it);
 * pass a custom `DpopNonceIssuer` to share nonce state elsewhere. `algs`
 * restricts accepted proof algorithms, `maxAgeMs` and `maxReplayEntries` bound
 * proof freshness and the `(jkt, jti)` replay window. `authorize` performs all
 * checks synchronously without borrowing any state from the caller.
 */
export function createDpopResourceServer(options: DpopResourceServerOptions): DpopResourceServer {
  const record = recordOf(
    options, ['tokens'], ['nonces', 'algs', 'maxAgeMs', 'maxReplayEntries', 'now'],
    'dpop resource server options',
  );
  if (typeof record.tokens !== 'function') throw bad('dpop resource server tokens must be a function');
  const tokens = record.tokens as DpopServerTokenVerifier;
  const algs = normalizeAlgs(record.algs, 'dpop resource server algs');
  const maxAgeMs = positiveIntegerOf(
    record.maxAgeMs, DPOP_SERVER_DEFAULTS.maxAgeMs, 'dpop resource server maxAgeMs',
  );
  const maxReplayEntries = positiveIntegerOf(
    record.maxReplayEntries, DPOP_SERVER_DEFAULTS.maxReplayEntries,
    'dpop resource server maxReplayEntries',
  );
  const clock = clockOf(record.now);

  let nonceIssuer: DpopNonceIssuer | null = null;
  if (record.nonces === true) {
    nonceIssuer = createDpopNonceIssuer({
      ttlMs: DPOP_SERVER_DEFAULTS.nonceTtlMs,
      maxOutstanding: DPOP_SERVER_DEFAULTS.maxOutstandingNonces,
      now: clock,
    });
  } else if (record.nonces !== undefined && record.nonces !== false) {
    const candidate = record.nonces;
    if (!isRecord(candidate) || typeof candidate.issue !== 'function'
      || typeof candidate.consume !== 'function') {
      throw bad('dpop resource server nonces must be a boolean or expose issue and consume');
    }
    nonceIssuer = candidate as unknown as DpopNonceIssuer;
  }

  let nonceRejected = false;
  let nonceProbe: DpopNonceIssuer | undefined;
  if (nonceIssuer !== null) {
    const issuer = nonceIssuer;
    nonceProbe = {
      consume(nonce: unknown): void {
        try {
          issuer.consume(nonce);
        } catch (error) {
          nonceRejected = true;
          throw error;
        }
      },
    } as unknown as DpopNonceIssuer;
  }
  const verifier = createDpopVerifier({
    maxAgeMs,
    maxReplayEntries,
    now: clock,
    ...(nonceProbe === undefined ? {} : { nonces: nonceProbe }),
  });

  const challenge = (error?: DpopServerErrorCode, description?: string): string => dpopServerChallenge({
    algs,
    ...(error === undefined ? {} : { error }),
    ...(description === undefined ? {} : { errorDescription: description }),
  });

  const deny = (
    status: 400 | 401, error: DpopServerErrorCode | null, description?: string, nonce?: string,
  ): DpopServerDenial => {
    const headers: Record<string, string> = {
      'www-authenticate': challenge(error ?? undefined, description),
    };
    if (nonce !== undefined) {
      headers['dpop-nonce'] = nonce;
      headers['cache-control'] = 'no-store';
    }
    return Object.freeze({ ok: false, status, error, headers: Object.freeze(headers) });
  };

  const nonceChallenge = (): DpopServerDenial => {
    const nonce = (nonceIssuer as DpopNonceIssuer).issue();
    return deny(401, 'use_dpop_nonce', 'Resource server requires nonce in DPoP proof', nonce);
  };

  const authorize = (input: DpopServerRequest): DpopServerAuthorization => {
    const request = recordOf(input, ['method', 'url', 'headers'], [], 'dpop resource request');
    const method = methodOf(request.method);
    const url = dpopHtuOf(request.url);
    const headers = headersOf(request.headers);
    const authorizations = headerValuesOf(headers, 'authorization');
    const proofs = headerValuesOf(headers, 'dpop');

    if (authorizations.length > 1) {
      return deny(400, 'invalid_request', 'Multiple methods used to include access token');
    }
    if (authorizations.length === 0) return deny(401, null);
    const match = AUTHORIZATION.exec(authorizations[0] as string);
    if (match === null) {
      return deny(401, 'invalid_token', 'DPoP-bound access tokens require the DPoP authorization scheme');
    }
    const token = match[1] as string;
    let rawClaims: unknown;
    try {
      rawClaims = tokens(token);
    } catch {
      rawClaims = null;
    }
    const claims = claimsOf(rawClaims);
    if (claims === null) return deny(401, 'invalid_token', 'Invalid access token');
    if (proofs.length > 1) return deny(401, 'invalid_dpop_proof', 'Multiple DPoP headers');
    if (proofs.length === 0) return deny(401, 'invalid_dpop_proof', 'DPoP proof is required');
    const proof = proofs[0] as string;
    const facts = proofFactsOf(proof);
    if (facts === null) return deny(401, 'invalid_dpop_proof', 'DPoP proof is malformed');
    if (typeof facts.alg !== 'string' || !algs.includes(facts.alg as DpopProofAlg)) {
      return deny(401, 'invalid_dpop_proof', 'DPoP proof algorithm is not accepted');
    }
    if (nonceIssuer !== null && facts.nonce === undefined) {
      // Verify the proof without its nonce first so unauthenticated garbage
      // cannot drain the bounded nonce backlog. The probe keeps no replay
      // state because it grants nothing; only an otherwise valid proof earns
      // a challenge.
      const probe = createDpopVerifier({ maxAgeMs, maxReplayEntries, now: clock });
      try {
        probe.verify(proof, { method, url, accessToken: token });
      } catch {
        return deny(401, 'invalid_dpop_proof', 'Invalid DPoP proof');
      }
      return nonceChallenge();
    }
    nonceRejected = false;
    let verified: DpopVerification;
    try {
      verified = verifier.verify(proof, { method, url, accessToken: token });
    } catch {
      if (nonceRejected) return nonceChallenge();
      return deny(401, 'invalid_dpop_proof', 'Invalid DPoP proof');
    }
    if (verified.jkt !== claims.jkt) return deny(401, 'invalid_token', 'Invalid DPoP key binding');
    const nextNonce = nonceIssuer === null ? null : nonceIssuer.issue();
    const grantHeaders: Record<string, string> = {};
    if (nextNonce !== null) {
      grantHeaders['dpop-nonce'] = nextNonce;
      grantHeaders['cache-control'] = 'no-store';
    }
    return Object.freeze({
      ok: true,
      principal: Object.freeze({
        subject: claims.subject,
        jkt: verified.jkt,
        jti: verified.jti,
        htm: verified.htm,
        htu: verified.htu,
        iat: verified.iat,
      }),
      headers: Object.freeze(grantHeaders),
    });
  };

  return Object.freeze({
    algs,
    nonceRequired: nonceIssuer !== null,
    authorize,
    metadata(): DpopServerMetadata {
      return dpopServerMetadata(algs);
    },
  });
}
