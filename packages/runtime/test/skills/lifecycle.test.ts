import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveLifecycleConfig, admitTraces, dueDistill, refineSignal, LIFECYCLE_DEFAULTS,
} from '../../dist/skills/lifecycle.js';

const trace = (steps: number, satisfied = true) => ({
  steps: Array.from({ length: steps }, (_, i) => ({ tool: `t${i}` })),
  satisfied,
});

test('resolveLifecycleConfig merges defaults and reports invalid values', () => {
  const ok = resolveLifecycleConfig();
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.config.trigger.minNewTraces, LIFECYCLE_DEFAULTS.trigger.minNewTraces);
  assert.equal(ok.config.window.startMinute, 120);

  const custom = resolveLifecycleConfig({ trigger: { minNewTraces: 3 }, batch: { maxTraces: 2 }, window: { startMinute: 0, endMinute: 60 } });
  assert.equal(custom.errors.length, 0);
  assert.equal(custom.config.trigger.minNewTraces, 3);
  assert.equal(custom.config.trigger.everyMs, LIFECYCLE_DEFAULTS.trigger.everyMs);
  assert.equal(custom.config.batch.maxTraces, 2);

  const bad = resolveLifecycleConfig({
    trigger: { minNewTraces: 0, everyMs: -1 },
    batch: { maxTraces: 'x' },
    refine: { minSamples: 0, cooldownMs: 0, failureRate: 2 },
    window: { startMinute: 300, endMinute: 100 },
  } as unknown as Parameters<typeof resolveLifecycleConfig>[0]);
  const paths = bad.errors.map((e) => e.path);
  for (const p of ['trigger.minNewTraces', 'trigger.everyMs', 'batch.maxTraces', 'refine.minSamples', 'refine.cooldownMs', 'refine.failureRate', 'window']) {
    assert.ok(paths.includes(p), `missing error for ${p}`);
  }
});

test('admitTraces filters by length and success', () => {
  const { admitted, rejected } = admitTraces([
    trace(3),
    trace(2),
    trace(3, false),
    { satisfied: true },
  ]);
  assert.equal(admitted.length, 1);
  assert.deepEqual(rejected.map((r) => r.reason), ['too-short', 'unsatisfied', 'too-short']);
  const lenient = admitTraces([trace(1, false)], { minSteps: 1, requireSuccess: false });
  assert.equal(lenient.admitted.length, 1);
  assert.equal(lenient.rejected.length, 0);
  const bare = admitTraces([trace(1)]);
  assert.equal(bare.admitted.length, 0);
  const noAdmission = admitTraces([trace(1)], {});
  assert.equal(noAdmission.admitted.length, 1);
});

test('dueDistill fires on count, interval, or manual, never empty, and respects the window', () => {
  const traces = Array.from({ length: 5 }, () => trace(3));
  assert.equal(dueDistill({ traces, config: { trigger: { minNewTraces: 3, everyMs: 100 } }, lastRunAt: 0, now: 1, minuteOfDay: 150 }).reason, 'min-new-traces');

  const none = dueDistill({ traces: [], config: { trigger: { minNewTraces: 3, everyMs: 100 } } });
  assert.equal(none.due, false);
  assert.equal(none.reason, 'no-new-traces');

  const below = dueDistill({ traces: traces.slice(0, 2), config: { trigger: { minNewTraces: 3, everyMs: 100 } }, lastRunAt: 10, now: 20 });
  assert.equal(below.reason, 'below-threshold');

  const interval = dueDistill({ traces: traces.slice(0, 1), config: { trigger: { minNewTraces: 3, everyMs: 100 } }, lastRunAt: 0, now: 100, minuteOfDay: 150 });
  assert.equal(interval.reason, 'interval');

  const outside = dueDistill({ traces, config: { trigger: { minNewTraces: 3, everyMs: 100 } }, lastRunAt: 0, now: 1, minuteOfDay: 50 });
  assert.equal(outside.due, false);
  assert.equal(outside.reason, 'outside-window');

  const manual = dueDistill({ traces, manual: true });
  assert.equal(manual.due, true);
  assert.equal(manual.reason, 'manual');
  assert.equal((manual as unknown as { batch: unknown[] }).batch.length, 5);
  assert.equal((manual as unknown as { nextWatermark: number }).nextWatermark, 5);

  const windowAtStart = dueDistill({ traces, config: { trigger: { minNewTraces: 3, everyMs: 100 } }, minuteOfDay: 120 });
  assert.equal(windowAtStart.due, true);
  const windowAtEnd = dueDistill({ traces, config: { trigger: { minNewTraces: 3, everyMs: 100 } }, minuteOfDay: 240 });
  assert.equal(windowAtEnd.reason, 'outside-window');

  const unadmitted = dueDistill({ traces: [trace(2), trace(2), trace(2)], config: { trigger: { minNewTraces: 3, everyMs: 100 } } });
  assert.equal(unadmitted.due, false);
  assert.equal(unadmitted.reason, 'nothing-admissible');
  assert.equal((unadmitted as unknown as { rejected: unknown[] }).rejected.length, 3);

  const capped = dueDistill({ traces, watermark: 1, manual: true, config: { batch: { maxTraces: 2 } } });
  assert.equal((capped as unknown as { newCount: number }).newCount, 4);
  assert.equal((capped as unknown as { batch: unknown[] }).batch.length, 2);
  assert.equal((capped as unknown as { nextWatermark: number }).nextWatermark, 3);

  const badConfig = dueDistill({ traces, config: { trigger: { minNewTraces: 0 } } });
  assert.equal(badConfig.reason, 'bad-config');
  assert.ok((badConfig as unknown as { errors: unknown[] }).errors.length > 0);
});

test('refineSignal uses evidence thresholds, cooldown, and bypasses for manual and tool changes', () => {
  assert.equal(refineSignal({ manual: true }).due, true);
  assert.equal(refineSignal({ manual: true }).reason, 'manual');
  assert.equal(refineSignal({ toolSurfaceChanged: true }).due, true);
  assert.equal(refineSignal({ toolSurfaceChanged: true }).reason, 'tool-surface-changed');
  assert.equal(refineSignal({}).reason, 'no-skill');
  assert.equal(refineSignal({ skill: {}, stats: null }).reason, 'insufficient-samples');
  assert.equal(refineSignal({ skill: {}, stats: { samples: 5, failures: 5 } }).reason, 'insufficient-samples');
  assert.equal(refineSignal({ skill: {}, stats: { samples: 20, failures: 1 } }).reason, 'low-failure-rate');

  const due = refineSignal({ skill: {}, stats: { samples: 20, failures: 8 }, now: 3_600_000, lastRefineAt: 0 });
  assert.equal(due.due, true);
  assert.equal(due.reason, 'failure-rate');
  assert.equal((due as unknown as { failureRate?: number | null }).failureRate, 0.4);

  const cooldown = refineSignal({ skill: {}, stats: { samples: 20, failures: 8 }, now: 100, lastRefineAt: 0 });
  assert.equal(cooldown.due, false);
  assert.equal(cooldown.reason, 'cooldown');
  assert.equal(refineSignal({ skill: {}, stats: { samples: 20, failures: 8 }, now: 0, lastRefineAt: null }).due, true);

  const bad = refineSignal({ skill: {}, config: { refined: 1, refine: { failureRate: 5 } } } as unknown as Parameters<typeof refineSignal>[0]);
  assert.equal(bad.reason, 'bad-config');
});
