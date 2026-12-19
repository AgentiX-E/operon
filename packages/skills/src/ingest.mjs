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

const slug = (value) => String(value).toLowerCase().trim()
  .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'step';

function extractDocument(text) {
  const chunks = [];
  let current = { heading: 'document', lines: [] };
  for (const line of text.split('\n')) {
    const match = /^#{1,6}\s+(.+)$/.exec(line.trim());
    if (match) {
      if (current.lines.some((l) => l.trim().length > 0)) chunks.push(current);
      current = { heading: match[1].trim(), lines: [] };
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
  const signatures = [...text.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?(?:function|class|def|const|let)\s+([A-Za-z_$][\w$]*)/g)]
    .map((m) => m[1]);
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
      const [head, ...rest] = cleaned.split(/\s*:\s*/);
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
