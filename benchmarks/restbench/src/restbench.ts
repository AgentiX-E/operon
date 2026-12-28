// RESTBench scoring utilities: normalize gold and predicted solution paths to
// `(METHOD, path shape)` pairs, test whether the gold path is a subsequence
// of the prediction (Correct Path Rate), test exact sequence equality, and
// aggregate the per-task delta against the gold solution length.

import { skills as __skills } from '@agentix-e/operon-runtime';
const { deriveSemantics } = __skills;
import type { RestBenchPath } from './types.js';
import { inputError, isObject, deepFreeze } from './support.js';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

function requireMethod(value: unknown): string {
  const method = typeof value === 'string' ? value.toUpperCase() : '';
  if (!HTTP_METHODS.has(method)) throw inputError(`unsupported RESTBench method ${value}`);
  return method;
}

function collapseBraces(text: string): string {
  let out = '';
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf('{', at);
    if (open === -1) {
      out += text.slice(at);
      break;
    }
    const close = text.indexOf('}', open + 1);
    if (close === -1) {
      out += text.slice(at);
      break;
    }
    out += text.slice(at, open) + '{}';
    at = close + 1;
  }
  return out;
}

function cleanPath(value: unknown): string {
  if (typeof value !== 'string') throw inputError('RESTBench path must be a string');
  let text = value.trim();
  const query = text.indexOf('?');
  if (query !== -1) text = text.slice(0, query);
  text = collapseBraces(text);
  while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1);
  if (text === '' || !text.startsWith('/')) throw inputError('RESTBench path must start with /');
  return text;
}

/** Normalize one solution-path entry (string or `{method, path}`) to `{method, path}`. */
export function normalizeRestBenchPath(entry: unknown): RestBenchPath {
  if (typeof entry === 'string') {
    const text = entry.trim().replace(/^\d+\.\s*/, '');
    const gap = text.indexOf(' ');
    if (gap === -1) throw inputError('RESTBench path entry needs a method and a path');
    return {
      method: requireMethod(text.slice(0, gap)),
      path: cleanPath(text.slice(gap + 1)),
    };
  }
  if (isObject(entry)) {
    return { method: requireMethod(entry.method), path: cleanPath(entry.path) };
  }
  throw inputError('RESTBench path entry must be a string or an object');
}

/** Normalize a solution (array of entries or newline-separated string). */
export function normalizeRestBenchSolution(solution: unknown): RestBenchPath[] {
  if (typeof solution === 'string') {
    const lines = solution.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
    if (lines.length === 0) throw inputError('RESTBench solution is empty');
    return lines.map(normalizeRestBenchPath);
  }
  if (Array.isArray(solution)) {
    const entries: unknown[] = solution;
    if (entries.length === 0) throw inputError('RESTBench solution is empty');
    return entries.map(normalizeRestBenchPath);
  }
  throw inputError('RESTBench solution must be a string or an array');
}

function samePath(left: RestBenchPath, right: RestBenchPath): boolean {
  return left.method === right.method && left.path === right.path;
}

/** True when `gold` is a subsequence of `predicted` (order preserved, gaps allowed). */
export function isSubsequence(gold: RestBenchPath[], predicted: RestBenchPath[]): boolean {
  let at = 0;
  for (const entry of predicted) {
    if (at < gold.length) {
      const expected = gold[at];
      if (expected !== undefined && samePath(expected, entry)) at += 1;
    }
  }
  return at === gold.length;
}

interface RestBenchEvaluationRecord {
  id: string;
  goldSteps: number;
  predictedSteps: number;
  correctPath: boolean;
  exact: boolean;
  delta: number;
}

interface RestBenchEvaluation {
  total: number;
  correctPath: number;
  correctPathRate: number;
  exactPath: number;
  exactPathRate: number;
  averageDelta: number;
  tasks: RestBenchEvaluationRecord[];
}

/**
 * Score predictions against RESTBench tasks. Options: tasks
 * (`[{ id, instruction?, solution }]`) and predictions (`{ [id]: solution }`).
 */
export function evaluateRestBench(options: unknown = {}): RestBenchEvaluation {
  if (!isObject(options)) throw inputError('evaluateRestBench expects an options object');
  const { tasks, predictions } = options;
  if (!Array.isArray(tasks) || tasks.length === 0) throw inputError('evaluateRestBench needs at least one task');
  if (!isObject(predictions)) throw inputError('evaluateRestBench needs predictions');
  const taskList: unknown[] = tasks;
  const seen = new Set<string>();
  const records: RestBenchEvaluationRecord[] = [];
  let correct = 0;
  let exact = 0;
  let deltaSum = 0;
  for (const task of taskList) {
    if (!isObject(task) || (typeof task.id !== 'string' && typeof task.id !== 'number')) {
      throw inputError('RESTBench task needs an id');
    }
    const id = String(task.id);
    if (id === '' || seen.has(id)) throw inputError(`duplicate or empty RESTBench task id ${id}`);
    seen.add(id);
    const gold = normalizeRestBenchSolution(task.solution);
    let predicted: RestBenchPath[] = [];
    if (hasOwn(predictions, id) && predictions[id] !== undefined) {
      const value = predictions[id];
      const empty = (Array.isArray(value) && value.length === 0)
        || (typeof value === 'string' && value.trim() === '');
      if (!empty) predicted = normalizeRestBenchSolution(value);
    }
    const correctPath = isSubsequence(gold, predicted);
    const isExact = gold.length === predicted.length
      && gold.every((entry, index) => {
        const other = predicted[index];
        return other !== undefined && samePath(entry, other);
      });
    const delta = predicted.length - gold.length;
    if (correctPath) correct += 1;
    if (isExact) exact += 1;
    deltaSum += delta;
    records.push({
      id, goldSteps: gold.length, predictedSteps: predicted.length, correctPath, exact: isExact, delta,
    });
  }
  const total = taskList.length;
  return {
    total,
    correctPath: correct,
    correctPathRate: correct / total,
    exactPath: exact,
    exactPathRate: exact / total,
    averageDelta: deltaSum / total,
    tasks: records,
  };
}

// ── Semantic-aware operation recall ─────────────────────────────────────────
//
// RESTBench gold solutions name operations, while task instructions paraphrase
// them. This ranker scores catalog operations by lexical overlap, a small
// resource synonym table (movie/film, person/actor) and the typed semantic
// metadata (`entity`, `action`, `consumes`, `produces`) so recall@k can be
// measured without any model call.

const RECALL_SYNONYM_GROUPS = [
  ['list', 'search', 'find', 'browse', 'query', 'lookup', 'show', 'discover'],
  ['get', 'fetch', 'retrieve', 'read', 'detail', 'view', 'show'],
  ['create', 'add', 'make', 'place', 'new', 'submit', 'post', 'register'],
  ['update', 'change', 'edit', 'modify', 'patch', 'put'],
  ['delete', 'remove', 'cancel', 'drop'],
  ['movie', 'movies', 'film', 'films', 'video', 'videos'],
  ['person', 'people', 'actor', 'actors', 'star', 'stars', 'cast', 'celebrity', 'celebrities'],
  ['track', 'tracks', 'song', 'songs', 'music'],
  ['album', 'albums', 'record', 'records'],
  ['playlist', 'playlists', 'collection', 'collections'],
  ['credit', 'credits', 'appearance', 'appearances', 'role', 'roles'],
];

const RECALL_SYNONYMS = new Map<string, Set<string>>();
for (const group of RECALL_SYNONYM_GROUPS) {
  for (const word of group) RECALL_SYNONYMS.set(word, new Set(group));
}

const RECALL_STOP = new Set<string>([
  'the', 'a', 'an', 'for', 'to', 'of', 'and', 'then', 'with', 'in', 'on', 'by', 'from',
  'me', 'my', 'this', 'that', 'it', 'is', 'are', 'be', 'all', 'into', 'at', 'as', 'or', 'after', 'what',
]);

const RECALL_METHOD_VERBS: Array<[string, Set<string>]> = [
  ['GET', new Set(['list', 'search', 'find', 'browse', 'get', 'fetch', 'retrieve', 'read', 'show', 'view'])],
  ['POST', new Set(['create', 'add', 'make', 'place', 'submit', 'post', 'register'])],
  ['PUT', new Set(['update', 'change', 'edit', 'modify', 'put'])],
  ['DELETE', new Set(['delete', 'remove', 'cancel', 'drop'])],
];

function recallStem(word: string): string {
  return word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
}

function recallWords(text: string): string[] {
  const out: string[] = [];
  for (const raw of String(text).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw === '' || raw.length < 2 || RECALL_STOP.has(raw)) continue;
    out.push(recallStem(raw));
  }
  return out;
}

function operationRecallText(op: Record<string, unknown>): string {
  const semantics = isObject(op.semantics) ? op.semantics : deriveSemantics(op);
  return [
    typeof op.operationId === 'string' ? op.operationId : '',
    typeof op.pathTemplate === 'string' ? op.pathTemplate : '',
    typeof op.summary === 'string' ? op.summary : '',
    typeof op.description === 'string' ? op.description : '',
    Array.isArray(op.tags) ? op.tags.join(' ') : '',
    semantics.entity, semantics.action,
    ...(Array.isArray(semantics.consumes) ? semantics.consumes : []),
    ...(Array.isArray(semantics.produces) ? semantics.produces : []),
  ].join(' ');
}

function operationRecallTokens(op: Record<string, unknown>): Set<string> {
  return new Set(recallWords(operationRecallText(op)));
}

type RecallScoring = 'lexical' | 'bm25';

function recallScoring(value: unknown): RecallScoring {
  if (value === undefined) return 'lexical';
  if (value !== 'lexical' && value !== 'bm25') {
    throw inputError('rankCatalogOperations scoring must be lexical or bm25');
  }
  return value;
}

interface RecallDocument {
  operationId: string;
  method: unknown;
  entity: unknown;
  terms: Map<string, number>;
  length: number;
}

// BM25 document with field weights calibrated on RESTBench (TMDB + Spotify,
// 157 tasks): paths carry structural weight 2; operation ids, natural-language
// metadata and typed semantics carry 1. Repetition encodes the weight without
// changing tokenization.
function recallDocument(op: Record<string, unknown>): RecallDocument {
  const semantics = isObject(op.semantics) ? op.semantics : deriveSemantics(op);
  const semanticTerms = [
    semantics.entity, semantics.action,
    ...(Array.isArray(semantics.consumes) ? semantics.consumes : []),
    ...(Array.isArray(semantics.produces) ? semantics.produces : []),
  ].join(' ');
  const fields: Array<[string, number]> = [
    [typeof op.operationId === 'string' ? op.operationId : '', 1],
    [typeof op.pathTemplate === 'string' ? op.pathTemplate : '', 2],
    [typeof op.summary === 'string' ? op.summary : '', 1],
    [typeof op.description === 'string' ? op.description : '', 1],
    [Array.isArray(op.tags) ? op.tags.join(' ') : '', 1],
    [semanticTerms, 1],
  ];
  const tokens: string[] = [];
  for (const [text, weight] of fields) {
    const words = recallWords(text);
    for (let copy = 0; copy < weight; copy += 1) tokens.push(...words);
  }
  const terms = new Map<string, number>();
  for (const token of tokens) terms.set(token, (terms.get(token) ?? 0) + 1);
  return {
    operationId: typeof op.operationId === 'string' ? op.operationId : '',
    method: op.method,
    entity: semantics.entity,
    terms,
    length: tokens.length,
  };
}

// Okapi BM25 (k1 = 1.2, b = 0.75) with synonym query expansion. Query terms
// from the instruction keep weight 1 and each synonym variant adds 0.75. The
// catalog itself is the corpus, so idf is computed without any external data.
function bm25Scored(
  docs: RecallDocument[],
  instructionWords: string[],
  methodHint: string | null,
): Array<{ operationId: string; score: number }> {
  const total = docs.length;
  const avgLength = total === 0
    ? 0
    : docs.reduce((sum, doc) => sum + doc.length, 0) / total;
  const queryTerms = new Map<string, number>();
  for (const word of instructionWords) {
    queryTerms.set(word, (queryTerms.get(word) ?? 0) + 1);
    const group = RECALL_SYNONYMS.get(word);
    if (group !== undefined) {
      for (const variant of group) {
        const stem = recallStem(variant);
        if (stem !== word) queryTerms.set(stem, (queryTerms.get(stem) ?? 0) + 0.75);
      }
    }
  }
  const documentFrequency = new Map<string, number>();
  for (const term of queryTerms.keys()) {
    let count = 0;
    for (const doc of docs) if (doc.terms.has(term)) count += 1;
    documentFrequency.set(term, count);
  }
  return docs.map((doc) => {
    const normalization = avgLength === 0 ? 0 : doc.length / avgLength;
    let score = 0;
    for (const [term, queryWeight] of queryTerms) {
      const tf = doc.terms.get(term) ?? 0;
      if (tf === 0) continue;
      const df = documentFrequency.get(term)!;
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
      score += queryWeight * idf * (tf * 2.2) / (tf + 1.2 * (1 - 0.75 + 0.75 * normalization));
    }
    if (doc.entity !== '' && instructionWords.includes(recallStem(String(doc.entity).toLowerCase()))) {
      score += 1;
    }
    if (methodHint !== null && doc.method === methodHint) score += 0.5;
    return { operationId: doc.operationId, score };
  });
}

function methodHintOfRecall(tokens: string[]): string | null {
  for (const [method, verbs] of RECALL_METHOD_VERBS) {
    if (tokens.some((word) => verbs.has(word))) return method;
  }
  return null;
}

interface RankedOperation {
  operationId: string;
  score: number;
}

/**
 * Rank catalog operations for a free-text instruction. Returns
 * `[{ operationId, score }]` sorted by score descending and then by
 * operationId, so the ranking is deterministic.
 */
export function rankCatalogOperations(
  catalog: unknown,
  instruction: unknown,
  options: unknown = {},
): RankedOperation[] {
  if (!isObject(catalog)) throw inputError('rankCatalogOperations needs an API catalog');
  const operationsValue = catalog.operations;
  if (!Array.isArray(operationsValue)) {
    throw inputError('rankCatalogOperations needs an API catalog');
  }
  if (typeof instruction !== 'string' || instruction.trim() === '') {
    throw inputError('rankCatalogOperations needs a non-empty instruction');
  }
  if (!isObject(options)) throw inputError('rankCatalogOperations options must be an object');
  let limit: number | null = null;
  if (options.limit !== undefined && options.limit !== null) {
    const value = options.limit;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw inputError('rankCatalogOperations limit must be a positive integer');
    }
    limit = value;
  }
  const operationList: unknown[] = operationsValue;
  const scoring = recallScoring(options.scoring);
  const instructionWords = recallWords(instruction);
  const methodHint = methodHintOfRecall(instructionWords);
  const operations: Array<Record<string, unknown>> = operationList.map((operation) => (isObject(operation) ? operation : {}));
  let scored: RankedOperation[];
  if (scoring === 'lexical') {
    scored = operations.map((op) => {
      const tokens = operationRecallTokens(op);
      let score = 0;
      for (const word of instructionWords) {
        if (tokens.has(word)) {
          score += 1;
          continue;
        }
        const group = RECALL_SYNONYMS.get(word);
        if (group !== undefined && [...group].some((token) => tokens.has(recallStem(token)))) score += 0.75;
      }
      const semantics = isObject(op.semantics) ? op.semantics : deriveSemantics(op);
      if (semantics.entity !== '' && instructionWords.includes(recallStem(String(semantics.entity).toLowerCase()))) {
        score += 1;
      }
      if (methodHint !== null && op.method === methodHint) score += 0.5;
      return {
        operationId: typeof op.operationId === 'string' ? op.operationId : '',
        score,
      };
    });
  } else {
    scored = bm25Scored(operations.map(recallDocument), instructionWords, methodHint);
  }
  scored.sort((left, right) => right.score - left.score
    || left.operationId.localeCompare(right.operationId));
  const ranked = scored.filter((entry) => entry.score > 0)
    .map((entry) => ({ operationId: entry.operationId, score: entry.score }));
  return deepFreeze(limit === null ? ranked : ranked.slice(0, limit));
}

function operationShape(method: string, pathTemplate: string): string {
  return `${String(method).toUpperCase()} ${collapseBraces(pathTemplate)}`;
}

interface RecallTaskRecord {
  id: string;
  matchedGold: number;
  hitAtK: number;
  recallAtK: number;
  firstGoldRank: number | null;
  allGoldAtK: boolean;
  ranked: string[];
}

interface RecallReport {
  total: number;
  topK: number;
  scoring: RecallScoring;
  meanRecallAtK: number;
  allGoldAtKRate: number;
  mrr: number;
  tasks: RecallTaskRecord[];
}

/**
 * Measure semantic recall@k for RESTBench-style tasks (`{ id, instruction,
 * solution }`). Gold operations are the normalized solution pairs; a task's
 * recall is the fraction of its catalog-resolvable gold operations that appear
 * in the top-k ranked operations, and `mrr` uses the first gold rank.
 */
export function evaluateRestBenchRecall(options: unknown = {}): RecallReport {
  if (!isObject(options)) throw inputError('evaluateRestBenchRecall expects an options object');
  const { catalog, tasks } = options;
  if (!isObject(catalog)) throw inputError('evaluateRestBenchRecall needs an API catalog');
  const operationsValue = catalog.operations;
  if (!Array.isArray(operationsValue)) {
    throw inputError('evaluateRestBenchRecall needs an API catalog');
  }
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw inputError('evaluateRestBenchRecall needs at least one task');
  }
  const operationList: unknown[] = operationsValue;
  const taskList: unknown[] = tasks;
  let topK = 5;
  if (options.topK !== undefined) {
    const value = options.topK;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw inputError('topK must be a positive integer');
    }
    topK = value;
  }
  const scoring = recallScoring(options.scoring);

  const shapesByOperation = new Map<string, string>();
  const availableShapes = new Set<string>();
  for (const operation of operationList) {
    if (!isObject(operation)) continue;
    const id = operation.operationId;
    if (typeof id !== 'string' || id === '') continue;
    const method = typeof operation.method === 'string' ? operation.method.toUpperCase() : '';
    const pathTemplate = typeof operation.pathTemplate === 'string' ? operation.pathTemplate : '';
    if (method === '' || !pathTemplate.startsWith('/')) continue;
    const shape = operationShape(method, pathTemplate);
    shapesByOperation.set(id, shape);
    availableShapes.add(shape);
  }

  const seen = new Set<string>();
  const records: RecallTaskRecord[] = [];
  let recallSum = 0;
  let mrrSum = 0;
  let allAtK = 0;
  for (const task of taskList) {
    if (!isObject(task) || (typeof task.id !== 'string' && typeof task.id !== 'number')) {
      throw inputError('RESTBench task needs an id');
    }
    const id = String(task.id);
    if (id === '' || seen.has(id)) throw inputError(`duplicate or empty RESTBench task id ${id}`);
    seen.add(id);
    if (typeof task.instruction !== 'string' || task.instruction.trim() === '') {
      throw inputError(`RESTBench task ${id} needs a non-empty instruction`);
    }
    const instruction = task.instruction;
    const gold = normalizeRestBenchSolution(task.solution)
      .map((entry) => `${entry.method} ${entry.path}`);
    const matchedGold = [...new Set(gold)].filter((pair) => availableShapes.has(pair));
    const ranked = rankCatalogOperations(catalog, instruction, { scoring });
    const top = ranked.slice(0, topK);
    const hitAtK = matchedGold.filter((pair) => top.some((entry) => shapesByOperation.get(entry.operationId) === pair)).length;
    const recallAtK = matchedGold.length === 0 ? 0 : hitAtK / matchedGold.length;
    let firstGoldRank: number | null = null;
    for (let at = 0; at < ranked.length; at += 1) {
      const entry = ranked[at]!;
      const shape = shapesByOperation.get(entry.operationId);
      if (shape !== undefined && matchedGold.includes(shape)) {
        firstGoldRank = at + 1;
        break;
      }
    }
    const complete = matchedGold.length > 0 && hitAtK === matchedGold.length;
    recallSum += recallAtK;
    if (firstGoldRank !== null) mrrSum += 1 / firstGoldRank;
    if (complete) allAtK += 1;
    records.push({
      id,
      matchedGold: matchedGold.length,
      hitAtK,
      recallAtK,
      firstGoldRank,
      allGoldAtK: complete,
      ranked: ranked.slice(0, topK).map((entry) => entry.operationId),
    });
  }
  const total = records.length;
  return deepFreeze({
    total,
    topK,
    scoring,
    meanRecallAtK: recallSum / total,
    allGoldAtKRate: allAtK / total,
    mrr: mrrSum / total,
    tasks: records,
  });
}
