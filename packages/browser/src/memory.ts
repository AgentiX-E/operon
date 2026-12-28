// Browser-side near/far memory provider.
//
// Near (device-local) memory lives in an injected key-value store — Web
// Storage, IndexedDB or a host's browser storage — and far (host)
// memory lives behind an injected remote port. Proposals are private by
// default: a proposal is stored locally and only forwarded when the host opted
// into sharing. All ranking is lexical and deterministic so a recall on two
// devices over the same entries produces the same order.
//
// No runtime builtins: this module runs in a browser tab or a worker.

import { MEMORY_ERRORS, createMemoryRecallRanker } from '@agentix-e/operon-specs';
import type { MemoryEmbedder } from '@agentix-e/operon-specs';
import { agent as __agent } from '@agentix-e/operon-runtime/browser';
const { hash } = __agent;
type MemoryProposeRequest = __agent.MemoryProposeRequest;
type MemoryProvider = __agent.MemoryProvider;
type MemoryRecallRequest = __agent.MemoryRecallRequest;

import { BROWSER_ERRORS, BrowserError, toBrowserError } from './errors.js';
import type { FetchLike } from './transport.js';

const ENTRIES_KEY = 'entries';

export interface BrowserMemoryStore {
  read(key: string): unknown;
  write(key: string, value: unknown): unknown;
}

export interface BrowserMemoryRemote {
  recall(request: MemoryRecallRequest): unknown;
  propose?(request: MemoryProposeRequest): unknown;
}

export interface BrowserMemoryProviderOptions {
  readonly store: BrowserMemoryStore;
  readonly name?: string;
  readonly deviceId?: string | null;
  readonly owner?: string | null;
  readonly remote?: BrowserMemoryRemote | null;
  readonly share?: boolean;
  // Optional embedding provider for local recall: when present, recall fuses
  // BM25 with cosine similarity through RRF instead of ranking lexically only.
  readonly embedder?: MemoryEmbedder;
}

/** Web Storage (localStorage / sessionStorage) shaped object. */
export interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface BrowserMemoryEntry {
  readonly id: string;
  readonly text: string;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function configFail(message: string, details: Record<string, unknown> = {}): never {
  throw new BrowserError(BROWSER_ERRORS.AGENT_CONFIG, message, details);
}

/** Adapt a Web Storage object (localStorage or sessionStorage) to a JSON store. */
export function createWebStorageStore(storage: unknown, prefix = 'operon.memory'): BrowserMemoryStore {
  if (!isPlainObject(storage) || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
    configFail('web storage store needs getItem and setItem');
  }
  if (typeof prefix !== 'string' || prefix.trim().length === 0) configFail('web storage prefix must be non-empty');
  const target = storage as unknown as WebStorageLike;
  return Object.freeze({
    read(key: string): unknown {
      const raw = target.getItem(`${prefix}.${key}`);
      if (raw === null) return null;
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return null;
      }
    },
    write(key: string, value: unknown): void {
      target.setItem(`${prefix}.${key}`, JSON.stringify(value));
    },
  });
}

/**
 * Create a memory provider over near/far storage. The provider satisfies the
 * `MemoryProvider` contract (`@agentix-e/operon-agent`): the runtime owns
 * normalization, dedupe, ordering, caps and digests; this provider only
 * serves local entries and forwards remote recalls to the injected port.
 */
export function createBrowserMemoryProvider(options: unknown): MemoryProvider {
  if (!isPlainObject(options)) configFail('browser memory provider needs an options object');
  const allowed = ['store', 'name', 'deviceId', 'owner', 'remote', 'share', 'embedder'];
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) configFail('browser memory provider options have unknown fields', { unknown });
  const store = options.store;
  if (!isPlainObject(store) || typeof store.read !== 'function' || typeof store.write !== 'function') {
    configFail('browser memory provider needs a store with read and write');
  }
  const name = options.name ?? 'browser-local';
  if (typeof name !== 'string' || name.trim().length === 0) configFail('browser memory provider name must be non-empty');
  const deviceId = options.deviceId ?? null;
  if (deviceId !== null && (typeof deviceId !== 'string' || deviceId.trim().length === 0)) {
    configFail('browser memory provider deviceId must be a non-empty string or null');
  }
  const owner = options.owner ?? null;
  if (owner !== null && (typeof owner !== 'string' || owner.trim().length === 0)) {
    configFail('browser memory provider owner must be a non-empty string or null');
  }
  const remote = options.remote ?? null;
  if (remote !== null && (!isPlainObject(remote) || typeof remote.recall !== 'function')) {
    configFail('browser memory provider remote must expose recall');
  }
  if (remote !== null && remote.propose !== undefined && typeof remote.propose !== 'function') {
    configFail('browser memory provider remote propose must be a function');
  }
  const share = options.share ?? false;
  if (typeof share !== 'boolean') configFail('browser memory provider share must be a boolean');
  let ranker: ReturnType<typeof createMemoryRecallRanker>;
  try {
    ranker = createMemoryRecallRanker(options.embedder === undefined ? undefined : { embedder: options.embedder });
  } catch (error) {
    configFail('browser memory provider embedder must provide embed(texts)', { cause: String(error) });
  }

  const source = store as unknown as BrowserMemoryStore;
  const far = remote as unknown as BrowserMemoryRemote | null;

  const readEntries = async (): Promise<BrowserMemoryEntry[]> => {
    const raw = await source.read(ENTRIES_KEY);
    if (!Array.isArray(raw)) return [];
    const entries: BrowserMemoryEntry[] = [];
    for (const item of raw as readonly unknown[]) {
      if (isPlainObject(item) && typeof item.id === 'string' && typeof item.text === 'string') {
        entries.push(Object.freeze({ id: item.id, text: item.text }));
      }
    }
    return entries;
  };

  const recall = async (request: MemoryRecallRequest): Promise<unknown> => {
    if (request.scope === 'local') {
      if (request.ticket === null) return { skipped: { code: MEMORY_ERRORS.TICKET_MISSING } };
      const entries = await readEntries();
      const ranked = await ranker.recall(entries, request.query, request.limit);
      return {
        items: ranked.map(({ entry, score }) => ({
          id: entry.id,
          text: entry.text,
          score,
          state: 'active',
        })),
      };
    }
    if (far === null) return { items: [] };
    return await far.recall(request);
  };

  const propose = async (request: MemoryProposeRequest): Promise<unknown> => {
    const entries = await readEntries();
    const text = request.entry.text;
    const existing = entries.find((entry) => entry.text === text);
    if (existing !== undefined) return { admitted: false, id: existing.id, reason: 'duplicate' };
    const id = request.entry.id ?? `mem-${hash({ text, index: entries.length }).slice(0, 16)}`;
    await source.write(ENTRIES_KEY, [...entries, { id, text }]);
    // A shared proposal keeps the near id on the far side too, so a later
    // merged recall dedupes the two copies by id instead of keeping both.
    if (share && far !== null && typeof far.propose === 'function') {
      return await far.propose({ ...request, entry: { id, text } });
    }
    return { admitted: true, id, reason: 'stored-local' };
  };

  return Object.freeze({
    name,
    describe: () => ({ localRecall: true }),
    deviceId: () => deviceId,
    ownerOf: () => owner,
    recall,
    propose,
  });
}

export interface BrowserHttpMemoryRemoteOptions {
  readonly baseUrl: string;
  readonly session: string;
  readonly fetch?: FetchLike;
}

export interface BrowserHttpMemoryRemote extends BrowserMemoryRemote {
  recall(request: MemoryRecallRequest): Promise<unknown>;
  propose(request: MemoryProposeRequest): Promise<unknown>;
}

const MEMORY_RECALL_PATH = '/node/memory/recall';
const MEMORY_PROPOSE_PATH = '/node/memory/propose';

/**
 * Adapt the node host's `/node/memory/*` routes to the browser remote port.
 * Each call posts one closed recall/propose envelope with the opaque
 * `x-operon-session` handle (never a bearer token). Every transport, status
 * or envelope failure throws `E_BROWSER_MEMORY_TRANSPORT`, so the memory
 * runtime degrades with no partial far items instead of reading a refusal as
 * an empty remote memory.
 */
export function createHttpMemoryRemote(options: unknown): BrowserHttpMemoryRemote {
  if (!isPlainObject(options)) configFail('http memory remote needs an options object');
  const unknown = Object.keys(options).filter((key) => !['baseUrl', 'session', 'fetch'].includes(key));
  if (unknown.length > 0) configFail('http memory remote options have unknown fields', { unknown });
  const baseUrl = options.baseUrl;
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) {
    configFail('http memory remote baseUrl must be a non-empty string');
  }
  const rawBase = baseUrl as string;
  let baseEnd = rawBase.length;
  while (baseEnd > 0 && rawBase.charAt(baseEnd - 1) === '/') baseEnd -= 1;
  const base = rawBase.slice(0, baseEnd);
  if (base.length === 0) configFail('http memory remote baseUrl must name a host');
  const session = options.session;
  if (typeof session !== 'string' || session.trim().length === 0) {
    configFail('http memory remote session must be a non-empty string');
  }
  const fetchOption = options.fetch;
  if (fetchOption !== undefined && typeof fetchOption !== 'function') {
    configFail('http memory remote fetch must be a function');
  }
  const caller = (fetchOption
    ?? ((url: string, init: Parameters<FetchLike>[1]) => globalThis.fetch(url, init))) as FetchLike;

  const post = async (path: string, body: unknown): Promise<unknown> => {
    let response: { readonly ok: boolean; json(): Promise<unknown> };
    try {
      response = await caller(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operon-session': session as string },
        body: JSON.stringify(body),
      });
    } catch (error) {
      throw toBrowserError(error, BROWSER_ERRORS.MEMORY_TRANSPORT, 'memory transport failed');
    }
    if (!response.ok) {
      throw new BrowserError(BROWSER_ERRORS.MEMORY_TRANSPORT, 'memory transport answered a refusal');
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw toBrowserError(error, BROWSER_ERRORS.MEMORY_TRANSPORT, 'memory transport returned malformed JSON');
    }
    if (!isPlainObject(payload)) {
      throw new BrowserError(BROWSER_ERRORS.MEMORY_TRANSPORT, 'memory transport returned a non-object envelope');
    }
    return payload;
  };

  return Object.freeze({
    recall: (request: MemoryRecallRequest) => post(MEMORY_RECALL_PATH, request),
    propose: (request: MemoryProposeRequest) => post(MEMORY_PROPOSE_PATH, request),
  });
}
