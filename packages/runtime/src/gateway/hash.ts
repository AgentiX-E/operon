// Stable JSON and digests for the gateway's projections.
//
// A digest is about content only: keys are sorted at every level, so two
// projections of the same state compare equal regardless of property order.

import { createHash } from 'node:crypto';

export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value ?? null);
    return encoded === undefined ? 'null' : encoded;
  }
  if (Array.isArray(value)) return `[${(value as unknown[]).map((item: unknown) => canonical(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

export function digestOf(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
}
