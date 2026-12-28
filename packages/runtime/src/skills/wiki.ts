// SkillWiki: a hierarchical store with deterministic BM25 + structural-prior
// retrieval, and the alias ledger whose promotion is CAS and whose closure is
// acyclic. Retrieval must be reproducible: equal query and index always return
// the same ordering, with ties broken by path and digest rather than by
// insertion order.

import { SKILL_ERRORS } from '@agentix-e/operon-specs';
import { hash } from './hash.js';
import type { Skill, SkillStep } from './types.js';

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
export const PATH_PRIOR = 0.75;

interface WikiStep {
  op?: string;
  description?: string;
  [key: string]: unknown;
}

interface WikiDoc {
  digest?: string;
  id?: string;
  path?: readonly string[];
  name?: string;
  description?: string;
  text?: string;
  steps?: readonly WikiStep[];
  [key: string]: unknown;
}

interface IndexEntry<T extends WikiDoc = WikiDoc> {
  doc: T;
  id: string | null;
  length: number;
  tf: Map<string, number>;
  pathText: string;
}

interface WikiIndex<T extends WikiDoc = WikiDoc> {
  readonly entries: Array<IndexEntry<T>>;
  readonly df: Map<string, number>;
  readonly count: number;
  readonly avgdl: number;
}

interface SearchHit<T extends WikiDoc = WikiDoc> {
  doc: T;
  id: string | null;
  score: number;
}

interface SearchOptions {
  topK?: number;
}

interface WikiNode {
  digest: string;
  path: string[];
  name: string;
  steps: SkillStep[];
  resources?: string[];
  version: number;
  aliases: readonly string[];
  [key: string]: unknown;
}

interface RetrieveHit {
  digest: string;
  path: string[];
  name: string;
  score: number;
}

interface AliasResolveOk {
  ok: true;
  digest: string;
  chain: string[];
}

interface AliasResolveCycle {
  ok: false;
  code: typeof SKILL_ERRORS.E_SKILL_ALIAS_CYCLE;
  chain: string[];
}

type AliasResolveResult = AliasResolveOk | AliasResolveCycle;

interface AliasPromoteCycle {
  ok: false;
  code: typeof SKILL_ERRORS.E_SKILL_ALIAS_CYCLE;
  chain: string[];
}

interface AliasPromoteStale {
  ok: false;
  code: typeof SKILL_ERRORS.E_SKILL_ALIAS_STALE;
  currentVersion: number;
}

interface AliasPromoteOk {
  ok: true;
  version: number;
  from: string;
  to: string;
}

type AliasPromoteResult = AliasPromoteCycle | AliasPromoteStale | AliasPromoteOk;

export function tokenize(text: unknown): string[] {
  if (typeof text !== 'string') return [];
  const runs = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const tokens: string[] = [];
  for (const run of runs) {
    if (!/\p{Script=Han}/u.test(run)) {
      tokens.push(run);
      continue;
    }
    // CJK has no spaces between words: index the run plus its character
    // bigrams so a query substring matches without a dictionary segmenter.
    const parts = new Set([run]);
    const chars = [...run];
    for (let i = 0; i + 1 < chars.length; i += 1) {
      parts.add(chars[i]! + chars[i + 1]!);
    }
    tokens.push(...parts);
  }
  return tokens;
}

const docText = (doc: WikiDoc): string => {
  const steps = Array.isArray(doc.steps) ? doc.steps : [];
  return [
    (doc.path ?? []).join(' '),
    doc.name ?? '',
    doc.description ?? '',
    doc.text ?? '',
    ...steps.map((s) => `${s?.op ?? ''} ${s?.description ?? ''}`),
  ].join(' ');
};

/** Build an inverted index over documents ({ digest/id, path, name, steps }). */
export function buildIndex<T extends WikiDoc>(docs: readonly T[]): WikiIndex<T> {
  const entries: Array<IndexEntry<T>> = [];
  const df = new Map<string, number>();
  let totalLength = 0;
  for (const doc of docs) {
    const tokens = tokenize(docText(doc));
    const tf = new Map<string, number>();
    for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    for (const token of tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
    totalLength += tokens.length;
    entries.push({
      doc,
      id: doc.digest ?? doc.id ?? doc.name ?? null,
      length: tokens.length,
      tf,
      pathText: (doc.path ?? []).join('/').toLowerCase(),
    });
  }
  return Object.freeze({
    entries,
    df,
    count: entries.length,
    avgdl: entries.length === 0 ? 0 : totalLength / entries.length,
  });
}

/** Deterministic BM25 + path-hit prior. Returns [{ doc, id, score }]. */
export function search<T extends WikiDoc>(
  index: WikiIndex<T> | null | undefined,
  query: string,
  { topK = 5 }: SearchOptions = {},
): Array<SearchHit<T>> {
  if (!index || !Array.isArray(index.entries) || index.count === 0) return [];
  const queryTokens = [...new Set(tokenize(query))];
  if (queryTokens.length === 0) return [];
  const hits: Array<SearchHit<T>> = [];
  for (const entry of index.entries) {
    let score = 0;
    for (const token of queryTokens) {
      const tf = entry.tf.get(token) ?? 0;
      if (tf > 0) {
        const df = index.df.get(token)!;
        const idf = Math.log(1 + (index.count - df + 0.5) / (df + 0.5));
        const norm = tf + BM25_K1 * (1 - BM25_B + BM25_B * (entry.length / index.avgdl));
        score += idf * ((tf * (BM25_K1 + 1)) / norm);
      }
      if (entry.pathText && entry.pathText.includes(token)) score += PATH_PRIOR;
    }
    if (score > 0) hits.push({ doc: entry.doc, id: entry.id, score });
  }
  hits.sort((a, b) => b.score - a.score
    || String(a.doc.path?.join('/') ?? '').localeCompare(String(b.doc.path?.join('/') ?? ''))
    || String(a.id).localeCompare(String(b.id)));
  return hits.slice(0, topK);
}

/** Hierarchical SkillWiki store. Identity is the content digest. */
export class SkillWiki {
  nodes: Map<string, WikiNode>;
  _index: WikiIndex<WikiNode> | null;

  constructor() {
    this.nodes = new Map();
    this._index = null;
  }

  put(skill: Skill): WikiNode {
    if (skill === null || typeof skill !== 'object') throw new TypeError('skill must be an object');
    if (!Array.isArray(skill.path) || skill.path.length === 0
      || skill.path.some((p) => typeof p !== 'string' || p.length === 0)) {
      throw new TypeError('skill.path must be a non-empty array of non-empty strings');
    }
    if (typeof skill.name !== 'string' || skill.name.length === 0) throw new TypeError('skill.name is required');
    if (!Array.isArray(skill.steps)) throw new TypeError('skill.steps must be an array');
    const digest = hash({ path: skill.path, name: skill.name, steps: skill.steps });
    const existing = this.nodes.get(digest);
    if (existing !== undefined) return existing;
    const version = typeof skill.version === 'number' && Number.isInteger(skill.version) ? skill.version : 1;
    const node: WikiNode = {
      ...skill,
      path: skill.path,
      name: skill.name,
      steps: skill.steps,
      digest,
      version,
      aliases: Object.freeze([...(skill.aliases ?? [])]),
    };
    const frozen = Object.freeze(node);
    this.nodes.set(digest, frozen);
    this._index = null;
    return frozen;
  }

  get(digest: string): WikiNode | null {
    return this.nodes.get(digest) ?? null;
  }

  list(): WikiNode[] {
    return [...this.nodes.values()].sort((a, b) => a.path.join('/').localeCompare(b.path.join('/')) || a.digest.localeCompare(b.digest));
  }

  children(prefix: readonly string[] = []): WikiNode[] {
    return this.list().filter((n) => n.path.length === prefix.length + 1
      && prefix.every((p, i) => n.path[i] === p));
  }

  retrieve(query: string, { topK = 5 }: SearchOptions = {}): RetrieveHit[] {
    if (this._index === null) this._index = buildIndex([...this.nodes.values()]);
    return search(this._index, query, { topK }).map((hit) => ({
      digest: hit.doc.digest,
      path: hit.doc.path,
      name: hit.doc.name,
      score: hit.score,
    }));
  }
}

/**
 * AliasLedger: old digests stay resolvable forever. Promotion is CAS on a
 * per-source version, and an edge that would close a cycle is refused.
 */
export class AliasLedger {
  edges: Map<string, string>;
  versions: Map<string, number>;

  constructor() {
    this.edges = new Map();
    this.versions = new Map();
  }

  versionOf(digest: string): number {
    return this.versions.get(digest) ?? 0;
  }

  promote(oldDigest: string, newDigest: string, expectedVersion: number): AliasPromoteResult {
    if (typeof oldDigest !== 'string' || oldDigest.length === 0 || typeof newDigest !== 'string' || newDigest.length === 0) {
      throw new TypeError('digests must be non-empty strings');
    }
    if (oldDigest === newDigest) {
      return { ok: false, code: SKILL_ERRORS.E_SKILL_ALIAS_CYCLE, chain: [oldDigest] };
    }
    const current = this.versionOf(oldDigest);
    if (expectedVersion !== current) {
      return { ok: false, code: SKILL_ERRORS.E_SKILL_ALIAS_STALE, currentVersion: current };
    }
    const downstream = this.resolve(newDigest);
    if (!downstream.ok || downstream.chain.includes(oldDigest)) {
      return { ok: false, code: SKILL_ERRORS.E_SKILL_ALIAS_CYCLE, chain: [...downstream.chain, newDigest] };
    }
    this.edges.set(oldDigest, newDigest);
    this.versions.set(oldDigest, current + 1);
    return { ok: true, version: current + 1, from: oldDigest, to: newDigest };
  }

  resolve(digest: string): AliasResolveResult {
    const chain = [digest];
    const seen = new Set(chain);
    let current = digest;
    for (;;) {
      const next = this.edges.get(current);
      if (next === undefined) break;
      current = next;
      if (seen.has(current)) {
        return { ok: false, code: SKILL_ERRORS.E_SKILL_ALIAS_CYCLE, chain: [...chain, current] };
      }
      chain.push(current);
      seen.add(current);
    }
    return { ok: true, digest: current, chain };
  }
}
