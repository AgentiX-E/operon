import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPONENTS, STRUCTURAL, RRSI, annealBudget, normalizeEdit, screenBeforeScore,
  boundedRepair, ledgerYield, componentCredit, pruneSet, noiseFloor, allowedCost,
  initialState, selectRound, proposerPlan,
} from '../dist/index.js';
import type {
  EvolutionCandidate, EvolutionEdit, LedgerEntry, SearchState,
} from '../dist/index.js';

const edit = (over: { readonly id: string } & Record<string, unknown>): EvolutionEdit => ({
  component: 'prompt',
  ...over,
}) as unknown as EvolutionEdit;

const candidate = (
  over: Record<string, unknown> & { readonly id?: string } = {},
): EvolutionCandidate => ({
  id: 'c1',
  score: 5000,
  cost: 1000,
  edits: [edit({ id: 'e1' })],
  screened: true,
  ...over,
}) as EvolutionCandidate;

const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
};

test('policy table, annealing budget and custom round schedules', () => {
  assert.equal(COMPONENTS.length, 9);
  assert.deepEqual([...STRUCTURAL], ['client_tool', 'skill', 'memory', 'subagent']);
  assert.equal(RRSI.rounds, 20);
  assert.equal(RRSI.budgetTable.length, 20);
  assert.equal(RRSI.budgetTable.filter((value) => value === 4).length, 8);
  assert.equal(RRSI.budgetTable.filter((value) => value === 3).length, 5);
  assert.equal(RRSI.budgetTable.filter((value) => value === 2).length, 7);
  assert.deepEqual(Array.from({ length: 20 }, (_, index) => annealBudget(index + 1)), [...RRSI.budgetTable]);
  assert.equal(annealBudget(21), 2);

  assert.equal(annealBudget(1, 5), 4);
  assert.equal(annealBudget(3, 5), 3);
  assert.equal(annealBudget(5, 5), 2);
  assert.equal(annealBudget(9, 1), 4);
  assert.throws(() => annealBudget(0), RangeError);
  assert.throws(() => annealBudget(1.5), RangeError);
  assert.throws(() => annealBudget(1, 0), RangeError);

  let seed = 7;
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed;
  };
  for (let index = 0; index < 2000; index += 1) {
    const t = 1 + (next() % 20);
    const budget = annealBudget(t);
    assert.ok(budget >= 2 && budget <= 4);
    if (t > 1) assert.ok(budget <= annealBudget(t - 1));
    assert.equal(annealBudget(t), budget);
  }
});

test('normalizeEdit reads kind from the touched components', () => {
  const structural = normalizeEdit(edit({ id: 'e1', components: ['skill'], kind: 'parametric', text: 'use the tool' }));
  assert.equal(structural.kind, 'structural');
  assert.equal(structural.structural, true);
  assert.equal(structural.relabelled, true);
  assert.equal(structural.component, 'skill');
  assert.equal(structural.text, 'use the tool');
  assert.equal('value' in structural, false);

  const parametric = normalizeEdit(edit({ id: 'e2', component: 'prompt', kind: 'parametric' }));
  assert.equal(parametric.kind, 'parametric');
  assert.equal(parametric.relabelled, false);
  assert.deepEqual(parametric.components, ['prompt']);

  const unlabelled = normalizeEdit(edit({ id: 'e3', component: 'memory' }));
  assert.equal(unlabelled.kind, 'structural');
  assert.equal(unlabelled.relabelled, true);

  const emptyList = normalizeEdit(edit({ id: 'e4', components: [], component: 'config' }));
  assert.deepEqual(emptyList.components, ['config']);
  assert.equal(emptyList.kind, 'parametric');

  const bare = normalizeEdit(edit({ id: 'e5', component: undefined, value: { x: 1 }, added: false }));
  assert.deepEqual(bare.components, ['prompt']);
  assert.deepEqual(bare.value, { x: 1 });
  assert.equal(bare.added, false);
});

test('screenBeforeScore detects leak patterns and passes clean entries', () => {
  const clean = screenBeforeScore([edit({ id: 'e1', text: 'be concise' })]);
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.findings, []);
  assert.equal(clean.screened, true);

  const taskId = screenBeforeScore([edit({ id: 'e1', text: 'solve TB12-345 exactly' })]);
  assert.deepEqual(taskId.findings, [{ editId: 'e1', pattern: 'task-id' }]);

  const benchmark = screenBeforeScore([edit({ id: 'e2', component: undefined, text: undefined, value: { prompt: 'run swe-bench' } })]);
  assert.deepEqual(benchmark.findings, [{ editId: 'e2', pattern: 'benchmark-name' }]);

  const env = screenBeforeScore([edit({ id: 'e3', text: "tier === 'eval' branch" })]);
  assert.deepEqual(env.findings, [{ editId: 'e3', pattern: 'env-specific' }]);
  assert.equal(env.ok, false);

  const empty = screenBeforeScore([edit({ id: 'e4', component: undefined, text: undefined })]);
  assert.equal(empty.ok, true);
});

test('boundedRepair keeps unaccused edits and refuses an empty remainder', () => {
  const entries = [edit({ id: 'e1', text: 'a' }), edit({ id: 'e2', text: 'b' })];
  const partial = boundedRepair(entries, [{ editId: 'e1', pattern: 'task-id' }]);
  assert.deepEqual(partial.kept.map((entry) => entry.id), ['e2']);
  assert.deepEqual(partial.removed, ['e1']);
  assert.equal(partial.ok, true);
  assert.equal(partial.reason, 'reformed');

  const empty = boundedRepair(entries, [
    { editId: 'e1', pattern: 'task-id' },
    { editId: 'e2', pattern: 'task-id' },
  ]);
  assert.deepEqual(empty.kept, []);
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'nothing-left');
});

test('ledgerYield, componentCredit and pruneSet freeze recent credit', () => {
  assert.equal(ledgerYield([]), null);
  const history: LedgerEntry[] = [
    { component: 'prompt', yield: 420, costDelta: 0.2 },
    { component: 'prompt', yield: -80, costDelta: -0.1 },
    { component: 'config', yield: 40 },
    { component: 'skill', yield: -20, costDelta: 0 },
    { component: 'skill', yield: 10, costDelta: 0.05 },
  ];
  assert.equal(ledgerYield(history)?.yield, 40);
  assert.equal(ledgerYield(history, 2)?.component, 'skill');
  assert.equal(ledgerYield(history, 2)?.yield, 10);

  const credit = componentCredit(history);
  assert.equal(credit.prompt?.yield, 340);
  assert.equal(credit.prompt?.rounds, 2);
  assert.equal(credit.config?.yield, 40);
  assert.equal(credit.config?.costDelta, 0);
  assert.equal(credit.prompt?.costDelta, 0.1);
  assert.equal(credit.memory?.rounds, 0);

  const extra = componentCredit([
    { components: ['custom', 'prompt'], yield: 5, costDelta: 1 },
    { component: 'prompt', yield: 1 },
    { yield: 9 },
  ]);
  assert.equal(extra.custom?.yield, 5);
  assert.equal(extra.prompt?.yield, 6);
  assert.equal(extra.prompt?.rounds, 2);

  assert.deepEqual(pruneSet(history), ['skill']);
  assert.deepEqual(pruneSet(history, { window: 1 }), []);
  assert.deepEqual(pruneSet([
    { component: 'prompt', yield: 5 },
    { component: 'prompt', yield: -10 },
    { component: 'config', yield: 0 },
    { components: ['skill'], yield: -1 },
    { yield: -3 },
  ]), ['config', 'skill']);
  assert.deepEqual(pruneSet([]), []);
});

test('noiseFloor derives the floor from null differences', () => {
  assert.equal(noiseFloor([]), 0);
  assert.equal(noiseFloor([10]), 0);
  assert.equal(noiseFloor([10, 20]), 14.14);
  assert.equal(noiseFloor([10, 20], 1), 7.07);
  assert.equal(noiseFloor([10, 10, 10]), 0);
});

test('allowedCost scales with gain and honours policy overrides', () => {
  assert.equal(Math.round(allowedCost(1000, 390)), 1841);
  assert.equal(Math.round(allowedCost(1000, -50)), 1100);
  assert.equal(allowedCost(1000, 100, { beta0: 0, beta1: 0 }), 1000);
  assert.equal(allowedCost(2000, 100, { beta0: 0.05, beta1: 1 }), 2000 * (1 + 0.05 + 0.01));
});

test('selectRound rejects over-budget, unscreened and leaked candidates', () => {
  const start = initialState();
  const overBudget = selectRound(start, candidate({
    edits: [1, 2, 3, 4, 5].map((index) => edit({ id: `e${index}` })),
  }));
  assert.equal(overBudget.verdict, 'reject');
  assert.equal(overBudget.reason, 'budget');
  assert.equal(overBudget.budget, 4);
  assert.equal(overBudget.edits, 5);
  assert.equal(overBudget.state.round, 1);
  assert.equal(overBudget.state.stalled, 1);
  assert.deepEqual(overBudget.state.rejected[0], { id: 'c1', reason: 'budget', budget: 4, edits: 5 });

  const unscreened = selectRound(start, candidate({ screened: false }));
  assert.equal(unscreened.reason, 'unscreened');

  const leaked = selectRound(start, candidate({
    edits: [edit({ id: 'e1' }), edit({ id: 'e2' })],
    screen: { ok: false, findings: [{ editId: 'e1', pattern: 'task-id' }], screened: true },
  }));
  assert.equal(leaked.reason, 'leak');
  assert.deepEqual(leaked.state.rejected[0], {
    id: 'c1', reason: 'leak',
    findings: [{ editId: 'e1', pattern: 'task-id' }], repair: 'reformed', kept: 1,
  });

  const cleanScreen = selectRound(start, candidate({
    screen: { ok: true, findings: [], screened: true },
  }));
  assert.equal(cleanScreen.verdict, 'accept');

  const guarded = selectRound(start, candidate({
    score: 10000,
    guards: { format: true, 'format-error': false },
  }));
  assert.equal(guarded.verdict, 'reject');
  assert.equal(guarded.reason, 'guard:format-error');
  assert.equal(guarded.state.rejected[0]?.reason, 'guard:format-error');

  const customRounds = selectRound(start, candidate({
    edits: [edit({ id: 'e1' }), edit({ id: 'e2' })],
  }), { round: 3, allow: { rounds: 3 } });
  assert.equal(customRounds.verdict, 'accept');
  assert.equal(customRounds.budget, 2);
});

test('selectRound first acceptance, gain, cost and in-band rules shape the incumbent', () => {
  const empty = selectRound(deepFreeze(initialState()), candidate({ edits: undefined }));
  assert.equal(empty.verdict, 'accept');
  assert.equal(empty.reason, 'first');
  assert.equal(empty.edits, 0);
  assert.deepEqual(empty.next?.components, []);
  assert.equal(empty.next?.structural, false);

  const first = selectRound(initialState(), candidate({ score: 5000, cost: 1000 }));
  assert.equal(first.verdict, 'accept');
  assert.equal(first.reason, 'first');
  assert.equal(first.next?.dS, 5000);
  assert.equal(first.next?.costDelta, 0);
  assert.equal(first.state.S_star, 5000);
  assert.deepEqual(first.state.incumbent, { id: 'c1', score: 5000, cost: 1000 });
  assert.deepEqual(first.state.triedKinds, ['parametric']);

  const gain = selectRound(first.state, candidate({ id: 'c2', score: 5400, cost: 1500 }));
  assert.equal(gain.verdict, 'accept');
  assert.equal(gain.reason, 'gain');
  assert.equal(gain.next?.dS, 400);
  assert.equal(gain.next?.costDelta, 0.5);
  assert.equal(gain.state.S_star, 5400);

  const expensive = selectRound(first.state, candidate({ id: 'c3', score: 9000, cost: 99999 }));
  assert.equal(expensive.verdict, 'reject');
  assert.equal(expensive.reason, 'cost');
  assert.equal(expensive.state.rejected[0]?.dS, 4000);
  assert.equal(expensive.state.rejected[0]?.cost, 99999);
  assert.equal(expensive.state.rejected[0]?.allowed, Math.round(allowedCost(1000, 4000)));

  const saves = selectRound(first.state, candidate({ id: 'c4', score: 5000, cost: 800 }));
  assert.equal(saves.verdict, 'accept');
  assert.equal(saves.reason, 'saves-cost');
  assert.equal(saves.next?.dS, 0);
  assert.equal(saves.state.S_star, 5000);

  const structure = selectRound(first.state, candidate({
    id: 'c5', score: 5000, cost: 1000,
    edits: [edit({ id: 'e1', component: 'skill' })],
  }));
  assert.equal(structure.verdict, 'accept');
  assert.equal(structure.reason, 'structure');
  assert.equal(structure.next?.structural, true);

  const withdrawn = selectRound(first.state, candidate({
    id: 'c6', score: 5000, cost: 1000,
    edits: [edit({ id: 'e1', component: 'skill', added: false })],
  }));
  assert.equal(withdrawn.verdict, 'reject');
  assert.equal(withdrawn.reason, 'in-band-no-credit');
  assert.equal(withdrawn.state.rejected[0]?.addsStructure, false);

  const regressed = selectRound(first.state, candidate({
    id: 'c7', score: 4900, cost: 1000,
    edits: [edit({ id: 'e1', component: 'skill' })],
  }));
  assert.equal(regressed.verdict, 'reject');
  assert.equal(regressed.state.rejected[0]?.addsStructure, true);

  const strictSave = selectRound(first.state, candidate({
    id: 'c8', score: 5000, cost: 790,
  }), { allow: { saveFraction: 0.9 } });
  assert.equal(strictSave.verdict, 'reject');
  assert.equal(strictSave.state.rejected[0]?.saved, 0.21);

  const higherDelta = selectRound(first.state, candidate({
    id: 'c9', score: 5050, cost: 1000,
  }), { delta: 100 });
  assert.equal(higherDelta.verdict, 'reject');
  assert.equal(higherDelta.reason, 'in-band-no-credit');

  const lower = selectRound(gain.state, candidate({ id: 'c10', score: 5300, cost: 1000 }));
  assert.equal(lower.verdict, 'accept');
  assert.equal(lower.reason, 'saves-cost');
  assert.equal(lower.next?.dS, -100);
  assert.equal(lower.state.S_star, 5400);

  const freeFirst = selectRound(initialState(), candidate({ id: 'f1', score: 100, cost: 0 }));
  assert.equal(freeFirst.reason, 'first');
  const freeGain = selectRound(freeFirst.state, candidate({ id: 'f2', score: 200, cost: 0 }));
  assert.equal(freeGain.verdict, 'accept');
  assert.equal(freeGain.reason, 'gain');
  assert.equal(freeGain.next?.costDelta, 0);
  const freeInBand = selectRound(freeFirst.state, candidate({ id: 'f3', score: 100, cost: 0 }));
  assert.equal(freeInBand.verdict, 'reject');
  assert.equal(freeInBand.state.rejected[0]?.saved, 0);
});

test('selectRound is pure under repeated calls and never mutates the state', () => {
  const first = selectRound(deepFreeze(initialState()), candidate({ score: 5000, cost: 1000 }));
  const state = deepFreeze(first.state);
  const next = candidate({ id: 'c2', score: 5400, cost: 1400 });
  const before = JSON.stringify(state);
  let previous = '';
  for (let index = 0; index < 2000; index += 1) {
    const output = JSON.stringify(selectRound(state, next));
    assert.equal(JSON.stringify(state), before);
    if (index > 0) assert.equal(output, previous);
    previous = output;
  }

  let seed = 11;
  const rand = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  let current = first.state;
  for (let round = 0; round < 300; round += 1) {
    const frozen = JSON.stringify(current);
    const verdict = selectRound(current, candidate({
      id: `r${round}`,
      score: Math.round(rand() * 10000),
      cost: Math.round(100 + rand() * 900),
    }));
    assert.equal(JSON.stringify(current), frozen);
    if (verdict.verdict === 'accept') {
      assert.ok(verdict.state.S_star >= current.S_star);
    }
    assert.ok(verdict.state.rejected.length <= 50);
    current = verdict.state;
  }
});

test('proposerPlan announces budget, stall reserve and prune advice', () => {
  const start = proposerPlan(initialState());
  assert.equal(start.round, 1);
  assert.equal(start.budget, 4);
  assert.equal(start.stalled, false);
  assert.equal(start.reserve, null);
  assert.equal(start.windowYield, null);
  assert.deepEqual(start.prune, []);

  const stalledState: SearchState = {
    ...initialState(),
    round: 3,
    stalled: 3,
    triedKinds: ['parametric'],
  };
  const stalled = proposerPlan(stalledState);
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.reserve, 'client_tool');
  assert.equal(stalled.round, 4);
  assert.equal(stalled.budget, 4);

  const exhausted = proposerPlan({
    ...stalledState,
    triedKinds: ['client_tool', 'skill', 'memory', 'subagent'],
    stalled: 2,
  }, { stallRounds: 2 });
  assert.equal(exhausted.stalled, true);
  assert.equal(exhausted.reserve, null);

  const withHistory = proposerPlan({
    ...stalledState,
    stalled: 0,
    history: [{
      round: 1, id: 'c1', score: 5000, cost: 1000, dS: 5000, yield: 5000,
      costDelta: 0, components: ['prompt'], structural: false, reason: 'first',
    }],
  });
  assert.equal(withHistory.windowYield?.yield, 5000);
  assert.deepEqual(withHistory.prune, []);
});
