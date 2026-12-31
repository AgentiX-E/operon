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
