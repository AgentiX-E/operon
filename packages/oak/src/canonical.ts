// Canonical JSON, content digests and deep freezing.
//
// Two hosts must agree about a key order before they can agree about a digest.
// `canonicalJson` fixes the order by code point, refuses values that cannot be
// part of a stable identity (non-finite numbers, bigints, dates, cycles) and
// keeps the same bytes on every run, so a kernel id is a pure function of its
// parts. Nothing here reads a clock, a file or the environment.

import { createHash } from 'node:crypto';
import { OAK_ERRORS, fail } from './errors.js';

/** Code-point ordering, so two hosts never disagree about a key order. */
export function codePointCompare(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  const n = Math.min(left.length, right.length);
  for (let i = 0; i < n; i += 1) {
    const x = left[i]!.codePointAt(0)!;
    const y = right[i]!.codePointAt(0)!;
    if (x !== y) return x < y ? -1 : 1;
  }
  return left.length - right.length;
}

function renderCanonical(value: unknown, path: string, open: Set<object>): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value === true ? 'true' : 'false';
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) fail(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, `non-finite number at ${path}`, { path });
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (kind === 'string') return JSON.stringify(value);
  if (kind !== 'object') {
    fail(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, `${kind} at ${path} cannot enter a kernel digest`, { path });
  }
  if (value instanceof Date) {
    fail(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, `Date at ${path}; sign its explicit string form`, { path });
  }
  const record = value as Record<string, unknown>;
  if (open.has(record)) fail(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, `cycle at ${path}`, { path });
  open.add(record);
  try {
    if (Array.isArray(record)) {
      const parts = record.map((entry, index) => renderCanonical(entry, `${path}[${index}]`, open));
      return `[${parts.join(',')}]`;
    }
    const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort(codePointCompare);
    const entries = keys.map((k) => `${JSON.stringify(k)}:${renderCanonical(record[k], `${path}.${k}`, open)}`);
    return `{${entries.join(',')}}`;
  } finally {
    open.delete(record);
  }
}

export function canonicalJson(value: unknown): string {
  return renderCanonical(value, '$', new Set());
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function digestOf(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function deepFreeze<T>(value: T, seen: Set<object> = new Set()): T {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

/** A JSON value that has already been signed is verifiable by anyone holding the bytes. */
export function stableSortBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  return [...items].sort((a, b) => codePointCompare(keyOf(a), keyOf(b)));
}
