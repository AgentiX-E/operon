// Ed25519 permit receipts, delegated chains, replay tombstones and budgets.
//
// A receipt is a capability bound to one exact call shape (host, optional
// port, method set, deterministic argument digest, optional policy epoch),
// a holder key id and a bounded use count. The root receipt is signed by a
// trusted issuer; every delegated receipt is signed by the previous holder
// and can only narrow the scope, shorten the validity window or reduce the
// use budget. Verification is offline and fails closed in a fixed order:
// parse -> trust/signature -> chain/link/narrowing -> demand/epoch ->
// validity window. Consumption is a separate atomic ledger update that
// checks replay tombstones first, enforces the bounded ledger capacity and
// turns a receipt into a tombstone when its budget is exhausted.

import {
  createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { canonical, hash } from './hash.js';
import { normalizeHost } from './whitelist.js';

export const PERMIT_RECEIPT_SCHEMA = 'operon.permit.receipt/v1';
export const PERMIT_HOLDER_PROOF_SCHEMA = 'operon.permit.holder-proof/v1';
export const PERMIT_LEDGER_SCHEMA_VERSION = 1;
export const PERMIT_MAX_USES = 1_000_000;
export const PERMIT_REVOCATION_MODES = Object.freeze(['direct', 'cascade'] as const);
export const PERMIT_HOLDER_PROOF_DEFAULTS = Object.freeze({ maxAgeMs: 300_000 });

export type PermitRevocationMode = (typeof PERMIT_REVOCATION_MODES)[number];

export const PERMIT_ERRORS = Object.freeze({
  MALFORMED: SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
  FORGED: SANDBOX_ERRORS.APPROVAL_FORGED,
  MISMATCH: SANDBOX_ERRORS.APPROVAL_MISMATCH,
  EXPIRED: SANDBOX_ERRORS.APPROVAL_EXPIRED,
  REPLAY: SANDBOX_ERRORS.APPROVAL_REPLAY,
  REVOKED: SANDBOX_ERRORS.APPROVAL_REVOKED,
  BUDGET: 'E_GATE_BUDGET',
});

const SIGNING_DOMAIN = 'operon.permit.receipt/v1\0';
const HOLDER_PROOF_DOMAIN = 'operon.permit.holder-proof/v1\0';
const KEY_ID = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
const RECEIPT_ID = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
const METHOD = /^[A-Z][A-Z0-9-]*$/;
const ARGUMENT_DIGEST = /^sha256:[0-9a-f]{64}$/;
const SIGNATURE = /^[A-Za-z0-9_-]+$/;
const OPERATION_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface PermitReceiptClaims {
  schema: typeof PERMIT_RECEIPT_SCHEMA;
  id: string;
  issuer: string;
  holder: string;
  host: string;
  port: number | null;
  methods: readonly string[];
  argumentDigest: string;
  epoch: string | null;
  issuedAt: string;
  expiresAt: string;
  maxUses: number;
  revocationMode: PermitRevocationMode;
  operationKey: string | null;
  parentId: string | null;
  parentDigest: string | null;
}

export interface PermitReceipt extends PermitReceiptClaims {
  signature: string;
}

export interface PermitHolderProofClaims {
  schema: typeof PERMIT_HOLDER_PROOF_SCHEMA;
  holder: string;
  receiptId: string;
  receiptDigest: string;
  host: string;
  port: number;
  method: string;
  argumentDigest: string;
  epoch: string | null;
  issuedAt: string;
}

export interface PermitHolderProof extends PermitHolderProofClaims {
  signature: string;
}

export interface PermitHolderProofInput {
  receipt: PermitReceipt;
  host: string;
  port: number;
  method: string;
  argumentDigest: string;
  issuedAt?: string;
}

export interface PermitHolderProofSignerOptions {
  keyId: string;
  privateKey: string;
  now?: () => number;
}

export interface PermitHolderProofSigner {
  readonly keyId: string;
  prove(input: PermitHolderProofInput): PermitHolderProof;
}

export interface PermitIssueInput {
  id?: string;
  holder: string;
  host: string;
  port?: number | null;
  methods: string[];
  argumentDigest: string;
  epoch?: string | null;
  issuedAt?: string;
  expiresAt: string;
  maxUses?: number;
  revocationMode?: PermitRevocationMode;
  operationKey?: string | null;
}

export interface PermitDelegateInput {
  id?: string;
  holder: string;
  port?: number | null;
  methods?: string[];
  expiresAt?: string;
  issuedAt?: string;
  maxUses?: number;
  revocationMode?: PermitRevocationMode;
  operationKey?: string | null;
}

export interface PermitSignerOptions {
  keyId: string;
  privateKey: string;
  now?: () => number;
}

export interface PermitSigner {
  readonly keyId: string;
  issue(input: PermitIssueInput): PermitReceipt;
  delegate(parent: PermitReceipt, input: PermitDelegateInput): PermitReceipt;
}

export interface PermitDemand {
  host: string;
  port: number;
  method: string;
  argumentDigest: string;
  operationKey?: string | null;
}

export interface PermitVerifierOptions {
  trustedKeys: Record<string, string>;
  holderKeys?: Record<string, string>;
  requireHolderProof?: boolean;
  proofMaxAgeMs?: number;
  now?: () => number;
  maxDepth?: number;
}

export interface VerifiedPermit {
  readonly leaf: PermitReceipt;
  readonly chain: readonly PermitReceipt[];
  readonly depth: number;
  readonly digest: string;
  readonly revocationMode: PermitRevocationMode;
  readonly operationKey: string | null;
  readonly holderProofDigest?: string;
}

export interface PermitVerifier {
  verify(chain: unknown, demand: PermitDemand, epoch?: string, holderProof?: unknown): VerifiedPermit;
}

export interface PermitLedgerState {
  schemaVersion: typeof PERMIT_LEDGER_SCHEMA_VERSION;
  uses: Record<string, number>;
  tombstones: Record<string, string>;
}

export interface PermitLedgerStore {
  read(): PermitLedgerState;
  update(mutator: (state: PermitLedgerState) => PermitLedgerState): PermitLedgerState;
}

export interface PermitLedgerOptions {
  store?: PermitLedgerStore;
  now?: () => number;
  maxEntries?: number;
}

export interface PermitLedgerConsumption {
  readonly leafId: string;
  readonly remaining: number;
  readonly tombstonedIds: readonly string[];
}

export interface PermitLedger {
  consume(verified: VerifiedPermit): PermitLedgerConsumption;
  isTombstoned(id: string): boolean;
  digest(): string;
}

type Clock = () => number;

const bad = (code: string, message: string, details: Record<string, unknown> = {}): SandboxError => (
  new SandboxError(code, message, details)
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function recordOf(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) throw bad(PERMIT_ERRORS.MALFORMED, message);
  return value;
}

function keyIdOf(value: unknown, field: string): string {
  if (typeof value !== 'string' || !KEY_ID.test(value)) {
    throw bad(PERMIT_ERRORS.MALFORMED, `${field} must be a valid key id`);
  }
  return value;
}

function receiptIdOf(value: unknown): string {
  if (typeof value !== 'string' || !RECEIPT_ID.test(value)) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit receipt id must be a valid identifier');
  }
  return value;
}

function timestampOf(value: unknown, field: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw bad(PERMIT_ERRORS.MALFORMED, `${field} must be a parseable date-time string`);
  }
  return value;
}

function hostOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit host must be a non-empty string');
  }
  return normalizeHost(value);
}

function portOf(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit port must be null or 1..65535');
  }
  return value;
}

function methodOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw bad(PERMIT_ERRORS.MALFORMED, `${label} must be a non-empty string`);
  }
  const method = value.trim().toUpperCase();
  if (!METHOD.test(method)) throw bad(PERMIT_ERRORS.MALFORMED, `${label} is not a valid HTTP token`);
  return method;
}

function methodsOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit methods must be a non-empty array');
  }
  const seen = new Set<string>();
  for (const item of value as unknown[]) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw bad(PERMIT_ERRORS.MALFORMED, 'permit methods must contain non-empty strings');
    }
    const method = item.trim().toUpperCase();
    if (!METHOD.test(method)) {
      throw bad(PERMIT_ERRORS.MALFORMED, 'permit method is not a valid HTTP token');
    }
    seen.add(method);
  }
  return [...seen].sort();
}

function sameStrings(left: unknown, right: readonly string[]): boolean {
  return Array.isArray(left) && left.length === right.length
    && right.every((value, index) => left[index] === value);
}

function digestOf(value: unknown): string {
  if (typeof value !== 'string' || !ARGUMENT_DIGEST.test(value)) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit argumentDigest must be a sha256 digest');
  }
  return value;
}

function epochOf(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.trim() === '') {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit epoch must be null or a non-empty string');
  }
  return value;
}

function maxUsesOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > PERMIT_MAX_USES) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit maxUses must be an integer in 1..1000000');
  }
  return value;
}

function revocationModeOf(value: unknown): PermitRevocationMode {
  if (value !== 'direct' && value !== 'cascade') {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit revocationMode must be direct or cascade');
  }
  return value;
}

/**
 * Normalize a permit operation key: null is the unbound wildcard, and any
 * other value must be a bounded operation key shared with the spend ledger.
 */
export function permitOperationKeyOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !OPERATION_KEY.test(value)) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit operationKey must be null or a valid operation key');
  }
  return value;
}

function clockOf(value: unknown): Clock {
  if (value === undefined) return () => Date.now();
  if (typeof value !== 'function') throw bad(PERMIT_ERRORS.MALFORMED, 'permit clock must be a function');
  const source = value as () => unknown;
  return () => {
    const ms = source();
    if (typeof ms !== 'number' || !Number.isFinite(ms)) {
      throw bad(PERMIT_ERRORS.MALFORMED, 'permit clock must return a finite millisecond timestamp');
    }
    return ms;
  };
}

function privateKeyOf(value: unknown): KeyObject {
  if (typeof value !== 'string' || value === '') {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit signer privateKey must be a PEM string');
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(value);
  } catch {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit signer privateKey is not a valid key');
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit signer privateKey must be an Ed25519 key');
  }
  return key;
}

function publicKeyOf(value: unknown): KeyObject {
  if (typeof value !== 'string' || value === '') {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit trusted key must be a PEM string');
  }
  let key: KeyObject;
  try {
    key = createPublicKey(value);
  } catch {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit trusted key is not a valid key');
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit trusted key must be an Ed25519 key');
  }
  return key;
}

function unsignedOf(receipt: PermitReceipt): PermitReceiptClaims {
  return {
    schema: receipt.schema,
    id: receipt.id,
    issuer: receipt.issuer,
    holder: receipt.holder,
    host: receipt.host,
    port: receipt.port,
    methods: receipt.methods,
    argumentDigest: receipt.argumentDigest,
    epoch: receipt.epoch,
    issuedAt: receipt.issuedAt,
    expiresAt: receipt.expiresAt,
    maxUses: receipt.maxUses,
    revocationMode: receipt.revocationMode,
    operationKey: receipt.operationKey,
    parentId: receipt.parentId,
    parentDigest: receipt.parentDigest,
  };
}

/** Deterministic signing payload for external or hardware-backed Ed25519 keys. */
export function permitReceiptSigningInput(claims: PermitReceiptClaims): string {
  return `${SIGNING_DOMAIN}${canonical(unsignedOf(claims as PermitReceipt))}`;
}

/** Content digest of a signed receipt, used as the parent link in a delegation chain. */
export function permitReceiptDigest(receipt: PermitReceipt): string {
  const unsigned = unsignedOf(receipt);
  return `sha256:${hash({ ...unsigned, signature: receipt.signature })}`;
}

function unsignedProofOf(proof: PermitHolderProofClaims): PermitHolderProofClaims {
  return {
    schema: proof.schema,
    holder: proof.holder,
    receiptId: proof.receiptId,
    receiptDigest: proof.receiptDigest,
    host: proof.host,
    port: proof.port,
    method: proof.method,
    argumentDigest: proof.argumentDigest,
    epoch: proof.epoch,
    issuedAt: proof.issuedAt,
  };
}

/** Deterministic signing payload for a holder proof of possession. */
export function permitHolderProofSigningInput(
  claims: PermitHolderProofClaims | PermitHolderProof,
): string {
  return `${HOLDER_PROOF_DOMAIN}${canonical(unsignedProofOf(claims))}`;
}

const HOLDER_PROOF_KEYS = Object.freeze([
  'argumentDigest', 'epoch', 'holder', 'host', 'issuedAt', 'method',
  'port', 'receiptDigest', 'receiptId', 'schema', 'signature',
]);

function parseHolderProof(value: unknown): PermitHolderProof {
  const record = recordOf(value, 'holder proof must be an object');
  const keys = Object.keys(record).sort();
  if (keys.length !== HOLDER_PROOF_KEYS.length
    || keys.some((key, index) => key !== HOLDER_PROOF_KEYS[index])) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'holder proof must contain exactly the closed fields');
  }
  if (record.schema !== PERMIT_HOLDER_PROOF_SCHEMA) {
    throw bad(PERMIT_ERRORS.MALFORMED, `holder proof schema must be ${PERMIT_HOLDER_PROOF_SCHEMA}`);
  }
  const holder = keyIdOf(record.holder, 'holder proof holder');
  const receiptId = receiptIdOf(record.receiptId);
  const receiptDigest = digestOf(record.receiptDigest);
  const host = hostOf(record.host);
  if (host !== record.host) throw bad(PERMIT_ERRORS.MALFORMED, 'holder proof host must be normalized');
  const port = portOf(record.port);
  if (port === null) throw bad(PERMIT_ERRORS.MALFORMED, 'holder proof port must be 1..65535');
  const method = methodOf(record.method, 'holder proof method');
  if (method !== record.method) throw bad(PERMIT_ERRORS.MALFORMED, 'holder proof method must be upper-case');
  const argumentDigest = digestOf(record.argumentDigest);
  const epoch = epochOf(record.epoch);
  const issuedAt = timestampOf(record.issuedAt, 'holder proof issuedAt');
  const signature = record.signature;
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'holder proof signature must be a base64url string');
  }
  return Object.freeze({
    schema: PERMIT_HOLDER_PROOF_SCHEMA, holder, receiptId, receiptDigest, host, port, method,
    argumentDigest, epoch, issuedAt, signature,
  });
}

/** Generate an Ed25519 key pair in SPKI/PKCS#8 PEM form for permit issuers and holders. */
export function generatePermitKeyPair(): { publicKey: string; privateKey: string } {
  const pair = generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function parseReceipt(value: unknown): PermitReceipt {
  const record = recordOf(value, 'permit receipt must be an object');
  if (record.schema !== PERMIT_RECEIPT_SCHEMA) {
    throw bad(PERMIT_ERRORS.MALFORMED, `permit receipt schema must be ${PERMIT_RECEIPT_SCHEMA}`);
  }
  const id = receiptIdOf(record.id);
  const issuer = keyIdOf(record.issuer, 'permit issuer');
  const holder = keyIdOf(record.holder, 'permit holder');
  const host = hostOf(record.host);
  if (host !== record.host) throw bad(PERMIT_ERRORS.MALFORMED, 'permit host must be normalized');
  const port = portOf(record.port);
  const methods = methodsOf(record.methods);
  if (!sameStrings(record.methods, methods)) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit methods must be sorted, unique and upper-case');
  }
  const argumentDigest = digestOf(record.argumentDigest);
  const epoch = epochOf(record.epoch);
  const issuedAt = timestampOf(record.issuedAt, 'permit issuedAt');
  const expiresAt = timestampOf(record.expiresAt, 'permit expiresAt');
  if (Date.parse(expiresAt) <= Date.parse(issuedAt)) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit expiresAt must be after issuedAt');
  }
  const maxUses = maxUsesOf(record.maxUses);
  const revocationMode = revocationModeOf(record.revocationMode);
  const operationKey = permitOperationKeyOf(record.operationKey);
  if (record.operationKey === undefined) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit operationKey must be null or a valid operation key');
  }
  const parentId = record.parentId === null ? null : receiptIdOf(record.parentId);
  const parentDigest = record.parentDigest === null ? null : digestOf(record.parentDigest);
  if ((parentId === null) !== (parentDigest === null)) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit parentId and parentDigest must both be set or both be null');
  }
  const signature = record.signature;
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit signature must be a base64url string');
  }
  return Object.freeze({
    schema: PERMIT_RECEIPT_SCHEMA, id, issuer, holder, host, port, methods, argumentDigest, epoch,
    issuedAt, expiresAt, maxUses, revocationMode, operationKey, parentId, parentDigest, signature,
  });
}

function signedReceipt(claims: PermitReceiptClaims, key: KeyObject): PermitReceipt {
  const signature = sign(null, Buffer.from(permitReceiptSigningInput(claims)), key).toString('base64url');
  return Object.freeze({ ...claims, methods: Object.freeze([...claims.methods]), signature });
}

export function createPermitSigner(options: PermitSignerOptions): PermitSigner {
  const record = recordOf(options, 'permit signer options must be an object');
  const keyId = keyIdOf(record.keyId, 'permit signer keyId');
  const privateKey = privateKeyOf(record.privateKey);
  const clock = clockOf(record.now);
  const nextId = (): string => `pr_${randomBytes(12).toString('base64url')}`;

  return Object.freeze({
    keyId,
    issue(input: PermitIssueInput): PermitReceipt {
      const fields = recordOf(input, 'permit issue input must be an object');
      const id = fields.id === undefined ? nextId() : receiptIdOf(fields.id);
      const holder = keyIdOf(fields.holder, 'permit holder');
      const host = hostOf(fields.host);
      const port = fields.port === undefined ? null : portOf(fields.port);
      const methods = methodsOf(fields.methods);
      const argumentDigest = digestOf(fields.argumentDigest);
      const epoch = fields.epoch === undefined ? null : epochOf(fields.epoch);
      const issuedAt = fields.issuedAt === undefined
        ? new Date(clock()).toISOString() : timestampOf(fields.issuedAt, 'permit issuedAt');
      const expiresAt = timestampOf(fields.expiresAt, 'permit expiresAt');
      if (Date.parse(expiresAt) <= Date.parse(issuedAt)) {
        throw bad(PERMIT_ERRORS.MALFORMED, 'permit expiresAt must be after issuedAt');
      }
      const maxUses = fields.maxUses === undefined ? 1 : maxUsesOf(fields.maxUses);
      const revocationMode = fields.revocationMode === undefined ? 'direct' : revocationModeOf(fields.revocationMode);
      const operationKey = permitOperationKeyOf(fields.operationKey);
      return signedReceipt({
        schema: PERMIT_RECEIPT_SCHEMA, id, issuer: keyId, holder, host, port, methods, argumentDigest,
        epoch, issuedAt, expiresAt, maxUses, revocationMode, operationKey, parentId: null, parentDigest: null,
      }, privateKey);
    },
    delegate(parent: PermitReceipt, input: PermitDelegateInput): PermitReceipt {
      const base = parseReceipt(parent);
      if (base.holder !== keyId) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'parent permit holder does not match this signer');
      }
      const fields = recordOf(input, 'permit delegate input must be an object');
      const id = fields.id === undefined ? nextId() : receiptIdOf(fields.id);
      if (id === base.id) throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit must use a new id');
      const holder = keyIdOf(fields.holder, 'permit holder');
      const port = fields.port === undefined ? base.port : portOf(fields.port);
      if (base.port !== null && port !== base.port) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit cannot change an exact port');
      }
      const methods = fields.methods === undefined ? [...base.methods] : methodsOf(fields.methods);
      if (methods.some((method) => !base.methods.includes(method))) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit cannot widen methods');
      }
      const maxUses = fields.maxUses === undefined ? base.maxUses : maxUsesOf(fields.maxUses);
      if (maxUses > base.maxUses) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit cannot increase maxUses');
      }
      const expiresAt = fields.expiresAt === undefined
        ? base.expiresAt : timestampOf(fields.expiresAt, 'permit expiresAt');
      if (Date.parse(expiresAt) > Date.parse(base.expiresAt)) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit cannot outlive its parent');
      }
      const revocationMode = fields.revocationMode === undefined
        ? base.revocationMode : revocationModeOf(fields.revocationMode);
      if (base.revocationMode === 'cascade' && revocationMode !== 'cascade') {
        throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit cannot weaken revocationMode');
      }
      if (fields.operationKey !== undefined && fields.operationKey !== base.operationKey) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit cannot change operationKey');
      }
      const issuedAt = fields.issuedAt === undefined
        ? new Date(clock()).toISOString() : timestampOf(fields.issuedAt, 'permit issuedAt');
      if (Date.parse(issuedAt) < Date.parse(base.issuedAt)) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit cannot predate its parent');
      }
      if (Date.parse(expiresAt) <= Date.parse(issuedAt)) {
        throw bad(PERMIT_ERRORS.MALFORMED, 'permit expiresAt must be after issuedAt');
      }
      return signedReceipt({
        schema: PERMIT_RECEIPT_SCHEMA, id, issuer: keyId, holder, host: base.host, port, methods,
        argumentDigest: base.argumentDigest, epoch: base.epoch, issuedAt, expiresAt, maxUses,
        revocationMode, operationKey: base.operationKey,
        parentId: base.id, parentDigest: permitReceiptDigest(base),
      }, privateKey);
    },
  });
}

export function createPermitHolderProofSigner(
  options: PermitHolderProofSignerOptions,
): PermitHolderProofSigner {
  const record = recordOf(options, 'holder proof signer options must be an object');
  const keyId = keyIdOf(record.keyId, 'holder proof signer keyId');
  const privateKey = privateKeyOf(record.privateKey);
  const clock = clockOf(record.now);
  return Object.freeze({
    keyId,
    prove(input: PermitHolderProofInput): PermitHolderProof {
      const fields = recordOf(input, 'holder proof input must be an object');
      const receipt = parseReceipt(fields.receipt);
      if (receipt.holder !== keyId) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'permit holder does not match this proof signer');
      }
      const host = hostOf(fields.host);
      const port = portOf(fields.port);
      if (port === null) throw bad(PERMIT_ERRORS.MALFORMED, 'holder proof port must be 1..65535');
      const method = methodOf(fields.method, 'holder proof method');
      const argumentDigest = digestOf(fields.argumentDigest);
      const issuedAt = fields.issuedAt === undefined
        ? new Date(clock()).toISOString()
        : timestampOf(fields.issuedAt, 'holder proof issuedAt');
      const claims: PermitHolderProofClaims = {
        schema: PERMIT_HOLDER_PROOF_SCHEMA, holder: keyId, receiptId: receipt.id,
        receiptDigest: permitReceiptDigest(receipt), host, port, method, argumentDigest,
        epoch: receipt.epoch, issuedAt,
      };
      const signature = sign(
        null, Buffer.from(permitHolderProofSigningInput(claims)), privateKey,
      ).toString('base64url');
      return Object.freeze({ ...claims, signature });
    },
  });
}

function parseDemand(value: unknown): PermitDemand {
  const record = recordOf(value, 'permit demand must be an object');
  const host = hostOf(record.host);
  const port = record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit demand port must be 1..65535');
  }
  const method = methodOf(record.method, 'permit demand method');
  const argumentDigest = digestOf(record.argumentDigest);
  const operationKey = permitOperationKeyOf(record.operationKey);
  return { host, port, method, argumentDigest, operationKey };
}

export function createPermitVerifier(options: PermitVerifierOptions): PermitVerifier {
  const record = recordOf(options, 'permit verifier options must be an object');
  if (!isRecord(record.trustedKeys) || Object.keys(record.trustedKeys).length === 0) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit verifier needs at least one trusted key');
  }
  const keys = new Map<string, KeyObject>();
  for (const [id, pem] of Object.entries(record.trustedKeys)) {
    keys.set(keyIdOf(id, 'trusted key id'), publicKeyOf(pem));
  }
  const holderKeys = new Map<string, KeyObject>();
  if (record.holderKeys !== undefined) {
    if (!isRecord(record.holderKeys) || Object.keys(record.holderKeys).length === 0) {
      throw bad(PERMIT_ERRORS.MALFORMED, 'permit verifier holderKeys must be a non-empty object');
    }
    for (const [id, pem] of Object.entries(record.holderKeys)) {
      holderKeys.set(keyIdOf(id, 'holder key id'), publicKeyOf(pem));
    }
  }
  const rawRequireProof = record.requireHolderProof;
  if (rawRequireProof !== undefined && typeof rawRequireProof !== 'boolean') {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit verifier requireHolderProof must be a boolean');
  }
  const requireHolderProof = rawRequireProof === true;
  if (requireHolderProof && holderKeys.size === 0) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit verifier requireHolderProof needs holderKeys');
  }
  let proofMaxAgeMs: number = PERMIT_HOLDER_PROOF_DEFAULTS.maxAgeMs;
  if (record.proofMaxAgeMs !== undefined) {
    if (typeof record.proofMaxAgeMs !== 'number' || !Number.isInteger(record.proofMaxAgeMs)
      || record.proofMaxAgeMs < 1) {
      throw bad(PERMIT_ERRORS.MALFORMED, 'permit verifier proofMaxAgeMs must be a positive integer');
    }
    proofMaxAgeMs = record.proofMaxAgeMs;
  }
  let maxDepth = 8;
  if (record.maxDepth !== undefined) {
    maxDepth = record.maxDepth as number;
    if (!Number.isInteger(maxDepth) || maxDepth < 0) {
      throw bad(PERMIT_ERRORS.MALFORMED, 'permit verifier maxDepth must be a non-negative integer');
    }
  }
  const clock = clockOf(record.now);

  return Object.freeze({
    verify(
      chainInput: unknown, demandInput: PermitDemand, epochInput?: string, holderProofInput?: unknown,
    ): VerifiedPermit {
      const list: unknown[] = Array.isArray(chainInput) ? [...chainInput] : [chainInput];
      if (list.length === 0) throw bad(PERMIT_ERRORS.MALFORMED, 'permit chain must not be empty');
      if (list.length - 1 > maxDepth) throw bad(PERMIT_ERRORS.MISMATCH, 'permit delegation exceeds maxDepth');
      const chain = list.map(parseReceipt);
      for (const receipt of chain) {
        const key = keys.get(receipt.issuer);
        if (key === undefined) throw bad(PERMIT_ERRORS.FORGED, 'permit issuer is not trusted');
        const ok = verify(null, Buffer.from(permitReceiptSigningInput(receipt)), key,
          Buffer.from(receipt.signature, 'base64url'));
        if (!ok) throw bad(PERMIT_ERRORS.FORGED, 'permit signature does not verify');
      }
      const seen = new Set<string>();
      for (let index = 0; index < chain.length; index += 1) {
        const current = chain[index]!;
        if (seen.has(current.id)) throw bad(PERMIT_ERRORS.MISMATCH, 'permit chain repeats a receipt id');
        seen.add(current.id);
        if (index === 0) {
          if (current.parentId !== null || current.parentDigest !== null) {
            throw bad(PERMIT_ERRORS.MISMATCH, 'root permit cannot name a parent');
          }
          continue;
        }
        const parent = chain[index - 1]!;
        if (current.issuer !== parent.holder) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit issuer is not the parent holder');
        }
        if (current.parentId !== parent.id || current.parentDigest !== permitReceiptDigest(parent)) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit parent link does not match');
        }
        if (current.host !== parent.host) throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit changed host');
        if (parent.port !== null && current.port !== parent.port) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit changed an exact port');
        }
        if (current.methods.some((method) => !parent.methods.includes(method))) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit widens methods');
        }
        if (current.argumentDigest !== parent.argumentDigest) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit changed argumentDigest');
        }
        if (current.epoch !== parent.epoch) throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit changed epoch');
        if (current.maxUses > parent.maxUses) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit increases maxUses');
        }
        if (parent.revocationMode === 'cascade' && current.revocationMode !== 'cascade') {
          throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit weakens revocationMode');
        }
        if (current.operationKey !== parent.operationKey) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit changed operationKey');
        }
        if (Date.parse(current.expiresAt) > Date.parse(parent.expiresAt)) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit outlives its parent');
        }
        if (Date.parse(current.issuedAt) < Date.parse(parent.issuedAt)) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'delegated permit predates its parent');
        }
      }
      const leaf = chain[chain.length - 1]!;
      const demand = parseDemand(demandInput);
      if (epochInput !== undefined && (typeof epochInput !== 'string' || epochInput.trim() === '')) {
        throw bad(PERMIT_ERRORS.MALFORMED, 'permit verify epoch must be a non-empty string');
      }
      if (leaf.epoch !== null || epochInput !== undefined) {
        if (leaf.epoch !== (epochInput ?? null)) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'permit is bound to a different policy epoch');
        }
      }
      if (leaf.host !== demand.host) throw bad(PERMIT_ERRORS.MISMATCH, 'permit host does not match the call');
      if (leaf.port !== null && leaf.port !== demand.port) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'permit port does not match the call');
      }
      if (!leaf.methods.includes(demand.method)) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'permit method does not match the call');
      }
      if (leaf.argumentDigest !== demand.argumentDigest) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'permit argument digest does not match the call');
      }
      if (leaf.operationKey !== null && leaf.operationKey !== demand.operationKey) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'permit operation key does not match the call');
      }
      const nowMs = clock();
      const leafDigest = permitReceiptDigest(leaf);
      let holderProofDigest: string | undefined;
      if (holderProofInput !== undefined) {
        if (holderKeys.size === 0) throw bad(PERMIT_ERRORS.FORGED, 'holder proof key is not trusted');
        const proof = parseHolderProof(holderProofInput);
        if (proof.holder !== leaf.holder) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'holder proof holder does not match the permit');
        }
        if (proof.receiptId !== leaf.id) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'holder proof receipt does not match the permit');
        }
        if (proof.receiptDigest !== leafDigest) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'holder proof digest does not match the permit');
        }
        if (proof.host !== demand.host) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'holder proof host does not match the call');
        }
        if (proof.port !== demand.port) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'holder proof port does not match the call');
        }
        if (proof.method !== demand.method) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'holder proof method does not match the call');
        }
        if (proof.argumentDigest !== demand.argumentDigest) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'holder proof argument digest does not match the call');
        }
        if (proof.epoch !== leaf.epoch) {
          throw bad(PERMIT_ERRORS.MISMATCH, 'holder proof epoch does not match the permit');
        }
        const holderKey = holderKeys.get(proof.holder);
        if (holderKey === undefined) throw bad(PERMIT_ERRORS.FORGED, 'holder proof key is not trusted');
        const ok = verify(null, Buffer.from(permitHolderProofSigningInput(proof)), holderKey,
          Buffer.from(proof.signature, 'base64url'));
        if (!ok) throw bad(PERMIT_ERRORS.FORGED, 'holder proof signature does not verify');
        const issuedMs = Date.parse(proof.issuedAt);
        if (issuedMs > nowMs) throw bad(PERMIT_ERRORS.MISMATCH, 'holder proof is not yet valid');
        if (nowMs - issuedMs > proofMaxAgeMs) throw bad(PERMIT_ERRORS.EXPIRED, 'holder proof has expired');
        holderProofDigest = `sha256:${hash(proof)}`;
      } else if (requireHolderProof) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'holder proof is required');
      }
      if (Date.parse(leaf.issuedAt) > nowMs) throw bad(PERMIT_ERRORS.MISMATCH, 'permit is not yet valid');
      if (Date.parse(leaf.expiresAt) <= nowMs) throw bad(PERMIT_ERRORS.EXPIRED, 'permit has expired');
      return Object.freeze({
        leaf, chain: Object.freeze(chain), depth: chain.length - 1, digest: leafDigest,
        revocationMode: leaf.revocationMode, operationKey: leaf.operationKey,
        ...(holderProofDigest === undefined ? {} : { holderProofDigest }),
      });
    },
  });
}

const emptyLedgerState = (): PermitLedgerState => ({ schemaVersion: PERMIT_LEDGER_SCHEMA_VERSION, uses: {}, tombstones: {} });

export function validatePermitLedgerState(value: unknown): PermitLedgerState {
  if (!isRecord(value) || value.schemaVersion !== PERMIT_LEDGER_SCHEMA_VERSION
    || !isRecord(value.uses) || !isRecord(value.tombstones)) {
    throw bad(PERMIT_ERRORS.MALFORMED, 'invalid permit ledger state');
  }
  for (const [id, count] of Object.entries(value.uses)) {
    if (!RECEIPT_ID.test(id) || typeof count !== 'number' || !Number.isInteger(count) || count < 1) {
      throw bad(PERMIT_ERRORS.MALFORMED, 'invalid permit ledger uses entry');
    }
  }
  for (const [id, expiresAt] of Object.entries(value.tombstones)) {
    if (!RECEIPT_ID.test(id) || typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) {
      throw bad(PERMIT_ERRORS.MALFORMED, 'invalid permit ledger tombstone entry');
    }
  }
  return value as unknown as PermitLedgerState;
}

export function createMemoryPermitLedgerStore(initial: unknown = emptyLedgerState()): PermitLedgerStore {
  let state = structuredClone(validatePermitLedgerState(initial));
  return {
    read(): PermitLedgerState {
      return structuredClone(state);
    },
    update(mutator: (current: PermitLedgerState) => PermitLedgerState): PermitLedgerState {
      const next = validatePermitLedgerState(mutator(structuredClone(state)));
      state = structuredClone(next);
      return structuredClone(state);
    },
  };
}

export function createPermitLedger(options: PermitLedgerOptions = {}): PermitLedger {
  const record = recordOf(options, 'permit ledger options must be an object');
  const rawStore = record.store === undefined ? createMemoryPermitLedgerStore() : record.store;
  if (!isRecord(rawStore) || typeof rawStore.read !== 'function' || typeof rawStore.update !== 'function') {
    throw bad(PERMIT_ERRORS.MALFORMED, 'permit ledger store must expose read and update');
  }
  const store = rawStore as unknown as PermitLedgerStore;
  const clock = clockOf(record.now);
  let maxEntries = 1024;
  if (record.maxEntries !== undefined) {
    maxEntries = record.maxEntries as number;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw bad(PERMIT_ERRORS.MALFORMED, 'permit ledger maxEntries must be a positive integer');
    }
  }

  return Object.freeze({
    consume(verified: VerifiedPermit): PermitLedgerConsumption {
      const entry = recordOf(verified, 'verified permit must be an object');
      if (!Array.isArray(entry.chain) || entry.chain.length === 0) {
        throw bad(PERMIT_ERRORS.MALFORMED, 'verified permit chain must not be empty');
      }
      const chain = (entry.chain as unknown[]).map(parseReceipt);
      const leaf = chain[chain.length - 1]!;
      if (new Set(chain.map((receipt) => receipt.id)).size !== chain.length) {
        throw bad(PERMIT_ERRORS.MISMATCH, 'verified permit chain repeats a receipt id');
      }
      let outcome: PermitLedgerConsumption | null = null;
      store.update((state) => {
        const nowMs = clock();
        const uses: Record<string, number> = { ...state.uses };
        const tombstones: Record<string, string> = {};
        for (const [id, expiresAt] of Object.entries(state.tombstones)) {
          if (Date.parse(expiresAt) <= nowMs) continue;
          tombstones[id] = expiresAt;
        }
        if (Date.parse(leaf.expiresAt) <= nowMs) {
          throw bad(PERMIT_ERRORS.EXPIRED, 'permit has expired');
        }
        for (const receipt of chain) {
          if (Object.prototype.hasOwnProperty.call(tombstones, receipt.id)) {
            throw bad(PERMIT_ERRORS.REPLAY, 'permit was already consumed');
          }
        }
        let added = 0;
        for (const receipt of chain) {
          if (!Object.prototype.hasOwnProperty.call(uses, receipt.id)) added += 1;
        }
        if (Object.keys(uses).length + Object.keys(tombstones).length + added > maxEntries) {
          throw bad(PERMIT_ERRORS.BUDGET, 'permit ledger capacity is exhausted');
        }
        const tombstonedIds: string[] = [];
        let remaining = 0;
        for (const receipt of chain) {
          const next = (uses[receipt.id] ?? 0) + 1;
          if (next > receipt.maxUses) throw bad(PERMIT_ERRORS.BUDGET, 'permit use budget is exhausted');
          if (next === receipt.maxUses) {
            delete uses[receipt.id];
            tombstones[receipt.id] = receipt.expiresAt;
            tombstonedIds.push(receipt.id);
          } else {
            uses[receipt.id] = next;
          }
          if (receipt.id === leaf.id) remaining = receipt.maxUses - next;
        }
        outcome = Object.freeze({
          leafId: leaf.id, remaining, tombstonedIds: Object.freeze(tombstonedIds),
        });
        return { schemaVersion: PERMIT_LEDGER_SCHEMA_VERSION, uses, tombstones };
      });
      return outcome as unknown as PermitLedgerConsumption;
    },
    isTombstoned(id: string): boolean {
      const key = receiptIdOf(id);
      const expiresAt = store.read().tombstones[key];
      if (expiresAt === undefined) return false;
      return Date.parse(expiresAt) > clock();
    },
    digest(): string {
      return hash(store.read());
    },
  });
}
