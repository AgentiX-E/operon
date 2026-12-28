// Hybrid catalog retrieval: fuse the deterministic lexical/BM25 ranking with
// an embedding ranking through Reciprocal Rank Fusion. The embedder is
// injected (provider client or offline fallback), and every score is derived
// from the catalog and the instruction alone, so results are reproducible.

import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, ApiSkillError, cosineSimilarity } = __skills;
import { inputError, isObject, deepFreeze } from './support.js';
import { rankCatalogOperations, normalizeRestBenchSolution } from './restbench.js';

export const RRF_K = 60;

function rankingIds(entry: unknown, label: string): string {
  if (typeof entry === 'string' && entry.trim() !== '') return entry;
  if (isObject(entry) && typeof entry.operationId === 'string' && entry.operationId.trim() !== '') {
    return entry.operationId;
  }
  throw inputError(`${label} entries must be non-empty operation ids or { operationId } objects`);
}

interface RankedOperation {
  operationId: string;
  score: number;
}

/**
 * Reciprocal Rank Fusion over ranked operation-id lists. Each list contributes
 * `1 / (k + rank)` to the ids it ranks; the first occurrence of an id in a
 * list is ranked and later duplicates in that list are ignored.
 */
export function reciprocalRankFusion(rankings: unknown, options: unknown = {}): RankedOperation[] {
  if (!Array.isArray(rankings) || rankings.length === 0) {
    throw inputError('reciprocalRankFusion needs at least one ranking');
  }
  if (!isObject(options)) throw inputError('reciprocalRankFusion options must be an object');
  let k: number = RRF_K;
  if (options.k !== undefined) {
    const value = options.k;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw inputError('reciprocalRankFusion k must be a positive number');
    }
    k = value;
  }
  let limit: number | null = null;
  if (options.limit !== undefined && options.limit !== null) {
    const value = options.limit;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw inputError('reciprocalRankFusion limit must be a positive integer');
    }
    limit = value;
  }
  const rankingLists: unknown[] = rankings;
  const scores = new Map<string, number>();
  for (let listAt = 0; listAt < rankingLists.length; listAt += 1) {
    const ranking = rankingLists[listAt];
    if (!Array.isArray(ranking)) throw inputError('reciprocalRankFusion rankings must be arrays');
    const entries: unknown[] = ranking;
    const seen = new Set<string>();
    for (let at = 0; at < entries.length; at += 1) {
      const id = rankingIds(entries[at], 'reciprocalRankFusion ranking');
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

function embeddingText(operation: Record<string, unknown>): string {
  const semantics: Record<string, unknown> = isObject(operation.semantics) ? operation.semantics : {};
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

function callEmbed(fn: Function, thisArg: unknown, texts: string[]): unknown {
  const result: unknown = fn.call(thisArg, texts);
  return result;
}

/**
 * Rank catalog operations with RRF over the lexical/BM25 ranking and an
 * embedding cosine ranking. Options: `embed` (async texts -> vectors),
 * `scoring` (`'bm25'` default or `'lexical'`), `k`, `limit`.
 */
export async function rankCatalogOperationsHybrid(
  catalog: unknown,
  instruction: unknown,
  options: unknown = {},
): Promise<RankedOperation[]> {
  if (!isObject(options)) throw inputError('rankCatalogOperationsHybrid options must be an object');
  const embed = options.embed;
  if (typeof embed !== 'function') {
    throw inputError('rankCatalogOperationsHybrid needs an embed function');
  }
  let scoring: 'bm25' | 'lexical' = 'bm25';
  if (options.scoring !== undefined) {
    const value = options.scoring;
    if (value !== 'bm25' && value !== 'lexical') {
      throw inputError('rankCatalogOperationsHybrid scoring must be lexical or bm25');
    }
    scoring = value;
  }
  const lexical = rankCatalogOperations(catalog, instruction, { scoring });
  const instructionText = instruction as string;
  const operationList = (catalog as Record<string, unknown>).operations as unknown[];
  const documents: Array<Record<string, unknown>> = [];
  const documentIds: string[] = [];
  const seen = new Set<string>();
  for (const operation of operationList) {
    if (!isObject(operation) || typeof operation.operationId !== 'string' || operation.operationId.trim() === '') continue;
    if (seen.has(operation.operationId)) continue;
    seen.add(operation.operationId);
    documents.push(operation);
    documentIds.push(operation.operationId);
  }
  const lexicalIds = lexical
    .map((entry) => entry.operationId)
    .filter((operationId) => seen.has(operationId));
  const inputs = [instructionText, ...documents.map(embeddingText)];
  const vectorsResult: unknown = await callEmbed(embed, options, inputs);
  if (!Array.isArray(vectorsResult) || vectorsResult.length !== inputs.length) {
    throw new ApiSkillError(
      API_SKILL_ERRORS.EMBEDDING_RESPONSE,
      'embed must return one vector per input',
    );
  }
  const vectorList: unknown[] = vectorsResult;
  const queryVector = vectorList[0];
  const dimensions = Array.isArray(queryVector) ? queryVector.length : 0;
  const valid = vectorList.every((vector) => Array.isArray(vector) && vector.length === dimensions
    && vector.length > 0 && vector.every((value) => typeof value === 'number' && Number.isFinite(value)));
  if (!valid) {
    throw new ApiSkillError(
      API_SKILL_ERRORS.EMBEDDING_RESPONSE,
      'embed must return non-empty equal-length numeric vectors',
    );
  }
  const numericVectors: number[][] = vectorList as number[][];
  const embedded: Array<{ operationId: string; score: number }> = [];
  const query = numericVectors[0]!;
  for (let at = 0; at < documents.length; at += 1) {
    const document = numericVectors[at + 1]!;
    const operationId = documentIds[at]!;
    const score = cosineSimilarity(query, document);
    if (score > 0) embedded.push({ operationId, score });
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

function operationShape(method: string, pathTemplate: string): string {
  return `${String(method).toUpperCase()} ${collapseBraces(pathTemplate)}`;
}

interface HybridRecallTaskRecord {
  id: string;
  matchedGold: number;
  hitAtK: number;
  recallAtK: number;
  firstGoldRank: number | null;
  allGoldAtK: boolean;
  ranked: string[];
}

interface HybridRecallReport {
  total: number;
  topK: number;
  scoring: 'hybrid';
  baseScoring: 'bm25' | 'lexical';
  fusion: 'rrf';
  k: number;
  embeddedTexts: number;
  meanRecallAtK: number;
  allGoldAtKRate: number;
  mrr: number;
  tasks: HybridRecallTaskRecord[];
}

/**
 * Measure semantic recall@k for RESTBench-style tasks with hybrid ranking
 * (`{ catalog, tasks, embed, topK, k, scoring }`). Gold operations are the
 * normalized solution pairs; recall is the fraction of catalog-resolvable gold
 * operations in the top-k, and `mrr` uses the first gold rank. Each distinct
 * text is embedded once per evaluation, so catalog documents shared by many
 * tasks do not pay repeated embedding requests.
 */
export async function evaluateRestBenchHybridRecall(options: unknown = {}): Promise<HybridRecallReport> {
  if (!isObject(options)) throw inputError('evaluateRestBenchHybridRecall expects an options object');
  const { catalog, tasks, embed } = options;
  if (!isObject(catalog)) throw inputError('evaluateRestBenchHybridRecall needs an API catalog');
  const operationsValue = catalog.operations;
  if (!Array.isArray(operationsValue)) {
    throw inputError('evaluateRestBenchHybridRecall needs an API catalog');
  }
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw inputError('evaluateRestBenchHybridRecall needs at least one task');
  }
  if (typeof embed !== 'function') throw inputError('evaluateRestBenchHybridRecall needs an embed function');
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
  let k: number = RRF_K;
  if (options.k !== undefined) {
    const value = options.k;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw inputError('evaluateRestBenchHybridRecall k must be a positive number');
    }
    k = value;
  }
  let scoring: 'bm25' | 'lexical' = 'bm25';
  if (options.scoring !== undefined) {
    const value = options.scoring;
    if (value !== 'bm25' && value !== 'lexical') {
      throw inputError('evaluateRestBenchHybridRecall scoring must be lexical or bm25');
    }
    scoring = value;
  }

  const vectorsByText = new Map<string, unknown>();
  let embeddedTexts = 0;
  const cachedEmbed = async (texts: string[]): Promise<unknown[]> => {
    const missing = [...new Set(texts.filter((text) => !vectorsByText.has(text)))];
    if (missing.length > 0) {
      const fresh: unknown = await callEmbed(embed, undefined, missing);
      if (!Array.isArray(fresh) || fresh.length !== missing.length) {
        throw new ApiSkillError(
          API_SKILL_ERRORS.EMBEDDING_RESPONSE,
          'embed must return one vector per input',
        );
      }
      const freshList: unknown[] = fresh;
      for (let at = 0; at < missing.length; at += 1) {
        const text = missing[at];
        if (text !== undefined) vectorsByText.set(text, freshList[at]);
      }
      embeddedTexts += missing.length;
    }
    return texts.map((text) => vectorsByText.get(text));
  };

  // Collect every text the hybrid ranking needs and embed each distinct one in
  // a single batched pass up front. Provider clients batch up to their limit,
  // so this costs far fewer requests than one embedding call per task.
  const batchTexts: string[] = [];
  const queued = new Set<string>();
  const queueText = (text: string): void => {
    if (queued.has(text)) return;
    queued.add(text);
    batchTexts.push(text);
  };
  for (const task of taskList) {
    if (isObject(task) && typeof task.instruction === 'string' && task.instruction.trim() !== '') {
      queueText(task.instruction);
    }
  }
  {
    const seenIds = new Set<string>();
    for (const operation of operationList) {
      if (!isObject(operation) || typeof operation.operationId !== 'string'
        || operation.operationId.trim() === '' || seenIds.has(operation.operationId)) continue;
      seenIds.add(operation.operationId);
      queueText(embeddingText(operation));
    }
  }
  if (batchTexts.length > 0) await cachedEmbed(batchTexts);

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
  const records: HybridRecallTaskRecord[] = [];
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
    const ranked = await rankCatalogOperationsHybrid(catalog, instruction, { embed: cachedEmbed, k, scoring });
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
  return deepFreeze<HybridRecallReport>({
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
