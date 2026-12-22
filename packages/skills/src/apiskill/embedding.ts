// Provider-agnostic embedding client with rate-limit-aware retries.
//
// Any endpoint that speaks the OpenAI-compatible `/embeddings` shape (Zhipu,
// OpenAI or a compatible gateway) is driven through this one client. HTTP 429
// is a rate limit, not an exhausted account: the client honours Retry-After,
// backs off exponentially with jitter and only fails once its retry budget is
// spent. The API key enters the Authorization header and never appears in
// errors or stats. A deterministic hashed embedder is provided as an offline
// fallback so the hybrid retrieval path runs without a provider.

import {
  API_SKILL_ERRORS, ApiSkillError, inputError, isObject, readBoundedText, cancelResponseBody,
} from './internal.js';
import type { ResponseLike } from './internal.js';
import { buildEndpointUrl, normalizeHttpHeaders, positiveIntOption } from './chat.js';
import type { EmbeddingClient } from '../types.js';

export const API_SKILL_EMBEDDING_SCHEMA = 'operon.apiskill.embedding/v1';
export const EMBEDDING_DEFAULTS = Object.freeze({
  path: '/embeddings',
  maxBatch: 64,
  maxRetries: 4,
  baseDelayMs: 250,
  maxDelayMs: 8000,
  timeoutMs: 30000,
  maxResponseBytes: 8388608,
});

interface FetchResponse extends ResponseLike {
  status: number;
}

type FetchLike = (url: string, init: RequestInit) => Promise<FetchResponse>;
type SleepImpl = (ms: number) => unknown;
type RandomImpl = () => number;

interface EmbeddingClientOptions {
  model?: unknown;
  baseUrl?: unknown;
  path?: unknown;
  apiKey?: unknown;
  headers?: unknown;
  maxBatch?: unknown;
  maxRetries?: unknown;
  baseDelayMs?: unknown;
  maxDelayMs?: unknown;
  timeoutMs?: unknown;
  maxResponseBytes?: unknown;
  maxTotalTokens?: unknown;
  fetchImpl?: unknown;
  sleep?: unknown;
  random?: unknown;
}

interface HashedEmbeddingOptions {
  dimensions?: unknown;
}

interface HashedEmbedding {
  schema: string;
  model: string;
  dimensions: number;
  embed(texts: unknown): Promise<ReadonlyArray<ReadonlyArray<number>>>;
}

interface HeaderLike {
  get(name: string): unknown;
}

function isFetchLike(value: unknown): value is FetchLike {
  return typeof value === 'function';
}

function isSleepImpl(value: unknown): value is SleepImpl {
  return typeof value === 'function';
}

function isRandomImpl(value: unknown): value is RandomImpl {
  return typeof value === 'function';
}

function isHeaderLike(value: unknown): value is HeaderLike {
  return isObject(value) && typeof value.get === 'function';
}

function isNumberVector(value: unknown): value is ReadonlyArray<number> {
  return Array.isArray(value) && value.length > 0
    && value.every((entry: unknown) => typeof entry === 'number' && Number.isFinite(entry));
}

function nonNegativeIntOption(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw inputError(`${label} must be a non-negative integer`);
  }
  return value;
}

function requireTexts(texts: unknown): string[] {
  if (!Array.isArray(texts) || texts.length === 0) {
    throw inputError('embed needs a non-empty array of non-empty strings');
  }
  const list: readonly unknown[] = texts;
  const out: string[] = [];
  for (const text of list) {
    if (typeof text !== 'string' || text.trim() === '') {
      throw inputError('embed needs a non-empty array of non-empty strings');
    }
    out.push(text);
  }
  return out;
}

function retryAfterMs(response: unknown, maxDelayMs: number): number | null {
  const headers = isObject(response) ? response.headers : null;
  const raw = isHeaderLike(headers) ? headers.get('retry-after') : null;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(maxDelayMs, Math.round(seconds * 1000));
}

/**
 * Build an embedding client. Required: `baseUrl`, `model`. Optional: `path`,
 * `apiKey`, `headers`, `maxBatch`, `maxRetries`, `baseDelayMs`, `maxDelayMs`,
 * `timeoutMs`, `maxResponseBytes`, `maxTotalTokens`, `fetchImpl`, `sleep`,
 * `random`.
 */
export function createEmbeddingClient(options: EmbeddingClientOptions = {}): EmbeddingClient {
  if (!isObject(options)) throw inputError('createEmbeddingClient needs an options object');
  const model = options.model;
  if (typeof model !== 'string' || model.trim() === '') throw inputError('model must be a non-empty string');
  const modelName = model.trim();
  const baseUrl = options.baseUrl;
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw inputError('baseUrl must be a non-empty string');
  }
  const path = options.path === undefined ? EMBEDDING_DEFAULTS.path : options.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('#')) {
    throw inputError('path must start with / and contain no query or fragment');
  }
  const url = buildEndpointUrl(baseUrl.trim(), path);
  const apiKey = options.apiKey;
  if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.trim() === '')) {
    throw inputError('apiKey must be a non-empty string when provided');
  }
  const maxBatch = positiveIntOption(
    options.maxBatch === undefined ? EMBEDDING_DEFAULTS.maxBatch : options.maxBatch, 'maxBatch',
  );
  const maxRetries = nonNegativeIntOption(
    options.maxRetries === undefined ? EMBEDDING_DEFAULTS.maxRetries : options.maxRetries, 'maxRetries',
  );
  const baseDelayMs = nonNegativeIntOption(
    options.baseDelayMs === undefined ? EMBEDDING_DEFAULTS.baseDelayMs : options.baseDelayMs, 'baseDelayMs',
  );
  const maxDelayMs = positiveIntOption(
    options.maxDelayMs === undefined ? EMBEDDING_DEFAULTS.maxDelayMs : options.maxDelayMs, 'maxDelayMs',
  );
  const timeoutMs = positiveIntOption(
    options.timeoutMs === undefined ? EMBEDDING_DEFAULTS.timeoutMs : options.timeoutMs, 'timeoutMs',
  );
  const maxResponseBytes = positiveIntOption(
    options.maxResponseBytes === undefined ? EMBEDDING_DEFAULTS.maxResponseBytes : options.maxResponseBytes,
    'maxResponseBytes',
  );
  const rawMaxTotalTokens = options.maxTotalTokens === undefined ? null : options.maxTotalTokens;
  const maxTotalTokens = rawMaxTotalTokens === null ? null : positiveIntOption(rawMaxTotalTokens, 'maxTotalTokens');
  const rawFetchImpl = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (!isFetchLike(rawFetchImpl)) throw inputError('fetchImpl must be a function');
  const fetchImpl = rawFetchImpl;
  const rawSleep = options.sleep === undefined
    ? (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); })
    : options.sleep;
  if (!isSleepImpl(rawSleep)) throw inputError('sleep must be a function');
  const sleep = rawSleep;
  const rawRandom = options.random === undefined ? Math.random : options.random;
  if (!isRandomImpl(rawRandom)) throw inputError('random must be a function');
  const random = rawRandom;

  const requestHeaders: Record<string, string> = { ...normalizeHttpHeaders(options.headers), 'content-type': 'application/json' };
  if (apiKey !== undefined) requestHeaders.authorization = `Bearer ${apiKey.trim()}`;

  let requests = 0;
  let retries = 0;
  let rateLimited = 0;
  let embeddedTexts = 0;
  let totalTokens = 0;

  const stats = (): ReturnType<EmbeddingClient['stats']> => Object.freeze({
    schema: API_SKILL_EMBEDDING_SCHEMA,
    model: modelName,
    requests,
    retries,
    rateLimited,
    embeddedTexts,
    totalTokens,
    maxTotalTokens,
    remainingTokens: maxTotalTokens === null ? null : Math.max(0, maxTotalTokens - totalTokens),
  });

  const backoff = (attempt: number): number => Math.min(
    maxDelayMs,
    Math.round(baseDelayMs * (2 ** attempt) * (0.5 + Math.max(0, Math.min(1, random())))),
  );

  function delayForRetry(response: unknown, attempt: number): number {
    const retryAfter = retryAfterMs(response, maxDelayMs);
    return retryAfter === null ? backoff(attempt) : retryAfter;
  }

  async function readVectors(response: ResponseLike, batchLength: number): Promise<Array<Array<number>>> {
    let text: string;
    try {
      const bounded = await readBoundedText(response, maxResponseBytes);
      if (bounded.exceeded) {
        throw new ApiSkillError(
          API_SKILL_ERRORS.EMBEDDING_RESPONSE,
          `embedding response exceeds ${maxResponseBytes} bytes`,
        );
      }
      text = bounded.text;
    } catch (error) {
      if (error instanceof ApiSkillError) throw error;
      throw new ApiSkillError(
        API_SKILL_ERRORS.EMBEDDING_RESPONSE,
        `embedding response could not be read: ${String(error)}`,
      );
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ApiSkillError(API_SKILL_ERRORS.EMBEDDING_RESPONSE, 'embedding response is not JSON');
    }
    const root: Record<string, unknown> = isObject(data) ? data : {};
    const rows: readonly unknown[] | null = Array.isArray(root.data) ? root.data : null;
    if (rows === null || rows.length !== batchLength) {
      throw new ApiSkillError(
        API_SKILL_ERRORS.EMBEDDING_RESPONSE,
        'embedding response must carry one vector per input',
      );
    }
    const ordered: Array<Array<number>> = new Array(batchLength);
    for (const row of rows) {
      if (!isObject(row)) {
        throw new ApiSkillError(
          API_SKILL_ERRORS.EMBEDDING_RESPONSE,
          'embedding response row is malformed or duplicated',
        );
      }
      const index = row.index;
      const embedding = row.embedding;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= batchLength
        || ordered[index] !== undefined || !isNumberVector(embedding)) {
        throw new ApiSkillError(
          API_SKILL_ERRORS.EMBEDDING_RESPONSE,
          'embedding response row is malformed or duplicated',
        );
      }
      ordered[index] = [...embedding];
    }
    if (isObject(root.usage)) {
      const prompt = typeof root.usage.prompt_tokens === 'number' && Number.isFinite(root.usage.prompt_tokens)
        ? root.usage.prompt_tokens : 0;
      const total = typeof root.usage.total_tokens === 'number' && Number.isFinite(root.usage.total_tokens)
        ? root.usage.total_tokens : prompt;
      totalTokens += total;
    }
    return ordered;
  }

  async function requestBatch(batch: string[]): Promise<Array<ReadonlyArray<number>>> {
    for (let attempt = 0; ; attempt += 1) {
      if (maxTotalTokens !== null && totalTokens >= maxTotalTokens) {
        throw new ApiSkillError(
          API_SKILL_ERRORS.BUDGET,
          `embedding token budget of ${maxTotalTokens} is exhausted`,
        );
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response: FetchResponse;
      try {
        requests += 1;
        response = await fetchImpl(url, {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify({ model: modelName, input: batch }),
          signal: controller.signal,
        });
      } catch (error) {
        clearTimeout(timer);
        if (attempt < maxRetries) {
          retries += 1;
          await sleep(delayForRetry(null, attempt));
          continue;
        }
        const reason = controller.signal.aborted ? `timed out after ${timeoutMs}ms` : 'failed';
        throw new ApiSkillError(
          API_SKILL_ERRORS.EMBEDDING_HTTP,
          `embedding request ${reason}: ${String(error)}`,
        );
      }
      if (response.status < 200 || response.status >= 300) {
        clearTimeout(timer);
        await cancelResponseBody(response);
        if (response.status === 429) {
          rateLimited += 1;
          if (attempt < maxRetries) {
            retries += 1;
            await sleep(delayForRetry(response, attempt));
            continue;
          }
          throw new ApiSkillError(
            API_SKILL_ERRORS.EMBEDDING_RATE_LIMIT,
            `embedding endpoint rate limited (HTTP 429) after ${attempt + 1} attempts`,
          );
        }
        if (response.status >= 500) {
          if (attempt < maxRetries) {
            retries += 1;
            await sleep(delayForRetry(response, attempt));
            continue;
          }
          throw new ApiSkillError(
            API_SKILL_ERRORS.EMBEDDING_HTTP,
            `embedding endpoint returned HTTP ${response.status} after ${attempt + 1} attempts`,
          );
        }
        throw new ApiSkillError(API_SKILL_ERRORS.EMBEDDING_HTTP, `embedding endpoint returned HTTP ${response.status}`);
      }
      let vectors: Array<Array<number>>;
      try {
        vectors = await readVectors(response, batch.length);
      } catch (error) {
        clearTimeout(timer);
        if (controller.signal.aborted) {
          if (attempt < maxRetries) {
            retries += 1;
            await sleep(delayForRetry(null, attempt));
            continue;
          }
          throw new ApiSkillError(
            API_SKILL_ERRORS.EMBEDDING_HTTP,
            `embedding request timed out after ${timeoutMs}ms: ${String(error)}`,
          );
        }
        throw error;
      }
      clearTimeout(timer);
      embeddedTexts += batch.length;
      return vectors.map((vector) => Object.freeze([...vector]));
    }
  }

  async function embed(texts: unknown): Promise<ReadonlyArray<ReadonlyArray<number>>> {
    const values = requireTexts(texts);
    const vectors: Array<ReadonlyArray<number>> = [];
    for (let at = 0; at < values.length; at += maxBatch) {
      const batch = values.slice(at, at + maxBatch);
      vectors.push(...await requestBatch(batch));
    }
    return Object.freeze(vectors);
  }

  return Object.freeze({ schema: API_SKILL_EMBEDDING_SCHEMA, model: modelName, embed, stats });
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at += 1) {
    hash ^= text.charCodeAt(at);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Deterministic offline fallback embedder over word and character trigram
 * features. It needs no provider and is not a replacement for a trained
 * embedding model; it keeps hybrid retrieval testable while offline.
 */
export function createHashedEmbedding(options: HashedEmbeddingOptions = {}): HashedEmbedding {
  if (!isObject(options)) throw inputError('createHashedEmbedding needs an options object');
  const dimensions = positiveIntOption(
    options.dimensions === undefined ? 64 : options.dimensions, 'dimensions',
  );
  async function embed(texts: unknown): Promise<ReadonlyArray<ReadonlyArray<number>>> {
    const values = requireTexts(texts);
    const vectors = values.map((text): ReadonlyArray<number> => {
      const vector = new Array<number>(dimensions).fill(0);
      const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
      const features: string[] = [];
      for (const word of words) {
        features.push(`w:${word}`);
        const padded = `^${word}$`;
        for (let at = 0; at + 2 < padded.length; at += 1) features.push(`g:${padded.slice(at, at + 3)}`);
      }
      for (const feature of features) {
        const hash = fnv1a(feature);
        const slot = hash % dimensions;
        vector[slot] = vector[slot]! + ((hash & 1) === 0 ? 1 : -1);
      }
      const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
      return Object.freeze(norm === 0 ? vector : vector.map((value) => value / norm));
    });
    return Object.freeze(vectors);
  }
  return Object.freeze({ schema: API_SKILL_EMBEDDING_SCHEMA, model: 'hashed-ngram', dimensions, embed });
}

/** Cosine similarity between two equal-length non-empty numeric vectors. */
export function cosineSimilarity(left: unknown, right: unknown): number {
  if (!isNumberVector(left) || !isNumberVector(right) || left.length !== right.length) {
    throw inputError('cosineSimilarity needs two equal-length non-empty numeric vectors');
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let at = 0; at < left.length; at += 1) {
    const l = left[at] as number;
    const r = right[at] as number;
    dot += l * r;
    leftNorm += l * l;
    rightNorm += r * r;
  }
  const denominator = Math.sqrt(leftNorm) * Math.sqrt(rightNorm);
  return denominator === 0 ? 0 : dot / denominator;
}
