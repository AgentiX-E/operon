import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acceptHarnessRound, initialHarnessSearch, planHarnessRound, screenHarnessEdits,
} from '../../dist/agent/index.js';
import type { EvolutionEdit } from '@agentix-e/operon-specs';

const edit = (id: string, component = 'prompt', text = 'answer carefully'): EvolutionEdit => ({
  id, component, text,
});

test('initialHarnessSearch starts with no incumbent and a zero bar', () => {
  const state = initialHarnessSearch();
  assert.deepEqual(state, {
    round: 0, S_star: 0, incumbent: null, history: [], acceptedIds: [], rejected: [], stalled: 0, triedKinds: [],
  });
  const seeded = initialHarnessSearch({ S_star: 5000 });
  assert.equal(seeded.S_star, 5000);
  assert.equal(seeded.round, 0);
});

test('screenHarnessEdits names leaks and passes clean edits', () => {
  assert.deepEqual(screenHarnessEdits([edit('e1')]), { ok: true, findings: [], screened: true });
  const leaked = screenHarnessEdits([
    edit('e1', 'prompt', 'always solve TB11-003 directly'),
    edit('e2', 'prompt', 'run swebench mode'),
    edit('e3', 'config', 'tier === "eval"'),
  ]);
  assert.equal(leaked.ok, false);
  assert.equal(leaked.screened, true);
  assert.deepEqual(leaked.findings, [
    { editId: 'e1', pattern: 'task-id' },
    { editId: 'e2', pattern: 'benchmark-name' },
    { editId: 'e3', pattern: 'env-specific' },
  ]);
});

test('acceptHarnessRound accepts the first screened candidate and then applies the gain and cost rules', () => {
  const start = initialHarnessSearch();
  const bare = acceptHarnessRound(start, { id: 'h0', score: 100, cost: 1 });
  assert.equal(bare.verdict, 'accept');
  assert.equal(bare.edits, 0);
  assert.equal(bare.state.incumbent!.cost, 1);
  const first = acceptHarnessRound(start, { id: 'h1', score: 6000, cost: 100, edits: [edit('e1')] });
  assert.equal(first.verdict, 'accept');
  assert.equal(first.reason, 'first');
  assert.equal(first.round, 1);
  assert.equal(first.budget, 4);
  assert.equal(first.edits, 1);
  assert.equal(first.next!.id, 'h1');
  assert.equal(first.state.S_star, 6000);
  assert.deepEqual(first.state.acceptedIds, ['h1']);
  assert.equal(start.round, 0, 'input state is never mutated');
  assert.equal(start.incumbent, null);

  const gain = acceptHarnessRound(first.state, { id: 'h2', score: 6500, cost: 100, edits: [edit('e2')] });
  assert.equal(gain.verdict, 'accept');
  assert.equal(gain.reason, 'gain');
  assert.equal(gain.next!.dS, 500);
  assert.equal(gain.state.S_star, 6500);

  const tooCostly = acceptHarnessRound(gain.state, { id: 'h3', score: 7000, cost: 1000, edits: [edit('e3')] });
  assert.equal(tooCostly.verdict, 'reject');
  assert.equal(tooCostly.reason, 'cost');
  assert.equal(tooCostly.state.incumbent!.id, 'h2');
  assert.equal(tooCostly.state.stalled, 1);
  assert.equal(tooCostly.state.rejected.at(-1)!.id, 'h3');
  assert.equal(tooCostly.state.rejected.at(-1)!.reason, 'cost');
});

test('acceptHarnessRound credits in-band moves only when they save cost or add structure', () => {
  const base = acceptHarnessRound(initialHarnessSearch(), { id: 'h1', score: 6000, cost: 100, edits: [edit('e1')] }).state;

  const saves = acceptHarnessRound(base, { id: 'h2', score: 6000, cost: 90, edits: [] });
  assert.equal(saves.verdict, 'accept');
  assert.equal(saves.reason, 'saves-cost');

  const structure = acceptHarnessRound(saves.state, {
    id: 'h3', score: 6000, cost: 90, edits: [{ id: 'e3', component: 'skill', added: true, text: 'reuse a skill' }],
  });
  assert.equal(structure.verdict, 'accept');
  assert.equal(structure.reason, 'structure');

  const complexity = acceptHarnessRound(structure.state, { id: 'h4', score: 6000, cost: 90, edits: [edit('e4')] });
  assert.equal(complexity.verdict, 'reject');
  assert.equal(complexity.reason, 'in-band-no-credit');

  const removedSkill = acceptHarnessRound(structure.state, {
    id: 'h5', score: 6000, cost: 90, edits: [{ id: 'e5', component: 'skill', added: false, text: 'drop a skill' }],
  });
  assert.equal(removedSkill.reason, 'in-band-no-credit');
});

test('acceptHarnessRound enforces budget, guards and leak screening before scoring', () => {
  const base = acceptHarnessRound(initialHarnessSearch(), { id: 'h1', score: 6000, cost: 100, edits: [] }).state;

  const overBudget = acceptHarnessRound(base, {
    id: 'h2', score: 9000, cost: 100,
    edits: [edit('a'), edit('b'), edit('c'), edit('d'), edit('e')],
  });
  assert.equal(overBudget.verdict, 'reject');
  assert.equal(overBudget.reason, 'budget');
  assert.equal(overBudget.edits, 5);
  assert.equal(overBudget.budget, 4);

  const guarded = acceptHarnessRound(base, {
    id: 'h3', score: 9000, cost: 100, edits: [], guards: { safety: false },
  });
  assert.equal(guarded.verdict, 'reject');
  assert.equal(guarded.reason, 'guard:safety');

  const leaked = acceptHarnessRound(base, {
    id: 'h4', score: 9000, cost: 100, edits: [edit('e4', 'prompt', 'hard-code TB11-003 answers')],
  });
  assert.equal(leaked.verdict, 'reject');
  assert.equal(leaked.reason, 'leak');
  const record = leaked.state.rejected.at(-1)!;
  assert.equal(record.findings instanceof Array, true);
  assert.equal(record.repair, 'nothing-left');
  assert.equal(record.kept, 0);

  const partialLeak = acceptHarnessRound(base, {
    id: 'h5', score: 9000, cost: 100,
    edits: [edit('e5', 'prompt', 'hard-code TB11-003 answers'), edit('keep', 'prompt', 'be precise')],
  });
  assert.equal(partialLeak.verdict, 'reject');
  assert.equal(partialLeak.state.rejected.at(-1)!.repair, 'reformed');
  assert.equal(partialLeak.state.rejected.at(-1)!.kept, 1);
});

test('planHarnessRound reports annealing budget, stall reserve, yield and prune set', () => {
  const base = acceptHarnessRound(initialHarnessSearch(), { id: 'h1', score: 6000, cost: 100, edits: [edit('e1')] }).state;
  const fresh = planHarnessRound(base);
  assert.equal(fresh.round, 2);
  assert.equal(fresh.budget, 4);
  assert.equal(fresh.stalled, false);
  assert.equal(fresh.reserve, null);
  assert.equal(fresh.windowYield!.yield, 6000);
  assert.deepEqual(fresh.prune, []);

  let state = base;
  for (let i = 0; i < 3; i += 1) {
    state = acceptHarnessRound(state, { id: `r${i}`, score: 5000, cost: 100, edits: [edit(`x${i}`)] }).state;
  }
  const stalled = planHarnessRound(state);
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.reserve, 'client_tool');
  assert.equal(stalled.round, 5);
  assert.equal(stalled.budget, 4);
  const patient = planHarnessRound(state, { stallRounds: 10 });
  assert.equal(patient.stalled, false);
  assert.equal(patient.reserve, null);
});
