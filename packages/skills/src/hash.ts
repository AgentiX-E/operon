// Deterministic canonical JSON and SHA-256 digests shared by the agent
// contracts. Key order is sorted so two structurally equal objects always
// produce the same digest, independent of insertion order.

import { createHash } from 'node:crypto';

export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`).join(',')}}`;
}

export function hashCanonicalJson(canonicalJson: string): string {
  return createHash('sha256').update(canonicalJson).digest('hex');
}

export function hash(value: unknown): string {
  return hashCanonicalJson(canonical(value));
}
