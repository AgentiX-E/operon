// Persistent content-addressed embedding cache for the memory-qa harness.
//
// Hybrid retrieval embeds every ingested entry once per conversation (LoCoMo)
// or per item (LongMemEval), so every repeated calibration run on the same
// corpus pays the same embedding tokens again. This benchmark-side cache keys
// each vector by the SHA-256 of its exact text and serialises IEEE-754 doubles
// losslessly (little-endian, base64), so a warm run returns byte-identical
// vectors and identical rankings while skipping the provider call. The cache
// is bounded, optional and never imported by a product package.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { inputError, sha256Hex } from './datasets.js';
import type { MemoryQaEmbedder } from './types.js';

export const MEMORY_QA_EMBEDDING_STORE_SCHEMA = 'operon.benchmark.memory-qa-embedding-store/v1';
export const MEMORY_QA_EMBEDDING_STORE_MAX_ENTRIES = 20000;

const STORE_KEY = /^[0-9a-f]{64}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export interface MemoryQaEmbeddingCacheOptions {
  readonly embedder: MemoryQaEmbedder;
  readonly storePath: string;
  readonly model: string;
  readonly maxEntries?: number;
}

export interface MemoryQaEmbeddingCacheStats {
  readonly calls: number;
  readonly textsRequested: number;
  readonly hits: number;
  readonly misses: number;
  readonly innerCalls: number;
  readonly stored: number;
  readonly capped: number;
}

export interface MemoryQaEmbeddingFlushResult {
  readonly written: boolean;
  readonly entries: number;
  readonly bytes: number;
}

export interface MemoryQaEmbeddingCache {
  readonly embedder: MemoryQaEmbedder;
  stats(): MemoryQaEmbeddingCacheStats;
  flush(): MemoryQaEmbeddingFlushResult;
}

function encodeVector(vector: readonly number[]): string {
  const bytes = Buffer.alloc(vector.length * 8);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < vector.length; index += 1) {
    view.setFloat64(index * 8, vector[index] as number, true);
  }
  return bytes.toString('base64');
}

function decodeVector(encoded: string, dimension: number, key: string): readonly number[] {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== dimension * 8) {
    throw inputError(`memory-qa embedding store ${key} has ${bytes.length} bytes, expected ${dimension * 8}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vector: number[] = [];
  for (let index = 0; index < dimension; index += 1) {
    const value = view.getFloat64(index * 8, true);
    if (!Number.isFinite(value)) {
      throw inputError(`memory-qa embedding store ${key} holds a non-finite value`);
    }
    vector.push(value);
  }
  return Object.freeze(vector);
}

function validateVector(value: unknown): readonly number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw inputError('memory-qa embedder must return non-empty finite numeric vectors');
  }
  const entries: readonly unknown[] = value;
  if (entries.some((entry) => typeof entry !== 'number' || !Number.isFinite(entry))) {
    throw inputError('memory-qa embedder must return non-empty finite numeric vectors');
  }
  return Object.freeze([...(value as readonly number[])]);
}

function loadStore(
  storePath: string,
  model: string,
): { readonly vectors: Map<string, readonly number[]>; readonly dimension: number | null } {
  const vectors = new Map<string, readonly number[]>();
  if (!existsSync(storePath)) return { vectors, dimension: null };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(storePath, 'utf8'));
  } catch (error) {
    throw inputError(`memory-qa embedding store ${storePath} is not valid JSON`, { cause: String(error) });
  }
  if (!isRecord(raw)) throw inputError('memory-qa embedding store must be a JSON object');
  if (raw.schema !== MEMORY_QA_EMBEDDING_STORE_SCHEMA) {
    throw inputError(`memory-qa embedding store schema must be ${MEMORY_QA_EMBEDDING_STORE_SCHEMA}`);
  }
  if (raw.model !== model) {
    throw inputError(`memory-qa embedding store model ${String(raw.model)} does not match ${model}`);
  }
  const dimension = raw.dimension;
  if (typeof dimension !== 'number' || !Number.isInteger(dimension) || dimension < 1) {
    throw inputError('memory-qa embedding store dimension must be a positive integer');
  }
  if (!isRecord(raw.vectors)) throw inputError('memory-qa embedding store vectors must be an object');
  for (const [key, encoded] of Object.entries(raw.vectors)) {
    if (!STORE_KEY.test(key)) {
      throw inputError(`memory-qa embedding store key ${key} is not a sha256 hex digest`);
    }
    if (typeof encoded !== 'string') {
      throw inputError(`memory-qa embedding store entry ${key} must be a base64 string`);
    }
    vectors.set(key, decodeVector(encoded, dimension, key));
  }
  return { vectors, dimension };
}

/**
 * Wrap an embedder with a bounded content-addressed cache persisted to a JSON
 * file. Vectors are validated and returned frozen; `stats()` accounts every
 * request, and `flush()` atomically rewrites the store only when new vectors
 * were admitted.
 */
export function createMemoryQaEmbeddingCache(options: unknown): MemoryQaEmbeddingCache {
  if (!isRecord(options)) throw inputError('memory-qa embedding cache needs an options object');
  const providedEmbedder = options.embedder;
  if (!isRecord(providedEmbedder) || typeof providedEmbedder.embed !== 'function') {
    throw inputError('memory-qa embedding cache embedder must provide embed(texts)');
  }
  const embedder = providedEmbedder as unknown as MemoryQaEmbedder;
  const storePath = options.storePath;
  if (typeof storePath !== 'string' || storePath.trim() === '') {
    throw inputError('memory-qa embedding storePath must be a non-empty string');
  }
  const model = options.model;
  if (typeof model !== 'string' || model.trim() === '') {
    throw inputError('memory-qa embedding cache model must be a non-empty string');
  }
  const maxEntries = options.maxEntries === undefined
    ? MEMORY_QA_EMBEDDING_STORE_MAX_ENTRIES
    : options.maxEntries;
  if (typeof maxEntries !== 'number' || !Number.isInteger(maxEntries)
    || maxEntries < 1 || maxEntries > MEMORY_QA_EMBEDDING_STORE_MAX_ENTRIES) {
    throw inputError(
      `memory-qa embedding cache maxEntries must be an integer in 1..${MEMORY_QA_EMBEDDING_STORE_MAX_ENTRIES}`,
    );
  }
  const loaded = loadStore(storePath, model);
  const vectors = loaded.vectors;
  let dimension = loaded.dimension;
  let dirty = false;
  let calls = 0;
  let textsRequested = 0;
  let misses = 0;
  let innerCalls = 0;
  let capped = 0;

  const embed = async (texts: readonly string[]): Promise<readonly (readonly number[])[]> => {
    if (!Array.isArray(texts) || texts.some((text: unknown) => typeof text !== 'string')) {
      throw inputError('memory-qa embedding cache embed needs an array of strings');
    }
    calls += 1;
    textsRequested += texts.length;
    const keys = texts.map((text) => sha256Hex(text));
    const pendingKeys = new Set<string>();
    const pending: { readonly key: string; readonly text: string }[] = [];
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index] as string;
      if (vectors.has(key) || pendingKeys.has(key)) continue;
      pendingKeys.add(key);
      pending.push({ key, text: texts[index] as string });
    }
    misses += pending.length;
    const computed = new Map<string, readonly number[]>();
    if (pending.length > 0) {
      innerCalls += 1;
      const produced: unknown = await embedder.embed(Object.freeze(pending.map((item) => item.text)));
      if (!Array.isArray(produced) || produced.length !== pending.length) {
        throw inputError('memory-qa embedder must return one vector per input text');
      }
      // Validate the whole response before admitting any vector so a malformed
      // batch leaves the cache exactly as it was.
      let nextDimension = dimension;
      const validated: readonly number[][] = pending.map((_, index) => {
        const vector = validateVector(produced[index]);
        if (nextDimension === null) nextDimension = vector.length;
        else if (vector.length !== nextDimension) {
          throw inputError('memory-qa embedder vectors must share one dimension');
        }
        return vector as number[];
      });
      for (let index = 0; index < pending.length; index += 1) {
        const vector = validated[index] as readonly number[];
        const key = (pending[index] as { readonly key: string }).key;
        computed.set(key, vector);
        if (vectors.size < maxEntries) {
          vectors.set(key, vector);
          dirty = true;
        } else {
          capped += 1;
        }
      }
      dimension = nextDimension;
    }
    return Object.freeze(keys.map(
      (key) => (computed.get(key) ?? vectors.get(key)) as readonly number[],
    ));
  };

  const stats = (): MemoryQaEmbeddingCacheStats => Object.freeze({
    calls,
    textsRequested,
    hits: textsRequested - misses,
    misses,
    innerCalls,
    stored: vectors.size,
    capped,
  });

  const flush = (): MemoryQaEmbeddingFlushResult => {
    if (!dirty) return Object.freeze({ written: false, entries: vectors.size, bytes: 0 });
    const serialized: Record<string, string> = {};
    for (const key of [...vectors.keys()].sort()) {
      serialized[key] = encodeVector(vectors.get(key) as readonly number[]);
    }
    const payload = `${JSON.stringify({
      schema: MEMORY_QA_EMBEDDING_STORE_SCHEMA,
      model,
      dimension,
      vectors: serialized,
    })}\n`;
    mkdirSync(dirname(storePath), { recursive: true });
    const temporary = `${storePath}.tmp`;
    writeFileSync(temporary, payload, 'utf8');
    renameSync(temporary, storePath);
    dirty = false;
    return Object.freeze({ written: true, entries: vectors.size, bytes: Buffer.byteLength(payload) });
  };

  return Object.freeze({
    embedder: Object.freeze({ embed }),
    stats,
    flush,
  });
}
