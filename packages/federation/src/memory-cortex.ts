// Cortex-backed content backend for federated memory.
//
// The federation site keeps replication, fencing and promotion authority; this
// adapter makes a linked session memory (the shape
// `@agentix-e/cortex-memory`'s `CortexSessionProvider` exposes) answer
// `recall` and `propose` for a federation memory server. Sessions are
// partitioned per `owner`: a host that links one provider per owner composes
// with a factory `(owner) => sessionMemory`; a single-owner host may pass a
// provider value directly. An injected backend owns its own storage, so it
// does not append to the site log.
//
// The mapping itself lives in `createSessionMemoryBackend` from the shared
// specs so ingest receipts and hit order map identically on every host.

import { createSessionMemoryBackend } from '@agentix-e/operon-specs';
import type { SessionMemoryStore } from '@agentix-e/operon-specs';
import { FederationError, FEDERATION_ERRORS } from './errors.js';
import { hash } from './hash.js';
import type { FederationMemoryBackend } from './memory.js';

export type FederationCortexSessionSource =
  | SessionMemoryStore
  | ((owner: string) => SessionMemoryStore);

export interface FederationCortexMemoryBackendOptions {
  readonly cortex: FederationCortexSessionSource;
  readonly idPrefix?: string;
  readonly now?: () => number;
}

export const FEDERATION_CORTEX_DEFAULTS = Object.freeze({
  idPrefix: 'cortex',
  maxPrefixChars: 64,
} as const);

const OPTION_KEYS = Object.freeze(['cortex', 'idPrefix', 'now'] as const);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const configError = (message: string): FederationError =>
  new FederationError(FEDERATION_ERRORS.CONFIG, message);

function isSessionStore(value: unknown): value is SessionMemoryStore {
  return isPlainObject(value) && typeof value.ingest === 'function' && typeof value.search === 'function';
}

function parseBackendOptions(options: unknown): {
  readonly cortex: FederationCortexSessionSource;
  readonly idPrefix: string;
  readonly now: () => number;
} {
  if (!isPlainObject(options)) throw configError('federation cortex memory backend options must be an object');
  const unknown = Object.keys(options).filter((key) => !(OPTION_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) throw configError('federation cortex memory backend options have unknown fields');
  const cortex = options.cortex;
  if (!isSessionStore(cortex) && typeof cortex !== 'function') {
    throw configError('federation cortex memory backend needs a session memory or a factory of one');
  }
  const idPrefix = options.idPrefix ?? FEDERATION_CORTEX_DEFAULTS.idPrefix;
  if (typeof idPrefix !== 'string' || idPrefix.trim().length === 0
    || idPrefix.length > FEDERATION_CORTEX_DEFAULTS.maxPrefixChars) {
    throw configError('federation cortex memory backend idPrefix must be a non-empty bounded string');
  }
  const now = options.now ?? (() => Date.now());
  if (typeof now !== 'function') throw configError('federation cortex memory backend now must be a function');
  return {
    cortex: cortex as FederationCortexSessionSource,
    idPrefix,
    now: now as () => number,
  };
}

/**
 * Adapt a cortex session memory to the federation memory backend contract.
 *
 * A factory source resolves one session store per owner, cached for the
 * backend's lifetime; a value source is shared by all owners. Erasure is not
 * exposed because a session memory has no deletion primitive.
 */
export function createFederationCortexMemoryBackend(options: unknown): FederationMemoryBackend {
  const { cortex, idPrefix, now } = parseBackendOptions(options);
  const cache = new Map<string, ReturnType<typeof createSessionMemoryBackend>>();
  const storeFor = (owner: string): ReturnType<typeof createSessionMemoryBackend> => {
    if (typeof cortex !== 'function') {
      let shared = cache.get('');
      if (shared === undefined) {
        shared = createSessionMemoryBackend({
          store: cortex, idPrefix, now, digest: (value) => hash(value),
        });
        cache.set('', shared);
      }
      return shared;
    }
    let backend = cache.get(owner);
    if (backend === undefined) {
      const store = cortex(owner);
      if (!isSessionStore(store)) {
        throw new FederationError(
          FEDERATION_ERRORS.MEMORY_BACKEND, 'federation cortex memory factory must return a session memory',
        );
      }
      backend = createSessionMemoryBackend({
        store, idPrefix, now, digest: (value) => hash(value),
      });
      cache.set(owner, backend);
    }
    return backend;
  };
  const backend: FederationMemoryBackend = {
    recall: (request) => storeFor(request.owner)
      .recall({ query: request.query, limit: request.limit })
      .then((items) => Object.freeze({ items })),
    propose: (request) => storeFor(request.owner)
      .propose({ id: request.entry.id, text: request.entry.text }),
  };
  return Object.freeze(backend);
}
