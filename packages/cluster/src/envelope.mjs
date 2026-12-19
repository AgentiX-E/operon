// The five-key thin envelope. Exactly five keys: results, applied, degraded,
// checks, explain. An envelope that accepts arbitrary extra keys eventually
// carries anything, and no client can write a correct parser for it.

import { ClusterError, CLUSTER_ERRORS } from './errors.mjs';

export const ENVELOPE_KEYS = Object.freeze(['results', 'applied', 'degraded', 'checks', 'explain']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (message) => new ClusterError(CLUSTER_ERRORS.ENVELOPE_INVALID, message);

export function createEnvelope(input) {
  if (!isPlainObject(input)) throw fail('envelope must be an object');
  const keys = Object.keys(input);
  const missing = ENVELOPE_KEYS.filter((key) => !keys.includes(key));
  if (missing.length > 0) throw fail(`envelope is missing ${missing.join(', ')}`);
  const extra = keys.filter((key) => !ENVELOPE_KEYS.includes(key));
  if (extra.length > 0) throw fail(`envelope has unexpected ${extra.join(', ')}`);
  if (!Array.isArray(input.results)) throw fail('results must be an array');
  if (!Number.isInteger(input.applied) || input.applied < -1) throw fail('applied must be an integer >= -1');
  if (typeof input.degraded !== 'boolean') throw fail('degraded must be a boolean');
  if (!isPlainObject(input.checks)) throw fail('checks must be an object');
  if (!isPlainObject(input.explain)) throw fail('explain must be an object');
  return Object.freeze({
    results: Object.freeze([...input.results]),
    applied: input.applied,
    degraded: input.degraded,
    checks: Object.freeze({ ...input.checks }),
    explain: Object.freeze({ ...input.explain }),
  });
}

export function isEnvelope(value) {
  try {
    createEnvelope(value);
    return true;
  } catch {
    return false;
  }
}
