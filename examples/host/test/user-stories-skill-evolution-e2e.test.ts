// Self-improvement closed-loop user stories for the operon example host.
//
// Story: a host proposes a bounded skill refinement from a host-supplied
// held-out evaluator, a reviewer other than the author approves or rejects it,
// an approved proposal is registered as a new skill version, and a later
// rollback restores an earlier version. Every case drives the real node
// assembly, the real SkillWiki, the real skill review state machine, the real
// memory runtime and the public skill dispatcher. Evaluators here are
// deterministic host inputs, never product evaluation logic.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent as __agent, skills as __skills } from '@agentix-e/operon-runtime';
import {
  createSkillEvolution, SKILL_EVOLUTION_DEFAULTS, SKILL_EVOLUTION_SCHEMA, SKILL_EVOLUTION_STAGES,
} from '@agentix-e/operon-node';

type SkillInput = {
  path: string[];
  name: string;
  steps: Array<Record<string, unknown>>;
};

const skill = (name = 'orders-skill'): SkillInput => ({
  path: ['skills', 'demo', 'api', 'orders'],
  name,
  steps: [{ op: 'fetch' }, { op: 'verify' }, { op: 'post' }],
});

const improvement = { ops: [{ kind: 'replace', at: 1, step: { op: 'verify', v: 2 } }] };
const scoreImproved = (candidate: unknown): number => {
  const { steps } = candidate as { steps: Array<Record<string, unknown>> };
  return steps.some((step) => step.v === 2) ? 0.75 : 0.5;
};

const memoryRuntime = () => __agent.createMemoryRuntime({
  provider: __agent.createReferenceMemoryProvider({}),
});

type Proposal = Awaited<ReturnType<ReturnType<typeof createSkillEvolution>['propose']>>;

const propose = async (
  engine: ReturnType<typeof createSkillEvolution>,
  overrides: Record<string, unknown> = {},
): Promise<Proposal & { proposalId: string }> => {
  const result = await engine.propose({
    skill: skill(),
    proposals: [improvement],
    evaluate: scoreImproved,
    ...overrides,
  } as never);
  assert.equal(result.ok, true, `${String(result.code)} ${String(result.detail)}`);
  assert.equal(typeof result.proposalId, 'string');
  return result as Proposal & { proposalId: string };
};

test('user story: an approved self-improvement becomes the next skill version and rolls back', async () => {
  const wiki = new __skills.SkillWiki();
  const memory = memoryRuntime();
  const engine = createSkillEvolution({ wiki, memory });
  assert.equal(engine.schema, SKILL_EVOLUTION_SCHEMA);
  assert.deepEqual(engine.stages, SKILL_EVOLUTION_STAGES);

  const proposal = await propose(engine);
  assert.equal(wiki.list().length, 0, 'a proposal never writes the wiki');

  const approved = await engine.approve({
    proposalId: proposal.proposalId, actor: 'carol', note: 'held-out score lifted, approve',
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.state, 'approved');
  const applied = await engine.apply({ proposalId: proposal.proposalId });
  assert.equal(applied.ok, true, `${String(applied.code)} ${String(applied.detail)}`);
  assert.equal(applied.version, 2);
  assert.equal(applied.memory?.admitted, true);

  const node = wiki.get(applied.digest as string) as unknown as { steps: Array<Record<string, unknown>> };
  assert.deepEqual(node.steps.map((step) => step.op), ['fetch', 'verify', 'post']);
  assert.equal(node.steps[1]!.v, 2);
  const dispatcher = __skills.createSkillDispatcher(wiki);
  const hits = dispatcher.retrieve('orders fetch verify', { topK: 5 });
  assert.equal(hits.some((hit) => hit.digest === applied.digest), true);

  const rolled = await engine.rollback({
    proposalId: proposal.proposalId, actor: 'data-ops', reason: 'production regression',
  });
  assert.equal(rolled.ok, true, `${String(rolled.code)} ${String(rolled.detail)}`);
  assert.equal(rolled.version, 3);
  assert.equal(rolled.digest, proposal.baseDigest);
  assert.equal(rolled.restoredVersion, 1);
  const restored = wiki.get(rolled.digest as string) as unknown as { steps: Array<Record<string, unknown>> };
  assert.equal(restored.steps[1]!.v, undefined, 'rollback restores the baseline step');
  const history = engine.history()[0]!;
  assert.deepEqual(history.versions.map((entry) => [entry.version, entry.state]), [
    [1, 'baseline'], [2, 'applied'], [3, 'rollback'],
  ]);
});

test('user story: an author cannot approve their own improvement and the wiki stays empty', async () => {
  const wiki = new __skills.SkillWiki();
  const engine = createSkillEvolution({ wiki });
  const proposal = await propose(engine);

  const self = await engine.approve({
    proposalId: proposal.proposalId, actor: SKILL_EVOLUTION_DEFAULTS.author, note: 'ship it',
  });
  assert.equal(self.ok, false);
  assert.equal(self.code, 'E_REVIEW_SELF_REVIEW');
  assert.equal(wiki.list().length, 0);
  assert.deepEqual(engine.history()[0]!.versions.map((entry) => entry.state), ['baseline']);
  const early = await engine.apply({ proposalId: proposal.proposalId });
  assert.equal(early.ok, false);
  assert.equal(early.code, 'E_SKILL_REVIEW_REQUIRED');

  const approved = await engine.approve({ proposalId: proposal.proposalId, actor: 'carol', note: 'ok' });
  assert.equal(approved.ok, true);
  const second = await engine.approve({ proposalId: proposal.proposalId, actor: 'dave', note: 'again' });
  assert.equal(second.ok, false);
  assert.equal(second.detail, 'proposal is approved');
});

test('user story: a rejected improvement leaves the wiki and the applied lineage untouched', async () => {
  const wiki = new __skills.SkillWiki();
  const engine = createSkillEvolution({ wiki });
  const proposal = await propose(engine);
  const rejected = await engine.reject({
    proposalId: proposal.proposalId, actor: 'carol', note: 'behavior change is too risky',
  });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.state, 'rejected');
  assert.equal(wiki.list().length, 0);
  const refused = await engine.apply({ proposalId: proposal.proposalId });
  assert.equal(refused.ok, false);
  assert.equal(refused.detail, 'proposal is rejected');
  const rolled = await engine.rollback({ proposalId: proposal.proposalId, actor: 'ops', reason: 'undo' });
  assert.equal(rolled.ok, false);
  assert.deepEqual(engine.history()[0]!.versions.map((entry) => entry.state), ['baseline']);
});

test('user story: a proposal with no held-out lift never opens a review', async () => {
  const wiki = new __skills.SkillWiki();
  const engine = createSkillEvolution({ wiki });
  const flat = await engine.propose({
    skill: skill(), proposals: [improvement], evaluate: () => 0.5,
  });
  assert.equal(flat.ok, true);
  assert.equal(flat.accepted, 0);
  assert.equal(flat.rejected, 1);
  assert.equal(flat.proposalId, null);
  assert.equal(flat.reviewId, null);
  assert.deepEqual(engine.history(), []);
  assert.equal(wiki.list().length, 0);
});

test('user story: a second proposal from a stale baseline cannot overwrite the applied change', async () => {
  const wiki = new __skills.SkillWiki();
  const engine = createSkillEvolution({ wiki });
  const first = await propose(engine);
  const second = await propose(engine, {
    proposals: [{ ops: [{ kind: 'replace', at: 0, step: { op: 'fetch', w: 1 } }] }],
    evaluate: (candidate: unknown) => {
      const { steps } = candidate as { steps: Array<Record<string, unknown>> };
      return steps.some((step) => step.w === 1) ? 0.8 : 0.5;
    },
  });
  assert.notEqual(first.proposalId, second.proposalId);
  for (const proposal of [first, second]) {
    const approved = await engine.approve({ proposalId: proposal.proposalId, actor: 'carol', note: 'ok' });
    assert.equal(approved.ok, true);
  }
  const applied = await engine.apply({ proposalId: first.proposalId });
  assert.equal(applied.ok, true);
  const stale = await engine.apply({ proposalId: second.proposalId });
  assert.equal(stale.ok, false);
  assert.equal(stale.detail, 'baseline changed since the proposal');
  assert.equal(wiki.list().length, 1, 'only the applied version reaches the wiki');

  const rolled = await engine.rollback({
    proposalId: first.proposalId, actor: 'ops', reason: 'restore shared baseline',
  });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.digest, first.baseDigest);
  const secondApplied = await engine.apply({ proposalId: second.proposalId });
  assert.equal(secondApplied.ok, true, 'the rolled-back baseline accepts the other proposal');
  assert.equal(secondApplied.version, 4);
});

test('user story: memory notes record versions without leaking candidate step text or scores', async () => {
  const wiki = new __skills.SkillWiki();
  const notes: Array<{ text: string; id: string; context: Record<string, unknown> }> = [];
  const memory = {
    propose: (proposal: unknown) => {
      notes.push(proposal as { text: string; id: string; context: Record<string, unknown> });
      return { ok: true, admitted: true, id: `note-${notes.length}` };
    },
  };
  const engine = createSkillEvolution({ wiki, memory });
  const proposal = await propose(engine);
  await engine.approve({ proposalId: proposal.proposalId, actor: 'carol', note: 'ok' });
  const applied = await engine.apply({ proposalId: proposal.proposalId });
  assert.equal(applied.ok, true);
  await engine.rollback({ proposalId: proposal.proposalId, actor: 'ops', reason: 'regression' });
  assert.equal(notes.length, 2);
  for (const note of notes) {
    assert.equal(note.text.includes('verify'), false, 'candidate step text stays out of memory');
    assert.equal(note.text.includes('0.75'), false, 'evaluator scores stay out of memory');
    assert.equal(note.id.startsWith('skill-evolution:'), true);
  }
  assert.equal(notes[0]!.text.includes('version 2'), true);
  assert.equal(notes[1]!.text.includes('rolled back to version 1'), true);
  assert.equal(notes[1]!.context.rollbackOf, 1);
});

test('user story: fifty skills complete propose, approve, apply and rollback without a failure', async () => {
  const wiki = new __skills.SkillWiki();
  const engine = createSkillEvolution({ wiki });
  let applied = 0;
  let rolledBack = 0;
  for (let index = 0; index < 50; index += 1) {
    const name = `skill-${String(index).padStart(2, '0')}`;
    const proposal = await engine.propose({
      skill: skill(name),
      proposals: [improvement],
      evaluate: scoreImproved,
    } as never);
    assert.equal(proposal.ok, true);
    const approved = await engine.approve({
      proposalId: proposal.proposalId as string, actor: 'carol', note: 'held-out lift verified',
    });
    assert.equal(approved.ok, true);
    const appliedResult = await engine.apply({ proposalId: proposal.proposalId as string });
    assert.equal(appliedResult.ok, true);
    if (appliedResult.ok) applied += 1;
    const rolled = await engine.rollback({
      proposalId: proposal.proposalId as string, actor: 'ops', reason: 'batch drill',
    });
    assert.equal(rolled.ok, true);
    if (rolled.ok) rolledBack += 1;
  }
  assert.equal(applied, 50);
  assert.equal(rolledBack, 50);
  const history = engine.history();
  assert.equal(history.length, 50);
  for (const lineage of history) {
    assert.deepEqual(lineage.versions.map((entry) => entry.state), ['baseline', 'applied', 'rollback']);
  }
  assert.equal(wiki.list().length, 100, 'each lineage keeps both the candidate and the restored baseline');
});

test('user story: version records and results carry closed key sets', async () => {
  const wiki = new __skills.SkillWiki();
  const engine = createSkillEvolution({ wiki });
  const proposal = await propose(engine);
  assert.deepEqual(Object.keys(proposal).sort(), [
    'accepted', 'baseDigest', 'candidateDigest', 'code', 'detail', 'final', 'initial', 'ok',
    'proposalId', 'rejected', 'reviewId', 'skillKey', 'stage', 'stages', 'stepsAfter',
    'stepsBefore', 'suppressed',
  ]);
  await engine.approve({ proposalId: proposal.proposalId, actor: 'carol', note: 'ok' });
  await engine.apply({ proposalId: proposal.proposalId });
  await engine.rollback({ proposalId: proposal.proposalId, actor: 'ops', reason: 'rollback' });
  const version = engine.history()[0]!.versions[2]!;
  assert.deepEqual(Object.keys(version).sort(), [
    'actor', 'digest', 'fromDigest', 'note', 'proposalId', 'rollbackOf', 'state', 'version',
  ]);
});

test('user story: a durable state file carries the lineage and pending review across a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-skill-evolution-'));
  const statePath = join(dir, 'evolution-state.json');
  const store = {
    load: () => (readFileSync(statePath, 'utf8')),
    save: (state: unknown) => {
      const temp = `${statePath}.tmp`;
      writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
      writeFileSync(statePath, readFileSync(temp));
    },
  };
  // A missing file is a fresh store.
  const fresh = {
    load: () => {
      try {
        return JSON.parse(readFileSync(statePath, 'utf8')) as unknown;
      } catch {
        return undefined;
      }
    },
    save: store.save,
  };
  try {
    const firstWiki = new __skills.SkillWiki();
    const first = createSkillEvolution({ wiki: firstWiki, store: fresh });
    const proposed = await propose(first);
    assert.equal(firstWiki.list().length, 0);
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    assert.equal(raw.schema, 'operon.node.skill-evolution-state/v1');

    const secondWiki = new __skills.SkillWiki();
    const second = createSkillEvolution({ wiki: secondWiki, store: fresh });
    assert.equal(second.history().length, 1);
    assert.equal(second.history()[0]!.versions.length, 1);
    const approved = await second.approve({
      proposalId: proposed.proposalId, actor: 'carol', note: 'durable approval',
    });
    assert.equal(approved.ok, true);
    const applied = await second.apply({ proposalId: proposed.proposalId });
    assert.equal(applied.ok, true);
    assert.equal(applied.ok && applied.version, 2);
    assert.equal(secondWiki.list().length, 1, 'the restarted engine writes the registered candidate');

    const thirdWiki = new __skills.SkillWiki();
    const third = createSkillEvolution({ wiki: thirdWiki, store: fresh });
    const rolled = await third.rollback({
      proposalId: proposed.proposalId, actor: 'ops', reason: 'durable rollback',
    });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.ok && rolled.version, 3);
    assert.equal(rolled.ok && rolled.restoredVersion, 1);
    assert.deepEqual(
      third.history()[0]!.versions.map((entry) => entry.state),
      ['baseline', 'applied', 'rollback'],
    );
    assert.equal(thirdWiki.list().length, 1, 'the rollback restores the baseline into the wiki');

    const fourthWiki = new __skills.SkillWiki();
    const fourth = createSkillEvolution({ wiki: fourthWiki, store: fresh });
    assert.equal(fourth.history()[0]!.versions.length, 3);
    assert.equal(fourth.history()[0]!.versions[2]!.rollbackOf, 1);

    writeFileSync(statePath, '{not json', { mode: 0o600 });
    assert.throws(
      () => createSkillEvolution({ wiki: fourthWiki, store }),
      (error: unknown) => (error as { code?: string }).code === 'E_NODE_SKILL_EVOLUTION_STATE',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('user story: a host evaluator detail and preference sink feed the evolution loop opaquely', async () => {
  const wiki = new __skills.SkillWiki();
  const engine = createSkillEvolution({ wiki });
  const preferences: Array<Record<string, unknown>> = [];
  const proposal = await propose(engine, {
    taskDigest: 'heldout-suite',
    evaluateDetail: (candidate: unknown) => ({
      score: scoreImproved(candidate),
      criterion: scoreImproved(candidate) > 0.5 ? 'heldout-accuracy' : 'baseline',
    }),
    preferenceSink: (record: unknown) => preferences.push(record as Record<string, unknown>),
  });
  assert.equal(preferences.length, 1);
  const [record] = preferences;
  assert.equal(Object.isFrozen(record), true);
  assert.equal(record!.schema, __skills.SKILL_PREFERENCE_SCHEMA);
  assert.deepEqual(
    Object.keys(record!).sort(),
    ['aDigest', 'bDigest', 'criterion', 'outcome', 'pairId', 'schema', 'taskDigest'],
  );
  assert.equal(record!.outcome, 'b');
  assert.equal(record!.criterion, 'heldout-accuracy');
  assert.equal(record!.taskDigest, 'heldout-suite');
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes('orders-skill'), false);
  assert.equal(serialized.includes('verify'), false);
  assert.equal(serialized.includes('0.75'), false);

  const approved = await engine.approve({
    proposalId: proposal.proposalId, actor: 'carol', note: 'preference backed approval',
  });
  assert.equal(approved.ok, true);
  const applied = await engine.apply({ proposalId: proposal.proposalId });
  assert.equal(applied.ok, true);
  assert.equal((JSON.stringify(applied) + JSON.stringify(engine.history()) + JSON.stringify(wiki.list()))
    .includes('heldout-accuracy'), false);
});
