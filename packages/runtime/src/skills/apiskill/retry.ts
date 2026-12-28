// Rate-limit-aware retry helpers shared by the API-skill HTTP clients.
//
// HTTP 429 is a rate limit, not an exhausted account: the client honours a
// numeric Retry-After header when one is present, otherwise backs off
// exponentially with bounded jitter and caps every delay at `maxDelayMs`.
// Keeping the arithmetic in one module means the chat, tool-call and embedding
// clients retry on the same schedule and expose the same counters.

import { inputError } from './internal.js';

export interface RetryPolicy {
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const RETRY_DEFAULTS = Object.freeze({
  maxRetries: 4,
  baseDelayMs: 250,
  maxDelayMs: 8000,
});

interface HeaderLike {
  get(name: string): unknown;
}

function isHeaderLike(value: unknown): value is HeaderLike {
  return isObject(value) && typeof (value as { get?: unknown }).get === 'function';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** Parse `Retry-After` seconds into milliseconds, capped at `maxDelayMs`. */
export function retryAfterMs(response: unknown, maxDelayMs: number): number | null {
  const headers = isObject(response) ? response.headers : null;
  const raw = isHeaderLike(headers) ? headers.get('retry-after') : null;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(maxDelayMs, Math.round(seconds * 1000));
}

/** Exponential backoff with equal jitter, capped at `policy.maxDelayMs`. */
export function backoffDelayMs(attempt: number, policy: RetryPolicy, random: () => number): number {
  const jitter = 0.5 + Math.max(0, Math.min(1, random()));
  return Math.min(policy.maxDelayMs, Math.round(policy.baseDelayMs * (2 ** attempt) * jitter));
}

/** Delay before the next attempt: Retry-After when valid, otherwise backoff. */
export function retryDelayMs(
  response: unknown,
  attempt: number,
  policy: RetryPolicy,
  random: () => number,
): number {
  const after = retryAfterMs(response, policy.maxDelayMs);
  return after === null ? backoffDelayMs(attempt, policy, random) : after;
}

/** Non-negative integer option validation shared by the clients. */
export function nonNegativeIntOption(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw inputError(`${label} must be a non-negative integer`);
  }
  return value;
}
