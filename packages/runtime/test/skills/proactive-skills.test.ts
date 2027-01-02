import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';

const {
  PROACTIVE_SKILLS_ENV_NAME, PROACTIVE_SKILLS_DEFAULTS, ProactiveSkillError,
  resolveProactiveSkillsSwitch, createProactiveSkillSteward, SkillWiki, createSkillDispatcher,
} = __skills;

const expectConfig = (fn: () => unknown): void => {
  assert.throws(fn, (error: unknown) => error instanceof ProactiveSkillError
    && error.code === 'E_PROACTIVE_SKILLS_CONFIG');
};

const expectInput = (fn: () => unknown): void => {
  assert.throws(fn, (error: unknown) => error instanceof ProactiveSkillError
    && error.code === 'E_PROACTIVE_SKILLS_INPUT');
};

const trace = (steps: readonly string[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  steps: steps.map((op) => ({ op })),
  satisfied: true,
  ...extra,
});

test('the proactive skills switch resolves closed tokens and rejects the rest', () => {
  assert.equal(PROACTIVE_SKILLS_ENV_NAME, 'OPERON_PROACTIVE_SKILLS');
  assert.equal(PROACTIVE_SKILLS_DEFAULTS.minSamples, 20);
  assert.equal(resolveProactiveSkillsSwitch(undefined), false);
  assert.equal(resolveProactiveSkillsSwitch(null), false);
  assert.equal(resolveProactiveSkillsSwitch(true), true);
  assert.equal(resolveProactiveSkillsSwitch(false), false);
  assert.equal(resolveProactiveSkillsSwitch(0), false);
  assert.equal(resolveProactiveSkillsSwitch(1), true);
  assert.equal(resolveProactiveSkillsSwitch(' ON '), true);
  assert.equal(resolveProactiveSkillsSwitch('yes'), true);
  assert.equal(resolveProactiveSkillsSwitch('true'), true);
  assert.equal(resolveProactiveSkillsSwitch('1'), true);
  assert.equal(resolveProactiveSkillsSwitch('off'), false);
  assert.equal(resolveProactiveSkillsSwitch('no'), false);
  assert.equal(resolveProactiveSkillsSwitch('False'), false);
  assert.equal(resolveProactiveSkillsSwitch('0'), false);
  expectConfig(() => resolveProactiveSkillsSwitch(2));
  expectConfig(() => resolveProactiveSkillsSwitch('maybe'));
});

test('steward options are closed and validated eagerly', () => {
  expectConfig(() => createProactiveSkillSteward('nope'));
  expectConfig(() => createProactiveSkillSteward({ unknown: true }));
  expectConfig(() => createProactiveSkillSteward({ switch: 'sometimes' }));
  expectConfig(() => createProactiveSkillSteward({ dispatcher: {} }));
  expectConfig(() => createProactiveSkillSteward({ wiki: {} }));
  expectConfig(() => createProactiveSkillSteward({ now: 5 }));
  expectConfig(() => createProactiveSkillSteward({ minScore: -1 }));
  expectConfig(() => createProactiveSkillSteward({ minScore: Number.NaN }));
  expectConfig(() => createProactiveSkillSteward({ minConfidence: 2 }));
  expectConfig(() => createProactiveSkillSteward({ cooldownMs: -1 }));
  expectConfig(() => createProactiveSkillSteward({ minNewTraces: 0 }));
  expectConfig(() => createProactiveSkillSteward({ minNewTraces: 100001 }));
  expectConfig(() => createProactiveSkillSteward({ minSamples: 1000001 }));
  expectConfig(() => createProactiveSkillSteward({ minSamples: 1.5 }));
  expectConfig(() => createProactiveSkillSteward({ deprecateFailureRate: 3 }));
  const defaulted = createProactiveSkillSteward();
  assert.equal(defaulted.status().enabled, false);
  assert.equal(defaulted.status().minConfidence, PROACTIVE_SKILLS_DEFAULTS.minConfidence);
  assert.equal(defaulted.census().suggested, 0);
});

test('disabled steward never touches the dispatcher or wiki', () => {
  let retrieveCalls = 0;
  let listCalls = 0;
  const steward = createProactiveSkillSteward({
    dispatcher: { retrieve: () => { retrieveCalls += 1; return []; } },
    wiki: { list: () => { listCalls += 1; return []; } },
  });
  assert.deepEqual(steward.consider({ query: 'how to deploy' }), {
    action: 'disabled', reason: 'switch-off', suggestion: null,
  });
  assert.equal(steward.reviewTraces({ traces: [trace(['a', 'b', 'c'])] }).due, false);
  assert.equal(steward.reviewTraces({ traces: [trace(['a', 'b', 'c'])] }).reason, 'disabled');
  assert.deepEqual(steward.reviewHealth({ skill: { id: 's' }, stats: { samples: 50, failures: 40 } }), {
    state: 'disabled', reason: 'switch-off', failureRate: null, samples: 0, proposal: null,
  });
  assert.deepEqual(steward.recordOutcome({ skillId: 's', success: false }), {
    recorded: false, reason: 'disabled', samples: 0, failures: 0, session: null,
  });
  assert.equal(retrieveCalls, 0);
  assert.equal(listCalls, 0);
  assert.equal(steward.census().disabled, 1);
  assert.equal(steward.census().traceSkipped, 2);
});

test('consider returns frozen suggestions and suppresses repeats inside the cooldown', () => {
  let nowMs = 1000;
  const hit = { digest: 'd1', name: 'deploy-flow', path: ['skills'], score: 3 };
  let calls = 0;
  const steward = createProactiveSkillSteward({
    switch: true,
    dispatcher: { retrieve: () => { calls += 1; return [hit]; } },
    now: () => nowMs,
    minScore: 1,
    minConfidence: 0.5,
    cooldownMs: 500,
  });
  const first = steward.consider({ query: 'deploy', topK: 2 });
  assert.equal(first.action, 'suggest');
  assert.equal(first.reason, 'score');
  assert.equal(first.suggestion?.digest, 'd1');
  assert.equal(Object.isFrozen(first.suggestion), true);
  nowMs = 1400;
  const second = steward.consider({ query: 'deploy', confidence: 0.9 });
  assert.equal(second.action, 'suppressed');
  assert.equal(second.reason, 'cooldown');
  nowMs = 1600;
  const third = steward.consider({ query: 'deploy' });
  const liveClock = createProactiveSkillSteward({
    switch: true, dispatcher: { retrieve: () => [hit] }, minScore: 0,
  });
  assert.equal(liveClock.consider({ query: 'deploy' }).action, 'suggest');
  assert.equal(third.action, 'suggest');
  assert.equal(steward.census().suggested, 2);
  assert.equal(steward.census().suppressed, 1);
  assert.equal(steward.status().suggested, 2);
  assert.equal(calls, 3);
});

test('consider rejects malformed input and reports empty or weak hits as none', () => {
  const steward = createProactiveSkillSteward({
    switch: 'on',
    dispatcher: {
      retrieve: (query: string) => (query === 'none'
        ? []
        : [{ digest: 'd1', name: 'weak', path: ['skills'], score: query === 'weak' ? 0.5 : 2 }]),
    },
  });
  expectInput(() => steward.consider(null));
  expectInput(() => steward.consider({ query: 'x', extra: 1 }));
  expectInput(() => steward.consider({ query: '' }));
  expectInput(() => steward.consider({ query: 'x', topK: 0 }));
  expectInput(() => steward.consider({ query: 'x', topK: 51 }));
  expectInput(() => steward.consider({ query: 'x', confidence: 2 }));
  expectInput(() => steward.consider({ query: 'x', confidence: Number.NaN }));
  assert.equal(steward.consider({ query: 'none' }).reason, 'no-hits');
  assert.equal(steward.consider({ query: 'weak' }).reason, 'below-score');
  const strict = createProactiveSkillSteward({
    switch: true,
    dispatcher: { retrieve: () => [{ digest: 'd2', name: 'ok', path: ['skills'], score: 5 }] },
  });
  const low = strict.consider({ query: 'ok', confidence: 0.1 });
  assert.equal(low.action, 'none');
  assert.equal(low.reason, 'low-confidence');
  assert.equal(strict.consider({ query: 'ok', confidence: 0.9 }).action, 'suggest');
  const noDispatcher = createProactiveSkillSteward({ switch: true });
  assert.equal(noDispatcher.consider({ query: 'x' }).action, 'unavailable');
  assert.equal(noDispatcher.census().unavailable, 1);
});

test('reviewTraces distils repeated successes into a proposal without writing the wiki', () => {
  let nowMs = 200;
  const wiki = new SkillWiki();
  wiki.put({ path: ['skills', 'demo', 'general', 'existing'], name: 'existing', steps: [{ op: 'other' }] });
  const before = wiki.nodes.size;
  const steward = createProactiveSkillSteward({
    switch: true, wiki, now: () => nowMs, minNewTraces: 3,
  });
  const traces = [
    trace(['read', 'search', 'write'], { sessionId: 's1' }),
    trace(['read', 'search', 'write'], { sessionId: 's2' }),
    trace(['read', 'search', 'write']),
  ];
  const review = steward.reviewTraces({ traces });
  assert.equal(review.due, true);
  assert.equal(review.reason, 'min-new-traces');
  assert.equal(review.proposal?.kind, 'distill');
  assert.deepEqual(review.proposal?.admitted, ['read', 'search', 'write']);
  assert.deepEqual(review.proposal?.sessionIds, ['s1', 's2']);
  assert.equal(review.proposal?.traces, 3);
  assert.equal(review.proposal?.nextWatermark, 3);
  assert.equal(wiki.nodes.size, before);
  assert.equal(steward.census().traceDue, 1);
  assert.equal(steward.status().due, 1);
  assert.equal(steward.reviewTraces({ traces }).reason, 'no-new-traces');
});

test('reviewTraces skips duplicate proposals and rejects malformed input', () => {
  const wiki = new SkillWiki();
  wiki.put({
    path: ['skills', 'demo', 'general', 'known'],
    name: 'known',
    steps: [{ op: 'read' }, { op: 'search' }, { op: 'write' }],
  });
  const steward = createProactiveSkillSteward({ switch: true, wiki, minNewTraces: 2 });
  const traces = [trace(['read', 'search', 'write']), trace(['read', 'search', 'write'], { sessionId: 5 })];
  const duplicate = steward.reviewTraces({ traces });
  assert.equal(duplicate.due, false);
  assert.equal(duplicate.reason, 'duplicate');
  assert.equal(steward.census().traceDuplicate, 1);
  expectInput(() => steward.reviewTraces(null));
  expectInput(() => steward.reviewTraces({ traces: [], nope: 1 }));
  expectInput(() => steward.reviewTraces({ traces: 'x' }));
  expectInput(() => steward.reviewTraces({ traces: [], watermark: -1 }));
  expectInput(() => steward.reviewTraces({ traces: [], manual: 'yes' }));

  const thin = createProactiveSkillSteward({ switch: true, minNewTraces: 1 });
  const rejected = thin.reviewTraces({ traces: [trace(['a', 'b', 'c'], { satisfied: false })] });
  assert.equal(rejected.due, false);
  assert.equal(rejected.reason, 'nothing-admissible');
  assert.equal(steward.reviewTraces({ traces: [trace(['a', 'b', 'c'])], watermark: 0, manual: true }).due, true);
  const blank = thin.reviewTraces({ traces: [{ steps: [{}, {}, {}], satisfied: true }], manual: true });
  assert.equal(blank.due, false);
  assert.equal(blank.reason, 'empty-induced');
});

test('reviewHealth returns the three closed health states', () => {
  let nowMs = 1000;
  const steward = createProactiveSkillSteward({
    switch: true, now: () => nowMs, minSamples: 20, deprecateFailureRate: 0.5, cooldownMs: 60000,
  });
  const skill = { id: 's1' };
  expectInput(() => steward.reviewHealth(null));
  expectInput(() => steward.reviewHealth({ extra: 1 }));
  expectInput(() => steward.reviewHealth({ stats: 1 }));
  expectInput(() => steward.reviewHealth({ lastRefineAt: 'x' }));
  expectInput(() => steward.reviewHealth({ stats: { samples: -1 } }));
  expectInput(() => steward.reviewHealth({ stats: { failures: 1.5 } }));
  assert.equal(steward.reviewHealth({ skill }).state, 'ok');
  assert.equal(steward.reviewHealth({ skill, stats: { samples: 5, failures: 5 } }).reason, 'insufficient-samples');
  assert.equal(steward.reviewHealth({ skill: null, stats: { samples: 30, failures: 30 } }).reason, 'no-skill');
  const healthy = steward.reviewHealth({ skill, stats: { samples: 30, failures: 0 } });
  assert.equal(healthy.state, 'ok');
  assert.equal(healthy.reason, 'healthy');
  const refine = steward.reviewHealth({ skill, stats: { samples: 30, failures: 3 } });
  assert.equal(refine.state, 'propose-refine');
  assert.equal(refine.proposal?.kind, 'refine');
  const cooled = steward.reviewHealth({ skill, stats: { samples: 30, failures: 3 }, lastRefineAt: 900 });
  assert.equal(cooled.state, 'ok');
  assert.equal(cooled.reason, 'cooldown');
  const deprecate = steward.reviewHealth({ skill, stats: { samples: 30, failures: 20 } });
  assert.equal(deprecate.state, 'propose-deprecate');
  assert.equal(deprecate.failureRate, 20 / 30);
  assert.equal(deprecate.proposal?.kind, 'deprecate');
  assert.equal(steward.census().proposeRefine, 1);
  assert.equal(steward.census().proposeDeprecate, 1);
  nowMs += 1;
  assert.equal(steward.reviewHealth({ skill, stats: { samples: 30, failures: 3 } }).state, 'propose-refine');
});

test('recordOutcome keeps outcomes per skill with optional session association', () => {
  const steward = createProactiveSkillSteward({ switch: true });
  expectInput(() => steward.recordOutcome(null));
  expectInput(() => steward.recordOutcome({ skillId: 's', success: true, extra: 1 }));
  expectInput(() => steward.recordOutcome({ skillId: '', success: true }));
  expectInput(() => steward.recordOutcome({ skillId: 's', success: 'yes' }));
  expectInput(() => steward.recordOutcome({ skillId: 's', success: true, sessionId: 'a b' }));
  expectInput(() => steward.recordOutcome({ skillId: 's', success: true, turn: -1 }));
  const first = steward.recordOutcome({ skillId: 's', success: true });
  assert.equal(first.recorded, true);
  assert.equal(first.samples, 1);
  assert.equal(first.failures, 0);
  assert.equal(first.session, null);
  const second = steward.recordOutcome({ skillId: 's', success: false, sessionId: 'session-1', turn: 2 });
  assert.equal(second.failures, 1);
  assert.deepEqual(second.session, { sessionId: 'session-1', turn: 2 });
  const third = steward.recordOutcome({ skillId: 's', success: true, sessionId: 'session-2' });
  assert.deepEqual(third.session, { sessionId: 'session-2', turn: null });
  assert.equal(steward.census().outcomes, 3);
});

test('setEnabled toggles the steward and the dispatch demo works end to end', () => {
  const wiki = new SkillWiki();
  wiki.put({
    path: ['skills', 'demo', 'general', 'deploy-flow'],
    name: 'deploy-flow',
    description: 'deploy flow',
    steps: [{ op: 'read', description: 'read deploy notes' }],
  });
  const dispatcher = createSkillDispatcher(wiki);
  let nowMs = 10;
  const steward = createProactiveSkillSteward({
    switch: false, dispatcher, wiki, now: () => nowMs, minScore: 0,
  });
  assert.equal(steward.consider({ query: 'deploy-flow' }).action, 'disabled');
  assert.equal(steward.setEnabled('true').enabled, true);
  const suggestion = steward.consider({ query: 'deploy-flow' });
  assert.equal(suggestion.action, 'suggest');
  assert.equal(steward.setEnabled(false).enabled, false);
  assert.equal(steward.consider({ query: 'deploy-flow' }).action, 'disabled');
  assert.equal(steward.setEnabled(true).enabled, true);
  nowMs += 61000;
  assert.equal(steward.consider({ query: 'deploy-flow' }).action, 'suggest');
});
