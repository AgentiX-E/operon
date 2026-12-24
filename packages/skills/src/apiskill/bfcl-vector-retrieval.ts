// Lexical rerank interceptor for the BFCL v4 `memory_vector` backend.
//
// Upstream `MemoryAPI_vector` ranks stored entries purely by cosine similarity
// against the query embedding. Dense similarity frequently promotes a large
// topically related archive entry over the short entry that literally holds
// the asked-for fact (the failure audit of round 116 found several such
// retrieval ambiguities). This module keeps the store and its response shape
// untouched and only reorders the candidate set: it asks the store for a wider
// candidate pool, scores every candidate by the fraction of distinct query
// content tokens it contains literally (lowercased whole tokens, stopwords
// dropped), and orders by coverage first, cosine similarity second and
// ascending id last. The response still carries the original vector
// `similarity_score`, so the model sees the exact upstream JSON shape.
//
// Two scoring modes share that candidate pool: `coverage` (the original
// mechanism: fraction of distinct query content tokens present literally) and
// `bm25-rrf` (Okapi BM25 over the candidate set with standard k1=1.2 / b=0.75,
// fused by reciprocal rank fusion, k=60, with the dense ranking).
//
// The interceptor mirrors the managed archival writer: it inspects a parsed
// model call string, returns `null` for anything it does not own (invalid
// arguments fall through to the upstream executor and keep upstream errors),
// and returns the serialized tool result when it handles a retrieve call.

import { parseBfclCallString } from './bfcl-call-string.js';
import { isObject } from './internal.js';
import { PyFloat, resultString } from './py-runtime.js';
import type { ParsedBfclCall } from '../types.js';

export const BFCL_LEXICAL_RERANK_CANDIDATES = 25;

export const BFCL_LEXICAL_RERANK_MODES = ['coverage', 'bm25-rrf'] as const;

export type BfclLexicalRerankMode = (typeof BFCL_LEXICAL_RERANK_MODES)[number];

const DEFAULT_TOP_K = 5;

/** Reciprocal-rank-fusion constant and BM25 parameters (standard defaults). */
const RRF_K = 60;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

const STOPWORDS = new Set([
  'a', 'about', 'after', 'again', 'against', 'all', 'am', 'an', 'and', 'any', 'are', 'as', 'at',
  'be', 'because', 'been', 'before', 'being', 'below', 'between', 'both', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'doing', 'down', 'during',
  'each', 'few', 'for', 'from', 'further', 'had', 'has', 'have', 'having', 'he', 'her', 'here',
  'hers', 'herself', 'him', 'himself', 'his', 'how',
  'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself', 'just',
  'me', 'more', 'most', 'my', 'myself', 'no', 'nor', 'not', 'now',
  'of', 'off', 'on', 'once', 'only', 'or', 'other', 'our', 'ours', 'ourselves', 'out', 'over', 'own',
  'same', 'she', 'should', 'so', 'some', 'such', 'than', 'that', 'the', 'their', 'theirs', 'them',
  'themselves', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too',
  'under', 'until', 'up', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while',
  'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your', 'yours', 'yourself', 'yourselves',
]);

export interface BfclVectorRetrieveStore {
  core_memory_retrieve(query: unknown, topK?: unknown): Promise<{ result: unknown[] }>;
  archival_memory_retrieve(query: unknown, topK?: unknown): Promise<{ result: unknown[] }>;
}

export interface BfclLexicalRerankOptions {
  store: BfclVectorRetrieveStore;
  candidateLimit?: number;
  mode?: BfclLexicalRerankMode;
}

export interface BfclLexicalRerank {
  /** Handle one model call string; `null` means "not intercepted". */
  handle(callString: unknown): Promise<string | null>;
}

interface RetrievalEntry {
  id: number;
  text: string;
  similarity_score: PyFloat;
}

const hasOwn = (object: object, key: PropertyKey): boolean => (
  Object.prototype.hasOwnProperty.call(object, key)
);

function contentTokenList(text: string): string[] {
  const tokens: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    tokens.push(raw);
  }
  return tokens;
}

interface RankedCandidate {
  entry: RetrievalEntry;
  similarity: number;
}

function byCoverage(query: string, candidates: RankedCandidate[]): RankedCandidate[] {
  const queryTokens = new Set(contentTokenList(query));
  const scored = candidates.map((candidate) => {
    const textTokens = new Set(contentTokenList(candidate.entry.text));
    let matched = 0;
    for (const token of queryTokens) {
      if (textTokens.has(token)) matched += 1;
    }
    return {
      ...candidate,
      coverage: queryTokens.size === 0 ? 0 : matched / queryTokens.size,
    };
  });
  scored.sort((left, right) => (right.coverage - left.coverage)
    || (right.similarity - left.similarity)
    || (left.entry.id - right.entry.id));
  return scored;
}

function byBm25Fusion(query: string, candidates: RankedCandidate[]): RankedCandidate[] {
  const queryTokens = [...new Set(contentTokenList(query))];
  const documents = candidates.map((candidate) => contentTokenList(candidate.entry.text));
  const totalLength = documents.reduce((sum, tokens) => sum + tokens.length, 0);
  const averageLength = totalLength / candidates.length;
  const documentFrequency = new Map<string, number>();
  for (const token of queryTokens) {
    let count = 0;
    for (const tokens of documents) {
      if (tokens.includes(token)) count += 1;
    }
    documentFrequency.set(token, count);
  }
  const lexical = candidates.map((_, index) => {
    const tokens = documents[index]!;
    let score = 0;
    for (const token of queryTokens) {
      const tf = tokens.filter((value) => value === token).length;
      if (tf === 0) continue;
      const df = documentFrequency.get(token)!;
      const idf = Math.log(1 + (candidates.length - df + 0.5) / (df + 0.5));
      const norm = tf + BM25_K1 * (1 - BM25_B + BM25_B * (tokens.length / averageLength));
      score += idf * ((tf * (BM25_K1 + 1)) / norm);
    }
    return { index, score };
  });
  lexical.sort((left, right) => (right.score - left.score)
    || (candidates[left.index]!.entry.id - candidates[right.index]!.entry.id));
  const denseOrder = candidates
    .map((_, index) => index)
    .sort((left, right) => (candidates[right]!.similarity - candidates[left]!.similarity)
      || (candidates[left]!.entry.id - candidates[right]!.entry.id));
  const fused = candidates.map((candidate, index) => {
    const denseRank = denseOrder.indexOf(index) + 1;
    const lexicalRank = lexical.findIndex((item) => item.index === index) + 1;
    return {
      entry: candidate.entry,
      similarity: candidate.similarity,
      score: 1 / (RRF_K + denseRank) + 1 / (RRF_K + lexicalRank),
    };
  });
  fused.sort((left, right) => (right.score - left.score)
    || (right.similarity - left.similarity)
    || (left.entry.id - right.entry.id));
  return fused.map((item) => ({ entry: item.entry, similarity: item.similarity }));
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** Parse `(query, top_k)` in positional or keyword form; `null` when malformed. */
function retrievalArguments(call: ParsedBfclCall): { query: string; topK: number } | null {
  const positional = call.positional;
  const keywords = call.keywords;
  if (positional.length > 2) return null;
  for (const key of Object.keys(keywords)) {
    if (key !== 'query' && key !== 'top_k') return null;
  }
  let query: string;
  if (positional.length >= 1) {
    if (hasOwn(keywords, 'query') || typeof positional[0] !== 'string') return null;
    query = positional[0];
  } else {
    if (!hasOwn(keywords, 'query') || typeof keywords.query !== 'string') return null;
    query = keywords.query;
  }
  if (positional.length === 2) {
    if (hasOwn(keywords, 'top_k') || !positiveInteger(positional[1])) return null;
    return { query, topK: positional[1] };
  }
  if (hasOwn(keywords, 'top_k')) {
    if (!positiveInteger(keywords.top_k)) return null;
    return { query, topK: keywords.top_k };
  }
  return { query, topK: DEFAULT_TOP_K };
}

export function createBfclLexicalReranker(options: BfclLexicalRerankOptions): BfclLexicalRerank {
  if (!isObject(options) || !isObject(options.store)) {
    throw new TypeError('createBfclLexicalReranker needs a store object');
  }
  const store = options.store;
  for (const method of ['core_memory_retrieve', 'archival_memory_retrieve'] as const) {
    if (typeof store[method] !== 'function') {
      throw new TypeError(`lexical rerank store is missing ${method}`);
    }
  }
  const candidateLimit = options.candidateLimit === undefined
    ? BFCL_LEXICAL_RERANK_CANDIDATES : options.candidateLimit;
  if (!Number.isInteger(candidateLimit) || candidateLimit < 1) {
    throw new TypeError('candidateLimit must be a positive integer');
  }
  const mode = options.mode === undefined ? 'coverage' : options.mode;
  if (mode !== 'coverage' && mode !== 'bm25-rrf') {
    throw new TypeError('mode must be coverage or bm25-rrf');
  }

  return {
    async handle(callString: unknown): Promise<string | null> {
      let call: ParsedBfclCall;
      try {
        call = parseBfclCallString(callString);
      } catch {
        return null;
      }
      if (call.name !== 'core_memory_retrieve' && call.name !== 'archival_memory_retrieve') return null;
      const args = retrievalArguments(call);
      if (args === null) return null;
      const storeMethod = call.name === 'core_memory_retrieve'
        ? store.core_memory_retrieve.bind(store) : store.archival_memory_retrieve.bind(store);
      const outcome = await storeMethod(args.query, Math.max(args.topK, candidateLimit));
      const entries = outcome.result as RetrievalEntry[];
      if (entries.length === 0) return resultString({ result: [] });
      const candidates: RankedCandidate[] = entries.map((entry) => ({
        entry, similarity: entry.similarity_score.value,
      }));
      const ranked = mode === 'bm25-rrf'
        ? byBm25Fusion(args.query, candidates)
        : byCoverage(args.query, candidates);
      return resultString({ result: ranked.slice(0, args.topK).map((item) => item.entry) });
    },
  };
}
