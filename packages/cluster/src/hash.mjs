import { createHash } from 'node:crypto';

// Canonical JSON: object keys sorted at every level, arrays in order, and
// primitives through JSON.stringify. Used for request digests so that key order
// in a client payload never looks like a different payload.

function canonicalize(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function canonical(value) {
  return canonicalize(value);
}

export function digestOf(value) {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}
