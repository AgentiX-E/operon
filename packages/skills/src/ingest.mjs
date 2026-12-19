// Resource ingestion: four extractors, one normalized output, every extraction
// deterministic. The resource digest addresses the source and the chunks; the
// candidate skill carries steps derived by the path's extractor and still has
// to pass the four gates before registration.

import { hash } from './hash.mjs';

export const INGEST_KINDS = Object.freeze(['document', 'video', 'code', 'ops']);

export class IngestError extends Error {
  constructor(code, message, details = {}) {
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

// Scan instead of running a quantified negated class over arbitrary input: the
// replacement is the same, and its cost stays linear in the input length.
const slug = (value) => {
  let out = '';
  for (const ch of String(value).toLowerCase().trim()) {
    if (WORD_CHAR.test(ch)) out += ch;
    else if (out.length > 0 && !out.endsWith('-')) out += '-';
  }
  const trimmed = out.endsWith('-') ? out.slice(0, -1) : out;
  return trimmed || 'step';
};

// `^#{1,6}\s+(.+)$` on a trimmed line, without the adjacent quantifiers.
const headingOf = (line) => {
  let hashes = 0;
  while (hashes < line.length && line[hashes] === '#') hashes += 1;
  if (hashes < 1 || hashes > 6) return null;
  const rest = line.slice(hashes);
  if (rest.length < 2 || !SPACE.test(rest[0])) return null;
  return rest.slice(1).trim();
};

// `(?:export\s+)?(?:async\s+)?(?:function|class|def|const|let)\s+name`
const afterKeyword = (text, word) => {
  if (!text.startsWith(word)) return null;
  const next = text[word.length];
  if (next === undefined || !SPACE.test(next)) return null;
  return text.slice(word.length).trimStart();
};

const signatureOf = (line) => {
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
    while (end < body.length && IDENT_PART.test(body[end])) end += 1;
    return body.slice(0, end);
  }
  return null;
};

// `split(/\s*:\s*/)`: colons split the line and surrounding spaces are
// dropped, including when the colon is the first or the last character.
const splitColon = (text) => {
  const parts = [];
  let start = 0;
  for (;;) {
    const colon = text.indexOf(':', start);
    if (colon === -1) { parts.push(text.slice(start)); break; }
    let left = colon;
    while (left > start && SPACE.test(text[left - 1])) left -= 1;
    parts.push(text.slice(start, left));
    start = colon + 1;
    while (start < text.length && SPACE.test(text[start])) start += 1;
  }
  return parts;
};

function extractDocument(text) {
  const chunks = [];
  let current = { heading: 'document', lines: [] };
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

function extractCode(text) {
  const signatures = text.split('\n').map(signatureOf).filter((name) => name !== null);
  const uniq = [...new Set(signatures)];
  return uniq.map((name, index) => ({
    index,
    heading: name,
    text: name,
    steps: [{ op: 'call', tool: name }],
  }));
}

function extractVideo(text) {
  return text.split('\n').map((line) => line.trim()).filter(Boolean)
    .map((line, index) => {
      const cleaned = line.replace(/^\d{1,2}:\d{2}(?::\d{2})?\s*/, '').trim();
      const [head, ...rest] = splitColon(cleaned);
      return {
        index,
        heading: index === 0 ? 'actions' : `action-${index}`,
        text: cleaned,
        steps: [{ op: 'act', action: rest.length ? rest.join(': ') : cleaned, label: head }],
      };
    });
}

function extractOps(text) {
  return text.split('\n').map((line) => line.trim()).filter(Boolean)
    .map((line, index) => {
      const event = line.replace(/^event\s*:\s*/, '').trim();
      return { index, heading: event, text: line, steps: [{ op: 'run', event: slug(event) }] };
    });
}

/** Ingest one resource: { kind, source, text } -> normalized resource. */
export function ingest({ kind = 'document', source = 'memory://resource', text = '' } = {}) {
  if (!INGEST_KINDS.includes(kind)) throw new IngestError('E_INGEST_KIND', `unknown resource kind ${kind}`);
  if (typeof text !== 'string') throw new IngestError('E_INGEST_TEXT', 'text must be a string');
  if (text.trim().length === 0) throw new IngestError('E_INGEST_EMPTY', 'resource text is empty');
  const extractor = { document: extractDocument, code: extractCode, video: extractVideo, ops: extractOps }[kind];
  const chunks = extractor(text);
  const title = chunks[0]?.heading ?? source;
  const digest = hash({ kind, source, chunks });
  return Object.freeze({
    id: `res-${digest.slice(0, 12)}`,
    digest,
    kind,
    source,
    title,
    chunks: Object.freeze(chunks.map((c) => Object.freeze({ ...c, steps: Object.freeze(c.steps.map((s) => Object.freeze(s))) }))),
  });
}

/** Derive a candidate skill from a resource. It still has to pass every gate. */
export function candidateFromResource(resource, { path } = {}) {
  const steps = resource.chunks.flatMap((chunk) => chunk.steps.map((step) => ({ ...step })));
  return {
    path: path ?? [slug(resource.title)],
    name: resource.title,
    steps,
    resources: [resource.digest],
  };
}
