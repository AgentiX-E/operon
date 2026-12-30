import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOST_COOLDOWN_STATUSES, HOST_POLITENESS_DEFAULTS, createHostPoliteness,
} from '../../dist/sandbox/index.js';

function clocked(start = 1000) {
  let now = start;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => now,
    sleep: (ms: number) => { sleeps.push(ms); now += ms; },
    advance: (ms: number) => { now += ms; },
  };
}

test('host politeness exports frozen defaults and cooldown statuses', () => {
  assert.equal(Object.isFrozen(HOST_POLITENESS_DEFAULTS), true);
  assert.deepEqual(HOST_COOLDOWN_STATUSES, [429, 503]);
  const pacer = createHostPoliteness();
  assert.deepEqual(pacer.stats(), { waits: 0, waitedMs: 0, cooldowns: 0, cooldownWaits: 0, hosts: 0 });
  assert.equal(pacer.cooldownRemaining('Example.COM'), 0);
});

test('wait spaces consecutive requests per host and ignores host case', async () => {
  const clock = clocked();
  const pacer = createHostPoliteness({ minIntervalMs: 200, now: clock.now, sleep: clock.sleep });
  assert.equal(await pacer.wait('Example.org'), 0);
  assert.equal(await pacer.wait('example.org'), 200);
  assert.deepEqual(clock.sleeps, [200]);
  // A different host is unaffected.
  assert.equal(await pacer.wait('other.example'), 0);
  // Once the interval elapsed no wait is needed.
  clock.advance(500);
  assert.equal(await pacer.wait('EXAMPLE.ORG'), 0);
  assert.deepEqual(pacer.stats(), { waits: 1, waitedMs: 200, cooldowns: 0, cooldownWaits: 0, hosts: 2 });
});

test('rate-limit responses arm and extend a bounded per-host cooldown', async () => {
  const clock = clocked();
  const pacer = createHostPoliteness({
    minIntervalMs: 0, cooldownMs: 1000, maxCooldownMs: 5000, now: clock.now, sleep: clock.sleep,
  });
  assert.equal(pacer.report('en.wikipedia.org', { status: 200 }), false);
  assert.equal(pacer.report('en.wikipedia.org', { status: 403, retryAfterMs: 9000 }), false);
  assert.equal(pacer.report('en.wikipedia.org', { status: 429, retryAfterMs: 9000 }), true);
  assert.equal(pacer.cooldownRemaining('en.wikipedia.org'), 5000);
  // A shorter follow-up cannot shorten the existing cooldown.
  assert.equal(pacer.report('en.wikipedia.org', { status: 503 }), false);
  assert.equal(pacer.cooldownRemaining('en.wikipedia.org'), 5000);
  // Zero or missing Retry-After falls back to the default cooldown.
  assert.equal(pacer.report('other.example', { status: 429, retryAfterMs: 0 }), true);
  assert.equal(pacer.cooldownRemaining('other.example'), 1000);
  assert.equal(pacer.report('third.example', { status: 503, retryAfterMs: -5 }), true);
  assert.equal(pacer.cooldownRemaining('third.example'), 1000);
  // wait sleeps through the cooldown and counts it as a cooldown wait.
  const waited = await pacer.wait('en.wikipedia.org');
  assert.equal(waited, 5000);
  assert.equal(pacer.cooldownRemaining('en.wikipedia.org'), 0);
  clock.advance(6000);
  assert.equal(pacer.report('en.wikipedia.org', { status: 429, retryAfterMs: 2000 }), true);
  assert.equal(pacer.cooldownRemaining('en.wikipedia.org'), 2000);
  const stats = pacer.stats();
  assert.equal(stats.cooldowns, 4);
  assert.equal(stats.cooldownWaits, 1);
  assert.equal(stats.waitedMs, 5000);
  assert.equal(stats.hosts, 3);
});

test('wait accounts for max of spacing and cooldown', async () => {
  const clock = clocked();
  const pacer = createHostPoliteness({
    minIntervalMs: 300, cooldownMs: 100, maxCooldownMs: 1000, now: clock.now, sleep: clock.sleep,
  });
  await pacer.wait('a.example');
  pacer.report('a.example', { status: 429, retryAfterMs: 50 });
  const waited = await pacer.wait('a.example');
  assert.equal(waited, 300);
  assert.equal(pacer.stats().cooldownWaits, 0);
});

test('default sleep paces a repeated host with a fixed clock', async () => {
  const pacer = createHostPoliteness({ minIntervalMs: 10, now: () => 5000 });
  assert.equal(await pacer.wait('default.example'), 0);
  assert.equal(await pacer.wait('default.example'), 10);
  assert.equal(pacer.stats().waits, 1);
});

test('host politeness rejects malformed configuration and hosts', async () => {
  assert.throws(() => createHostPoliteness(null), /needs an options object/);
  assert.throws(() => createHostPoliteness([]), /needs an options object/);
  assert.throws(() => createHostPoliteness({ minIntervalMs: -1 }), /minIntervalMs must be an integer/);
  assert.throws(() => createHostPoliteness({ cooldownMs: 1.5 }), /cooldownMs must be an integer/);
  assert.throws(() => createHostPoliteness({ maxCooldownMs: 100, cooldownMs: 200 }), /must not be less/);
  assert.throws(() => createHostPoliteness({ now: 'clock' }), /now must be a function/);
  assert.throws(() => createHostPoliteness({ sleep: 'sleep' }), /sleep must be a function/);
  const pacer = createHostPoliteness();
  await assert.rejects(async () => pacer.wait(''), /host must be a non-empty string/);
  assert.throws(() => pacer.report(5 as never, { status: 429 }), /host must be a non-empty string/);
  assert.throws(() => pacer.cooldownRemaining('  '), /host must be a non-empty string/);
});
