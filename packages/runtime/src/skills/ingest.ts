// Resource ingestion: four extractors, one normalized output, every extraction
// deterministic. The resource digest addresses the source and the chunks; the
// candidate skill carries steps derived by the path's extractor and still has
// to pass the four gates before registration.

import { hash } from './hash.js';
import type { Resource, ResourceChunk, Skill, SkillStep } from './types.js';

export const INGEST_KINDS: readonly string[] = Object.freeze(['document', 'video', 'code', 'ops']);

export class IngestError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'IngestError';
    this.code = code;
    this.details = details;
  }
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const SPACE = /\s/;
const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[\w$]/;
const KEYWORDS = ['function', 'class', 'def', 'const', 'let'];

interface DraftChunk {
  heading: string;
  lines: string[];
}

// Scan instead of running a quantified negated class over arbitrary input: the
// replacement is the same, and its cost stays linear in the input length.
const slug = (value: unknown): string => {
  let out = '';
  for (const ch of String(value).toLowerCase().trim()) {
    if (WORD_CHAR.test(ch)) out += ch;
    else if (out.length > 0 && !out.endsWith('-')) out += '-';
  }
  const trimmed = out.endsWith('-') ? out.slice(0, -1) : out;
  return trimmed || 'step';
};

// `^#{1,6}\s+(.+)$` on a trimmed line, without the adjacent quantifiers.
const headingOf = (line: string): string | null => {
  let hashes = 0;
  while (hashes < line.length && line[hashes] === '#') hashes += 1;
  if (hashes < 1 || hashes > 6) return null;
  const rest = line.slice(hashes);
  const first = rest[0];
  if (rest.length < 2 || first === undefined || !SPACE.test(first)) return null;
  return rest.slice(1).trim();
};

// `(?:export\s+)?(?:async\s+)?(?:function|class|def|const|let)\s+name`
const afterKeyword = (text: string, word: string): string | null => {
  if (!text.startsWith(word)) return null;
  const next = text[word.length];
  if (next === undefined || !SPACE.test(next)) return null;
  return text.slice(word.length).trimStart();
};

const signatureOf = (line: string): string | null => {
  let rest = line.trimStart();
  const exported = afterKeyword(rest, 'export');
  if (exported !== null) rest = exported;
  const asynchronous = afterKeyword(rest, 'async');
  if (asynchronous !== null) rest = asynchronous;
  for (const keyword of KEYWORDS) {
    const body = afterKeyword(rest, keyword);
    if (body === null) continue;
    if (!IDENT_START.test(body[0] ?? '')) return null;
    let end = 1;
    while (end < body.length) {
      const ch = body[end];
      if (ch === undefined || !IDENT_PART.test(ch)) break;
      end += 1;
    }
    return body.slice(0, end);
  }
  return null;
};

// `split(/\s*:\s*/)`: colons split the line and surrounding spaces are
// dropped, including when the colon is the first or the last character.
const splitColon = (text: string): string[] => {
  const parts: string[] = [];
  let start = 0;
  for (;;) {
    const colon = text.indexOf(':', start);
    if (colon === -1) { parts.push(text.slice(start)); break; }
    let left = colon;
    while (left > start) {
      const prev = text[left - 1];
      if (prev === undefined || !SPACE.test(prev)) break;
      left -= 1;
    }
    parts.push(text.slice(start, left));
    start = colon + 1;
    while (start < text.length) {
      const ch = text[start];
      if (ch === undefined || !SPACE.test(ch)) break;
      start += 1;
    }
  }
  return parts;
};

function extractDocument(text: string): ResourceChunk[] {
  const chunks: DraftChunk[] = [];
  let current: DraftChunk = { heading: 'document', lines: [] };
  for (const line of text.split('\n')) {
    const heading = headingOf(line.trim());
    if (heading !== null) {
      if (current.lines.some((l) => l.trim().length > 0)) chunks.push(current);
      current = { heading, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.some((l) => l.trim().length > 0) || chunks.length === 0) chunks.push(current);
  return chunks.map((chunk, index) => {
    const body = chunk.lines.join('\n').trim();
    return {
      index,
      heading: chunk.heading,
      text: body,
      steps: body.length === 0 ? [] : [{ op: slug(chunk.heading) }],
    };
  });
}

function extractCode(text: string): ResourceChunk[] {
  const signatures = text.split('\n').map(signatureOf).filter((name): name is string => name !== null);
  const uniq = [...new Set(signatures)];
  return uniq.map((name, index) => ({
    index,
    heading: name,
    text: name,
    steps: [{ op: 'call', tool: name }],
  }));
}

function extractVideo(text: string): ResourceChunk[] {
  return text.split('\n').map((line) => line.trim()).filter(Boolean)
    .map((line, index) => {
      const cleaned = line.replace(/^\d{1,2}:\d{2}(?::\d{2})?\s*/, '').trim();
      const parts = splitColon(cleaned);
      const head = parts[0]!;
      const rest = parts.slice(1);
      return {
        index,
        heading: index === 0 ? 'actions' : `action-${index}`,
        text: cleaned,
        steps: [{ op: 'act', action: rest.length ? rest.join(': ') : cleaned, label: head }],
      };
    });
}

function extractOps(text: string): ResourceChunk[] {
  return text.split('\n').map((line) => line.trim()).filter(Boolean)
    .map((line, index) => {
      const event = line.replace(/^event\s*:\s*/, '').trim();
      return { index, heading: event, text: line, steps: [{ op: 'run', event: slug(event) }] };
    });
}

/** Ingest one resource: { kind, source, text } -> normalized resource. */
export function ingest(
  { kind = 'document', source = 'memory://resource', text = '' }: {
    kind?: string;
    source?: string;
    text?: string;
  } = {},
): Resource {
  if (!INGEST_KINDS.includes(kind)) throw new IngestError('E_INGEST_KIND', `unknown resource kind ${kind}`);
  if (typeof text !== 'string') throw new IngestError('E_INGEST_TEXT', 'text must be a string');
  if (text.trim().length === 0) throw new IngestError('E_INGEST_EMPTY', 'resource text is empty');
  const chunks: ResourceChunk[] = kind === 'code' ? extractCode(text)
    : kind === 'video' ? extractVideo(text)
      : kind === 'ops' ? extractOps(text)
        : extractDocument(text);
  const title = chunks[0]?.heading ?? source;
  const digest = hash({ kind, source, chunks });
  const frozenChunks: ResourceChunk[] = chunks.map((c) => {
    const steps: SkillStep[] = c.steps.map((s) => {
      Object.freeze(s);
      return s;
    });
    Object.freeze(steps);
    const chunk: ResourceChunk = { ...c, steps };
    Object.freeze(chunk);
    return chunk;
  });
  Object.freeze(frozenChunks);
  const resource: Resource = {
    id: `res-${digest.slice(0, 12)}`,
    digest,
    kind,
    source,
    title,
    chunks: frozenChunks,
  };
  Object.freeze(resource);
  return resource;
}

/** Derive a candidate skill from a resource. It still has to pass every gate. */
export function candidateFromResource(
  resource: Resource,
  { path }: { path?: string[] } = {},
): Skill {
  const steps: SkillStep[] = resource.chunks.flatMap((chunk) => chunk.steps.map((step) => ({ ...step })));
  return {
    path: path ?? [slug(resource.title)],
    name: resource.title,
    steps,
    resources: [resource.digest],
  };
}
