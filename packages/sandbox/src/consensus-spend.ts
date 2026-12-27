// Consensus-ordered spend ledger over an injected decision log.
//
// A local file lock serialises writers on one machine. A cluster needs one
// answer for every replica: two members that each read the same remaining
// budget and each reserve it have both succeeded locally and overspent the
// capability globally. The injected log orders decisions at a replicated log
// position instead, so this ledger reads the current state through the log,
// computes the next state with the same spend-ledger rules, and writes it with
// compare-and-set. A lost compare is retried from the winner's state; an
// exhausted attempt budget is a named refusal, never a silent overwrite.

import { SandboxError } from './errors.js';
import { hash } from './hash.js';
import { PERMIT_ERRORS } from './permit-receipt.js';
import {
  SPEND_LEDGER_DEFAULTS, SPEND_LEDGER_SCHEMA_VERSION,
  createMemorySpendLedgerStore, createSpendLedger, validateSpendLedgerState,
} from './spend-ledger.js';
import type {
  SpendCapabilityView, SpendCommitInput, SpendLedger, SpendLedgerState, SpendLedgerStore,
  SpendOperationView, SpendReconcileInput, SpendRegisterInput, SpendReserveInput, SpendReservation,
  SpendRevokeInput,
} from './spend-ledger.js';

export const CONSENSUS_SPEND_DEFAULTS = Object.freeze({
  key: 'operon.sandbox.consensus-spend/v1',
  maxAttempts: 8,
});

export const CONSENSUS_SPEND_MAX_ATTEMPTS = 64;

export const CONSENSUS_SPEND_ERRORS = Object.freeze({
  CONTENDED: 'E_SANDBOX_CONSENSUS_CONTENDED',
});

/** The answer a decision log returns for one compare-and-set. */
export interface ConsensusDecisionOutcome<T> {
  readonly applied: boolean;
  readonly value: T | undefined;
  readonly attempts: number;
}

/**
 * The ordering port a cluster host supplies: `read` observes through the log
 * and `compareAndSet` orders a new value only against the observed one. The
 * shape matches `@agentix-e/db-cluster`'s `RaftDecisionLog`, so a host can pass
 * that adapter directly without this package depending on the consensus stack.
 */
export interface ConsensusDecisionLog {
  read<T>(key: string): Promise<T | undefined>;
  compareAndSet<T>(
    key: string, expect: T | undefined, next: T,
  ): Promise<ConsensusDecisionOutcome<T>>;
}

export interface ConsensusSpendLedgerOptions {
  log: ConsensusDecisionLog;
  key?: string;
  maxAttempts?: number;
  now?: () => number;
  maxCapabilities?: number;
  maxOperations?: number;
}

export interface ConsensusSpendLedger {
  register(input: SpendRegisterInput): Promise<SpendCapabilityView>;
  revoke(input: SpendRevokeInput): Promise<SpendCapabilityView>;
  reserve(input: SpendReserveInput): Promise<SpendReservation>;
  commit(input: SpendCommitInput): Promise<SpendOperationView>;
  reconcile(input: SpendReconcileInput): Promise<SpendOperationView>;
  capability(capabilityId: string): Promise<SpendCapabilityView | null>;
  operation(capabilityId: string, operationKey: string): Promise<SpendOperationView | null>;
  state(): Promise<SpendLedgerState>;
  digest(): Promise<string>;
}

const MALFORMED = PERMIT_ERRORS.MALFORMED;
const MAX_KEY_LENGTH = 256;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string): SandboxError =>
  new SandboxError(MALFORMED, message);

function integerOption(value: unknown, fallback: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw bad(`consensus spend ${name} must be an integer between 1 and ${max}`);
  }
  return value;
}

function keyOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_KEY_LENGTH) {
    throw bad('consensus spend key must be a non-empty string of at most 256 characters');
  }
  return value;
}

function logOf(value: unknown): ConsensusDecisionLog {
  if (!isRecord(value) || typeof value.read !== 'function' || typeof value.compareAndSet !== 'function') {
    throw bad('consensus spend log must expose read and compareAndSet');
  }
  return value as unknown as ConsensusDecisionLog;
}

const emptyState = (): SpendLedgerState => ({
  schemaVersion: SPEND_LEDGER_SCHEMA_VERSION, capabilities: {}, operations: {},
});

/**
 * Create a spend ledger whose state document lives behind `log`.
 *
 * Every mutation is a pure transition over the state the log currently holds:
 * the shared spend-ledger implementation validates the transition, and a
 * compare-and-set orders it. A refused compare discards both the transition
 * and its return value and replays the operation against the winner, so a
 * caller never observes a reservation token that lost its position.
 */
export function createConsensusSpendLedger(options: ConsensusSpendLedgerOptions): ConsensusSpendLedger {
  if (!isRecord(options)) throw bad('consensus spend options must be an object');
  const log = logOf(options.log);
  const key = keyOf(options.key === undefined ? CONSENSUS_SPEND_DEFAULTS.key : options.key);
  const maxAttempts = integerOption(
    options.maxAttempts, CONSENSUS_SPEND_DEFAULTS.maxAttempts, CONSENSUS_SPEND_MAX_ATTEMPTS, 'maxAttempts',
  );
  if (options.now !== undefined && typeof options.now !== 'function') {
    throw bad('consensus spend now must be a function');
  }
  const maxCapabilities = integerOption(
    options.maxCapabilities, SPEND_LEDGER_DEFAULTS.maxCapabilities, 1_000_000, 'maxCapabilities',
  );
  const maxOperations = integerOption(
    options.maxOperations, SPEND_LEDGER_DEFAULTS.maxOperations, 1_000_000, 'maxOperations',
  );

  const ledgerOf = (state: SpendLedgerState): { ledger: SpendLedger; store: SpendLedgerStore } => {
    const store = createMemorySpendLedgerStore(state);
    const ledger = createSpendLedger({
      store,
      ...(options.now === undefined ? {} : { now: options.now }),
      maxCapabilities,
      maxOperations,
    });
    return { ledger, store };
  };

  const current = async (): Promise<{ raw: unknown; state: SpendLedgerState }> => {
    const raw = await log.read<unknown>(key);
    return { raw, state: raw === undefined ? emptyState() : validateSpendLedgerState(raw) };
  };

  const transact = async <T>(action: (ledger: SpendLedger) => T): Promise<T> => {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const { raw, state } = await current();
      const { ledger, store } = ledgerOf(state);
      const result = action(ledger);
      const next = store.read();
      // A repeated registration or revocation changes nothing; ordering a
      // no-op write would turn an idempotent retry into a contended decision.
      if (hash(next) === hash(state)) return result;
      const outcome = await log.compareAndSet<unknown>(key, raw, next);
      if (outcome.applied) return result;
    }
    throw new SandboxError(
      CONSENSUS_SPEND_ERRORS.CONTENDED,
      `spend decision was not ordered after ${maxAttempts} attempts`,
      { key, maxAttempts },
    );
  };

  const observe = async <T>(action: (ledger: SpendLedger) => T): Promise<T> => {
    const { state } = await current();
    return action(ledgerOf(state).ledger);
  };

  return Object.freeze({
    register(input: SpendRegisterInput): Promise<SpendCapabilityView> {
      return transact((ledger) => ledger.register(input));
    },
    revoke(input: SpendRevokeInput): Promise<SpendCapabilityView> {
      return transact((ledger) => ledger.revoke(input));
    },
    reserve(input: SpendReserveInput): Promise<SpendReservation> {
      return transact((ledger) => ledger.reserve(input));
    },
    commit(input: SpendCommitInput): Promise<SpendOperationView> {
      return transact((ledger) => ledger.commit(input));
    },
    reconcile(input: SpendReconcileInput): Promise<SpendOperationView> {
      return transact((ledger) => ledger.reconcile(input));
    },
    capability(capabilityId: string): Promise<SpendCapabilityView | null> {
      return observe((ledger) => ledger.capability(capabilityId));
    },
    operation(capabilityId: string, operationKey: string): Promise<SpendOperationView | null> {
      return observe((ledger) => ledger.operation(capabilityId, operationKey));
    },
    state(): Promise<SpendLedgerState> {
      return current().then(({ state }) => state);
    },
    digest(): Promise<string> {
      return current().then(({ state }) => hash(state));
    },
  });
}
