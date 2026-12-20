// Hybrid catalog retrieval: fuse the deterministic lexical/BM25 ranking with
// an embedding ranking through Reciprocal Rank Fusion. The embedder is
// injected (provider client or offline fallback), and every score is derived
// from the catalog and the instruction alone, so results are reproducible.

import {
  API_SKILL_ERRORS, ApiSkillError, inputError, isObject, deepFreeze,
} from './internal.mjs';
import { rankCatalogOperations, normalizeRestBenchSolution } from './restbench.mjs';
import { cosineSimilarity } from './embedding.mjs';

export const RRF_K = 60;

function rankingIds(entry, label) {
  if (typeof entry === 'string' && entry.trim() !== '') return entry;
  if (isObject(entry) && typeof entry.operationId === 'string' && entry.operationId.trim() !== '') {
    return entry.operationId;
  }
  throw inputError(`${label} entries must be non-empty operation ids or { operationId } objects`);
}

/**
 * Reciprocal Rank Fusion over ranked operation-id lists. Each list contributes
 * `1 / (k + rank)` to the ids it ranks; the first occurrence of an id in a
 * list is ranked and later duplicates in that list are ignored.
 */
export function reciprocalRankFusion(rankings, options = {}) {
  if (!Array.isArray(rankings) || rankings.length === 0) {
    throw inputError('reciprocalRankFusion needs at least one ranking');
  }
  if (!isObject(options)) throw inputError('reciprocalRankFusion options must be an object');
  const k = options.k === undefined ? RRF_K : options.k;
  if (typeof k !== 'number' || !Number.isFinite(k) || k <= 0) {
    throw inputError('reciprocalRankFusion k must be a positive number');
  }
  const limit = options.limit === undefined ? null : options.limit;
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
    throw inputError('reciprocalRankFusion limit must be a positive integer');
  }
  const scores = new Map();
  for (let listAt = 0; listAt < rankings.length; listAt += 1) {
    const ranking = rankings[listAt];
    if (!Array.isArray(ranking)) throw inputError('reciprocalRankFusion rankings must be arrays');
    const seen = new Set();
    for (let at = 0; at < ranking.length; at += 1) {
      const id = rankingIds(ranking[at], 'reciprocalRankFusion ranking');
      if (seen.has(id)) continue;
      seen.add(id);
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + at + 1));
    }
  }
  const fused = [...scores.entries()]
    .map(([operationId, score]) => ({ operationId, score }))
    .sort((left, right) => right.score - left.score || left.operationId.localeCompare(right.operationId));
  return deepFreeze((limit === null ? fused : fused.slice(0, limit)));
}

function embeddingText(operation) {
  const semantics = isObject(operation.semantics) ? operation.semantics : {};
  const parts = [
    operation.operationId,
    typeof operation.method === 'string' ? operation.method : '',
    typeof operation.pathTemplate === 'string' ? operation.pathTemplate : '',
    typeof operation.summary === 'string' ? operation.summary : '',
    typeof operation.description === 'string' ? operation.description : '',
    Array.isArray(operation.tags) ? operation.tags.join(' ') : '',
    typeof semantics.entity === 'string' ? semantics.entity : '',
    typeof semantics.action === 'string' ? semantics.action : '',
    ...(Array.isArray(semantics.consumes) ? semantics.consumes : []),
    ...(Array.isArray(semantics.produces) ? semantics.produces : []),
  ];
  return parts.filter((part) => typeof part === 'string' && part.trim() !== '').join(' ');
}

/**
 * Rank catalog operations with RRF over the lexical/BM25 ranking and an
 * embedding cosine ranking. Options: `embed` (async texts -> vectors),
 * `scoring` (`'bm25'` default or `'lexical'`), `k`, `limit`.
 */
export async function rankCatalogOperationsHybrid(catalog, instruction, options = {}) {
  if (!isObject(options)) throw inputError('rankCatalogOperationsHybrid options must be an object');
  if (typeof options.embed !== 'function') {
    throw inputError('rankCatalogOperationsHybrid needs an embed function');
  }
  const scoring = options.scoring === undefined ? 'bm25' : options.scoring;
  if (scoring !== 'bm25' && scoring !== 'lexical') {
    throw inputError('rankCatalogOperationsHybrid scoring must be lexical or bm25');
  }
  const lexical = rankCatalogOperations(catalog, instruction, { scoring });
  const documents = [];
  const seen = new Set();
  for (const operation of catalog.operations) {
    if (!isObject(operation) || typeof operation.operationId !== 'string' || operation.operationId.trim() === '') continue;
    if (seen.has(operation.operationId)) continue;
    seen.add(operation.operationId);
    documents.push(operation);
  }
  const lexicalIds = lexical
    .map((entry) => entry.operationId)
    .filter((operationId) => seen.has(operationId));
  const inputs = [instruction, ...documents.map(embeddingText)];
  const vectors = await options.embed(inputs);
  if (!Array.isArray(vectors) || vectors.length !== inputs.length) {
    throw new ApiSkillError(
      API_SKILL_ERRORS.EMBEDDING_RESPONSE,
      'embed must return one vector per input',
    );
  }
  const queryVector = vectors[0];
  const dimensions = Array.isArray(queryVector) ? queryVector.length : 0;
  const valid = vectors.every((vector) => Array.isArray(vector) && vector.length === dimensions
    && vector.length > 0 && vector.every((value) => typeof value === 'number' && Number.isFinite(value)));
  if (!valid) {
    throw new ApiSkillError(
      API_SKILL_ERRORS.EMBEDDING_RESPONSE,
      'embed must return non-empty equal-length numeric vectors',
    );
  }
  const embedded = [];
  for (let at = 0; at < documents.length; at += 1) {
    const score = cosineSimilarity(queryVector, vectors[at + 1]);
    if (score > 0) embedded.push({ operationId: documents[at].operationId, score });
  }
  embedded.sort((left, right) => right.score - left.score || left.operationId.localeCompare(right.operationId));
  const fused = reciprocalRankFusion(
    [lexicalIds, embedded.map((entry) => entry.operationId)],
    {
      k: options.k === undefined ? RRF_K : options.k,
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    },
  );
  return fused;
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

function operationShape(method, pathTemplate) {
  return `${String(method).toUpperCase()} ${collapseBraces(pathTemplate)}`;
}

/**
 * Measure semantic recall@k for RESTBench-style tasks with hybrid ranking
 * (`{ catalog, tasks, embed, topK, k, scoring }`). Gold operations are the
 * normalized solution pairs; recall is the fraction of catalog-resolvable gold
 * operations in the top-k, and `mrr` uses the first gold rank. Each distinct
 * text is embedded once per evaluation, so catalog documents shared by many
 * tasks do not pay repeated embedding requests.
 */
export async function evaluateRestBenchHybridRecall(options = {}) {
  if (!isObject(options)) throw inputError('evaluateRestBenchHybridRecall expects an options object');
  const { catalog, tasks, embed } = options;
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('evaluateRestBenchHybridRecall needs an API catalog');
  }
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw inputError('evaluateRestBenchHybridRecall needs at least one task');
  }
  if (typeof embed !== 'function') throw inputError('evaluateRestBenchHybridRecall needs an embed function');
  const topK = options.topK === undefined ? 5 : options.topK;
  if (!Number.isInteger(topK) || topK < 1) throw inputError('topK must be a positive integer');
  const k = options.k === undefined ? RRF_K : options.k;
  if (typeof k !== 'number' || !Number.isFinite(k) || k <= 0) {
    throw inputError('evaluateRestBenchHybridRecall k must be a positive number');
  }
  const scoring = options.scoring === undefined ? 'bm25' : options.scoring;
  if (scoring !== 'bm25' && scoring !== 'lexical') {
    throw inputError('evaluateRestBenchHybridRecall scoring must be lexical or bm25');
  }

  const vectorsByText = new Map();
  let embeddedTexts = 0;
  const cachedEmbed = async (texts) => {
    const missing = [...new Set(texts.filter((text) => !vectorsByText.has(text)))];
    if (missing.length > 0) {
      const fresh = await embed(missing);
      if (!Array.isArray(fresh) || fresh.length !== missing.length) {
        throw new ApiSkillError(
          API_SKILL_ERRORS.EMBEDDING_RESPONSE,
          'embed must return one vector per input',
        );
      }
      for (let at = 0; at < missing.length; at += 1) vectorsByText.set(missing[at], fresh[at]);
      embeddedTexts += missing.length;
    }
    return texts.map((text) => vectorsByText.get(text));
  };

  // Collect every text the hybrid ranking needs and embed each distinct one in
  // a single batched pass up front. Provider clients batch up to their limit,
  // so this costs far fewer requests than one embedding call per task.
  const batchTexts = [];
  const queued = new Set();
  const queueText = (text) => {
    if (queued.has(text)) return;
    queued.add(text);
    batchTexts.push(text);
  };
  for (const task of tasks) {
    if (isObject(task) && typeof task.instruction === 'string' && task.instruction.trim() !== '') {
      queueText(task.instruction);
    }
  }
  {
    const seenIds = new Set();
    for (const operation of catalog.operations) {
      if (!isObject(operation) || typeof operation.operationId !== 'string'
        || operation.operationId.trim() === '' || seenIds.has(operation.operationId)) continue;
      seenIds.add(operation.operationId);
      queueText(embeddingText(operation));
    }
  }
  if (batchTexts.length > 0) await cachedEmbed(batchTexts);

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
    const ranked = await rankCatalogOperationsHybrid(catalog, task.instruction, { embed: cachedEmbed, k, scoring });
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
    scoring: 'hybrid',
    baseScoring: scoring,
    fusion: 'rrf',
    k,
    embeddedTexts,
    meanRecallAtK: recallSum / total,
    allGoldAtKRate: allAtK / total,
    mrr: mrrSum / total,
    tasks: records,
  });
}
