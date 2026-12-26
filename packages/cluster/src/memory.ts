// Memory port handlers for the cluster control plane (§14.5).
//
// The cluster owns transport concerns — scoping a request to the authenticated
// tenant and the addressed agent, validating closed request shapes and
// projecting a disclosure list — while the memory entries themselves live in an
// injected backend. The built-in ledger backend keeps entries in process memory
// so a cluster is usable at once; a host that links a durable or session memory
// composes its own backend through the host memory adapter.
//
// Every handler answers a plain value that the cluster envelope wraps; backend
// faults are named refusals (`E_CLUSTER_MEMORY_FAILED`) rather than a 500.

import { MEMORY_LIMITS, createMemoryRecallRanker } from '@agentix-e/operon-specs';
import type { MemoryEmbedder, MemoryRecallRanker } from '@agentix-e/operon-specs';
import { ClusterError, CLUSTER_ERRORS } from './errors.js';
import { digestOf } from './hash.js';
import type { PortContext, PortHandler } from './types.js';

export const CLUSTER_MEMORY_DEFAULTS = Object.freeze({
  defaultLimit: MEMORY_LIMITS.defaultMaxItems,
  maxLimit: MEMORY_LIMITS.maxItems,
  defaultVisibility: 'shared' as const,
  source: 'cluster' as const,
});

export type ClusterMemoryVisibility = 'private' | 'shared';
export const CLUSTER_MEMORY_VISIBILITIES: readonly ClusterMemoryVisibility[] = Object.freeze([
  'private', 'shared',
]);

export interface ClusterMemoryBackendRecall {
  readonly tenant: string | null;
  readonly agentId: string;
  readonly query: string;
  readonly limit: number;
  readonly visibility: ClusterMemoryVisibility | null;
}

export interface ClusterMemoryBackendPropose {
  readonly tenant: string | null;
  readonly agentId: string;
  readonly id: string | null;
  readonly text: string;
  readonly visibility: ClusterMemoryVisibility;
}

export interface ClusterMemoryBackendErase {
  readonly tenant: string | null;
  readonly agentId: string;
  readonly token: string;
  readonly ids: readonly string[] | null;
}

export interface ClusterMemoryItem {
  readonly id: string;
  readonly text: string;
  readonly score: number;
  readonly state: 'active';
}

export interface ClusterMemoryDecision {
  readonly admitted: boolean;
  readonly id: string | null;
  readonly reason: string;
}

export interface ClusterMemoryEraseOutcome {
  readonly erased: number;
  readonly replayed: boolean;
}

/**
 * Content backend injected into the cluster memory ports. The cluster keeps
 * request validation, tenant/agent scoping and the disclosure projection; the
 * backend owns storage and ranking. `erase` is optional because a session
 * memory may have no deletion primitive.
 */
export interface ClusterMemoryBackend {
  recall(
    request: ClusterMemoryBackendRecall,
  ): Promise<readonly ClusterMemoryItem[]> | readonly ClusterMemoryItem[];
  propose(
    request: ClusterMemoryBackendPropose,
  ): Promise<ClusterMemoryDecision> | ClusterMemoryDecision;
  erase?(
    request: ClusterMemoryBackendErase,
  ): Promise<ClusterMemoryEraseOutcome> | ClusterMemoryEraseOutcome;
}

export interface ClusterMemoryPortsOptions {
  readonly backend?: ClusterMemoryBackend;
  // Optional embedding provider for the built-in ledger backend: when present
  // recall fuses BM25 with cosine similarity through RRF.
  readonly embedder?: MemoryEmbedder;
}

export interface ClusterMemoryDisclosureEntry {
  readonly id: string;
  readonly score: number;
  readonly state: 'active';
}

export interface ClusterMemoryDisclosure {
  readonly source: typeof CLUSTER_MEMORY_DEFAULTS.source;
  readonly entries: readonly ClusterMemoryDisclosureEntry[];
  readonly digest: string;
}

export interface ClusterMemoryQueryResult {
  readonly items: readonly ClusterMemoryItem[];
  readonly disclosure: ClusterMemoryDisclosure;
}

/**
 * Port group shape accepted by `createCluster({ ports })`: the memory group
 * sits beside every other injected port group, each handler keyed by the
 * operation tail (`memory.write` resolves to `ports.memory.write`).
 */
export interface ClusterMemoryPorts {
  readonly memory: Readonly<Record<'write' | 'query' | 'erase', PortHandler>>;
  readonly [group: string]: Readonly<Record<string, PortHandler>>;
}

const WRITE_KEYS = Object.freeze(['entry', 'visibility'] as const);
const ENTRY_KEYS = Object.freeze(['id', 'text'] as const);
const QUERY_KEYS = Object.freeze(['limit', 'q', 'visibility'] as const);
const ERASE_KEYS = Object.freeze(['ids', 'token'] as const);
const MAX_TOKEN_CHARS = 256;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const inputError = (message: string, details: Record<string, unknown> = {}): ClusterError =>
  new ClusterError(CLUSTER_ERRORS.MEMORY_INPUT, message, details);
const backendError = (message: string, details: Record<string, unknown> = {}): ClusterError =>
  new ClusterError(CLUSTER_ERRORS.MEMORY_BACKEND, message, details);

function isBoundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function isVisibility(value: unknown): value is ClusterMemoryVisibility {
  return (CLUSTER_MEMORY_VISIBILITIES as readonly unknown[]).includes(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function parseProposeBody(body: unknown): {
  readonly id: string | null;
  readonly text: string;
  readonly visibility: ClusterMemoryVisibility;
} {
  if (!isPlainObject(body) || !hasOnlyKeys(body, WRITE_KEYS) || !('entry' in body)) {
    throw inputError('memory write body carries an entry and optional visibility');
  }
  const entry = body.entry;
  if (!isPlainObject(entry) || !hasOnlyKeys(entry, ENTRY_KEYS) || !('text' in entry)) {
    throw inputError('memory write entry carries id and text');
  }
  const id = entry.id === undefined ? null : entry.id;
  if (id !== null && !isBoundedText(id, MEMORY_LIMITS.maxIdChars)) {
    throw inputError('memory write id must be null or a non-empty bounded string');
  }
  if (!isBoundedText(entry.text, MEMORY_LIMITS.maxTextChars)) {
    throw inputError('memory write needs non-empty bounded text');
  }
  const visibility = body.visibility === undefined ? CLUSTER_MEMORY_DEFAULTS.defaultVisibility : body.visibility;
  if (!isVisibility(visibility)) {
    throw inputError('memory write visibility must be private or shared');
  }
  return { id, text: entry.text, visibility };
}

function parseQueryString(query: Readonly<Record<string, string>>): {
  readonly query: string;
  readonly limit: number;
  readonly visibility: ClusterMemoryVisibility | null;
} {
  if (!isPlainObject(query)) throw inputError('memory query needs query parameters');
  if (!hasOnlyKeys(query, QUERY_KEYS) || typeof query.q !== 'string') {
    throw inputError('memory query accepts q, limit and visibility');
  }
  if (!isBoundedText(query.q, MEMORY_LIMITS.maxQueryChars)) {
    throw inputError('memory query q must be a non-empty bounded string');
  }
  let limit: number = CLUSTER_MEMORY_DEFAULTS.defaultLimit;
  if (query.limit !== undefined) {
    if (!/^[0-9]+$/.test(query.limit)) {
      throw inputError('memory query limit must be an integer');
    }
    limit = Number(query.limit);
    if (limit < 1 || limit > CLUSTER_MEMORY_DEFAULTS.maxLimit) {
      throw inputError(`memory query limit must be between 1 and ${CLUSTER_MEMORY_DEFAULTS.maxLimit}`);
    }
  }
  let visibility: ClusterMemoryVisibility | null = null;
  if (query.visibility !== undefined) {
    if (!isVisibility(query.visibility)) {
      throw inputError('memory query visibility must be private or shared');
    }
    visibility = query.visibility;
  }
  return { query: query.q, limit, visibility };
}

function parseEraseBody(body: unknown): { readonly token: string; readonly ids: readonly string[] | null } {
  if (!isPlainObject(body) || !hasOnlyKeys(body, ERASE_KEYS) || !('token' in body)) {
    throw inputError('memory erase body carries a token and optional ids');
  }
  if (!isBoundedText(body.token, MAX_TOKEN_CHARS)) {
    throw inputError('memory erase token must be a non-empty bounded string');
  }
  let ids: readonly string[] | null = null;
  if (body.ids !== undefined) {
    if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > MEMORY_LIMITS.maxItems) {
      throw inputError(`memory erase ids must carry 1 to ${MEMORY_LIMITS.maxItems} entries`);
    }
    const seen = new Set<string>();
    for (const id of body.ids) {
      if (!isBoundedText(id, MEMORY_LIMITS.maxIdChars)) {
        throw inputError('memory erase ids are non-empty bounded strings');
      }
      if (seen.has(id)) throw inputError('memory erase ids must be unique');
      seen.add(id);
    }
    ids = Object.freeze([...(body.ids as readonly string[])]);
  }
  return { token: body.token, ids };
}

function agentIdOf(context: PortContext): string {
  const id = context.params.id;
  if (!isBoundedText(id, MEMORY_LIMITS.maxIdChars)) {
    throw inputError('memory route needs a bounded agent id');
  }
  return id;
}

function scopeOf(context: PortContext, agentId: string): { readonly tenant: string | null; readonly agentId: string } {
  return { tenant: context.principal.tenant, agentId };
}

function decisionOf(value: unknown): ClusterMemoryDecision {
  if (!isPlainObject(value) || typeof value.admitted !== 'boolean'
    || (value.id !== null && typeof value.id !== 'string')
    || typeof value.reason !== 'string') {
    throw backendError('memory backend propose returned an invalid decision');
  }
  return Object.freeze({ admitted: value.admitted, id: value.id, reason: value.reason });
}

function itemsOf(value: unknown, limit: number): readonly ClusterMemoryItem[] {
  if (!Array.isArray(value)) throw backendError('memory backend recall returned a non-array');
  const items: ClusterMemoryItem[] = [];
  for (const item of value.slice(0, limit)) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || typeof item.text !== 'string'
      || typeof item.score !== 'number' || !Number.isFinite(item.score) || item.state !== 'active') {
      throw backendError('memory backend recall returned an invalid item');
    }
    items.push(Object.freeze({ id: item.id, text: item.text, score: item.score, state: 'active' as const }));
  }
  return Object.freeze(items);
}

function eraseOutcomeOf(value: unknown): ClusterMemoryEraseOutcome {
  if (!isPlainObject(value) || typeof value.erased !== 'number'
    || !Number.isInteger(value.erased) || value.erased < 0 || typeof value.replayed !== 'boolean') {
    throw backendError('memory backend erase returned an invalid outcome');
  }
  return Object.freeze({ erased: value.erased, replayed: value.replayed });
}

interface LedgerEntry {
  readonly id: string;
  readonly text: string;
  readonly visibility: ClusterMemoryVisibility;
}

/**
 * Deterministic in-process backend: entries are scoped to `(tenant, agent)`,
 * lexical scoring ranks them, writes dedupe by id or text and erasures hide
 * entries behind an idempotent token. It is the default so the cluster memory
 * routes are usable without a host store.
 */
function ledgerBackend(ranker: MemoryRecallRanker): ClusterMemoryBackend {
  const scopes = new Map<string, { readonly entries: Map<string, LedgerEntry>; readonly byText: Map<string, string>; readonly erasedTokens: Set<string> }>();
  const scopeFor = (request: { readonly tenant: string | null; readonly agentId: string }) => {
    const key = `${request.tenant ?? ''}\u0000${request.agentId}`;
    let scope = scopes.get(key);
    if (scope === undefined) {
      scope = { entries: new Map(), byText: new Map(), erasedTokens: new Set() };
      scopes.set(key, scope);
    }
    return scope;
  };
  const recall: ClusterMemoryBackend['recall'] = async (request) => {
    const scope = scopeFor(request);
    const candidates = [...scope.entries.values()].filter((entry) =>
      request.visibility === null || entry.visibility === request.visibility);
    const ranked = await ranker.recall(candidates, request.query, request.limit);
    return Object.freeze(ranked.map(({ entry, score }) => Object.freeze({
      id: entry.id,
      text: entry.text,
      score,
      state: 'active' as const,
    })));
  };
  const propose: ClusterMemoryBackend['propose'] = (request) => {
    const scope = scopeFor(request);
    const sameText = scope.byText.get(request.text);
    if (sameText !== undefined) {
      return Object.freeze({ admitted: false, id: sameText, reason: 'duplicate' });
    }
    const id = request.id ?? `mem-${digestOf({ tenant: request.tenant, agentId: request.agentId, text: request.text }).slice(0, 16)}`;
    if (scope.entries.has(id)) return Object.freeze({ admitted: false, id, reason: 'duplicate' });
    scope.entries.set(id, Object.freeze({ id, text: request.text, visibility: request.visibility }));
    scope.byText.set(request.text, id);
    return Object.freeze({ admitted: true, id, reason: 'stored' });
  };
  const erase: NonNullable<ClusterMemoryBackend['erase']> = (request) => {
    const scope = scopeFor(request);
    if (scope.erasedTokens.has(request.token)) {
      return Object.freeze({ erased: 0, replayed: true });
    }
    let erased = 0;
    for (const entry of scope.entries.values()) {
      if (request.ids !== null && !request.ids.includes(entry.id)) continue;
      scope.entries.delete(entry.id);
      scope.byText.delete(entry.text);
      erased += 1;
    }
    scope.erasedTokens.add(request.token);
    return Object.freeze({ erased, replayed: false });
  };
  return Object.freeze({ recall, propose, erase });
}

function memoryRanker(embedder: unknown): MemoryRecallRanker {
  try {
    return createMemoryRecallRanker(embedder === undefined ? undefined : { embedder });
  } catch (error) {
    throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'cluster memory embedder must provide embed(texts)', {
      cause: String(error),
    });
  }
}

function parseOptions(options: unknown): ClusterMemoryBackend {
  if (options === undefined) return ledgerBackend(createMemoryRecallRanker());
  if (!isPlainObject(options) || !hasOnlyKeys(options, ['backend', 'embedder'])) {
    throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'cluster memory options accept only a backend and an embedder');
  }
  const backend = options.backend;
  if (backend !== undefined) {
    if (options.embedder !== undefined && options.embedder !== null) {
      throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'cluster memory embedder applies to the built-in ledger backend');
    }
    if (!isPlainObject(backend) || typeof backend.recall !== 'function' || typeof backend.propose !== 'function'
      || (backend.erase !== undefined && typeof backend.erase !== 'function')) {
      throw new ClusterError(CLUSTER_ERRORS.CONFIG, 'cluster memory backend provides recall(request) and propose(request)');
    }
    return backend as unknown as ClusterMemoryBackend;
  }
  return ledgerBackend(memoryRanker(options.embedder));
}

/**
 * Create the `memory` port group for `createCluster({ ports })`. Each handler
 * reads the agent id from the route and the tenant from the authenticated
 * principal, so one agent can never address another tenant's or agent's
 * entries through request fields.
 */
export function createClusterMemoryPorts(options?: unknown): ClusterMemoryPorts {
  const backend = parseOptions(options);
  const write: PortHandler = async (context) => {
    const agentId = agentIdOf(context);
    const parsed = parseProposeBody(context.body);
    const scope = scopeOf(context, agentId);
    let raw: unknown;
    try {
      raw = await backend.propose({ ...scope, ...parsed });
    } catch (error) {
      if (error instanceof ClusterError) throw error;
      throw new ClusterError(CLUSTER_ERRORS.MEMORY_FAILED, 'memory backend propose failed', { cause: String(error) });
    }
    return decisionOf(raw);
  };
  const query: PortHandler = async (context) => {
    const agentId = agentIdOf(context);
    const parsed = parseQueryString(context.query);
    const scope = scopeOf(context, agentId);
    let raw: unknown;
    try {
      raw = await backend.recall({ ...scope, query: parsed.query, limit: parsed.limit, visibility: parsed.visibility });
    } catch (error) {
      if (error instanceof ClusterError) throw error;
      throw new ClusterError(CLUSTER_ERRORS.MEMORY_FAILED, 'memory backend recall failed', { cause: String(error) });
    }
    const items = itemsOf(raw, parsed.limit);
    const entries = Object.freeze(items.map((item) => Object.freeze({
      id: item.id, score: item.score, state: item.state,
    })));
    const disclosure: ClusterMemoryDisclosure = Object.freeze({
      source: CLUSTER_MEMORY_DEFAULTS.source,
      entries,
      digest: digestOf({
        source: CLUSTER_MEMORY_DEFAULTS.source, tenant: scope.tenant, agentId, query: parsed.query, entries,
      }),
    });
    return Object.freeze({ items, disclosure });
  };
  const erase: PortHandler = async (context) => {
    const agentId = agentIdOf(context);
    const parsed = parseEraseBody(context.body);
    const scope = scopeOf(context, agentId);
    if (backend.erase === undefined) {
      throw new ClusterError(CLUSTER_ERRORS.MEMORY_ERASE_UNSUPPORTED, 'memory backend does not erase entries');
    }
    let raw: unknown;
    try {
      raw = await backend.erase({ ...scope, token: parsed.token, ids: parsed.ids });
    } catch (error) {
      if (error instanceof ClusterError) throw error;
      throw new ClusterError(CLUSTER_ERRORS.MEMORY_FAILED, 'memory backend erase failed', { cause: String(error) });
    }
    return eraseOutcomeOf(raw);
  };
  return Object.freeze({ memory: Object.freeze({ write, query, erase }) });
}
