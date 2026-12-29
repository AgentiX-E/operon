// Two-stage skill dispatch: flat deterministic BM25 recall, then a soft
// category rerank. Hierarchical structure is never used as a filter: a wrong
// route must not drop the right skill. The flat stage retrieves the candidates
// (Recall@50 is the recall upper bound) and the category route score only
// multiplies the flat score by `1 + lambda * normalizedRouteScore` (default
// lambda = 0.25). Failure modes degrade to the flat ordering, never below it.

import { buildIndex, search } from './wiki.js';
import type { SkillWiki } from './wiki.js';

export const DISPATCH_DEFAULTS = Object.freeze({
  candidateK: 50,
  lambda: 0.25,
  routeK: 10,
});

export interface DispatchOptions {
  readonly candidateK?: number;
  readonly lambda?: number;
  readonly routeK?: number;
}

export interface DispatcherHit {
  readonly digest: string;
  readonly path: readonly string[];
  readonly name: string;
  readonly score: number;
}

interface RankedDoc {
  readonly [key: string]: unknown;
  readonly digest?: string;
  readonly id?: string;
  readonly path?: readonly string[];
  readonly name?: string;
  readonly description?: string;
  readonly text?: string;
  readonly steps?: ReadonlyArray<{ readonly op?: string; readonly description?: string; readonly [key: string]: unknown }>;
}

interface RankedHit<T extends RankedDoc> {
  readonly doc: T;
  readonly id: string | null;
  readonly score: number;
}

interface RouteDoc extends RankedDoc {
  readonly path: readonly string[];
  readonly id: string;
}

/**
 * Category of a skill path. Canonical namespaces are
 * `skills/<platform>/<category>/<id>`; shorter paths use their last segment.
 */
export function routeCategoryOf(path: readonly string[] | undefined): string {
  if (path === undefined || path.length === 0) return 'uncategorized';
  // `path[2]` / `path[length - 1]` exist by the length guards above.
  if (path[0] === 'skills' && path.length >= 4) return path[2] as string;
  return path[path.length - 1] as string;
}

/** Soft rerank: multiply the flat score by a bounded route prior, never drop. */
export function softRerank<T extends RankedDoc>(
  hits: ReadonlyArray<RankedHit<T>>,
  routeScores: ReadonlyMap<string, number>,
  lambda: number = DISPATCH_DEFAULTS.lambda,
): Array<RankedHit<T>> {
  const reranked = hits.map((hit) => {
    const category = routeCategoryOf(hit.doc.path);
    const route = routeScores.get(category) ?? 0;
    return { ...hit, score: hit.score * (1 + lambda * route) };
  });
  reranked.sort((a, b) => b.score - a.score
    || String(a.doc.path?.join('/') ?? '').localeCompare(String(b.doc.path?.join('/') ?? ''))
    || String(a.doc.digest ?? a.id ?? '').localeCompare(String(b.doc.digest ?? b.id ?? '')));
  return reranked;
}

function buildRouteIndex(nodes: readonly RankedDoc[]): ReturnType<typeof buildIndex<RouteDoc>> {
  const groups = new Map<string, string[]>();
  for (const node of nodes) {
    const category = routeCategoryOf(node.path);
    const bucket = groups.get(category) ?? [];
    bucket.push(node.name as string);
    // Wiki nodes always carry a steps array (enforced by SkillWiki.put).
    for (const step of node.steps as ReadonlyArray<{ readonly op?: string; readonly description?: string }>) {
      bucket.push(step.op as string, step.description ?? '');
    }
    groups.set(category, bucket);
  }
  const docs: RouteDoc[] = [...groups.keys()].sort().map((category) => ({
    id: `route:${category}`,
    path: ['route', category],
    name: category,
    description: '',
    text: [category, ...(groups.get(category) as string[])].join(' '),
  }));
  return buildIndex(docs);
}

function normalizedRouteScores(
  routeIndex: ReturnType<typeof buildIndex<RouteDoc>>,
  query: string,
  lambda: number,
): Map<string, number> {
  if (lambda <= 0) return new Map();
  const hits = search(routeIndex, query, { topK: routeIndex.count });
  const max = hits.reduce((peak, hit) => Math.max(peak, hit.score), 0);
  const scores = new Map<string, number>();
  if (max <= 0) return scores;
  for (const hit of hits) {
    const category = hit.doc.path[1] as string;
    scores.set(category, hit.score / max);
  }
  return scores;
}

export interface SkillDispatcher {
  retrieve(query: string, options?: { topK?: number }): DispatcherHit[];
  flatRetrieve(query: string, options?: { topK?: number }): DispatcherHit[];
  readonly options: Readonly<Required<DispatchOptions>>;
}

/**
 * Build the deterministic two-stage dispatcher over a SkillWiki. The flat and
 * route indexes are rebuilt only when the wiki gains nodes.
 */
export function createSkillDispatcher(
  wiki: SkillWiki,
  options: DispatchOptions = {},
): SkillDispatcher {
  const resolved: Required<DispatchOptions> = {
    candidateK: options.candidateK ?? DISPATCH_DEFAULTS.candidateK,
    lambda: options.lambda ?? DISPATCH_DEFAULTS.lambda,
    routeK: options.routeK ?? DISPATCH_DEFAULTS.routeK,
  };
  if (!Number.isInteger(resolved.candidateK) || resolved.candidateK <= 0) {
    throw new TypeError('candidateK must be a positive integer');
  }
  if (!Number.isFinite(resolved.lambda) || resolved.lambda < 0) {
    throw new TypeError('lambda must be a non-negative finite number');
  }
  if (!Number.isInteger(resolved.routeK) || resolved.routeK <= 0) {
    throw new TypeError('routeK must be a positive integer');
  }
  let cachedSize = -1;
  let flatIndex: ReturnType<typeof buildIndex<RankedDoc>> | null = null;
  let routeIndex: ReturnType<typeof buildIndex<RouteDoc>> | null = null;
  const ensure = (): void => {
    const size = wiki.nodes.size;
    if (flatIndex !== null && routeIndex !== null && size === cachedSize) return;
    const nodes = wiki.list() as unknown as RankedDoc[];
    flatIndex = buildIndex(nodes);
    routeIndex = buildRouteIndex(nodes);
    cachedSize = size;
  };
  const toHit = (hit: RankedHit<RankedDoc>): DispatcherHit => ({
    // Wiki nodes always carry digest, path and name (enforced by SkillWiki.put).
    digest: hit.doc.digest as string,
    path: [...(hit.doc.path as readonly string[])],
    name: hit.doc.name as string,
    score: hit.score,
  });
  return {
    options: Object.freeze({ ...resolved }),
    flatRetrieve(query, retrieval = {}) {
      const topK = retrieval.topK ?? 5;
      if (!Number.isInteger(topK) || topK <= 0) return [];
      ensure();
      return search(flatIndex, query, { topK }).map((hit) => toHit(hit as RankedHit<RankedDoc>));
    },
    retrieve(query, retrieval = {}) {
      const topK = retrieval.topK ?? 5;
      if (!Number.isInteger(topK) || topK <= 0) return [];
      ensure();
      const candidates = search(flatIndex, query, { topK: Math.max(resolved.candidateK, topK) });
      if (candidates.length === 0) return [];
      const scores = normalizedRouteScores(routeIndex!, query, resolved.lambda);
      return softRerank(candidates as Array<RankedHit<RankedDoc>>, scores, resolved.lambda)
        .slice(0, topK)
        .map(toHit);
    },
  };
}
