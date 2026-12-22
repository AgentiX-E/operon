// RFC 6902 JSON Patch for the browser.
//
// The patch is applied to a copy and returned only when every operation
// succeeded; a failure leaves the caller's state untouched. That atomicity is
// the point: AG-UI's resynchronisation rule says a consumer that cannot apply
// a patch must not keep a half-applied one, and the only way to promise that
// is to never mutate the input.

import { PLAYGROUND_ERRORS, fail } from '../errors.js';
import { clone, isPlainObject, isUnknownArray } from '../guards.js';
import type { Dict } from '../guards.js';

export const PATCH_OPS = Object.freeze(['add', 'remove', 'replace', 'move', 'copy', 'test'] as const);

const hasOwn = (object: Dict, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);
// RFC 6901 allows any member name, but a patch path is untrusted input: naming
// a prototype member would let one patch rewrite the prototype of every object
// in the realm. Refuse those names outright rather than try to escape them.
const PROTOTYPE_TOKENS = new Set(['__proto__', 'prototype', 'constructor']);

function safeToken(token: string): string {
  if (PROTOTYPE_TOKENS.has(token)) {
    fail(PLAYGROUND_ERRORS.PATCH, 'a patch path may not name a prototype member', { token });
  }
  return token;
}

function writeMember(parent: Dict, key: string, value: unknown): void {
  Object.defineProperty(parent, key, { value, writable: true, enumerable: true, configurable: true });
}

function pointer(path: unknown): string[] {
  if (typeof path !== 'string') fail(PLAYGROUND_ERRORS.PATCH, 'a patch path is a string', { path: path ?? null });
  if (path === '') return [];
  if (!path.startsWith('/')) fail(PLAYGROUND_ERRORS.PATCH, 'a patch path starts with /', { path });
  return path.slice(1).split('/').map((token) => safeToken(token.replace(/~1/g, '/').replace(/~0/g, '~')));
}

function arrayIndex(token: string, length: number, options: { allowEnd: boolean }): number {
  const { allowEnd } = options;
  if (token === '-' && allowEnd) return length;
  if (!/^(0|[1-9]\d*)$/.test(token)) fail(PLAYGROUND_ERRORS.PATCH, 'not an array index', { token });
  const index = Number(token);
  const max = allowEnd ? length : length - 1;
  if (index > max) fail(PLAYGROUND_ERRORS.PATCH, 'array index out of range', { token, length });
  return index;
}

function parentOf(doc: unknown, tokens: readonly string[], path: string): Dict | unknown[] {
  let parent: unknown = doc;
  for (const token of tokens.slice(0, -1)) {
    if (isUnknownArray(parent)) {
      parent = parent[arrayIndex(token, parent.length, { allowEnd: false })];
    } else if (isPlainObject(parent) && hasOwn(parent, token)) {
      parent = parent[token];
    } else {
      fail(PLAYGROUND_ERRORS.PATCH, 'a patch path does not exist', { path });
    }
  }
  if (!isUnknownArray(parent) && !isPlainObject(parent)) {
    fail(PLAYGROUND_ERRORS.PATCH, 'a patch path traverses a scalar', { path });
  }
  return parent;
}

function readAt(doc: unknown, tokens: readonly string[], path: string): unknown {
  let value: unknown = doc;
  for (const token of tokens) {
    if (isUnknownArray(value)) {
      value = value[arrayIndex(token, value.length, { allowEnd: false })];
    } else if (isPlainObject(value) && hasOwn(value, token)) {
      value = value[token];
    } else {
      fail(PLAYGROUND_ERRORS.PATCH, 'a patch path does not exist', { path });
    }
  }
  return value;
}

function addAt(doc: unknown, tokens: readonly string[], value: unknown, path: string): unknown {
  if (tokens.length === 0) return clone(value);
  const parent = parentOf(doc, tokens, path);
  const leaf = tokens.at(-1)!;
  if (isUnknownArray(parent)) parent.splice(arrayIndex(leaf, parent.length, { allowEnd: true }), 0, clone(value));
  else writeMember(parent, leaf, clone(value));
  return doc;
}

function removeAt(doc: unknown, tokens: readonly string[], path: string): unknown {
  if (tokens.length === 0) fail(PLAYGROUND_ERRORS.PATCH, 'the root document cannot be removed', { path });
  const parent = parentOf(doc, tokens, path);
  const leaf = tokens.at(-1)!;
  if (isUnknownArray(parent)) return parent.splice(arrayIndex(leaf, parent.length, { allowEnd: false }), 1)[0];
  if (!hasOwn(parent, leaf)) fail(PLAYGROUND_ERRORS.PATCH, 'a patch path does not exist', { path });
  const removed = parent[leaf];
  Reflect.deleteProperty(parent, leaf);
  return removed;
}

function replaceAt(doc: unknown, tokens: readonly string[], value: unknown, path: string): unknown {
  if (tokens.length === 0) return clone(value);
  const parent = parentOf(doc, tokens, path);
  const leaf = tokens.at(-1)!;
  if (isUnknownArray(parent)) parent[arrayIndex(leaf, parent.length, { allowEnd: false })] = clone(value);
  else if (hasOwn(parent, leaf)) writeMember(parent, leaf, clone(value));
  else fail(PLAYGROUND_ERRORS.PATCH, 'replace needs an existing member', { path });
  return doc;
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (isUnknownArray(a) || isUnknownArray(b)) {
    return isUnknownArray(a) && isUnknownArray(b) && a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => hasOwn(b, k) && sameJson(a[k], b[k]));
  }
  return false;
}

/** Apply an RFC 6902 patch atomically; the input document is never mutated. */
export function applyPatch(document: unknown, patch: unknown): unknown {
  if (!isUnknownArray(patch)) fail(PLAYGROUND_ERRORS.PATCH, 'a patch is an array of operations');
  let doc: unknown = clone(document);
  for (const op of patch) {
    if (!isPlainObject(op) || typeof op.op !== 'string' || !(PATCH_OPS as readonly string[]).includes(op.op)) {
      fail(PLAYGROUND_ERRORS.PATCH, 'unsupported patch operation', { op: isPlainObject(op) ? op.op : null });
    }
    const rawPath = op.path;
    const tokens = pointer(rawPath);
    const path = rawPath as string;
    if ((op.op === 'add' || op.op === 'replace') && op.value === undefined) {
      fail(PLAYGROUND_ERRORS.PATCH, `${op.op} needs a value`, { path });
    }
    if (op.op === 'add') {
      doc = addAt(doc, tokens, op.value, path);
    } else if (op.op === 'remove') {
      removeAt(doc, tokens, path);
    } else if (op.op === 'replace') {
      doc = replaceAt(doc, tokens, op.value, path);
    } else if (op.op === 'move') {
      if (op.from === undefined) fail(PLAYGROUND_ERRORS.PATCH, 'move needs a from path', { path });
      const fromTokens = pointer(op.from);
      const from = op.from as string;
      if (from === path || path.startsWith(`${from}/`)) {
        fail(PLAYGROUND_ERRORS.PATCH, 'a value cannot be moved into itself', { from, path });
      }
      const value = removeAt(doc, fromTokens, from);
      doc = addAt(doc, tokens, value, path);
    } else if (op.op === 'copy') {
      if (op.from === undefined) fail(PLAYGROUND_ERRORS.PATCH, 'copy needs a from path', { path });
      const from = op.from as string;
      const value = readAt(doc, pointer(op.from), from);
      doc = addAt(doc, tokens, value, path);
    } else {
      if (op.value === undefined) fail(PLAYGROUND_ERRORS.PATCH, 'test needs a value', { path });
      if (!sameJson(readAt(doc, tokens, path), op.value)) {
        fail(PLAYGROUND_ERRORS.PATCH, 'test operation did not match', { path });
      }
    }
  }
  return doc;
}
