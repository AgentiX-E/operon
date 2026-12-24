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
//
// With `rank: 'value'` the enricher replaces the key-only order with a
// BM25Plus ranking over every stored entry's key and value tokens, using the
// same tokenizer, BM25Plus parameters and Python `[:k]` slicing as the
// upstream executor, so a query word that appears only in an entry's text can
// still surface that entry. The default `rank: 'key'` keeps the upstream order.

import { parseBfclCallString } from './bfcl-call-string.js';
import { Bm25Plus, sliceAtMost, tokenize } from './bfcl-exec-kv.js';
import { isObject } from './internal.js';
import { PyFloat, resultString } from './py-runtime.js';
import type { ParsedBfclCall } from '../types.js';

/** The subset of `MemoryAPI_kv` the search enricher drives. */
export interface BfclKvSearchStore {
  archival_memory: Record<string, string>;
  archival_memory_key_search(query: unknown, k?: unknown): { ranked_results: Array<[unknown, string]> };
}

export type BfclKvSearchRank = 'key' | 'value';

export interface BfclKvSearchValuesOptions {
  store: BfclKvSearchStore;
  /** `key` keeps the upstream key-only BM25 order; `value` ranks stored entries by key-and-value BM25Plus. */
  rank?: BfclKvSearchRank;
}

export interface BfclKvSearchValues {
  /** Handle one model call string; `null` means "not intercepted". */
  handle(callString: unknown): string | null;
}

const hasOwn = (object: object, key: PropertyKey): boolean => (
  Object.prototype.hasOwnProperty.call(object, key)
);

/** Upstream `archival_memory_key_search` signature default for `k`. */
const DEFAULT_SEARCH_K = 5;

/** BM25Plus over every stored entry's key and value tokens, sliced with Python `[:k]` semantics. */
function valueRankedKeys(
  store: BfclKvSearchStore,
  query: string,
  rawK: unknown,
): Array<[PyFloat, string]> {
  const keys = Object.keys(store.archival_memory);
  const corpus = keys.map((key) => tokenize(`${key} ${store.archival_memory[key]!}`));
  const index = new Bm25Plus(corpus);
  const scores = index.getScores(tokenize(query));
  const ranked = scores.map((score, at) => [new PyFloat(score), keys[at]!] as [PyFloat, string]);
  ranked.sort((left, right) => right[0].value - left[0].value);
  return sliceAtMost(ranked, rawK === undefined ? DEFAULT_SEARCH_K : rawK);
}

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
  const rank = options.rank === undefined ? 'key' : options.rank;
  if (rank !== 'key' && rank !== 'value') throw new TypeError('kv search rank must be key or value');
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
      let ranked: Array<[unknown, string]>;
      if (rank === 'value') {
        ranked = valueRankedKeys(store, args.query, args.k);
      } else {
        const outcome = args.k === undefined
          ? store.archival_memory_key_search(args.query)
          : store.archival_memory_key_search(args.query, args.k);
        ranked = outcome.ranked_results;
      }
      const results = ranked.map(([, key]) => ({ key, value: store.archival_memory[key]! }));
      return resultString({ ranked_results: ranked, results });
    },
  };
}
