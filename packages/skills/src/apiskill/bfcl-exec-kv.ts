// Reference executor for upstream `MemoryAPI_kv`
// (`func_source_code/memory_kv.py` at commit 6ea5797).
//
// The key-value memory backend keeps two ordered Python dictionaries
// (`core_memory`, `archival_memory`) behind fifteen tools. Arguments pass
// through Python `str()` where upstream coerces them, length ceilings count
// Unicode code points, and both `*_key_search` tools rank keys with
// `rank_bm25`'s `BM25Plus` (k1=1.5, b=0.75, delta=1, whitespace tokenization
// with underscores mapped to spaces and ASCII lowercasing). Scores are Python
// floats, so they are boxed with `PyFloat` to keep `1.0` distinct from `1`.

import { BfclApiClass, signatures } from './bfcl-exec-base.js';
import { isObject } from './internal.js';
import { PyFloat, pyJsonDumps, pyStr } from './py-runtime.js';

export const BFCL_MEMORY_KV_MAX_CORE_MEMORY_SIZE = 7;
export const BFCL_MEMORY_KV_MAX_CORE_MEMORY_ENTRY_LENGTH = 300;
export const BFCL_MEMORY_KV_MAX_ARCHIVAL_MEMORY_SIZE = 50;
export const BFCL_MEMORY_KV_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH = 2000;

const BM25_K1 = 1.5;
const BM25_B = 0.75;
const BM25_DELTA = 1;

/** Python `str.split()` whitespace classes (adds the C0 separators and NEL). */
const PY_WHITESPACE = /[\s\u001c-\u001f\u0085]+/u;

/** Upstream `re.match(r"^[a-z]+(_[a-z0-9]+)*$", s)`: ASCII snake_case, `$` also before one trailing newline. */
const KEY_FORMAT = /^[a-z]+(_[a-z0-9]+)*\n?$/;

type MemoryMap = Record<string, string>;

function codePointLength(text: string): number {
  return [...text].length;
}

function isValidKeyFormat(text: string): boolean {
  return KEY_FORMAT.test(text);
}

function copyMemoryMap(value: unknown): MemoryMap {
  const out: MemoryMap = {};
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) out[key] = pyStr(item);
  }
  return out;
}

function hasKey(map: MemoryMap, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key);
}

/**
 * `text.replace("_", " ").lower().split()` from upstream `_similarity_search`.
 * Shared with the KV search enricher so both rank text with one tokenizer.
 */
export function tokenize(text: string): string[] {
  return text.replaceAll('_', ' ').toLowerCase().split(PY_WHITESPACE).filter((token) => token !== '');
}

/**
 * `rank_bm25.BM25Plus` with default parameters over a tokenized corpus.
 * Shared with the KV search enricher so both use one BM25Plus implementation.
 */
export class Bm25Plus {
  private readonly corpusSize: number;

  private readonly avgdl: number;

  private readonly docFreqs: Array<Map<string, number>>;

  private readonly docLen: number[];

  private readonly idf: Map<string, number>;

  constructor(corpus: string[][]) {
    this.docFreqs = [];
    this.docLen = [];
    this.idf = new Map();
    const documentFreq = new Map<string, number>();
    let totalLength = 0;
    for (const tokens of corpus) {
      this.docLen.push(tokens.length);
      totalLength += tokens.length;
      const frequencies = new Map<string, number>();
      for (const token of tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
      this.docFreqs.push(frequencies);
      for (const token of frequencies.keys()) {
        documentFreq.set(token, (documentFreq.get(token) ?? 0) + 1);
      }
    }
    this.corpusSize = corpus.length;
    if (this.corpusSize === 0) throw new Error('division by zero');
    this.avgdl = totalLength / this.corpusSize;
    for (const [token, freq] of documentFreq) {
      this.idf.set(token, Math.log((this.corpusSize + 1) / freq));
    }
  }

  /** `BM25Plus.get_scores(query)` evaluated in the same floating-point order as numpy. */
  getScores(query: string[]): number[] {
    const scores = new Array<number>(this.corpusSize).fill(0);
    for (const term of query) {
      const idf = this.idf.get(term);
      if (idf === undefined) continue;
      for (let at = 0; at < this.corpusSize; at += 1) {
        const qf = this.docFreqs[at]!.get(term) ?? 0;
        const norm = (1 - BM25_B) + (BM25_B * this.docLen[at]!) / this.avgdl;
        const denominator = BM25_K1 * norm + qf;
        scores[at]! += idf * (BM25_DELTA + (qf * (BM25_K1 + 1)) / denominator);
      }
    }
    return scores;
  }
}

/**
 * Python `items[:k]` slice semantics; non-integers raise the CPython `TypeError`.
 * Shared with the KV search enricher so both slice with Python semantics.
 */
export function sliceAtMost<T>(items: readonly T[], rawK: unknown): T[] {
  if (typeof rawK !== 'number' || !Number.isInteger(rawK)) {
    throw new TypeError('slice indices must be integers or None or have an __index__ method');
  }
  return rawK >= 0
    ? items.slice(0, rawK)
    : items.slice(0, Math.max(items.length + rawK, 0));
}

function similaritySearch(query: unknown, corpus: string[], rawK: unknown): {
  ranked_results: Array<[PyFloat, string]>;
} {
  const text = query as string;
  const index = new Bm25Plus(corpus.map(tokenize));
  const queryTokens = tokenize(text);
  const scores = index.getScores(queryTokens);
  const ranked = scores.map((score, at) => [new PyFloat(score), corpus[at]!] as [PyFloat, string]);
  ranked.sort((left, right) => right[0].value - left[0].value);
  return { ranked_results: sliceAtMost(ranked, rawK) };
}

export class MemoryAPI_kv extends BfclApiClass {
  static override signatures: ReturnType<typeof signatures> = signatures({
    core_memory_add: [['key', 'value']],
    core_memory_remove: [['key']],
    core_memory_replace: [['key', 'value']],
    core_memory_clear: [[]],
    core_memory_retrieve: [['key']],
    core_memory_list_keys: [[]],
    core_memory_key_search: [['query', 'k'], { k: 5 }],
    core_memory_retrieve_all: [[]],
    archival_memory_add: [['key', 'value']],
    archival_memory_remove: [['key']],
    archival_memory_replace: [['key', 'value']],
    archival_memory_clear: [[]],
    archival_memory_retrieve: [['key']],
    archival_memory_list_keys: [[]],
    archival_memory_key_search: [['query', 'k'], { k: 5 }],
  });

  core_memory: MemoryMap = {};

  archival_memory: MemoryMap = {};

  _loadScenario(scenario: Record<string, unknown>, _longContext?: boolean): void {
    this.core_memory = copyMemoryMap(scenario.core_memory);
    this.archival_memory = copyMemoryMap(scenario.archival_memory);
  }

  core_memory_add(rawKey: unknown, rawValue: unknown): Record<string, string> {
    const key = pyStr(rawKey);
    const value = pyStr(rawValue);
    if (Object.keys(this.core_memory).length >= BFCL_MEMORY_KV_MAX_CORE_MEMORY_SIZE) {
      return { error: 'Core memory is full. Please clear some entries.' };
    }
    if (codePointLength(value) > BFCL_MEMORY_KV_MAX_CORE_MEMORY_ENTRY_LENGTH) {
      return {
        error: 'Entry is too long. Please shorten the entry to less than '
          + `${BFCL_MEMORY_KV_MAX_CORE_MEMORY_ENTRY_LENGTH} characters.`,
      };
    }
    if (!isValidKeyFormat(key)) {
      return { error: 'Key must be in snake_case format and cannot contain spaces.' };
    }
    if (hasKey(this.core_memory, key)) return { error: 'Key name must be unique.' };
    this.core_memory[key] = value;
    return { status: 'Key-value pair added.' };
  }

  core_memory_remove(rawKey: unknown): Record<string, string> {
    if (typeof rawKey !== 'string' || !hasKey(this.core_memory, rawKey)) {
      return { error: 'Key not found.' };
    }
    delete this.core_memory[rawKey];
    return { status: 'Key removed.' };
  }

  core_memory_replace(rawKey: unknown, rawValue: unknown): Record<string, string> {
    const key = pyStr(rawKey);
    const value = pyStr(rawValue);
    if (!hasKey(this.core_memory, key)) return { error: 'Key not found.' };
    if (codePointLength(value) > BFCL_MEMORY_KV_MAX_CORE_MEMORY_ENTRY_LENGTH) {
      return {
        error: 'Entry is too long. Please shorten the entry to less than '
          + `${BFCL_MEMORY_KV_MAX_CORE_MEMORY_ENTRY_LENGTH} characters.`,
      };
    }
    this.core_memory[key] = value;
    return { status: 'Key replaced.' };
  }

  core_memory_clear(): Record<string, string> {
    this.core_memory = {};
    return { status: 'Short term memory cleared.' };
  }

  core_memory_retrieve(rawKey: unknown): Record<string, string> {
    if (typeof rawKey !== 'string' || !hasKey(this.core_memory, rawKey)) {
      return { error: 'Key not found.' };
    }
    return { value: this.core_memory[rawKey]! };
  }

  core_memory_list_keys(): { keys: string[] } {
    return { keys: Object.keys(this.core_memory) };
  }

  core_memory_key_search(query: unknown, k: unknown = 5): {
    ranked_results: Array<[PyFloat, string]>;
  } {
    return similaritySearch(query, Object.keys(this.core_memory), k);
  }

  core_memory_retrieve_all(): MemoryMap {
    return this.core_memory;
  }

  archival_memory_add(rawKey: unknown, rawValue: unknown): Record<string, string> {
    const key = pyStr(rawKey);
    const value = pyStr(rawValue);
    if (Object.keys(this.archival_memory).length >= BFCL_MEMORY_KV_MAX_ARCHIVAL_MEMORY_SIZE) {
      return { error: 'Long term memory is full. Please clear some entries.' };
    }
    if (codePointLength(value) > BFCL_MEMORY_KV_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH) {
      return {
        error: 'Entry is too long. Please shorten the entry to less than '
          + `${BFCL_MEMORY_KV_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH} characters.`,
      };
    }
    if (!isValidKeyFormat(key)) {
      return { error: 'Key must be in snake_case format and cannot contain spaces.' };
    }
    if (hasKey(this.archival_memory, key)) return { error: 'Key name must be unique.' };
    this.archival_memory[key] = value;
    return { status: 'Key added.' };
  }

  archival_memory_remove(rawKey: unknown): Record<string, string> {
    if (typeof rawKey !== 'string' || !hasKey(this.archival_memory, rawKey)) {
      return { error: 'Key not found.' };
    }
    delete this.archival_memory[rawKey];
    return { status: 'Key removed.' };
  }

  archival_memory_replace(rawKey: unknown, rawValue: unknown): Record<string, string> {
    const key = pyStr(rawKey);
    const value = pyStr(rawValue);
    if (!hasKey(this.archival_memory, key)) return { error: 'Key not found.' };
    if (codePointLength(value) > BFCL_MEMORY_KV_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH) {
      return {
        error: 'Entry is too long. Please shorten the entry to less than '
          + `${BFCL_MEMORY_KV_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH} characters.`,
      };
    }
    this.archival_memory[key] = value;
    return { status: 'Key replaced.' };
  }

  archival_memory_clear(): Record<string, string> {
    this.archival_memory = {};
    return { status: 'Long term memory cleared.' };
  }

  archival_memory_retrieve(rawKey: unknown): Record<string, string> {
    if (typeof rawKey !== 'string' || !hasKey(this.archival_memory, rawKey)) {
      return { error: 'Key not found.' };
    }
    return { value: this.archival_memory[rawKey]! };
  }

  archival_memory_list_keys(): { keys: string[] } {
    return { keys: Object.keys(this.archival_memory) };
  }

  archival_memory_key_search(query: unknown, k: unknown = 5): {
    ranked_results: Array<[PyFloat, string]>;
  } {
    return similaritySearch(query, Object.keys(this.archival_memory), k);
  }
}

/**
 * Upstream `MemoryAPI_kv._dump_core_memory_to_context()`:
 * `json.dumps(core_memory, indent=4)` (ensure_ascii) or the empty-memory hint.
 */
export function dumpBfclKvCoreMemory(coreMemory: MemoryMap): string {
  const entries = Object.entries(coreMemory);
  if (entries.length === 0) return 'There is no content in the core memory at this point.';
  const rows = entries.map(([key, value]) => `    ${pyJsonDumps(key)}: ${pyJsonDumps(value)}`);
  return `{\n${rows.join(',\n')}\n}`;
}
