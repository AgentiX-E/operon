// Cortex-backed memory provider for the browser host.
//
// The browser host keeps near memory in a device store by default; a host
// that links cortex instead injects its session memory as a value. Cortex is
// accepted through the structural `SessionMemoryStore` shape (`ingest` whole
// sessions, `search` ranked hits) and mapped with the same shared
// `createSessionMemoryBackend` the node, cluster and federation adapters use,
// so a proposal receipt and a hit order are identical on every host.
//
// The provider keeps the browser memory protocol: a local recall without a
// ticket is refused with `E_MEMORY_TICKET_MISSING` (never answered from
// content), a remote recall has no far side and answers an empty list, and a
// proposal returns the ingest decision (`stored`, `duplicate`, `replaced` or
// `rejected`). Cortex owns its own storage, so nothing is written to a device
// store. No runtime builtins: the module runs in a browser tab or workers.

import { MEMORY_ERRORS, createSessionMemoryBackend } from '@agentix-e/operon-specs';
import type { SessionMemoryStore } from '@agentix-e/operon-specs';
import { agent as __agent } from '@agentix-e/operon-runtime/browser';
const { hash } = __agent;
type MemoryProposeRequest = __agent.MemoryProposeRequest;
type MemoryProvider = __agent.MemoryProvider;
type MemoryRecallRequest = __agent.MemoryRecallRequest;
import { BROWSER_ERRORS, BrowserError } from './errors.js';

export interface BrowserCortexMemoryOptions {
  /** Cortex session memory: `ingest(sessions)` and `search(query, { limit })`. */
  readonly cortex: SessionMemoryStore;
  readonly name?: string;
  readonly deviceId?: string | null;
  readonly owner?: string | null;
  readonly idPrefix?: string;
  readonly now?: () => number;
}

export const BROWSER_CORTEX_DEFAULTS = Object.freeze({
  name: 'browser-cortex',
  idPrefix: 'cortex',
  maxPrefixChars: 64,
} as const);

const OPTION_KEYS = Object.freeze(['cortex', 'name', 'deviceId', 'owner', 'idPrefix', 'now'] as const);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function configError(message: string): BrowserError {
  return new BrowserError(BROWSER_ERRORS.AGENT_CONFIG, message);
}

function isSessionStore(value: unknown): value is SessionMemoryStore {
  return isPlainObject(value) && typeof value.ingest === 'function' && typeof value.search === 'function';
}

function parseOptions(options: unknown): {
  readonly cortex: SessionMemoryStore;
  readonly name: string;
  readonly deviceId: string | null;
  readonly owner: string | null;
  readonly idPrefix: string;
  readonly now: () => number;
} {
  if (!isPlainObject(options)) throw configError('browser cortex memory options must be an object');
  const unknown = Object.keys(options).filter((key) => !(OPTION_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) throw configError('browser cortex memory options have unknown fields');
  const cortex = options.cortex;
  if (!isSessionStore(cortex)) {
    throw configError('browser cortex memory needs a session memory with ingest() and search()');
  }
  const name = options.name ?? BROWSER_CORTEX_DEFAULTS.name;
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw configError('browser cortex memory name must be a non-empty string');
  }
  const deviceId = options.deviceId ?? null;
  if (deviceId !== null && (typeof deviceId !== 'string' || deviceId.trim().length === 0)) {
    throw configError('browser cortex memory deviceId must be a non-empty string or null');
  }
  const owner = options.owner ?? null;
  if (owner !== null && (typeof owner !== 'string' || owner.trim().length === 0)) {
    throw configError('browser cortex memory owner must be a non-empty string or null');
  }
  const idPrefix = options.idPrefix ?? BROWSER_CORTEX_DEFAULTS.idPrefix;
  if (typeof idPrefix !== 'string' || idPrefix.trim().length === 0
    || idPrefix.length > BROWSER_CORTEX_DEFAULTS.maxPrefixChars) {
    throw configError('browser cortex memory idPrefix must be a non-empty bounded string');
  }
  const now = options.now ?? (() => Date.now());
  if (typeof now !== 'function') throw configError('browser cortex memory now must be a function');
  return {
    cortex: cortex as SessionMemoryStore,
    name,
    deviceId,
    owner,
    idPrefix,
    now: now as () => number,
  };
}

/**
 * Adapter over an injected cortex session memory. `recall` answers a ticketed
 * local recall from cortex search hits in ranked order and an unticketed one
 * with `E_MEMORY_TICKET_MISSING`; a remote recall has no far side and returns
 * no items. `propose` ingests the text as one user turn and maps the receipt
 * to the memory decision.
 */
export function createBrowserCortexMemoryBackend(options: unknown): MemoryProvider {
  const parsed = parseOptions(options);
  const backend = createSessionMemoryBackend({
    store: parsed.cortex,
    idPrefix: parsed.idPrefix,
    now: parsed.now,
    digest: (value) => hash(value),
  });
  const recall = async (request: MemoryRecallRequest): Promise<unknown> => {
    if (request.scope === 'local') {
      if (request.ticket === null) return { skipped: { code: MEMORY_ERRORS.TICKET_MISSING } };
      return { items: await backend.recall({ query: request.query, limit: request.limit }) };
    }
    return { items: [] };
  };
  return Object.freeze({
    name: parsed.name,
    describe: () => ({ localRecall: true }),
    deviceId: () => parsed.deviceId,
    ownerOf: () => parsed.owner,
    recall,
    propose: (request: MemoryProposeRequest): Promise<unknown> => backend.propose({
      id: request.entry.id,
      text: request.entry.text,
    }),
  });
}
