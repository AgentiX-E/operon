import test from 'node:test';
import assert from 'node:assert/strict';
import { refineSkill } from '../../dist/skills/index.js';
import type { Skill } from '../../dist/skills/types.js';

const skill = (ops: string[]): Skill => ({ digest: 's', steps: ops.map((op) => ({ op })) });

test('refineSkill screens measurement leaks before evaluating a candidate', () => {
  let calls = 0;
  const result = refineSkill(skill(['fetch', 'verify']), {
    proposals: [
      { direction: 'leak', ops: [{ kind: 'replace', at: 1, step: { op: 'verify', note: 'swebench style' } }] },
      { direction: 'clean', ops: [{ kind: 'replace', at: 1, step: { op: 'verify', v: 2 } }] },
    ],
    evaluate(candidate) {
      calls += 1;
      return candidate.steps[1]!.v === 2 ? 0.75 : 0.5;
    },
  });
  assert.equal(calls, 2, 'baseline + clean candidate only; the leak is never scored');
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0]!.direction, 'leak');
  assert.equal(result.rejected[0]!.reason, 'leak:benchmark-name');
  assert.equal(result.rejected[0]!.code, 'E_SKILL_NO_LIFT');
  assert.equal(result.accepted.length, 1);
  assert.equal(result.accepted[0]!.reason, 'heldout-improved');
});

test('refineSkill refuses a costly marginal gain but accepts a gain that pays for its cost', () => {
  const base = skill(['fetch', 'verify', 'post']);
  const grow = {
    ops: [
      { kind: 'add', at: 0, step: { op: 'plan' } },
      { kind: 'add', at: 1, step: { op: 'check' } },
    ],
  };
  const marginal = refineSkill(base, {
    proposals: [grow],
    evaluate(candidate) {
      return candidate.steps.length === 5 ? 0.51 : 0.5;
    },
  });
  assert.equal(marginal.rejected.length, 1);
  assert.equal(marginal.rejected[0]!.reason, 'heldout-not-improved');
  assert.equal(marginal.baseline, 0.5);

  const pays = refineSkill(base, {
    proposals: [grow],
    evaluate(candidate) {
      return candidate.steps.length === 5 ? 0.6 : 0.5;
    },
  });
  assert.equal(pays.accepted.length, 1);
  assert.equal(pays.accepted[0]!.reason, 'heldout-improved');
  assert.equal(pays.skill.steps.length, 5);
});

test('refineSkill still accepts a shorter tie on a long skill', () => {
  const long = skill(Array.from({ length: 22 }, (_, index) => `op-${index}`));
  const result = refineSkill(long, {
    proposals: [{ kind: 'delete', at: 5 }],
    evaluate: () => 0.5,
  });
  assert.equal(result.accepted.length, 1);
  assert.equal(result.accepted[0]!.reason, 'shorter-at-tie');
  assert.equal(result.skill.steps.length, 21);
});
