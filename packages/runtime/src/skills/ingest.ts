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

// ---------------------------------------------------------------------------
// SKILL.md parsing and frontmatter validation (Agent Skills Specification).
//
// A skill is a directory whose SKILL.md carries YAML frontmatter and a body of
// numbered steps, headings and resource references. Parsing is line-based and
// deterministic: the same text yields the same steps, line numbers and
// frontmatter record on every host.
// ---------------------------------------------------------------------------

export const E_SKILL_NO_STEPS = 'E_SKILL_NO_STEPS';

export const SKILL_FRONTMATTER_ERRORS = Object.freeze({
  NAME_REQUIRED: 'E_SKILL_FRONTMATTER_NAME_REQUIRED',
  NAME_TOO_LONG: 'E_SKILL_FRONTMATTER_NAME_TOO_LONG',
  NAME_FORMAT: 'E_SKILL_FRONTMATTER_NAME_FORMAT',
  NAME_DIRECTORY_MISMATCH: 'E_SKILL_FRONTMATTER_NAME_DIRECTORY_MISMATCH',
  DESCRIPTION_REQUIRED: 'E_SKILL_FRONTMATTER_DESCRIPTION_REQUIRED',
  DESCRIPTION_TOO_LONG: 'E_SKILL_FRONTMATTER_DESCRIPTION_TOO_LONG',
} as const);

export const SKILL_NAME_MAX_LENGTH = 64;
export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface SkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly allowedTools?: readonly string[];
  readonly metadata?: Readonly<Record<string, string>>;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface SkillActionLine {
  readonly text: string;
  /** 1-based line number in the original SKILL.md text. */
  readonly line: number;
}

export interface SkillBody {
  readonly frontmatter: SkillFrontmatter;
  readonly body: string;
  readonly hasFrontmatter: boolean;
  /** Number of lines before the body (0 without frontmatter, close+1 with). */
  readonly bodyStartLine: number;
  readonly numbered: readonly SkillActionLine[];
  readonly headings: readonly SkillActionLine[];
  readonly steps: readonly SkillActionLine[];
}

export interface FrontmatterIssue {
  readonly code: string;
  readonly field: string;
  readonly message: string;
}

export interface FrontmatterValidation {
  readonly ok: boolean;
  readonly issues: readonly FrontmatterIssue[];
}

const stripQuotes = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' || first === "'") && first === last) return trimmed.slice(1, -1);
  }
  return trimmed;
};

const parseFlowList = (value: string): string[] => {
  const trimmed = value.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return [];
  return trimmed.slice(1, -1).split(',').map((item) => stripQuotes(item)).filter((item) => item.length > 0);
};

const parseFrontmatterBlock = (lines: readonly string[]): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  let currentKey: string | null = null;
  let nested: Record<string, string> | null = null;
  for (const rawLine of lines) {
    if (rawLine.trim().length === 0 || rawLine.trim().startsWith('#')) continue;
    const indented = /^\s+/.test(rawLine);
    if (indented) {
      if (currentKey === null) continue;
      const nestedMatch = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine);
      if (nestedMatch !== null && nested !== null) {
        nested[nestedMatch[1] as string] = stripQuotes(nestedMatch[2] as string);
        result[currentKey] = nested;
      }
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine);
    if (match === null) {
      currentKey = null;
      nested = null;
      continue;
    }
    const key = match[1] as string;
    const value = (match[2] as string).trim();
    currentKey = key;
    nested = null;
    if (value.length === 0) {
      nested = {};
      result[key] = nested;
    } else if (value.startsWith('[') && value.endsWith(']')) {
      result[key] = parseFlowList(value);
    } else {
      result[key] = stripQuotes(value);
    }
  }
  return result;
};

const toTools = (value: unknown): string[] | undefined => {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim().split(/[\s,]+/).filter((entry) => entry.length > 0);
  }
  return undefined;
};

const toMetadata = (value: unknown): Record<string, string> | undefined => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const output: Record<string, string> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (typeof inner === 'string') output[key] = inner;
  }
  return output;
};

const actionLineOf = (raw: string, line: number): SkillActionLine | null => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return { text: trimmed, line };
};

const numberedStep = (line: string): string | null => {
  const match = /^\s*\d+[.)]\s+(.+)$/.exec(line);
  return match === null ? null : (match[1] as string).trim();
};

const headingLine = (line: string): string | null => {
  const match = /^(#{1,6})\s+(.+)$/.exec(line.trim());
  return match === null ? null : (match[2] as string).trim();
};

/**
 * Parse a SKILL.md text into its frontmatter, body, numbered steps, headings
 * and ordered steps (numbered list first, headings second). Lines inside
 * fenced code blocks are ignored for step extraction.
 */
export function parseSkillBody(text: string): SkillBody {
  if (typeof text !== 'string') throw new TypeError('skill text must be a string');
  const lines = text.split('\n');
  let frontmatter: SkillFrontmatter = { raw: Object.freeze({}) };
  let hasFrontmatter = false;
  let bodyStart = 0;
  if (lines.length > 0 && lines[0]?.trim() === '---') {
    let close = -1;
    for (let index = 1; index < lines.length; index += 1) {
      if (lines[index]?.trim() === '---') { close = index; break; }
    }
    if (close > 0) {
      hasFrontmatter = true;
      const raw = parseFrontmatterBlock(lines.slice(1, close));
      const name = typeof raw.name === 'string' ? raw.name : undefined;
      const description = typeof raw.description === 'string' ? raw.description : undefined;
      const license = typeof raw.license === 'string' ? raw.license : undefined;
      const compatibility = typeof raw.compatibility === 'string' ? raw.compatibility : undefined;
      const allowedTools = toTools(raw['allowed-tools'] ?? raw.allowedTools);
      const metadata = toMetadata(raw.metadata);
      frontmatter = Object.freeze({
        ...(name === undefined ? {} : { name }),
        ...(description === undefined ? {} : { description }),
        ...(license === undefined ? {} : { license }),
        ...(compatibility === undefined ? {} : { compatibility }),
        ...(allowedTools === undefined ? {} : { allowedTools: Object.freeze(allowedTools) }),
        ...(metadata === undefined ? {} : { metadata: Object.freeze(metadata) }),
        raw: Object.freeze(raw),
      });
      bodyStart = close + 1;
    }
  }
  const bodyLines = lines.slice(bodyStart);
  const body = bodyLines.join('\n');
  const numbered: SkillActionLine[] = [];
  const headings: SkillActionLine[] = [];
  let inFence = false;
  for (let index = 0; index < bodyLines.length; index += 1) {
    const raw = bodyLines[index] as string;
    if (raw.trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const lineNumber = bodyStart + index + 1;
    const step = numberedStep(raw);
    if (step !== null) {
      const entry = actionLineOf(step, lineNumber);
      if (entry !== null) numbered.push(entry);
      continue;
    }
    const heading = headingLine(raw);
    if (heading !== null) {
      const entry = actionLineOf(heading, lineNumber);
      if (entry !== null) headings.push(entry);
    }
  }
  const steps = numbered.length > 0 ? numbered : headings;
  return Object.freeze({
    frontmatter,
    body,
    hasFrontmatter,
    bodyStartLine: bodyStart,
    numbered: Object.freeze(numbered),
    headings: Object.freeze(headings),
    steps: Object.freeze(steps),
  });
}

/**
 * Validate frontmatter against the Agent Skills Specification: `name` is
 * required, at most 64 characters, lowercase alphanumerics joined by single
 * hyphens, and equals the parent directory name when given; `description` is
 * required and at most 1024 characters.
 */
export function validateFrontmatter(
  frontmatter: SkillFrontmatter | Readonly<Record<string, unknown>>,
  options: { readonly directoryName?: string } = {},
): FrontmatterValidation {
  const record = frontmatter as Record<string, unknown>;
  const source = (record.raw !== null && typeof record.raw === 'object' ? record.raw : record) as Record<string, unknown>;
  const rawName = typeof record.name === 'string' ? record.name : source.name;
  const rawDescription = typeof record.description === 'string' ? record.description : source.description;
  const issues: FrontmatterIssue[] = [];
  if (typeof rawName !== 'string' || rawName.length === 0) {
    issues.push({
      code: SKILL_FRONTMATTER_ERRORS.NAME_REQUIRED,
      field: 'name',
      message: 'name is required',
    });
  } else {
    if (rawName.length > SKILL_NAME_MAX_LENGTH) {
      issues.push({
        code: SKILL_FRONTMATTER_ERRORS.NAME_TOO_LONG,
        field: 'name',
        message: `name exceeds ${SKILL_NAME_MAX_LENGTH} characters`,
      });
    }
    if (!SKILL_NAME_PATTERN.test(rawName)) {
      issues.push({
        code: SKILL_FRONTMATTER_ERRORS.NAME_FORMAT,
        field: 'name',
        message: 'name must be lowercase alphanumerics separated by single hyphens',
      });
    }
    if (options.directoryName !== undefined && rawName !== options.directoryName) {
      issues.push({
        code: SKILL_FRONTMATTER_ERRORS.NAME_DIRECTORY_MISMATCH,
        field: 'name',
        message: `name ${rawName} does not match directory ${options.directoryName}`,
      });
    }
  }
  if (typeof rawDescription !== 'string' || rawDescription.trim().length === 0) {
    issues.push({
      code: SKILL_FRONTMATTER_ERRORS.DESCRIPTION_REQUIRED,
      field: 'description',
      message: 'description is required',
    });
  } else if (rawDescription.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    issues.push({
      code: SKILL_FRONTMATTER_ERRORS.DESCRIPTION_TOO_LONG,
      field: 'description',
      message: `description exceeds ${SKILL_DESCRIPTION_MAX_LENGTH} characters`,
    });
  }
  return Object.freeze({ ok: issues.length === 0, issues: Object.freeze(issues) });
}
