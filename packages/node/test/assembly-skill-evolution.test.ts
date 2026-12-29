import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';
import {
  createSkillEvolution, NODE_ERRORS, SKILL_EVOLUTION_DEFAULTS, SKILL_EVOLUTION_SCHEMA,
  SKILL_EVOLUTION_STAGES,
} from '../dist/index.js';
import type {
  SkillEvolution, SkillEvolutionDecisionInput, SkillEvolutionProposalInput,
  SkillEvolutionProposalResult,
} from '../dist/index.js';
import { NodeError } from '../dist/errors.js';

const isNode = (code: string) => (error: unknown): boolean =>
  error instanceof NodeError && error.code === code;

const baseSkill = (name = 'orders-skill'): Record<string, unknown> => ({
  path: ['skills', 'demo', 'api', 'orders'],
  name,
  steps: [{ op: 'fetch' }, { op: 'verify' }, { op: 'post' }],
});

const scoreOf = (match: (step: Record<string, unknown>) => boolean) => (skill: unknown): number => {
  const { steps } = skill as { steps: Array<Record<string, unknown>> };
  return steps.some(match) ? 0.75 : 0.5;
};

const variantA = { ops: [{ kind: 'replace', at: 1, step: { op: 'verify', v: 2 } }] };
const scoreA = scoreOf((step) => step.v === 2);
const variantB = { ops: [{ kind: 'replace', at: 0, step: { op: 'fetch', v: 3 } }] };
const scoreB = scoreOf((step) => step.v === 3);

const makeWiki = () => new __skills.SkillWiki();

const makeEngine = (
  overrides: { memory?: unknown; author?: string; maxVersions?: number } = {},
): { engine: SkillEvolution; wiki: __skills.SkillWiki } => {
  const wiki = makeWiki();
  const engine = createSkillEvolution({ wiki, ...overrides } as never);
  return { engine, wiki };
};

type AcceptedProposal = SkillEvolutionProposalResult & {
  readonly proposalId: string;
  readonly reviewId: string;
  readonly skillKey: string;
  readonly baseDigest: string;
  readonly candidateDigest: string;
};

const proposeOk = async (
  engine: SkillEvolution,
  input: Partial<SkillEvolutionProposalInput> = {},
): Promise<AcceptedProposal> => {
  const result = await engine.propose({
    skill: baseSkill(),
    proposals: [variantA],
    evaluate: scoreA,
    ...input,
  });
  assert.equal(result.ok, true, `${String(result.code)} ${String(result.detail)}`);
  assert.equal(typeof result.proposalId, 'string');
  assert.equal(typeof result.reviewId, 'string');
  return result as AcceptedProposal;
};

const approveOk = async (engine: SkillEvolution, proposalId: string, actor = 'reviewer-1'): Promise<void> => {
  const result = await engine.approve({ proposalId, actor, note: 'looks right' });
  assert.equal(result.ok, true, `${String(result.code)} ${String(result.detail)}`);
};

const applyOk = async (engine: SkillEvolution, proposalId: string): Promise<void> => {
  const result = await engine.apply({ proposalId });
  assert.equal(result.ok, true, `${String(result.code)} ${String(result.detail)}`);
};

test('createSkillEvolution validates wiki, memory, author and version cap options', () => {
  assert.throws(() => createSkillEvolution(null as never), isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT));
  assert.throws(() => createSkillEvolution({} as never), isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT));
  assert.throws(
    () => createSkillEvolution({ wiki: { put: () => undefined } } as never),
    isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT),
  );
  assert.throws(
    () => createSkillEvolution({ wiki: { get: () => undefined } } as never),
    isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT),
  );
  assert.throws(
    () => createSkillEvolution({ wiki: makeWiki(), memory: {} } as never),
    isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT),
  );
  assert.throws(
    () => createSkillEvolution({ wiki: makeWiki(), author: 7 } as never),
    isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT),
  );
  assert.throws(
    () => createSkillEvolution({ wiki: makeWiki(), author: '   ' } as never),
    isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT),
  );
  assert.throws(
    () => createSkillEvolution({ wiki: makeWiki(), maxVersions: 1.5 } as never),
    isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT),
  );
  assert.throws(
    () => createSkillEvolution({ wiki: makeWiki(), maxVersions: 1 } as never),
    isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT),
  );
  const { engine } = makeEngine();
  assert.equal(engine.schema, SKILL_EVOLUTION_SCHEMA);
  assert.deepEqual(engine.stages, SKILL_EVOLUTION_STAGES);
  assert.equal(SKILL_EVOLUTION_DEFAULTS.maxVersions, 128);
  assert.equal(Object.isFrozen(engine), true);
});

test('propose refuses malformed input, malformed skills and a non-function evaluator', async () => {
  const { engine } = makeEngine();
  const base = { skill: baseSkill(), proposals: [variantA], evaluate: scoreA };
  const call = (input: unknown) => engine.propose(input as SkillEvolutionProposalInput);

  const none = await call(null);
  assert.equal(none.ok, false);
  assert.equal(none.stage, 'baseline');
  assert.equal(none.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  assert.equal(none.stages.length, 0);

  const badSkills: unknown[] = [
    null,
    { name: 'x', steps: [{ op: 'a' }] },
    { path: [], name: 'x', steps: [{ op: 'a' }] },
    { path: ['skills', 4], name: 'x', steps: [{ op: 'a' }] },
    { path: ['skills', ''], name: 'x', steps: [{ op: 'a' }] },
    { path: ['skills', 'demo'], name: 9, steps: [{ op: 'a' }] },
    { path: ['skills', 'demo'], name: '', steps: [{ op: 'a' }] },
    { path: ['skills', 'demo'], name: 'x', steps: 'no' },
    { path: ['skills', 'demo'], name: 'x', steps: [] },
    { path: ['skills', 'demo'], name: 'x', steps: [{ op: 'a' }, 'b'] },
  ];
  for (const skill of badSkills) {
    const result = await call({ ...base, skill });
    assert.equal(result.ok, false, JSON.stringify(skill));
    assert.equal(result.stage, 'baseline');
    assert.equal(result.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
    assert.equal(result.stages.length, 0);
  }

  const noEvaluator = await call({ skill: baseSkill(), proposals: [variantA], evaluate: 'x' });
  assert.equal(noEvaluator.ok, false);
  assert.equal(noEvaluator.stage, 'baseline');
  assert.equal(noEvaluator.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
});

test('propose refuses non-function evaluateDetail and preferenceSink', async () => {
  const { engine } = makeEngine();
  const badDetail = await engine.propose({
    skill: baseSkill(), proposals: [variantA], evaluate: scoreA, evaluateDetail: 'x',
  } as never);
  assert.equal(badDetail.ok, false);
  assert.equal(badDetail.stage, 'baseline');
  assert.equal(badDetail.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  assert.equal(badDetail.detail, 'evaluateDetail must be a function');
  const badSink = await engine.propose({
    skill: baseSkill(), proposals: [variantA], evaluate: scoreA, preferenceSink: 7,
  } as never);
  assert.equal(badSink.ok, false);
  assert.equal(badSink.stage, 'baseline');
  assert.equal(badSink.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  assert.equal(badSink.detail, 'preferenceSink must be a function');
  assert.deepEqual(engine.history(), []);
});

test('propose forwards evaluateDetail and emits opaque digest-only preference records', async () => {
  const { engine } = makeEngine();
  const records: Array<Record<string, unknown>> = [];
  const result = await proposeOk(engine, {
    taskDigest: 'heldout-suite-1',
    evaluateDetail: (skill: unknown) => ({
      score: scoreA(skill),
      criterion: scoreA(skill) > 0.5 ? 'heldout-accuracy' : 'baseline',
    }),
    preferenceSink: (record: unknown) => records.push(record as Record<string, unknown>),
  });
  assert.equal(result.accepted, 1);
  assert.equal(records.length, 1);
  const record = records[0]!;
  assert.equal(Object.isFrozen(record), true);
  assert.deepEqual(
    Object.keys(record).sort(),
    ['aDigest', 'bDigest', 'criterion', 'outcome', 'pairId', 'schema', 'taskDigest'],
  );
  assert.equal(record.schema, __skills.SKILL_PREFERENCE_SCHEMA);
  assert.equal(record.taskDigest, 'heldout-suite-1');
  assert.equal(record.outcome, 'b');
  assert.equal(record.criterion, 'heldout-accuracy');
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes('orders-skill'), false);
  assert.equal(serialized.includes('verify'), false);
  assert.equal(serialized.includes('0.75'), false);
});

test('a throwing preferenceSink fails the proposal before any review or lineage exists', async () => {
  const { engine } = makeEngine();
  const result = await engine.propose({
    skill: baseSkill(),
    proposals: [variantA],
    evaluate: scoreA,
    preferenceSink: () => {
      throw new Error('sink down');
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'propose');
  assert.equal(result.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  assert.equal(result.detail, 'sink down');
  assert.equal(result.proposalId, null);
  assert.deepEqual(engine.history(), []);
});

test('propose maps refinement failures with the underlying code or an input fallback', async () => {
  const { engine } = makeEngine();
  const badProposals = await engine.propose({
    skill: baseSkill(),
    proposals: 'not-an-array',
    evaluate: scoreA,
  } as never);
  assert.equal(badProposals.ok, false);
  assert.equal(badProposals.stage, 'propose');
  assert.equal(badProposals.code, 'E_SKILL_EDIT_INVALID');
  assert.equal(badProposals.baseDigest === null, false);
  assert.equal(badProposals.stages.some((s) => s.stage === 'baseline' && s.ok), true);

  const thrownString = await engine.propose({
    skill: baseSkill(),
    proposals: [variantA],
    evaluate: () => {
      throw 'boom';
    },
  });
  assert.equal(thrownString.ok, false);
  assert.equal(thrownString.stage, 'propose');
  assert.equal(thrownString.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  assert.equal(thrownString.detail, 'boom');
});

test('propose with no accepted edit returns unchanged without opening a review or a lineage', async () => {
  const { engine } = makeEngine();
  const noLift = await engine.propose({
    skill: baseSkill(),
    evaluate: () => 0.5,
  });
  assert.equal(noLift.ok, true);
  assert.equal(noLift.stage, 'propose');
  assert.equal(noLift.accepted, 0);
  assert.equal(noLift.proposalId, null);
  assert.equal(noLift.reviewId, null);
  assert.equal(noLift.candidateDigest, noLift.baseDigest);
  assert.equal(noLift.detail, 'no accepted edit; skill unchanged');
  assert.deepEqual(engine.history(), []);

  const worse = await engine.propose({
    skill: baseSkill(),
    proposals: [{ ops: [{ kind: 'replace', at: 0, step: { op: 'worse' } }] }],
    evaluate: () => 0.5,
  });
  assert.equal(worse.ok, true);
  assert.equal(worse.accepted, 0);
  assert.equal(worse.rejected, 1);
  assert.equal(worse.proposalId, null);
});

test('propose records the proposal once; an identical second proposal is refused', async () => {
  const { engine } = makeEngine();
  const first = await proposeOk(engine, {
    taskDigest: 'task-1', maxDelta: 2, maxProposals: 5, suppressAfter: 3, tieTolerance: 0,
  });
  assert.equal(first.stage, 'review');
  assert.equal(typeof first.proposalId, 'string');
  assert.equal(typeof first.reviewId, 'string');
  assert.equal(first.accepted, 1);
  assert.equal(first.initial, 0.5);
  assert.equal(first.final, 0.75);
  assert.equal(first.stepsBefore, 3);
  assert.equal(first.stepsAfter, 3);
  assert.notEqual(first.candidateDigest, first.baseDigest);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.stages), true);

  const duplicate = await engine.propose({
    skill: baseSkill(),
    proposals: [variantA],
    evaluate: scoreA,
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.stage, 'review');
  assert.equal(duplicate.code, NODE_ERRORS.SKILL_EVOLUTION_STATE);
  assert.equal(duplicate.detail, 'proposal already recorded');
  assert.equal(duplicate.proposalId, null);
  const pendingLineage = engine.history();
  assert.equal(pendingLineage.length, 1);
  assert.deepEqual(pendingLineage[0]!.versions.map((v) => v.state), ['baseline']);
});

test('approve requires a non-author actor, a non-blank note and a pending proposal', async () => {
  const { engine } = makeEngine();
  const { proposalId } = await proposeOk(engine);
  assert.equal(typeof proposalId, 'string');

  const notObject = await engine.approve(null as never);
  assert.equal(notObject.ok, false);
  assert.equal(notObject.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);

  const badId = await engine.approve({ proposalId: 7, actor: 'r', note: 'n' } as never);
  assert.equal(badId.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const emptyId = await engine.approve({ proposalId: '', actor: 'r', note: 'n' });
  assert.equal(emptyId.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const badActor = await engine.approve({ proposalId, actor: 7, note: 'n' } as never);
  assert.equal(badActor.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const blankActor = await engine.approve({ proposalId, actor: '  ', note: 'n' });
  assert.equal(blankActor.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const badNote = await engine.approve({ proposalId, actor: 'r', note: 7 } as never);
  assert.equal(badNote.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const blankNote = await engine.approve({ proposalId, actor: 'r', note: '   ' });
  assert.equal(blankNote.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);

  const unknown = await engine.approve({ proposalId: 'missing', actor: 'reviewer', note: 'ok' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.stage, 'authorize');
  assert.equal(unknown.code, NODE_ERRORS.SKILL_EVOLUTION_STATE);
  assert.equal(unknown.detail, 'unknown proposal');

  const selfReview = await engine.approve({
    proposalId, actor: SKILL_EVOLUTION_DEFAULTS.author, note: 'self',
  });
  assert.equal(selfReview.ok, false);
  assert.equal(selfReview.stage, 'decide');
  assert.equal(selfReview.code, 'E_REVIEW_SELF_REVIEW');

  await approveOk(engine, proposalId);
  const again = await engine.approve({ proposalId, actor: 'reviewer-2', note: 'again' });
  assert.equal(again.ok, false);
  assert.equal(again.stage, 'authorize');
  assert.equal(again.detail, 'proposal is approved');
});

test('reject records a request-changes decision and blocks approve, apply and rollback', async () => {
  const { engine } = makeEngine();
  const { proposalId } = await proposeOk(engine);
  const rejected = await engine.reject({ proposalId, actor: 'reviewer-1', note: 'not now' });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.state, 'rejected');
  assert.equal(rejected.stage, 'decide');
  assert.equal(rejected.actor, 'reviewer-1');

  const approve = await engine.approve({ proposalId, actor: 'reviewer-1', note: 'ok' });
  assert.equal(approve.ok, false);
  assert.equal(approve.detail, 'proposal is rejected');
  const apply = await engine.apply({ proposalId });
  assert.equal(apply.ok, false);
  assert.equal(apply.detail, 'proposal is rejected');
  const rollback = await engine.rollback({ proposalId, actor: 'ops', reason: 'undo' });
  assert.equal(rollback.ok, false);
  assert.equal(rollback.detail, 'proposal is rejected');
  const lineage = engine.history();
  assert.equal(lineage.length, 1);
  assert.deepEqual(lineage[0]!.versions.map((v) => v.state), ['baseline']);
});

test('apply requires approval, refuses bad input and refuses a second application', async () => {
  const { engine } = makeEngine();
  const notObject = await engine.apply(null as never);
  assert.equal(notObject.ok, false);
  assert.equal(notObject.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const badId = await engine.apply({ proposalId: 9 } as never);
  assert.equal(badId.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const emptyId = await engine.apply({ proposalId: '' });
  assert.equal(emptyId.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const unknown = await engine.apply({ proposalId: 'missing' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, NODE_ERRORS.SKILL_EVOLUTION_STATE);

  const { proposalId } = await proposeOk(engine);
  assert.equal(typeof proposalId, 'string');
  const early = await engine.apply({ proposalId });
  assert.equal(early.ok, false);
  assert.equal(early.stage, 'authorize');
  assert.equal(early.code, 'E_SKILL_REVIEW_REQUIRED');
  assert.equal(early.detail, 'proposal has not been approved');

  await approveOk(engine, proposalId);
  const applied = await engine.apply({ proposalId });
  assert.equal(applied.ok, true);
  assert.equal(applied.stage, 'record');
  assert.equal(applied.version, 2);
  assert.equal(applied.previousDigest !== applied.digest, true);
  assert.equal(Object.isFrozen(applied), true);
  const stages = applied.stages.map((s) => s.stage);
  assert.deepEqual(stages, ['authorize', 'memory', 'register', 'record']);

  const second = await engine.apply({ proposalId });
  assert.equal(second.ok, false);
  assert.equal(second.detail, 'proposal is applied');
});

test('propose refuses a baseline that no longer matches the current version', async () => {
  const { engine } = makeEngine();
  const { proposalId } = await proposeOk(engine);
  await approveOk(engine, proposalId);
  await applyOk(engine, proposalId);

  const stale = await engine.propose({ skill: baseSkill(), proposals: [variantA], evaluate: scoreA });
  assert.equal(stale.ok, false);
  assert.equal(stale.stage, 'baseline');
  assert.equal(stale.code, NODE_ERRORS.SKILL_EVOLUTION_STATE);
  assert.equal(stale.detail, 'baseline skill does not match the current version');
  assert.equal(stale.skillKey !== null, true);
});

test('two pending proposals from one baseline: the stale one is refused, then hits the version cap', async () => {
  const { engine } = makeEngine({ maxVersions: 3 });
  const first = await proposeOk(engine);
  const second = await engine.propose({ skill: baseSkill(), proposals: [variantB], evaluate: scoreB });
  assert.equal(second.ok, true);
  assert.equal(typeof second.proposalId, 'string');
  assert.notEqual(second.proposalId, first.proposalId);
  // Both proposals are reviewed; they share one baseline lineage.
  await approveOk(engine, first.proposalId as string);
  await approveOk(engine, second.proposalId as string);

  await applyOk(engine, first.proposalId as string);
  const stale = await engine.apply({ proposalId: second.proposalId as string });
  assert.equal(stale.ok, false);
  assert.equal(stale.stage, 'authorize');
  assert.equal(stale.detail, 'baseline changed since the proposal');

  // Rolling the first change back restores the shared baseline digest, which
  // makes the second proposal applicable in principle but capped at 3 versions.
  const rolled = await engine.rollback({
    proposalId: first.proposalId as string, actor: 'ops', reason: 'regression',
  });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.version, 3);
  assert.equal(rolled.digest, first.baseDigest);
  assert.equal(rolled.restoredVersion, 1);

  const capped = await engine.apply({ proposalId: second.proposalId as string });
  assert.equal(capped.ok, false);
  assert.equal(capped.stage, 'authorize');
  assert.equal(capped.detail, 'version limit 3 reached');
});

test('propose refuses a new proposal once the version cap is reached', async () => {
  const { engine } = makeEngine({ maxVersions: 2 });
  const { proposalId } = await proposeOk(engine);
  await approveOk(engine, proposalId as string);
  await applyOk(engine, proposalId as string);

  const currentSkill = {
    path: ['skills', 'demo', 'api', 'orders'],
    name: 'orders-skill',
    steps: [{ op: 'fetch' }, { op: 'verify', v: 2 }, { op: 'post' }],
  };
  const capped = await engine.propose({
    skill: currentSkill,
    proposals: [{ ops: [{ kind: 'delete', at: 2 }] }],
    evaluate: scoreOf((step) => step.v === 2),
  });
  assert.equal(capped.ok, false);
  assert.equal(capped.stage, 'review');
  assert.equal(capped.code, NODE_ERRORS.SKILL_EVOLUTION_STATE);
  assert.equal(capped.detail, 'version limit 2 reached');
});

test('the full loop appends baseline, applied and rollback versions and restores the wiki', async () => {
  const { engine, wiki } = makeEngine();
  const { proposalId, baseDigest, candidateDigest } = await proposeOk(engine);
  assert.equal(wiki.list().length, 0, 'proposal must not write the wiki');
  const afterPropose = engine.history();
  assert.equal(afterPropose.length, 1);
  assert.deepEqual(afterPropose[0]!.versions.map((v) => [v.version, v.state]), [[1, 'baseline']]);

  await approveOk(engine, proposalId as string);
  const applied = await engine.apply({ proposalId: proposalId as string });
  assert.equal(applied.ok, true);
  assert.equal(applied.stage, 'record');
  assert.equal(applied.version, 2);
  assert.equal(applied.digest, candidateDigest);
  assert.equal(applied.previousDigest, baseDigest);
  assert.equal(wiki.get(candidateDigest as string) !== null, true);
  assert.equal(wiki.list().length, 1);

  const afterApply = engine.history();
  assert.equal(afterApply.length, 1);
  const lineage = afterApply[0]!;
  assert.equal(lineage.name, 'orders-skill');
  assert.deepEqual(lineage.path, ['skills', 'demo', 'api', 'orders']);
  assert.deepEqual(lineage.versions.map((v) => [v.version, v.state, v.digest]), [
    [1, 'baseline', baseDigest],
    [2, 'applied', candidateDigest],
  ]);
  assert.equal(lineage.versions[0]!.actor, null);
  assert.equal(lineage.versions[1]!.actor, 'reviewer-1');
  assert.equal(lineage.versions[1]!.note, 'looks right');
  assert.equal(lineage.versions[1]!.proposalId, proposalId);
  assert.equal(lineage.versions[1]!.fromDigest, baseDigest);
  assert.equal(lineage.versions[1]!.rollbackOf, null);
  assert.equal(Object.isFrozen(lineage.versions), true);
  assert.equal(Object.isFrozen(lineage), true);

  const rolled = await engine.rollback({
    proposalId: proposalId as string, actor: 'ops-1', reason: 'score regression in prod',
  });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.stage, 'record');
  assert.equal(rolled.skillKey, lineage.skillKey);
  assert.equal(rolled.version, 3);
  assert.equal(rolled.digest, baseDigest);
  assert.equal(rolled.previousDigest, candidateDigest);
  assert.equal(rolled.restoredVersion, 1);
  assert.equal(wiki.get(baseDigest as string) !== null, true);
  assert.equal(wiki.get(candidateDigest as string) !== null, true, 'the candidate stays addressable');
  assert.deepEqual(rolled.stages.map((s) => s.stage), ['authorize', 'memory', 'restore', 'record']);

  const afterRollback = engine.history()[0]!;
  const last = afterRollback.versions[2]!;
  assert.equal(last.state, 'rollback');
  assert.equal(last.proposalId, null);
  assert.equal(last.fromDigest, candidateDigest);
  assert.equal(last.rollbackOf, 1);
  assert.equal(last.actor, 'ops-1');
  assert.equal(last.note, 'score regression in prod');

  // A second rollback with the default target undoes the rollback.
  const redo = await engine.rollback({ proposalId: proposalId as string, actor: 'ops-1', reason: 'redo' });
  assert.equal(redo.ok, true);
  assert.equal(redo.version, 4);
  assert.equal(redo.digest, candidateDigest);
  assert.equal(redo.restoredVersion, 2);

  // Explicit version targets reach any earlier version.
  const toBaseline = await engine.rollback({
    proposalId: proposalId as string, actor: 'ops-1', reason: 'back to baseline', toVersion: 1,
  });
  assert.equal(toBaseline.ok, true);
  assert.equal(toBaseline.digest, baseDigest);
  assert.equal(toBaseline.restoredVersion, 1);

  // A short lineage with an explicit default target rolls back to its baseline.
  const second = await engine.propose({
    skill: baseSkill('other-skill'),
    proposals: [variantA],
    evaluate: scoreA,
  });
  assert.equal(second.ok, true);
  await approveOk(engine, second.proposalId as string);
  await applyOk(engine, second.proposalId as string);
  const other = await engine.rollback({
    proposalId: second.proposalId as string, actor: 'ops-2', reason: 'undo first change',
  });
  assert.equal(other.ok, true);
  assert.equal(other.version, 3);
  assert.equal(other.restoredVersion, 1);
  assert.equal(engine.history().length, 2);
});

test('rollback validates input, proposal state and the target version', async () => {
  const { engine } = makeEngine();
  const base = { proposalId: 'p', actor: 'ops', reason: 'why' };
  const notObject = await engine.rollback(null as never);
  assert.equal(notObject.ok, false);
  assert.equal(notObject.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const badId = await engine.rollback({ ...base, proposalId: 5 } as never);
  assert.equal(badId.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const emptyId = await engine.rollback({ ...base, proposalId: '' });
  assert.equal(emptyId.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const badActor = await engine.rollback({ ...base, actor: 5 } as never);
  assert.equal(badActor.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const blankActor = await engine.rollback({ ...base, actor: ' ' });
  assert.equal(blankActor.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const badReason = await engine.rollback({ ...base, reason: 5 } as never);
  assert.equal(badReason.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const blankReason = await engine.rollback({ ...base, reason: ' ' });
  assert.equal(blankReason.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const badTargetType = await engine.rollback({ ...base, toVersion: '1' } as never);
  assert.equal(badTargetType.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const fractional = await engine.rollback({ ...base, toVersion: 1.5 });
  assert.equal(fractional.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const zero = await engine.rollback({ ...base, toVersion: 0 });
  assert.equal(zero.code, NODE_ERRORS.SKILL_EVOLUTION_INPUT);
  const unknown = await engine.rollback({ ...base, proposalId: 'missing' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.stage, 'authorize');
  assert.equal(unknown.code, NODE_ERRORS.SKILL_EVOLUTION_STATE);

  const { proposalId } = await proposeOk(engine);
  const pending = await engine.rollback({ proposalId: proposalId as string, actor: 'ops', reason: 'why' });
  assert.equal(pending.ok, false);
  assert.equal(pending.detail, 'proposal is pending');
  await approveOk(engine, proposalId as string);
  const approved = await engine.rollback({ proposalId: proposalId as string, actor: 'ops', reason: 'why' });
  assert.equal(approved.ok, false);
  assert.equal(approved.detail, 'proposal is approved');

  await applyOk(engine, proposalId as string);
  const current = await engine.rollback({
    proposalId: proposalId as string, actor: 'ops', reason: 'why', toVersion: 2,
  });
  assert.equal(current.ok, false);
  assert.equal(current.detail, 'rollback target is not an earlier version');
  const missing = await engine.rollback({
    proposalId: proposalId as string, actor: 'ops', reason: 'why', toVersion: 99,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.detail, 'rollback target is not an earlier version');
  // Failed rollbacks leave the lineage untouched.
  assert.equal(engine.history()[0]!.versions.length, 2);
});

test('long notes and reasons are truncated at the contract bound', async () => {
  const { engine } = makeEngine();
  const { proposalId } = await proposeOk(engine);
  const longNote = 'n'.repeat(SKILL_EVOLUTION_DEFAULTS.maxNoteChars + 25);
  const approved = await engine.approve({ proposalId: proposalId as string, actor: 'reviewer', note: longNote });
  assert.equal(approved.ok, true);
  await engine.apply({ proposalId: proposalId as string });
  const longReason = 'r'.repeat(SKILL_EVOLUTION_DEFAULTS.maxNoteChars + 25);
  const rolled = await engine.rollback({ proposalId: proposalId as string, actor: 'ops', reason: longReason });
  assert.equal(rolled.ok, true);
  const versions = engine.history()[0]!.versions;
  assert.equal(versions[1]!.note?.length, SKILL_EVOLUTION_DEFAULTS.maxNoteChars);
  assert.equal(versions[2]!.note?.length, SKILL_EVOLUTION_DEFAULTS.maxNoteChars);
});

const recorder = (): {
  calls: unknown[];
  setReply: (next: () => unknown) => void;
  propose: (input: unknown) => unknown;
} => {
  const calls: unknown[] = [];
  let reply: () => unknown = () => ({ ok: true, admitted: true, id: 'mem-1' });
  return {
    calls,
    setReply: (next) => {
      reply = next;
    },
    propose: (input) => {
      calls.push(input);
      return reply();
    },
  };
};

test('apply proposes a deterministic memory note and degrades cleanly on every memory outcome', async () => {
  const memory = recorder();
  const { engine } = makeEngine({ memory });
  const { proposalId } = await proposeOk(engine);
  await approveOk(engine, proposalId as string);

  memory.setReply(() => ({ ok: true, admitted: true, id: 'mem-9' }));
  const admitted = await engine.apply({ proposalId: proposalId as string });
  assert.equal(admitted.ok, true);
  assert.deepEqual(admitted.memory, { admitted: true, id: 'mem-9' });
  assert.deepEqual(admitted.stages.map((s) => [s.stage, s.detail]), [
    ['authorize', `apply ${(proposalId as string).slice(0, 12)}`],
    ['memory', 'memory note admitted'],
    ['register', `registered ${String(admitted.digest).slice(0, 12)}`],
    ['record', `version 2 ${String(admitted.digest).slice(0, 12)}`],
  ]);
  assert.equal(memory.calls.length, 1);
  const call = memory.calls[0] as { text: string; id: string; context: Record<string, unknown> };
  assert.equal(call.id.startsWith('skill-evolution:'), true);
  assert.equal(call.id.endsWith(':2'), true);
  assert.equal(call.text.includes('evolved to version 2'), true);
  assert.equal(call.text.includes('orders-skill'), true);
  assert.deepEqual(call.context, {
    skillKey: (call.context as { skillKey: string }).skillKey,
    version: 2,
    digest: admitted.digest,
  });

  // Every failure shape leaves the proposal approved so a retry can succeed.
  const cases: Array<{ reply: () => unknown; code: string; detail: string }> = [
    {
      reply: () => {
        throw Object.assign(new Error('memory down'), { code: 'E_MEMORY_DOWN' });
      },
      code: 'E_MEMORY_DOWN',
      detail: 'memory down',
    },
    { reply: () => 'nope', code: NODE_ERRORS.MEMORY_FAILED, detail: 'memory propose returned a non-object' },
    { reply: () => ({ ok: false, code: 'E_MEMORY_QUOTA', cause: 'quota' }), code: 'E_MEMORY_QUOTA', detail: 'quota' },
    { reply: () => ({ ok: false }), code: NODE_ERRORS.MEMORY_FAILED, detail: 'memory propose degraded' },
    {
      reply: () => ({ ok: true, admitted: 'yes' }),
      code: NODE_ERRORS.MEMORY_FAILED,
      detail: 'memory propose result needs a boolean admitted',
    },
  ];
  for (const item of cases) {
    const { engine: fresh } = makeEngine({ memory });
    const proposal = await proposeOk(fresh);
    await approveOk(fresh, proposal.proposalId as string);
    memory.setReply(item.reply);
    const failed = await fresh.apply({ proposalId: proposal.proposalId as string });
    assert.equal(failed.ok, false);
    assert.equal(failed.stage, 'memory');
    assert.equal(failed.code, item.code);
    assert.equal(failed.detail, item.detail);
    assert.equal(failed.version, 2);
    const lineage = fresh.history();
    assert.equal(lineage.length, 1);
    assert.deepEqual(lineage[0]!.versions.map((v) => v.state), ['baseline'], 'memory refusal must not append a version');
  }

  // admitted:false and a non-string id are both recorded without refusal.
  const declined = await (async () => {
    const { engine: fresh } = makeEngine({ memory });
    const proposal = await proposeOk(fresh);
    await approveOk(fresh, proposal.proposalId as string);
    memory.setReply(() => ({ ok: true, admitted: false }));
    return fresh.apply({ proposalId: proposal.proposalId as string });
  })();
  assert.equal(declined.ok, true);
  assert.deepEqual(declined.memory, { admitted: false, id: null });
  assert.equal(declined.stages.find((s) => s.stage === 'memory')?.detail, 'memory note not admitted');

  const weirdId = await (async () => {
    const { engine: fresh } = makeEngine({ memory });
    const proposal = await proposeOk(fresh);
    await approveOk(fresh, proposal.proposalId as string);
    memory.setReply(() => ({ ok: true, admitted: true, id: 5 }));
    return fresh.apply({ proposalId: proposal.proposalId as string });
  })();
  assert.deepEqual(weirdId.memory, { admitted: true, id: null });
});

test('rollback proposes a memory note, degrades cleanly and leaves the lineage untouched on refusal', async () => {
  const memory = recorder();
  const { engine } = makeEngine({ memory });
  const { proposalId } = await proposeOk(engine);
  await approveOk(engine, proposalId as string);
  await applyOk(engine, proposalId as string);

  memory.setReply(() => ({ ok: false, code: 'E_MEMORY_QUOTA', cause: 'quota' }));
  const refused = await engine.rollback({ proposalId: proposalId as string, actor: 'ops', reason: 'regression' });
  assert.equal(refused.ok, false);
  assert.equal(refused.stage, 'memory');
  assert.equal(refused.code, 'E_MEMORY_QUOTA');
  assert.equal(engine.history()[0]!.versions.length, 2);

  memory.setReply(() => ({ ok: true, admitted: true, id: 'mem-10' }));
  const rolled = await engine.rollback({ proposalId: proposalId as string, actor: 'ops', reason: 'regression' });
  assert.equal(rolled.ok, true);
  assert.deepEqual(rolled.memory, { admitted: true, id: 'mem-10' });
  const lastCall = memory.calls.at(-1) as { text: string; id: string; context: Record<string, unknown> };
  assert.equal(lastCall.text.includes('rolled back to version 1'), true);
  assert.equal(lastCall.text.includes('regression'), true);
  assert.equal(lastCall.id.endsWith(':3'), true);
  assert.equal(lastCall.context.rollbackOf, 1);

  memory.setReply(() => ({ ok: true, admitted: false }));
  const declinedMemory = await engine.rollback({
    proposalId: proposalId as string, actor: 'ops', reason: 'again', toVersion: 2,
  });
  assert.equal(declinedMemory.ok, true);
  assert.deepEqual(declinedMemory.memory, { admitted: false, id: null });
  assert.equal(declinedMemory.stages.find((s) => s.stage === 'memory')?.detail, 'memory note not admitted');
});

test('history lists every lineage sorted by skill key and reports only accepted work', async () => {
  const { engine } = makeEngine();
  const one = await engine.propose({ skill: baseSkill('alpha'), proposals: [variantA], evaluate: scoreA });
  const two = await engine.propose({ skill: baseSkill('beta'), proposals: [variantA], evaluate: scoreA });
  assert.equal(one.ok, true);
  assert.equal(two.ok, true);
  const ignored = await engine.propose({ skill: baseSkill('gamma'), evaluate: () => 0.1 });
  assert.equal(ignored.ok, true);
  assert.equal(ignored.proposalId, null);

  await approveOk(engine, one.proposalId as string);
  await applyOk(engine, one.proposalId as string);
  await approveOk(engine, two.proposalId as string);
  await applyOk(engine, two.proposalId as string);
  const history = engine.history();
  assert.equal(history.length, 2);
  assert.equal(history[0]!.name, 'alpha');
  assert.equal(history[1]!.name, 'beta');
  assert.equal(history[0]!.skillKey < history[1]!.skillKey, true);
  assert.equal(Object.isFrozen(history), true);
});

test('approve accepts a typed decision input through the public surface', async () => {
  const { engine } = makeEngine();
  const { proposalId } = await proposeOk(engine);
  const input: SkillEvolutionDecisionInput = {
    proposalId: proposalId as string, actor: 'reviewer-typed', note: 'approved',
  };
  const result = await engine.approve(input);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'approved');
  assert.equal(result.actor, 'reviewer-typed');
});
