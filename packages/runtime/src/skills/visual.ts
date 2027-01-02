// Visual resource ingestion: turns per-frame vision annotations into a
// deterministic `visual` Resource that flows through the existing candidate,
// gate and SkillWiki pipeline unchanged. Frames are content-addressed, empty
// frames are skipped and the digest covers kind, source and chunks.

import { normalizeVisionAnnotation } from '@agentix-e/operon-specs';
import { hash } from './hash.js';
import { IngestError } from './ingest.js';
import type { Resource, ResourceChunk, SkillStep } from './types.js';

export const VISUAL_RESOURCE_KIND = 'visual';

interface VisualEntry {
  readonly index: number;
  readonly text: string;
  readonly heading: string;
  readonly act?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function frameStrings(value: unknown, what: string): string[] {
  if (!Array.isArray(value)) throw new IngestError('E_INGEST_TEXT', `${what} must be an array`);
  return value.map((item) => {
    if (typeof item === 'string') return item.trim();
    const text = isRecord(item) ? item.text : undefined;
    if (typeof text === 'string') return text.trim();
    throw new IngestError('E_INGEST_TEXT', `${what} entries must be strings or { text }`);
  });
}

function annotationText(value: unknown): string {
  const annotation = normalizeVisionAnnotation(value);
  const parts: string[] = [];
  if (annotation.caption !== undefined) parts.push(annotation.caption);
  for (const item of annotation.ocr ?? []) parts.push(item.text);
  if (annotation.labels !== undefined) parts.push(annotation.labels.join(', '));
  for (const region of [...(annotation.regions ?? []), ...(annotation.grounding ?? [])]) parts.push(region.label);
  return parts.join('\n').trim();
}

/**
 * Text of one frame: a plain string, the caption/text/ocr/labels fields, or a
 * normalized vision annotation. Empty results are returned as an empty string
 * so callers can skip blank frames.
 */
export function frameText(frame: unknown): string {
  if (typeof frame === 'string') return frame.trim();
  if (!isRecord(frame)) throw new IngestError('E_INGEST_TEXT', 'visual frame must be a string or an object');
  if (frame.annotation !== undefined) return annotationText(frame.annotation);
  const parts: string[] = [];
  if (frame.caption !== undefined) {
    if (typeof frame.caption !== 'string') throw new IngestError('E_INGEST_TEXT', 'frame caption must be a string');
    parts.push(frame.caption.trim());
  }
  if (frame.text !== undefined) {
    if (typeof frame.text !== 'string') throw new IngestError('E_INGEST_TEXT', 'frame text must be a string');
    parts.push(frame.text.trim());
  }
  if (frame.ocr !== undefined) parts.push(...frameStrings(frame.ocr, 'frame ocr'));
  if (frame.labels !== undefined) {
    if (!Array.isArray(frame.labels) || frame.labels.some((label) => typeof label !== 'string')) {
      throw new IngestError('E_INGEST_TEXT', 'frame labels must be an array of strings');
    }
    parts.push((frame.labels as readonly string[]).map((label) => label.trim()).join(', '));
  }
  return parts.filter((part) => part.length > 0).join('\n').trim();
}

function visualEntries(frames: unknown): readonly VisualEntry[] {
  if (!Array.isArray(frames)) throw new IngestError('E_INGEST_TEXT', 'visual frames must be an array');
  const seen = new Set<string>();
  const entries: VisualEntry[] = [];
  for (const frame of frames as readonly unknown[]) {
    const text = frameText(frame);
    if (text.length === 0 || seen.has(text)) continue;
    seen.add(text);
    const index = entries.length;
    let heading = `frame-${index}`;
    let act: string | undefined;
    if (isRecord(frame)) {
      if (frame.timestamp !== undefined) {
        if (typeof frame.timestamp !== 'number' || !Number.isFinite(frame.timestamp) || frame.timestamp < 0) {
          throw new IngestError('E_INGEST_TEXT', 'frame timestamp must be a non-negative finite number');
        }
        heading = `frame@${frame.timestamp}`;
      }
      if (frame.act !== undefined) {
        if (typeof frame.act !== 'string' || frame.act.trim().length === 0) {
          throw new IngestError('E_INGEST_TEXT', 'frame act must be a non-empty string');
        }
        act = frame.act.trim();
      }
    }
    entries.push(act === undefined ? { index, text, heading } : { index, text, heading, act });
  }
  if (entries.length === 0) throw new IngestError('E_INGEST_EMPTY', 'visual frames carry no text');
  return Object.freeze(entries);
}

/** Unique, non-empty frame texts in first-seen order. */
export function visualText(frames: unknown): readonly string[] {
  return Object.freeze(visualEntries(frames).map((entry) => entry.text));
}

/** Build a `visual` Resource from frame annotations. */
export function visualResourceFromFrames(frames: unknown, options: unknown = {}): Resource {
  const entries = visualEntries(frames);
  if (!isRecord(options)) throw new IngestError('E_INGEST_TEXT', 'visual options must be an object');
  const titleRaw = options.title;
  const sourceRaw = options.source;
  if (titleRaw !== undefined && typeof titleRaw !== 'string') {
    throw new IngestError('E_INGEST_TEXT', 'visual title must be a string');
  }
  if (sourceRaw !== undefined && typeof sourceRaw !== 'string') {
    throw new IngestError('E_INGEST_TEXT', 'visual source must be a string');
  }
  const title = typeof titleRaw === 'string' && titleRaw.trim().length > 0 ? titleRaw.trim() : 'visual frames';
  const source = typeof sourceRaw === 'string' && sourceRaw.trim().length > 0 ? sourceRaw.trim() : 'frames://visual';
  const chunks: ResourceChunk[] = entries.map((entry) => {
    const steps: SkillStep[] = [{ op: 'read', description: `frame ${entry.index}: ${entry.text.slice(0, 80)}` }];
    if (entry.act !== undefined) steps.push({ op: 'act', action: entry.act });
    Object.freeze(steps);
    const chunk: ResourceChunk = { index: entry.index, heading: entry.heading, text: entry.text, steps };
    return Object.freeze(chunk);
  });
  const summarySteps: SkillStep[] = [{ op: 'report', description: `report ${title}` }];
  Object.freeze(summarySteps);
  chunks.push(Object.freeze({
    index: entries.length,
    heading: 'summary',
    text: title,
    steps: summarySteps,
  }));
  Object.freeze(chunks);
  const digest = hash({ kind: VISUAL_RESOURCE_KIND, source, chunks });
  const resource: Resource = {
    id: `res-${digest.slice(0, 12)}`,
    digest,
    kind: VISUAL_RESOURCE_KIND,
    source,
    title,
    chunks,
  };
  return Object.freeze(resource);
}
