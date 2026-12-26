// Cortex-backed content backend for the cluster memory ports.
//
// The cluster keeps request validation, tenant/agent scoping and the
// disclosure projection; this module adapts a session memory — the shape
// `@agentix-e/cortex-memory`'s `CortexSessionProvider` exposes: `ingest` whole
// sessions and `search` returns ranked hits — to `ClusterMemoryBackend`.
//
// Sessions are partitioned per `(tenant, agent)` scope. A host that links one
// session provider per tenant composes with a factory
// `(scope) => new CortexSessionProvider(...)`; a single-tenant host may pass a
// provider value directly, in which case all scopes share that provider. The
// mapping itself lives in `createSessionMemoryBackend` from the shared specs so
// every host maps ingest receipts and hit order identically.

import { createSessionMemoryBackend } from '@agentix-e/operon-specs';
import type { SessionMemoryStore } from '@agentix-e/operon-specs';
import { ClusterError, CLUSTER_ERRORS } from './errors.js';
import { digestOf } from './hash.js';
import type { ClusterMemoryBackend } from './memory.js';

export interface ClusterCortexScope {
  readonly tenant: string | null;
  readonly agentId: string;
}

export type ClusterCortexSessionSource =
  | SessionMemoryStore
  | ((scope: ClusterCortexScope) => SessionMemoryStore);

export interface ClusterCortexMemoryBackendOptions {
  readonly cortex: ClusterCortexSessionSource;
  readonly idPrefix?: string;
  readonly now?: () => number;
}

export const CLUSTER_CORTEX_DEFAULTS = Object.freeze({
  idPrefix: 'cortex',
  maxPrefixChars: 64,
} as const);

const OPTION_KEYS = Object.freeze(['cortex', 'idPrefix', 'now'] as const);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const configError = (message: string): ClusterError => new ClusterError(CLUSTER_ERRORS.CONFIG, message);

function isSessionStore(value: unknown): value is SessionMemoryStore {
  return isPlainObject(value) && typeof value.ingest === 'function' && typeof value.search === 'function';
}

function parseBackendOptions(options: unknown): {
  readonly cortex: ClusterCortexSessionSource;
  readonly idPrefix: string;
  readonly now: () => number;
} {
  if (!isPlainObject(options)) throw configError('cluster cortex memory backend options must be an object');
  const unknown = Object.keys(options).filter((key) => !(OPTION_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) throw configError('cluster cortex memory backend options have unknown fields');
  const cortex = options.cortex;
  const validSource = isSessionStore(cortex) || typeof cortex === 'function';
  if (!validSource) {
    throw configError('cluster cortex memory backend needs a session memory or a factory of one');
  }
  const idPrefix = options.idPrefix ?? CLUSTER_CORTEX_DEFAULTS.idPrefix;
  if (typeof idPrefix !== 'string' || idPrefix.trim().length === 0
    || idPrefix.length > CLUSTER_CORTEX_DEFAULTS.maxPrefixChars) {
    throw configError('cluster cortex memory backend idPrefix must be a non-empty bounded string');
  }
  const now = options.now ?? (() => Date.now());
  if (typeof now !== 'function') throw configError('cluster cortex memory backend now must be a function');
  return {
    cortex: cortex as ClusterCortexSessionSource,
    idPrefix,
    now: now as () => number,
  };
}

/**
 * Adapt a cortex session memory to the cluster memory backend contract.
 *
 * A factory source resolves one session store per `(tenant, agent)` scope,
 * cached for the backend's lifetime; a value source is shared by all scopes.
 * The adapter exposes recall and propose only, so erase answers
 * `E_CLUSTER_MEMORY_ERASE_UNSUPPORTED` unless a host backend implements it.
 */
export function createClusterCortexMemoryBackend(options: unknown): ClusterMemoryBackend {
  const { cortex, idPrefix, now } = parseBackendOptions(options);
  const cache = new Map<string, ReturnType<typeof createSessionMemoryBackend>>();
  const storeFor = (scope: ClusterCortexScope): ReturnType<typeof createSessionMemoryBackend> => {
    if (typeof cortex !== 'function') {
      if (!cache.has('\u0000')) {
        cache.set('\u0000', createSessionMemoryBackend({
          store: cortex, idPrefix, now, digest: (value) => digestOf(value),
        }));
      }
      return cache.get('\u0000')!;
    }
    const key = `${scope.tenant ?? ''}\u0000${scope.agentId}`;
    let backend = cache.get(key);
    if (backend === undefined) {
      const store = cortex(scope);
      if (!isSessionStore(store)) {
        throw new ClusterError(CLUSTER_ERRORS.MEMORY_BACKEND, 'cluster cortex memory factory must return a session memory');
      }
      backend = createSessionMemoryBackend({
        store, idPrefix, now, digest: (value) => digestOf(value),
      });
      cache.set(key, backend);
    }
    return backend;
  };
  const backend: ClusterMemoryBackend = {
    recall: (request) => storeFor({ tenant: request.tenant, agentId: request.agentId })
      .recall({ query: request.query, limit: request.limit }),
    propose: (request) => storeFor({ tenant: request.tenant, agentId: request.agentId })
      .propose({ id: request.id, text: request.text }),
  };
  return Object.freeze(backend);
}
