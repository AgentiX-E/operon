// Gateway-side pool of remote agent delegate workers.
//
// One remote delegate port forwards every leaf to a single host process. A
// pool spreads the same leaves over several workers, each with its own
// endpoint and TLS material, and picks a worker per request with one of two
// deterministic policies:
//
//   - round-robin: rotate through the worker list, so long runs balance by
//     request count without any coordination;
//   - least-inflight: pick the worker with the fewest unacknowledged
//     requests (ties broken in round-robin order), so a slow worker receives
//     fewer leaves while a fast one keeps working.
//
// A transport failure (connection refused, timeout, truncated body) fails
// over to the next untried worker up to `maxAttempts`; a host refusal that
// names a code is returned unchanged, because the authoritative journal has
// already answered and re-asking another worker would only repeat it. Leaf
// idempotency keys (`opId`) make a transport retry safe: a worker that
// already committed the leaf answers with the recorded receipt.

import { DELEGATE_ERRORS, STREAM_ERRORS } from './stream.js';
import type { AgentDelegatePort, AgentDelegateRequest } from './stream.js';
import { createRemoteAgentDelegate } from './remote-delegate.js';
import type { RemoteDelegateTls } from './remote-delegate.js';

export const POOLED_DELEGATE_DEFAULTS = Object.freeze({
  strategy: 'round-robin',
  maxWorkers: 16,
});

export const POOLED_DELEGATE_STRATEGIES = Object.freeze(['round-robin', 'least-inflight'] as const);
export type PooledDelegateStrategy = (typeof POOLED_DELEGATE_STRATEGIES)[number];

export interface PooledDelegateWorker {
  readonly endpoint: string;
  readonly tls?: RemoteDelegateTls | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface PooledDelegateOptions {
  readonly workers: readonly PooledDelegateWorker[];
  readonly strategy?: PooledDelegateStrategy;
  /** Attempts per request, each on an untried worker (default: worker count). */
  readonly maxAttempts?: number;
}

export interface PooledDelegateWorkerStats {
  readonly endpoint: string;
  readonly requests: number;
  readonly failures: number;
  readonly inflight: number;
}

export interface PooledDelegateStats {
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly attempts: number;
  readonly failovers: number;
  readonly workers: readonly PooledDelegateWorkerStats[];
}

export interface PooledAgentDelegate extends AgentDelegatePort {
  stats(): PooledDelegateStats;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const WORKER_KEYS = ['endpoint', 'tls', 'headers', 'timeoutMs', 'maxResponseBytes'] as const;
const OPTION_KEYS = ['workers', 'strategy', 'maxAttempts'] as const;

function configError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: STREAM_ERRORS.CONFIG });
}

interface PooledReceipt {
  readonly ok: boolean;
  readonly code?: string;
}

/**
 * Create a delegate port that balances leaf requests over several remote
 * workers. Options are validated up front and every worker is constructed
 * eagerly, so a malformed endpoint or TLS pair fails at construction with
 * `E_GATEWAY_CONFIG_INVALID` rather than on the first leaf.
 */
export function createPooledAgentDelegate(options: PooledDelegateOptions): PooledAgentDelegate {
  const raw: unknown = options;
  if (!isPlainObject(raw)) throw configError('pooled delegate options must be an object');
  for (const key of Object.keys(raw)) {
    if (!(OPTION_KEYS as readonly string[]).includes(key)) {
      throw configError('pooled delegate options have unknown fields');
    }
  }
  const rawWorkers = raw.workers;
  if (!Array.isArray(rawWorkers) || rawWorkers.length === 0
    || rawWorkers.length > POOLED_DELEGATE_DEFAULTS.maxWorkers) {
    throw configError(`workers must be an array of 1..${POOLED_DELEGATE_DEFAULTS.maxWorkers} endpoints`);
  }
  const workers = rawWorkers.map((worker: unknown): PooledDelegateWorker => {
    if (!isPlainObject(worker)) throw configError('each worker must be an object');
    for (const key of Object.keys(worker)) {
      if (!(WORKER_KEYS as readonly string[]).includes(key)) {
        throw configError('worker has unknown fields');
      }
    }
    return worker as unknown as PooledDelegateWorker;
  });
  const strategy = raw.strategy === undefined ? POOLED_DELEGATE_DEFAULTS.strategy : raw.strategy;
  if (typeof strategy !== 'string' || !(POOLED_DELEGATE_STRATEGIES as readonly string[]).includes(strategy)) {
    throw configError('strategy must be round-robin or least-inflight');
  }
  const maxAttempts = raw.maxAttempts === undefined ? workers.length : raw.maxAttempts;
  if (typeof maxAttempts !== 'number' || !Number.isInteger(maxAttempts)
    || maxAttempts < 1 || maxAttempts > workers.length) {
    throw configError('maxAttempts must be an integer between 1 and the worker count');
  }
  const ports = workers.map((worker) => createRemoteAgentDelegate(worker));

  const cursor = { value: 0 };
  const requests = workers.map(() => 0);
  const failures = workers.map(() => 0);
  const inflight = workers.map(() => 0);
  const totals = { total: 0, succeeded: 0, failed: 0, attempts: 0, failovers: 0 };
  const count = workers.length;

  const pick = (tried: Set<number>): number => {
    let chosen = -1;
    if (strategy === 'least-inflight') {
      let best = Number.POSITIVE_INFINITY;
      for (let step = 0; step < count; step += 1) {
        const index = (cursor.value + step) % count;
        if (tried.has(index)) continue;
        if (inflight[index]! < best) {
          best = inflight[index]!;
          chosen = index;
        }
      }
    } else {
      for (let step = 0; step < count; step += 1) {
        const index = (cursor.value + step) % count;
        if (!tried.has(index)) {
          chosen = index;
          break;
        }
      }
    }
    cursor.value = (chosen + 1) % count;
    return chosen;
  };

  return Object.freeze({
    delegate: async (request: AgentDelegateRequest, sessionId: string): Promise<unknown> => {
      totals.total += 1;
      const tried = new Set<number>();
      let last: unknown = { ok: false, code: DELEGATE_ERRORS.TRANSPORT };
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const index = pick(tried);
        tried.add(index);
        totals.attempts += 1;
        requests[index]! += 1;
        inflight[index]! += 1;
        let result: PooledReceipt;
        try {
          result = await ports[index]!.delegate(request, sessionId) as PooledReceipt;
        } finally {
          inflight[index]! -= 1;
        }
        if (result.ok) {
          totals.succeeded += 1;
          return result;
        }
        if (result.code !== DELEGATE_ERRORS.TRANSPORT) {
          totals.failed += 1;
          return result;
        }
        failures[index]! += 1;
        last = result;
        if (attempt + 1 < maxAttempts) totals.failovers += 1;
      }
      totals.failed += 1;
      return last;
    },
    stats: () => Object.freeze({
      ...totals,
      workers: Object.freeze(workers.map((worker, index) => Object.freeze({
        endpoint: worker.endpoint,
        requests: requests[index]!,
        failures: failures[index]!,
        inflight: inflight[index]!,
      }))),
    }),
  });
}
