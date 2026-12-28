// Atomic permit consumption coupled to bounded budget reservation.
//
// A signed permit bounds one call shape, while a bounded budget capability
// bounds a shared spend total. Spending a permit for budgeted work must do
// both or neither: burning a permit whose budget reservation was refused would
// silently destroy authority, and reserving budget for a replayed permit would
// leak capacity. This gate keeps the permit ledger and the spend ledger inside
// one validated state document and performs both state transitions inside a
// single store update, so a failure in either half leaves the other untouched.
//
// The signed receipt's `revocationMode` is bound to the capability it may
// charge, the receipt's `operationKey` is bound to the spend operation key,
// and an unbound receipt falls back to its own receipt id as the operation key
// so a single-use permit is also single-spend by construction.

import { createFileStateStore } from './file-state.js';
import type { FileStateStore } from './file-state.js';
import { SandboxError } from './errors.js';
import { hash } from './hash.js';
import {
  PERMIT_ERRORS, permitOperationKeyOf,
  createPermitLedger, createPermitVerifier, validatePermitLedgerState,
  type PermitDemand, type PermitLedger, type PermitLedgerState, type PermitRevocationMode,
  type VerifiedPermit,
} from './permit-receipt.js';
import {
  FILE_SPEND_LEDGER_DEFAULTS, SPEND_LEDGER_SCHEMA_VERSION,
  createSpendLedger, validateSpendLedgerState,
  type SpendCapabilityView, type SpendCommitInput, type SpendLedger, type SpendLedgerState,
  type SpendOperationView, type SpendReconcileInput, type SpendRegisterInput,
  type SpendReservation, type SpendRevokeInput,
} from './spend-ledger.js';

export const PERMIT_BUDGET_SCHEMA_VERSION = 1;

export interface PermitBudgetState {
  schemaVersion: typeof PERMIT_BUDGET_SCHEMA_VERSION;
  permits: PermitLedgerState;
  spend: SpendLedgerState;
}

export interface PermitBudgetStore {
  read(): PermitBudgetState;
  update(mutator: (state: PermitBudgetState) => PermitBudgetState): PermitBudgetState;
}

export interface FilePermitBudgetStoreOptions {
  path: string;
  lockFile?: string;
  lockStaleMs?: number;
  lockTimeoutMs?: number;
  now?: () => number;
}

export interface PermitBudgetGateOptions {
  trustedKeys: Record<string, string>;
  holderKeys?: Record<string, string>;
  requireHolderProof?: boolean;
  proofMaxAgeMs?: number;
  maxDepth?: number;
  store?: PermitBudgetStore;
  now?: () => number;
  maxEntries?: number;
  maxCapabilities?: number;
  maxOperations?: number;
}

export interface PermitBudgetChargeInput {
  chain: unknown;
  demand: PermitDemand;
  epoch?: string;
  proof?: unknown;
  capabilityId: string;
  amount: number;
}

export interface PermitBudgetCharge {
  readonly permit: {
    readonly leafId: string;
    readonly issuer: string;
    readonly expiresAt: string;
    readonly revocationMode: PermitRevocationMode;
    readonly operationKey: string;
    readonly remaining: number;
    readonly tombstonedIds: readonly string[];
    readonly holderProofDigest?: string;
  };
  readonly reservation: SpendReservation;
}

export interface PermitBudgetGate {
  verify(input: PermitBudgetChargeInput): VerifiedPermit;
  charge(input: PermitBudgetChargeInput): PermitBudgetCharge;
  registerCapability(input: SpendRegisterInput): SpendCapabilityView;
  revokeCapability(input: SpendRevokeInput): SpendCapabilityView;
  commit(input: SpendCommitInput): SpendOperationView;
  reconcile(input: SpendReconcileInput): SpendOperationView;
  capability(capabilityId: string): SpendCapabilityView | null;
  operation(capabilityId: string, operationKey: string): SpendOperationView | null;
  isPermitTombstoned(permitId: string): boolean;
  digest(): string;
}

const MALFORMED = PERMIT_ERRORS.MALFORMED;
const MISMATCH = PERMIT_ERRORS.MISMATCH;

const bad = (code: string, message: string): SandboxError => new SandboxError(code, message);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function recordOf(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) throw bad(MALFORMED, message);
  return value;
}

const emptyState = (): PermitBudgetState => ({
  schemaVersion: PERMIT_BUDGET_SCHEMA_VERSION,
  permits: { schemaVersion: 1, uses: {}, tombstones: {} } as PermitLedgerState,
  spend: { schemaVersion: SPEND_LEDGER_SCHEMA_VERSION, capabilities: {}, operations: {} },
});

/** Validate a combined permit-budget document through both ledger validators. */
export function validatePermitBudgetState(value: unknown): PermitBudgetState {
  if (!isRecord(value) || value.schemaVersion !== PERMIT_BUDGET_SCHEMA_VERSION) {
    throw bad(MALFORMED, 'invalid permit budget state');
  }
  const permits = validatePermitLedgerState(value.permits);
  const spend = validateSpendLedgerState(value.spend);
  return { schemaVersion: PERMIT_BUDGET_SCHEMA_VERSION, permits, spend };
}

export function createMemoryPermitBudgetStore(
  initial: unknown = emptyState(),
): PermitBudgetStore {
  let state = structuredClone(validatePermitBudgetState(initial));
  return {
    read(): PermitBudgetState {
      return structuredClone(state);
    },
    update(mutator: (state: PermitBudgetState) => PermitBudgetState): PermitBudgetState {
      const next = validatePermitBudgetState(mutator(structuredClone(state)));
      state = structuredClone(next);
      return structuredClone(state);
    },
  };
}

export function createFilePermitBudgetStore(options: FilePermitBudgetStoreOptions): PermitBudgetStore {
  const store: FileStateStore<PermitBudgetState> = createFileStateStore(options, {
    label: 'permit budget',
    lockStaleMs: FILE_SPEND_LEDGER_DEFAULTS.lockStaleMs,
    lockTimeoutMs: FILE_SPEND_LEDGER_DEFAULTS.lockTimeoutMs,
    empty: emptyState,
    validate: (value) => validatePermitBudgetState(value),
  });
  return store;
}

export function createPermitBudgetGate(options: PermitBudgetGateOptions): PermitBudgetGate {
  const record = recordOf(options, 'permit budget gate options must be an object');
  const verifier = createPermitVerifier({
    trustedKeys: record.trustedKeys as Record<string, string>,
    ...(record.holderKeys === undefined ? {} : { holderKeys: record.holderKeys as Record<string, string> }),
    ...(record.requireHolderProof === undefined ? {} : { requireHolderProof: record.requireHolderProof as boolean }),
    ...(record.proofMaxAgeMs === undefined ? {} : { proofMaxAgeMs: record.proofMaxAgeMs as number }),
    ...(record.maxDepth === undefined ? {} : { maxDepth: record.maxDepth as number }),
    ...(record.now === undefined ? {} : { now: record.now as () => number }),
  });
  const rawStore = record.store === undefined ? createMemoryPermitBudgetStore() : record.store;
  if (!isRecord(rawStore) || typeof rawStore.read !== 'function' || typeof rawStore.update !== 'function') {
    throw bad(MALFORMED, 'permit budget store must expose read and update');
  }
  const store = rawStore as unknown as PermitBudgetStore;
  const now = record.now === undefined ? {} : { now: record.now as () => number };

  // One shared transaction slot: both scoped adapters read and write the same
  // combined draft while a gate operation is open, and the outer store update
  // persists the draft only when both transitions succeed.
  let transaction: PermitBudgetState | null = null;
  const permitStore = {
    read(): PermitLedgerState {
      const state = transaction ?? store.read();
      return structuredClone(state.permits);
    },
    update(mutator: (state: PermitLedgerState) => PermitLedgerState): PermitLedgerState {
      const state = transaction as PermitBudgetState;
      const next = validatePermitLedgerState(mutator(structuredClone(state.permits)));
      transaction = { ...state, permits: next };
      return structuredClone(next);
    },
  };
  const spendStore = {
    read(): SpendLedgerState {
      const state = transaction ?? store.read();
      return structuredClone(state.spend);
    },
    update(mutator: (state: SpendLedgerState) => SpendLedgerState): SpendLedgerState {
      const state = transaction as PermitBudgetState;
      const next = validateSpendLedgerState(mutator(structuredClone(state.spend)));
      transaction = { ...state, spend: next };
      return structuredClone(next);
    },
  };
  const permitLedger: PermitLedger = createPermitLedger({
    store: permitStore,
    ...now,
    ...(record.maxEntries === undefined ? {} : { maxEntries: record.maxEntries as number }),
  });
  const spendLedger: SpendLedger = createSpendLedger({
    store: spendStore,
    ...now,
    ...(record.maxCapabilities === undefined ? {} : { maxCapabilities: record.maxCapabilities as number }),
    ...(record.maxOperations === undefined ? {} : { maxOperations: record.maxOperations as number }),
  });

  const transact = <T>(action: () => T): T => {
    let result: T | undefined;
    store.update((state) => {
      transaction = state;
      try {
        result = action();
        return transaction;
      } finally {
        transaction = null;
      }
    });
    return result as T;
  };

  const verifyInput = (input: PermitBudgetChargeInput): VerifiedPermit => {
    const fields = recordOf(input, 'permit budget charge input must be an object');
    const demand = recordOf(fields.demand, 'permit budget charge demand must be an object');
    return fields.epoch === undefined
      ? verifier.verify(fields.chain, demand as unknown as PermitDemand, undefined, fields.proof)
      : verifier.verify(fields.chain, demand as unknown as PermitDemand, fields.epoch as string, fields.proof);
  };

  return Object.freeze({
    verify(input: PermitBudgetChargeInput): VerifiedPermit {
      return verifyInput(input);
    },
    charge(input: PermitBudgetChargeInput): PermitBudgetCharge {
      const fields = recordOf(input, 'permit budget charge input must be an object');
      const demand = recordOf(fields.demand, 'permit budget charge demand must be an object');
      const verified: VerifiedPermit = verifyInput(input);
      const demandKey = permitOperationKeyOf(demand.operationKey);
      const operationKey = demandKey ?? verified.leaf.id;
      return transact(() => {
        const capability = spendLedger.capability(fields.capabilityId as string);
        if (capability === null) throw bad(MISMATCH, 'spend capability is not registered');
        if (capability.revocationMode !== verified.revocationMode) {
          throw bad(MISMATCH, 'spend capability revocationMode does not match the permit');
        }
        const consumed = permitLedger.consume(verified);
        const reservation = spendLedger.reserve({
          capabilityId: capability.capabilityId,
          operationKey,
          amount: fields.amount as number,
        });
        const permit = {
          leafId: verified.leaf.id,
          issuer: verified.leaf.issuer,
          expiresAt: verified.leaf.expiresAt,
          revocationMode: verified.revocationMode,
          operationKey,
          remaining: consumed.remaining,
          tombstonedIds: consumed.tombstonedIds,
          ...(verified.holderProofDigest === undefined ? {} : { holderProofDigest: verified.holderProofDigest }),
        };
        return Object.freeze({ permit: Object.freeze(permit), reservation });
      });
    },
    registerCapability(input: SpendRegisterInput): SpendCapabilityView {
      return transact(() => spendLedger.register(input));
    },
    revokeCapability(input: SpendRevokeInput): SpendCapabilityView {
      return transact(() => spendLedger.revoke(input));
    },
    commit(input: SpendCommitInput): SpendOperationView {
      return transact(() => spendLedger.commit(input));
    },
    reconcile(input: SpendReconcileInput): SpendOperationView {
      return transact(() => spendLedger.reconcile(input));
    },
    capability(capabilityId: string): SpendCapabilityView | null {
      return spendLedger.capability(capabilityId);
    },
    operation(capabilityId: string, operationKey: string): SpendOperationView | null {
      return spendLedger.operation(capabilityId, operationKey);
    },
    isPermitTombstoned(permitId: string): boolean {
      return permitLedger.isTombstoned(permitId);
    },
    digest(): string {
      return hash(store.read());
    },
  });
}
