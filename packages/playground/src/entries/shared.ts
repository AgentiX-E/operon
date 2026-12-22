// Validation helpers shared by the four entries.
//
// The entries talk to a host over the five-key envelope and read `results[0]`
// as the operation's payload. A response that does not match the documented
// shape is refused with E_PLAYGROUND_ENTRY rather than coerced: a client that
// guesses at a missing field turns a server contract bug into a mystery on the
// screen.

import { PLAYGROUND_ERRORS, fail } from '../errors.js';
import { isInteger, isNonEmptyString, isPlainObject, isUnknownArray } from '../guards.js';
import type { Dict } from '../guards.js';
import type { OwnedEnvelope } from '../types.js';

export { isPlainObject };

export function firstResult(envelope: OwnedEnvelope, what: string): Dict {
  const first: unknown = envelope.results[0];
  if (!isPlainObject(first)) fail(PLAYGROUND_ERRORS.ENTRY, `${what} returned no result object`, { what });
  return first;
}

export function requireString(value: unknown, what: string): string {
  if (!isNonEmptyString(value)) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be a non-empty string`, { what, value: value ?? null });
  }
  return value;
}

export function requireArray(value: unknown, what: string): readonly unknown[] {
  if (!isUnknownArray(value)) fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be an array`, { what });
  return value;
}

export function requireInteger(value: unknown, what: string, options: { min?: number } = {}): number {
  const { min = 0 } = options;
  if (!isInteger(value) || value < min) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be an integer >= ${min}`, { what, value: value ?? null });
  }
  return value;
}

export function optionalString(value: unknown, what: string): string | null {
  if (value !== undefined && value !== null && (typeof value !== 'string' || value.length === 0)) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be a non-empty string when present`, { what });
  }
  return typeof value === 'string' ? value : null;
}
