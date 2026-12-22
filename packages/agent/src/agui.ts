// AG-UI bridge folding: snapshot first, deltas after, interrupts carried whole.
//
// A delta applied to a state the client never received patches the wrong
// baseline, and no amount of event sorting repairs that. The fold therefore
// refuses a delta that arrives before the single snapshot, refuses a second
// snapshot, and reports the interrupt as the complete question object rather
// than as a fragment the client would have to reassemble.

import { AGUI_EVENT_TYPES } from '@agentix-e/operon-specs';
import type { AguiEvent } from './types.js';

export const AGUI_ERRORS = Object.freeze({
  UNKNOWN_EVENT: 'E_AGUI_UNKNOWN_EVENT',
  NO_SNAPSHOT: 'E_AGUI_NO_SNAPSHOT',
  DUPLICATE_SNAPSHOT: 'E_AGUI_DUPLICATE_SNAPSHOT',
  BAD_PATCH: 'E_AGUI_BAD_PATCH',
});

export class AguiError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AguiError';
    this.code = code;
    this.details = details;
  }
}

const clone = <T>(value: T): T => (value === undefined ? undefined : JSON.parse(JSON.stringify(value))) as T;
const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);
// RFC 6901 allows any member name, but a patch path is untrusted input: naming
// a prototype member would rewrite the prototype of every object in the realm.
const PROTOTYPE_TOKENS = new Set(['__proto__', 'prototype', 'constructor']);
const tokens = (path: unknown): string[] | null => {
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  return path.slice(1).split('/').map((token) => {
    const decoded = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if (PROTOTYPE_TOKENS.has(decoded)) {
      throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'a patch path may not name a prototype member', { token: decoded });
    }
    return decoded;
  });
};

const arrayIndex = (leaf: string, length: number, allowEnd: boolean, path: unknown): number => {
  const index = leaf === '-' && allowEnd
    ? length
    : (/^(0|[1-9]\d*)$/.test(leaf) ? Number(leaf) : NaN);
  const max = allowEnd ? length : length - 1;
  if (!Number.isInteger(index) || index < 0 || index > max) {
    throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'array index out of range', { path });
  }
  return index;
};

const parentOf = (doc: unknown, parts: string[], path: unknown): object => {
  let parent: unknown = doc;
  for (const token of parts.slice(0, -1)) {
    if (Array.isArray(parent)) {
      const array = parent as unknown[];
      parent = array[arrayIndex(token, array.length, false, path)];
    } else if (parent !== null && typeof parent === 'object' && hasOwn(parent, token)) {
      const record = parent as Record<string, unknown>;
      parent = record[token];
    } else {
      throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'path does not exist', { path });
    }
  }
  if (parent === null || typeof parent !== 'object') {
    throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'path traverses a scalar', { path });
  }
  return parent;
};

const writeMember = (parent: object, key: string, value: unknown): void => {
  Object.defineProperty(parent, key, { value, writable: true, enumerable: true, configurable: true });
};

/**
 * RFC 6902 subset: add, replace, remove. Returns a new document; the input is
 * never mutated. Any invalid path or op raises rather than silently skipping.
 * Paths address own members only, refuse prototype member names and require
 * canonical array indices, so a patch cannot reach an inherited prototype.
 */
export function applyJsonPatch<T>(document: T, patch: unknown): T {
  if (!Array.isArray(patch)) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'patch must be an array');
  let doc: unknown = clone(document);
  for (const op of patch as unknown[]) {
    if (op === null || typeof op !== 'object') {
      throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'unsupported patch op', { op: undefined });
    }
    const record = op as Record<string, unknown>;
    const action = record.op;
    if (action !== 'add' && action !== 'replace' && action !== 'remove') {
      throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'unsupported patch op', { op: action });
    }
    const path = record.path;
    const parts = tokens(path);
    if (!parts || parts.length === 0) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'invalid path', { path });
    const leaf = parts[parts.length - 1]!;
    const parent = parentOf(doc, parts, path);
    if (action === 'remove') {
      if (Array.isArray(parent)) {
        const array = parent as unknown[];
        array.splice(arrayIndex(leaf, array.length, false, path), 1);
      } else {
        if (!hasOwn(parent, leaf)) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'path does not exist', { path });
        Reflect.deleteProperty(parent, leaf);
      }
      continue;
    }
    const value = record.value;
    if (value === undefined) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'add/replace needs a value', { path });
    if (Array.isArray(parent)) {
      const array = parent as unknown[];
      if (action === 'add') {
        array.splice(arrayIndex(leaf, array.length, true, path), 0, clone(value));
      } else {
        array[arrayIndex(leaf, array.length, false, path)] = clone(value);
      }
    } else {
      if (action === 'replace' && !hasOwn(parent, leaf)) {
        throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'replace target does not exist', { path });
      }
      writeMember(parent, leaf, clone(value));
    }
  }
  return doc as T;
}

/**
 * Build the event sequence for one run view:
 *   RUN_STARTED -> STATE_SNAPSHOT (exactly one) -> STATE_DELTA* ->
 *   TEXT_MESSAGE_CONTENT* -> CUSTOM on_interrupt? -> RUN_FINISHED?
 */
export function toEvents(run: unknown): AguiEvent[] {
  if (run === null || typeof run !== 'object') {
    throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'run needs a runId');
  }
  const record = run as Record<string, unknown>;
  if (typeof record.runId !== 'string') {
    throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'run needs a runId');
  }
  const runId = record.runId;
  const events: AguiEvent[] = [
    { type: 'RUN_STARTED', runId },
    { type: 'STATE_SNAPSHOT', runId, snapshot: clone(record.state ?? {}) },
  ];
  const patches = record.patches as readonly unknown[] | undefined;
  for (const delta of patches ?? []) {
    events.push({ type: 'STATE_DELTA', runId, delta: clone(delta) });
  }
  const messages = record.messages as readonly unknown[] | undefined;
  for (const message of messages ?? []) {
    const item = message as Record<string, unknown>;
    events.push({
      type: 'TEXT_MESSAGE_CONTENT',
      runId,
      messageId: item.id ?? 'm-0',
      role: item.role ?? 'assistant',
      delta: item.content ?? '',
    });
  }
  if (record.interrupt) {
    events.push({
      type: 'CUSTOM',
      runId,
      name: 'on_interrupt',
      value: clone(record.interrupt),
    });
  }
  if (record.finished) {
    events.push({ type: 'RUN_FINISHED', runId, status: record.status ?? 'completed' });
  }
  return events;
}

interface FoldedMessage {
  messageId: unknown;
  role: unknown;
  content: unknown;
}

interface FoldedAgUiView {
  runId: unknown;
  snapshot: unknown;
  messages: FoldedMessage[];
  interrupt: unknown;
  finished: boolean;
  status: unknown;
  deltaCount: number;
}

/** Fold an event sequence back into a client-visible state. */
export function foldAgUiEvents(events: unknown): FoldedAgUiView {
  if (!Array.isArray(events)) throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'events must be an array');
  const view: FoldedAgUiView = {
    runId: null,
    snapshot: null,
    messages: [],
    interrupt: null,
    finished: false,
    status: null,
    deltaCount: 0,
  };
  for (const event of events as unknown[]) {
    if (event === null || typeof event !== 'object') {
      throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'unknown event type', { type: undefined });
    }
    const record = event as Record<string, unknown>;
    const knownType = AGUI_EVENT_TYPES.find((known) => known === record.type);
    if (knownType === undefined) {
      throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'unknown event type', { type: record.type });
    }
    switch (knownType) {
      case 'RUN_STARTED':
        view.runId = record.runId;
        break;
      case 'STATE_SNAPSHOT':
        if (view.snapshot !== null) throw new AguiError(AGUI_ERRORS.DUPLICATE_SNAPSHOT, 'snapshot arrived twice');
        view.snapshot = clone(record.snapshot);
        break;
      case 'STATE_DELTA':
        if (view.snapshot === null) throw new AguiError(AGUI_ERRORS.NO_SNAPSHOT, 'delta arrived before snapshot');
        view.snapshot = applyJsonPatch(view.snapshot, record.delta);
        view.deltaCount += 1;
        break;
      case 'TEXT_MESSAGE_CONTENT':
        view.messages.push({ messageId: record.messageId, role: record.role, content: record.delta });
        break;
      case 'CUSTOM':
        if (record.name === 'on_interrupt') view.interrupt = clone(record.value);
        break;
      case 'RUN_INTERRUPTED':
        view.interrupt = clone(record.value ?? record.question ?? null);
        break;
      case 'RUN_FINISHED':
        view.finished = true;
        view.status = record.status ?? 'completed';
        break;
    }
  }
  return view;
}
