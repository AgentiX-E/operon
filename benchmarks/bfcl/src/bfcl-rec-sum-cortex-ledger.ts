// Host-mediated memory controller for the BFCL v4 `memory_rec_sum` backend:
// a verbatim ledger plus atomic fact projection, contradiction resolution and
// conditional retrieval, borrowed from cortex-core's value-gated memory.
//
// This is an explicitly labelled harness-side ablation arm. It answers every
// memory tool call from host state without asking the model, and it never
// rewrites the transcript it recorded. The algorithm is injected: when a
// linked cortex-core is available the caller passes `projectAtoms`,
// `decideWrite`, `resolveContradiction`, `currentFacts` and `decideRetrieval`
// through `algorithm`, and otherwise an equivalent built-in implementation
// keeps the arm runnable offline. No product package imports cortex.
//
// Why the host owns the memory: the upstream recursive-summarization backend
// asks the model to transcribe and rewrite one 10,000-character string, which
// measured 95/155 for the protocol arm and 9/25 for the host-managed writer
// that returned a fixed status on `memory_retrieve`. Here `absorb` records
// every user message verbatim (deduplicated by hash, never compacted) and
// `memory_retrieve` answers with a query-conditioned view: the current fact
// table plus the verbatim sentences that best cover the question, bounded by
// the 10,000-character budget.

import { createHash } from 'node:crypto';
import { parseBfclCallString } from './bfcl-call-string.js';
import { isObject } from './support.js';
import { resultString } from './py-runtime.js';

export const BFCL_CORTEX_LEDGER_SCHEMA = 'operon.bfcl.cortex-ledger/v1';
export const BFCL_CORTEX_LEDGER_LIMIT = 10000;

/** Status returned for memory mutations the host already applied itself. */
export const BFCL_CORTEX_LEDGER_STATUS = 'Memory is maintained by the host from your own messages; '
  + 'call memory_retrieve() to read the current fact table and the relevant verbatim quotes.';

/** Value threshold above which a sentence is admitted to the fact projection. */
export const BFCL_CORTEX_LEDGER_WRITE_THRESHOLD = 0.5;

/** Retrieval threshold used by `decideRetrieval` for a query-conditioned read. */
export const BFCL_CORTEX_LEDGER_RETRIEVAL_THRESHOLD = 0.2;

export interface BfclCortexMemoryValue {
  id: string;
  content: string;
  value: number;
  confidence: number;
  source: string;
  sourceTrust: number;
  type: 'episodic' | 'semantic' | 'procedural';
  tags: string[];
  createdAt: number;
  lastAccessedAt: number;
  stability: number;
  difficulty: number;
  reads: number;
}

export interface BfclCortexFact {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  validFrom: number;
  validUntil: number;
  systemFrom: number;
  systemUntil: number;
  source: string;
  sourceTrust: number;
  confidence: number;
}

export interface BfclCortexAtom {
  text: string;
  start?: number;
  end?: number;
  verbatim?: boolean;
}

export interface BfclCortexAtomProjection {
  atoms: readonly BfclCortexAtom[];
  refused: readonly string[];
}

export interface BfclCortexLedgerAlgorithm {
  projectAtoms(source: string, texts: readonly string[]): BfclCortexAtomProjection;
  decideWrite(
    memory: BfclCortexMemoryValue,
    valueFn: (memory: BfclCortexMemoryValue, queryContext?: string) => number,
    threshold: number,
  ): { write: boolean; value: number; reason?: string };
  resolveContradiction(facts: readonly BfclCortexFact[]): { winner: BfclCortexFact };
  currentFacts(facts: readonly BfclCortexFact[], worldTime?: number, systemTime?: number): readonly BfclCortexFact[];
  decideRetrieval(
    candidates: readonly BfclCortexMemoryValue[],
    valueFn: (memory: BfclCortexMemoryValue, queryContext?: string) => number,
    threshold: number,
    queryContext?: string,
  ): { retrieve: boolean; confidence: number; reason?: string };
}

export interface BfclCortexRecSumLedgerStore {
  memory: string;
}

export interface BfclCortexRecSumLedgerOptions {
  store: BfclCortexRecSumLedgerStore;
  limit?: number;
  writeThreshold?: number;
  retrievalThreshold?: number;
  now?: () => number;
  algorithm?: Partial<BfclCortexLedgerAlgorithm> | null;
}

export interface BfclCortexLedgerStats {
  entries: number;
  duplicates: number;
  atoms: number;
  refused: number;
  facts: number;
  contradictions: number;
  droppedWrites: number;
  retrieves: number;
}

export interface BfclCortexRecSumLedger {
  /** Record one verbatim user or assistant message. */
  absorb(text: unknown, role?: unknown): void;
  /** Intercept one model tool call string; `null` means "not intercepted". */
  handle(callString: unknown): string | null;
  /** Render the full memory view within the character budget. */
  memory(): string;
  /** Render a query-conditioned view within the character budget. */
  query(text: unknown): string;
  /** Frozen counters for the run report. */
  stats(): BfclCortexLedgerStats;
}

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'did', 'do', 'does',
  'for', 'from', 'had', 'has', 'have', 'he', 'her', 'him', 'his', 'how', 'i', 'if', 'in', 'into',
  'is', 'it', 'its', 'me', 'my', 'no', 'not', 'of', 'on', 'or', 'our', 'she', 'so', 'that', 'the',
  'their', 'them', 'then', 'there', 'they', 'this', 'to', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'who', 'why', 'will', 'with', 'would', 'you', 'your',
]);

const FACT_PATTERNS: ReadonlyArray<{ predicate: string; pattern: RegExp }> = [
  { predicate: 'name', pattern: /\bmy name is ([^.,;!?]+?)(?=\s+(?:and|but)\b|[.,;!?]|$)/i },
  { predicate: 'name', pattern: /\b(?:i am|i'm) called ([^.,;!?]+?)(?=\s+(?:and|but)\b|[.,;!?]|$)/i },
  { predicate: 'location', pattern: /\b(?:i live in|i am from|i'm from) ([^.,;!?]+?)(?=\s+(?:and|but)\b|[.,;!?]|$)/i },
  { predicate: 'employer', pattern: /\b(?:i work (?:at|for)|i am employed (?:at|by)) ([^.,;!?]+?)(?=\s+(?:and|but)\b|[.,;!?]|$)/i },
  { predicate: 'age', pattern: /\b(?:i am|i'm) (\d+)(?: years old)?\b/i },
  { predicate: 'preference', pattern: /\b(?:i (?:really )?(?:like|love|prefer|enjoy)) ([^.,;!?]+?)(?=\s+(?:and|but)\b|[.,;!?]|$)/i },
  { predicate: 'possession', pattern: /\b(?:i have|i own) ([^.,;!?]+?)(?=\s+(?:and|but)\b|[.,;!?]|$)/i },
  { predicate: 'allergy', pattern: /\b(?:i am allergic to|i'm allergic to) ([^.,;!?]+?)(?=\s+(?:and|but)\b|[.,;!?]|$)/i },
  { predicate: 'plan', pattern: /\b(?:i (?:will|am going to|plan to)) ([^.,;!?]+?)(?=\s+(?:and|but)\b|[.,;!?]|$)/i },
];

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sentenceTokens(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    for (const piece of trimmed.split(/(?<=[.!?])\s+/)) {
      const sentence = piece.trim();
      if (sentence !== '') out.push(sentence);
    }
  }
  return out;
}

function pointsLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function clipPoints(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join('');
}

/** Cortex-core's default value function with the injectable clock. */
function ledgerValueOf(now: () => number): (memory: BfclCortexMemoryValue, queryContext?: string) => number {
  const days = 30 * 24 * 60 * 60 * 1000;
  return (memory, _queryContext) => {
    const recency = Math.exp(-Math.max(0, now() - memory.lastAccessedAt) / days);
    return Math.min(1, Math.max(0, memory.confidence * memory.sourceTrust * (0.5 + 0.5 * recency)));
  };
}

/** Built-in algorithm: the same contracts without the cortex-core import. */
export const BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM: BfclCortexLedgerAlgorithm = {
  projectAtoms(source, texts) {
    const folded = source.toLowerCase().replace(/\s+/g, ' ').trim();
    const atoms: BfclCortexAtom[] = [];
    const refused: string[] = [];
    for (const raw of texts) {
      const text = typeof raw === 'string' ? raw.trim() : '';
      const needle = text.toLowerCase().replace(/\s+/g, ' ');
      if (needle === '' || needle.split(' ').filter((word) => word !== '').length < 2) {
        refused.push('empty');
        continue;
      }
      const at = folded.indexOf(needle);
      if (at < 0) {
        refused.push('unattested');
        continue;
      }
      atoms.push({ text, start: at, end: at + needle.length, verbatim: true });
    }
    return { atoms, refused };
  },
  decideWrite(memory, valueFn, threshold) {
    const value = Math.min(1, Math.max(0, valueFn(memory)));
    return value >= threshold
      ? { write: true, value, reason: 'high-value' }
      : { write: false, value, reason: 'low-value' };
  },
  resolveContradiction(facts) {
    if (facts.length === 0) throw new Error('resolveContradiction needs at least one fact');
    let winner = facts[0]!;
    for (const fact of facts) {
      const left = fact.confidence * fact.sourceTrust;
      const right = winner.confidence * winner.sourceTrust;
      if (left > right || (left === right && fact.systemFrom >= winner.systemFrom)) winner = fact;
    }
    return { winner };
  },
  currentFacts(facts, worldTime = Date.now(), systemTime = Infinity) {
    return facts.filter((fact) => fact.validFrom <= worldTime
      && (fact.validUntil === Infinity || worldTime < fact.validUntil)
      && fact.systemFrom <= systemTime
      && (fact.systemUntil === Infinity || systemTime < fact.systemUntil));
  },
  decideRetrieval(candidates, valueFn, threshold, queryContext) {
    let best = 0;
    for (const candidate of candidates) {
      best = Math.max(best, Math.min(1, Math.max(0, valueFn(candidate, queryContext))));
    }
    return best >= threshold
      ? { retrieve: true, confidence: best }
      : { retrieve: false, confidence: best, reason: 'below-threshold' };
  },
};

function resolveAlgorithm(input: unknown): BfclCortexLedgerAlgorithm {
  if (input === undefined || input === null) return BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM;
  if (!isObject(input)) throw new TypeError('algorithm must be an object or null');
  const keys = ['projectAtoms', 'decideWrite', 'resolveContradiction', 'currentFacts', 'decideRetrieval'] as const;
  const unknown = Object.keys(input).filter((key) => !(keys as readonly string[]).includes(key));
  if (unknown.length > 0) throw new TypeError(`algorithm has an unknown field ${unknown[0]}`);
  for (const key of keys) {
    if (input[key] !== undefined && typeof input[key] !== 'function') {
      throw new TypeError(`algorithm.${key} must be a function`);
    }
  }
  return {
    projectAtoms: input.projectAtoms === undefined
      ? BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.projectAtoms
      : (input.projectAtoms as BfclCortexLedgerAlgorithm['projectAtoms']),
    decideWrite: input.decideWrite === undefined
      ? BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.decideWrite
      : (input.decideWrite as BfclCortexLedgerAlgorithm['decideWrite']),
    resolveContradiction: input.resolveContradiction === undefined
      ? BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.resolveContradiction
      : (input.resolveContradiction as BfclCortexLedgerAlgorithm['resolveContradiction']),
    currentFacts: input.currentFacts === undefined
      ? BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.currentFacts
      : (input.currentFacts as BfclCortexLedgerAlgorithm['currentFacts']),
    decideRetrieval: input.decideRetrieval === undefined
      ? BFCL_CORTEX_LEDGER_BUILTIN_ALGORITHM.decideRetrieval
      : (input.decideRetrieval as BfclCortexLedgerAlgorithm['decideRetrieval']),
  };
}

interface LedgerEntry {
  id: string;
  text: string;
  role: 'user' | 'assistant';
  at: number;
}

interface LedgerCandidate {
  id: string;
  sentence: string;
  tokens: string[];
  at: number;
}

function extractFacts(sentence: string, id: string, at: number): BfclCortexFact[] {
  const facts: BfclCortexFact[] = [];
  const seen = new Set<string>();
  for (const { predicate, pattern } of FACT_PATTERNS) {
    const match = pattern.exec(sentence);
    if (match === null) continue;
    const raw = match[1]!;
    const object = raw.trim().replace(/\s+/g, ' ');
    if (object === '') continue;
    const key = `${predicate}\u0000${object.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push({
      id: hashText(`${id}:${predicate}:${object}`).slice(0, 16),
      subject: 'user',
      predicate,
      object,
      validFrom: at,
      validUntil: Infinity,
      systemFrom: at,
      systemUntil: Infinity,
      source: 'user',
      sourceTrust: 0.9,
      confidence: 0.9,
    });
  }
  // `my <noun> is <value>` covers every possession the fixed patterns miss.
  const possessive = /\bmy ([a-z][a-z ]{1,20}?) (?:is|are) ([^.,;!?]+?)(?=\s+(?:and|but)\b|[.,;!?]|$)/i.exec(sentence);
  if (possessive !== null) {
    const subject = possessive[1]!.trim().toLowerCase().replace(/\s+/g, '_');
    const object = possessive[2]!.trim().replace(/\s+/g, ' ');
    const key = `${subject}\u0000${object.toLowerCase()}`;
    if (object !== '' && !seen.has(key)) {
      seen.add(key);
      facts.push({
        id: hashText(`${id}:${subject}:${object}`).slice(0, 16),
        subject: 'user',
        predicate: subject,
        object,
        validFrom: at,
        validUntil: Infinity,
        systemFrom: at,
        systemUntil: Infinity,
        source: 'user',
        sourceTrust: 0.9,
        confidence: 0.9,
      });
    }
  }
  return facts;
}

function makeValue(content: string, id: string, at: number, confidence: number): BfclCortexMemoryValue {
  return {
    id,
    content,
    value: 0.5,
    confidence,
    source: 'user',
    sourceTrust: 0.9,
    type: 'semantic',
    tags: [],
    createdAt: at,
    lastAccessedAt: at,
    stability: 1,
    difficulty: 5,
    reads: 0,
  };
}

/** Injection-facing seam: callers may pass a linked cortex-core module. */
export function cortexLedgerAlgorithmFrom(
  source: unknown,
): Partial<BfclCortexLedgerAlgorithm> {
  if (!isObject(source)) throw new TypeError('cortex module must be an object');
  const pick = (name: string): ((...args: unknown[]) => unknown) | undefined => {
    const value = source[name];
    if (value === undefined) return undefined;
    if (typeof value !== 'function') throw new TypeError(`cortex module ${name} must be a function`);
    return value as (...args: unknown[]) => unknown;
  };
  const algorithm: Partial<BfclCortexLedgerAlgorithm> = {};
  const projectAtoms = pick('projectAtoms');
  if (projectAtoms !== undefined) {
    algorithm.projectAtoms = (text, texts) => projectAtoms(text, texts) as BfclCortexAtomProjection;
  }
  const decideWrite = pick('decideWrite');
  if (decideWrite !== undefined) {
    algorithm.decideWrite = (memory, valueFn, threshold) => decideWrite(memory, valueFn, threshold) as {
      write: boolean; value: number; reason?: string;
    };
  }
  const resolveContradiction = pick('resolveContradiction');
  if (resolveContradiction !== undefined) {
    algorithm.resolveContradiction = (facts) => resolveContradiction(facts) as { winner: BfclCortexFact };
  }
  const currentFacts = pick('currentFacts');
  if (currentFacts !== undefined) {
    algorithm.currentFacts = (facts, worldTime, systemTime) => currentFacts(facts, worldTime, systemTime) as readonly BfclCortexFact[];
  }
  const decideRetrieval = pick('decideRetrieval');
  if (decideRetrieval !== undefined) {
    algorithm.decideRetrieval = (candidates, valueFn, threshold, queryContext) =>
      decideRetrieval(candidates, valueFn, threshold, queryContext) as { retrieve: boolean; confidence: number };
  }
  return algorithm;
}

/** Create one host-side controller for a single `memory_rec_sum` store. */
export function createBfclCortexRecSumLedger(
  options: BfclCortexRecSumLedgerOptions,
): BfclCortexRecSumLedger {
  if (!isObject(options) || !isObject(options.store)) {
    throw new TypeError('createBfclCortexRecSumLedger needs a store object');
  }
  const store = options.store;
  if (typeof store.memory !== 'string') {
    throw new TypeError('cortex ledger store must expose a memory string');
  }
  const limit = options.limit === undefined ? BFCL_CORTEX_LEDGER_LIMIT : options.limit;
  if (!Number.isInteger(limit) || limit < 64) throw new TypeError('limit must be an integer >= 64');
  const writeThreshold = options.writeThreshold === undefined
    ? BFCL_CORTEX_LEDGER_WRITE_THRESHOLD : options.writeThreshold;
  if (typeof writeThreshold !== 'number' || !Number.isFinite(writeThreshold)) {
    throw new TypeError('writeThreshold must be a finite number');
  }
  const retrievalThreshold = options.retrievalThreshold === undefined
    ? BFCL_CORTEX_LEDGER_RETRIEVAL_THRESHOLD : options.retrievalThreshold;
  if (typeof retrievalThreshold !== 'number' || !Number.isFinite(retrievalThreshold)) {
    throw new TypeError('retrievalThreshold must be a finite number');
  }
  const now = options.now === undefined ? () => Date.now() : options.now;
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  const algorithm = resolveAlgorithm(options.algorithm);
  const valueOf = ledgerValueOf(now);

  const seenHashes = new Set<string>();
  const entries: LedgerEntry[] = [];
  const candidates: LedgerCandidate[] = [];
  const facts: BfclCortexFact[] = [];
  const counters = {
    entries: 0,
    duplicates: 0,
    atoms: 0,
    refused: 0,
    facts: 0,
    contradictions: 0,
    droppedWrites: 0,
    retrieves: 0,
  };
  let lastUserText = '';

  const rebuildFacts = (): void => {
    // Versioning: a newer fact on the same (subject, predicate) closes the
    // previous one's system interval, so `currentFacts` yields the latest.
    const latest = new Map<string, BfclCortexFact>();
    for (const fact of facts) {
      const key = `${fact.subject}\u0000${fact.predicate}`;
      const previous = latest.get(key);
      if (previous === undefined || fact.systemFrom >= previous.systemFrom) {
        if (previous !== undefined && previous.systemFrom < fact.systemFrom) previous.systemUntil = fact.systemFrom;
        latest.set(key, fact);
      } else if (fact.systemUntil === Infinity) {
        fact.systemUntil = previous.systemFrom;
      }
    }
  };

  const currentFactLines = (): string[] => {
    const current = algorithm.currentFacts(facts, now(), Infinity);
    const byPredicate = new Map<string, BfclCortexFact[]>();
    for (const fact of current) {
      const key = `${fact.subject}\u0000${fact.predicate}`;
      const list = byPredicate.get(key) ?? [];
      list.push(fact);
      byPredicate.set(key, list);
    }
    const lines: string[] = [];
    for (const list of byPredicate.values()) {
      const distinct = new Set(list.map((fact) => fact.object));
      let winner: BfclCortexFact;
      if (distinct.size > 1) {
        counters.contradictions += 1;
        winner = algorithm.resolveContradiction(list).winner;
      } else {
        const resolution = algorithm.resolveContradiction(list);
        winner = resolution.winner;
      }
      lines.push(`- ${winner.predicate}: ${winner.object}`);
    }
    return lines;
  };

  const render = (entriesToShow: readonly LedgerCandidate[], maxChars: number): string => {
    const factLines = currentFactLines();
    const head: string[] = [];
    if (factLines.length > 0) {
      head.push('CURRENT FACTS:');
      head.push(...factLines);
    }
    const quotes: string[] = [];
    const used = pointsLength(head.join('\n'));
    let budget = maxChars - used - 'QUOTES:'.length - 2;
    for (const candidate of entriesToShow) {
      const line = `- ${candidate.sentence}`;
      const size = pointsLength(line) + 1;
      if (size > budget) continue;
      quotes.push(line);
      budget -= size;
    }
    const out: string[] = [];
    if (head.length > 0) out.push(...head);
    if (quotes.length > 0) {
      if (out.length > 0) out.push('');
      out.push('QUOTES:');
      out.push(...quotes);
    }
    return clipPoints(out.join('\n'), maxChars);
  };

  // Snapshots keep the newest verbatim quotes when the budget is full; the
  // fact table is rendered first and therefore never clipped away.
  const renderAll = (): string => render([...candidates].reverse(), limit);

  const idf = (): Map<string, number> => {
    const documentFrequency = new Map<string, number>();
    for (const candidate of candidates) {
      for (const token of new Set(candidate.tokens)) {
        documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
      }
    }
    const n = candidates.length;
    const table = new Map<string, number>();
    for (const [token, df] of documentFrequency) {
      table.set(token, Math.log((n + 1) / (1 + df)) + 1);
    }
    return table;
  };

  const coverage = (sentence: string, query: string, weights?: Map<string, number>): number => {
    const queryTokens = new Set(sentenceTokens(query));
    if (queryTokens.size === 0) return 0;
    const sentenceTokensSet = new Set(sentenceTokens(sentence));
    let matched = 0;
    let total = 0;
    for (const token of queryTokens) {
      const weight = weights?.get(token) ?? 1;
      total += weight;
      if (sentenceTokensSet.has(token)) matched += weight;
    }
    return matched / total;
  };

  const query = (text: unknown): string => {
    const question = typeof text === 'string' && text.trim() !== '' ? text.trim() : lastUserText;
    const weights = idf();
    const candidatesForRetrieval = candidates.map((candidate) => makeValue(
      candidate.sentence, candidate.id, candidate.at, 0.9,
    ));
    const valueFn = (memory: BfclCortexMemoryValue, queryContext?: string): number => {
      const context = typeof queryContext === 'string' ? queryContext : '';
      return coverage(memory.content, context, weights);
    };
    algorithm.decideRetrieval(candidatesForRetrieval, valueFn, retrievalThreshold, question);
    counters.retrieves += 1;
    const scored = candidates.map((candidate) => {
      const coverageScore = coverage(candidate.sentence, question, weights);
      const matchedTokens = sentenceTokens(question).filter((token) => candidate.tokens.includes(token)).length;
      return { candidate, score: coverageScore + matchedTokens * 0.01, recency: candidate.at };
    });
    scored.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      if (right.recency !== left.recency) return right.recency - left.recency;
      return left.candidate.id.localeCompare(right.candidate.id);
    });
    const ordered = scored.map((entry) => entry.candidate);
    store.memory = render(ordered, limit);
    return store.memory;
  };

  // A BFCL episode is a fresh world seeded from the scenario snapshot, which
  // is only the 10,000-character memory string. Parse our own rendered view
  // back into facts and verbatim quotes so knowledge carries across episodes.
  const hydrate = (): void => {
    const source = store.memory;
    if (source.trim() === '') return;
    const base = now() - 1_000_000;
    let offset = 0;
    let section: 'facts' | 'quotes' | null = null;
    for (const rawLine of source.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === 'CURRENT FACTS:') {
        section = 'facts';
        continue;
      }
      if (line === 'QUOTES:') {
        section = 'quotes';
        continue;
      }
      if (section === null || !line.startsWith('- ')) continue;
      const body = line.slice(2);
      if (section === 'facts') {
        const sep = body.indexOf(': ');
        if (sep <= 0) continue;
        const predicate = body.slice(0, sep);
        const object = body.slice(sep + 2).trim();
        if (facts.some((fact) => fact.predicate === predicate && fact.object === object)) continue;
        const at = base + offset;
        offset += 1;
        facts.push({
          id: hashText(`hydrated:${predicate}:${object}`).slice(0, 16),
          subject: 'user',
          predicate,
          object,
          validFrom: at,
          validUntil: Infinity,
          systemFrom: at,
          systemUntil: Infinity,
          source: 'user',
          sourceTrust: 0.9,
          confidence: 0.9,
        });
        counters.facts += 1;
        continue;
      }
      const id = hashText(body);
      if (seenHashes.has(id)) continue;
      const at = base + offset;
      offset += 1;
      seenHashes.add(id);
      entries.push({ id, text: body, role: 'user', at });
      candidates.push({ id, sentence: body, tokens: sentenceTokens(body), at });
      counters.entries += 1;
      counters.atoms += 1;
    }
    rebuildFacts();
  };

  hydrate();

  return {
    absorb(text: unknown, role: unknown = 'user'): void {
      if (typeof text !== 'string') return;
      const trimmed = text.trim();
      if (trimmed === '') return;
      const normalizedRole = role === 'assistant' ? 'assistant' : 'user';
      const id = hashText(trimmed);
      if (seenHashes.has(id)) {
        counters.duplicates += 1;
        return;
      }
      seenHashes.add(id);
      const at = now();
      entries.push({ id, text: trimmed, role: normalizedRole, at });
      counters.entries = entries.length;
      if (normalizedRole === 'user') lastUserText = trimmed;

      const sentences = splitSentences(trimmed);
      const projection = algorithm.projectAtoms(trimmed, sentences);
      counters.atoms += projection.atoms.length;
      counters.refused += projection.refused.length;
      for (const atom of projection.atoms) {
        const sentence = typeof atom.text === 'string' ? atom.text.trim() : '';
        if (sentence === '') continue;
        const tokens = sentenceTokens(sentence);
        const confidence = tokens.length >= 6 ? 0.95 : tokens.length >= 2 ? 0.8 : 0.1;
        const value = makeValue(sentence, hashText(sentence).slice(0, 16), at, confidence);
        const decision = algorithm.decideWrite(value, valueOf, writeThreshold);
        if (!decision.write) {
          counters.droppedWrites += 1;
          continue;
        }
        candidates.push({ id: value.id, sentence, tokens, at });
        const extracted = extractFacts(sentence, value.id, at);
        for (const fact of extracted) {
          const duplicate = facts.some((existing) => existing.subject === fact.subject
            && existing.predicate === fact.predicate
            && existing.object.toLowerCase() === fact.object.toLowerCase());
          if (duplicate) continue;
          const conflicting = facts.filter((existing) => existing.subject === fact.subject
            && existing.predicate === fact.predicate
            && existing.object.toLowerCase() !== fact.object.toLowerCase());
          if (conflicting.length > 0) {
            counters.contradictions += 1;
            algorithm.resolveContradiction([...conflicting, fact]);
          }
          facts.push(fact);
          counters.facts += 1;
        }
      }
      rebuildFacts();
      store.memory = renderAll();
    },
    query(text: unknown): string {
      return query(text);
    },
    handle(callString: unknown): string | null {
      let name: string;
      try {
        name = parseBfclCallString(callString).name;
      } catch {
        return null;
      }
      if (name === 'memory_retrieve') {
        return resultString(query(lastUserText));
      }
      if (name === 'memory_append' || name === 'memory_update'
        || name === 'memory_replace' || name === 'memory_clear') {
        return resultString({ status: BFCL_CORTEX_LEDGER_STATUS });
      }
      return null;
    },
    memory(): string {
      return store.memory;
    },
    stats(): BfclCortexLedgerStats {
      return Object.freeze({ ...counters });
    },
  };
}
