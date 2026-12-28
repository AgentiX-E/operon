// Sender-constrained DPoP proofs (RFC 9449) for permit-bound calls.
//
// A DPoP proof is a compact JWS with header `{ typ: 'dpop+jwt', alg, jwk }`
// and a closed payload `{ htm, htu, iat, jti, ath?, nonce? }`. Both the EdDSA
// (Ed25519) and ES256 (P-256, IEEE P1363 raw signature) algorithms interoperate
// with external authorization servers: the JWK is either `{ kty: 'OKP', crv:
// 'Ed25519', x }` or `{ kty: 'EC', crv: 'P-256', x, y }`, and the thumbprint is
// the RFC 7638 SHA-256 digest over the canonical member subset for that key
// type. The verifier checks structure, the proof signature, the request method
// and the normalized target URL (no query or fragment), an optional access-token
// hash (`ath`), the binding of the proof key thumbprint to the trusted sender
// key of a permit holder, a single-use server nonce, the freshness window and
// a bounded replay window keyed by `(jkt, jti)`. Every refusal fails closed
// with a named approval error and no state is handed to the caller.

import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes,
  sign, verify as verifySignature,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';

export const DPOP_PROOF_TYP = 'dpop+jwt';
export const DPOP_PROOF_ALG = 'EdDSA';
export const DPOP_PROOF_ALGS = Object.freeze(['EdDSA', 'ES256'] as const);
export type DpopProofAlg = (typeof DPOP_PROOF_ALGS)[number];
export const DPOP_DEFAULTS = Object.freeze({
  maxAgeMs: 300_000,
  nonceTtlMs: 300_000,
  maxOutstandingNonces: 1024,
  maxReplayEntries: 10_000,
});

export const DPOP_ERRORS = Object.freeze({
  MALFORMED: SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
  FORGED: SANDBOX_ERRORS.APPROVAL_FORGED,
  MISMATCH: SANDBOX_ERRORS.APPROVAL_MISMATCH,
  EXPIRED: SANDBOX_ERRORS.APPROVAL_EXPIRED,
  REPLAY: SANDBOX_ERRORS.APPROVAL_REPLAY,
});

const bad = (code: string, message: string): SandboxError => new SandboxError(code, message);

const METHOD = /^[A-Z][A-Z0-9-]*$/;
const KEY_ID = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
const JTI = /^[A-Za-z0-9_.:-]{1,128}$/;
const NONCE = /^[A-Za-z0-9._~-]{16,128}$/;
const COORDINATE = /^[A-Za-z0-9_-]{43}$/;
const TOKEN = /^[A-Za-z0-9_-]+$/;
const MAX_IAT = 9_000_000_000_000;
const PAYLOAD_KEYS: ReadonlySet<string> = new Set(['jti', 'htm', 'htu', 'iat', 'ath', 'nonce']);

export interface DpopKeyPair {
  publicKey: string;
  privateKey: string;
}

export interface DpopJwk {
  readonly kty: 'OKP';
  readonly crv: 'Ed25519';
  readonly x: string;
}

export interface DpopEcJwk {
  readonly kty: 'EC';
  readonly crv: 'P-256';
  readonly x: string;
  readonly y: string;
}

export type DpopPublicJwk = DpopJwk | DpopEcJwk;

/** Generate a DPoP key pair in SPKI/PKCS#8 PEM form for EdDSA or ES256 proofs. */
export function generateDpopKeyPair(alg: DpopProofAlg = DPOP_PROOF_ALG): DpopKeyPair {
  if (alg !== 'EdDSA' && alg !== 'ES256') {
    throw bad(DPOP_ERRORS.MALFORMED, 'dpop alg must be EdDSA or ES256');
  }
  const pair = alg === 'ES256'
    ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    : generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

interface DpopKeyMaterial {
  readonly alg: DpopProofAlg;
  readonly jwk: DpopPublicJwk;
}

function materialOf(key: KeyObject): DpopKeyMaterial {
  const exported = key.export({ format: 'jwk' }) as { x?: unknown; y?: unknown };
  if (key.asymmetricKeyType === 'ed25519') {
    return {
      alg: 'EdDSA',
      jwk: Object.freeze({ kty: 'OKP', crv: 'Ed25519', x: exported.x as string }),
    };
  }
  if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') {
    return {
      alg: 'ES256',
      jwk: Object.freeze({
        kty: 'EC', crv: 'P-256', x: exported.x as string, y: exported.y as string,
      }),
    };
  }
  throw bad(DPOP_ERRORS.MALFORMED, 'dpop key must be an Ed25519 or P-256 key');
}

function privateKeyOf(value: unknown): KeyObject {
  if (typeof value !== 'string' || value === '') {
    throw bad(DPOP_ERRORS.MALFORMED, 'dpop privateKey must be a PEM string');
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(value);
  } catch {
    throw bad(DPOP_ERRORS.MALFORMED, 'dpop privateKey is not a valid key');
  }
  materialOf(key);
  return key;
}

function publicKeyOf(value: unknown): KeyObject {
  if (typeof value !== 'string' || value === '') {
    throw bad(DPOP_ERRORS.MALFORMED, 'dpop publicKey must be a PEM string');
  }
  let key: KeyObject;
  try {
    key = createPublicKey(value);
  } catch {
    throw bad(DPOP_ERRORS.MALFORMED, 'dpop publicKey is not a valid key');
  }
  materialOf(key);
  return key;
}

function jwkOfKey(key: KeyObject): DpopPublicJwk {
  return materialOf(key).jwk;
}

function thumbprintOfJwk(jwk: DpopPublicJwk): string {
  const canonical = jwk.kty === 'OKP'
    ? JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x: jwk.x })
    : JSON.stringify({ crv: 'P-256', kty: 'EC', x: jwk.x, y: jwk.y });
  return createHash('sha256').update(canonical).digest('base64url');
}

function parseProofJwk(alg: DpopProofAlg, record: Record<string, unknown>): DpopPublicJwk {
  const keys = Object.keys(record).sort();
  if (alg === 'EdDSA') {
    if (keys.length !== 3 || keys[0] !== 'crv' || keys[1] !== 'kty' || keys[2] !== 'x') {
      throw bad(DPOP_ERRORS.MALFORMED, 'dpop header jwk must contain exactly crv, kty and x');
    }
    if (record.kty !== 'OKP' || record.crv !== 'Ed25519'
      || typeof record.x !== 'string' || !COORDINATE.test(record.x)) {
      throw bad(DPOP_ERRORS.MALFORMED, 'dpop header jwk must be an Ed25519 OKP public key');
    }
    const jwk: DpopJwk = Object.freeze({ kty: 'OKP', crv: 'Ed25519', x: record.x });
    return jwk;
  }
  if (keys.length !== 4 || keys[0] !== 'crv' || keys[1] !== 'kty'
    || keys[2] !== 'x' || keys[3] !== 'y') {
    throw bad(DPOP_ERRORS.MALFORMED, 'dpop header jwk must contain exactly crv, kty, x and y');
  }
  if (record.kty !== 'EC' || record.crv !== 'P-256' || typeof record.x !== 'string'
    || !COORDINATE.test(record.x) || typeof record.y !== 'string' || !COORDINATE.test(record.y)) {
    throw bad(DPOP_ERRORS.MALFORMED, 'dpop header jwk must be a P-256 EC public key');
  }
  const jwk: DpopEcJwk = Object.freeze({
    kty: 'EC', crv: 'P-256', x: record.x, y: record.y,
  });
  return jwk;
}

/** RFC 7638 JWK thumbprint of an Ed25519 public key in PEM form. */
export function dpopThumbprintOfPublicKey(publicKeyPem: unknown): string {
  return thumbprintOfJwk(jwkOfKey(publicKeyOf(publicKeyPem)));
}

/** Normalize a URL to the DPoP `htu` form: scheme, host and path only. */
export function dpopHtuOf(url: unknown): string {
  if (typeof url !== 'string' || url === '') {
    throw bad(DPOP_ERRORS.MALFORMED, 'dpop url must be a non-empty string');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw bad(DPOP_ERRORS.MALFORMED, `invalid dpop url ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw bad(DPOP_ERRORS.MALFORMED, `dpop url scheme ${parsed.protocol} is not allowed`);
  }
  return `${parsed.origin}${parsed.pathname}`;
}

function optionsOf(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw bad(DPOP_ERRORS.MALFORMED, `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function positiveIntOf(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw bad(DPOP_ERRORS.MALFORMED, `${label} must be a positive integer`);
  }
  return value;
}

function clockOf(value: unknown): () => number {
  if (value === undefined) return () => Date.now();
  if (typeof value !== 'function') throw bad(DPOP_ERRORS.MALFORMED, 'dpop clock must be a function');
  const source = value as () => unknown;
  return () => {
    const ms = source();
    if (typeof ms !== 'number' || !Number.isFinite(ms)) {
      throw bad(DPOP_ERRORS.MALFORMED, 'dpop clock must return a finite timestamp');
    }
    return ms;
  };
}

function methodOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw bad(DPOP_ERRORS.MALFORMED, `${label} must be a non-empty string`);
  }
  const method = value.trim().toUpperCase();
  if (!METHOD.test(method)) throw bad(DPOP_ERRORS.MALFORMED, `${label} is not a valid HTTP method`);
  return method;
}

function jtiOf(value: unknown): string {
  if (value === undefined) return randomBytes(18).toString('base64url');
  if (typeof value !== 'string' || !JTI.test(value)) {
    throw bad(DPOP_ERRORS.MALFORMED, 'dpop jti must be 1..128 identifier characters');
  }
  return value;
}

function iatOf(value: unknown, nowMs: number): number {
  if (value === undefined) return Math.floor(nowMs / 1000);
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_IAT) {
    throw bad(DPOP_ERRORS.MALFORMED, 'dpop iat must be a non-negative epoch-second integer');
  }
  return value;
}

function decodeJsonRecord(segment: string, label: string): Record<string, unknown> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw bad(DPOP_ERRORS.MALFORMED, `dpop ${label} is not valid JSON`);
  }
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw bad(DPOP_ERRORS.MALFORMED, `dpop ${label} must be a JSON object`);
  }
  return decoded as Record<string, unknown>;
}

export interface DpopProveInput {
  method: string;
  url: string;
  accessToken?: string;
  nonce?: string;
  iat?: number;
  jti?: string;
}

export interface DpopProverOptions {
  privateKey: string;
  now?: () => number;
}

export interface DpopProver {
  readonly jkt: string;
  prove(input: DpopProveInput): string;
}

export function createDpopProver(options: DpopProverOptions): DpopProver {
  const record = optionsOf(options, 'dpop prover options');
  const privateKey = privateKeyOf(record.privateKey);
  const material = materialOf(createPublicKey(privateKey));
  const jwk = material.jwk;
  const jkt = thumbprintOfJwk(jwk);
  const clock = clockOf(record.now);
  return Object.freeze({
    jkt,
    prove(input: DpopProveInput): string {
      const fields = optionsOf(input, 'dpop prove input');
      const htm = methodOf(fields.method, 'dpop method');
      const htu = dpopHtuOf(fields.url);
      const iat = iatOf(fields.iat, clock());
      const jti = jtiOf(fields.jti);
      let ath: string | null = null;
      if (fields.accessToken !== undefined) {
        if (typeof fields.accessToken !== 'string' || fields.accessToken === '') {
          throw bad(DPOP_ERRORS.MALFORMED, 'dpop accessToken must be a non-empty string');
        }
        ath = createHash('sha256').update(fields.accessToken).digest('base64url');
      }
      let nonce: string | null = null;
      if (fields.nonce !== undefined) {
        if (typeof fields.nonce !== 'string' || !NONCE.test(fields.nonce)) {
          throw bad(DPOP_ERRORS.MALFORMED, 'dpop nonce must be 16..128 base64url characters');
        }
        nonce = fields.nonce;
      }
      const payload: Record<string, unknown> = { jti, htm, htu, iat };
      if (ath !== null) payload.ath = ath;
      if (nonce !== null) payload.nonce = nonce;
      const header = { typ: DPOP_PROOF_TYP, alg: material.alg, jwk };
      const signingInput = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${
        Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
      const data = Buffer.from(signingInput);
      const signature = (material.alg === 'ES256'
        ? sign('sha256', data, { key: privateKey, dsaEncoding: 'ieee-p1363' })
        : sign(null, data, privateKey)).toString('base64url');
      return `${signingInput}.${signature}`;
    },
  });
}

export interface DpopNonceIssuerOptions {
  ttlMs?: number;
  maxOutstanding?: number;
  now?: () => number;
}

export interface DpopNonceIssuer {
  issue(): string;
  consume(nonce: unknown): void;
}

/** Single-use server nonces with a bounded outstanding set and expiry. */
export function createDpopNonceIssuer(options: DpopNonceIssuerOptions = {}): DpopNonceIssuer {
  const record = optionsOf(options, 'dpop nonce issuer options');
  const ttlMs = positiveIntOf(record.ttlMs, DPOP_DEFAULTS.nonceTtlMs, 'dpop nonce ttlMs');
  const maxOutstanding = positiveIntOf(
    record.maxOutstanding, DPOP_DEFAULTS.maxOutstandingNonces, 'dpop nonce maxOutstanding',
  );
  const clock = clockOf(record.now);
  const outstanding = new Map<string, number>();
  return Object.freeze({
    issue(): string {
      const nowMs = clock();
      for (const [issued, expiresAt] of outstanding) {
        if (expiresAt <= nowMs) outstanding.delete(issued);
      }
      if (outstanding.size >= maxOutstanding) {
        throw bad(DPOP_ERRORS.REPLAY, 'dpop nonce backlog is full');
      }
      const nonce = randomBytes(24).toString('base64url');
      outstanding.set(nonce, nowMs + ttlMs);
      return nonce;
    },
    consume(nonce: unknown): void {
      if (typeof nonce !== 'string' || !NONCE.test(nonce)) {
        throw bad(DPOP_ERRORS.MALFORMED, 'dpop nonce must be 16..128 base64url characters');
      }
      const expiresAt = outstanding.get(nonce);
      if (expiresAt === undefined) {
        throw bad(DPOP_ERRORS.REPLAY, 'dpop nonce is unknown or already used');
      }
      outstanding.delete(nonce);
      if (expiresAt <= clock()) {
        throw bad(DPOP_ERRORS.EXPIRED, 'dpop nonce has expired');
      }
    },
  });
}

export interface DpopVerifyDemand {
  method: string;
  url: string;
  holder?: string;
  accessToken?: string;
}

export interface DpopVerification {
  readonly jkt: string;
  readonly htm: string;
  readonly htu: string;
  readonly jti: string;
  readonly iat: number;
  readonly ath?: string;
  readonly nonce?: string;
}

export interface DpopVerifierOptions {
  senderKeys?: Record<string, string>;
  nonces?: DpopNonceIssuer;
  maxAgeMs?: number;
  maxReplayEntries?: number;
  now?: () => number;
}

export interface DpopVerifier {
  verify(proof: unknown, demand: DpopVerifyDemand): DpopVerification;
}

export function createDpopVerifier(options: DpopVerifierOptions = {}): DpopVerifier {
  const record = optionsOf(options, 'dpop verifier options');
  const senderKeys = new Map<string, string>();
  if (record.senderKeys !== undefined) {
    const keys = record.senderKeys;
    if (keys === null || typeof keys !== 'object' || Array.isArray(keys)
      || Object.keys(keys).length === 0) {
      throw bad(DPOP_ERRORS.MALFORMED, 'dpop verifier senderKeys must be a non-empty object');
    }
    for (const [id, pem] of Object.entries(keys)) {
      if (!KEY_ID.test(id)) throw bad(DPOP_ERRORS.MALFORMED, 'dpop verifier sender key id is malformed');
      senderKeys.set(id, thumbprintOfJwk(jwkOfKey(publicKeyOf(pem))));
    }
  }
  let nonces: DpopNonceIssuer | null = null;
  if (record.nonces !== undefined) {
    const candidate = record.nonces;
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)
      || typeof (candidate as { consume?: unknown }).consume !== 'function') {
      throw bad(DPOP_ERRORS.MALFORMED, 'dpop verifier nonces must expose consume');
    }
    nonces = candidate as DpopNonceIssuer;
  }
  const maxAgeMs = positiveIntOf(record.maxAgeMs, DPOP_DEFAULTS.maxAgeMs, 'dpop verifier maxAgeMs');
  const maxReplayEntries = positiveIntOf(
    record.maxReplayEntries, DPOP_DEFAULTS.maxReplayEntries, 'dpop verifier maxReplayEntries',
  );
  const clock = clockOf(record.now);
  const seen = new Map<string, number>();
  return Object.freeze({
    verify(proofInput: unknown, demandInput: DpopVerifyDemand): DpopVerification {
      if (typeof proofInput !== 'string' || proofInput === '') {
        throw bad(DPOP_ERRORS.MALFORMED, 'dpop proof must be a compact JWS string');
      }
      const parts = proofInput.split('.');
      if (parts.length !== 3 || parts.some((part) => !TOKEN.test(part))) {
        throw bad(DPOP_ERRORS.MALFORMED, 'dpop proof must be three base64url segments');
      }
      const [headerSegment, payloadSegment, signatureSegment] = parts as [string, string, string];

      const header = decodeJsonRecord(headerSegment, 'header');
      const headerKeys = Object.keys(header).sort();
      if (headerKeys.length !== 3 || headerKeys[0] !== 'alg' || headerKeys[1] !== 'jwk'
        || headerKeys[2] !== 'typ') {
        throw bad(DPOP_ERRORS.MALFORMED, 'dpop header must contain exactly alg, jwk and typ');
      }
      if (header.typ !== DPOP_PROOF_TYP) {
        throw bad(DPOP_ERRORS.MALFORMED, 'dpop header must use typ dpop+jwt');
      }
      const alg = header.alg;
      if (alg !== 'EdDSA' && alg !== 'ES256') {
        throw bad(DPOP_ERRORS.MALFORMED, 'dpop header alg must be EdDSA or ES256');
      }
      const rawJwk = header.jwk;
      if (rawJwk === null || typeof rawJwk !== 'object' || Array.isArray(rawJwk)) {
        throw bad(DPOP_ERRORS.MALFORMED, 'dpop header jwk must be an object');
      }
      const jwk = parseProofJwk(alg, rawJwk as Record<string, unknown>);
      const jkt = thumbprintOfJwk(jwk);
      let key: KeyObject;
      try {
        key = createPublicKey({ key: jwk, format: 'jwk' });
      } catch {
        throw bad(DPOP_ERRORS.MALFORMED, 'dpop header jwk is not a valid public key');
      }

      const payload = decodeJsonRecord(payloadSegment, 'payload');
      for (const name of Object.keys(payload)) {
        if (!PAYLOAD_KEYS.has(name)) throw bad(DPOP_ERRORS.MALFORMED, `dpop payload field ${name} is not allowed`);
      }
      const htm = methodOf(payload.htm, 'dpop htm');
      if (htm !== payload.htm) throw bad(DPOP_ERRORS.MALFORMED, 'dpop htm must be upper-case');
      const htu = dpopHtuOf(payload.htu);
      if (htu !== payload.htu) {
        throw bad(DPOP_ERRORS.MALFORMED, 'dpop htu must be normalized without query or fragment');
      }
      const iat = payload.iat;
      if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat < 0 || iat > MAX_IAT) {
        throw bad(DPOP_ERRORS.MALFORMED, 'dpop iat must be a non-negative epoch-second integer');
      }
      const jti = payload.jti;
      if (typeof jti !== 'string' || !JTI.test(jti)) {
        throw bad(DPOP_ERRORS.MALFORMED, 'dpop jti is malformed');
      }
      let ath: string | null = null;
      if (payload.ath !== undefined) {
        if (typeof payload.ath !== 'string' || !COORDINATE.test(payload.ath)) {
          throw bad(DPOP_ERRORS.MALFORMED, 'dpop ath must be a SHA-256 base64url digest');
        }
        ath = payload.ath;
      }
      let nonce: string | null = null;
      if (payload.nonce !== undefined) {
        if (typeof payload.nonce !== 'string' || !NONCE.test(payload.nonce)) {
          throw bad(DPOP_ERRORS.MALFORMED, 'dpop nonce must be 16..128 base64url characters');
        }
        nonce = payload.nonce;
      }

      const demand = optionsOf(demandInput, 'dpop demand');
      const method = methodOf(demand.method, 'dpop demand method');
      const expectedHtu = dpopHtuOf(demand.url);
      let holder: string | null = null;
      if (demand.holder !== undefined) {
        if (typeof demand.holder !== 'string' || !KEY_ID.test(demand.holder)) {
          throw bad(DPOP_ERRORS.MALFORMED, 'dpop demand holder is malformed');
        }
        holder = demand.holder;
      }
      let accessToken: string | null = null;
      if (demand.accessToken !== undefined) {
        if (typeof demand.accessToken !== 'string' || demand.accessToken === '') {
          throw bad(DPOP_ERRORS.MALFORMED, 'dpop demand accessToken must be a non-empty string');
        }
        accessToken = demand.accessToken;
      }

      const data = Buffer.from(`${headerSegment}.${payloadSegment}`);
      const signature = Buffer.from(signatureSegment, 'base64url');
      const ok = alg === 'ES256'
        ? verifySignature('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, signature)
        : verifySignature(null, data, key, signature);
      if (!ok) throw bad(DPOP_ERRORS.FORGED, 'dpop signature does not verify');
      if (htm !== method) throw bad(DPOP_ERRORS.MISMATCH, 'dpop htm does not match the request method');
      if (htu !== expectedHtu) throw bad(DPOP_ERRORS.MISMATCH, 'dpop htu does not match the request URL');
      const expectedAth = accessToken === null
        ? null
        : createHash('sha256').update(accessToken).digest('base64url');
      if (ath !== expectedAth) throw bad(DPOP_ERRORS.MISMATCH, 'dpop ath does not match the access token');
      if (senderKeys.size > 0) {
        if (holder === null) {
          throw bad(DPOP_ERRORS.MISMATCH, 'dpop sender-bound verification requires a holder');
        }
        const expectedJkt = senderKeys.get(holder);
        if (expectedJkt === undefined) {
          throw bad(DPOP_ERRORS.MISMATCH, 'dpop sender holder is not trusted');
        }
        if (expectedJkt !== jkt) {
          throw bad(DPOP_ERRORS.MISMATCH, 'dpop proof key is not the trusted sender');
        }
      } else if (holder !== null) {
        throw bad(DPOP_ERRORS.MISMATCH, 'dpop holder binding requires senderKeys');
      }
      const nowMs = clock();
      if (iat * 1000 > nowMs) throw bad(DPOP_ERRORS.MISMATCH, 'dpop proof is not yet valid');
      if (nowMs - iat * 1000 > maxAgeMs) throw bad(DPOP_ERRORS.EXPIRED, 'dpop proof has expired');
      if (nonces !== null) {
        if (nonce === null) throw bad(DPOP_ERRORS.MISMATCH, 'dpop nonce is required');
      } else if (nonce !== null) {
        throw bad(DPOP_ERRORS.MISMATCH, 'dpop nonce was presented without a nonce issuer');
      }
      if (nonces !== null && nonce !== null) nonces.consume(nonce);
      for (const [entry, expiresAt] of seen) {
        if (expiresAt <= nowMs) seen.delete(entry);
      }
      const replayKey = `${jkt}:${jti}`;
      if (seen.has(replayKey)) throw bad(DPOP_ERRORS.REPLAY, 'dpop jti was already presented');
      if (seen.size >= maxReplayEntries) throw bad(DPOP_ERRORS.REPLAY, 'dpop replay window is full');
      seen.set(replayKey, iat * 1000 + maxAgeMs);
      return Object.freeze({
        jkt, htm, htu, iat, jti,
        ...(ath === null ? {} : { ath }),
        ...(nonce === null ? {} : { nonce }),
      });
    },
  });
}
