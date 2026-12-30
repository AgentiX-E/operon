// Query-aware bounded excerpts for fetched web content.
//
// Tool results that carry whole pages can overflow a model's context, while a
// plain head cap drops the very passage that answers the question. This
// extractor splits rendered text into paragraphs, ranks them by how many query
// terms they contain, keeps the highest-ranked passages in document order up
// to the character budget, and falls back to a marked head cap when no
// paragraph matches or the query carries no usable terms.

export const QUERY_EXCERPT_MIN_PASSAGE_CHARS = 80;

/** Separator placed between non-adjacent selected passages. */
export const QUERY_EXCERPT_SEPARATOR = '\n...\n';

const TERM_PATTERN = /[\p{L}\p{N}]{3,}/gu;

function headCap(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[truncated ${text.length - maxChars} characters]`;
}

function queryTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const match of query.toLowerCase().matchAll(TERM_PATTERN)) {
    const term = match[0];
    if (seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
  }
  return terms;
}

/**
 * Return at most `maxChars` characters of `text` relevance-ranked by `query`.
 * A zero `maxChars` (or text that already fits) returns the text unchanged.
 */
export function extractRelevantExcerpt(text: string, query: string, maxChars: number): string {
  if (typeof text !== 'string' || typeof query !== 'string') {
    throw new TypeError('query excerpt needs string text and query');
  }
  if (typeof maxChars !== 'number' || !Number.isInteger(maxChars) || maxChars < 0) {
    throw new TypeError('query excerpt maxChars must be a non-negative integer');
  }
  if (maxChars === 0 || text.length <= maxChars) return text;
  const terms = queryTerms(query);
  if (terms.length === 0) return headCap(text, maxChars);
  const paragraphs = text.split(/\n+/).map((line) => line.trim()).filter((line) => line !== '');
  const scored: Array<{ index: number; text: string; score: number }> = [];
  for (let index = 0; index < paragraphs.length; index += 1) {
    const lower = paragraphs[index]!.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (lower.includes(term)) score += 1;
    }
    if (score > 0) scored.push({ index, text: paragraphs[index]!, score });
  }
  if (scored.length === 0) return headCap(text, maxChars);
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const selected: Array<{ index: number; text: string }> = [];
  let remaining = maxChars;
  for (const candidate of scored) {
    const separatorCost = selected.length === 0 ? 0 : QUERY_EXCERPT_SEPARATOR.length;
    if (remaining - separatorCost < QUERY_EXCERPT_MIN_PASSAGE_CHARS) break;
    const passageBudget = remaining - separatorCost;
    let passage = candidate.text;
    if (passage.length > passageBudget) {
      const lower = passage.toLowerCase();
      let firstHit = passage.length;
      for (const term of terms) {
        const at = lower.indexOf(term);
        if (at !== -1 && at < firstHit) firstHit = at;
      }
      const start = Math.min(
        Math.max(0, firstHit - Math.floor(passageBudget / 2)),
        passage.length - passageBudget,
      );
      passage = passage.slice(start, start + passageBudget).trim();
    }
    if (passage.length === 0) continue;
    selected.push({ index: candidate.index, text: passage });
    remaining -= passage.length + separatorCost;
  }
  if (selected.length === 0) return headCap(text, maxChars);
  selected.sort((a, b) => a.index - b.index);
  const body = selected.map((entry) => entry.text).join(QUERY_EXCERPT_SEPARATOR);
  return `${body}\n[excerpted from ${text.length} characters: ${selected.length} passages]`;
}
