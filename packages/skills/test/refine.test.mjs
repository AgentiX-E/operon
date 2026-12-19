import test from 'node:test';
import assert from 'node:assert/strict';
import { applyEdit, refineSkill, REFINE_DEFAULTS, RefineError } from '../src/refine.mjs';

const skill = () => ({ digest: 's', steps: [{ op: 'fetch' }, { op: 'verify' }, { op: 'post' }] });

test('applyEdit enforces single-step add/delete/replace and the length bound', () => {
  assert.equal(REFINE_DEFAULTS.maxDelta, 2);
  assert.throws(() => applyEdit(null, { kind: 'add' }), (e) => e instanceof RefineError);
  assert.equal(applyEdit(skill(), null).code, 'E_SKILL_EDIT_INVALID');
  assert.equal(applyEdit(skill(), { ops: [] }).code, 'E_SKILL_EDIT_INVALID');
  assert.equal(applyEdit(skill(), { kind: 'move', at: 0 }).code, 'E_SKILL_EDIT_INVALID');
  assert.equal(applyEdit(skill(), { kind: 'add', at: 0.5, step: { op: 'x' } }).code, 'E_SKILL_EDIT_INVALID');
  assert.equal(applyEdit(skill(), { kind: 'add', at: 9, step: { op: 'x' } }).code, 'E_SKILL_EDIT_INVALID');
  assert.equal(applyEdit(skill(), { kind: 'add', at: 0 }).code, 'E_SKILL_EDIT_INVALID');
  assert.equal(applyEdit(skill(), { kind: 'add', at: 0, step: { op: '' } }).code, 'E_SKILL_EDIT_INVALID');
  assert.equal(applyEdit(skill(), { kind: 'delete', at: 9 }).code, 'E_SKILL_EDIT_INVALID');
  assert.equal(applyEdit({ steps: [{ op: 'a' }] }, { kind: 'delete', at: 0 }).reason, 'delete would empty the skill');
  assert.equal(applyEdit(skill(), { kind: 'replace', at: 9, step: { op: 'x' } }).code, 'E_SKILL_EDIT_INVALID');
  assert.equal(applyEdit(skill(), { kind: 'replace', at: 0 }).code, 'E_SKILL_EDIT_INVALID');
  assert.equal(applyEdit(skill(), { kind: 'replace', at: 0, step: {} }).code, 'E_SKILL_EDIT_INVALID');

  const original = skill();
  const added = applyEdit(original, { kind: 'add', at: 0, step: { op: 'list' } });
  assert.equal(added.ok, true);
  assert.deepEqual(added.skill.steps.map((s) => s.op), ['list', 'fetch', 'verify', 'post']);
  assert.equal(original.steps.length, 3, 'input must not be mutated');
  const atEnd = applyEdit(original, { kind: 'add', at: 3, step: { op: 'emit' } });
  assert.equal(atEnd.skill.steps.at(-1).op, 'emit');
  const deleted = applyEdit(original, { kind: 'delete', at: 1 });
  assert.deepEqual(deleted.skill.steps.map((s) => s.op), ['fetch', 'post']);
  const replaced = applyEdit(original, { kind: 'replace', at: 2, step: { op: 'emit' } });
  assert.deepEqual(replaced.skill.steps.map((s) => s.op), ['fetch', 'verify', 'emit']);

  const batched = applyEdit(original, { ops: [{ kind: 'replace', at: 0, step: { op: 'read' } }, { kind: 'add', at: 1, step: { op: 'diff' } }] });
  assert.equal(batched.ok, true);
  const tooLong = applyEdit(original, {
    ops: [
      { kind: 'add', at: 0, step: { op: 'a' } },
      { kind: 'add', at: 0, step: { op: 'b' } },
      { kind: 'add', at: 0, step: { op: 'c' } },
    ],
  });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, 'E_SKILL_EDIT_BOUNDS');
});

test('refineSkill accepts only held-out improvements or shorter ties, and suppresses rejected directions', () => {
  assert.throws(() => refineSkill(skill(), {}), RefineError);
  assert.throws(() => refineSkill(skill(), { evaluate: () => 1, proposals: 'x' }), RefineError);
  assert.throws(() => refineSkill(skill(), { evaluate: () => 1, maxProposals: 0 }), RefineError);
  assert.throws(() => refineSkill(skill(), { evaluate: () => 1, suppressAfter: 0 }), RefineError);
  assert.throws(() => refineSkill(skill(), { evaluate: () => 'x' }), RefineError);
  assert.throws(() => refineSkill(skill(), { evaluate: () => NaN }), RefineError);

  // accepted improvement, accepted shorter tie, rejected improvement-less edit
  const proposals = [
    { ops: [{ kind: 'replace', at: 1, step: { op: 'verify', v: 2 } }] },
    { ops: [{ kind: 'delete', at: 1 }] },
    { ops: [{ kind: 'replace', at: 0, step: { op: 'worse' } }] },
  ];
  let calls = 0;
  const result = refineSkill(skill(), {
    proposals,
    evaluate(candidate) {
      calls += 1;
      const tag = candidate.steps.map((s) => s.op).join(',');
      if (candidate.steps.some((s) => s.v === 2)) return 0.75;
      if (tag === 'fetch,post') return 0.75;
      if (tag === 'fetch,verify,post') return 0.5;
      return 0.1;
    },
  });
  assert.equal(calls, 4);
  assert.equal(result.initial, 0.5);
  assert.equal(result.baseline, 0.75);
  assert.equal(result.accepted.length, 2);
  assert.equal(result.accepted[0].reason, 'heldout-improved');
  assert.deepEqual(result.skill.steps.map((s) => s.op), ['fetch', 'post']);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, 'E_SKILL_NO_LIFT');
  assert.equal(result.rejectedBuffer.length, 1);

  // shorter at tie: delete keeps the score but reduces length
  const tie = refineSkill(skill(), {
    proposals: [{ kind: 'delete', at: 1 }],
    evaluate: () => 0.5,
  });
  assert.equal(tie.accepted[0].reason, 'shorter-at-tie');
  assert.equal(tie.skill.steps.length, 2);

  // invalid edit is rejected into the buffer
  const invalid = refineSkill(skill(), {
    proposals: [{ kind: 'replace', at: 99, step: { op: 'x' } }],
    evaluate: () => 0.5,
  });
  assert.equal(invalid.rejected[0].code, 'E_SKILL_EDIT_INVALID');
  assert.equal(invalid.rejectedBuffer.length, 1);

  // three rejections in one direction suppress the fourth before evaluation
  const evaluations = [];
  const suppressed = refineSkill(skill(), {
    proposals: Array.from({ length: 4 }, (_, i) => ({ direction: 'tweak', ops: [{ kind: 'replace', at: 0, step: { op: `x${i}` } }] })),
    evaluate(s) {
      evaluations.push(s.steps[0].op);
      return 0.5;
    },
  });
  assert.equal(evaluations.length, 4, 'baseline + 3 evaluated candidates; fourth suppressed');
  assert.equal(suppressed.rejected.length, 3);
  assert.equal(suppressed.suppressed.length, 1);
  assert.equal(suppressed.suppressed[0].reason, 'direction-suppressed');

  // accepted proposal resets the reject streak
  let n = 0;
  const reset = refineSkill(skill(), {
    proposals: [
      { direction: 'd', ops: [{ kind: 'replace', at: 0, step: { op: 'a' } }] },
      { direction: 'd', ops: [{ kind: 'replace', at: 0, step: { op: 'b' } }] },
      { direction: 'd', ops: [{ kind: 'replace', at: 0, step: { op: 'c' } }] },
      { direction: 'd', ops: [{ kind: 'replace', at: 0, step: { op: 'd' } }] },
      { direction: 'd', ops: [{ kind: 'replace', at: 0, step: { op: 'e' } }] },
    ],
    evaluate(s) {
      n += 1;
      if (n === 1) return 0.5;
      if (n === 2) return 0.4;
      if (n === 3) return 0.6; // accept 'b' and reset streak
      return 0.4; // then two rejections: streak 2, no suppression yet
    },
  });
  assert.equal(reset.accepted.length, 1);
  assert.equal(reset.accepted[0].reason, 'heldout-improved');
  assert.equal(reset.rejected.length, 4);
  assert.equal(reset.suppressed.length, 0);

  // candidate evaluation returning a non-number is a hard error
  let m = 0;
  assert.throws(() => refineSkill(skill(), {
    proposals: [{ kind: 'delete', at: 1 }],
    evaluate() { m += 1; return m === 1 ? 0.5 : 'bad'; },
  }), RefineError);

  // maxProposals caps the loop
  const capped = refineSkill(skill(), {
    maxProposals: 1,
    proposals: [
      { kind: 'replace', at: 0, step: { op: 'a' } },
      { kind: 'replace', at: 0, step: { op: 'b' } },
    ],
    evaluate: () => 0.5,
  });
  assert.equal(capped.rejected.length, 1);
  assert.equal(capped.suppressed.length, 0);

  // direction derived from op kinds when not explicit
  const derived = refineSkill(skill(), {
    proposals: [{ ops: [{ kind: 'replace', at: 0, step: { op: 'a' } }] }],
    evaluate: () => 0.5,
  });
  assert.equal(derived.rejected[0].direction, 'replace');
  const derivedMulti = refineSkill(skill(), {
    proposals: [{ ops: [{ kind: 'replace', at: 0, step: { op: 'a' } }, { kind: 'add', at: 1, step: { op: 'b' } }] }],
    evaluate: () => 0.5,
  });
  assert.equal(derivedMulti.rejected[0].direction, 'add+replace');
});


test('directionOf handles a null proposal and ops without a kind', () => {
  const nullProposal = refineSkill(skill(), { proposals: [null], evaluate: () => 0.5 });
  assert.equal(nullProposal.rejected[0].code, 'E_SKILL_EDIT_INVALID');
  const unknownOp = refineSkill(skill(), { proposals: [{ ops: [{}] }], evaluate: () => 0.5 });
  assert.equal(unknownOp.rejected[0].code, 'E_SKILL_EDIT_INVALID');
  assert.equal(unknownOp.rejected[0].direction, 'unknown');
});
