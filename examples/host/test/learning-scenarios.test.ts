// Host-side learning scenarios: repair rounds, feedback, node edits and the
// skill-evolution seat. Fake learning facades record every call; one case
// drives the real learning runtime with a vetoing `learning.feedback.before`
// hook to prove the scenarios stay inside the product pipeline.

import test from 'node:test';
import assert from 'node:assert/strict';
import { LEARNING_PORT_CONTRACT } from '@agentix-e/operon-specs';
import { learning as __learning, observability as __observability } from '@agentix-e/operon-runtime';
import {
  FEEDBACK_SOURCES, HOST_ERRORS, HostError, LEARNING_SCENARIO_CONTRACT, LEARNING_SCENARIO_NAMES,
  createFeedbackLearning, createNodeEditLearning, createRepairLearning, createSkillEvolutionLearning,
  deriveRepairOutcome, diffJson, runRepairRounds,
} from '../dist/index.js';

interface FakeLearningOptions {
  readonly recallResult?: (query: unknown) => unknown;
  readonly recordResult?: (input: unknown) => unknown;
}

function fakeLearning(options: FakeLearningOptions = {}): {
  learning: { recall(query: unknown): Promise<unknown>; record(input: unknown): Promise<unknown> };
  calls: { recall: unknown[]; record: unknown[] };
} {
  const calls = { recall: [] as unknown[], record: [] as unknown[] };
  return {
    calls,
    learning: {
      recall: async (query: unknown) => {
        calls.recall.push(query);
        return options.recallResult === undefined ? { ok: true, items: [] } : options.recallResult(query);
      },
      record: async (input: unknown) => {
        calls.record.push(input);
        return options.recordResult === undefined ? { ok: true } : options.recordResult(input);
      },
    },
  };
}

function scenarioError(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => (
    error instanceof HostError && error.code === HOST_ERRORS.LEARNING_SCENARIO
  ));
}

async function rejectsScenario(fn: () => unknown): Promise<void> {
  await assert.rejects(async () => { await fn(); }, (error: unknown) => (
    error instanceof HostError && error.code === HOST_ERRORS.LEARNING_SCENARIO
  ));
}

test('repair learning validates options and injects hints only on repair rounds', async () => {
  scenarioError(() => createRepairLearning(null as never));
  scenarioError(() => createRepairLearning({ learning: null, taskId: '' }));
  scenarioError(() => createRepairLearning({ learning: null, taskId: 5 }));
  scenarioError(() => createRepairLearning({ learning: null, taskId: 'a'.repeat(129) }));
  scenarioError(() => createRepairLearning({ learning: null, taskId: 'bad\nid' }));
  scenarioError(() => createRepairLearning({ learning: 'nope', taskId: 'ok' }));
  scenarioError(() => createRepairLearning({ learning: null, taskId: 'ok', limit: 0 }));
  scenarioError(() => createRepairLearning({ learning: null, taskId: 'ok', limit: 21 }));
  scenarioError(() => createRepairLearning({ learning: null, taskId: 'ok', limit: 1.5 }));

  const disabled = createRepairLearning({ learning: undefined, taskId: 't.1' });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.contract, LEARNING_SCENARIO_CONTRACT);
  assert.equal(disabled.scenario, LEARNING_SCENARIO_NAMES.repair);
  assert.equal(disabled.taskId, 't.1');
  assert.equal(Object.isFrozen(disabled), true);
  assert.deepEqual(await disabled.hint(3), { block: null, items: 0, code: null, reason: 'disabled' });

  const fake = fakeLearning({
    recallResult: () => ({
      ok: true,
      items: [{ id: '1', text: 'check the date window' }, { id: '2', text: '  ' }, 42, { id: '3', text: 9 }],
    }),
  });
  const repair = createRepairLearning({ learning: fake.learning, taskId: 't.2', limit: 3 });
  assert.equal(repair.enabled, true);
  await rejectsScenario(() => repair.hint(-1));
  await rejectsScenario(() => repair.hint(1.5));

  const initial = await repair.hint(0);
  assert.deepEqual(initial, { block: null, items: 0, code: null, reason: 'initial-turn' });
  assert.equal(fake.calls.recall.length, 0);

  const hint = await repair.hint(2, ' E_GATE_REFUSED ');
  assert.deepEqual(hint, { block: '- check the date window', items: 4, code: null, reason: null });
  assert.deepEqual(fake.calls.recall[0], {
    query: 'repair round 2 after E_GATE_REFUSED',
    taskId: 't.2',
    limit: 3,
    attributes: { 'operon.learning.scenario': 'm1.repair', 'operon.learning.attempt': 2 },
  });
  const plain = await repair.hint(1);
  assert.equal(plain.block, '- check the date window');
  assert.equal(plain.reason, null);
  assert.equal((fake.calls.recall[1] as { query: string }).query, 'repair round 1');
});

test('repair hints map recall degradation and bound the rendered block', async () => {
  const failed = fakeLearning({
    recallResult: () => ({ ok: false, code: 'E_LEARNING_PROVIDER_FAILED', reason: 'provider-failed' }),
  });
  assert.deepEqual(
    await createRepairLearning({ learning: failed.learning, taskId: 't' }).hint(1),
    { block: null, items: 0, code: 'E_LEARNING_PROVIDER_FAILED', reason: 'provider-failed' },
  );
  const bareFail = fakeLearning({ recallResult: () => ({ ok: false }) });
  assert.deepEqual(
    await createRepairLearning({ learning: bareFail.learning, taskId: 't' }).hint(1),
    { block: null, items: 0, code: null, reason: 'degraded' },
  );
  const nonObject = fakeLearning({ recallResult: () => null });
  assert.deepEqual(
    await createRepairLearning({ learning: nonObject.learning, taskId: 't' }).hint(1),
    { block: null, items: 0, code: null, reason: 'degraded' },
  );
  const nonArray = fakeLearning({ recallResult: () => ({ ok: true, items: 'not-an-array' }) });
  assert.deepEqual(
    await createRepairLearning({ learning: nonArray.learning, taskId: 't' }).hint(1),
    { block: null, items: 0, code: null, reason: 'no-items' },
  );

  const six = fakeLearning({
    recallResult: () => ({
      ok: true,
      items: Array.from({ length: 6 }, (_, index) => ({ text: `hint ${index}` })),
    }),
  });
  const capped = await createRepairLearning({ learning: six.learning, taskId: 't' }).hint(1);
  assert.equal(capped.items, 6);
  assert.equal((capped.block as string).split('\n').length, 5);

  const long = fakeLearning({
    recallResult: () => ({
      ok: true,
      items: Array.from({ length: 5 }, (_, index) => ({ text: index === 0 ? 'y'.repeat(300) : 'x'.repeat(240) })),
    }),
  });
  const bounded = await createRepairLearning({ learning: long.learning, taskId: 't' }).hint(1);
  const lines = (bounded.block as string).split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[0]?.length, 242);
  assert.ok(lines[0]?.endsWith('\u2026'));
});

test('deriveRepairOutcome maps gate, verdict and sandbox facts', () => {
  const cases: [unknown, boolean, string | null][] = [
    [null, false, 'E_REPAIR_OUTCOME_UNKNOWN'],
    [{}, false, 'E_REPAIR_OUTCOME_UNKNOWN'],
    [{ code: '' }, false, 'E_REPAIR_OUTCOME_UNKNOWN'],
    [{ exitCode: 2 }, false, 'E_SANDBOX_NONZERO'],
    [{ exitCode: 2, code: ' E_SANDBOX_OOM ' }, false, 'E_SANDBOX_OOM'],
    [{ exitCode: 0, status: 'completed' }, true, null],
    [{ verdict: 'reject' }, false, 'E_VERDICT_REJECTED'],
    [{ verdict: 'rejected', code: 'E_VERDICT_SCHEMA' }, false, 'E_VERDICT_SCHEMA'],
    [{ verdict: 'accept', status: 'completed' }, true, null],
    [{ status: 'refused' }, false, 'E_GATE_REFUSED'],
    [{ status: 'refused', code: 'E_GATE_POLICY' }, false, 'E_GATE_POLICY'],
    [{ status: 'failed' }, false, 'E_AGENT_FAILED'],
    [{ status: 'failed', code: 'E_AGENT_CRASH' }, false, 'E_AGENT_CRASH'],
    [{ status: 'something' }, false, 'E_REPAIR_OUTCOME_UNKNOWN'],
    [{ status: 'something', code: ' E_KNOWN ' }, false, 'E_KNOWN'],
  ];
  for (const [facts, passed, code] of cases) {
    assert.deepEqual(deriveRepairOutcome(facts), { passed, code });
  }
});

test('repair outcomes record through the learning facade and propagate degradation', async () => {
  const fake = fakeLearning();
  const repair = createRepairLearning({ learning: fake.learning, taskId: 'repair.1' });
  const passed = await repair.outcome({ status: 'completed' });
  assert.deepEqual(passed, {
    applied: true, code: null, reason: null, passed: true, outcomeCode: null,
  });
  assert.deepEqual(fake.calls.record[0], {
    kind: 'outcome',
    taskId: 'repair.1',
    value: 1,
    attributes: { 'operon.learning.scenario': 'm1.repair', 'operon.learning.code': 'ok' },
  });
  const longCode = `E_${'X'.repeat(100)}`;
  const failed = await repair.outcome({ status: 'refused', code: longCode });
  assert.equal(failed.passed, false);
  assert.equal(failed.outcomeCode, longCode);
  const first = fake.calls.record[1] as Record<string, unknown>;
  assert.equal(first.text, longCode);
  assert.equal(((first.attributes as Record<string, unknown>)['operon.learning.code'] as string).length, 64);
  const unknown = await repair.outcome({});
  assert.equal(unknown.outcomeCode, 'E_REPAIR_OUTCOME_UNKNOWN');
  assert.equal((fake.calls.record[2] as Record<string, unknown>).text, 'E_REPAIR_OUTCOME_UNKNOWN');

  const disabled = createRepairLearning({ learning: null, taskId: 'repair.2' });
  assert.deepEqual(await disabled.outcome({ status: 'failed' }), {
    applied: false, code: null, reason: 'disabled', passed: false, outcomeCode: 'E_AGENT_FAILED',
  });

  const denied = fakeLearning({ recordResult: () => ({ ok: false, code: 'E_LEARNING_DENIED', reason: 'hook-denied' }) });
  assert.deepEqual(
    await createRepairLearning({ learning: denied.learning, taskId: 'r' }).outcome({ status: 'completed' }),
    { applied: false, code: 'E_LEARNING_DENIED', reason: 'hook-denied', passed: true, outcomeCode: null },
  );
  const bare = fakeLearning({ recordResult: () => ({ ok: false }) });
  assert.deepEqual(
    await createRepairLearning({ learning: bare.learning, taskId: 'r' }).outcome({ status: 'completed' }),
    { applied: false, code: null, reason: 'degraded', passed: true, outcomeCode: null },
  );
  const odd = fakeLearning({ recordResult: () => 'not-an-object' });
  assert.deepEqual(
    await createRepairLearning({ learning: odd.learning, taskId: 'r' }).outcome({ status: 'completed' }),
    { applied: false, code: null, reason: 'degraded', passed: true, outcomeCode: null },
  );
});

test('runRepairRounds injects hints only on repair rounds and records every attempt', async () => {
  const fake = fakeLearning({ recallResult: () => ({ ok: true, items: [{ text: 'hint one' }] }) });
  const repair = createRepairLearning({ learning: fake.learning, taskId: 'loop.1' });
  const seen: { round: number; hint: string | null }[] = [];
  const result = await runRepairRounds({
    repair,
    attempts: 3,
    run: (input) => {
      seen.push(input);
      return input.round === 0
        ? { status: 'refused', code: 'E_GATE_REFUSED' }
        : { status: 'completed' };
    },
  });
  assert.equal(result.passed, true);
  assert.equal(result.rounds, 2);
  assert.deepEqual(result.history, [
    { round: 0, hint: null, passed: false, code: 'E_GATE_REFUSED' },
    { round: 1, hint: '- hint one', passed: true, code: null },
  ]);
  assert.deepEqual(seen, [{ round: 0, hint: null }, { round: 1, hint: '- hint one' }]);
  assert.equal(fake.calls.recall.length, 1);
  assert.equal(fake.calls.record.length, 2);

  const exhausted = await runRepairRounds({
    repair: null,
    attempts: 2,
    run: () => ({ status: 'failed' }),
  });
  assert.equal(exhausted.passed, false);
  assert.equal(exhausted.rounds, 2);
  assert.deepEqual(exhausted.history.map((entry) => entry.hint), [null, null]);

  const firstTry = await runRepairRounds({ attempts: 1, run: () => ({ status: 'completed' }) });
  assert.equal(firstTry.passed, true);
  assert.equal(firstTry.rounds, 1);
});

test('runRepairRounds validates its inputs', async () => {
  await rejectsScenario(() => runRepairRounds(null as never));
  await rejectsScenario(() => runRepairRounds({ attempts: 0, run: () => ({}) }));
  await rejectsScenario(() => runRepairRounds({ attempts: 1.5, run: () => ({}) }));
  await rejectsScenario(() => runRepairRounds({ attempts: 1, run: 'run' as never }));
  await rejectsScenario(() => runRepairRounds({ attempts: 1, run: () => ({}), repair: { hint: 1, outcome: 2 } as never }));
});

test('feedback learning validates inputs and maps edits, ratings, clarifications and abstentions', async () => {
  scenarioError(() => createFeedbackLearning(null as never));
  scenarioError(() => createFeedbackLearning({ learning: null, taskId: '   ' }));
  scenarioError(() => createFeedbackLearning({ learning: 'nope', taskId: 'f.1' }));
  assert.deepEqual(FEEDBACK_SOURCES, ['hitl', 'askuser', 'playground']);

  const fake = fakeLearning();
  const feedback = createFeedbackLearning({ learning: fake.learning, taskId: 'qa.trace-1' });
  assert.equal(feedback.enabled, true);
  assert.equal(feedback.contract, LEARNING_SCENARIO_CONTRACT);
  assert.equal(feedback.scenario, LEARNING_SCENARIO_NAMES.feedback);
  assert.equal(feedback.taskId, 'qa.trace-1');
  assert.equal(Object.isFrozen(feedback), true);

  await rejectsScenario(() => feedback.edit(null));
  await rejectsScenario(() => feedback.edit({ before: 1, after: 2, source: 'email' }));
  await rejectsScenario(() => feedback.edit({ before: 1, after: 2, source: 5 }));
  assert.deepEqual(await feedback.edit({ before: { a: 1 }, after: { a: 1 } }), {
    applied: false, code: null, reason: 'unchanged',
  });
  assert.equal(fake.calls.record.length, 0);

  const edited = await feedback.edit({ before: { a: 1 }, after: { a: 2, b: 3 } });
  assert.deepEqual(edited, { applied: true, code: null, reason: null });
  assert.deepEqual(fake.calls.record[0], {
    kind: 'edit',
    taskId: 'qa.trace-1',
    text: '2 changes: $.a, $.b',
    attributes: { 'operon.learning.scenario': 'm2.feedback', 'operon.learning.source': 'hitl' },
  });
  await feedback.edit({ before: 'a', after: 'b', source: 'askuser' });
  assert.equal((fake.calls.record[1] as { text: string }).text, '1 change: $');
  assert.equal(
    ((fake.calls.record[1] as { attributes: Record<string, unknown> }).attributes)['operon.learning.source'],
    'askuser',
  );
  await feedback.edit({ before: 'a', after: 'b', source: 'playground' });
  assert.equal(
    ((fake.calls.record[2] as { attributes: Record<string, unknown> }).attributes)['operon.learning.source'],
    'playground',
  );

  await rejectsScenario(() => feedback.rate(null));
  await rejectsScenario(() => feedback.rate({ direction: 'sideways' }));
  await rejectsScenario(() => feedback.rate({ direction: 'up', reason: 4 }));
  const down = await feedback.rate({ direction: 'down', reason: '  wrong bucket ' });
  assert.equal(down.applied, true);
  assert.deepEqual(fake.calls.record[3], {
    kind: 'rating',
    taskId: 'qa.trace-1',
    value: -1,
    text: 'wrong bucket',
    attributes: { 'operon.learning.scenario': 'm2.feedback' },
  });
  await feedback.rate({ direction: 'up' });
  const up = fake.calls.record[4] as Record<string, unknown>;
  assert.equal(up.value, 1);
  assert.equal('text' in up, false);
  await feedback.rate({ direction: 'up', reason: '   ' });
  assert.equal('text' in (fake.calls.record[5] as Record<string, unknown>), false);

  await rejectsScenario(() => feedback.clarify(null));
  await rejectsScenario(() => feedback.clarify({ question: ' ', answer: 'x' }));
  await rejectsScenario(() => feedback.clarify({ question: 'q', answer: '' }));
  const clarified = await feedback.clarify({ question: 'Q'.repeat(100), answer: ' a ticket opened in 90 days ' });
  assert.equal(clarified.applied, true);
  const clarifyRecord = fake.calls.record[6] as {
    kind: string; text: string; attributes: Record<string, unknown>;
  };
  assert.equal(clarifyRecord.kind, 'clarify');
  assert.equal(clarifyRecord.text, 'a ticket opened in 90 days');
  const asked = clarifyRecord.attributes['operon.learning.question'] as string;
  assert.equal(asked.length, 64);
  assert.ok(asked.endsWith('\u2026'));
  const longAnswer = await feedback.clarify({ question: 'q', answer: 'a'.repeat(5000) });
  assert.equal(longAnswer.applied, true);
  assert.equal((fake.calls.record[7] as { text: string }).text.length, 4000);

  await rejectsScenario(() => feedback.abstain('nope'));
  await rejectsScenario(() => feedback.abstain({ reason: 5 }));
  assert.equal((await feedback.abstain()).applied, true);
  const abstained = fake.calls.record[8] as Record<string, unknown>;
  assert.equal(abstained.kind, 'abstain');
  assert.equal('text' in abstained, false);
  await feedback.abstain({ reason: '   ' });
  assert.equal('text' in (fake.calls.record[9] as Record<string, unknown>), false);
  await feedback.abstain({ reason: ' insufficient evidence ' });
  assert.equal((fake.calls.record[10] as Record<string, unknown>).text, 'insufficient evidence');

  const off = createFeedbackLearning({ learning: null, taskId: 'qa.trace-2' });
  assert.equal(off.enabled, false);
  assert.deepEqual(await off.edit({ before: 1, after: 2 }), { applied: false, code: null, reason: 'disabled' });
  assert.deepEqual(await off.rate({ direction: 'down' }), { applied: false, code: null, reason: 'disabled' });
  assert.deepEqual(await off.clarify({ question: 'q', answer: 'a' }), { applied: false, code: null, reason: 'disabled' });
  assert.deepEqual(await off.abstain({ reason: 'r' }), { applied: false, code: null, reason: 'disabled' });

  const denied = fakeLearning({ recordResult: () => ({ ok: false, code: 'E_X', reason: 'hook-denied' }) });
  assert.deepEqual(
    await createFeedbackLearning({ learning: denied.learning, taskId: 'f' }).rate({ direction: 'up' }),
    { applied: false, code: 'E_X', reason: 'hook-denied' },
  );
});

test('node edit learning records scoped payload diffs', async () => {
  scenarioError(() => createNodeEditLearning(null as never));
  scenarioError(() => createNodeEditLearning({ learning: null, taskId: 'w.1', op: ' ', nodeType: 'x' }));
  scenarioError(() => createNodeEditLearning({ learning: null, taskId: 'w.1', op: 'call', nodeType: 5 }));
  scenarioError(() => createNodeEditLearning({ learning: null, taskId: '', op: 'call', nodeType: 'x' }));
  const fake = fakeLearning();
  const seat = createNodeEditLearning({
    learning: fake.learning, taskId: 'wf.run-1', op: 'call', nodeType: 'http.request',
  });
  assert.equal(seat.enabled, true);
  assert.equal(seat.contract, LEARNING_SCENARIO_CONTRACT);
  assert.equal(seat.scenario, LEARNING_SCENARIO_NAMES.nodeEdit);
  assert.equal(seat.taskId, 'wf.run-1');
  assert.equal(seat.op, 'call');
  assert.equal(seat.nodeType, 'http.request');
  assert.equal(Object.isFrozen(seat), true);

  await rejectsScenario(() => seat.record(null));
  assert.deepEqual(await seat.record({ before: { a: 1 }, after: { a: 1 } }), {
    applied: false, code: null, reason: 'unchanged',
  });
  assert.equal(fake.calls.record.length, 0);
  const recorded = await seat.record({ before: { url: '/a' }, after: { url: '/b', retries: 2 } });
  assert.equal(recorded.applied, true);
  assert.deepEqual(fake.calls.record[0], {
    kind: 'edit',
    taskId: 'wf.run-1',
    text: '2 changes: $.retries, $.url',
    attributes: {
      'operon.learning.scenario': 'm4.node.edit',
      'operon.learning.node_op': 'call',
      'operon.learning.node_type': 'http.request',
    },
  });

  const expanded = createNodeEditLearning({
    learning: fake.learning, taskId: 'wf.run-2', op: 'OP'.repeat(40), nodeType: 'T'.repeat(80),
  });
  await expanded.record({ before: 1, after: 2 });
  const nodeAttrs = (fake.calls.record[1] as { attributes: Record<string, unknown> }).attributes;
  assert.equal((nodeAttrs['operon.learning.node_op'] as string).length, 64);
  assert.equal((nodeAttrs['operon.learning.node_type'] as string).length, 64);

  const off = createNodeEditLearning({ learning: null, taskId: 'wf.off', op: 'call', nodeType: 'http' });
  assert.deepEqual(await off.record({ before: 1, after: 2 }), { applied: false, code: null, reason: 'disabled' });
});

test('diffJson enumerates changed paths deterministically within bounds', () => {
  assert.deepEqual(diffJson({ a: 1 }, { a: 1 }), { changed: [], truncated: false, summary: 'no changes' });
  assert.deepEqual(diffJson(1, 2), { changed: ['$'], truncated: false, summary: '1 change: $' });
  assert.deepEqual(diffJson({ a: [1, 2] }, { a: [1, 2, 3] }).changed, ['$.a[2]']);
  assert.deepEqual(diffJson({ a: [1, 2, 3] }, { a: [1, 2] }).changed, ['$.a[2]']);
  assert.deepEqual(diffJson({ a: [1, 2] }, { a: [1, 9] }).changed, ['$.a[1]']);
  assert.deepEqual(diffJson({ a: 1 }, { a: { b: 2 } }).changed, ['$.a']);
  assert.deepEqual(diffJson({ a: 1, b: 2 }, { b: 2, c: 3 }).changed, ['$.a', '$.c']);
  assert.deepEqual(diffJson(null, { a: 1 }).changed, ['$']);
  assert.deepEqual(diffJson([], {}).changed, ['$']);
  assert.deepEqual(diffJson({ a: null }, { a: null }).changed, []);
  assert.deepEqual(diffJson({ a: 1 }, { a: 1.5 }).changed, ['$.a']);
  assert.deepEqual(diffJson({ same: [1, 2] }, { same: [1, 2] }).changed, []);
  assert.deepEqual(diffJson([1, [2]], [1, [3]]).changed, ['$[1][0]']);

  let deepA: Record<string, unknown> = { leaf: 1 };
  let deepB: Record<string, unknown> = { leaf: 2 };
  for (let index = 0; index < 8; index += 1) {
    deepA = { n: deepA };
    deepB = { n: deepB };
  }
  const deep = diffJson(deepA, deepB);
  assert.equal(deep.changed.length, 1);
  assert.equal(deep.truncated, true);
  assert.ok(deep.summary.includes('(truncated)'));

  let nestedArrayA: unknown = 1;
  let nestedArrayB: unknown = 2;
  for (let index = 0; index < 8; index += 1) {
    nestedArrayA = [nestedArrayA];
    nestedArrayB = [nestedArrayB];
  }
  const deepArray = diffJson(nestedArrayA, nestedArrayB);
  assert.equal(deepArray.changed.length, 1);
  assert.equal(deepArray.truncated, true);

  const manyA: Record<string, number> = {};
  const manyB: Record<string, number> = {};
  for (let index = 0; index < 15; index += 1) {
    manyA[`k${index}`] = index;
    manyB[`k${index}`] = index + 1;
  }
  const many = diffJson(manyA, manyB);
  assert.equal(many.changed.length, 12);
  assert.equal(many.truncated, true);
  assert.ok(many.summary.endsWith('(truncated)'));

  const added = diffJson({}, manyB);
  assert.equal(added.changed.length, 12);
  assert.equal(added.truncated, true);

  const appended = diffJson([], Array.from({ length: 15 }, (_, index) => index));
  assert.equal(appended.changed.length, 12);
  assert.equal(appended.truncated, true);

  const longA: Record<string, number> = {};
  const longB: Record<string, number> = {};
  for (let index = 0; index < 12; index += 1) {
    const key = `field_${index}_${'k'.repeat(40)}`;
    longA[key] = 1;
    longB[key] = 2;
  }
  const clipped = diffJson(longA, longB);
  assert.equal(clipped.summary.length, 400);
  assert.ok(clipped.summary.endsWith('\u2026'));
});

test('skill evolution learning validates options and evaluator results', async () => {
  scenarioError(() => createSkillEvolutionLearning(null as never));
  scenarioError(() => createSkillEvolutionLearning({ learning: null, taskId: '', evaluate: () => 1 }));
  scenarioError(() => createSkillEvolutionLearning({ learning: null, taskId: 's', evaluate: 1 }));
  scenarioError(() => createSkillEvolutionLearning({ learning: 7, taskId: 's', evaluate: () => 1 }));

  const values: unknown[] = [
    3, { score: 2, criterion: ' accuracy ' }, { score: 1, criterion: '  ' }, null,
    Number.NaN, 'x', { score: '1' },
  ];
  let index = 0;
  const seat = createSkillEvolutionLearning({
    learning: null, taskId: 'operon.skill.refine', evaluate: () => values[index++],
  });
  assert.equal(seat.enabled, false);
  assert.equal(seat.contract, LEARNING_SCENARIO_CONTRACT);
  assert.equal(seat.scenario, LEARNING_SCENARIO_NAMES.skillRefine);
  assert.equal(seat.taskId, 'operon.skill.refine');
  assert.equal(Object.isFrozen(seat), true);
  assert.equal(seat.evaluate('skill'), 3);
  const withCriterion = seat.evaluateDetail('skill');
  assert.deepEqual(withCriterion, { score: 2, criterion: 'accuracy' });
  assert.equal(Object.isFrozen(withCriterion), true);
  assert.deepEqual(seat.evaluateDetail('skill'), { score: 1 });
  assert.equal(seat.evaluateDetail('skill'), null);
  scenarioError(() => seat.evaluate('skill'));
  assert.equal(seat.evaluateDetail('skill'), null);
  assert.equal(seat.evaluateDetail('skill'), null);
  assert.equal(seat.evaluateDetail('skill'), null);

  seat.preferenceSink(null);
  assert.deepEqual(seat.stats(), { accepted: 0, skipped: 0, invalid: 0, degraded: 0, pending: 0 });
  assert.deepEqual(await seat.recordReview({ decision: 'approved' }), {
    applied: false, code: null, reason: 'disabled',
  });
  assert.deepEqual(await seat.recall('how to refine?'), {
    block: null, items: 0, code: null, reason: 'disabled',
  });
  await rejectsScenario(() => seat.recall('   '));
  await rejectsScenario(() => seat.recall('q', 0));
});

test('skill evolution learning records preferences, reviews and recall hints', async () => {
  const fake = fakeLearning();
  const seat = createSkillEvolutionLearning({
    learning: fake.learning, taskId: 'operon.skill.refine', evaluate: () => 1,
  });
  const base = {
    schema: 'operon.skill-preference/1',
    pairId: 'pair',
    taskDigest: 'task',
    aDigest: 'a'.repeat(64),
    bDigest: 'b'.repeat(64),
  };
  seat.preferenceSink(null);
  seat.preferenceSink('x');
  seat.preferenceSink({ ...base, schema: 'other' });
  seat.preferenceSink({ ...base, aDigest: '' });
  seat.preferenceSink({ ...base, bDigest: 4 });
  seat.preferenceSink({ ...base, outcome: 'c' });
  assert.equal(seat.stats().invalid, 6);
  seat.preferenceSink({ ...base, outcome: 'tie' });
  seat.preferenceSink({ ...base, outcome: 'abstain' });
  assert.equal(seat.stats().skipped, 2);

  seat.preferenceSink({ ...base, outcome: 'a', criterion: '  more concise  ' });
  seat.preferenceSink({ ...base, outcome: 'b' });
  seat.preferenceSink({ ...base, outcome: 'a', aDigest: 'A'.repeat(80) });
  await seat.flush();
  assert.deepEqual(fake.calls.record[0], {
    kind: 'preference',
    taskId: 'operon.skill.refine',
    text: 'more concise',
    attributes: {
      'operon.learning.scenario': 'm3.skill.refine',
      'operon.learning.chosen_run': 'a'.repeat(64),
      'operon.learning.rejected_run': 'b'.repeat(64),
    },
  });
  const reverse = fake.calls.record[1] as Record<string, unknown>;
  assert.equal(reverse.kind, 'preference');
  assert.equal('text' in reverse, false);
  assert.equal((reverse.attributes as Record<string, unknown>)['operon.learning.chosen_run'], 'b'.repeat(64));
  assert.equal((reverse.attributes as Record<string, unknown>)['operon.learning.rejected_run'], 'a'.repeat(64));
  const clipped = (fake.calls.record[2] as { attributes: Record<string, unknown> }).attributes;
  assert.equal((clipped['operon.learning.chosen_run'] as string).length, 64);
  assert.deepEqual(seat.stats(), { accepted: 3, skipped: 2, invalid: 6, degraded: 0, pending: 0 });

  const approved = await seat.recordReview({
    decision: 'approved', note: '  clearer steps  ', proposalId: 'P'.repeat(80),
  });
  assert.deepEqual(approved, { applied: true, code: null, reason: null });
  assert.deepEqual(fake.calls.record[3], {
    kind: 'rating',
    taskId: 'operon.skill.refine',
    value: 1,
    text: 'clearer steps',
    attributes: {
      'operon.learning.scenario': 'm3.skill.refine',
      'operon.learning.proposal': `${'P'.repeat(63)}\u2026`,
    },
  });
  await seat.recordReview({ decision: 'rejected', note: '   ', proposalId: '  ' });
  const rejected = fake.calls.record[4] as Record<string, unknown>;
  assert.equal(rejected.value, -1);
  assert.equal('text' in rejected, false);
  assert.deepEqual(rejected.attributes, { 'operon.learning.scenario': 'm3.skill.refine' });

  await rejectsScenario(() => seat.recordReview(null));
  await rejectsScenario(() => seat.recordReview({ decision: 'maybe' }));
  await rejectsScenario(() => seat.recordReview({ decision: 'approved', note: 4 }));
  await rejectsScenario(() => seat.recordReview({ decision: 'approved', proposalId: 5 }));

  const recallFake = fakeLearning({ recallResult: () => ({ ok: true, items: [{ text: 'keep prompts short' }] }) });
  const questioner = createSkillEvolutionLearning({
    learning: recallFake.learning, taskId: 'operon.skill.refine', evaluate: () => 2,
  });
  const hints = await questioner.recall(' how to refine a skill? ', 2);
  assert.deepEqual(hints, { block: '- keep prompts short', items: 1, code: null, reason: null });
  assert.deepEqual(recallFake.calls.recall[0], {
    query: 'how to refine a skill?',
    taskId: 'operon.skill.refine',
    limit: 2,
    attributes: { 'operon.learning.scenario': 'm3.skill.refine' },
  });
  await questioner.recall('q');
  assert.equal((recallFake.calls.recall[1] as { limit: number }).limit, 5);
});

test('skill evolution preference sink tracks pending work and degradation', async () => {
  const base = {
    schema: 'operon.skill-preference/1',
    pairId: 'pair',
    taskDigest: 'task',
    aDigest: 'a'.repeat(64),
    bDigest: 'b'.repeat(64),
    outcome: 'a',
  };
  let release: (value: unknown) => void = () => undefined;
  const deferred = new Promise((resolve) => { release = resolve; });
  const slow = {
    recall: async () => ({ ok: true, items: [] }),
    record: () => deferred,
  };
  const seat = createSkillEvolutionLearning({ learning: slow, taskId: 'operon.skill.refine', evaluate: () => 1 });
  seat.preferenceSink(base);
  assert.equal(seat.stats().pending, 1);
  release({ ok: true });
  await seat.flush();
  assert.deepEqual(seat.stats(), { accepted: 1, skipped: 0, invalid: 0, degraded: 0, pending: 0 });

  for (const record of [
    async () => ({ ok: false }),
    async () => null,
    () => { throw new Error('boom'); },
  ]) {
    const failing = { recall: async () => ({ ok: true, items: [] }), record };
    const degraded = createSkillEvolutionLearning({
      learning: failing, taskId: 'operon.skill.refine', evaluate: () => 1,
    });
    degraded.preferenceSink(base);
    await degraded.flush();
    assert.deepEqual(degraded.stats(), { accepted: 0, skipped: 0, invalid: 0, degraded: 1, pending: 0 });
  }
});

test('scenario writes go through the learning runtime and honour learning.feedback.before', async () => {
  const hooks = __observability.createPipelineHooks();
  const observability = __observability.createObservability({ hooks });
  const port = {
    contract: LEARNING_PORT_CONTRACT,
    recall: () => [{ id: 'k1', text: 'remember the date window' }],
    record: () => undefined,
  };
  const runtime = __learning.createLearningRuntime({ port, observability });
  const feedback = createFeedbackLearning({ learning: runtime, taskId: 'trace.1' });
  assert.deepEqual(await feedback.rate({ direction: 'down', reason: 'wrong' }), {
    applied: true, code: null, reason: null,
  });
  const stop = hooks.intercept('learning.feedback.before', () => ({
    allow: false, code: 'E_EVIDENCE_DENIED', reason: 'veto',
  }));
  assert.deepEqual(await feedback.rate({ direction: 'down', reason: 'wrong' }), {
    applied: false, code: 'E_EVIDENCE_DENIED', reason: 'hook-denied',
  });
  stop();

  const repair = createRepairLearning({ learning: runtime, taskId: 'trace.2' });
  const hint = await repair.hint(1);
  assert.equal(hint.block, '- remember the date window');
  const outcome = await repair.outcome({ status: 'completed' });
  assert.deepEqual(outcome, {
    applied: true, code: null, reason: null, passed: true, outcomeCode: null,
  });
  assert.equal(runtime.stats().records, 3);
  assert.equal(runtime.stats().recalls, 1);
});
