import test from 'node:test';
import assert from 'node:assert/strict';
import { applyEdit, refineSkill, REFINE_DEFAULTS, RefineError } from '../../dist/skills/refine.js';
import type { Skill, SkillPreferenceRecord } from '../../dist/skills/types.js';

const skill = (): Skill => ({ digest: 's', steps: [{ op: 'fetch' }, { op: 'verify' }, { op: 'post' }] });

type EditResult = ReturnType<typeof applyEdit>;
const editCode = (result: EditResult): string | undefined => (result as { code?: string }).code;
const editReason = (result: EditResult): string | undefined => (result as { reason?: string }).reason;
const editSuccess = (result: EditResult): { ok: true; skill: Skill } =>
  result as unknown as { ok: true; skill: Skill };

type RefineOptions = NonNullable<Parameters<typeof refineSkill>[1]>;
const asRefineOptions = (options: unknown): RefineOptions => options as RefineOptions;

test('applyEdit enforces single-step add/delete/replace and the length bound', () => {
  assert.equal(REFINE_DEFAULTS.maxDelta, 2);
  assert.throws(() => applyEdit(null, { kind: 'add' }), (e) => e instanceof RefineError);
  assert.equal(editCode(applyEdit(skill(), null)), 'E_SKILL_EDIT_INVALID');
  assert.equal(editCode(applyEdit(skill(), { ops: [] })), 'E_SKILL_EDIT_INVALID');
  assert.equal(editCode(applyEdit(skill(), { kind: 'move', at: 0 })), 'E_SKILL_EDIT_INVALID');
  assert.equal(editCode(applyEdit(skill(), { kind: 'add', at: 0.5, step: { op: 'x' } })), 'E_SKILL_EDIT_INVALID');
  assert.equal(editCode(applyEdit(skill(), { kind: 'add', at: 9, step: { op: 'x' } })), 'E_SKILL_EDIT_INVALID');
  assert.equal(editCode(applyEdit(skill(), { kind: 'add', at: 0 })), 'E_SKILL_EDIT_INVALID');
  assert.equal(editCode(applyEdit(skill(), { kind: 'add', at: 0, step: { op: '' } })), 'E_SKILL_EDIT_INVALID');
  assert.equal(editCode(applyEdit(skill(), { kind: 'delete', at: 9 })), 'E_SKILL_EDIT_INVALID');
  assert.equal(editReason(applyEdit({ steps: [{ op: 'a' }] }, { kind: 'delete', at: 0 })), 'delete would empty the skill');
  assert.equal(editCode(applyEdit(skill(), { kind: 'replace', at: 9, step: { op: 'x' } })), 'E_SKILL_EDIT_INVALID');
  assert.equal(editCode(applyEdit(skill(), { kind: 'replace', at: 0 })), 'E_SKILL_EDIT_INVALID');
  assert.equal(editCode(applyEdit(skill(), { kind: 'replace', at: 0, step: {} })), 'E_SKILL_EDIT_INVALID');

  const original = skill();
  const added = editSuccess(applyEdit(original, { kind: 'add', at: 0, step: { op: 'list' } }));
  assert.equal(added.ok, true);
  assert.deepEqual(added.skill.steps.map((s) => s.op), ['list', 'fetch', 'verify', 'post']);
  assert.equal(original.steps.length, 3, 'input must not be mutated');
  const atEnd = editSuccess(applyEdit(original, { kind: 'add', at: 3, step: { op: 'emit' } }));
  assert.equal(atEnd.skill.steps.at(-1)!.op, 'emit');
  const deleted = editSuccess(applyEdit(original, { kind: 'delete', at: 1 }));
  assert.deepEqual(deleted.skill.steps.map((s) => s.op), ['fetch', 'post']);
  const replaced = editSuccess(applyEdit(original, { kind: 'replace', at: 2, step: { op: 'emit' } }));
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
  assert.equal(editCode(tooLong), 'E_SKILL_EDIT_BOUNDS');
});

test('refineSkill accepts only held-out improvements or shorter ties, and suppresses rejected directions', () => {
  assert.throws(() => refineSkill(skill(), {}), RefineError);
  assert.throws(() => refineSkill(skill(), asRefineOptions({ evaluate: () => 1, proposals: 'x' })), RefineError);
  assert.throws(() => refineSkill(skill(), { evaluate: () => 1, maxProposals: 0 }), RefineError);
  assert.throws(() => refineSkill(skill(), { evaluate: () => 1, suppressAfter: 0 }), RefineError);
  assert.throws(() => refineSkill(skill(), asRefineOptions({ evaluate: () => 'x' })), RefineError);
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
  assert.equal(result.accepted[0]!.reason, 'heldout-improved');
  assert.deepEqual(result.skill.steps.map((s) => s.op), ['fetch', 'post']);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0]!.code, 'E_SKILL_NO_LIFT');
  assert.equal(result.rejectedBuffer.length, 1);

  // shorter at tie: delete keeps the score but reduces length
  const tie = refineSkill(skill(), {
    proposals: [{ kind: 'delete', at: 1 }],
    evaluate: () => 0.5,
  });
  assert.equal(tie.accepted[0]!.reason, 'shorter-at-tie');
  assert.equal(tie.skill.steps.length, 2);

  // invalid edit is rejected into the buffer
  const invalid = refineSkill(skill(), {
    proposals: [{ kind: 'replace', at: 99, step: { op: 'x' } }],
    evaluate: () => 0.5,
  });
  assert.equal(invalid.rejected[0]!.code, 'E_SKILL_EDIT_INVALID');
  assert.equal(invalid.rejectedBuffer.length, 1);

  // three rejections in one direction suppress the fourth before evaluation
  const evaluations: string[] = [];
  const suppressed = refineSkill(skill(), {
    proposals: Array.from({ length: 4 }, (_, i) => ({ direction: 'tweak', ops: [{ kind: 'replace', at: 0, step: { op: `x${i}` } }] })),
    evaluate(s) {
      evaluations.push(s.steps[0]!.op);
      return 0.5;
    },
  });
  assert.equal(evaluations.length, 4, 'baseline + 3 evaluated candidates; fourth suppressed');
  assert.equal(suppressed.rejected.length, 3);
  assert.equal(suppressed.suppressed.length, 1);
  assert.equal(suppressed.suppressed[0]!.reason, 'direction-suppressed');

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
    evaluate() {
      n += 1;
      if (n === 1) return 0.5;
      if (n === 2) return 0.4;
      if (n === 3) return 0.6; // accept 'b' and reset streak
      return 0.4; // then two rejections: streak 2, no suppression yet
    },
  });
  assert.equal(reset.accepted.length, 1);
  assert.equal(reset.accepted[0]!.reason, 'heldout-improved');
  assert.equal(reset.rejected.length, 4);
  assert.equal(reset.suppressed.length, 0);

  // candidate evaluation returning a non-number is a hard error
  let m = 0;
  assert.throws(() => refineSkill(skill(), asRefineOptions({
    proposals: [{ kind: 'delete', at: 1 }],
    evaluate() { m += 1; return m === 1 ? 0.5 : 'bad'; },
  })), RefineError);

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
  assert.equal(derived.rejected[0]!.direction, 'replace');
  const derivedMulti = refineSkill(skill(), {
    proposals: [{ ops: [{ kind: 'replace', at: 0, step: { op: 'a' } }, { kind: 'add', at: 1, step: { op: 'b' } }] }],
    evaluate: () => 0.5,
  });
  assert.equal(derivedMulti.rejected[0]!.direction, 'add+replace');
});


test('directionOf handles a null proposal and ops without a kind', () => {
  const nullProposal = refineSkill(skill(), { proposals: [null], evaluate: () => 0.5 });
  assert.equal(nullProposal.rejected[0]!.code, 'E_SKILL_EDIT_INVALID');
  const unknownOp = refineSkill(skill(), { proposals: [{ ops: [{}] }], evaluate: () => 0.5 });
  assert.equal(unknownOp.rejected[0]!.code, 'E_SKILL_EDIT_INVALID');
  assert.equal(unknownOp.rejected[0]!.direction, 'unknown');
  const nonObjectOps = refineSkill(skill(), asRefineOptions({ proposals: [{ ops: [null, 5] }], evaluate: () => 0.5 }));
  assert.equal(nonObjectOps.rejected[0]!.code, 'E_SKILL_EDIT_INVALID');
  assert.equal(nonObjectOps.rejected[0]!.direction, 'unknown');
  const numericKind = refineSkill(skill(), asRefineOptions({ proposals: [{ ops: [{ kind: 5 }] }], evaluate: () => 0.5 }));
  assert.equal(numericKind.rejected[0]!.code, 'E_SKILL_EDIT_INVALID');
  assert.equal(numericKind.rejected[0]!.direction, '5');
});

test('refineSkill validates preference options and emits digest-only preference records', () => {
  assert.throws(() => refineSkill(skill(), {}), RefineError);
  assert.throws(() => refineSkill(skill(), asRefineOptions({ evaluate: () => 1, evaluateDetail: 'x' })), RefineError);
  assert.throws(() => refineSkill(skill(), asRefineOptions({ evaluate: () => 1, preferenceSink: 'x' })), RefineError);
  assert.throws(() => refineSkill(skill(), { evaluate: () => 1, tieTolerance: -1 }), RefineError);
  assert.throws(() => refineSkill(skill(), { evaluate: () => 1, tieTolerance: Number.NaN }), RefineError);
  assert.throws(() => refineSkill(skill(), { evaluate: () => 1, taskDigest: ' ' }), RefineError);
  assert.throws(() => refineSkill(skill(), asRefineOptions({ evaluate: () => 1, taskDigest: 5 })), RefineError);
  assert.throws(() => refineSkill(skill(), { evaluateDetail: () => { throw new Error('baseline'); } }), RefineError);

  const records: Readonly<SkillPreferenceRecord>[] = [];
  const result = refineSkill(skill(), {
    proposals: [
      { direction: 'improve', ops: [{ kind: 'replace', at: 1, step: { op: 'verify', v: 2 } }] },
      { direction: 'same', ops: [{ kind: 'delete', at: 1 }] },
      { direction: 'worse', ops: [{ kind: 'replace', at: 0, step: { op: 'worse' } }] },
    ],
    preferenceSink: (record) => records.push(record),
    taskDigest: 'task-digest-fixture',
    evaluate(candidate) {
      if (candidate.steps.some((step) => step.v === 2)) return 0.75;
      const ops = candidate.steps.map((step) => step.op).join(',');
      if (ops === 'fetch,post') return 0.75;
      if (ops === 'fetch,verify,post') return 0.5;
      return 0.25;
    },
  });
  assert.equal(result.initial, 0.5);
  assert.equal(result.baseline, 0.75);
  assert.equal(result.accepted.length, 2);
  assert.equal(records.length, 3);
  assert.deepEqual(records.map((record) => record.outcome), ['b', 'tie', 'a']);
  for (const record of records) {
    assert.equal(Object.isFrozen(record), true);
    assert.equal(record.schema, 'operon.skill-preference/1');
    assert.equal(record.taskDigest, 'task-digest-fixture');
    assert.equal(/^[0-9a-f]{64}$/.test(record.pairId), true);
    assert.equal(/^[0-9a-f]{64}$/.test(record.aDigest), true);
    assert.equal(/^[0-9a-f]{64}$/.test(record.bDigest), true);
    assert.equal('criterion' in record, false);
    assert.equal(JSON.stringify(record).includes('fetch'), false);
  }
  assert.notEqual(records[0]!.aDigest, records[0]!.bDigest);
  assert.equal(records[1]!.aDigest, records[0]!.bDigest);
  assert.notEqual(records[2]!.aDigest, records[1]!.aDigest);

  // no sink: legacy path unchanged and no records emitted
  const withoutSink = refineSkill(skill(), {
    proposals: [{ ops: [{ kind: 'replace', at: 0, step: { op: 'a' } }] }],
    evaluate: () => 0.5,
  });
  assert.equal(withoutSink.rejected.length, 1);
  assert.equal('preferences' in withoutSink, false);
});

test('refineSkill detail mode turns evaluator errors into abstain and keeps tieTolerance', () => {
  const records: Readonly<SkillPreferenceRecord>[] = [];
  const proposals = [
    { direction: 'up', ops: [{ kind: 'replace', at: 1, step: { op: 'up' } }] },
    { direction: 'down', ops: [{ kind: 'replace', at: 0, step: { op: 'down' } }] },
    { direction: 'tie', ops: [{ kind: 'replace', at: 2, step: { op: 'tie' } }] },
    { direction: 'throw', ops: [{ kind: 'replace', at: 1, step: { op: 'boom' } }] },
    { direction: 'bad', ops: [{ kind: 'replace', at: 1, step: { op: 'nan' } }] },
    { direction: 'null', ops: [{ kind: 'replace', at: 1, step: { op: 'null' } }] },
  ];
  const result = refineSkill(skill(), {
    proposals,
    maxProposals: 6,
    tieTolerance: 0.05,
    preferenceSink: (record) => records.push(record),
    evaluateDetail(candidate) {
      const ops = candidate.steps.map((step) => step.op);
      if (ops.includes('boom')) throw new Error('judge failed');
      if (ops.includes('nan')) return { score: Number.NaN };
      if (ops.includes('null')) return null;
      if (ops.includes('down')) return { score: 0.45, criterion: 'regression' };
      if (ops.includes('tie')) return { score: 0.65 };
      if (ops.includes('up')) return { score: 0.65, criterion: 'better' };
      return { score: 0.5, criterion: 5 };
    },
  });
  assert.equal(result.initial, 0.5);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.accepted[0]!.score, 0.65);
  assert.equal(result.baseline, 0.65);
  assert.equal(result.rejected.length, 5);
  assert.equal(result.rejected.filter((entry) => entry.reason === 'abstain' && entry.score === null).length, 3);
  assert.equal(result.rejected.some((entry) => entry.reason === 'heldout-not-improved'), true);
  assert.equal(records.length, 6);
  assert.deepEqual(records.map((record) => record.outcome), ['b', 'a', 'tie', 'abstain', 'abstain', 'abstain']);
  assert.equal(records[0]!.criterion, 'better');
  assert.equal(records[1]!.criterion, 'regression');
  assert.equal('criterion' in records[2]!, false);
  assert.equal(records[3]!.criterion, 'better');
  assert.equal(records[4]!.criterion, 'better');
  assert.equal(records[5]!.criterion, 'better');
  const nonStringInitial = refineSkill(skill(), {
    proposals: [{ direction: 'up', ops: [{ kind: 'replace', at: 1, step: { op: 'up' } }] }],
    evaluateDetail(candidate) {
      if (candidate.steps.some((step) => step.op === 'up')) return { score: 0.6, criterion: 'better' };
      return { score: 0.5, criterion: 5 };
    },
  });
  assert.equal(nonStringInitial.baseline, 0.6);
});
