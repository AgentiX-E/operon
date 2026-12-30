// Deterministic value ledger that repairs noisily re-quoted tool values.
//
// In a model-driven tool loop the model routinely re-types a string it saw in
// an earlier tool result (a file body, a message, a path, an identifier) when
// it feeds that value into the next call. Models are lossy copiers: line
// breaks collapse into spaces, words swap order, casing drifts. The ledger
// keeps the exact strings a host observed in tool results and, before a call
// is dispatched, replaces a re-quoted value with the exact observed one when
// the match is unambiguous.
//
// Matching is deliberately conservative. Three cases are recognised:
//   * exact      - the value is already byte-identical: nothing to repair;
//   * normalized - equal after whitespace collapsing, NFC and case folding;
//   * reordered  - free text whose word multiset is equal (punctuation as a
//                  separator, at least three words, not JSON-shaped).
// A value that matches two different recorded strings is ambiguous and is
// never rewritten. Short strings are ignored so ordinary words ("directory",
// "workspace") cannot be silently rewritten. Nothing here reads a clock, does
// I/O or calls a model: the ledger is a pure function of the values observed
// and the repairs it performed.

export const TOOL_VALUE_REPAIR_MIN_LENGTH = 8;

export interface ToolValueLedgerStats {
  observed: number;
  recorded: number;
  matched: number;
  repaired: number;
}

export interface ToolValueLedgerOptions {
  /** Shortest string worth remembering (defaults to {@link TOOL_VALUE_REPAIR_MIN_LENGTH}). */
  readonly minLength?: number;
}

export interface ToolValueLedger {
  /** Remember every string carried by one tool result (JSON text or a bare string). */
  observe(result: unknown): number;
  /** Return the exact recorded form of a re-quoted value, or null when none applies. */
  match(value: string): string | null;
  /** Rewrite Python-style string literals inside one call string through {@link match}. */
  repairText(text: string): string;
  stats(): Readonly<ToolValueLedgerStats>;
  reset(): void;
}

function normalizedKey(value: string): string {
  return value.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function wordKey(value: string): string {
  return normalizedKey(value).split(/[^\p{L}\p{N}#@._-]+/u).filter(Boolean).sort().join(' ');
}

function wordCount(value: string): number {
  return normalizedKey(value).split(' ').filter(Boolean).length;
}

function isJsonShaped(value: string): boolean {
  const head = value.trimStart()[0];
  return head === '{' || head === '[';
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item, out);
  }
}

function indexAdd(index: Map<string, Set<string>>, key: string, value: string): void {
  const bucket = index.get(key);
  if (bucket === undefined) index.set(key, new Set([value]));
  else bucket.add(value);
}

function readOptions(value: unknown): number {
  if (value === undefined) return TOOL_VALUE_REPAIR_MIN_LENGTH;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('tool value ledger options must be an object');
  }
  const raw = (value as { minLength?: unknown }).minLength;
  if (raw === undefined) return TOOL_VALUE_REPAIR_MIN_LENGTH;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw new TypeError('tool value ledger minLength must be a positive integer');
  }
  return raw;
}

function decodeLiteral(raw: string): string {
  let out = '';
  for (let at = 0; at < raw.length; at += 1) {
    const char = raw[at]!;
    if (char !== '\\' || at + 1 >= raw.length) {
      out += char;
      continue;
    }
    const next = raw[at + 1]!;
    at += 1;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === '\\' || next === '\'' || next === '"') out += next;
    else out += `\\${next}`;
  }
  return out;
}

function encodeLiteral(value: string): string {
  let out = '\'';
  for (const char of value) {
    if (char === '\\') out += '\\\\';
    else if (char === '\'') out += '\\\'';
    else if (char === '\n') out += '\\n';
    else if (char === '\r') out += '\\r';
    else if (char === '\t') out += '\\t';
    else out += char;
  }
  return `${out}'`;
}

/**
 * Create a value ledger. `observe` accepts the raw text a tool returned (a
 * JSON document or a bare string) and remembers each string it carries that is
 * at least `minLength` characters long; `repairText` rewrites quoted literals
 * whose decoded value is an unambiguous noisy copy of a remembered value.
 */
export function createToolValueLedger(options: unknown = undefined): ToolValueLedger {
  const minLength = readOptions(options);
  const byNormalized = new Map<string, Set<string>>();
  const byWords = new Map<string, Set<string>>();
  const counters: ToolValueLedgerStats = { observed: 0, recorded: 0, matched: 0, repaired: 0 };

  function record(value: string): boolean {
    if (value.length < minLength) return false;
    const before = byNormalized.get(normalizedKey(value))?.has(value) === true;
    indexAdd(byNormalized, normalizedKey(value), value);
    if (!isJsonShaped(value) && wordCount(value) >= 3) indexAdd(byWords, wordKey(value), value);
    return !before;
  }

  function unique(bucket: Set<string> | undefined, value: string): string | null {
    if (bucket === undefined || bucket.size !== 1 || bucket.has(value)) return null;
    return [...bucket][0]!;
  }

  function matchValue(value: string): string | null {
    if (value.length < minLength) return null;
    const normalized = unique(byNormalized.get(normalizedKey(value)), value);
    if (normalized !== null) {
      counters.matched += 1;
      return normalized;
    }
    if (isJsonShaped(value) || wordCount(value) < 3) return null;
    const reordered = unique(byWords.get(wordKey(value)), value);
    if (reordered === null) return null;
    counters.matched += 1;
    return reordered;
  }

  return {
    observe(result: unknown): number {
      counters.observed += 1;
      const candidates: string[] = [];
      if (typeof result === 'string') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(result);
        } catch {
          parsed = undefined;
        }
        if (parsed !== undefined && parsed !== null && typeof parsed === 'object') {
          collectStrings(parsed, candidates);
        } else {
          candidates.push(result);
        }
      } else {
        collectStrings(result, candidates);
      }
      let added = 0;
      for (const candidate of candidates) {
        if (record(candidate)) added += 1;
      }
      counters.recorded += added;
      return added;
    },

    match(value: string): string | null {
      return matchValue(value);
    },

    repairText(text: string): string {
      let out = '';
      let at = 0;
      while (at < text.length) {
        const char = text[at]!;
        if (char !== '\'' && char !== '"') {
          out += char;
          at += 1;
          continue;
        }
        let end = at + 1;
        while (end < text.length && text[end] !== char) {
          end += text[end] === '\\' ? 2 : 1;
        }
        if (end >= text.length) {
          out += text.slice(at);
          break;
        }
        const decoded = decodeLiteral(text.slice(at + 1, end));
        const replacement = matchValue(decoded);
        if (replacement === null) {
          out += text.slice(at, end + 1);
        } else {
          counters.repaired += 1;
          out += encodeLiteral(replacement);
        }
        at = end + 1;
      }
      return out;
    },

    stats(): Readonly<ToolValueLedgerStats> {
      return Object.freeze({ ...counters });
    },

    reset(): void {
      byNormalized.clear();
      byWords.clear();
      counters.observed = 0;
      counters.recorded = 0;
      counters.matched = 0;
      counters.repaired = 0;
    },
  };
}
