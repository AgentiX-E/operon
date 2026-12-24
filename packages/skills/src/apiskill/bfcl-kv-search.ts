// Inline search values for the BFCL v4 `memory_kv` backend.
//
// Upstream `archival_memory_key_search(query, k)` ranks keys only (BM25Plus
// over key tokens) and returns `{ranked_results: [[score, key], ...]}`; reading
// the stored text then needs one `archival_memory_retrieve(key)` call per key.
// With a 20-step turn budget, a search that returns ten keys can exhaust the
// turn before the model writes its answer (measured: 7 of 9 failures in the
// managed-writer student arm were `agentic:no_last_message`) and each read
// re-sends the full entry to the model. This enricher keeps the upstream
// `ranked_results` field byte-for-byte and adds `results`, the same keys in
// the same order with their stored value, so one search call supplies the
// evidence.
//
// Only well-formed `archival_memory_key_search` calls are intercepted; a
// malformed call (wrong arity, non-string query, non-integer k, unknown
// keyword) returns `null` and keeps the upstream executor's error text.

import { parseBfclCallString } from './bfcl-call-string.js';
import { isObject } from './internal.js';
import { resultString } from './py-runtime.js';
import type { ParsedBfclCall } from '../types.js';

/** The subset of `MemoryAPI_kv` the search enricher drives. */
export interface BfclKvSearchStore {
  archival_memory: Record<string, string>;
  archival_memory_key_search(query: unknown, k?: unknown): { ranked_results: Array<[unknown, string]> };
}

export interface BfclKvSearchValuesOptions {
  store: BfclKvSearchStore;
}

export interface BfclKvSearchValues {
  /** Handle one model call string; `null` means "not intercepted". */
  handle(callString: unknown): string | null;
}

const hasOwn = (object: object, key: PropertyKey): boolean => (
  Object.prototype.hasOwnProperty.call(object, key)
);

/** `query` and optional `k` in positional or keyword form; `undefined` means malformed. */
function searchArguments(call: ParsedBfclCall): { ok: boolean; query: unknown; k: unknown } {
  const positional = call.positional;
  const keywords = call.keywords;
  const names = Object.keys(keywords);
  if (names.length === 0 && (positional.length === 1 || positional.length === 2)) {
    return { ok: true, query: positional[0], k: positional[1] };
  }
  if (positional.length === 0 && (names.length === 1 || names.length === 2)
    && hasOwn(keywords, 'query')
    && (names.length === 1 || hasOwn(keywords, 'k'))) {
    return { ok: true, query: keywords.query, k: keywords.k };
  }
  return { ok: false, query: undefined, k: undefined };
}

export function createBfclKvSearchValues(options: BfclKvSearchValuesOptions): BfclKvSearchValues {
  if (!isObject(options) || !isObject(options.store)) {
    throw new TypeError('createBfclKvSearchValues needs a store object');
  }
  const store = options.store;
  if (typeof store.archival_memory_key_search !== 'function') {
    throw new TypeError('managed kv search store is missing archival_memory_key_search');
  }
  if (!isObject(store.archival_memory)) {
    throw new TypeError('managed kv search store is missing archival_memory');
  }
  return {
    handle(callString: unknown): string | null {
      let call: ParsedBfclCall;
      try {
        call = parseBfclCallString(callString);
      } catch {
        return null;
      }
      if (call.name !== 'archival_memory_key_search') return null;
      const args = searchArguments(call);
      if (!args.ok || typeof args.query !== 'string') return null;
      if (args.k !== undefined && (typeof args.k !== 'number' || !Number.isInteger(args.k))) return null;
      const outcome = args.k === undefined
        ? store.archival_memory_key_search(args.query)
        : store.archival_memory_key_search(args.query, args.k);
      const ranked = outcome.ranked_results;
      const results = ranked.map(([, key]) => ({ key, value: store.archival_memory[key]! }));
      return resultString({ ranked_results: ranked, results });
    },
  };
}
