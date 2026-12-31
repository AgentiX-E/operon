// Bounded-spend reservation ledger: reserve, admit, commit, reconcile.
//
// A signed permit receipt bounds how often an action may happen, but a shared
// budget needs one authoritative state domain that atomically refuses overspend
// and operation-key replay, fences concurrent owners with a reservation token,
// and charges an operation whose outcome is unknown. This ledger keeps every
// capability's `consumed + reserved + allocated <= total` invariant inside each
// store update, so concurrent replicas sharing one store can never overspend.
//
// Delegation transfers budget rather than copying it: registering a child
// capability claims the child's total from its parent's remaining budget, and a
// `cascade` revocation blocks every descendant from new reservations or child
// allocations while a `direct` revocation blocks only the named capability.
// Terminal operations stay in the store as replay tombstones so a released
// budget never revives an already-seen operation key.

import { randomBytes } from 'node:crypto';
import { createFileStateStore } from './file-state.js';
import type { FileStateStore } from './file-state.js';
import { SandboxError } from './errors.js';
import { hash } from './hash.js';
import { PERMIT_ERRORS } from './permit-receipt.js';

export const SPEND_LEDGER_SCHEMA_VERSION = 2;
export const SPEND_LEDGER_DEFAULTS = Object.freeze({ maxCapabilities: 1024, maxOperations: 4096 });
export const SPEND_REVOCATION_MODES = Object.freeze(['direct', 'cascade'] as const);
export const SPEND_OPERATION_OUTCOMES = Object.freeze(['executed', 'indeterminate', 'not-entered'] as const);
export const SPEND_OPERATION_STATES = Object.freeze(['reserved', 'executed', 'indeterminate', 'not-entered'] as const);
export const FILE_SPEND_LEDGER_DEFAULTS = Object.freeze({ lockStaleMs: 30_000, lockTimeoutMs: 2_000 });

export type SpendRevocationMode = (typeof SPEND_REVOCATION_MODES)[number];
export type SpendOperationOutcome = (typeof SPEND_OPERATION_OUTCOMES)[number];
export type SpendOperationStatus = (typeof SPEND_OPERATION_STATES)[number];

export interface SpendCapabilityState {
  total: number;
  consumed: number;
  reserved: number;
  allocated: number;
  parentId: string | null;
  revocationMode: SpendRevocationMode;
  revoked: SpendRevocationMode | null;
}

export interface SpendOperationState {
  amount: number;
  state: SpendOperationStatus;
  tokenDigest: string;
  createdAt: string;
  committedAt: string | null;
}

export interface SpendLedgerState {
  schemaVersion: typeof SPEND_LEDGER_SCHEMA_VERSION;
  capabilities: Record<string, SpendCapabilityState>;
  operations: Record<string, Record<string, SpendOperationState>>;
}

export interface SpendLedgerStore {
  read(): SpendLedgerState;
  update(mutator: (state: SpendLedgerState) => SpendLedgerState): SpendLedgerState;
}

export interface SpendLedgerOptions {
  store?: SpendLedgerStore;
  now?: () => number;
  maxCapabilities?: number;
  maxOperations?: number;
}

export interface FileSpendLedgerStoreOptions {
  path: string;
  lockFile?: string;
  lockStaleMs?: number;
  lockTimeoutMs?: number;
  now?: () => number;
}

export interface SpendCapabilityView {
  readonly capabilityId: string;
  readonly total: number;
  readonly consumed: number;
  readonly reserved: number;
  readonly allocated: number;
  readonly remaining: number;
  readonly parentId: string | null;
  readonly revocationMode: SpendRevocationMode;
  readonly revoked: SpendRevocationMode | null;
}

export interface SpendReservation {
  readonly capabilityId: string;
  readonly operationKey: string;
  readonly amount: number;
  readonly token: string;
  readonly remaining: number;
}

export interface SpendOperationView {
  readonly capabilityId: string;
  readonly operationKey: string;
  readonly amount: number;
  readonly state: SpendOperationStatus;
  readonly createdAt: string;
  readonly committedAt: string | null;
}

export interface SpendRegisterInput {
  capabilityId: string;
  total: number;
  parentId?: string | null;
  revocationMode?: SpendRevocationMode;
}

export interface SpendRevokeInput {
  capabilityId: string;
  mode: SpendRevocationMode;
}

export interface SpendReserveInput {
  capabilityId: string;
  operationKey: string;
  amount: number;
}

export interface SpendCommitInput {
  capabilityId: string;
  operationKey: string;
  token: string;
  outcome: SpendOperationOutcome;
}

export interface SpendReconcileInput {
  capabilityId: string;
  operationKey: string;
  outcome: SpendOperationOutcome;
}

export interface SpendLedger {
  register(input: SpendRegisterInput): SpendCapabilityView;
  revoke(input: SpendRevokeInput): SpendCapabilityView;
  reserve(input: SpendReserveInput): SpendReservation;
  commit(input: SpendCommitInput): SpendOperationView;
  reconcile(input: SpendReconcileInput): SpendOperationView;
  capability(capabilityId: string): SpendCapabilityView | null;
  operation(capabilityId: string, operationKey: string): SpendOperationView | null;
  /** A detached copy of the whole ledger state; the cluster budget port group reads it. */
  state(): SpendLedgerState;
  digest(): string;
}

const CAPABILITY_ID = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
const OPERATION_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;
const TOKEN_DIGEST = /^[0-9a-f]{64}$/;

const MALFORMED = PERMIT_ERRORS.MALFORMED;
const MISMATCH = PERMIT_ERRORS.MISMATCH;
const FORGED = PERMIT_ERRORS.FORGED;
const REPLAY = PERMIT_ERRORS.REPLAY;
const BUDGET = PERMIT_ERRORS.BUDGET;
const REVOKED = PERMIT_ERRORS.REVOKED;

const bad = (code: string, message: string): SandboxError => new SandboxError(code, message);

function ownOf<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function recordOf(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) throw bad(MALFORMED, message);
  return value;
}

function capabilityIdOf(value: unknown): string {
  if (typeof value !== 'string' || !CAPABILITY_ID.test(value)) {
    throw bad(MALFORMED, 'spend capability id must be a valid identifier');
  }
  return value;
}

function operationKeyOf(value: unknown): string {
  if (typeof value !== 'string' || !OPERATION_KEY.test(value)) {
    throw bad(MALFORMED, 'spend operation key must be a valid identifier');
  }
  return value;
}

function amountOf(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw bad(MALFORMED, `${label} must be a positive safe integer`);
  }
  return value;
}

function countOf(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw bad(MALFORMED, `${label} must be a non-negative safe integer`);
  }
  return value;
}

function timestampOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw bad(MALFORMED, `${label} must be a parseable date-time string`);
  }
  return value;
}

function tokenDigestOf(value: unknown): string {
  if (typeof value !== 'string' || !TOKEN_DIGEST.test(value)) {
    throw bad(MALFORMED, 'spend operation tokenDigest must be a sha256 hex digest');
  }
  return value;
}

function tokenOf(value: unknown): string {
  if (typeof value !== 'string' || !TOKEN.test(value)) {
    throw bad(MALFORMED, 'spend reservation token must be a base64url string');
  }
  return value;
}

function modeOf(value: unknown): SpendRevocationMode {
  if (value !== 'direct' && value !== 'cascade') {
    throw bad(MALFORMED, 'spend revocation mode must be direct or cascade');
  }
  return value;
}

function outcomeOf(value: unknown): SpendOperationOutcome {
  if (value !== 'executed' && value !== 'indeterminate' && value !== 'not-entered') {
    throw bad(MALFORMED, 'spend operation outcome must be executed, indeterminate or not-entered');
  }
  return value;
}

function statusOf(value: unknown): SpendOperationStatus {
  if (value !== 'reserved' && value !== 'executed' && value !== 'indeterminate' && value !== 'not-entered') {
    throw bad(MALFORMED, 'spend operation state is not closed');
  }
  return value;
}

function clockOf(value: unknown): () => number {
  if (value === undefined) return () => Date.now();
  if (typeof value !== 'function') throw bad(MALFORMED, 'spend ledger clock must be a function');
  const source = value as () => unknown;
  return () => {
    const ms = source();
    if (typeof ms !== 'number' || !Number.isFinite(ms)) {
      throw bad(MALFORMED, 'spend ledger clock must return a finite millisecond timestamp');
    }
    return ms;
  };
}

function integerOption(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw bad(MALFORMED, `spend ledger ${name} must be an integer >= 1`);
  }
  return value;
}

const emptyState = (): SpendLedgerState => ({
  schemaVersion: SPEND_LEDGER_SCHEMA_VERSION, capabilities: {}, operations: {},
});

function capabilityView(id: string, cap: SpendCapabilityState): SpendCapabilityView {
  return Object.freeze({
    capabilityId: id,
    total: cap.total,
    consumed: cap.consumed,
    reserved: cap.reserved,
    allocated: cap.allocated,
    remaining: cap.total - cap.consumed - cap.reserved - cap.allocated,
    parentId: cap.parentId,
    revocationMode: cap.revocationMode,
    revoked: cap.revoked,
  });
}

function operationView(capabilityId: string, operationKey: string, op: SpendOperationState): SpendOperationView {
  return Object.freeze({
    capabilityId,
    operationKey,
    amount: op.amount,
    state: op.state,
    createdAt: op.createdAt,
    committedAt: op.committedAt,
  });
}

function blocked(state: SpendLedgerState, cap: SpendCapabilityState): boolean {
  if (cap.revoked !== null) return true;
  let parentId = cap.parentId;
  while (parentId !== null) {
    const parent = ownOf(state.capabilities, parentId)!;
    if (parent.revoked === 'cascade') return true;
    parentId = parent.parentId;
  }
  return false;
}

function operationCount(operations: Record<string, Record<string, SpendOperationState>>): number {
  let count = 0;
  for (const bucket of Object.values(operations)) count += Object.keys(bucket).length;
  return count;
}

/**
 * Validate a spend-ledger state document, including budget conservation,
 * lineage acyclicity, child-allocation sums and operation counter sums.
 */
export function validateSpendLedgerState(value: unknown): SpendLedgerState {
  if (!isRecord(value) || value.schemaVersion !== SPEND_LEDGER_SCHEMA_VERSION
    || !isRecord(value.capabilities) || !isRecord(value.operations)) {
    throw bad(MALFORMED, 'invalid spend ledger state');
  }
  const rawCapabilities = value.capabilities;
  const capabilities: Record<string, SpendCapabilityState> = {};
  for (const id of Object.keys(rawCapabilities)) {
    if (!CAPABILITY_ID.test(id)) throw bad(MALFORMED, 'invalid spend ledger capability id');
    const raw = rawCapabilities[id];
    if (!isRecord(raw)) throw bad(MALFORMED, 'invalid spend ledger capability');
    const total = amountOf(raw.total, 'spend capability total');
    const consumed = countOf(raw.consumed, 'spend capability consumed');
    const reserved = countOf(raw.reserved, 'spend capability reserved');
    const allocated = countOf(raw.allocated, 'spend capability allocated');
    if (!Number.isSafeInteger(consumed + reserved + allocated) || consumed + reserved + allocated > total) {
      throw bad(MALFORMED, 'spend capability counters exceed its total');
    }
    const parentId = raw.parentId;
    if (parentId !== null && (typeof parentId !== 'string' || !CAPABILITY_ID.test(parentId))) {
      throw bad(MALFORMED, 'spend capability parentId must be null or a valid identifier');
    }
    const revocationMode = raw.revocationMode;
    if (revocationMode !== 'direct' && revocationMode !== 'cascade') {
      throw bad(MALFORMED, 'spend capability revocationMode must be direct or cascade');
    }
    const revoked = raw.revoked;
    if (revoked !== null && revoked !== 'direct' && revoked !== 'cascade') {
      throw bad(MALFORMED, 'spend capability revoked must be null, direct or cascade');
    }
    if (revoked !== null && revoked !== revocationMode) {
      throw bad(MALFORMED, 'spend capability revocation must match its declared revocationMode');
    }
    setOwn(capabilities, id, { total, consumed, reserved, allocated, parentId, revocationMode, revoked });
  }
  for (const [id, cap] of Object.entries(capabilities)) {
    const seen = new Set<string>([id]);
    let parentId = cap.parentId;
    while (parentId !== null) {
      if (seen.has(parentId) || !Object.prototype.hasOwnProperty.call(capabilities, parentId)) {
        throw bad(MALFORMED, 'spend capability lineage is broken or cyclic');
      }
      seen.add(parentId);
      parentId = ownOf(capabilities, parentId)!.parentId;
    }
  }
  const allocatedToChildren: Record<string, number> = {};
  for (const cap of Object.values(capabilities)) {
    if (cap.parentId !== null) {
      setOwn(allocatedToChildren, cap.parentId, (ownOf(allocatedToChildren, cap.parentId) ?? 0) + cap.total);
    }
  }
  for (const [id, cap] of Object.entries(capabilities)) {
    if (cap.allocated !== (ownOf(allocatedToChildren, id) ?? 0)) {
      throw bad(MALFORMED, 'spend capability allocated does not match its registered children');
    }
  }

  const rawOperations = value.operations;
  const operations: Record<string, Record<string, SpendOperationState>> = {};
  for (const capabilityId of Object.keys(rawOperations)) {
    if (!Object.prototype.hasOwnProperty.call(capabilities, capabilityId)) {
      throw bad(MALFORMED, 'spend ledger operations reference an unknown capability');
    }
    const rawBucket = rawOperations[capabilityId];
    if (!isRecord(rawBucket)) throw bad(MALFORMED, 'spend ledger operation bucket must be an object');
    const bucket: Record<string, SpendOperationState> = {};
    let reservedSum = 0;
    let consumedSum = 0;
    for (const operationKey of Object.keys(rawBucket)) {
      if (!OPERATION_KEY.test(operationKey)) throw bad(MALFORMED, 'invalid spend operation key');
      const raw = rawBucket[operationKey];
      if (!isRecord(raw)) throw bad(MALFORMED, 'invalid spend operation');
      const amount = amountOf(raw.amount, 'spend operation amount');
      const state = statusOf(raw.state);
      const tokenDigest = tokenDigestOf(raw.tokenDigest);
      const createdAt = timestampOf(raw.createdAt, 'spend operation createdAt');
      const committedAt = raw.committedAt === null
        ? null
        : timestampOf(raw.committedAt, 'spend operation committedAt');
      if (state === 'reserved' ? committedAt !== null : committedAt === null) {
        throw bad(MALFORMED, 'spend operation terminal state must match committedAt');
      }
      if (state === 'reserved') reservedSum += amount;
      else if (state === 'executed' || state === 'indeterminate') consumedSum += amount;
      setOwn(bucket, operationKey, { amount, state, tokenDigest, createdAt, committedAt });
    }
    if (Object.keys(bucket).length === 0) throw bad(MALFORMED, 'spend ledger operation bucket must not be empty');
    const cap = ownOf(capabilities, capabilityId)!;
    if (!Number.isSafeInteger(reservedSum) || reservedSum !== cap.reserved) {
      throw bad(MALFORMED, 'spend capability reserved does not match its reserved operations');
    }
    if (!Number.isSafeInteger(consumedSum) || consumedSum !== cap.consumed) {
      throw bad(MALFORMED, 'spend capability consumed does not match its charged operations');
    }
    setOwn(operations, capabilityId, bucket);
  }
  for (const [id, cap] of Object.entries(capabilities)) {
    if (ownOf(operations, id) === undefined && (cap.reserved !== 0 || cap.consumed !== 0)) {
      throw bad(MALFORMED, 'spend capability counters require operation records');
    }
  }
  return { schemaVersion: SPEND_LEDGER_SCHEMA_VERSION, capabilities, operations };
}

export function createMemorySpendLedgerStore(
  initial: unknown = emptyState(),
): SpendLedgerStore {
  let state = structuredClone(validateSpendLedgerState(initial));
  return {
    read(): SpendLedgerState {
      return structuredClone(state);
    },
    update(mutator: (current: SpendLedgerState) => SpendLedgerState): SpendLedgerState {
      const next = validateSpendLedgerState(mutator(structuredClone(state)));
      state = structuredClone(next);
      return structuredClone(state);
    },
  };
}

export function createFileSpendLedgerStore(options: FileSpendLedgerStoreOptions): SpendLedgerStore {
  const store: FileStateStore<SpendLedgerState> = createFileStateStore(options, {
    label: 'spend ledger',
    lockStaleMs: FILE_SPEND_LEDGER_DEFAULTS.lockStaleMs,
    lockTimeoutMs: FILE_SPEND_LEDGER_DEFAULTS.lockTimeoutMs,
    empty: emptyState,
    validate: (value) => validateSpendLedgerState(value),
  });
  return store;
}

export function createSpendLedger(options: SpendLedgerOptions = {}): SpendLedger {
  const record = recordOf(options, 'spend ledger options must be an object');
  const rawStore = record.store === undefined ? createMemorySpendLedgerStore() : record.store;
  if (!isRecord(rawStore) || typeof rawStore.read !== 'function' || typeof rawStore.update !== 'function') {
    throw bad(MALFORMED, 'spend ledger store must expose read and update');
  }
  const store = rawStore as unknown as SpendLedgerStore;
  const clock = clockOf(record.now);
  const maxCapabilities = integerOption(record.maxCapabilities, SPEND_LEDGER_DEFAULTS.maxCapabilities, 'maxCapabilities');
  const maxOperations = integerOption(record.maxOperations, SPEND_LEDGER_DEFAULTS.maxOperations, 'maxOperations');

  const copyOf = (state: SpendLedgerState): SpendLedgerState => ({
    schemaVersion: SPEND_LEDGER_SCHEMA_VERSION,
    capabilities: { ...state.capabilities },
    operations: { ...state.operations },
  });

  return Object.freeze({
    register(input: SpendRegisterInput): SpendCapabilityView {
      const fields = recordOf(input, 'spend register input must be an object');
      const id = capabilityIdOf(fields.capabilityId);
      const total = amountOf(fields.total, 'spend capability total');
      const rawParent = fields.parentId === undefined ? null : fields.parentId;
      const parentId = rawParent === null ? null : capabilityIdOf(rawParent);
      const revocationMode = fields.revocationMode === undefined ? 'direct' : modeOf(fields.revocationMode);
      let view: SpendCapabilityView | null = null;
      store.update((current) => {
        const state = copyOf(current);
        const existing = ownOf(state.capabilities, id);
        if (existing !== undefined) {
          if (existing.total !== total || existing.parentId !== parentId
            || existing.revocationMode !== revocationMode) {
            throw bad(MISMATCH, 'spend capability registration conflicts with the registered capability');
          }
          view = capabilityView(id, existing);
          return state;
        }
        if (Object.keys(state.capabilities).length >= maxCapabilities) {
          throw bad(BUDGET, 'spend ledger capability capacity is exhausted');
        }
        if (parentId !== null) {
          const parent = ownOf(state.capabilities, parentId);
          if (parent === undefined) throw bad(MISMATCH, 'spend capability parent is not registered');
          if (blocked(state, parent)) throw bad(REVOKED, 'spend capability parent is revoked');
          const parentRemaining = parent.total - parent.consumed - parent.reserved - parent.allocated;
          if (total > parentRemaining) {
            throw bad(BUDGET, 'spend capability parent budget cannot fund the child allocation');
          }
          setOwn(state.capabilities, parentId, { ...parent, allocated: parent.allocated + total });
        }
        const cap: SpendCapabilityState = {
          total, consumed: 0, reserved: 0, allocated: 0, parentId, revocationMode, revoked: null,
        };
        setOwn(state.capabilities, id, cap);
        view = capabilityView(id, cap);
        return state;
      });
      return view as unknown as SpendCapabilityView;
    },

    revoke(input: SpendRevokeInput): SpendCapabilityView {
      const fields = recordOf(input, 'spend revoke input must be an object');
      const id = capabilityIdOf(fields.capabilityId);
      const mode = modeOf(fields.mode);
      let view: SpendCapabilityView | null = null;
      store.update((current) => {
        const state = copyOf(current);
        const existing = ownOf(state.capabilities, id);
        if (existing === undefined) throw bad(MISMATCH, 'spend capability is not registered');
        if (existing.revocationMode !== mode) {
          throw bad(MISMATCH, 'spend capability revocation mode differs from its declared policy');
        }
        const next = existing.revoked === mode ? existing : { ...existing, revoked: mode };
        setOwn(state.capabilities, id, next);
        view = capabilityView(id, next);
        return state;
      });
      return view as unknown as SpendCapabilityView;
    },

    reserve(input: SpendReserveInput): SpendReservation {
      const fields = recordOf(input, 'spend reserve input must be an object');
      const id = capabilityIdOf(fields.capabilityId);
      const operationKey = operationKeyOf(fields.operationKey);
      const amount = amountOf(fields.amount, 'spend reservation amount');
      let reservation: SpendReservation | null = null;
      store.update((current) => {
        const state = copyOf(current);
        const cap = ownOf(state.capabilities, id);
        if (cap === undefined) throw bad(MISMATCH, 'spend capability is not registered');
        if (blocked(state, cap)) throw bad(REVOKED, 'spend capability is revoked');
        const bucket = ownOf(state.operations, id) ?? {};
        if (ownOf(bucket, operationKey) !== undefined) {
          throw bad(REPLAY, 'spend operation key was already used');
        }
        if (operationCount(state.operations) >= maxOperations) {
          throw bad(BUDGET, 'spend ledger operation capacity is exhausted');
        }
        const remaining = cap.total - cap.consumed - cap.reserved - cap.allocated;
        if (amount > remaining) throw bad(BUDGET, 'spend capability remaining budget is insufficient');
        const token = randomBytes(18).toString('base64url');
        const op: SpendOperationState = {
          amount, state: 'reserved', tokenDigest: hash(token),
          createdAt: new Date(clock()).toISOString(), committedAt: null,
        };
        const nextBucket: Record<string, SpendOperationState> = { ...bucket };
        setOwn(nextBucket, operationKey, op);
        setOwn(state.operations, id, nextBucket);
        setOwn(state.capabilities, id, { ...cap, reserved: cap.reserved + amount });
        reservation = Object.freeze({ capabilityId: id, operationKey, amount, token, remaining: remaining - amount });
        return state;
      });
      return reservation as unknown as SpendReservation;
    },

    commit(input: SpendCommitInput): SpendOperationView {
      const fields = recordOf(input, 'spend commit input must be an object');
      const id = capabilityIdOf(fields.capabilityId);
      const operationKey = operationKeyOf(fields.operationKey);
      const token = tokenOf(fields.token);
      const outcome = outcomeOf(fields.outcome);
      let view: SpendOperationView | null = null;
      store.update((current) => {
        const state = copyOf(current);
        const cap = ownOf(state.capabilities, id);
        const bucket = ownOf(state.operations, id);
        const op = cap === undefined || bucket === undefined ? undefined : ownOf(bucket, operationKey);
        if (cap === undefined || op === undefined) throw bad(MISMATCH, 'spend operation is not reserved');
        if (op.state !== 'reserved') throw bad(REPLAY, 'spend operation is already terminal');
        if (op.tokenDigest !== hash(token)) {
          throw bad(FORGED, 'reservation token does not own this operation');
        }
        const charged = outcome !== 'not-entered';
        const nextCap: SpendCapabilityState = {
          ...cap,
          reserved: cap.reserved - op.amount,
          consumed: charged ? cap.consumed + op.amount : cap.consumed,
        };
        const nextOp: SpendOperationState = {
          ...op, state: outcome, committedAt: new Date(clock()).toISOString(),
        };
        setOwn(state.capabilities, id, nextCap);
        const nextBucket: Record<string, SpendOperationState> = { ...bucket };
        setOwn(nextBucket, operationKey, nextOp);
        setOwn(state.operations, id, nextBucket);
        view = operationView(id, operationKey, nextOp);
        return state;
      });
      return view as unknown as SpendOperationView;
    },

    reconcile(input: SpendReconcileInput): SpendOperationView {
      const fields = recordOf(input, 'spend reconcile input must be an object');
      const id = capabilityIdOf(fields.capabilityId);
      const operationKey = operationKeyOf(fields.operationKey);
      const outcome = outcomeOf(fields.outcome);
      let view: SpendOperationView | null = null;
      store.update((current) => {
        const state = copyOf(current);
        const cap = ownOf(state.capabilities, id);
        const bucket = ownOf(state.operations, id);
        const op = cap === undefined || bucket === undefined ? undefined : ownOf(bucket, operationKey);
        if (cap === undefined || op === undefined) throw bad(MISMATCH, 'spend operation is not registered');
        if (op.state === outcome) {
          view = operationView(id, operationKey, op);
          return state;
        }
        let nextCap: SpendCapabilityState;
        let nextState: SpendOperationStatus;
        if (op.state === 'reserved') {
          const charged = outcome !== 'not-entered';
          nextCap = {
            ...cap,
            reserved: cap.reserved - op.amount,
            consumed: charged ? cap.consumed + op.amount : cap.consumed,
          };
          nextState = outcome;
        } else if (op.state === 'indeterminate') {
          if (outcome === 'executed') {
            nextCap = cap;
          } else {
            nextCap = { ...cap, consumed: cap.consumed - op.amount };
          }
          nextState = outcome;
        } else {
          throw bad(REPLAY, 'spend operation is already terminal with a different outcome');
        }
        const nextOp: SpendOperationState = {
          ...op, state: nextState, committedAt: new Date(clock()).toISOString(),
        };
        setOwn(state.capabilities, id, nextCap);
        const nextBucket: Record<string, SpendOperationState> = { ...bucket };
        setOwn(nextBucket, operationKey, nextOp);
        setOwn(state.operations, id, nextBucket);
        view = operationView(id, operationKey, nextOp);
        return state;
      });
      return view as unknown as SpendOperationView;
    },

    capability(capabilityId: string): SpendCapabilityView | null {
      const id = capabilityIdOf(capabilityId);
      const cap = ownOf(store.read().capabilities, id);
      return cap === undefined ? null : capabilityView(id, cap);
    },

    operation(capabilityId: string, operationKey: string): SpendOperationView | null {
      const id = capabilityIdOf(capabilityId);
      const key = operationKeyOf(operationKey);
      const bucket = ownOf(store.read().operations, id);
      const op = bucket === undefined ? undefined : ownOf(bucket, key);
      return op === undefined ? null : operationView(id, key, op);
    },

    state(): SpendLedgerState {
      return JSON.parse(JSON.stringify(store.read())) as SpendLedgerState;
    },

    digest(): string {
      return hash(store.read());
    },
  });
}
