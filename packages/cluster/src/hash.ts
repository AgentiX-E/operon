import { createHash } from 'node:crypto';

// Canonical JSON: object keys sorted at every level, arrays in order, and
// primitives through JSON.stringify. Used for request digests so that key order
// in a client payload never looks like a different payload.

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(',')}}`;
  }
  return String(JSON.stringify(value));
}

export function canonical(value: unknown): string {
  return canonicalize(value);
}

export function digestOf(value: unknown): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}
