// AG-UI bridge folding: snapshot first, deltas after, interrupts carried whole.
//
// A delta applied to a state the client never received patches the wrong
// baseline, and no amount of event sorting repairs that. The fold therefore
// refuses a delta that arrives before the single snapshot, refuses a second
// snapshot, and reports the interrupt as the complete question object rather
// than as a fragment the client would have to reassemble.

import { AGUI_EVENT_TYPES } from '@agentix-e/operon-specs';

export const AGUI_ERRORS = Object.freeze({
  UNKNOWN_EVENT: 'E_AGUI_UNKNOWN_EVENT',
  NO_SNAPSHOT: 'E_AGUI_NO_SNAPSHOT',
  DUPLICATE_SNAPSHOT: 'E_AGUI_DUPLICATE_SNAPSHOT',
  BAD_PATCH: 'E_AGUI_BAD_PATCH',
});

export class AguiError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AguiError';
    this.code = code;
    this.details = details;
  }
}

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
// RFC 6901 allows any member name, but a patch path is untrusted input: naming
// a prototype member would rewrite the prototype of every object in the realm.
const PROTOTYPE_TOKENS = new Set(['__proto__', 'prototype', 'constructor']);
const tokens = (path) => {
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  return path.slice(1).split('/').map((token) => {
    const decoded = token.replace(/~1/g, '/').replace(/~0/g, '~');
    if (PROTOTYPE_TOKENS.has(decoded)) {
      throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'a patch path may not name a prototype member', { token: decoded });
    }
    return decoded;
  });
};

const arrayIndex = (leaf, length, allowEnd, path) => {
  const index = leaf === '-' && allowEnd
    ? length
    : (/^(0|[1-9]\d*)$/.test(leaf) ? Number(leaf) : NaN);
  const max = allowEnd ? length : length - 1;
  if (!Number.isInteger(index) || index < 0 || index > max) {
    throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'array index out of range', { path });
  }
  return index;
};

const parentOf = (doc, parts, path) => {
  let parent = doc;
  for (const token of parts.slice(0, -1)) {
    if (Array.isArray(parent)) {
      parent = parent[arrayIndex(token, parent.length, false, path)];
    } else if (parent !== null && typeof parent === 'object' && hasOwn(parent, token)) {
      parent = parent[token];
    } else {
      throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'path does not exist', { path });
    }
  }
  if (parent === null || typeof parent !== 'object') {
    throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'path traverses a scalar', { path });
  }
  return parent;
};

const writeMember = (parent, key, value) => {
  Object.defineProperty(parent, key, { value, writable: true, enumerable: true, configurable: true });
};

/**
 * RFC 6902 subset: add, replace, remove. Returns a new document; the input is
 * never mutated. Any invalid path or op raises rather than silently skipping.
 * Paths address own members only, refuse prototype member names and require
 * canonical array indices, so a patch cannot reach an inherited prototype.
 */
export function applyJsonPatch(document, patch) {
  if (!Array.isArray(patch)) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'patch must be an array');
  let doc = clone(document);
  for (const op of patch) {
    if (op === null || typeof op !== 'object' || !['add', 'replace', 'remove'].includes(op.op)) {
      throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'unsupported patch op', { op: op?.op });
    }
    const parts = tokens(op.path);
    if (!parts || parts.length === 0) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'invalid path', { path: op.path });
    const leaf = parts.at(-1);
    const parent = parentOf(doc, parts, op.path);
    if (op.op === 'remove') {
      if (Array.isArray(parent)) {
        parent.splice(arrayIndex(leaf, parent.length, false, op.path), 1);
      } else {
        if (!hasOwn(parent, leaf)) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'path does not exist', { path: op.path });
        Reflect.deleteProperty(parent, leaf);
      }
      continue;
    }
    if (op.value === undefined) throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'add/replace needs a value', { path: op.path });
    if (Array.isArray(parent)) {
      if (op.op === 'add') {
        parent.splice(arrayIndex(leaf, parent.length, true, op.path), 0, clone(op.value));
      } else {
        parent[arrayIndex(leaf, parent.length, false, op.path)] = clone(op.value);
      }
    } else {
      if (op.op === 'replace' && !hasOwn(parent, leaf)) {
        throw new AguiError(AGUI_ERRORS.BAD_PATCH, 'replace target does not exist', { path: op.path });
      }
      writeMember(parent, leaf, clone(op.value));
    }
  }
  return doc;
}

/**
 * Build the event sequence for one run view:
 *   RUN_STARTED -> STATE_SNAPSHOT (exactly one) -> STATE_DELTA* ->
 *   TEXT_MESSAGE_CONTENT* -> CUSTOM on_interrupt? -> RUN_FINISHED?
 */
export function toEvents(run) {
  if (run === null || typeof run !== 'object' || typeof run.runId !== 'string') {
    throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'run needs a runId');
  }
  const events = [
    { type: 'RUN_STARTED', runId: run.runId },
    { type: 'STATE_SNAPSHOT', runId: run.runId, snapshot: clone(run.state ?? {}) },
  ];
  for (const delta of run.patches ?? []) {
    events.push({ type: 'STATE_DELTA', runId: run.runId, delta: clone(delta) });
  }
  for (const message of run.messages ?? []) {
    events.push({
      type: 'TEXT_MESSAGE_CONTENT',
      runId: run.runId,
      messageId: message.id ?? 'm-0',
      role: message.role ?? 'assistant',
      delta: message.content ?? '',
    });
  }
  if (run.interrupt) {
    events.push({
      type: 'CUSTOM',
      runId: run.runId,
      name: 'on_interrupt',
      value: clone(run.interrupt),
    });
  }
  if (run.finished) {
    events.push({ type: 'RUN_FINISHED', runId: run.runId, status: run.status ?? 'completed' });
  }
  return events;
}

/** Fold an event sequence back into a client-visible state. */
export function foldAgUiEvents(events) {
  if (!Array.isArray(events)) throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'events must be an array');
  const view = {
    runId: null,
    snapshot: null,
    messages: [],
    interrupt: null,
    finished: false,
    status: null,
    deltaCount: 0,
  };
  for (const event of events) {
    if (event === null || typeof event !== 'object' || !AGUI_EVENT_TYPES.includes(event.type)) {
      throw new AguiError(AGUI_ERRORS.UNKNOWN_EVENT, 'unknown event type', { type: event?.type });
    }
    switch (event.type) {
      case 'RUN_STARTED':
        view.runId = event.runId;
        break;
      case 'STATE_SNAPSHOT':
        if (view.snapshot !== null) throw new AguiError(AGUI_ERRORS.DUPLICATE_SNAPSHOT, 'snapshot arrived twice');
        view.snapshot = clone(event.snapshot);
        break;
      case 'STATE_DELTA':
        if (view.snapshot === null) throw new AguiError(AGUI_ERRORS.NO_SNAPSHOT, 'delta arrived before snapshot');
        view.snapshot = applyJsonPatch(view.snapshot, event.delta);
        view.deltaCount += 1;
        break;
      case 'TEXT_MESSAGE_CONTENT':
        view.messages.push({ messageId: event.messageId, role: event.role, content: event.delta });
        break;
      case 'CUSTOM':
        if (event.name === 'on_interrupt') view.interrupt = clone(event.value);
        break;
      case 'RUN_INTERRUPTED':
        view.interrupt = clone(event.value ?? event.question ?? null);
        break;
      case 'RUN_FINISHED':
        view.finished = true;
        view.status = event.status ?? 'completed';
        break;
    }
  }
  return view;
}
