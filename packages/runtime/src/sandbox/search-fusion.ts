// Reciprocal-rank fusion over ranked search result lists.
//
// Multiple search engines return overlapping, differently ordered lists. RRF
// scores each URL by the sum of 1 / (k + rank) across the lists that returned
// it, keeps the first-seen title/url/snippet, fills an empty snippet from a
// later list, and breaks score ties by first-seen order.

export const SEARCH_FUSION_RRF_K = 60;

export interface RankedSearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

/**
 * Fuse ranked result lists into one ordered list of at most `limit` entries.
 * `equals` decides when two results are the same document; URL equality is
 * used when it is omitted.
 */
export function fuseRankedResults(
  engineRanks: readonly (readonly RankedSearchResult[])[],
  limit: number,
  k: number = SEARCH_FUSION_RRF_K,
): readonly RankedSearchResult[] {
  if (!Array.isArray(engineRanks)) throw new TypeError('search fusion needs an array of ranked lists');
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0) {
    throw new TypeError('search fusion limit must be a non-negative integer');
  }
  if (typeof k !== 'number' || !Number.isFinite(k) || k <= 0) {
    throw new TypeError('search fusion k must be a positive finite number');
  }
  interface FusedEntry { score: number; order: number; title: string; url: string; snippet: string; }
  const fused = new Map<string, FusedEntry>();
  let order = 0;
  for (const results of engineRanks as readonly (readonly RankedSearchResult[])[]) {
    results.forEach((result: RankedSearchResult, index: number) => {
      const contribution = 1 / (k + index + 1);
      const existing = fused.get(result.url);
      if (existing === undefined) {
        fused.set(result.url, {
          score: contribution, order, title: result.title, url: result.url, snippet: result.snippet,
        });
        order += 1;
        return;
      }
      existing.score += contribution;
      if (existing.snippet === '' && result.snippet !== '') existing.snippet = result.snippet;
    });
  }
  const ranked = [...fused.values()]
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit);
  return Object.freeze(ranked.map((entry) => Object.freeze({
    title: entry.title, url: entry.url, snippet: entry.snippet,
  })));
}
