// Deterministic canonical JSON and SHA-256 digests.
//
// Storage receipts compare digests, so the canonical form is part of the
// contract: key order is sorted at every level and two structurally equal
// payloads always produce the same digest.

import { createHash } from 'node:crypto';

export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) as string;
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return `[${items.map((item) => canonical(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

export function hash(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
