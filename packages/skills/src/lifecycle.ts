// Library lifecycle: when to distil on a batch schedule and when refinement
// has enough evidence to be worth running. Both triggers are deterministic
// functions of caller-supplied ticks and counters; neither reads a clock.

export const LIFECYCLE_DEFAULTS = Object.freeze({
  trigger: Object.freeze({ minNewTraces: 40, everyMs: 24 * 60 * 60 * 1000 }),
  window: Object.freeze({ startMinute: 2 * 60, endMinute: 4 * 60 }),
  batch: Object.freeze({ maxTraces: 500 }),
  admission: Object.freeze({ minSteps: 3, requireSuccess: true }),
  refine: Object.freeze({ minSamples: 20, failureRate: 0.2, cooldownMs: 60 * 60 * 1000 }),
});

interface TriggerConfig {
  minNewTraces: number;
  everyMs: number;
}

interface WindowConfig {
  startMinute: number;
  endMinute: number;
}

interface BatchConfig {
  maxTraces: number;
}

interface AdmissionConfig {
  minSteps: number;
  requireSuccess: boolean;
}

interface RefineConfig {
  minSamples: number;
  failureRate: number;
  cooldownMs: number;
}

interface LifecycleConfig {
  trigger: TriggerConfig;
  window: WindowConfig;
  batch: BatchConfig;
  admission: AdmissionConfig;
  refine: RefineConfig;
}

interface LifecycleConfigInput {
  trigger?: Partial<TriggerConfig>;
  window?: Partial<WindowConfig>;
  batch?: Partial<BatchConfig>;
  admission?: Partial<AdmissionConfig>;
  refine?: Partial<RefineConfig>;
}

interface ConfigError {
  path: string;
  message: string;
}

interface TraceLike {
  steps?: unknown;
  satisfied?: boolean;
  [key: string]: unknown;
}

interface RejectedTrace {
  index: number;
  reason: string;
}

interface AdmissionOptions {
  minSteps?: number;
  requireSuccess?: boolean;
}

interface DistillOptions<T extends TraceLike> {
  traces?: readonly T[];
  watermark?: number;
  lastRunAt?: number | null;
  now?: number;
  minuteOfDay?: number | null;
  manual?: boolean;
  config?: LifecycleConfigInput;
}

interface DistillBadConfig {
  due: false;
  reason: 'bad-config';
  errors: ConfigError[];
}

interface DistillEmpty {
  due: false;
  reason: 'no-new-traces';
  newCount: number;
}

interface DistillNotDue {
  due: false;
  reason: 'below-threshold' | 'outside-window';
  newCount: number;
}

interface DistillNothingAdmissible {
  due: false;
  reason: 'nothing-admissible';
  newCount: number;
  rejected: RejectedTrace[];
}

interface DistillReady<T> {
  due: true;
  reason: 'manual' | 'min-new-traces' | 'interval';
  newCount: number;
  batch: T[];
  rejected: RejectedTrace[];
  nextWatermark: number;
}

type DistillResult<T> =
  | DistillBadConfig
  | DistillEmpty
  | DistillNotDue
  | DistillNothingAdmissible
  | DistillReady<T>;

interface RefineStats {
  samples?: number;
  failures?: number;
}

interface RefineSignalOptions {
  skill?: unknown;
  stats?: RefineStats | null;
  now?: number;
  manual?: boolean;
  toolSurfaceChanged?: boolean;
  lastRefineAt?: number | null;
  config?: LifecycleConfigInput;
}

type RefineSignalResult =
  | { due: false; reason: 'bad-config'; errors: ConfigError[] }
  | {
    due: boolean;
    reason: 'manual' | 'tool-surface-changed' | 'no-skill' | 'insufficient-samples'
      | 'low-failure-rate' | 'cooldown' | 'failure-rate';
    failureRate: number | null;
  };

export function resolveLifecycleConfig(config: LifecycleConfigInput = {}): {
  config: LifecycleConfig;
  errors: ConfigError[];
} {
  const errors: ConfigError[] = [];
  const merged: LifecycleConfig = {
    trigger: { ...LIFECYCLE_DEFAULTS.trigger, ...(config.trigger ?? {}) },
    window: { ...LIFECYCLE_DEFAULTS.window, ...(config.window ?? {}) },
    batch: { ...LIFECYCLE_DEFAULTS.batch, ...(config.batch ?? {}) },
    admission: { ...LIFECYCLE_DEFAULTS.admission, ...(config.admission ?? {}) },
    refine: { ...LIFECYCLE_DEFAULTS.refine, ...(config.refine ?? {}) },
  };
  const numericChecks: Array<[string, number]> = [
    ['trigger.minNewTraces', merged.trigger.minNewTraces],
    ['trigger.everyMs', merged.trigger.everyMs],
    ['batch.maxTraces', merged.batch.maxTraces],
    ['refine.minSamples', merged.refine.minSamples],
    ['refine.cooldownMs', merged.refine.cooldownMs],
  ];
  for (const [path, value] of numericChecks) {
    if (!(Number.isFinite(value) && value > 0)) errors.push({ path, message: 'must be a positive number' });
  }
  if (!(merged.refine.failureRate >= 0 && merged.refine.failureRate <= 1)) {
    errors.push({ path: 'refine.failureRate', message: 'must be in [0, 1]' });
  }
  const { startMinute, endMinute } = merged.window;
  if (!(Number.isInteger(startMinute) && Number.isInteger(endMinute)
    && startMinute >= 0 && endMinute <= 1440 && startMinute < endMinute)) {
    errors.push({ path: 'window', message: 'needs 0 <= startMinute < endMinute <= 1440' });
  }
  return { config: merged, errors };
}

/** Filter raw traces into an admissible distill batch. */
export function admitTraces<T extends TraceLike>(
  traces: readonly T[],
  admission: AdmissionOptions = LIFECYCLE_DEFAULTS.admission,
): { admitted: T[]; rejected: RejectedTrace[] } {
  const admitted: T[] = [];
  const rejected: RejectedTrace[] = [];
  traces.forEach((trace, index) => {
    const steps = Array.isArray(trace?.steps) ? trace.steps : [];
    if (steps.length < (admission.minSteps ?? 0)) {
      rejected.push({ index, reason: 'too-short' });
    } else if (admission.requireSuccess && trace.satisfied !== true) {
      rejected.push({ index, reason: 'unsatisfied' });
    } else {
      admitted.push(trace);
    }
  });
  return { admitted, rejected };
}

/**
 * Decide whether a distillation batch is due.
 * Either the new-trace threshold, the elapsed interval, or a manual call makes
 * it due -- but never with zero new traces, because an empty batch is work
 * with nothing to show for it.
 */
export function dueDistill<T extends TraceLike>({
  traces = [],
  watermark = 0,
  lastRunAt = null,
  now = 0,
  minuteOfDay = null,
  manual = false,
  config = {},
}: DistillOptions<T> = {}): DistillResult<T> {
  const resolved = resolveLifecycleConfig(config);
  if (resolved.errors.length > 0) return { due: false, reason: 'bad-config', errors: resolved.errors };
  const { trigger, window, batch, admission } = resolved.config;
  const fresh = traces.slice(watermark);
  if (fresh.length === 0) return { due: false, reason: 'no-new-traces', newCount: 0 };
  const countReached = fresh.length >= trigger.minNewTraces;
  const intervalReached = lastRunAt !== null && now - lastRunAt >= trigger.everyMs;
  if (!manual && !countReached && !intervalReached) {
    return { due: false, reason: 'below-threshold', newCount: fresh.length };
  }
  if (!manual && minuteOfDay !== null && (minuteOfDay < window.startMinute || minuteOfDay >= window.endMinute)) {
    return { due: false, reason: 'outside-window', newCount: fresh.length };
  }
  const slice = fresh.slice(0, batch.maxTraces);
  const { admitted, rejected } = admitTraces(slice, admission);
  if (admitted.length === 0) {
    return { due: false, reason: 'nothing-admissible', newCount: fresh.length, rejected };
  }
  return {
    due: true,
    reason: manual ? 'manual' : (countReached ? 'min-new-traces' : 'interval'),
    newCount: fresh.length,
    batch: admitted,
    rejected,
    nextWatermark: watermark + slice.length,
  };
}

/**
 * Decide whether refinement has headroom worth spending rollouts on.
 * Manual and tool-surface changes bypass the evidence thresholds; everything
 * else needs enough samples, a high enough failure rate, and no cooldown.
 */
export function refineSignal({
  skill = null,
  stats = null,
  now = 0,
  manual = false,
  toolSurfaceChanged = false,
  lastRefineAt = null,
  config = {},
}: RefineSignalOptions = {}): RefineSignalResult {
  const resolved = resolveLifecycleConfig(config);
  if (resolved.errors.length > 0) return { due: false, reason: 'bad-config', errors: resolved.errors };
  const { refine } = resolved.config;
  if (manual) return { due: true, reason: 'manual', failureRate: null };
  if (toolSurfaceChanged) return { due: true, reason: 'tool-surface-changed', failureRate: null };
  if (skill === null) return { due: false, reason: 'no-skill', failureRate: null };
  const samples = stats?.samples ?? 0;
  const failures = stats?.failures ?? 0;
  if (samples < refine.minSamples) return { due: false, reason: 'insufficient-samples', failureRate: null };
  const failureRate = failures / samples;
  if (failureRate < refine.failureRate) return { due: false, reason: 'low-failure-rate', failureRate };
  if (lastRefineAt !== null && now - lastRefineAt < refine.cooldownMs) {
    return { due: false, reason: 'cooldown', failureRate };
  }
  return { due: true, reason: 'failure-rate', failureRate };
}
