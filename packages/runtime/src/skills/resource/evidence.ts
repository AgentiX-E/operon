// Resource2Skill front-end, stage 1: deterministic evidence extraction.
//
// No model, no network, no clock. Five resource kinds dispatch to five
// extractors and every extractor emits locator-tagged segments so later
// stages can prove each step traces back to a source fragment. The digest is
// the shared canonical hash, so the same resource always yields the same
// digest.

import {
  RESOURCE2SKILL_ERRORS, RESOURCE2SKILL_KINDS, SKILL_DISTILL_LIMITS, normalizeVisionAnnotation,
} from '@agentix-e/operon-specs';
import type { Resource2SkillKind, ResourceEvidenceKind } from '@agentix-e/operon-specs';
import { hash } from '../hash.js';
import { frameText } from '../visual.js';
import { ingestApiSkill } from '../apiskill/index.js';

export type { Resource2SkillKind, ResourceEvidenceKind };

export const RESOURCE2SKILL_DEFAULTS = Object.freeze({
  maxFrames: 16,
  maxHardFrames: 64,
  maxFiles: 256,
  maxFileChars: 200000,
  maxSegments: 256,
  maxTitleChars: 200,
  maxSourceChars: 2048,
  maxSnippetChars: 120,
  maxChars: 8000,
  maxSteps: 16,
  timeoutMs: 30000,
} as const);

export class Resource2SkillError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'Resource2SkillError';
    this.code = code;
    this.details = details;
  }
}

function fail(code: string, message: string, details: Record<string, unknown> = {}): never {
  throw new Resource2SkillError(code, message, details);
}

function sourceFail(message: string): never {
  fail(RESOURCE2SKILL_ERRORS.SOURCE, message);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function closedKeys(record: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) sourceFail(`${what} carries unknown field ${key}`);
  }
}

export interface ResourceSourceFile {
  readonly path: string;
  readonly content: string;
}

export interface ResourceSourceFrame {
  readonly timestamp?: number;
  readonly text?: string;
  readonly annotation?: unknown;
  readonly path?: string;
}

export interface ResourceSource {
  readonly kind: Resource2SkillKind;
  readonly source: string;
  readonly title?: string;
  readonly text?: string;
  readonly files?: readonly ResourceSourceFile[];
  readonly frames?: readonly ResourceSourceFrame[];
  readonly annotations?: readonly unknown[];
  readonly openapi?: unknown;
  readonly examples?: readonly string[];
}

export interface ResourceEvidenceSegment {
  readonly locator: string;
  readonly kind: ResourceEvidenceKind;
  readonly text: string;
}

export interface ResourceEvidenceFile {
  readonly path: string;
  readonly language: string;
  readonly lines: number;
  readonly executable: boolean;
  readonly locator: string;
  readonly excerpt: string;
}

export interface ResourceEvidenceFrame {
  readonly timestamp: number;
  readonly locator: string;
  readonly text: string;
}

export interface ResourceEvidenceAnnotation {
  readonly locator: string;
  readonly text: string;
}

export interface ResourceEvidenceOperation {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly summary: string;
  readonly locator: string;
  readonly validated: true;
}

export interface ResourceEvidence {
  readonly kind: Resource2SkillKind;
  readonly source: string;
  readonly title: string;
  readonly digest: string;
  readonly text: string;
  readonly segments: readonly ResourceEvidenceSegment[];
  readonly files: readonly ResourceEvidenceFile[];
  readonly frames: readonly ResourceEvidenceFrame[];
  readonly annotations: readonly ResourceEvidenceAnnotation[];
  readonly operations: readonly ResourceEvidenceOperation[];
  readonly catalogDigest: string | null;
}

export interface KeyframeSample {
  readonly timestamp: number;
  readonly locator: string;
  readonly text: string;
}

const KIND_KEYS: Readonly<Record<Resource2SkillKind, readonly string[]>> = Object.freeze({
  article: ['kind', 'source', 'title', 'text'],
  repository: ['kind', 'source', 'title', 'files'],
  video: ['kind', 'source', 'title', 'frames'],
  artifact: ['kind', 'source', 'title', 'annotations', 'examples'],
  api: ['kind', 'source', 'title', 'openapi'],
});

function parseResource(input: unknown): {
  readonly kind: Resource2SkillKind;
  readonly source: string;
  readonly title: string;
  readonly record: Record<string, unknown>;
} {
  if (!isRecord(input)) sourceFail('resource must be an object');
  const kind = input.kind;
  if (typeof kind !== 'string' || !(RESOURCE2SKILL_KINDS as readonly string[]).includes(kind)) {
    sourceFail(`resource kind must be one of ${RESOURCE2SKILL_KINDS.join('|')}`);
  }
  const typedKind = kind as Resource2SkillKind;
  closedKeys(input, KIND_KEYS[typedKind], `${typedKind} resource`);
  const sourceRaw = input.source;
  if (typeof sourceRaw !== 'string') sourceFail('resource source must be a string');
  const source = (sourceRaw as string).trim();
  if (source.length === 0 || source.length > RESOURCE2SKILL_DEFAULTS.maxSourceChars) {
    sourceFail(`resource source must be 1..${String(RESOURCE2SKILL_DEFAULTS.maxSourceChars)} characters`);
  }
  let title = `${typedKind} resource`;
  if (input.title !== undefined) {
    if (typeof input.title !== 'string') sourceFail('resource title must be a string');
    const trimmed = (input.title as string).trim();
    if (trimmed.length === 0 || trimmed.length > RESOURCE2SKILL_DEFAULTS.maxTitleChars) {
      sourceFail(`resource title must be 1..${String(RESOURCE2SKILL_DEFAULTS.maxTitleChars)} characters`);
    }
    title = trimmed;
  }
  return { kind: typedKind, source, title, record: input };
}

function articleSegments(text: string): ResourceEvidenceSegment[] {
  const segments: ResourceEvidenceSegment[] = [];
  const lines = text.split('\n');
  let paragraph: string[] = [];
  let paragraphCount = 0;
  let headingCount = 0;
  let codeCount = 0;
  let inCode = false;
  let codeLines: string[] = [];
  const pushSegment = (locator: string, kind: ResourceEvidenceKind, value: string): void => {
    if (value.length === 0 || segments.length >= RESOURCE2SKILL_DEFAULTS.maxSegments) return;
    segments.push(Object.freeze({ locator, kind, text: value }));
  };
  const flushParagraph = (): void => {
    const merged = paragraph.join('\n').trim();
    paragraph = [];
    if (merged.length === 0) return;
    pushSegment(`paragraph:${String(paragraphCount)}`, 'paragraph', merged);
    paragraphCount += 1;
  };
  const flushCode = (): void => {
    const code = codeLines.join('\n').trim();
    codeLines = [];
    inCode = false;
    if (code.length === 0) return;
    pushSegment(`code:${String(codeCount)}`, 'paragraph', code);
    codeCount += 1;
  };
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (inCode) {
      if (trimmed === '```') flushCode();
      else codeLines.push(rawLine);
      continue;
    }
    if (trimmed.startsWith('```')) {
      flushParagraph();
      inCode = true;
      codeLines = [];
      continue;
    }
    const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (heading !== null) {
      flushParagraph();
      pushSegment(`heading:${String(headingCount)}`, 'paragraph', (heading[1] as string).trim());
      headingCount += 1;
      continue;
    }
    if (trimmed.length === 0) {
      flushParagraph();
      continue;
    }
    paragraph.push(rawLine);
  }
  if (inCode) flushCode();
  else flushParagraph();
  return segments;
}

const LANGUAGE_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  js: 'js', mjs: 'js', cjs: 'js', ts: 'ts', py: 'py', sh: 'sh',
  json: 'json', md: 'md', yml: 'yaml', yaml: 'yaml',
});
const EXECUTABLE_LANGUAGES: readonly string[] = Object.freeze(['js', 'ts', 'py', 'sh']);

function fileLanguage(path: string): string {
  const dot = path.lastIndexOf('.');
  if (dot < 0 || dot === path.length - 1) return 'text';
  return LANGUAGE_BY_EXT[path.slice(dot + 1).toLowerCase()] ?? 'text';
}

function repoPath(value: unknown, index: number): string {
  if (typeof value !== 'string') sourceFail(`repository files[${String(index)}].path must be a string`);
  const path = (value as string).trim();
  if (path.length === 0 || path.length > SKILL_DISTILL_LIMITS.locatorChars) {
    sourceFail(`repository files[${String(index)}].path must be 1..${String(SKILL_DISTILL_LIMITS.locatorChars)} characters`);
  }
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    sourceFail(`repository files[${String(index)}].path must be a relative path`);
  }
  for (const segment of path.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      sourceFail(`repository files[${String(index)}].path must not contain empty or dot segments`);
    }
  }
  return path;
}

function repositoryEvidence(record: Record<string, unknown>): {
  readonly files: ResourceEvidenceFile[];
  readonly segments: ResourceEvidenceSegment[];
} {
  const rawFiles = record.files;
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    sourceFail('repository resource needs a non-empty files array');
  }
  if (rawFiles.length > RESOURCE2SKILL_DEFAULTS.maxFiles) {
    sourceFail(`repository resource has more than ${String(RESOURCE2SKILL_DEFAULTS.maxFiles)} files`);
  }
  const files: ResourceEvidenceFile[] = [];
  const segments: ResourceEvidenceSegment[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < rawFiles.length; index += 1) {
    const raw = rawFiles[index];
    if (!isRecord(raw)) sourceFail(`repository files[${String(index)}] must be an object`);
    closedKeys(raw, ['path', 'content'], 'repository file');
    const path = repoPath(raw.path, index);
    if (seen.has(path)) sourceFail(`repository lists ${path} twice`);
    seen.add(path);
    if (typeof raw.content !== 'string') sourceFail(`repository files[${String(index)}].content must be a string`);
    const content = raw.content as string;
    if (content.length > RESOURCE2SKILL_DEFAULTS.maxFileChars) {
      sourceFail(`repository file ${path} exceeds ${String(RESOURCE2SKILL_DEFAULTS.maxFileChars)} characters`);
    }
    const language = fileLanguage(path);
    const lines = content.length === 0 ? 0 : content.split('\n').length;
    const firstLine = content.split('\n').find((line) => line.trim().length > 0);
    const excerpt = firstLine === undefined
      ? ''
      : firstLine.trim().slice(0, RESOURCE2SKILL_DEFAULTS.maxSnippetChars);
    const locator = `file:${path}`;
    files.push(Object.freeze({
      path, language, lines, executable: EXECUTABLE_LANGUAGES.includes(language), locator, excerpt,
    }));
    if (content.trim().length > 0 && segments.length < RESOURCE2SKILL_DEFAULTS.maxSegments) {
      segments.push(Object.freeze({ locator, kind: 'file', text: content }));
    }
  }
  return { files, segments };
}

/**
 * Sample at most `maxFrames` keyframes from a video frame list. Frames are
 * text or `{ timestamp, text, annotation, path }`, deduplicated by text,
 * ordered by timestamp and evenly subsampled (first and last kept). An empty
 * text list is refused as E_RESOURCE_SOURCE; the original video is never
 * carried.
 */
export function sampleKeyframes(frames: unknown, options: unknown = {}): readonly KeyframeSample[] {
  if (!Array.isArray(frames) || frames.length === 0) {
    sourceFail('video frames must be a non-empty array');
  }
  if (!isRecord(options)) sourceFail('keyframe options must be an object');
  closedKeys(options, ['maxFrames'], 'keyframe options');
  let maxFrames: number = RESOURCE2SKILL_DEFAULTS.maxFrames;
  if (options.maxFrames !== undefined) {
    const value = options.maxFrames;
    if (typeof value !== 'number' || !Number.isInteger(value)
      || value < 1 || value > RESOURCE2SKILL_DEFAULTS.maxHardFrames) {
      sourceFail(`keyframe maxFrames must be an integer in [1, ${String(RESOURCE2SKILL_DEFAULTS.maxHardFrames)}]`);
    }
    maxFrames = value;
  }
  const drafts: KeyframeSample[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < frames.length; index += 1) {
    const frame: unknown = frames[index];
    let timestamp = index;
    let text: string;
    if (typeof frame === 'string') {
      text = frame.trim();
    } else if (isRecord(frame)) {
      closedKeys(frame, ['timestamp', 'text', 'annotation', 'path'], 'video frame');
      if (frame.timestamp !== undefined) {
        if (typeof frame.timestamp !== 'number' || !Number.isFinite(frame.timestamp) || frame.timestamp < 0) {
          sourceFail(`video frames[${String(index)}].timestamp must be a non-negative finite number`);
        }
        timestamp = frame.timestamp;
      }
      if (frame.path !== undefined
        && (typeof frame.path !== 'string' || frame.path.trim().length === 0)) {
        sourceFail(`video frames[${String(index)}].path must be a non-empty string`);
      }
      try {
        text = frameText(frame);
      } catch (error) {
        sourceFail(`video frames[${String(index)}] is invalid: ${messageOf(error)}`);
      }
    } else {
      sourceFail(`video frames[${String(index)}] must be a string or an object`);
    }
    if (text.length === 0 || seen.has(text)) continue;
    seen.add(text);
    drafts.push(Object.freeze({ timestamp, locator: `frame@${String(timestamp)}`, text }));
  }
  if (drafts.length === 0) sourceFail('video frames carry no text');
  const ordered = [...drafts].sort((a, b) => a.timestamp - b.timestamp);
  if (ordered.length <= maxFrames) return Object.freeze(ordered);
  if (maxFrames === 1) return Object.freeze([ordered[0] as KeyframeSample]);
  const picked: KeyframeSample[] = [];
  const pickedIndexes = new Set<number>();
  for (let i = 0; i < maxFrames; i += 1) {
    const index = Math.round((i * (ordered.length - 1)) / (maxFrames - 1));
    if (pickedIndexes.has(index)) continue;
    pickedIndexes.add(index);
    picked.push(ordered[index] as KeyframeSample);
  }
  return Object.freeze(picked);
}

function artifactEvidence(record: Record<string, unknown>): {
  readonly annotations: ResourceEvidenceAnnotation[];
  readonly segments: ResourceEvidenceSegment[];
} {
  const annotations: ResourceEvidenceAnnotation[] = [];
  const segments: ResourceEvidenceSegment[] = [];
  if (record.annotations !== undefined) {
    if (!Array.isArray(record.annotations)) sourceFail('artifact annotations must be an array');
    for (let index = 0; index < record.annotations.length; index += 1) {
      const raw: unknown = record.annotations[index];
      let text: string;
      try {
        normalizeVisionAnnotation(raw);
        text = frameText({ annotation: raw });
      } catch (error) {
        sourceFail(`artifact annotations[${String(index)}] is invalid: ${messageOf(error)}`);
      }
      if (text.length === 0) continue;
      const locator = `annotation:${String(index)}`;
      annotations.push(Object.freeze({ locator, text }));
      if (segments.length < RESOURCE2SKILL_DEFAULTS.maxSegments) {
        segments.push(Object.freeze({ locator, kind: 'annotation', text }));
      }
    }
  }
  if (record.examples !== undefined) {
    if (!Array.isArray(record.examples)) sourceFail('artifact examples must be an array');
    for (let index = 0; index < record.examples.length; index += 1) {
      const raw: unknown = record.examples[index];
      if (typeof raw !== 'string') sourceFail(`artifact examples[${String(index)}] must be a string`);
      const text = (raw as string).trim();
      if (text.length === 0) continue;
      if (text.length > SKILL_DISTILL_LIMITS.stepChars) {
        sourceFail(`artifact examples[${String(index)}] exceeds ${String(SKILL_DISTILL_LIMITS.stepChars)} characters`);
      }
      const locator = `example:${String(index)}`;
      if (segments.length < RESOURCE2SKILL_DEFAULTS.maxSegments) {
        segments.push(Object.freeze({ locator, kind: 'paragraph', text }));
      }
    }
  }
  if (segments.length === 0) sourceFail('artifact needs at least one annotation or example');
  return { annotations, segments };
}

function apiEvidence(record: Record<string, unknown>): {
  readonly operations: ResourceEvidenceOperation[];
  readonly segments: ResourceEvidenceSegment[];
  readonly catalogDigest: string;
} {
  if (record.openapi === undefined) sourceFail('api resource needs an openapi document');
  const documents: unknown[] = Array.isArray(record.openapi) ? [...record.openapi] : [record.openapi];
  let catalog: ReturnType<typeof ingestApiSkill>;
  try {
    catalog = ingestApiSkill({ openapi: documents });
  } catch (error) {
    sourceFail(`api resource openapi was rejected: ${messageOf(error)}`);
  }
  const operations: ResourceEvidenceOperation[] = [];
  const segments: ResourceEvidenceSegment[] = [];
  const seen = new Set<string>();
  for (const operation of catalog.operations) {
    const id = operation.operationId;
    if (typeof id !== 'string' || id.trim().length === 0) {
      sourceFail('api resource operation has no operationId');
    }
    if (id.length > SKILL_DISTILL_LIMITS.operationIdChars) {
      sourceFail(`api resource operation id exceeds ${String(SKILL_DISTILL_LIMITS.operationIdChars)} characters`);
    }
    if (seen.has(id)) sourceFail(`api resource lists operation ${id} twice`);
    seen.add(id);
    const locator = `operation:${id}`;
    const summary = operation.summary ?? '';
    operations.push(Object.freeze({
      id, method: operation.method, path: operation.pathTemplate, summary, locator, validated: true,
    }));
    const text = `${operation.method} ${operation.pathTemplate}${summary.length > 0 ? ` — ${summary}` : ''}`;
    if (segments.length < RESOURCE2SKILL_DEFAULTS.maxSegments) {
      segments.push(Object.freeze({ locator, kind: 'operation', text }));
    }
  }
  if (operations.length === 0) sourceFail('api resource exposes no operations');
  return { operations, segments, catalogDigest: catalog.digest };
}

/** Extract deterministic, locator-tagged evidence from one resource source. */
export function extractResourceEvidence(input: unknown): ResourceEvidence {
  const { kind, source, title, record } = parseResource(input);
  let segments: readonly ResourceEvidenceSegment[] = [];
  let files: readonly ResourceEvidenceFile[] = [];
  let frames: readonly ResourceEvidenceFrame[] = [];
  let annotations: readonly ResourceEvidenceAnnotation[] = [];
  let operations: readonly ResourceEvidenceOperation[] = [];
  let catalogDigest: string | null = null;
  if (kind === 'article') {
    if (typeof record.text !== 'string') sourceFail('article resource needs a text string');
    const text = (record.text as string).trim();
    if (text.length === 0) sourceFail('article resource text must not be empty');
    segments = Object.freeze(articleSegments(text));
    if (segments.length === 0) sourceFail('article resource carries no readable segment');
    files = Object.freeze([]);
    frames = Object.freeze([]);
    annotations = Object.freeze([]);
    operations = Object.freeze([]);
  } else if (kind === 'repository') {
    const extracted = repositoryEvidence(record);
    files = Object.freeze(extracted.files);
    segments = Object.freeze(extracted.segments);
    frames = Object.freeze([]);
    annotations = Object.freeze([]);
    operations = Object.freeze([]);
    if (segments.length === 0) sourceFail('repository carries no non-empty file');
  } else if (kind === 'video') {
    const samples = sampleKeyframes(record.frames);
    frames = Object.freeze(samples.map((sample) => Object.freeze({
      timestamp: sample.timestamp, locator: sample.locator, text: sample.text,
    })));
    segments = Object.freeze(samples.map((sample) => Object.freeze({
      locator: sample.locator, kind: 'frame' as const, text: sample.text,
    })));
    files = Object.freeze([]);
    annotations = Object.freeze([]);
    operations = Object.freeze([]);
  } else if (kind === 'artifact') {
    const extracted = artifactEvidence(record);
    annotations = Object.freeze(extracted.annotations);
    segments = Object.freeze(extracted.segments);
    files = Object.freeze([]);
    frames = Object.freeze([]);
    operations = Object.freeze([]);
  } else {
    const extracted = apiEvidence(record);
    operations = Object.freeze(extracted.operations);
    segments = Object.freeze(extracted.segments);
    catalogDigest = extracted.catalogDigest;
    files = Object.freeze([]);
    frames = Object.freeze([]);
    annotations = Object.freeze([]);
  }
  const text = segments.map((segment) => segment.text).join('\n\n');
  const digest = hash({
    variant: 'operon.resource.evidence/1',
    kind, source, title, segments, files, frames, annotations, operations, catalogDigest,
  });
  return Object.freeze({
    kind, source, title, digest, text, segments, files, frames, annotations, operations, catalogDigest,
  });
}
