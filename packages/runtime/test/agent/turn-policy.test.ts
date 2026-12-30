import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TURN_TOOL_CHOICE_POLICIES, turnToolChoice,
} from '../../dist/agent/index.js';

test('turn tool-choice policies are frozen and export both names', () => {
  assert.deepEqual(TURN_TOOL_CHOICE_POLICIES, ['inherit', 'first_step_required']);
  assert.ok(Object.isFrozen(TURN_TOOL_CHOICE_POLICIES));
});

test('turnToolChoice forces the first step only under first_step_required', () => {
  assert.equal(turnToolChoice('inherit', 0), null);
  assert.equal(turnToolChoice('inherit', 3), null);
  assert.equal(turnToolChoice('first_step_required', 0), 'required');
  assert.equal(turnToolChoice('first_step_required', 1), null);
  assert.equal(turnToolChoice('first_step_required', 7), null);
});

test('turnToolChoice rejects unknown policies and invalid step indexes', () => {
  for (const policy of ['auto', '', null, 5]) {
    assert.throws(
      () => turnToolChoice(policy as never, 0),
      /turn tool-choice policy must be one of inherit, first_step_required/,
    );
  }
  for (const step of [-1, 1.5, '0', null, Number.NaN]) {
    assert.throws(() => turnToolChoice('inherit', step as never), /turn step index must be a non-negative integer/);
  }
});
