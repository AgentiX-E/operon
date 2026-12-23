// Reference executor for upstream `MemoryAPI_vector`
// (`func_source_code/memory_vector.py` at commit 6ea5797).
//
// The vector memory backend keeps two `VectorStore`s (`core_memory`,
// `archival_memory`) behind twelve tools. Entries are addressed by a
// sequential integer id (`next_id`, reset by `clear`), ceilings count Unicode
// code points, and retrieval ranks every stored entry by cosine similarity
// against the query embedding (upstream uses `all-MiniLM-L6-v2` normalised
// vectors with FAISS inner product). Embeddings come from a host-injected
// service so the same executor runs with an OpenAI-compatible embedding
// endpoint or the deterministic hashed fallback; calls are asynchronous and
// must be driven through `BfclWorld.executeAsync`.

import { createHashedEmbedding } from './embedding.js';
import { BfclApiClass, signatures } from './bfcl-exec-base.js';
import type { BfclWorldServices } from './bfcl-exec-base.js';
import { isObject } from './internal.js';
import { PyFloat, pyJsonDumps, pyStr } from './py-runtime.js';

export const BFCL_MEMORY_VECTOR_MAX_CORE_MEMORY_SIZE = 7;
export const BFCL_MEMORY_VECTOR_MAX_CORE_MEMORY_ENTRY_LENGTH = 300;
export const BFCL_MEMORY_VECTOR_MAX_ARCHIVAL_MEMORY_SIZE = 50;
export const BFCL_MEMORY_VECTOR_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH = 2000;

/** Embeds a batch of texts into equal-length numeric vectors. */
export type BfclEmbedFn = (texts: readonly string[]) => Promise<ReadonlyArray<readonly number[]>>;

/** Serialised snapshot shape of one upstream `VectorStore.export()`. */
export interface BfclMemoryVectorStoreSnapshot {
  next_id: number;
  store: Record<string, string>;
}

/** Serialised snapshot shape of `MemoryAPI_vector` (both stores). */
export interface BfclMemoryVectorSnapshot {
  core_memory: BfclMemoryVectorStoreSnapshot;
  archival_memory: BfclMemoryVectorStoreSnapshot;
}

function codePointLength(text: string): number {
  return [...text].length;
}

/** L2-normalise a vector; zero or non-finite vectors pass through unchanged. */
function normalizeVector(vector: readonly number[]): readonly number[] {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) return Object.freeze([...vector]);
  return Object.freeze(vector.map((value) => value / norm));
}

function dotProduct(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length) throw new TypeError('embedding dimensions must match');
  let sum = 0;
  for (let at = 0; at < left.length; at += 1) sum += left[at]! * right[at]!;
  return sum;
}

/** Integer ids supplied by a model: only JSON integers address stored entries. */
function isStoredId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

/**
 * Upstream `VectorStore`: an ordered `id -> text` store plus lazily built
 * normalised embeddings. `_store`, `_vectors` and `_next_id` stay private like
 * the upstream underscored attributes.
 */
export class BfclVectorStore {
  max_size: number;

  max_entry_length: number;

  _store: Map<number, string>;

  _vectors: Map<number, readonly number[]>;

  _next_id: number;

  _embed: BfclEmbedFn;

  constructor(maxSize: number, maxEntryLength: number, embed: BfclEmbedFn) {
    this.max_size = maxSize;
    this.max_entry_length = maxEntryLength;
    this._store = new Map();
    this._vectors = new Map();
    this._next_id = 0;
    this._embed = embed;
  }

  setEmbedder(embed: BfclEmbedFn): void {
    this._embed = embed;
  }

  async _embedOne(text: string): Promise<readonly number[]> {
    const vectors = await this._embed([text]);
    const vector = vectors[0];
    if (vector === undefined || vector.length === 0) {
      throw new TypeError('embedding service returned no vector');
    }
    return normalizeVector(vector);
  }

  /** Embed every stored text that has no cached vector yet, in insertion order. */
  async _ensureVectors(): Promise<void> {
    const missing: Array<[number, string]> = [];
    for (const [id, text] of this._store) {
      if (!this._vectors.has(id)) missing.push([id, text]);
    }
    if (missing.length === 0) return;
    const vectors = await this._embed(missing.map(([, text]) => text));
    if (vectors.length !== missing.length) {
      throw new TypeError('embedding service returned a wrong number of vectors');
    }
    for (let at = 0; at < missing.length; at += 1) {
      const vector = vectors[at]!;
      if (vector.length === 0) throw new TypeError('embedding service returned no vector');
      this._vectors.set(missing[at]![0], normalizeVector(vector));
    }
  }

  async add(rawText: unknown): Promise<Record<string, unknown>> {
    const text = pyStr(rawText);
    if (codePointLength(text) > this.max_entry_length) {
      return { error: `Entry length exceeds maximum length of ${this.max_entry_length} characters.` };
    }
    if (this._store.size >= this.max_size) {
      return { error: `Memory size exceeds maximum size of ${this.max_size} entries.` };
    }
    const vecId = this._next_id;
    this._next_id += 1;
    const vector = await this._embedOne(text);
    this._store.set(vecId, text);
    this._vectors.set(vecId, vector);
    return { id: vecId };
  }

  remove(rawId: unknown): Record<string, string> {
    if (!isStoredId(rawId) || !this._store.has(rawId)) {
      return { error: `ID ${pyStr(rawId)} not present in store.` };
    }
    this._store.delete(rawId);
    this._vectors.delete(rawId);
    return { status: `ID ${rawId} removed from store.` };
  }

  async update(rawId: unknown, rawText: unknown): Promise<Record<string, string>> {
    if (!isStoredId(rawId) || !this._store.has(rawId)) {
      return { error: `ID ${pyStr(rawId)} not present in store.` };
    }
    const text = pyStr(rawText);
    if (codePointLength(text) > this.max_entry_length) {
      return { error: `Entry length exceeds maximum length of ${this.max_entry_length} characters.` };
    }
    const vector = await this._embedOne(text);
    this._store.set(rawId, text);
    this._vectors.set(rawId, vector);
    return { status: `ID ${rawId} updated.` };
  }

  clear(): Record<string, string> {
    this._store.clear();
    this._vectors.clear();
    this._next_id = 0;
    return { status: 'Memory cleared.' };
  }

  async retrieve(rawQuery: unknown, rawTopK: unknown = 5): Promise<{ result: unknown[] }> {
    if (this._store.size === 0) return { result: [] };
    await this._ensureVectors();
    const query = await this._embedOne(pyStr(rawQuery));
    const scored = [...this._store.entries()].map(([id, text]) => ({
      id,
      text,
      score: dotProduct(query, this._vectors.get(id)!),
    }));
    scored.sort((left, right) => (right.score - left.score) || (left.id - right.id));
    const rawLimit = typeof rawTopK === 'number' ? rawTopK : Number(rawTopK);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(0, Math.min(Math.trunc(rawLimit), scored.length)) : 0;
    return {
      result: scored.slice(0, limit).map((entry) => ({
        id: entry.id,
        similarity_score: new PyFloat(entry.score),
        text: entry.text,
      })),
    };
  }

  retrieveAll(): { result: Array<{ id: number; text: string }> } {
    return {
      result: [...this._store.entries()].map(([id, text]) => ({ id, text })),
    };
  }

  export(): BfclMemoryVectorStoreSnapshot {
    const store: Record<string, string> = {};
    for (const [id, text] of this._store) store[String(id)] = text;
    return { next_id: this._next_id, store };
  }

  loadFromSnapshot(snapshot: unknown): void {
    this._store = new Map();
    this._vectors = new Map();
    this._next_id = 0;
    if (!isObject(snapshot)) return;
    const nextId = snapshot.next_id;
    if (typeof nextId === 'number' && Number.isInteger(nextId) && nextId >= 0) this._next_id = nextId;
    const store = snapshot.store;
    if (!isObject(store)) return;
    const ids = Object.keys(store)
      .map((key) => Number(key))
      .filter((id) => Number.isInteger(id))
      .sort((left, right) => left - right);
    for (const id of ids) {
      this._store.set(id, pyStr(store[String(id)]));
    }
  }
}

export class MemoryAPI_vector extends BfclApiClass {
  static override signatures: ReturnType<typeof signatures> = signatures({
    core_memory_add: [['text']],
    core_memory_remove: [['vec_id']],
    core_memory_update: [['vec_id', 'new_text']],
    core_memory_clear: [[]],
    core_memory_retrieve: [['query', 'top_k'], { top_k: 5 }],
    core_memory_retrieve_all: [[]],
    archival_memory_add: [['text']],
    archival_memory_remove: [['vec_id']],
    archival_memory_update: [['vec_id', 'new_text']],
    archival_memory_clear: [[]],
    archival_memory_retrieve: [['query', 'top_k'], { top_k: 5 }],
    archival_memory_retrieve_all: [[]],
  });

  core_memory: BfclVectorStore;

  archival_memory: BfclVectorStore;

  constructor() {
    super();
    const fallback = createHashedEmbedding().embed;
    this.core_memory = new BfclVectorStore(
      BFCL_MEMORY_VECTOR_MAX_CORE_MEMORY_SIZE,
      BFCL_MEMORY_VECTOR_MAX_CORE_MEMORY_ENTRY_LENGTH,
      fallback,
    );
    this.archival_memory = new BfclVectorStore(
      BFCL_MEMORY_VECTOR_MAX_ARCHIVAL_MEMORY_SIZE,
      BFCL_MEMORY_VECTOR_MAX_ARCHIVAL_MEMORY_ENTRY_LENGTH,
      fallback,
    );
  }

  override _configureServices(services: BfclWorldServices): void {
    if (services.embed !== undefined) {
      this.core_memory.setEmbedder(services.embed);
      this.archival_memory.setEmbedder(services.embed);
    }
  }

  _loadScenario(scenario: Record<string, unknown>, _longContext?: boolean): void {
    this.core_memory.loadFromSnapshot(scenario.core_memory);
    this.archival_memory.loadFromSnapshot(scenario.archival_memory);
  }

  /** Snapshot in upstream `_flush_memory_to_local_file` shape. */
  _exportMemoryState(): BfclMemoryVectorSnapshot {
    return {
      core_memory: this.core_memory.export(),
      archival_memory: this.archival_memory.export(),
    };
  }

  core_memory_add(text: unknown): Promise<Record<string, unknown>> {
    return this.core_memory.add(text);
  }

  core_memory_remove(vecId: unknown): Record<string, string> {
    return this.core_memory.remove(vecId);
  }

  core_memory_update(vecId: unknown, newText: unknown): Promise<Record<string, string>> {
    return this.core_memory.update(vecId, newText);
  }

  core_memory_clear(): Record<string, string> {
    return this.core_memory.clear();
  }

  core_memory_retrieve(query: unknown, topK: unknown = 5): Promise<{ result: unknown[] }> {
    return this.core_memory.retrieve(query, topK);
  }

  core_memory_retrieve_all(): { result: Array<{ id: number; text: string }> } {
    return this.core_memory.retrieveAll();
  }

  archival_memory_add(text: unknown): Promise<Record<string, unknown>> {
    return this.archival_memory.add(text);
  }

  archival_memory_remove(vecId: unknown): Record<string, string> {
    return this.archival_memory.remove(vecId);
  }

  archival_memory_update(vecId: unknown, newText: unknown): Promise<Record<string, string>> {
    return this.archival_memory.update(vecId, newText);
  }

  archival_memory_clear(): Record<string, string> {
    return this.archival_memory.clear();
  }

  archival_memory_retrieve(query: unknown, topK: unknown = 5): Promise<{ result: unknown[] }> {
    return this.archival_memory.retrieve(query, topK);
  }

  archival_memory_retrieve_all(): { result: Array<{ id: number; text: string }> } {
    return this.archival_memory.retrieveAll();
  }
}

/**
 * Upstream `MemoryAPI_vector._dump_core_memory_to_context()`:
 * `json.dumps(self.core_memory._store, indent=4)` with integer keys rendered as
 * strings (`{}` when empty, since `VectorStore` defines no truthiness hook).
 */
export function dumpBfclVectorCoreMemory(entries: ReadonlyArray<readonly [number, string]>): string {
  if (entries.length === 0) return '{}';
  const rows = entries.map(([id, text]) => `    ${pyJsonDumps(String(id))}: ${pyJsonDumps(text)}`);
  return `{\n${rows.join(',\n')}\n}`;
}
