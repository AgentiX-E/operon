// The five-key thin envelope. Exactly five keys: results, applied, degraded,
// checks, explain. An envelope that accepts arbitrary extra keys eventually
// carries anything, and no client can write a correct parser for it.

import { ClusterError, CLUSTER_ERRORS } from './errors.js';
import type { Envelope } from './types.js';

export const ENVELOPE_KEYS = Object.freeze(['results', 'applied', 'degraded', 'checks', 'explain']);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (message: string): ClusterError => new ClusterError(CLUSTER_ERRORS.ENVELOPE_INVALID, message);

export function createEnvelope<T = unknown>(input: unknown): Envelope<T> {
  if (!isPlainObject(input)) throw fail('envelope must be an object');
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  const missing = ENVELOPE_KEYS.filter((key) => !keys.includes(key));
  if (missing.length > 0) throw fail(`envelope is missing ${missing.join(', ')}`);
  const extra = keys.filter((key) => !ENVELOPE_KEYS.includes(key));
  if (extra.length > 0) throw fail(`envelope has unexpected ${extra.join(', ')}`);
  if (!Array.isArray(record.results)) throw fail('results must be an array');
  if (!Number.isInteger(record.applied) || (record.applied as number) < -1) throw fail('applied must be an integer >= -1');
  if (typeof record.degraded !== 'boolean') throw fail('degraded must be a boolean');
  if (!isPlainObject(record.checks)) throw fail('checks must be an object');
  if (!isPlainObject(record.explain)) throw fail('explain must be an object');
  return Object.freeze({
    results: Object.freeze([...record.results]) as readonly T[],
    applied: record.applied as number,
    degraded: record.degraded,
    checks: Object.freeze({ ...record.checks }),
    explain: Object.freeze({ ...record.explain }),
  });
}

export function isEnvelope(value: unknown): boolean {
  try {
    createEnvelope(value);
    return true;
  } catch {
    return false;
  }
}
