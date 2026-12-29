import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';
import {
  createSkillEvolution, NODE_ERRORS, PROPOSAL_STATES, SKILL_EVOLUTION_SCHEMA,
  SKILL_EVOLUTION_STATE_SCHEMA,
} from '../dist/index.js';
import type { SkillEvolution, SkillEvolutionProposalResult } from '../dist/index.js';
import { NodeError } from '../dist/errors.js';

const isNode = (code: string) => (error: unknown): boolean =>
  error instanceof NodeError && error.code === code;

const baseSkill = (name = 'orders-skill'): Record<string, unknown> => ({
  path: ['skills', 'demo', 'api', 'orders'],
  name,
  steps: [{ op: 'fetch' }, { op: 'verify' }, { op: 'post' }],
});

const variantA = { ops: [{ kind: 'replace', at: 1, step: { op: 'verify', v: 2 } }] };
const scoreA = (skill: unknown): number => {
  const { steps } = skill as { steps: Array<Record<string, unknown>> };
  return steps.some((step) => step.v === 2) ? 0.75 : 0.5;
};

const makeWiki = () => new __skills.SkillWiki();

interface MemoryStore {
  load(): unknown;
  save(state: unknown): void;
  saved(): unknown;
  setFail(fail: boolean): void;
  saves: number;
}

const clone = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const makeStore = (initial?: unknown): MemoryStore => {
  let state: unknown = initial;
  let fail = false;
  let saves = 0;
  return {
    load: () => state,
    save: (next: unknown) => {
      if (fail) throw new Error('disk full');
      saves += 1;
      state = clone(next);
    },
    saved: () => state,
    setFail: (next: boolean) => { fail = next; },
    get saves() { return saves; },
  };
};

const proposeOk = async (engine: SkillEvolution): Promise<string> => {
  const result: SkillEvolutionProposalResult = await engine.propose({
    skill: baseSkill(),
    proposals: [variantA],
    evaluate: scoreA,
  });
  assert.equal(result.ok, true, `${String(result.code)} ${String(result.detail)}`);
  assert.equal(typeof result.proposalId, 'string');
  return result.proposalId as string;
};

test('store option is validated and a load failure refuses construction', () => {
  assert.throws(
    () => createSkillEvolution({ wiki: makeWiki(), store: {} } as never),
    isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT),
  );
  assert.throws(
    () => createSkillEvolution({ wiki: makeWiki(), store: { load: () => undefined } } as never),
    isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT),
  );
  assert.throws(
    () => createSkillEvolution({ wiki: makeWiki(), store: 'nope' } as never),
    isNode(NODE_ERRORS.SKILL_EVOLUTION_INPUT),
  );
  const broken = {
    load: () => { throw new Error('io exploded'); },
    save: () => undefined,
  };
  assert.throws(
    () => createSkillEvolution({ wiki: makeWiki(), store: broken } as never),
    (error: unknown) => error instanceof NodeError
      && error.code === NODE_ERRORS.SKILL_EVOLUTION_STATE
      && error.message.includes('io exploded'),
  );
});

test('a fresh store loads empty state and records a schema-tagged snapshot on each mutation', async () => {
  const store = makeStore(undefined);
  const engine = createSkillEvolution({ wiki: makeWiki(), store } as never);
  assert.deepEqual(engine.history(), []);
  assert.equal(SKILL_EVOLUTION_STATE_SCHEMA, 'operon.node.skill-evolution-state/v1');
  assert.deepEqual(PROPOSAL_STATES, ['pending', 'approved', 'rejected', 'applied']);
  assert.equal(SKILL_EVOLUTION_SCHEMA, 'operon.node.skill-evolution/v1');

  const proposalId = await proposeOk(engine);
  const afterPropose = store.saved() as Record<string, unknown>;
  assert.equal(afterPropose.schema, SKILL_EVOLUTION_STATE_SCHEMA);
  assert.equal((afterPropose.lineages as unknown[]).length, 1);
  assert.equal((afterPropose.proposals as unknown[]).length, 1);

  assert.equal((await engine.approve({ proposalId, actor: 'reviewer', note: 'ok' })).ok, true);
  assert.equal((await engine.apply({ proposalId })).ok, true);
  const afterApply = store.saved() as Record<string, unknown>;
  const lineage = (afterApply.lineages as Array<{ versions: unknown[] }>)[0]!;
  assert.equal(lineage.versions.length, 2);
  assert.equal((afterApply.proposals as Array<{ state: string }>)[0]!.state, 'applied');
  assert.equal(store.saves, 3);
});

test('lineage, skills and proposals survive a restart into a new engine', async () => {
  const store = makeStore();
  const first = createSkillEvolution({ wiki: makeWiki(), store } as never);
  const proposalId = await proposeOk(first);
  assert.equal((await first.approve({ proposalId, actor: 'reviewer', note: 'ok' })).ok, true);
  assert.equal((await first.apply({ proposalId })).ok, true);

  const second = createSkillEvolution({ wiki: makeWiki(), store } as never);
  const history = second.history();
  assert.equal(history.length, 1);
  assert.deepEqual(history[0]!.versions.map((v) => [v.version, v.state]), [[1, 'baseline'], [2, 'applied']]);
  assert.equal(history[0]!.versions[1]!.actor, 'reviewer');
  assert.equal(history[0]!.versions[1]!.note, 'ok');

  // The proposal id is still known after restart and the lineage is applied.
  const repeated = await second.apply({ proposalId });
  assert.equal(repeated.ok, false);
  assert.equal(repeated.code, NODE_ERRORS.SKILL_EVOLUTION_STATE);
  assert.equal(repeated.detail, 'proposal is applied');

  const rolled = await second.rollback({ proposalId, actor: 'ops', reason: 'regression' });
  assert.equal(rolled.ok, true, `${String(rolled.code)} ${String(rolled.detail)}`);
  assert.equal(rolled.version, 3);
  assert.equal(rolled.restoredVersion, 1);
  const third = createSkillEvolution({ wiki: makeWiki(), store } as never);
  assert.deepEqual(
    third.history()[0]!.versions.map((v) => [v.version, v.state, v.rollbackOf]),
    [[1, 'baseline', null], [2, 'applied', null], [3, 'rollback', 1]],
  );
});

test('a pending proposal can be approved and applied after a restart', async () => {
  const store = makeStore();
  const first = createSkillEvolution({ wiki: makeWiki(), store } as never);
  const proposalId = await proposeOk(first);

  const second = createSkillEvolution({ wiki: makeWiki(), store } as never);
  const approved = await second.approve({ proposalId, actor: 'reviewer-2', note: 'after restart' });
  assert.equal(approved.ok, true, `${String(approved.code)} ${String(approved.detail)}`);
  assert.equal(approved.state, 'approved');

  const third = createSkillEvolution({ wiki: makeWiki(), store } as never);
  const applied = await third.apply({ proposalId });
  assert.equal(applied.ok, true, `${String(applied.code)} ${String(applied.detail)}`);
  assert.equal(applied.version, 2);
  assert.equal(third.history()[0]!.versions[1]!.actor, 'reviewer-2');
});

test('a rejected proposal stays rejected across restarts', async () => {
  const store = makeStore();
  const first = createSkillEvolution({ wiki: makeWiki(), store } as never);
  const proposalId = await proposeOk(first);
  assert.equal((await first.reject({ proposalId, actor: 'reviewer', note: 'no' })).ok, true);

  const second = createSkillEvolution({ wiki: makeWiki(), store } as never);
  const again = await second.approve({ proposalId, actor: 'reviewer-2', note: 'late' });
  assert.equal(again.ok, false);
  assert.equal(again.detail, 'proposal is rejected');
  const apply = await second.apply({ proposalId });
  assert.equal(apply.ok, false);
  assert.equal(apply.detail, 'proposal is rejected');
});

test('a refused save reverts the mutation at propose, approve, apply and rollback', async () => {
  const store = makeStore();
  const engine = createSkillEvolution({ wiki: makeWiki(), store } as never);

  store.setFail(true);
  const refusedPropose = await engine.propose({ skill: baseSkill(), proposals: [variantA], evaluate: scoreA });
  assert.equal(refusedPropose.ok, false);
  assert.equal(refusedPropose.stage, 'review');
  assert.equal(refusedPropose.code, NODE_ERRORS.SKILL_EVOLUTION_STATE);
  assert.deepEqual(engine.history(), []);

  store.setFail(false);
  const proposalId = await proposeOk(engine);

  store.setFail(true);
  const refusedApprove = await engine.approve({ proposalId, actor: 'reviewer', note: 'ok' });
  assert.equal(refusedApprove.ok, false);
  assert.equal(refusedApprove.stage, 'decide');
  assert.equal(refusedApprove.code, NODE_ERRORS.SKILL_EVOLUTION_STATE);

  store.setFail(false);
  const approved = await engine.approve({ proposalId, actor: 'reviewer', note: 'ok' });
  assert.equal(approved.ok, true, 'approval is retryable after the reverted save');

  store.setFail(true);
  const refusedApply = await engine.apply({ proposalId });
  assert.equal(refusedApply.ok, false);
  assert.equal(refusedApply.stage, 'record');
  assert.equal(refusedApply.code, NODE_ERRORS.SKILL_EVOLUTION_STATE);
  assert.equal(engine.history()[0]!.versions.length, 1, 'failed save leaves the lineage at baseline');

  store.setFail(false);
  const applied = await engine.apply({ proposalId });
  assert.equal(applied.ok, true, `${String(applied.code)} ${String(applied.detail)}`);
  assert.equal(applied.version, 2);

  store.setFail(true);
  const refusedRollback = await engine.rollback({ proposalId, actor: 'ops', reason: 'lag' });
  assert.equal(refusedRollback.ok, false);
  assert.equal(refusedRollback.stage, 'record');
  assert.equal(refusedRollback.code, NODE_ERRORS.SKILL_EVOLUTION_STATE);
  assert.equal(engine.history()[0]!.versions.length, 2);
});

test('malformed persisted state is refused with the state code', async () => {
  const store = makeStore();
  const engine = createSkillEvolution({ wiki: makeWiki(), store } as never);
  const proposalId = await proposeOk(engine);
  assert.equal((await engine.approve({ proposalId, actor: 'reviewer', note: 'ok' })).ok, true);
  assert.equal((await engine.apply({ proposalId })).ok, true);
  const valid = clone(store.saved()) as Record<string, unknown>;
  const lineage = (valid.lineages as Array<Record<string, unknown>>)[0]!;
  const version = (lineage.versions as Array<Record<string, unknown>>)[0]!;
  const proposal = (valid.proposals as Array<Record<string, unknown>>)[0]!;
  const skillDigest = Object.keys(valid.skills as Record<string, unknown>)[0]!;

  const cases: Array<[string, (state: Record<string, unknown>) => unknown]> = [
    ['non-object', () => 'state'],
    ['wrong schema', (s) => ({ ...s, schema: 'other/v1' })],
    ['missing arrays', (s) => ({ ...s, lineages: 'no' })],
    ['lineage not object', (s) => ({ ...s, lineages: [7] })],
    ['lineage empty key', (s) => ({ ...s, lineages: [{ ...lineage, skillKey: '' }] })],
    ['lineage empty path', (s) => ({ ...s, lineages: [{ ...lineage, path: [] }] })],
    ['lineage bad path', (s) => ({ ...s, lineages: [{ ...lineage, path: [1] }] })],
    ['lineage empty name', (s) => ({ ...s, lineages: [{ ...lineage, name: '' }] })],
    ['lineage empty versions', (s) => ({ ...s, lineages: [{ ...lineage, versions: [] }] })],
    ['version not object', (s) => ({ ...s, lineages: [{ ...lineage, versions: [1] }] })],
    ['version zero', (s) => ({ ...s, lineages: [{ ...lineage, versions: [{ ...version, version: 0 }] }] })],
    ['version bad state', (s) => ({ ...s, lineages: [{ ...lineage, versions: [{ ...version, state: 'x' }] }] })],
    ['version empty digest', (s) => ({ ...s, lineages: [{ ...lineage, versions: [{ ...version, digest: '' }] }] })],
    ['version bad proposalId', (s) => ({ ...s, lineages: [{ ...lineage, versions: [{ ...version, proposalId: 7 }] }] })],
    ['version bad fromDigest', (s) => ({ ...s, lineages: [{ ...lineage, versions: [{ ...version, fromDigest: 7 }] }] })],
    ['version bad rollbackOf', (s) => ({ ...s, lineages: [{ ...lineage, versions: [{ ...version, rollbackOf: 0 }] }] })],
    ['version bad actor', (s) => ({ ...s, lineages: [{ ...lineage, versions: [{ ...version, actor: 7 }] }] })],
    ['version bad note', (s) => ({ ...s, lineages: [{ ...lineage, versions: [{ ...version, note: 7 }] }] })],
    ['skill invalid', (s) => ({ ...s, skills: { [skillDigest]: { name: 'x' } } })],
    ['proposal not object', (s) => ({ ...s, proposals: [7] })],
    ['proposal empty id', (s) => ({ ...s, proposals: [{ ...proposal, id: '' }] })],
    ['proposal empty path', (s) => ({ ...s, proposals: [{ ...proposal, path: [] }] })],
    ['proposal bad counts', (s) => ({ ...s, proposals: [{ ...proposal, accepted: -1 }] })],
    ['proposal bad score', (s) => ({ ...s, proposals: [{ ...proposal, initial: 'x' }] })],
    ['proposal bad revision', (s) => ({ ...s, proposals: [{ ...proposal, revision: -1 }] })],
    ['proposal bad revision type', (s) => ({ ...s, proposals: [{ ...proposal, revision: '1' }] })],
    ['proposal bad state', (s) => ({ ...s, proposals: [{ ...proposal, state: 'weird' }] })],
    ['proposal bad approver', (s) => ({ ...s, proposals: [{ ...proposal, approvedBy: 7 }] })],
    ['proposal bad note', (s) => ({ ...s, proposals: [{ ...proposal, approvalNote: 7 }] })],
    ['proposal decided without approver', (s) => ({ ...s, proposals: [{ ...proposal, approvedBy: null }] })],
    ['proposal review mismatch', (s) => ({ ...s, proposals: [{ ...proposal, reviewId: 'skill-review:other' }] })],
    ['proposal approval not replayable', (s) => ({
      ...s,
      proposals: [{ ...proposal, approvedBy: proposal.author, approvalNote: 'self' }],
    })],
  ];
  for (const [label, mutate] of cases) {
    const broken = makeStore(mutate(clone(valid) as Record<string, unknown>));
    assert.throws(
      () => createSkillEvolution({ wiki: makeWiki(), store: broken } as never),
      isNode(NODE_ERRORS.SKILL_EVOLUTION_STATE),
      label,
    );
  }
});

test('a pending proposal stays pending after a restart while the lineage is visible', async () => {
  const store = makeStore();
  const engine = createSkillEvolution({ wiki: makeWiki(), store } as never);
  const proposalId = await proposeOk(engine);
  const restored = createSkillEvolution({ wiki: makeWiki(), store } as never);
  assert.equal(restored.history().length, 1);
  assert.equal(restored.history()[0]!.versions.length, 1);
  const idle = await restored.apply({ proposalId });
  assert.equal(idle.ok, false);
  assert.equal(idle.detail, 'proposal has not been approved');
});
