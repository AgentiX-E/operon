#!/usr/bin/env node
// Real microglia learning evidence for the host-side learning adapter.
//
// Resolves `@agentix-e/microglia` from the linked pre-release checkout (CI
// clones and builds microglia, then links it into node_modules), opens a
// file-backed embedded store, adapts it through `createMicrogliaLearningPort`
// and drives the product `createLearningRuntime` with a real observability
// facade. Nothing calls a model: the deterministic rule interpreter distils
// the recorded clarifications into knowledge that recall returns. Exits
// non-zero on any failed assertion and prints one JSON summary line on
// success.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const fail = (message) => {
  console.error(`microglia learning evidence failed: ${message}`);
  process.exit(1);
};
const expect = (condition, message) => {
  if (!condition) fail(message);
};

let microglia;
try {
  microglia = await import('@agentix-e/microglia');
} catch (error) {
  console.error('microglia learning evidence: @agentix-e/microglia is not resolvable; link microglia first');
  console.error(String(error));
  process.exit(2);
}
const { openMicroglia } = microglia;
expect(typeof openMicroglia === 'function', 'microglia root does not export openMicroglia');
const { EmbeddedMemory } = await import('@agentix-e/microglia/memory');
const { JsonlJournal } = await import('@agentix-e/microglia/memory/node');
expect(typeof EmbeddedMemory === 'function' && typeof JsonlJournal === 'function',
  'microglia memory subpaths do not export EmbeddedMemory and JsonlJournal');

const host = await import(pathToFileURL(path.join(ROOT, 'examples', 'host', 'dist', 'index.js')).href);
const { createMicrogliaLearningPort } = host;
const runtime = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'index.js')).href);
const { learning, observability } = runtime;

const dir = await mkdtemp(path.join(tmpdir(), 'operon-microglia-evidence-'));
let mg;
let store;
const observedNodes = [];
const records = [];
const hooks = observability.createPipelineHooks();
hooks.observe('*', (event) => { observedNodes.push(event.node); });
const telemetry = {
  contract: 'operon.telemetry.port/1',
  emit(list) { records.push(...list); },
};
const obs = observability.createObservability({ hooks, telemetry });
const summary = { evidence: 'microglia-learning', llmCalls: 0 };

try {
  store = await EmbeddedMemory.open(new JsonlJournal({ dir }));
  mg = await openMicroglia({ app: 'operon-learning-evidence', namespace: 'operon', store });
  const port = createMicrogliaLearningPort({ microglia: mg, defaultTaskType: 'tickets.classify' });
  summary.adapter = port.adapter;
  const learningRuntime = learning.createLearningRuntime({ port, observability: obs });

  // Two identical clarifications on two distinct tasks corroborate one rule
  // in the real store (microglia counts distinct task ids, not attempts).
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const recorded = await learningRuntime.record({
      kind: 'clarify',
      taskId: `tickets.classify-${attempt}`,
      text: 'a ticket opened in the last 90 days',
      attributes: { 'operon.learning.question': 'what is active?' },
    });
    expect(recorded.ok === true, `clarify record ${attempt} should succeed: ${JSON.stringify(recorded)}`);
  }

  // Every other feedback kind must survive microglia's own event validators.
  const otherKinds = [
    { kind: 'rating', taskId: 'tickets.classify-1', value: 1, text: 'helpful answer' },
    { kind: 'rating', taskId: 'tickets.classify-1', value: -1, text: 'wrong bucket' },
    { kind: 'edit', taskId: 'tickets.classify-1', text: 'a ticket opened in the last 30 days' },
    {
      kind: 'outcome', taskId: 'tickets.classify-1', value: 1, text: 'accepted',
      attributes: { 'operon.learning.code': 'E_ACCEPTED' },
    },
    { kind: 'outcome', taskId: 'tickets.classify-1', value: -1, text: 'rejected' },
    { kind: 'abstain', taskId: 'tickets.classify-1', text: 'insufficient evidence' },
    {
      kind: 'preference', taskId: 'tickets.classify-1', text: 'more concise',
      attributes: {
        'operon.learning.chosen_run': 'run-evidence-chosen',
        'operon.learning.rejected_run': 'run-evidence-rejected',
      },
    },
  ];
  for (const input of otherKinds) {
    const recorded = await learningRuntime.record(input);
    expect(recorded.ok === true, `${input.kind} record should succeed: ${JSON.stringify(recorded)}`);
  }
  summary.recordedKinds = otherKinds.map((input) => input.kind);

  // A host hook vetoes one feedback record: the runtime degrades, never throws.
  const stopVeto = hooks.intercept('learning.feedback.before', () => ({
    allow: false, code: 'E_EVIDENCE_DENIED', reason: 'evidence veto',
  }));
  const refused = await learningRuntime.record({ kind: 'outcome', taskId: 'tickets.classify-1', value: 1 });
  stopVeto();
  expect(refused.ok === false && refused.degraded === true, 'vetoed feedback must degrade');
  expect(refused.code === 'E_EVIDENCE_DENIED', `vetoed feedback code was ${refused.code}`);
  expect(refused.reason === 'hook-denied', `vetoed feedback reason was ${refused.reason}`);
  summary.vetoCode = refused.code;

  // Distillation and recall run against the same embedded store.
  const distilled = await learningRuntime.distill({ taskId: 'tickets.classify' });
  expect(distilled.ok === true, `distill should succeed: ${JSON.stringify(distilled)}`);
  const report = distilled.value.report;
  expect(report !== null && typeof report === 'object', 'distill report is missing');
  expect((report.created ?? 0) + (report.merged ?? 0) > 0,
    `distill produced no knowledge: ${JSON.stringify(report)}`);
  summary.distill = {
    events: report.events, created: report.created, merged: report.merged, generalized: report.generalized,
  };

  const recalled = await learningRuntime.recall({ query: 'what is active?', taskId: 'tickets.classify' });
  expect(recalled.ok === true, `recall should succeed: ${JSON.stringify(recalled)}`);
  expect(recalled.items.length > 0, 'recall returned no items after distillation');
  expect(recalled.items.every((item) => typeof item.id === 'string' && typeof item.text === 'string'),
    'recall items must carry string id and text');
  expect(recalled.items.some((item) => item.text.includes('90 days')),
    `recall items do not mention the learned rule: ${JSON.stringify(recalled.items)}`);
  summary.recallItems = recalled.items.length;
  summary.recallSample = recalled.items[0];

  for (const node of [
    'learning.recall.before', 'learning.recall.after', 'learning.record.before', 'learning.record.after',
    'learning.feedback.before', 'learning.feedback.after',
  ]) {
    expect(observedNodes.includes(node), `hook node ${node} was not observed`);
  }
  const metrics = records.filter((record) => record.kind === 'metric' && record.name === 'operon.learning.operations');
  expect(metrics.length > 0, 'operon.learning.operations metrics were not emitted');
  summary.hookNodes = [...new Set(observedNodes)].sort();
  summary.operations = Object.fromEntries(
    ['recall', 'record', 'distill'].map((op) => [
      op, metrics.filter((record) => record.attributes['operon.learning.op'] === op).length,
    ]),
  );

  // Host learning scenarios (P6: M1-M4) against the same real microglia store.
  const evaluatorModule = await import('@agentix-e/microglia/evaluator');
  expect(typeof evaluatorModule.scoreEvaluatorProgram === 'function',
    'microglia evaluator subpath does not export scoreEvaluatorProgram');
  expect(typeof evaluatorModule.compareCandidates === 'function',
    'microglia evaluator subpath does not export compareCandidates');

  const repair = host.createRepairLearning({ learning: learningRuntime, taskId: 'tickets.repair-1', limit: 3 });
  expect(repair.enabled === true, 'repair learning should be enabled');
  const initialHint = await repair.hint(0);
  expect(initialHint.block === null && initialHint.reason === 'initial-turn',
    `first attempt must not receive hints: ${JSON.stringify(initialHint)}`);
  const rounds = await host.runRepairRounds({
    repair,
    attempts: 2,
    run: async (input) => (input.round === 0
      ? { status: 'refused', code: 'E_GATE_REFUSED' }
      : { status: 'completed' }),
  });
  expect(rounds.passed === true && rounds.rounds === 2,
    `repair loop should recover on the repair round: ${JSON.stringify(rounds)}`);

  const feedback = host.createFeedbackLearning({ learning: learningRuntime, taskId: 'tickets.feedback-1' });
  const editResult = await feedback.edit({ before: { bucket: 'open' }, after: { bucket: 'active' }, source: 'hitl' });
  const rateResult = await feedback.rate({ direction: 'down', reason: 'wrong bucket' });
  const clarifyResult = await feedback.clarify({
    question: 'what is active?', answer: 'a ticket opened in the last 90 days',
  });
  const abstainResult = await feedback.abstain({ reason: 'insufficient evidence' });
  for (const [name, result] of Object.entries({ edit: editResult, rate: rateResult, clarify: clarifyResult, abstain: abstainResult })) {
    expect(result.applied === true, `feedback ${name} should be recorded: ${JSON.stringify(result)}`);
  }

  const nodeEdit = host.createNodeEditLearning({
    learning: learningRuntime, taskId: 'workflow.edit-1', op: 'call', nodeType: 'http.request',
  });
  const nodeResult = await nodeEdit.record({ before: { url: '/a' }, after: { url: '/b' } });
  expect(nodeResult.applied === true, `node edit should be recorded: ${JSON.stringify(nodeResult)}`);

  const program = {
    schema: 'microglia.evaluator-program/1',
    id: 'operon-skill-score',
    promptVersion: 'prompt/1',
    sheet: [{ id: 'lang', definition: 'task language', values: ['en', 'fr'] }],
    groups: [{
      id: 'g',
      fields: [
        {
          id: 'accuracy', definition: 'accurate?', values: ['high', 'mid', 'low'],
          ordered: true, direction: 'higher-better', na: true,
        },
        { id: 'strict', definition: 'strict check', values: ['ok', 'bad'] },
      ],
    }],
    rules: [
      { field: 'accuracy', utilities: { high: 2, mid: 1 } },
      { field: 'strict', utilities: { ok: 1, bad: -1 }, tier: 'decisive', when: { lang: ['en'] } },
    ],
    retired: [],
  };
  const evaluatorSeat = host.createMicrogliaEvaluator({
    program,
    evaluator: {
      scoreEvaluatorProgram: evaluatorModule.scoreEvaluatorProgram,
      compareCandidates: evaluatorModule.compareCandidates,
    },
    project: (skill) => ({
      sheet: { lang: 'en' },
      observations: [
        {
          field: 'accuracy',
          value: Array.isArray(skill?.steps) && skill.steps.length >= 2 ? 'high' : 'mid',
        },
        { field: 'strict', value: 'ok' },
      ],
    }),
  });
  const baseSkill = { path: ['ops'], name: 'triage', steps: [{ id: 'a' }] };
  const candidateSkill = { path: ['ops'], name: 'triage', steps: [{ id: 'a' }, { id: 'b' }] };
  const baseScore = evaluatorSeat.evaluate(baseSkill);
  const candidateScore = evaluatorSeat.evaluate(candidateSkill);
  expect(baseScore.score === 1001 && baseScore.criterion === 'decisive',
    `base skill score was ${JSON.stringify(baseScore)}`);
  expect(candidateScore.score === 1002 && candidateScore.criterion === 'decisive',
    `candidate skill score was ${JSON.stringify(candidateScore)}`);
  const comparison = evaluatorSeat.compare(baseSkill, candidateSkill);
  expect(comparison.winner === 'b' && comparison.margin === 1 && comparison.tie === false,
    `skill comparison was ${JSON.stringify(comparison)}`);

  const refinePort = host.createMicrogliaLearningPort({ microglia: mg, defaultTaskType: 'operon.skill.refine' });
  const refineRuntime = learning.createLearningRuntime({ port: refinePort, observability: obs });
  const evolution = host.createSkillEvolutionLearning({
    learning: refineRuntime,
    taskId: 'operon.skill.refine',
    evaluate: (skill) => evaluatorSeat.evaluate(skill),
  });
  const detail = evolution.evaluateDetail(candidateSkill);
  expect(detail !== null && detail.score === 1002 && detail.criterion === 'decisive',
    `skill detail was ${JSON.stringify(detail)}`);
  evolution.preferenceSink({
    schema: 'operon.skill-preference/1',
    pairId: 'pair-evidence',
    taskDigest: 'digest-evidence',
    aDigest: 'a'.repeat(64),
    bDigest: 'b'.repeat(64),
    outcome: 'b',
    criterion: 'higher accuracy',
  });
  evolution.preferenceSink({
    schema: 'operon.skill-preference/1',
    pairId: 'pair-tie',
    taskDigest: 'digest-evidence',
    aDigest: 'a'.repeat(64),
    bDigest: 'b'.repeat(64),
    outcome: 'tie',
  });
  await evolution.flush();
  const evolutionStats = evolution.stats();
  expect(evolutionStats.accepted === 1 && evolutionStats.skipped === 1
    && evolutionStats.degraded === 0 && evolutionStats.invalid === 0 && evolutionStats.pending === 0,
  `preference sink stats were ${JSON.stringify(evolutionStats)}`);
  const approved = await evolution.recordReview({
    decision: 'approved', note: 'clearer steps', proposalId: 'proposal-1',
  });
  const rejected = await evolution.recordReview({ decision: 'rejected', note: 'too verbose' });
  expect(approved.applied === true && rejected.applied === true,
    `skill review feedback failed: ${JSON.stringify({ approved, rejected })}`);
  const refineHints = await evolution.recall('how to make the skill clearer?');
  expect(refineHints.code === null,
    `skill refine recall failed: ${JSON.stringify(refineHints)}`);

  summary.scenarios = {
    m1: {
      rounds: rounds.rounds,
      history: rounds.history.map((entry) => ({
        round: entry.round, hinted: entry.hint !== null, passed: entry.passed, code: entry.code,
      })),
    },
    m2: {
      edit: editResult.applied, rate: rateResult.applied,
      clarify: clarifyResult.applied, abstain: abstainResult.applied,
    },
    m3: {
      score: candidateScore.score, criterion: candidateScore.criterion,
      compare: comparison,
      preferences: evolutionStats,
      review: [approved.applied, rejected.applied],
      recallReason: refineHints.reason,
    },
    m4: { applied: nodeResult.applied },
  };
} catch (error) {
  console.error('microglia learning evidence failed:', error);
  process.exitCode = 1;
} finally {
  if (mg !== undefined) {
    try { await mg.close(); } catch { /* closing a failed run must not mask the error */ }
  }
  await rm(dir, { recursive: true, force: true });
}

if (process.exitCode === undefined) process.stdout.write(`${JSON.stringify(summary)}\n`);
