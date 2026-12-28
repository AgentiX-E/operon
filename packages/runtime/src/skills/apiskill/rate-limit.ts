// Client-side request governor shared by the chat, tool-call and embedding
// clients.
//
// Provider endpoints such as Zhipu return HTTP 429 under load: that is a rate
// limit rather than an exhausted account. Retry/backoff alone still bursts the
// provider on the first attempt, so hosts can pass one governor to every client
// to pace requests proactively. The governor combines a sliding request window,
// a concurrency ceiling, and an additive-decrease cooldown: a 429 shrinks the
// effective window and parks all callers until the cooldown or Retry-After
// elapses. Time and sleep are injectable so the schedule is deterministic.

import { inputError, isObject } from './internal.js';

export const REQUEST_GOVERNOR_SCHEMA = 'operon.apiskill.request-governor/v1';

export const REQUEST_GOVERNOR_DEFAULTS = Object.freeze({
  maxRequests: 60,
  windowMs: 60000,
  maxConcurrent: 4,
  cooldownMs: 1000,
  maxCooldownMs: 60000,
  pollMs: 10,
});

export const REQUEST_GOVERNOR_MAX_PENALTY = 4;

export interface RequestGovernorOptions {
  maxRequests?: unknown;
  windowMs?: unknown;
  maxConcurrent?: unknown;
  cooldownMs?: unknown;
  maxCooldownMs?: unknown;
  pollMs?: unknown;
  now?: unknown;
  sleep?: unknown;
}

export interface RequestGovernorStats {
  readonly schema: string;
  readonly maxRequests: number;
  readonly effectiveMaxRequests: number;
  readonly windowMs: number;
  readonly maxConcurrent: number;
  readonly granted: number;
  readonly throttled: number;
  readonly waitedMs: number;
  readonly cooldownUntil: number;
  readonly active: number;
}

/** Minimal structural contract accepted by the model clients. */
export interface RequestLimiterLike {
  acquire(): Promise<() => void>;
  onRateLimit(retryAfterMs?: number | null): void;
}

export interface RequestGovernor extends RequestLimiterLike {
  readonly schema: string;
  stats(): RequestGovernorStats;
}

function integerOption(value: unknown, fallback: number, label: string, min: number, max: number): number {
  const candidate = value === undefined ? fallback : value;
  if (typeof candidate !== 'number' || !Number.isInteger(candidate) || candidate < min || candidate > max) {
    throw inputError(`${label} must be an integer between ${min} and ${max}`);
  }
  return candidate;
}

function clockOption(value: unknown, fallback: () => number, label: string): () => number {
  if (value === undefined) return fallback;
  if (typeof value !== 'function') throw inputError(`${label} must be a function`);
  return value as () => number;
}

function sleepOption(value: unknown, fallback: (ms: number) => Promise<void>, label: string): (ms: number) => unknown {
  if (value === undefined) return fallback;
  if (typeof value !== 'function') throw inputError(`${label} must be a function`);
  return value as (ms: number) => unknown;
}

/**
 * Build a request governor. All limits are integers in a bounded range; the
 * returned object exposes `acquire`, `onRateLimit` and `stats`.
 */
export function createRequestGovernor(options: RequestGovernorOptions = {}): RequestGovernor {
  if (!isObject(options)) throw inputError('createRequestGovernor needs an options object');
  const maxRequests = integerOption(options.maxRequests, REQUEST_GOVERNOR_DEFAULTS.maxRequests, 'maxRequests', 1, 1_000_000);
  const windowMs = integerOption(options.windowMs, REQUEST_GOVERNOR_DEFAULTS.windowMs, 'windowMs', 1, 3_600_000);
  const maxConcurrent = integerOption(
    options.maxConcurrent, REQUEST_GOVERNOR_DEFAULTS.maxConcurrent, 'maxConcurrent', 1, 1024,
  );
  const cooldownMs = integerOption(options.cooldownMs, REQUEST_GOVERNOR_DEFAULTS.cooldownMs, 'cooldownMs', 0, 600_000);
  const maxCooldownMs = integerOption(
    options.maxCooldownMs, Math.max(cooldownMs, REQUEST_GOVERNOR_DEFAULTS.maxCooldownMs), 'maxCooldownMs', 0, 3_600_000,
  );
  if (cooldownMs > maxCooldownMs) throw inputError('cooldownMs must not exceed maxCooldownMs');
  const pollMs = integerOption(options.pollMs, REQUEST_GOVERNOR_DEFAULTS.pollMs, 'pollMs', 1, 1000);
  const now = clockOption(options.now, Date.now, 'now');
  const sleep = sleepOption(
    options.sleep,
    (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); }),
    'sleep',
  );

  const timestamps: number[] = [];
  let active = 0;
  let granted = 0;
  let throttled = 0;
  let waitedMs = 0;
  let penalty = 0;
  let cooldownUntil = 0;

  function effectiveMax(): number {
    return Math.max(1, maxRequests >> penalty);
  }

  async function acquire(): Promise<() => void> {
    for (;;) {
      const current = now();
      while (timestamps.length > 0 && timestamps[0]! <= current - windowMs) timestamps.shift();
      let wait = 0;
      if (cooldownUntil > current) {
        wait = cooldownUntil - current;
      } else if (timestamps.length >= effectiveMax()) {
        wait = timestamps[0]! + windowMs - current;
      } else if (active >= maxConcurrent) {
        wait = pollMs;
      }
      if (wait > 0) {
        waitedMs += wait;
        await sleep(wait);
        continue;
      }
      timestamps.push(current);
      active += 1;
      granted += 1;
      let released = false;
      return (): void => {
        if (released) return;
        released = true;
        active -= 1;
      };
    }
  }

  function onRateLimit(retryAfterMs?: number | null): void {
    let cooldown: number;
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      cooldown = Math.min(maxCooldownMs, Math.max(cooldownMs, Math.ceil(retryAfterMs)));
    } else {
      cooldown = Math.min(maxCooldownMs, cooldownMs * (2 ** penalty));
    }
    penalty = Math.min(REQUEST_GOVERNOR_MAX_PENALTY, penalty + 1);
    cooldownUntil = Math.max(cooldownUntil, now() + cooldown);
    throttled += 1;
  }

  function stats(): RequestGovernorStats {
    const current = now();
    while (timestamps.length > 0 && timestamps[0]! <= current - windowMs) timestamps.shift();
    return Object.freeze({
      schema: REQUEST_GOVERNOR_SCHEMA,
      maxRequests,
      effectiveMaxRequests: effectiveMax(),
      windowMs,
      maxConcurrent,
      granted,
      throttled,
      waitedMs,
      cooldownUntil,
      active,
    });
  }

  return Object.freeze({ schema: REQUEST_GOVERNOR_SCHEMA, acquire, onRateLimit, stats });
}

/**
 * Validate the optional `rateLimiter` client option: `null` when absent and a
 * structural `{ acquire, onRateLimit }` object when provided.
 */
export function resolveRateLimiter(value: unknown): RequestLimiterLike | null {
  if (value === undefined) return null;
  if (!isObject(value) || typeof (value as { acquire?: unknown }).acquire !== 'function'
    || typeof (value as { onRateLimit?: unknown }).onRateLimit !== 'function') {
    throw inputError('rateLimiter must provide acquire and onRateLimit functions');
  }
  return value as unknown as RequestLimiterLike;
}
