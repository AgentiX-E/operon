// Deterministic canonical JSON and SHA-256 digests.
//
// Storage receipts compare digests, so the canonical form is part of the
// contract: key order is sorted at every level and two structurally equal
// payloads always produce the same digest.

import { createHash } from 'node:crypto';

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

export function hash(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
