// Ordered decisions over @agentix-e/db-cluster's replicated decision log.
//
// A budget is a decision, not a row: two replicas that each read zero and each
// write sixty have stored one row and authorised a hundred and twenty. The
// db-cluster decision layer makes the comparison a position in the log; this
// module is the host-facing wiring that builds the register and the client
// log together, so an apply path can never feed one register while clients
// read another. The returned log is structural — it exposes `read` and
// `compareAndSet<unknown>` — which is the seam a sandbox consensus ledger
// consumes without either package importing the other.

import {
  ClusterError as RaftClusterError, ClusterErrorCode,
  DecisionRegister, RaftDecisionLog, withDecisions,
} from '@agentix-e/db-cluster';
import type {
  DecisionEntryView, DecisionRegisterState, DecisionReplicationPort, DecisionReplica,
  IShardReplica,
} from '@agentix-e/db-cluster';
import { ClusterError, CLUSTER_ERRORS } from './errors.js';

const MAX_DECISION_TIMEOUT_MS = 3_600_000;

export interface ClusterDecisionOutcome<T> {
  readonly applied: boolean;
  readonly value: T | undefined;
  readonly attempts: number;
}

export interface ClusterDecisionLogOptions {
  /** The consensus port that submits decisions to the replicated log. */
  port: DecisionReplicationPort;
  /** How long one decision waits for its committed entry to be applied here. */
  timeoutMs?: number;
}

export interface ClusterDecisionLog {
  readonly register: DecisionRegister;
  read<T>(key: string): Promise<T | undefined>;
  compareAndSet<T>(
    key: string, expect: T | undefined, next: T,
  ): Promise<ClusterDecisionOutcome<T>>;
  /** Offer a committed entry to the register; true when it was a decision. */
  absorb(entry: DecisionEntryView): boolean;
  /** Offer a proposed proposal payload whose envelope wraps a decision. */
  absorbProposed(proposed: string, index: number): boolean;
  state(): DecisionRegisterState;
}

export interface ClusterDecisionReplicaOptions extends ClusterDecisionLogOptions {
  /** The engine-backed replica that receives everything which is not a decision. */
  replica: IShardReplica;
}

export interface ClusterDecisionReplica {
  readonly replica: DecisionReplica;
  readonly log: ClusterDecisionLog;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const configError = (message: string): ClusterError =>
  new ClusterError(CLUSTER_ERRORS.CONFIG, message);

// db-cluster reports Raft failures with numeric gRPC-style codes, while the
// cluster transport maps only named string codes onto RFC 9457 problems; an
// untranslated numeric code collapses into a non-retryable 500
// E_CLUSTER_INTERNAL. Translate at this seam: lost leadership becomes
// E_NOT_ORDERED (409, retry at the leader) and every other consensus failure
// becomes E_DECISION_UNAVAILABLE (503, retryable). Refusals that already carry
// a domain code (DecisionNotOrderedByMemberError, DecisionTimeoutError) pass
// through untouched.
function decisionFailure(error: unknown): unknown {
  if (!(error instanceof RaftClusterError)) return error;
  const code = error.code === ClusterErrorCode.NOT_LEADER
    ? 'E_NOT_ORDERED'
    : 'E_DECISION_UNAVAILABLE';
  return new ClusterError(code, error.message, { cause: error.code });
}

const REPLICA_METHODS = Object.freeze([
  'apply', 'getAppliedIndex', 'lastAppliedIndex', 'shardId', 'snapshot', 'restore', 'dataSize',
] as const);

function portOf(value: unknown): DecisionReplicationPort {
  if (!isRecord(value)) throw configError('decision port must be an object');
  for (const method of ['proposeAt', 'waitForApplied', 'isLeader', 'leaderId'] as const) {
    if (typeof value[method] !== 'function') {
      throw configError(`decision port must expose ${method}()`);
    }
  }
  if (value.readBarrier !== undefined && typeof value.readBarrier !== 'function') {
    throw configError('decision port readBarrier must be a function when present');
  }
  return value as unknown as DecisionReplicationPort;
}

function timeoutOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1
    || value > MAX_DECISION_TIMEOUT_MS) {
    throw configError(`decision timeoutMs must be an integer between 1 and ${MAX_DECISION_TIMEOUT_MS}`);
  }
  return value;
}

function replicaOf(value: unknown): IShardReplica {
  if (!isRecord(value)) throw configError('decision replica must be an object');
  for (const method of REPLICA_METHODS) {
    if (typeof value[method] !== 'function') {
      throw configError(`decision replica must expose ${method}()`);
    }
  }
  return value as unknown as IShardReplica;
}

function logOver(
  port: DecisionReplicationPort, register: DecisionRegister, timeoutMs: number | undefined,
): ClusterDecisionLog {
  const log = new RaftDecisionLog({
    port,
    register,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  return Object.freeze({
    register,
    async read<T>(key: string): Promise<T | undefined> {
      try {
        return await log.read<T>(key);
      } catch (error) {
        throw decisionFailure(error);
      }
    },
    async compareAndSet<T>(
      key: string, expect: T | undefined, next: T,
    ): Promise<ClusterDecisionOutcome<T>> {
      try {
        return await log.compareAndSet<T>(key, expect, next);
      } catch (error) {
        throw decisionFailure(error);
      }
    },
    absorb(entry: DecisionEntryView): boolean {
      return register.absorb(entry);
    },
    absorbProposed(proposed: string, index: number): boolean {
      return register.absorbProposed(proposed, index);
    },
    state(): DecisionRegisterState {
      return register.state();
    },
  });
}

function optionsOf(options: unknown): { port: DecisionReplicationPort; timeoutMs: number | undefined } {
  if (!isRecord(options)) throw configError('decision log options must be an object');
  return { port: portOf(options.port), timeoutMs: timeoutOf(options.timeoutMs) };
}

/**
 * Build a decision register and its client log as one unit.
 *
 * Hosts whose apply loop is not an `IShardReplica` feed committed entries
 * through `absorb` (decoded) or `absorbProposed` (raw proposal envelope) and
 * propose through the client half. Both refer to the same register, which is
 * the invariant that makes the outcome observable at the position it was
 * ordered at.
 */
export function createClusterDecisionLog(options: ClusterDecisionLogOptions): ClusterDecisionLog {
  const { port, timeoutMs } = optionsOf(options);
  return logOver(port, new DecisionRegister(), timeoutMs);
}

/**
 * Wrap a shard replica so decisions are consumed before the engine sees them,
 * and return the client log over the same register.
 *
 * The replica decorator keeps decision entries out of the engine and frames
 * the register into snapshots, so a restored member remembers what was
 * already authorised instead of granting a spent budget a second time.
 */
export function createClusterDecisionReplica(
  options: ClusterDecisionReplicaOptions,
): ClusterDecisionReplica {
  if (!isRecord(options)) throw configError('decision replica options must be an object');
  const { port, timeoutMs } = optionsOf(options);
  const inner = replicaOf(options.replica);
  const { replica, register } = withDecisions(inner);
  return Object.freeze({
    replica,
    log: logOver(port, register, timeoutMs),
  });
}
