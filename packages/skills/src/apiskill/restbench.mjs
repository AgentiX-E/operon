// RESTBench scoring utilities: normalize gold and predicted solution paths to
// `(METHOD, path shape)` pairs, test whether the gold path is a subsequence
// of the prediction (Correct Path Rate), test exact sequence equality, and
// aggregate the per-task delta against the gold solution length.

import { inputError, isObject, deepFreeze } from './internal.mjs';
import { deriveSemantics } from './semantics.mjs';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function requireMethod(value) {
  const method = typeof value === 'string' ? value.toUpperCase() : '';
  if (!HTTP_METHODS.has(method)) throw inputError(`unsupported RESTBench method ${value}`);
  return method;
}

function collapseBraces(text) {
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

function cleanPath(value) {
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
export function normalizeRestBenchPath(entry) {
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
export function normalizeRestBenchSolution(solution) {
  if (typeof solution === 'string') {
    const lines = solution.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
    if (lines.length === 0) throw inputError('RESTBench solution is empty');
    return lines.map(normalizeRestBenchPath);
  }
  if (Array.isArray(solution)) {
    if (solution.length === 0) throw inputError('RESTBench solution is empty');
    return solution.map(normalizeRestBenchPath);
  }
  throw inputError('RESTBench solution must be a string or an array');
}

function samePath(left, right) {
  return left.method === right.method && left.path === right.path;
}

/** True when `gold` is a subsequence of `predicted` (order preserved, gaps allowed). */
export function isSubsequence(gold, predicted) {
  let at = 0;
  for (const entry of predicted) {
    if (at < gold.length && samePath(gold[at], entry)) at += 1;
  }
  return at === gold.length;
}

/**
 * Score predictions against RESTBench tasks. Options: tasks
 * (`[{ id, instruction?, solution }]`) and predictions (`{ [id]: solution }`).
 */
export function evaluateRestBench(options = {}) {
  if (!isObject(options)) throw inputError('evaluateRestBench expects an options object');
  const { tasks, predictions } = options;
  if (!Array.isArray(tasks) || tasks.length === 0) throw inputError('evaluateRestBench needs at least one task');
  if (!isObject(predictions)) throw inputError('evaluateRestBench needs predictions');
  const seen = new Set();
  const records = [];
  let correct = 0;
  let exact = 0;
  let deltaSum = 0;
  for (const task of tasks) {
    if (!isObject(task) || (typeof task.id !== 'string' && typeof task.id !== 'number')) {
      throw inputError('RESTBench task needs an id');
    }
    const id = String(task.id);
    if (id === '' || seen.has(id)) throw inputError(`duplicate or empty RESTBench task id ${id}`);
    seen.add(id);
    const gold = normalizeRestBenchSolution(task.solution);
    let predicted = [];
    if (hasOwn(predictions, id) && predictions[id] !== undefined) {
      const value = predictions[id];
      const empty = (Array.isArray(value) && value.length === 0)
        || (typeof value === 'string' && value.trim() === '');
      if (!empty) predicted = normalizeRestBenchSolution(value);
    }
    const correctPath = isSubsequence(gold, predicted);
    const isExact = gold.length === predicted.length
      && gold.every((entry, index) => samePath(entry, predicted[index]));
    const delta = predicted.length - gold.length;
    if (correctPath) correct += 1;
    if (isExact) exact += 1;
    deltaSum += delta;
    records.push({
      id, goldSteps: gold.length, predictedSteps: predicted.length, correctPath, exact: isExact, delta,
    });
  }
  const total = tasks.length;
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

const RECALL_SYNONYMS = new Map();
for (const group of RECALL_SYNONYM_GROUPS) {
  for (const word of group) RECALL_SYNONYMS.set(word, new Set(group));
}

const RECALL_STOP = new Set([
  'the', 'a', 'an', 'for', 'to', 'of', 'and', 'then', 'with', 'in', 'on', 'by', 'from',
  'me', 'my', 'this', 'that', 'it', 'is', 'are', 'be', 'all', 'into', 'at', 'as', 'or', 'after', 'what',
]);

const RECALL_METHOD_VERBS = [
  ['GET', new Set(['list', 'search', 'find', 'browse', 'get', 'fetch', 'retrieve', 'read', 'show', 'view'])],
  ['POST', new Set(['create', 'add', 'make', 'place', 'submit', 'post', 'register'])],
  ['PUT', new Set(['update', 'change', 'edit', 'modify', 'put'])],
  ['DELETE', new Set(['delete', 'remove', 'cancel', 'drop'])],
];

function recallStem(word) {
  return word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
}

function recallWords(text) {
  const out = [];
  for (const raw of String(text).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw === '' || raw.length < 2 || RECALL_STOP.has(raw)) continue;
    out.push(recallStem(raw));
  }
  return out;
}

function operationRecallText(op) {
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

function operationRecallTokens(op) {
  return new Set(recallWords(operationRecallText(op)));
}

function recallScoring(value) {
  if (value === undefined) return 'lexical';
  if (value !== 'lexical' && value !== 'bm25') {
    throw inputError('rankCatalogOperations scoring must be lexical or bm25');
  }
  return value;
}

// BM25 document with field weights calibrated on RESTBench (TMDB + Spotify,
// 157 tasks): paths carry structural weight 2; operation ids, natural-language
// metadata and typed semantics carry 1. Repetition encodes the weight without
// changing tokenization.
function recallDocument(op) {
  const semantics = isObject(op.semantics) ? op.semantics : deriveSemantics(op);
  const semanticTerms = [
    semantics.entity, semantics.action,
    ...(Array.isArray(semantics.consumes) ? semantics.consumes : []),
    ...(Array.isArray(semantics.produces) ? semantics.produces : []),
  ].join(' ');
  const fields = [
    [typeof op.operationId === 'string' ? op.operationId : '', 1],
    [typeof op.pathTemplate === 'string' ? op.pathTemplate : '', 2],
    [typeof op.summary === 'string' ? op.summary : '', 1],
    [typeof op.description === 'string' ? op.description : '', 1],
    [Array.isArray(op.tags) ? op.tags.join(' ') : '', 1],
    [semanticTerms, 1],
  ];
  const tokens = [];
  for (const [text, weight] of fields) {
    const words = recallWords(text);
    for (let copy = 0; copy < weight; copy += 1) tokens.push(...words);
  }
  const terms = new Map();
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
function bm25Scored(docs, instructionWords, methodHint) {
  const total = docs.length;
  const avgLength = total === 0
    ? 0
    : docs.reduce((sum, doc) => sum + doc.length, 0) / total;
  const queryTerms = new Map();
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
  const documentFrequency = new Map();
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
      const df = documentFrequency.get(term);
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

function methodHintOfRecall(tokens) {
  for (const [method, verbs] of RECALL_METHOD_VERBS) {
    if (tokens.some((word) => verbs.has(word))) return method;
  }
  return null;
}

/**
 * Rank catalog operations for a free-text instruction. Returns
 * `[{ operationId, score }]` sorted by score descending and then by
 * operationId, so the ranking is deterministic.
 */
export function rankCatalogOperations(catalog, instruction, options = {}) {
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('rankCatalogOperations needs an API catalog');
  }
  if (typeof instruction !== 'string' || instruction.trim() === '') {
    throw inputError('rankCatalogOperations needs a non-empty instruction');
  }
  if (!isObject(options)) throw inputError('rankCatalogOperations options must be an object');
  const limit = options.limit === undefined ? null : options.limit;
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
    throw inputError('rankCatalogOperations limit must be a positive integer');
  }
  const scoring = recallScoring(options.scoring);
  const instructionWords = recallWords(instruction);
  const methodHint = methodHintOfRecall(instructionWords);
  const operations = catalog.operations.map((operation) => (isObject(operation) ? operation : {}));
  const scored = scoring === 'lexical'
    ? operations.map((op) => {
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
    })
    : bm25Scored(operations.map(recallDocument), instructionWords, methodHint);
  scored.sort((left, right) => right.score - left.score
    || left.operationId.localeCompare(right.operationId));
  const ranked = scored.filter((entry) => entry.score > 0)
    .map((entry) => ({ operationId: entry.operationId, score: entry.score }));
  return deepFreeze(limit === null ? ranked : ranked.slice(0, limit));
}

function operationShape(method, pathTemplate) {
  return `${String(method).toUpperCase()} ${collapseBraces(pathTemplate)}`;
}

/**
 * Measure semantic recall@k for RESTBench-style tasks (`{ id, instruction,
 * solution }`). Gold operations are the normalized solution pairs; a task's
 * recall is the fraction of its catalog-resolvable gold operations that appear
 * in the top-k ranked operations, and `mrr` uses the first gold rank.
 */
export function evaluateRestBenchRecall(options = {}) {
  if (!isObject(options)) throw inputError('evaluateRestBenchRecall expects an options object');
  const { catalog, tasks } = options;
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('evaluateRestBenchRecall needs an API catalog');
  }
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw inputError('evaluateRestBenchRecall needs at least one task');
  }
  const topK = options.topK === undefined ? 5 : options.topK;
  if (!Number.isInteger(topK) || topK < 1) throw inputError('topK must be a positive integer');
  const scoring = recallScoring(options.scoring);

  const shapesByOperation = new Map();
  const availableShapes = new Set();
  for (const operation of catalog.operations) {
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

  const seen = new Set();
  const records = [];
  let recallSum = 0;
  let mrrSum = 0;
  let allAtK = 0;
  for (const task of tasks) {
    if (!isObject(task) || (typeof task.id !== 'string' && typeof task.id !== 'number')) {
      throw inputError('RESTBench task needs an id');
    }
    const id = String(task.id);
    if (id === '' || seen.has(id)) throw inputError(`duplicate or empty RESTBench task id ${id}`);
    seen.add(id);
    if (typeof task.instruction !== 'string' || task.instruction.trim() === '') {
      throw inputError(`RESTBench task ${id} needs a non-empty instruction`);
    }
    const gold = normalizeRestBenchSolution(task.solution)
      .map((entry) => `${entry.method} ${entry.path}`);
    const matchedGold = [...new Set(gold)].filter((pair) => availableShapes.has(pair));
    const ranked = rankCatalogOperations(catalog, task.instruction, { scoring });
    const top = ranked.slice(0, topK);
    const hitAtK = matchedGold.filter((pair) => top.some((entry) => shapesByOperation.get(entry.operationId) === pair)).length;
    const recallAtK = matchedGold.length === 0 ? 0 : hitAtK / matchedGold.length;
    let firstGoldRank = null;
    for (let at = 0; at < ranked.length; at += 1) {
      if (matchedGold.includes(shapesByOperation.get(ranked[at].operationId))) {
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
