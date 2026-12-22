// Deterministic canonical JSON and SHA-256 digests shared by the agent
// contracts. Key order is sorted so two structurally equal objects always
// produce the same digest, independent of insertion order.

import { createHash } from 'node:crypto';

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export function hashCanonicalJson(canonicalJson) {
  return createHash('sha256').update(canonicalJson).digest('hex');
}

export function hash(value) {
  return hashCanonicalJson(canonical(value));
}

