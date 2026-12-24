// Managed archival writer for the BFCL v4 `memory_kv` backend.
//
// The upstream key-value store keeps two Python dictionaries of at most 50
// archival entries of at most 2000 code points each, addresses entries by a
// model-chosen `snake_case` key, and searches only keys (BM25Plus over key
// tokens) while retrieving a value needs the exact key. Measured runs showed
// the model spending turns on key naming, character counting and "Key not
// found." retries, scoring 91/155. This module mirrors the managed archival
// writer that took `memory_vector` from 0.66 to 0.96:
//
// - the model sends one verbatim `archival_memory_add` per user message and
//   the host owns entry keys and splitting;
// - text is appended to the running entry (the highest `turn_<n>_...` key,
//   resumed from the snapshot a new conversation starts with) with a single
//   newline separator while it fits in the entry limit;
// - when it does not fit, the running entry is filled to the limit at a word
//   boundary by `archival_memory_replace` and the exact remaining suffix opens
//   the next entry (split again if the suffix alone exceeds the limit);
// - every new entry key is `turn_<seq>_<content keywords>` where the keywords
//   are the first distinct content tokens of the stored chunk, so the
//   upstream `archival_memory_key_search` (which ranks keys only) can find the
//   entry by the words the user used;
// - `archival_memory_replace`, `archival_memory_remove` and
//   `archival_memory_clear` still reach the store and keep the running-entry
//   cursor consistent when they touch it;
// - store errors (for example the 50-entry ceiling) are returned verbatim in
//   the upstream JSON shape.

import { parseBfclCallString } from './bfcl-call-string.js';
import { splitBfclArchivalText } from './bfcl-vector-packing.js';
import { isObject } from './internal.js';
import { resultString } from './py-runtime.js';
import type { ParsedBfclCall } from '../types.js';

export const BFCL_MANAGED_KV_ENTRY_LIMIT = 2000;
export const BFCL_MANAGED_KV_MIN_SPLIT_ROOM = 16;
export const BFCL_MANAGED_KV_KEYWORD_LIMIT = 8;

const MAX_KEYWORD_LENGTH = 24;
const TURN_KEY = /^turn_(\d+)_/;

const STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'had',
  'was', 'were', 'are', 'you', 'your', 'about', 'into', 'over', 'after', 'before',
  'they', 'them', 'their', 'there', 'then', 'than', 'when', 'what', 'which', 'who',
  'will', 'would', 'could', 'should', 'been', 'being', 'also', 'just', 'very', 'some',
  'any', 'not', 'but', 'his', 'her', 'its', 'our', 'out', 'too', 'can', 'did',
  'does', 'done', 'said', 'say', 'says', 'one', 'two', 'all', 'more', 'most',
  'other', 'such', 'only', 'own', 'same', 'each', 'few', 'how', 'why', 'where',
  'while', 'because', 'between', 'through', 'during', 'above', 'below', 'again',
  'further', 'once', 'here', 'both', 'off', 'per', 'via', 'may', 'might', 'must',
]);

/** The subset of `MemoryAPI_kv` the managed writer drives. */
export interface BfclManagedKvStore {
  archival_memory: Record<string, string>;
  archival_memory_add(key: unknown, value: unknown): Record<string, string>;
  archival_memory_replace(key: unknown, value: unknown): Record<string, string>;
  archival_memory_remove(key: unknown): Record<string, string>;
  archival_memory_clear(): Record<string, string>;
}

export interface BfclManagedKvPackerOptions {
  store: BfclManagedKvStore;
  entryLimit?: number;
  keywordLimit?: number;
}

export interface BfclManagedKvPacker {
  /** Handle one model call string; `null` means "not intercepted". */
  handle(callString: unknown): string | null;
  /** Current running-entry key and its code-point length. */
  active(): { key: string | null; length: number };
}

/**
 * Build the managed entry key `turn_<seq>_<keywords>`: lowercased ASCII
 * alphanumeric content tokens of at least three characters that are not
 * stopwords, de-duplicated and clipped to 24 characters. When the text holds
 * more distinct tokens than `keywordLimit`, the selection samples evenly
 * across the whole text (first and last tokens included) so an appended
 * multi-message entry stays searchable by later messages. An empty selection
 * falls back to `note`.
 */
export function buildBfclKvEntryKey(
  seq: number,
  text: string,
  keywordLimit: number = BFCL_MANAGED_KV_KEYWORD_LIMIT,
): string {
  const words: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || STOPWORDS.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    words.push(raw.slice(0, MAX_KEYWORD_LENGTH));
  }
  if (words.length === 0) return `turn_${seq}_note`;
  const picked: string[] = [];
  if (words.length <= keywordLimit) {
    picked.push(...words);
  } else {
    for (let at = 0; at < keywordLimit; at += 1) {
      picked.push(words[Math.floor((at * words.length) / keywordLimit)]!);
    }
  }
  return `turn_${seq}_${picked.join('_')}`;
}

const hasOwn = (object: object, key: PropertyKey): boolean => (
  Object.prototype.hasOwnProperty.call(object, key)
);

function pointsLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function isErrorOutcome(outcome: unknown): boolean {
  return isObject(outcome) && typeof outcome.error === 'string';
}

/** Two-argument call in either positional or keyword form. */
function pairArguments(
  call: ParsedBfclCall,
  first: string,
  second: string,
): { ok: boolean; first: unknown; second: unknown } {
  const positional = call.positional;
  const keywords = call.keywords;
  const names = Object.keys(keywords);
  if (positional.length === 2 && names.length === 0) {
    return { ok: true, first: positional[0], second: positional[1] };
  }
  if (positional.length === 0 && names.length === 2
    && hasOwn(keywords, first) && hasOwn(keywords, second)) {
    return { ok: true, first: keywords[first], second: keywords[second] };
  }
  return { ok: false, first: undefined, second: undefined };
}

/** One-argument call in either positional or keyword form. */
function singleArgument(call: ParsedBfclCall, name: string): { ok: boolean; value: unknown } {
  const positional = call.positional;
  const keywords = call.keywords;
  const names = Object.keys(keywords);
  if (positional.length === 1 && names.length === 0) {
    return { ok: true, value: positional[0] };
  }
  if (positional.length === 0 && names.length === 1 && hasOwn(keywords, name)) {
    return { ok: true, value: keywords[name] };
  }
  return { ok: false, value: undefined };
}

export function createBfclManagedKvPacker(
  options: BfclManagedKvPackerOptions,
): BfclManagedKvPacker {
  if (!isObject(options) || !isObject(options.store)) {
    throw new TypeError('createBfclManagedKvPacker needs a store object');
  }
  const store = options.store;
  for (const method of [
    'archival_memory_add', 'archival_memory_replace',
    'archival_memory_remove', 'archival_memory_clear',
  ] as const) {
    if (typeof store[method] !== 'function') {
      throw new TypeError(`managed kv store is missing ${method}`);
    }
  }
  const entryLimit = options.entryLimit === undefined
    ? BFCL_MANAGED_KV_ENTRY_LIMIT : options.entryLimit;
  if (!Number.isInteger(entryLimit) || entryLimit < 2) {
    throw new TypeError('entryLimit must be an integer >= 2');
  }
  const keywordLimit = options.keywordLimit === undefined
    ? BFCL_MANAGED_KV_KEYWORD_LIMIT : options.keywordLimit;
  if (!Number.isInteger(keywordLimit) || keywordLimit < 1) {
    throw new TypeError('keywordLimit must be a positive integer');
  }
  let active: { key: string; seq: number; text: string } | null = null;
  let nextSeq = 1;
  for (const key of Object.keys(store.archival_memory)) {
    const match = TURN_KEY.exec(key);
    if (match === null) continue;
    const seq = Number(match[1]);
    if (seq >= nextSeq) {
      nextSeq = seq + 1;
      active = { key, seq, text: store.archival_memory[key]! };
    }
  }

  const appendChunks = (text: string): string => {
    let rest = text;
    for (;;) {
      let chunk = rest;
      let tail = '';
      if (pointsLength(rest) > entryLimit) {
        const split = splitBfclArchivalText(rest, entryLimit);
        chunk = split.head;
        tail = split.tail;
      }
      const seq = nextSeq;
      const key = buildBfclKvEntryKey(seq, chunk, keywordLimit);
      const outcome = store.archival_memory_add(key, chunk);
      if (isErrorOutcome(outcome)) return resultString(outcome);
      nextSeq = seq + 1;
      active = { key, seq, text: chunk };
      if (tail === '') return resultString(outcome);
      rest = tail;
    }
  };

  /**
   * Store `candidate` as the running entry: rename the key when the content
   * keywords changed (`add` the new key, then `remove` the old one), or
   * replace in place when the key is unchanged or the rename is rejected
   * (for example a full store cannot take a new key while an in-place replace
   * is always accepted). Returns the upstream error JSON or `null` on success.
   */
  const replaceInPlace = (key: string, candidate: string): string | null => {
    const outcome = store.archival_memory_replace(key, candidate);
    if (isErrorOutcome(outcome)) return resultString(outcome);
    active!.text = candidate;
    return null;
  };

  const writeActive = (candidate: string): string | null => {
    const current = active!;
    const newKey = buildBfclKvEntryKey(current.seq, candidate, keywordLimit);
    if (newKey === current.key) return replaceInPlace(current.key, candidate);
    const added = store.archival_memory_add(newKey, candidate);
    if (isErrorOutcome(added)) return replaceInPlace(current.key, candidate);
    store.archival_memory_remove(current.key);
    current.key = newKey;
    current.text = candidate;
    return null;
  };

  const handleAdd = (value: string): string => {
    const current = active;
    if (current !== null) {
      const activeLength = pointsLength(current.text);
      const length = pointsLength(value);
      const candidateLength = activeLength === 0 ? length : activeLength + 1 + length;
      if (candidateLength <= entryLimit) {
        const candidate = activeLength === 0 ? value : `${current.text}\n${value}`;
        const failure = writeActive(candidate);
        return failure ?? resultString({ status: 'Key replaced.' });
      }
      const room = entryLimit - activeLength - 1;
      if (room >= BFCL_MANAGED_KV_MIN_SPLIT_ROOM) {
        const split = splitBfclArchivalText(value, room);
        const candidate = `${current.text}\n${split.head}`;
        const failure = writeActive(candidate);
        if (failure !== null) return failure;
        return appendChunks(split.tail);
      }
    }
    return appendChunks(value);
  };

  return {
    handle(callString: unknown): string | null {
      let call: ParsedBfclCall;
      try {
        call = parseBfclCallString(callString);
      } catch {
        return null;
      }
      if (call.name === 'archival_memory_add') {
        const args = pairArguments(call, 'key', 'value');
        if (!args.ok || typeof args.first !== 'string' || typeof args.second !== 'string') {
          return null;
        }
        return handleAdd(args.second);
      }
      if (call.name === 'archival_memory_replace') {
        const args = pairArguments(call, 'key', 'value');
        if (!args.ok || typeof args.first !== 'string' || typeof args.second !== 'string') {
          return null;
        }
        const outcome = store.archival_memory_replace(args.first, args.second);
        if (active !== null && args.first === active.key && !isErrorOutcome(outcome)) {
          active.text = args.second;
        }
        return resultString(outcome);
      }
      if (call.name === 'archival_memory_remove') {
        const arg = singleArgument(call, 'key');
        if (!arg.ok || typeof arg.value !== 'string') return null;
        const outcome = store.archival_memory_remove(arg.value);
        if (active !== null && arg.value === active.key && !isErrorOutcome(outcome)) {
          active = null;
        }
        return resultString(outcome);
      }
      if (call.name === 'archival_memory_clear') {
        if (call.positional.length !== 0 || Object.keys(call.keywords).length !== 0) return null;
        active = null;
        return resultString(store.archival_memory_clear());
      }
      return null;
    },
    active(): { key: string | null; length: number } {
      return active === null
        ? { key: null, length: 0 }
        : { key: active.key, length: pointsLength(active.text) };
    },
  };
}
