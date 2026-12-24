// Managed archival writer for the BFCL v4 `memory_vector` backend.
//
// The upstream `VectorStore` stores fixed entries of at most 2000 code points
// and caps a store at 50 entries. Asking a model to count characters and
// decide when to split/append is fragile: measured runs showed the model
// opening new entries early (wasting capacity) or overshooting the entry
// limit (hundreds of rejected updates). This module keeps the model's job to
// one verbatim write per user message (`archival_memory_add`) and lets the
// host pack the text deterministically:
//
// - text is appended to the running entry (the highest-id archival entry,
//   resumed from the snapshot a new conversation starts with) with a single
//   newline separator while it fits in the entry limit;
// - when it does not fit, the running entry is filled to the limit at a word
//   boundary with an updated prefix and the exact remaining suffix starts the
//   next entry (split again if the suffix alone exceeds the limit);
// - no word is dropped, repeated or reordered; only the single separator at
//   a split point is replaced by the entry boundary;
// - `archival_memory_update`, `archival_memory_remove` and
//   `archival_memory_clear` still reach the store and keep the running-entry
//   cursor consistent when they touch it;
// - store errors (for example the 50-entry ceiling) are returned verbatim in
//   the upstream JSON shape.

import { parseBfclCallString } from './bfcl-call-string.js';
import { isObject } from './internal.js';
import { PyFloat, resultString } from './py-runtime.js';
import type { ParsedBfclCall } from '../types.js';

export const BFCL_MANAGED_ARCHIVAL_ENTRY_LIMIT = 2000;
export const BFCL_MANAGED_ARCHIVAL_MIN_SPLIT_ROOM = 16;

/** The subset of `MemoryAPI_vector` the managed writer drives. */
export interface BfclManagedArchivalStore {
  archival_memory_add(text: unknown): Promise<Record<string, unknown>>;
  archival_memory_update(vecId: unknown, newText: unknown): Promise<Record<string, string>>;
  archival_memory_remove(vecId: unknown): Record<string, string>;
  archival_memory_clear(): Record<string, string>;
}

export interface BfclManagedArchivalPackerOptions {
  store: BfclManagedArchivalStore;
  /** Snapshot entries (`[id, text]`), used to resume the highest-id entry. */
  entries?: ReadonlyArray<readonly [number, string]>;
  entryLimit?: number;
}

export interface BfclManagedArchivalPacker {
  /** Handle one model call string; `null` means "not intercepted". */
  handle(callString: unknown): Promise<string | null>;
  /** Current running-entry id and its code-point length. */
  active(): { id: number | null; length: number };
}

const hasOwn = (object: object, key: PropertyKey): boolean => (
  Object.prototype.hasOwnProperty.call(object, key)
);

function codePoints(text: string): string[] {
  return [...text];
}

/** Python dict-key equivalence for model-supplied ids (`1.0` and `True` mean `1`). */
function modelId(value: unknown): number | null {
  if (typeof value === 'boolean') return Number(value);
  const numeric = value instanceof PyFloat ? value.value : value;
  if (typeof numeric === 'number' && Number.isInteger(numeric)) return numeric;
  return null;
}

/** The store only ever returns an integer id from `add`. */
function createdId(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function isErrorOutcome(outcome: unknown): boolean {
  return isObject(outcome) && typeof outcome.error === 'string';
}

/**
 * Split `text` into a head of at most `room` code points and the remaining
 * tail. The head ends at the last whitespace inside the budget when one
 * exists past the first code point; that single whitespace is the separator
 * dropped at the entry boundary.
 */
export function splitBfclArchivalText(text: string, room: number): { head: string; tail: string } {
  const points = codePoints(text);
  if (points.length <= room) return { head: text, tail: '' };
  if (room <= 0) return { head: '', tail: text };
  let cut = -1;
  for (let at = room - 1; at >= 1; at -= 1) {
    const ch = points[at]!;
    if (ch === ' ' || ch === '\n' || ch === '\t') {
      cut = at;
      break;
    }
  }
  if (cut === -1) {
    return { head: points.slice(0, room).join(''), tail: points.slice(room).join('') };
  }
  return { head: points.slice(0, cut).join(''), tail: points.slice(cut + 1).join('') };
}

function singleArgument(call: ParsedBfclCall, name: string): { ok: boolean; value: unknown } {
  if (call.positional.length === 1 && Object.keys(call.keywords).length === 0) {
    return { ok: true, value: call.positional[0] };
  }
  if (call.positional.length === 0 && Object.keys(call.keywords).length === 1
    && hasOwn(call.keywords, name)) {
    return { ok: true, value: call.keywords[name] };
  }
  return { ok: false, value: undefined };
}

function updateArguments(call: ParsedBfclCall): { ok: boolean; vecId: unknown; newText: unknown } {
  const positional = call.positional;
  const keywords = call.keywords;
  const keys = Object.keys(keywords);
  if (positional.length === 2 && keys.length === 0) {
    return { ok: true, vecId: positional[0], newText: positional[1] };
  }
  if (positional.length === 1 && keys.length === 1 && keys[0] === 'new_text') {
    return { ok: true, vecId: positional[0], newText: keywords.new_text };
  }
  if (positional.length === 0 && keys.length === 2) {
    const rawId = keywords.vec_id;
    const rawText = keywords.new_text;
    if (hasOwn(keywords, 'vec_id') && hasOwn(keywords, 'new_text')) {
      return { ok: true, vecId: rawId, newText: rawText };
    }
  }
  return { ok: false, vecId: undefined, newText: undefined };
}

export function createBfclManagedArchivalPacker(
  options: BfclManagedArchivalPackerOptions,
): BfclManagedArchivalPacker {
  if (!isObject(options) || !isObject(options.store)) {
    throw new TypeError('createBfclManagedArchivalPacker needs a store object');
  }
  const store = options.store;
  for (const method of [
    'archival_memory_add', 'archival_memory_update',
    'archival_memory_remove', 'archival_memory_clear',
  ] as const) {
    if (typeof store[method] !== 'function') {
      throw new TypeError(`managed archival store is missing ${method}`);
    }
  }
  const entryLimit = options.entryLimit === undefined
    ? BFCL_MANAGED_ARCHIVAL_ENTRY_LIMIT : options.entryLimit;
  if (!Number.isInteger(entryLimit) || entryLimit < 2) {
    throw new TypeError('entryLimit must be an integer >= 2');
  }
  let activeId: number | null = null;
  let activeText = '';
  const entries = options.entries ?? [];
  if (entries.length > 0) {
    let latest: readonly [number, string] = entries[0]!;
    for (const entry of entries) {
      if (entry[0] >= latest[0]) latest = entry;
    }
    activeId = latest[0];
    activeText = latest[1];
  }

  const appendChunks = async (text: string): Promise<string> => {
    let rest = text;
    for (;;) {
      const points = codePoints(rest);
      let chunk = rest;
      let tail = '';
      if (points.length > entryLimit) {
        const split = splitBfclArchivalText(rest, entryLimit);
        chunk = split.head;
        tail = split.tail;
      }
      const outcome = await store.archival_memory_add(chunk);
      if (isErrorOutcome(outcome)) return resultString(outcome);
      const id = createdId(outcome.id);
      activeId = id;
      activeText = chunk;
      if (tail === '') return resultString({ id: activeId });
      rest = tail;
    }
  };

  const handleAdd = async (text: string): Promise<string> => {
    if (activeId !== null) {
      const activeLength = codePoints(activeText).length;
      const length = pointsLength(text);
      const candidateLength = activeLength === 0 ? length : activeLength + 1 + length;
      if (candidateLength <= entryLimit) {
        const candidate = activeLength === 0 ? text : `${activeText}\n${text}`;
        const outcome = await store.archival_memory_update(activeId, candidate);
        if (isErrorOutcome(outcome)) return resultString(outcome);
        activeText = candidate;
        return resultString({ id: activeId });
      }
      const room = entryLimit - activeLength - 1;
      if (room >= BFCL_MANAGED_ARCHIVAL_MIN_SPLIT_ROOM) {
        const split = splitBfclArchivalText(text, room);
        const candidate = `${activeText}\n${split.head}`;
        const outcome = await store.archival_memory_update(activeId, candidate);
        if (isErrorOutcome(outcome)) return resultString(outcome);
        activeText = candidate;
        return appendChunks(split.tail);
      }
    }
    return appendChunks(text);
  };

  const handleUpdate = async (vecId: unknown, newText: string): Promise<string> => {
    const outcome = await store.archival_memory_update(vecId, newText);
    if (activeId !== null && modelId(vecId) === activeId && !isErrorOutcome(outcome)) {
      activeText = newText;
    }
    return resultString(outcome);
  };

  const handleRemove = (vecId: unknown): string => {
    const outcome = store.archival_memory_remove(vecId);
    if (activeId !== null && modelId(vecId) === activeId && !isErrorOutcome(outcome)) {
      activeId = null;
      activeText = '';
    }
    return resultString(outcome);
  };

  const handleClear = (): string => {
    activeId = null;
    activeText = '';
    return resultString(store.archival_memory_clear());
  };

  return {
    async handle(callString: unknown): Promise<string | null> {
      let call: ParsedBfclCall;
      try {
        call = parseBfclCallString(callString);
      } catch {
        return null;
      }
      if (call.name === 'archival_memory_add') {
        const arg = singleArgument(call, 'text');
        if (!arg.ok || typeof arg.value !== 'string') return null;
        return handleAdd(arg.value);
      }
      if (call.name === 'archival_memory_update') {
        const args = updateArguments(call);
        if (!args.ok || typeof args.newText !== 'string') return null;
        return handleUpdate(args.vecId, args.newText);
      }
      if (call.name === 'archival_memory_remove') {
        const arg = singleArgument(call, 'vec_id');
        if (!arg.ok) return null;
        return handleRemove(arg.value);
      }
      if (call.name === 'archival_memory_clear') {
        if (call.positional.length !== 0 || Object.keys(call.keywords).length !== 0) return null;
        return handleClear();
      }
      return null;
    },
    active(): { id: number | null; length: number } {
      return { id: activeId, length: codePoints(activeText).length };
    },
  };
}

function pointsLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}
