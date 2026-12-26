// Federated memory over the home site log.
//
// A federation site owns an immutable, replicated log. Memory entries and
// erasures are ordinary log entries: a home appends `memory.entry` /
// `memory.erase` records, replication ships them to the mirror in commit
// order, and a mirror promotes with the full entry and erasure history intact.
// Recalling on a mirror is read-only over its replicated log; proposing or
// erasing on a mirror is refused by the site itself (`E_FEDERATION_NOT_HOME`).
//
// A host that links a session memory can instead inject a content backend
// through the host memory adapter; the injected backend then owns
// storage and ranking for all three routes.

import { MEMORY_LIMITS, createMemoryRecallRanker } from '@agentix-e/operon-specs';
import type { MemoryEmbedder, MemoryRecallRanker } from '@agentix-e/operon-specs';
import { FederationError, FEDERATION_ERRORS } from './errors.js';
import { hash } from './hash.js';
import { SITE_CONTRACT } from './site.js';
import type { FederationSite, SiteEntry } from './types.js';

export const FEDERATION_MEMORY_KINDS = Object.freeze({
  ENTRY: 'memory.entry',
  ERASE: 'memory.erase',
} as const);

export const FEDERATION_MEMORY_DEFAULTS = Object.freeze({
  defaultLimit: MEMORY_LIMITS.defaultMaxItems,
  maxLimit: MEMORY_LIMITS.maxItems,
  maxTokenChars: 256,
  maxOwnerChars: 256,
});

export interface FederationMemoryEntryInput {
  readonly id: string | null;
  readonly text: string;
}

export interface FederationMemoryProposeRequest {
  readonly owner: string;
  readonly entry: FederationMemoryEntryInput;
}

export interface FederationMemoryRecallRequest {
  readonly owner: string;
  readonly query: string;
  readonly limit: number;
}

export interface FederationMemoryEraseRequest {
  readonly owner: string;
  readonly token: string;
  readonly ids: readonly string[] | null;
}

export interface FederationMemoryItem {
  readonly id: string;
  readonly text: string;
  readonly score: number;
  readonly state: 'active';
}

export interface FederationMemoryDecision {
  readonly admitted: boolean;
  readonly id: string | null;
  readonly reason: string;
}

export interface FederationMemoryRecallResult {
  readonly items: readonly FederationMemoryItem[];
}

export interface FederationMemoryEraseOutcome {
  readonly erased: number;
  readonly replayed: boolean;
}

/**
 * Content backend for federated memory. Inputs are already validated by the
 * memory facade; a backend owns storage, ranking and (when it supports it)
 * erasure.
 */
export interface FederationMemoryBackend {
  propose(
    request: FederationMemoryProposeRequest,
  ): Promise<FederationMemoryDecision> | FederationMemoryDecision;
  recall(
    request: FederationMemoryRecallRequest,
  ): Promise<FederationMemoryRecallResult> | FederationMemoryRecallResult;
  erase?(
    request: FederationMemoryEraseRequest,
  ): Promise<FederationMemoryEraseOutcome> | FederationMemoryEraseOutcome;
}

export interface FederationMemory {
  propose(input: unknown): Promise<FederationMemoryDecision>;
  recall(input: unknown): Promise<FederationMemoryRecallResult>;
  erase(input: unknown): Promise<FederationMemoryEraseOutcome>;
}

export interface FederationMemoryOptions {
  readonly backend?: FederationMemoryBackend;
  // Optional embedding provider for the built-in log backend: when present
  // recall fuses BM25 with cosine similarity through RRF.
  readonly embedder?: MemoryEmbedder;
}

const PROPOSE_KEYS = Object.freeze(['entry', 'owner'] as const);
const ENTRY_KEYS = Object.freeze(['id', 'text'] as const);
const RECALL_KEYS = Object.freeze(['limit', 'owner', 'query'] as const);
const ERASE_KEYS = Object.freeze(['ids', 'owner', 'token'] as const);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const inputError = (message: string, details: Record<string, unknown> = {}): FederationError =>
  new FederationError(FEDERATION_ERRORS.MEMORY_INPUT, message, details);
const backendError = (message: string, details: Record<string, unknown> = {}): FederationError =>
  new FederationError(FEDERATION_ERRORS.MEMORY_BACKEND, message, details);

function isBoundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function parseOwner(value: unknown): string {
  if (!isBoundedText(value, FEDERATION_MEMORY_DEFAULTS.maxOwnerChars)) {
    throw inputError('memory owner must be a non-empty bounded string');
  }
  return value;
}

function parsePropose(input: unknown): FederationMemoryProposeRequest {
  if (!isPlainObject(input) || !hasOnlyKeys(input, PROPOSE_KEYS) || !('owner' in input) || !('entry' in input)) {
    throw inputError('memory propose carries owner and entry');
  }
  const owner = parseOwner(input.owner);
  const entry = input.entry;
  if (!isPlainObject(entry) || !hasOnlyKeys(entry, ENTRY_KEYS) || !('text' in entry)) {
    throw inputError('memory propose entry carries id and text');
  }
  const id = entry.id === undefined ? null : entry.id;
  if (id !== null && !isBoundedText(id, MEMORY_LIMITS.maxIdChars)) {
    throw inputError('memory propose id must be null or a non-empty bounded string');
  }
  if (!isBoundedText(entry.text, MEMORY_LIMITS.maxTextChars)) {
    throw inputError('memory propose needs non-empty bounded text');
  }
  return { owner, entry: { id, text: entry.text } };
}

function parseRecall(input: unknown): FederationMemoryRecallRequest {
  if (!isPlainObject(input) || !hasOnlyKeys(input, RECALL_KEYS)
    || !('owner' in input) || !('query' in input)) {
    throw inputError('memory recall carries owner, query and optional limit');
  }
  const owner = parseOwner(input.owner);
  if (!isBoundedText(input.query, MEMORY_LIMITS.maxQueryChars)) {
    throw inputError('memory recall query must be a non-empty bounded string');
  }
  let limit: number = FEDERATION_MEMORY_DEFAULTS.defaultLimit;
  if (input.limit !== undefined) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit)
      || input.limit < 1 || input.limit > FEDERATION_MEMORY_DEFAULTS.maxLimit) {
      throw inputError(`memory recall limit must be an integer between 1 and ${FEDERATION_MEMORY_DEFAULTS.maxLimit}`);
    }
    limit = input.limit;
  }
  return { owner, query: input.query, limit };
}

function parseErase(input: unknown): FederationMemoryEraseRequest {
  if (!isPlainObject(input) || !hasOnlyKeys(input, ERASE_KEYS)
    || !('owner' in input) || !('token' in input)) {
    throw inputError('memory erase carries owner, token and optional ids');
  }
  const owner = parseOwner(input.owner);
  if (!isBoundedText(input.token, FEDERATION_MEMORY_DEFAULTS.maxTokenChars)) {
    throw inputError('memory erase token must be a non-empty bounded string');
  }
  let ids: readonly string[] | null = null;
  if (input.ids !== undefined) {
    if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > MEMORY_LIMITS.maxItems) {
      throw inputError(`memory erase ids must carry 1 to ${MEMORY_LIMITS.maxItems} entries`);
    }
    const seen = new Set<string>();
    for (const id of input.ids) {
      if (!isBoundedText(id, MEMORY_LIMITS.maxIdChars)) {
        throw inputError('memory erase ids are non-empty bounded strings');
      }
      if (seen.has(id)) throw inputError('memory erase ids must be unique');
      seen.add(id);
    }
    ids = Object.freeze([...(input.ids as readonly string[])]);
  }
  return { owner, token: input.token, ids };
}

interface LoggedMemoryEntry {
  readonly id: string;
  readonly text: string;
  readonly owner: string;
}

interface FoldedLog {
  readonly visible: LoggedMemoryEntry[];
  readonly erasedTokens: Set<string>;
}

function tokenKey(owner: string, token: string): string {
  return `${owner}\u0000${token}`;
}

/**
 * Fold the site log in commit order. Entries are visible until an erasure for
 * the same owner removes them; a malformed row of a memory kind is ignored so
 * one bad record cannot break reads, while the site itself guarantees every
 * accepted reference matches its content digest.
 */
function foldLog(entries: ReadonlyArray<Readonly<SiteEntry>>): FoldedLog {
  const visible: LoggedMemoryEntry[] = [];
  const erasedTokens = new Set<string>();
  for (const entry of entries) {
    const content = entry.content;
    if (!isPlainObject(content)) continue;
    if (content.kind === FEDERATION_MEMORY_KINDS.ENTRY) {
      if (typeof content.id !== 'string' || typeof content.text !== 'string' || typeof content.owner !== 'string') continue;
      visible.push({ id: content.id, text: content.text, owner: content.owner });
      continue;
    }
    if (content.kind === FEDERATION_MEMORY_KINDS.ERASE) {
      if (typeof content.token !== 'string' || typeof content.owner !== 'string') continue;
      const ids = Array.isArray(content.ids) && content.ids.every((id): id is string => typeof id === 'string')
        ? content.ids
        : null;
      erasedTokens.add(tokenKey(content.owner, content.token));
      for (let index = visible.length - 1; index >= 0; index -= 1) {
        const row = visible[index]!;
        if (row.owner !== content.owner) continue;
        if (ids !== null && !ids.includes(row.id)) continue;
        visible.splice(index, 1);
      }
    }
  }
  return { visible, erasedTokens };
}

function toItems(ranked: readonly { readonly entry: LoggedMemoryEntry; readonly score: number }[]): readonly FederationMemoryItem[] {
  return Object.freeze(ranked.map(({ entry, score }) => Object.freeze({
    id: entry.id,
    text: entry.text,
    score,
    state: 'active' as const,
  })));
}

function logBackend(site: FederationSite, ranker: MemoryRecallRanker): FederationMemoryBackend {
  return {
    propose: (request) => {
      const folded = foldLog(site.entries());
      const owned = folded.visible.filter((row) => row.owner === request.owner);
      const sameText = owned.find((row) => row.text === request.entry.text);
      if (sameText !== undefined) return Object.freeze({ admitted: false, id: sameText.id, reason: 'duplicate' });
      const id = request.entry.id ?? `mem-${hash({ owner: request.owner, text: request.entry.text }).slice(0, 16)}`;
      if (owned.some((row) => row.id === id)) return Object.freeze({ admitted: false, id, reason: 'duplicate' });
      site.append({
        kind: FEDERATION_MEMORY_KINDS.ENTRY,
        owner: request.owner,
        id,
        text: request.entry.text,
      });
      return Object.freeze({ admitted: true, id, reason: 'stored' });
    },
    recall: async (request) => {
      const folded = foldLog(site.entries());
      const owned = folded.visible.filter((row) => row.owner === request.owner);
      return Object.freeze({ items: toItems(await ranker.recall(owned, request.query, request.limit)) });
    },
    erase: (request) => {
      const folded = foldLog(site.entries());
      if (folded.erasedTokens.has(tokenKey(request.owner, request.token))) {
        return Object.freeze({ erased: 0, replayed: true });
      }
      const owned = folded.visible.filter((row) => row.owner === request.owner);
      const removed = request.ids === null ? owned : owned.filter((row) => request.ids!.includes(row.id));
      const record: Record<string, unknown> = {
        kind: FEDERATION_MEMORY_KINDS.ERASE,
        owner: request.owner,
        token: request.token,
      };
      if (request.ids !== null) record.ids = [...request.ids];
      site.append(record);
      return Object.freeze({ erased: removed.length, replayed: false });
    },
  };
}

function decisionOf(value: unknown): FederationMemoryDecision {
  if (!isPlainObject(value) || typeof value.admitted !== 'boolean'
    || (value.id !== null && typeof value.id !== 'string') || typeof value.reason !== 'string') {
    throw backendError('memory backend propose returned an invalid decision');
  }
  return Object.freeze({ admitted: value.admitted, id: value.id, reason: value.reason });
}

function recallOf(value: unknown): FederationMemoryRecallResult {
  if (!isPlainObject(value) || !Array.isArray(value.items)) {
    throw backendError('memory backend recall returned a non-object result');
  }
  const items: FederationMemoryItem[] = [];
  for (const item of value.items) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || typeof item.text !== 'string'
      || typeof item.score !== 'number' || !Number.isFinite(item.score) || item.state !== 'active') {
      throw backendError('memory backend recall returned an invalid item');
    }
    items.push(Object.freeze({ id: item.id, text: item.text, score: item.score, state: 'active' as const }));
  }
  return Object.freeze({ items: Object.freeze(items) });
}

function eraseOutcomeOf(value: unknown): FederationMemoryEraseOutcome {
  if (!isPlainObject(value) || typeof value.erased !== 'number' || !Number.isInteger(value.erased)
    || value.erased < 0 || typeof value.replayed !== 'boolean') {
    throw backendError('memory backend erase returned an invalid outcome');
  }
  return Object.freeze({ erased: value.erased, replayed: value.replayed });
}

function delegate<T>(operation: () => Promise<T> | T): Promise<T> {
  return Promise.resolve()
    .then(operation)
    .catch((error: unknown) => {
      if (error instanceof FederationError) throw error;
      throw new FederationError(FEDERATION_ERRORS.MEMORY_FAILED, 'memory backend failed', {
        cause: String(error),
      });
    });
}

function memoryRanker(embedder: unknown): MemoryRecallRanker {
  try {
    return createMemoryRecallRanker(embedder === undefined ? undefined : { embedder });
  } catch (error) {
    throw new FederationError(FEDERATION_ERRORS.CONFIG, 'federation memory embedder must provide embed(texts)', {
      cause: String(error),
    });
  }
}

function parseMemoryOptions(options: unknown, site: FederationSite): FederationMemoryBackend {
  if (options === undefined) return logBackend(site, createMemoryRecallRanker());
  if (!isPlainObject(options) || !hasOnlyKeys(options, ['backend', 'embedder'])) {
    throw new FederationError(FEDERATION_ERRORS.CONFIG, 'federation memory options accept only a backend and an embedder');
  }
  const backend = options.backend;
  if (backend !== undefined) {
    if (options.embedder !== undefined && options.embedder !== null) {
      throw new FederationError(FEDERATION_ERRORS.CONFIG, 'federation memory embedder applies to the built-in log backend');
    }
    if (!isPlainObject(backend) || typeof backend.recall !== 'function' || typeof backend.propose !== 'function'
      || (backend.erase !== undefined && typeof backend.erase !== 'function')) {
      throw new FederationError(FEDERATION_ERRORS.CONFIG, 'federation memory backend provides recall(request) and propose(request)');
    }
    return backend as unknown as FederationMemoryBackend;
  }
  return logBackend(site, memoryRanker(options.embedder));
}

/**
 * Create the federated memory facade over a federation site. The default
 * backend records entries and erasures in the site log so replication and
 * promotion carry the full history; an injected backend replaces content
 * storage and ranking instead.
 */
export function createFederationMemory(site: unknown, options?: unknown): FederationMemory {
  const rawSite: unknown = site;
  if (!isPlainObject(rawSite) || !SITE_CONTRACT.every((method) => typeof rawSite[method] === 'function')) {
    throw new FederationError(FEDERATION_ERRORS.CONFIG, 'federation memory needs a site implementing the site contract');
  }
  const backend = parseMemoryOptions(options, rawSite as unknown as FederationSite);
  return Object.freeze({
    propose: (input: unknown): Promise<FederationMemoryDecision> => {
      let request: FederationMemoryProposeRequest;
      try {
        request = parsePropose(input);
      } catch (error) {
        return Promise.reject(error);
      }
      return delegate(() => backend.propose(request)).then(decisionOf);
    },
    recall: (input: unknown): Promise<FederationMemoryRecallResult> => {
      let request: FederationMemoryRecallRequest;
      try {
        request = parseRecall(input);
      } catch (error) {
        return Promise.reject(error);
      }
      return delegate(() => backend.recall(request)).then(recallOf);
    },
    erase: (input: unknown): Promise<FederationMemoryEraseOutcome> => {
      let request: FederationMemoryEraseRequest;
      try {
        request = parseErase(input);
      } catch (error) {
        return Promise.reject(error);
      }
      if (backend.erase === undefined) {
        return Promise.reject(new FederationError(
          FEDERATION_ERRORS.MEMORY_ERASE_UNSUPPORTED, 'memory backend does not erase entries',
        ));
      }
      return delegate(() => backend.erase!(request)).then(eraseOutcomeOf);
    },
  });
}
