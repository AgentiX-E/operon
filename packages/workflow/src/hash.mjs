// Deterministic canonical JSON and SHA-256 digests.
//
// Key order is sorted so two structurally equal graphs always produce the same
// digest, independent of insertion order. Replay identity is a digest
// comparison, so the canonical form is part of the contract.

import { createHash } from 'node:crypto';

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export function hash(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
