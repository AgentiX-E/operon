// Validation helpers shared by the four entries.
//
// The entries talk to a host over the five-key envelope and read `results[0]`
// as the operation's payload. A response that does not match the documented
// shape is refused with E_PLAYGROUND_ENTRY rather than coerced: a client that
// guesses at a missing field turns a server contract bug into a mystery on the
// screen.

import { PLAYGROUND_ERRORS, fail } from '../errors.mjs';

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function firstResult(envelope, what) {
  const first = envelope.results[0];
  if (!isPlainObject(first)) fail(PLAYGROUND_ERRORS.ENTRY, `${what} returned no result object`, { what });
  return first;
}

export function requireString(value, what) {
  if (typeof value !== 'string' || value.length === 0) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be a non-empty string`, { what, value: value ?? null });
  }
  return value;
}

export function requireArray(value, what) {
  if (!Array.isArray(value)) fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be an array`, { what });
  return value;
}

export function requireInteger(value, what, { min = 0 } = {}) {
  if (!Number.isInteger(value) || value < min) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be an integer >= ${min}`, { what, value: value ?? null });
  }
  return value;
}

export function optionalString(value, what) {
  if (value !== undefined && value !== null && (typeof value !== 'string' || value.length === 0)) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be a non-empty string when present`, { what });
  }
  return value ?? null;
}
