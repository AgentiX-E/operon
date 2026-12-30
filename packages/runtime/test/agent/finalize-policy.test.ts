import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FINALIZE_RESERVE_STEPS, FINALIZE_ANSWER_GUIDANCE, createFinalizePolicy,
} from '../../dist/agent/index.js';

test('finalize policy defaults to one reserved round and exposes constants', () => {
  assert.equal(DEFAULT_FINALIZE_RESERVE_STEPS, 1);
  assert.match(FINALIZE_ANSWER_GUIDANCE, /No tool rounds remain/);
  const policy = createFinalizePolicy({ maxSteps: 20 });
  assert.equal(policy.maxSteps, 20);
  assert.equal(policy.reserveSteps, 1);
  assert.ok(Object.isFrozen(policy));
  for (let executed = 0; executed < 19; executed += 1) {
    assert.equal(policy.shouldFinalize(executed), false);
    assert.equal(policy.guidance(executed), null);
  }
  assert.equal(policy.shouldFinalize(19), true);
  assert.equal(policy.shouldFinalize(20), true);
  assert.equal(policy.guidance(19), FINALIZE_ANSWER_GUIDANCE);
  assert.equal(policy.guidance(25), FINALIZE_ANSWER_GUIDANCE);
  assert.equal(policy.exhausted(19), false);
  assert.equal(policy.exhausted(20), true);
});

test('finalize policy honours a multi-round reserve and zero reserve', () => {
  const reserved = createFinalizePolicy({ maxSteps: 10, reserveSteps: 3 });
  assert.equal(reserved.reserveSteps, 3);
  assert.equal(reserved.shouldFinalize(6), false);
  assert.equal(reserved.shouldFinalize(7), true);
  assert.equal(reserved.exhausted(9), false);
  assert.equal(reserved.exhausted(10), true);
  const immediate = createFinalizePolicy({ maxSteps: 3, reserveSteps: 3 });
  assert.equal(immediate.shouldFinalize(0), true);
  assert.equal(immediate.exhausted(0), false);
  const none = createFinalizePolicy({ maxSteps: 4, reserveSteps: 0 });
  assert.equal(none.shouldFinalize(3), false);
  assert.equal(none.shouldFinalize(4), true);
  assert.equal(none.exhausted(4), true);
});

test('finalize policy rejects malformed options and step counts', () => {
  assert.throws(() => createFinalizePolicy(null), /needs an options object/);
  assert.throws(() => createFinalizePolicy([]), /needs an options object/);
  for (const maxSteps of [0, -1, 1.5, '5', undefined]) {
    assert.throws(
      () => createFinalizePolicy({ maxSteps }),
      /maxSteps must be a positive integer/,
    );
  }
  for (const reserveSteps of [-1, 1.2, '1', null]) {
    assert.throws(
      () => createFinalizePolicy({ maxSteps: 5, reserveSteps }),
      /reserveSteps must be a non-negative integer/,
    );
  }
  assert.throws(
    () => createFinalizePolicy({ maxSteps: 5, reserveSteps: 6 }),
    /reserveSteps must not exceed maxSteps/,
  );
  const policy = createFinalizePolicy({ maxSteps: 5 });
  for (const executed of [-1, 0.5, '2']) {
    assert.throws(() => policy.shouldFinalize(executed as never), /executed steps must be a non-negative integer/);
    assert.throws(() => policy.exhausted(executed as never), /executed steps must be a non-negative integer/);
    assert.throws(() => policy.guidance(executed as never), /executed steps must be a non-negative integer/);
  }
});
