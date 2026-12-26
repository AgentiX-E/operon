// Cortex-backed content backend for the node memory host.
//
// The node memory host owns the `operon.memory.provider` envelope, ticket
// authority and journal bookkeeping; it delegates content to an injected
// `NodeMemoryBackend`. This module adapts a session memory — the shape
// `@agentix-e/cortex-memory`'s `CortexSessionProvider` exposes: `ingest` whole
// sessions and `search` returns ranked hits — to that backend contract.
//
// Cortex is supplied as a value rather than imported. `@agentix-e/cortex-memory`
// is pre-release and linked by the host that embeds it, so the published
// `operon-node` dependency set stays unchanged while a host that links cortex
// composes `createNodeMemoryHost({ storage, backend: createCortexMemoryBackend({ cortex }) })`.

import { NODE_ERRORS, NodeError } from './errors.js';
import { hash } from './hash.js';
import type { NodeMemoryBackend, NodeMemoryDecision, NodeMemoryItem } from './memory.js';

export interface CortexMemoryTurn {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface CortexMemorySession {
  readonly id: string;
  readonly at: number;
  readonly turns: readonly CortexMemoryTurn[];
}

export interface CortexMemoryHit {
  readonly text: string;
  readonly score?: number;
  readonly at?: number;
}

export interface CortexMemoryIngestReport {
  readonly sessions: number;
  readonly turns: number;
  readonly skipped: readonly string[];
  readonly duplicates: number;
  readonly replaced: number;
}

/**
 * Structural view of the cortex session memory used by the backend. It matches
 * `CortexSessionProvider` from `@agentix-e/cortex-memory` without importing it,
 * so the same adapter serves any implementation of ingest plus ranked search.
 */
export interface CortexMemorySessionLike {
  ingest(sessions: readonly CortexMemorySession[]): Promise<CortexMemoryIngestReport> | CortexMemoryIngestReport;
  search(
    query: string,
    options: { readonly limit: number },
  ): Promise<readonly CortexMemoryHit[]> | readonly CortexMemoryHit[];
}

export interface CortexMemoryBackendOptions {
  readonly cortex: CortexMemorySessionLike;
  readonly idPrefix?: string;
  readonly now?: () => number;
}

export const CORTEX_MEMORY_DEFAULTS = Object.freeze({
  idPrefix: 'cortex',
  maxPrefixChars: 64,
} as const);

const OPTION_KEYS = Object.freeze(['cortex', 'idPrefix', 'now'] as const);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const configError = (message: string): NodeError => new NodeError(NODE_ERRORS.CONFIG, message);

function parseBackendOptions(options: unknown): {
  readonly cortex: CortexMemorySessionLike;
  readonly idPrefix: string;
  readonly now: () => number;
} {
  if (!isPlainObject(options)) throw configError('cortex memory backend options must be an object');
  const unknown = Object.keys(options).filter((key) => !(OPTION_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) throw configError('cortex memory backend options have unknown fields');
  const cortex = options.cortex;
  if (!isPlainObject(cortex) || typeof cortex.ingest !== 'function' || typeof cortex.search !== 'function') {
    throw configError('cortex memory backend needs a session memory with ingest() and search()');
  }
  const idPrefix = options.idPrefix ?? CORTEX_MEMORY_DEFAULTS.idPrefix;
  if (typeof idPrefix !== 'string' || idPrefix.trim().length === 0
    || idPrefix.length > CORTEX_MEMORY_DEFAULTS.maxPrefixChars) {
    throw configError('cortex memory backend idPrefix must be a non-empty bounded string');
  }
  const now = options.now ?? (() => Date.now());
  if (typeof now !== 'function') throw configError('cortex memory backend now must be a function');
  return { cortex: cortex as unknown as CortexMemorySessionLike, idPrefix, now: now as () => number };
}

/**
 * Adapt a cortex session memory to the node memory backend contract.
 *
 * `propose` ingests one user turn as a session whose id is the caller's entry
 * id or a content hash, and maps the ingest receipt to the host decision:
 * `stored`, `duplicate` (same id, same content), `replaced` (same id, new
 * content) or `rejected` (the session was skipped, e.g. empty text). `recall`
 * ranks cortex search hits into `NodeMemoryItem`s in returned order.
 */
export function createCortexMemoryBackend(options: unknown): NodeMemoryBackend {
  const { cortex, idPrefix, now } = parseBackendOptions(options);
  const backend: NodeMemoryBackend = {
    recall: async (request): Promise<readonly NodeMemoryItem[]> => {
      const hits = await cortex.search(request.query, { limit: request.limit });
      return hits.slice(0, request.limit).map((hit, index) => Object.freeze({
        id: `${idPrefix}:${index}`,
        text: hit.text,
        score: typeof hit.score === 'number' ? hit.score : 0,
        state: 'active' as const,
      }));
    },
    propose: async (request): Promise<NodeMemoryDecision> => {
      const sessionId = request.id ?? `${idPrefix}-${hash({ text: request.text }).slice(0, 16)}`;
      const report = await cortex.ingest([{
        id: sessionId,
        at: now(),
        turns: [{ role: 'user' as const, content: request.text }],
      }]);
      if (report.duplicates > 0) return { admitted: false, id: sessionId, reason: 'duplicate' };
      if (report.skipped.length > 0) return { admitted: false, id: sessionId, reason: 'rejected' };
      if (report.replaced > 0) return { admitted: false, id: sessionId, reason: 'replaced' };
      return { admitted: true, id: sessionId, reason: 'stored' };
    },
  };
  return Object.freeze(backend);
}
