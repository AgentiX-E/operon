// Snapshot normalization and deterministic line/control diffing.
//
// A snapshot is the raw material for one perception tick: visible lines,
// interactive controls and byte counters. Diffing is purely structural — no
// model, clock or randomness — so the same pair of snapshots always produces
// the same change lists.

import type { PerceptionControlChange, PerceptionVisibility } from '@agentix-e/operon-specs';

export interface SnapshotControl {
  readonly ref: string;
  readonly name: string;
  readonly value?: string;
  readonly disabled?: boolean;
}

export interface BrowserSnapshot {
  readonly url: string;
  readonly title: string;
  readonly visibility: PerceptionVisibility;
  readonly lines: readonly string[];
  readonly text: string;
  readonly controls: readonly SnapshotControl[];
  readonly nodeCount: number;
  readonly htmlBytes: number;
}

export interface SnapshotDiff {
  readonly text: Readonly<{ added: readonly string[]; removed: readonly string[]; updated: readonly string[] }>;
  readonly controls: readonly PerceptionControlChange[];
  readonly domChanged: boolean;
}

export interface DomAccessor {
  url(): string;
  title(): string;
  visibility?(): string;
  lines?(): readonly string[];
  text?(): string;
  controls?(): readonly unknown[];
  nodeCount?(): number;
  htmlBytes?(): number;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const VISIBILITIES = ['full', 'partial', 'hidden'] as const;
const MAX_LINES = 512;
const MAX_LINE_CHARS = 1000;

function snapshotFail(message: string): never {
  throw new TypeError(`browser snapshot ${message}`);
}

function normalizeControl(raw: unknown, index: number): SnapshotControl {
  if (!isPlainObject(raw)) snapshotFail(`control[${index}] must be an object`);
  const ref = raw.ref;
  const name = raw.name;
  if (typeof ref !== 'string' || ref.trim().length === 0) snapshotFail(`control[${index}].ref must be non-empty`);
  if (typeof name !== 'string') snapshotFail(`control[${index}].name must be a string`);
  const normalized: { ref: string; name: string; value?: string; disabled?: boolean } = {
    ref,
    name: name.slice(0, MAX_LINE_CHARS),
  };
  if (raw.value !== undefined) {
    if (typeof raw.value !== 'string') snapshotFail(`control[${index}].value must be a string`);
    normalized.value = raw.value.slice(0, MAX_LINE_CHARS);
  }
  if (raw.disabled !== undefined) {
    if (typeof raw.disabled !== 'boolean') snapshotFail(`control[${index}].disabled must be a boolean`);
    normalized.disabled = raw.disabled as boolean;
  }
  return Object.freeze(normalized);
}

function normalizeLines(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) snapshotFail('lines must be an array');
  const lines: string[] = [];
  for (const entry of (raw as readonly unknown[]).slice(0, MAX_LINES)) {
    if (typeof entry !== 'string') snapshotFail('lines must contain strings');
    lines.push(entry.slice(0, MAX_LINE_CHARS));
  }
  return Object.freeze(lines);
}

/**
 * Capture a snapshot from either an injected DOM accessor or a plain snapshot
 * object. Accessor methods are called once each; every returned value is
 * validated and frozen.
 */
export function captureSnapshot(source: unknown): BrowserSnapshot {
  if (!isPlainObject(source)) snapshotFail('source must be an object');
  const record = source;
  let raw: Record<string, unknown>;
  if (typeof record.url === 'function' && typeof record.title === 'function') {
    const accessor = source as unknown as DomAccessor;
    const read = (name: string, fallback: unknown): unknown => {
      const method = record[name];
      if (method === undefined) return fallback;
      if (typeof method !== 'function') snapshotFail(`accessor.${name} must be a function`);
      return (method as () => unknown).call(source);
    };
    const textValue = read('text', undefined);
    raw = {
      url: accessor.url(),
      title: accessor.title(),
      visibility: read('visibility', 'full'),
      lines: read('lines', typeof textValue === 'string' ? textValue.split('\n') : []),
      text: textValue,
      controls: read('controls', []),
      nodeCount: read('nodeCount', undefined),
      htmlBytes: read('htmlBytes', undefined),
    };
  } else if (typeof record.url === 'string' && typeof record.title === 'string') {
    raw = record;
  } else {
    snapshotFail('source must expose url() and title() accessors or string url/title');
  }
  const url = raw.url;
  const title = raw.title;
  if (typeof url !== 'string') snapshotFail('url must be a string');
  if (typeof title !== 'string') snapshotFail('title must be a string');
  const visibility = raw.visibility === undefined ? 'full' : raw.visibility;
  if (typeof visibility !== 'string' || !(VISIBILITIES as readonly string[]).includes(visibility)) {
    snapshotFail('visibility must be full, partial or hidden');
  }
  const lines = normalizeLines(raw.lines === undefined ? [] : raw.lines);
  let text = raw.text;
  if (text === undefined) text = lines.join('\n');
  if (typeof text !== 'string') snapshotFail('text must be a string');
  const controlsRaw = raw.controls === undefined ? [] : raw.controls;
  if (!Array.isArray(controlsRaw)) snapshotFail('controls must be an array');
  const controls = Object.freeze((controlsRaw as readonly unknown[]).map(normalizeControl));
  const nodeCount = raw.nodeCount === undefined ? lines.length + controls.length : raw.nodeCount;
  if (!Number.isInteger(nodeCount) || (nodeCount as number) < 0) snapshotFail('nodeCount must be a non-negative integer');
  const htmlBytes = raw.htmlBytes === undefined ? (text as string).length : raw.htmlBytes;
  if (!Number.isInteger(htmlBytes) || (htmlBytes as number) < 0) snapshotFail('htmlBytes must be a non-negative integer');
  return Object.freeze({
    url,
    title,
    visibility: visibility as BrowserSnapshot['visibility'],
    lines,
    text: text as string,
    controls,
    nodeCount: nodeCount as number,
    htmlBytes: htmlBytes as number,
  });
}

function sameControl(left: SnapshotControl, right: SnapshotControl): boolean {
  return left.ref === right.ref && left.name === right.name
    && (left.value ?? null) === (right.value ?? null)
    && (left.disabled ?? false) === (right.disabled ?? false);
}

/** Diff two snapshots into added/removed/updated text lines and changed controls. */
export function diffSnapshots(previous: BrowserSnapshot | null, next: BrowserSnapshot): SnapshotDiff {
  if (previous !== null) {
    if (!isPlainObject(previous) || !Array.isArray(previous.lines) || !Array.isArray(previous.controls)) {
      snapshotFail('previous must be a normalized snapshot or null');
    }
  }
  if (!isPlainObject(next) || !Array.isArray(next.lines) || !Array.isArray(next.controls)) {
    snapshotFail('next must be a normalized snapshot');
  }
  const added: string[] = [];
  const removed: string[] = [];
  const updated: string[] = [];
  if (previous === null) {
    added.push(...next.lines);
  } else {
    const shared = Math.min(previous.lines.length, next.lines.length);
    for (let index = 0; index < shared; index += 1) {
      const before = previous.lines[index] as string;
      const after = next.lines[index] as string;
      if (before !== after) updated.push(after);
    }
    for (let index = shared; index < next.lines.length; index += 1) added.push(next.lines[index] as string);
    for (let index = shared; index < previous.lines.length; index += 1) removed.push(previous.lines[index] as string);
  }
  const controls: PerceptionControlChange[] = [];
  const beforeByRef = new Map<string, SnapshotControl>();
  for (const control of previous === null ? [] : previous.controls) beforeByRef.set(control.ref, control);
  for (const control of next.controls) {
    const before = beforeByRef.get(control.ref);
    if (before === undefined || !sameControl(before, control)) {
      const entry: { ref: string; name: string; value?: string; disabled?: boolean } = {
        ref: control.ref, name: control.name,
      };
      if (control.value !== undefined) entry.value = control.value;
      if (control.disabled !== undefined) entry.disabled = control.disabled;
      controls.push(Object.freeze(entry));
    }
  }
  const domChanged = added.length > 0 || removed.length > 0 || updated.length > 0 || controls.length > 0;
  return Object.freeze({
    text: Object.freeze({
      added: Object.freeze(added),
      removed: Object.freeze(removed),
      updated: Object.freeze(updated),
    }),
    controls: Object.freeze(controls),
    domChanged,
  });
}
