// Per-host politeness for outbound fetches.
//
// Rate-limited origins (Wikimedia's API policy is the canonical example) ask
// clients to stay well under their request rate and to honour `Retry-After`
// instead of hammering the same host from one address. The pacer keeps one
// next-allowed timestamp per host, spaces consecutive requests by a minimum
// interval, and arms a per-host cooldown on 429/503 responses so every later
// request to that host waits until the cooldown expires instead of failing
// again. Callers supply the clock and sleep function, so tests are exact.

export const HOST_POLITENESS_DEFAULTS = Object.freeze({
  minIntervalMs: 250,
  cooldownMs: 5000,
  maxCooldownMs: 60000,
});

/** HTTP statuses that mean the origin is asking clients to slow down. */
export const HOST_COOLDOWN_STATUSES: readonly number[] = Object.freeze([429, 503]);

export interface HostPolitenessOptions {
  /** Minimum spacing between two request starts to the same host. */
  minIntervalMs?: number;
  /** Default cooldown after a rate-limit response without a usable Retry-After. */
  cooldownMs?: number;
  /** Upper bound applied to any cooldown, including Retry-After advice. */
  maxCooldownMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface HostPolitenessResponse {
  status: number | null;
  /** Retry-After advice already converted to milliseconds, when available. */
  retryAfterMs?: number | null;
}

export interface HostPolitenessStats {
  waits: number;
  waitedMs: number;
  cooldowns: number;
  cooldownWaits: number;
  hosts: number;
}

export interface HostPoliteness {
  /** Wait until the host may be contacted again; returns the waited milliseconds. */
  wait(host: string): Promise<number>;
  /** Record a response; returns true when a new or longer cooldown was armed. */
  report(host: string, response: HostPolitenessResponse): boolean;
  /** Milliseconds until the host's active cooldown ends (0 when none). */
  cooldownRemaining(host: string): number;
  stats(): HostPolitenessStats;
}

function optionInteger(record: Record<string, unknown>, name: string, fallback: number, max: number): number {
  const value = record[name] === undefined ? fallback : record[name];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    throw new TypeError(`host politeness ${name} must be an integer between 0 and ${max}`);
  }
  return value;
}

function normalizeHost(host: unknown): string {
  if (typeof host !== 'string' || host.trim() === '') {
    throw new TypeError('host politeness host must be a non-empty string');
  }
  return host.trim().toLowerCase();
}

export function createHostPoliteness(rawOptions: unknown = {}): HostPoliteness {
  if (rawOptions === null || typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
    throw new TypeError('createHostPoliteness needs an options object');
  }
  const options = rawOptions as Record<string, unknown>;
  const minIntervalMs = optionInteger(options, 'minIntervalMs', HOST_POLITENESS_DEFAULTS.minIntervalMs, 600000);
  const cooldownMs = optionInteger(options, 'cooldownMs', HOST_POLITENESS_DEFAULTS.cooldownMs, 3600000);
  const maxCooldownMs = optionInteger(options, 'maxCooldownMs', HOST_POLITENESS_DEFAULTS.maxCooldownMs, 3600000);
  if (maxCooldownMs < cooldownMs) {
    throw new TypeError('host politeness maxCooldownMs must not be less than cooldownMs');
  }
  const now = options.now === undefined ? Date.now : options.now;
  if (typeof now !== 'function') throw new TypeError('host politeness now must be a function');
  const sleep = options.sleep === undefined
    ? (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); })
    : options.sleep;
  if (typeof sleep !== 'function') throw new TypeError('host politeness sleep must be a function');

  const nextAllowedAt = new Map<string, number>();
  const cooldownUntil = new Map<string, number>();
  const seenHosts = new Set<string>();
  const counters = { waits: 0, waitedMs: 0, cooldownWaits: 0 };
  let cooldowns = 0;

  function rememberHost(key: string): void {
    seenHosts.add(key);
  }

  return {
    async wait(host: string): Promise<number> {
      const key = normalizeHost(host);
      rememberHost(key);
      const current = (now as () => number)();
      const spacingUntil = nextAllowedAt.get(key) ?? 0;
      const cooldownEnd = cooldownUntil.get(key) ?? 0;
      const allowedAt = Math.max(spacingUntil, cooldownEnd);
      const delay = Math.max(0, allowedAt - current);
      if (delay > 0) {
        counters.waits += 1;
        counters.waitedMs += delay;
        if (cooldownEnd > spacingUntil) counters.cooldownWaits += 1;
        await (sleep as (ms: number) => Promise<void>)(delay);
      }
      const start = Math.max((now as () => number)(), allowedAt);
      nextAllowedAt.set(key, start + minIntervalMs);
      return delay;
    },
    report(host: string, response: HostPolitenessResponse): boolean {
      const key = normalizeHost(host);
      rememberHost(key);
      if (!HOST_COOLDOWN_STATUSES.includes(response.status as number)) return false;
      const advised = typeof response.retryAfterMs === 'number'
        && Number.isFinite(response.retryAfterMs) && response.retryAfterMs > 0
        ? response.retryAfterMs
        : 0;
      const duration = Math.min(maxCooldownMs, Math.max(cooldownMs, advised));
      const until = (now as () => number)() + duration;
      const existing = cooldownUntil.get(key) ?? 0;
      if (until <= existing) return false;
      cooldownUntil.set(key, until);
      cooldowns += 1;
      return true;
    },
    cooldownRemaining(host: string): number {
      const key = normalizeHost(host);
      return Math.max(0, (cooldownUntil.get(key) ?? 0) - (now as () => number)());
    },
    stats(): HostPolitenessStats {
      return {
        waits: counters.waits,
        waitedMs: counters.waitedMs,
        cooldowns,
        cooldownWaits: counters.cooldownWaits,
        hosts: seenHosts.size,
      };
    },
  };
}
