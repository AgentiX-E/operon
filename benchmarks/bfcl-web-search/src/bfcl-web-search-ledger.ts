// Benchmark-side evidence ledger for the BFCL v4 agentic `web_search` arm.
//
// The ledger is a deterministic, bounded digest of the search results and
// fetched page excerpts an item has already retrieved. The grounded
// finalization protocol appends it to one tool-free final request so the final
// answer is written from the collected evidence instead of from model memory.
// It never sees ground truth: it reads only the tool name, the tool arguments
// and the tool result text the model already received. Nothing here is
// exported from any product package.

export const BFCL_EVIDENCE_LEDGER_DEFAULTS = Object.freeze({
  maxEntries: 24,
  maxEntryChars: 360,
  maxChunksPerFetch: 2,
  maxSearchHits: 8,
  maxChars: 4000,
});

type LedgerOptionName = keyof typeof BFCL_EVIDENCE_LEDGER_DEFAULTS;

const OPTION_BOUNDS: Readonly<Record<LedgerOptionName, readonly [number, number]>> = Object.freeze({
  maxEntries: [1, 64],
  maxEntryChars: [16, 2000],
  maxChunksPerFetch: [1, 8],
  maxSearchHits: [1, 20],
  maxChars: [16, 20000],
});

/** Function words dropped from a question before relevance scoring. */
const STOPWORDS = new Set([
  'about', 'above', 'after', 'again', 'against', 'also', 'among', 'and', 'any', 'are', 'because', 'been',
  'before', 'being', 'between', 'both', 'but', 'can', 'could', 'did', 'does', 'doing', 'down', 'during',
  'each', 'few', 'for', 'from', 'further', 'had', 'has', 'have', 'having', 'her', 'here', 'hers', 'him',
  'his', 'how', 'into', 'its', 'itself', 'just', 'more', 'most', 'not', 'now', 'off', 'once', 'only',
  'other', 'our', 'ours', 'out', 'over', 'own', 'same', 'she', 'should', 'some', 'such', 'than', 'that',
  'the', 'their', 'theirs', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'too',
  'under', 'until', 'very', 'was', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'whom',
  'why', 'will', 'with', 'would', 'you', 'your', 'yours',
]);

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function boundedOption(
  raw: Record<string, unknown>,
  name: LedgerOptionName,
): number {
  const value = raw[name];
  const [min, max] = OPTION_BOUNDS[name];
  if (value === undefined) return BFCL_EVIDENCE_LEDGER_DEFAULTS[name];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`ledger ${name} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

/** Distinct lowercase alphanumeric question terms of length >= 3, minus stopwords. */
export function evidenceQueryTerms(question: string): readonly string[] {
  const seen = new Set<string>();
  for (const term of question.toLowerCase().split(/[^a-z0-9]+/)) {
    if (term.length >= 3 && !STOPWORDS.has(term)) seen.add(term);
  }
  return [...seen];
}

/** Number of query terms that appear in the text (case-insensitive substring). */
export function scoreEvidenceText(terms: readonly string[], text: string): number {
  const lower = text.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (lower.includes(term)) score += 1;
  }
  return score;
}

/** Split page text into bounded chunks on paragraph and sentence boundaries. */
export function chunkEvidenceText(text: string, maxChars: number): readonly string[] {
  const chunks: string[] = [];
  for (const paragraph of text.split(/\n+/)) {
    const trimmed = paragraph.trim();
    if (trimmed === '') continue;
    if (trimmed.length <= maxChars) {
      chunks.push(trimmed);
      continue;
    }
    let current = '';
    for (const piece of trimmed.split(/(?<=[.!?])\s+/)) {
      const next = current === '' ? piece : `${current} ${piece}`;
      if (next.length <= maxChars) {
        current = next;
        continue;
      }
      if (current !== '') chunks.push(current);
      current = piece.length <= maxChars ? piece : piece.slice(0, maxChars);
    }
    if (current !== '') chunks.push(current);
  }
  return chunks;
}

export interface BfclEvidenceEntry {
  readonly tool: string;
  readonly source: string;
  readonly text: string;
  readonly score: number;
  readonly seq: number;
}

export interface BfclEvidenceLedger {
  readonly size: number;
  observe(tool: string, argsText: string, resultText: string): void;
  entries(): readonly BfclEvidenceEntry[];
  render(): string;
}

interface LedgerBounds {
  readonly maxEntries: number;
  readonly maxEntryChars: number;
  readonly maxChunksPerFetch: number;
  readonly maxSearchHits: number;
  readonly maxChars: number;
}

interface PayloadCursor {
  readonly text: string;
  at: number;
}

const PAYLOAD_LITERALS: readonly (readonly [string, unknown])[] = [
  ['True', true], ['False', false], ['None', null], ['true', true], ['false', false], ['null', null],
];

function payloadError(): never {
  throw new TypeError('invalid tool payload');
}

function skipPayloadSpace(cursor: PayloadCursor): void {
  while (cursor.at < cursor.text.length && /\s/.test(cursor.text.charAt(cursor.at))) cursor.at += 1;
}

function parsePayloadString(cursor: PayloadCursor): string {
  const quote = cursor.text.charAt(cursor.at);
  cursor.at += 1;
  let out = '';
  for (;;) {
    const ch = cursor.text.charAt(cursor.at);
    if (ch === '') payloadError();
    cursor.at += 1;
    if (ch === quote) return out;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const esc = cursor.text.charAt(cursor.at);
    cursor.at += 1;
    if (esc === 'n') out += '\n';
    else if (esc === 'r') out += '\r';
    else if (esc === 't') out += '\t';
    else if (esc === 'x' || esc === 'u') {
      const width = esc === 'x' ? 2 : 4;
      out += String.fromCharCode(Number.parseInt(cursor.text.slice(cursor.at, cursor.at + width), 16));
      cursor.at += width;
    } else out += esc;
  }
}

function parsePayloadArray(cursor: PayloadCursor): readonly unknown[] {
  cursor.at += 1;
  const list: unknown[] = [];
  skipPayloadSpace(cursor);
  if (cursor.text.charAt(cursor.at) === ']') {
    cursor.at += 1;
    return list;
  }
  for (;;) {
    list.push(parsePayloadValue(cursor));
    skipPayloadSpace(cursor);
    const sep = cursor.text.charAt(cursor.at);
    cursor.at += 1;
    if (sep === ']') return list;
    if (sep !== ',') payloadError();
  }
}

function parsePayloadObject(cursor: PayloadCursor): Record<string, unknown> {
  cursor.at += 1;
  const out: Record<string, unknown> = {};
  skipPayloadSpace(cursor);
  if (cursor.text.charAt(cursor.at) === '}') {
    cursor.at += 1;
    return out;
  }
  for (;;) {
    skipPayloadSpace(cursor);
    const key = parsePayloadString(cursor);
    skipPayloadSpace(cursor);
    if (cursor.text.charAt(cursor.at) !== ':') payloadError();
    cursor.at += 1;
    out[key] = parsePayloadValue(cursor);
    skipPayloadSpace(cursor);
    const sep = cursor.text.charAt(cursor.at);
    cursor.at += 1;
    if (sep === '}') return out;
    if (sep !== ',') payloadError();
  }
}

function parsePayloadValue(cursor: PayloadCursor): unknown {
  skipPayloadSpace(cursor);
  const ch = cursor.text.charAt(cursor.at);
  if (ch === '[') return parsePayloadArray(cursor);
  if (ch === '{') return parsePayloadObject(cursor);
  if (ch === "'" || ch === '"') return parsePayloadString(cursor);
  for (const [literal, value] of PAYLOAD_LITERALS) {
    if (cursor.text.startsWith(literal, cursor.at)) {
      cursor.at += literal.length;
      return value;
    }
  }
  const number = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(cursor.text.slice(cursor.at));
  if (number !== null) {
    cursor.at += number[0].length;
    return Number(number[0]);
  }
  payloadError();
}

/**
 * Parse one BFCL tool payload: search results arrive as a Python `repr` list
 * of dicts (`[{'title': ...}]`) and fetch results as a JSON object
 * (`{"content": ...}`). Malformed text yields null so the ledger never records
 * a partial read as evidence.
 */
export function parseBfclToolPayload(text: string): unknown {
  try {
    const cursor: PayloadCursor = { text, at: 0 };
    const value = parsePayloadValue(cursor);
    skipPayloadSpace(cursor);
    return cursor.at === text.length ? value : null;
  } catch {
    return null;
  }
}

function topIndexes(scores: readonly number[], limit: number): readonly number[] {
  return scores
    .map((score, index) => ({ score, index }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .map((entry) => entry.index);
}

/**
 * Create one bounded evidence ledger for an item.
 *
 * `observe(tool, argsText, resultText)` accepts the BFCL tool payloads:
 * `search_engine_query` returns a JSON array of `{ title, href, body? }` and
 * `fetch_url_content` returns `{ content }`. Error payloads, malformed JSON and
 * unknown tool names are ignored so the ledger never records a failed read as
 * evidence.
 */
export function createBfclEvidenceLedger(options: unknown): BfclEvidenceLedger {
  if (!isRecord(options)) throw new TypeError('createBfclEvidenceLedger needs an options object');
  for (const key of Object.keys(options)) {
    if (key !== 'question' && !(key in OPTION_BOUNDS)) {
      throw new TypeError(`unknown ledger option ${key}`);
    }
  }
  if (typeof options.question !== 'string') throw new TypeError('ledger question must be a string');
  const bounds: LedgerBounds = {
    maxEntries: boundedOption(options, 'maxEntries'),
    maxEntryChars: boundedOption(options, 'maxEntryChars'),
    maxChunksPerFetch: boundedOption(options, 'maxChunksPerFetch'),
    maxSearchHits: boundedOption(options, 'maxSearchHits'),
    maxChars: boundedOption(options, 'maxChars'),
  };
  const terms = evidenceQueryTerms(options.question);
  const collected: BfclEvidenceEntry[] = [];
  const seenTexts = new Set<string>();
  let seq = 0;

  const add = (tool: string, source: string, rawText: string, score: number): void => {
    const text = rawText.length <= bounds.maxEntryChars
      ? rawText : rawText.slice(0, bounds.maxEntryChars);
    if (seenTexts.has(text)) return;
    seenTexts.add(text);
    collected.push(Object.freeze({ tool, source, text, score, seq }));
    seq += 1;
  };

  const observeSearch = (resultText: string): void => {
    const parsed = parseBfclToolPayload(resultText);
    if (!Array.isArray(parsed)) return;
    let added = 0;
    for (const hit of parsed) {
      if (added >= bounds.maxSearchHits) break;
      if (!isRecord(hit)) continue;
      const parts = [hit.title, hit.href, hit.body]
        .filter((part): part is string => typeof part === 'string' && part !== '');
      if (parts.length === 0) continue;
      const text = parts.join(' — ');
      const href = typeof hit.href === 'string' ? hit.href : '';
      add('search_engine_query', href, text, scoreEvidenceText(terms, text));
      added += 1;
    }
  };

  const observeFetch = (argsText: string, resultText: string): void => {
    const parsed = parseBfclToolPayload(resultText);
    if (!isRecord(parsed) || typeof parsed.content !== 'string') return;
    const args = parseBfclToolPayload(argsText);
    const url = isRecord(args) && typeof args.url === 'string' ? args.url.trim() : '';
    const chunks = chunkEvidenceText(parsed.content, bounds.maxEntryChars);
    if (chunks.length === 0) return;
    const scores = chunks.map((chunk) => scoreEvidenceText(terms, chunk));
    for (const index of topIndexes(scores, bounds.maxChunksPerFetch)) {
      const chunk = chunks[index]!;
      add('fetch_url_content', url, url === '' ? chunk : `${url} — ${chunk}`, scores[index]!);
    }
  };

  const entries = (): readonly BfclEvidenceEntry[] => topIndexes(
    collected.map((entry) => entry.score), bounds.maxEntries,
  ).map((index) => collected[index]!);

  const render = (): string => {
    const lines = entries().map((entry, index) => `[${index + 1}] ${entry.text}`);
    const selected: string[] = [];
    let length = 0;
    for (const line of lines) {
      const cost = selected.length === 0 ? line.length : line.length + 1;
      if (length + cost <= bounds.maxChars) {
        selected.push(line);
        length += cost;
        continue;
      }
      if (selected.length === 0) selected.push(line.slice(0, bounds.maxChars));
      break;
    }
    return selected.join('\n');
  };

  return Object.freeze({
    get size(): number {
      return collected.length;
    },
    observe(tool: string, argsText: string, resultText: string): void {
      if (resultText.trim() === '') return;
      if (tool === 'search_engine_query') observeSearch(resultText);
      else if (tool === 'fetch_url_content') observeFetch(argsText, resultText);
    },
    entries,
    render,
  });
}
