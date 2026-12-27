// Cluster HTTP port group over the consensus spend ledger.
//
// The ledger arrives as a structural port so this package stays independent of
// the private sandbox package: the HTTP layer owns the closed request shapes,
// path-parameter binding and the refusal of unsupported queries, and returns the
// ledger's views unchanged in the five-key envelope. Domain refusals from the
// ledger (budget exhaustion, replay, forgery, revocation, consensus contention)
// travel through the existing problem mapping with their codes intact.

import { CLUSTER_ERRORS, ClusterError } from './errors.js';
import type { PortContext, PortHandler } from './types.js';

export const CLUSTER_BUDGET_REVOCATION_MODES = Object.freeze(['direct', 'cascade'] as const);
export const CLUSTER_BUDGET_OUTCOMES = Object.freeze(['executed', 'indeterminate', 'not-entered'] as const);

export type ClusterBudgetRevocationMode = (typeof CLUSTER_BUDGET_REVOCATION_MODES)[number];
export type ClusterBudgetOutcome = (typeof CLUSTER_BUDGET_OUTCOMES)[number];

export interface ClusterBudgetRegisterInput {
  readonly capabilityId: string;
  readonly total: number;
  readonly parentId?: string | null;
  readonly revocationMode?: ClusterBudgetRevocationMode;
}

export interface ClusterBudgetRevokeInput {
  readonly capabilityId: string;
  readonly mode: ClusterBudgetRevocationMode;
}

export interface ClusterBudgetReserveInput {
  readonly capabilityId: string;
  readonly operationKey: string;
  readonly amount: number;
}

export interface ClusterBudgetCommitInput {
  readonly capabilityId: string;
  readonly operationKey: string;
  readonly token: string;
  readonly outcome: ClusterBudgetOutcome;
}

export interface ClusterBudgetReconcileInput {
  readonly capabilityId: string;
  readonly operationKey: string;
  readonly outcome: ClusterBudgetOutcome;
}

/**
 * The structural ledger the port group calls. A consensus-ordered spend
 * ledger satisfies it directly; every method may answer a promise or a value
 * because the cluster pipeline awaits the handler either way.
 */
export interface ClusterBudgetLedger {
  register(input: ClusterBudgetRegisterInput): unknown;
  revoke(input: ClusterBudgetRevokeInput): unknown;
  reserve(input: ClusterBudgetReserveInput): unknown;
  commit(input: ClusterBudgetCommitInput): unknown;
  reconcile(input: ClusterBudgetReconcileInput): unknown;
  capability(capabilityId: string): unknown;
  operation(capabilityId: string, operationKey: string): unknown;
  state(): unknown;
  digest(): unknown;
}

export interface ClusterBudgetPortsOptions {
  readonly ledger: ClusterBudgetLedger;
}

export interface ClusterBudgetPorts {
  readonly budgets: Readonly<Record<
    'register' | 'capability' | 'revoke' | 'reserve' | 'operation' | 'commit' | 'reconcile' | 'state' | 'digest',
    PortHandler
  >>;
  readonly [group: string]: Readonly<Record<string, PortHandler>>;
}

const LEDGER_METHODS = Object.freeze([
  'register', 'revoke', 'reserve', 'commit', 'reconcile', 'capability', 'operation', 'state', 'digest',
] as const);

const BODY_KEYS = Object.freeze({
  register: Object.freeze(['capabilityId', 'total', 'parentId', 'revocationMode'] as const),
  revoke: Object.freeze(['mode'] as const),
  reserve: Object.freeze(['operationKey', 'amount'] as const),
  commit: Object.freeze(['token', 'outcome'] as const),
  reconcile: Object.freeze(['outcome'] as const),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const bad = (message: string, details: Record<string, unknown> = {}): ClusterError =>
  new ClusterError(CLUSTER_ERRORS.BUDGET_INPUT, message, details);

const config = (message: string): ClusterError =>
  new ClusterError(CLUSTER_ERRORS.CONFIG, message);

function ledgerOf(value: unknown): ClusterBudgetLedger {
  if (!isRecord(value)) throw config('budget ledger must be an object');
  for (const method of LEDGER_METHODS) {
    if (typeof value[method] !== 'function') {
      throw config(`budget ledger must expose ${method}()`);
    }
  }
  return value as unknown as ClusterBudgetLedger;
}

function requireNoQuery(context: PortContext): void {
  const keys = Object.keys(context.query);
  if (keys.length > 0) {
    throw bad('budget routes accept no query parameters', { keys: Object.freeze(keys) });
  }
}

function bodyOf(
  context: PortContext, allowed: readonly string[], required: readonly string[],
): Record<string, unknown> {
  const body: unknown = context.body;
  if (!isRecord(body)) throw bad('budget request body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw bad(`budget request body carries unknown field ${key}`, { field: key });
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(body, key)) {
      throw bad(`budget request body needs ${key}`, { field: key });
    }
  }
  return body;
}

function paramOf(context: PortContext, name: string): string {
  const value: unknown = context.params[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw bad(`budget route needs a non-empty ${name}`);
  }
  return value;
}

function stringOf(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') throw bad(`${key} must be a string`, { field: key });
  return value;
}

function numberOf(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw bad(`${key} must be a finite number`, { field: key });
  }
  return value;
}

function oneOf<T extends string>(
  value: unknown, allowed: readonly T[], label: string,
): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw bad(`${label} must be one of ${allowed.join('/')}`);
  }
  return value as T;
}

function optionalParentId(record: Record<string, unknown>): string | null | undefined {
  if (record.parentId === undefined) return undefined;
  const value: unknown = record.parentId;
  if (value !== null && typeof value !== 'string') {
    throw bad('parentId must be a string or null', { field: 'parentId' });
  }
  return value;
}

function optionalRevocationMode(
  record: Record<string, unknown>,
): ClusterBudgetRevocationMode | undefined {
  if (record.revocationMode === undefined) return undefined;
  return oneOf(record.revocationMode, CLUSTER_BUDGET_REVOCATION_MODES, 'revocationMode');
}

/**
 * Build the `budgets` port group and validate the injected ledger once, at
 * assembly time, so a missing method is a configuration refusal rather than a
 * request-time 500.
 */
export function createClusterBudgetPorts(options: ClusterBudgetPortsOptions): ClusterBudgetPorts {
  if (!isRecord(options)) throw config('cluster budget ports options must be an object');
  for (const key of Object.keys(options)) {
    if (key !== 'ledger') throw config(`cluster budget ports do not accept ${key}`);
  }
  const ledger = ledgerOf(options.ledger);

  const register: PortHandler = (context) => {
    requireNoQuery(context);
    const body = bodyOf(context, BODY_KEYS.register, ['capabilityId', 'total']);
    const parentId = optionalParentId(body);
    const revocationMode = optionalRevocationMode(body);
    return ledger.register({
      capabilityId: stringOf(body, 'capabilityId'),
      total: numberOf(body, 'total'),
      ...(parentId === undefined ? {} : { parentId }),
      ...(revocationMode === undefined ? {} : { revocationMode }),
    });
  };

  const revoke: PortHandler = (context) => {
    requireNoQuery(context);
    const body = bodyOf(context, BODY_KEYS.revoke, ['mode']);
    return ledger.revoke({
      capabilityId: paramOf(context, 'capabilityId'),
      mode: oneOf(body.mode, CLUSTER_BUDGET_REVOCATION_MODES, 'mode'),
    });
  };

  const reserve: PortHandler = (context) => {
    requireNoQuery(context);
    const body = bodyOf(context, BODY_KEYS.reserve, ['operationKey', 'amount']);
    return ledger.reserve({
      capabilityId: paramOf(context, 'capabilityId'),
      operationKey: stringOf(body, 'operationKey'),
      amount: numberOf(body, 'amount'),
    });
  };

  const commit: PortHandler = (context) => {
    requireNoQuery(context);
    const body = bodyOf(context, BODY_KEYS.commit, ['token', 'outcome']);
    return ledger.commit({
      capabilityId: paramOf(context, 'capabilityId'),
      operationKey: paramOf(context, 'operationKey'),
      token: stringOf(body, 'token'),
      outcome: oneOf(body.outcome, CLUSTER_BUDGET_OUTCOMES, 'outcome'),
    });
  };

  const reconcile: PortHandler = (context) => {
    requireNoQuery(context);
    const body = bodyOf(context, BODY_KEYS.reconcile, ['outcome']);
    return ledger.reconcile({
      capabilityId: paramOf(context, 'capabilityId'),
      operationKey: paramOf(context, 'operationKey'),
      outcome: oneOf(body.outcome, CLUSTER_BUDGET_OUTCOMES, 'outcome'),
    });
  };

  const budgets = Object.freeze({
    register,
    capability: (context: PortContext) => {
      requireNoQuery(context);
      return ledger.capability(paramOf(context, 'capabilityId'));
    },
    revoke,
    reserve,
    operation: (context: PortContext) => {
      requireNoQuery(context);
      return ledger.operation(paramOf(context, 'capabilityId'), paramOf(context, 'operationKey'));
    },
    commit,
    reconcile,
    state: (context: PortContext) => {
      requireNoQuery(context);
      return ledger.state();
    },
    digest: (context: PortContext) => {
      requireNoQuery(context);
      return ledger.digest();
    },
  });
  return Object.freeze({ budgets });
}
