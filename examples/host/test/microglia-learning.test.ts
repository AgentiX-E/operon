// Host-side microglia learning adapter: contract mapping and failure modes.
//
// The adapter is structural on purpose: these tests pass a fake microglia
// handle, and the absence of an import of `@agentix-e/microglia` is enforced by
// `scripts/check-imports.mjs`. The real microglia path is exercised by
// `scripts/microglia-learning-evidence.mjs` on the linked pre-release checkout.

import test from 'node:test';
import assert from 'node:assert/strict';
import { LEARNING_PORT_CONTRACT } from '@agentix-e/operon-specs';
import type { LearningPort } from '@agentix-e/operon-specs';
import { learning as __learning } from '@agentix-e/operon-runtime';
import {
  HOST_ERRORS, HostError, MICROGLIA_LEARNING_ADAPTER, MICROGLIA_LEARNING_DEFAULT_TASK,
  MICROGLIA_LEARNING_KEYS, createMicrogliaLearningPort,
} from '../dist/index.js';

interface CallLog {
  readonly recall: unknown[];
  readonly begin: unknown[];
  readonly complete: unknown[];
  readonly rate: unknown[];
  readonly edit: unknown[];
  readonly outcome: unknown[];
  readonly clarify: unknown[];
  readonly abstain: unknown[];
  readonly feedback: unknown[];
  distill: number;
}

interface FakeOptions {
  readonly items?: unknown;
  readonly pack?: unknown;
  readonly report?: unknown;
  readonly omitRunMethod?: string;
  readonly runHandle?: unknown;
}

function fakeMicroglia(options: FakeOptions = {}): { microglia: Record<string, unknown>; calls: CallLog } {
  const calls: CallLog = {
    recall: [], begin: [], complete: [], rate: [], edit: [], outcome: [],
    clarify: [], abstain: [], feedback: [], distill: 0,
  };
  const record = (bucket: unknown[], args: unknown[]) => { bucket.push(args); };
  const run = {
    complete: async (...args: unknown[]) => { record(calls.complete, args); },
    rate: async (...args: unknown[]) => { record(calls.rate, args); },
    edit: async (...args: unknown[]) => { record(calls.edit, args); },
    outcome: async (...args: unknown[]) => { record(calls.outcome, args); },
    clarify: async (...args: unknown[]) => { record(calls.clarify, args); },
    abstain: async (...args: unknown[]) => { record(calls.abstain, args); },
    feedback: async (...args: unknown[]) => { record(calls.feedback, args); },
  };
  if (options.omitRunMethod !== undefined) {
    delete (run as Record<string, unknown>)[options.omitRunMethod];
  }
  const microglia = {
    recall: (query: unknown) => {
      record(calls.recall, [query]);
      if ('pack' in options) return options.pack;
      return { items: options.items ?? [] };
    },
    begin: (start: unknown) => {
      record(calls.begin, [start]);
      return 'runHandle' in options ? options.runHandle : run;
    },
    distill: async () => {
      calls.distill += 1;
      return 'report' in options ? options.report : { created: 2, merged: 1 };
    },
  };
  return { microglia, calls };
}

const isAdapterCode = (error: unknown): boolean => (
  error instanceof HostError && error.code === HOST_ERRORS.MICROGLIA_LEARNING
);

test('microglia learning adapter validates its options and exposes the port contract', () => {
  const { microglia } = fakeMicroglia();
  assert.throws(() => createMicrogliaLearningPort(null as never), isAdapterCode);
  assert.throws(() => createMicrogliaLearningPort([] as never), isAdapterCode);
  assert.throws(() => createMicrogliaLearningPort({ microglia: null }), isAdapterCode);
  assert.throws(() => createMicrogliaLearningPort({ microglia: [] }), isAdapterCode);
  assert.throws(() => createMicrogliaLearningPort({ microglia: { recall() {}, begin() {} } }), isAdapterCode);
  assert.throws(
    () => createMicrogliaLearningPort({ microglia, defaultTaskType: 42 }),
    isAdapterCode,
  );
  assert.throws(() => createMicrogliaLearningPort({ microglia, defaultTaskType: '   ' }), isAdapterCode);
  assert.throws(
    () => createMicrogliaLearningPort({ microglia, defaultTaskType: 'x'.repeat(121) }),
    isAdapterCode,
  );
  const port = createMicrogliaLearningPort({ microglia });
  assert.equal(port.contract, LEARNING_PORT_CONTRACT);
  assert.equal(port.adapter, MICROGLIA_LEARNING_ADAPTER);
  assert.equal(port.defaultTaskType, MICROGLIA_LEARNING_DEFAULT_TASK);
  const trimmed = createMicrogliaLearningPort({ microglia, defaultTaskType: '  ops.triage  ' });
  assert.equal(trimmed.defaultTaskType, 'ops.triage');
  assert.equal(Object.isFrozen(port), true);
});

test('microglia learning adapter maps recall packs into frozen contract items', async () => {
  const { microglia, calls } = fakeMicroglia({
    items: [
      { id: 'k1', statement: 'Ask for the order id first.', kind: 'constraint', confidence: 0.8 },
      { id: '', statement: 'missing id' },
      { id: 'k2', statement: 42 },
      null,
      'raw-string',
      { id: 'k3', statement: 'Second rule without confidence', kind: '' },
    ],
  });
  const port = createMicrogliaLearningPort({ microglia, defaultTaskType: 'ops' });
  const items = await port.recall({ query: 'exchange window', limit: 4 });
  assert.deepEqual(calls.recall, [[{ task: 'ops', text: 'exchange window', limit: 4 }]]);
  assert.deepEqual(items, [
    { id: 'k1', text: 'Ask for the order id first.', score: 0.8, kind: 'constraint' },
    { id: 'k3', text: 'Second rule without confidence' },
  ]);
  assert.equal(Object.isFrozen(items), true);
  assert.equal(Object.isFrozen(items[0]), true);

  // The microglia scope stays the host-fixed task type; the contract task id
  // on a query does not move it.
  const explicit = await port.recall({ query: 'second', taskId: 'tickets.classify' });
  assert.deepEqual(calls.recall.at(-1), [{ task: 'ops', text: 'second' }]);
  assert.deepEqual(explicit, items);

  const bare = fakeMicroglia({ pack: null });
  assert.deepEqual(await createMicrogliaLearningPort({ microglia: bare.microglia }).recall({ query: 'q' }), []);
  const scalar = fakeMicroglia({ items: 'not-an-array' });
  assert.deepEqual(await createMicrogliaLearningPort({ microglia: scalar.microglia }).recall({ query: 'q' }), []);
  const oddConfidence = fakeMicroglia({
    items: [{ id: 'k', statement: 'inf', confidence: Number.POSITIVE_INFINITY }],
  });
  assert.deepEqual(
    await createMicrogliaLearningPort({ microglia: oddConfidence.microglia }).recall({ query: 'q' }),
    [{ id: 'k', text: 'inf' }],
  );

});

test('microglia learning adapter maps every feedback kind to one committed run plus its feedback call', async () => {
  const { microglia, calls } = fakeMicroglia();
  const port = createMicrogliaLearningPort({ microglia, defaultTaskType: 'ops' });

  // rating: negative value maps to down with the text as comment.
  await port.record({
    kind: 'rating', taskId: 'ops.triage', value: -1, text: 'wrong answer',
    attributes: { ignored: 'x' },
  });
  assert.deepEqual(calls.begin[0], [{
    task: 'ops', taskId: 'ops.triage', input: { kind: 'rating', text: 'wrong answer', value: -1 },
  }]);
  assert.deepEqual(calls.complete[0], [{ kind: 'rating', text: 'wrong answer', value: -1 }]);
  assert.deepEqual(calls.rate[0], ['down', undefined, { comment: 'wrong answer' }]);

  // rating: positive/omitted value maps to up and omits the option bag.
  await port.record({ kind: 'rating', taskId: 'ops.triage', value: 2 });
  assert.deepEqual(calls.rate[1], ['up']);
  await port.record({ kind: 'rating', taskId: 'ops.triage' });
  assert.deepEqual(calls.rate[2], ['up']);
  assert.equal((calls.begin[1] as [Record<string, unknown>])[0]?.taskId, 'ops.triage');
  assert.equal((calls.rate[1] as unknown[]).length, 1);

  // edit: text becomes the edited value; omitted text becomes an empty edit.
  await port.record({ kind: 'edit', taskId: 'ops.triage', text: 'fixed' });
  assert.deepEqual(calls.edit[0], [{ kind: 'edit', text: 'fixed', value: null }]);
  await port.record({ kind: 'edit', taskId: 'ops.triage', value: 1 });
  assert.deepEqual(calls.edit[1], [{ kind: 'edit', text: '', value: 1 }]);
  assert.deepEqual(calls.complete[4], [{ kind: 'edit', text: null, value: null }]);
  assert.deepEqual(calls.complete[3], [{ kind: 'edit', text: null, value: null }]);

  // outcome: value sign is ok, attribute code and text detail travel through.
  await port.record({
    kind: 'outcome', taskId: 'ops.triage', value: 1, text: 'accepted',
    attributes: { [MICROGLIA_LEARNING_KEYS.code]: 'E_OK' },
  });
  assert.deepEqual(calls.outcome[0], [true, 'E_OK', 'accepted']);
  await port.record({ kind: 'outcome', taskId: 'ops.triage', value: -3 });
  assert.deepEqual(calls.outcome[1], [false, undefined, undefined]);
  await port.record({ kind: 'outcome', taskId: 'ops.triage' });
  assert.deepEqual(calls.outcome[2], [true, undefined, undefined]);

  // clarify: the question attribute or the default pair with text as the answer.
  await port.record({
    kind: 'clarify', taskId: 'ops.triage', text: 'a ticket opened in the last 90 days',
    attributes: { [MICROGLIA_LEARNING_KEYS.question]: 'what is active?' },
  });
  assert.deepEqual(calls.clarify[0], ['what is active?', 'a ticket opened in the last 90 days']);
  await port.record({ kind: 'clarify', taskId: 'ops.triage', text: 'because' });
  assert.deepEqual(calls.clarify[1], ['clarification', 'because']);

  // abstain: text is the reason, absence gets the documented placeholder.
  await port.record({ kind: 'abstain', taskId: 'ops.triage', text: 'insufficient evidence' });
  assert.deepEqual(calls.abstain[0], ['insufficient evidence']);
  await port.record({ kind: 'abstain', taskId: 'ops.triage' });
  assert.deepEqual(calls.abstain[1], ['unspecified']);

  // preference: chosen and rejected runs come from named attributes; text is the criterion.
  await port.record({
    kind: 'preference', taskId: 'ops.triage', text: 'more concise',
    attributes: {
      [MICROGLIA_LEARNING_KEYS.chosenRun]: 'run-a',
      [MICROGLIA_LEARNING_KEYS.rejectedRun]: 'run-b',
    },
  });
  assert.deepEqual(calls.feedback[0], [{
    type: 'preference', chosenRunId: 'run-a', rejectedRunId: 'run-b', criterion: 'more concise',
  }]);
  await port.record({
    kind: 'preference', taskId: 'ops.triage', value: 1,
    attributes: {
      [MICROGLIA_LEARNING_KEYS.chosenRun]: 'run-c',
      [MICROGLIA_LEARNING_KEYS.rejectedRun]: 'run-d',
    },
  });
  assert.deepEqual(calls.feedback[1], [{
    type: 'preference', chosenRunId: 'run-c', rejectedRunId: 'run-d',
  }]);

  // The begin request carries the task id and omits absent slots.
  await port.record({ kind: 'abstain', taskId: 'ops.triage' });
  const lastBegin = calls.begin[calls.begin.length - 1] as [Record<string, unknown>];
  assert.equal(lastBegin[0].task, 'ops');
  assert.equal(lastBegin[0].taskId, 'ops.triage');
  assert.equal(Object.hasOwn(lastBegin[0].input as Record<string, unknown>, 'text'), false);
});

test('microglia learning adapter rejects malformed records before opening a run', async () => {
  const { microglia, calls } = fakeMicroglia();
  const port = createMicrogliaLearningPort({ microglia });

  await assert.rejects(Promise.resolve(port.record({ kind: 'clarify', taskId: 'ops' })), isAdapterCode);
  await assert.rejects(Promise.resolve(port.record({ kind: 'clarify', taskId: 'ops', text: '   ' })), isAdapterCode);
  await assert.rejects(Promise.resolve(port.record({ kind: 'preference', taskId: 'ops', text: 'x' })), isAdapterCode);
  await assert.rejects(
    Promise.resolve(port.record({
      kind: 'preference', taskId: 'ops',
      attributes: { [MICROGLIA_LEARNING_KEYS.chosenRun]: 'run-a' },
    })),
    isAdapterCode,
  );
  await assert.rejects(Promise.resolve(port.record({ kind: 'edit', taskId: 'ops' })), isAdapterCode);
  await assert.rejects(Promise.resolve(port.record({ kind: 'rating', taskId: 't'.repeat(121) })), isAdapterCode);
  assert.equal(calls.begin.length, 0);

  // A handle that lacks the method the kind needs fails closed after the run.
  const missing = fakeMicroglia({ omitRunMethod: 'rate' });
  const missingPort = createMicrogliaLearningPort({ microglia: missing.microglia });
  await assert.rejects(Promise.resolve(missingPort.record({ kind: 'rating', taskId: 'ops' })), isAdapterCode);
  assert.equal(missing.calls.complete.length, 1);
  assert.equal(missing.calls.rate.length, 0);

  // A scalar handle has no methods at all.
  const scalar = fakeMicroglia({ runHandle: 'not-a-run' });
  const scalarPort = createMicrogliaLearningPort({ microglia: scalar.microglia });
  await assert.rejects(Promise.resolve(scalarPort.record({ kind: 'abstain', taskId: 'ops' })), isAdapterCode);
});

test('microglia learning adapter wraps distill counters and plugs into the learning runtime', async () => {
  const { microglia, calls } = fakeMicroglia();
  const port = createMicrogliaLearningPort({ microglia, defaultTaskType: 'ops' });
  const distilled = await port.distill({ taskId: 'ops' });
  assert.equal(calls.distill, 1);
  assert.equal(Object.isFrozen(distilled), true);
  assert.deepEqual(distilled, {
    adapter: MICROGLIA_LEARNING_ADAPTER,
    taskId: 'ops',
    examples: 0,
    report: { created: 2, merged: 1 },
  });
  const withExamples = await port.distill({ taskId: 'ops', examples: ['one', 'two', 'three'] });
  assert.equal((withExamples as { examples: number }).examples, 3);
  const nullReport = fakeMicroglia({ report: null });
  const nullPort = createMicrogliaLearningPort({ microglia: nullReport.microglia });
  assert.deepEqual(
    await nullPort.distill({ taskId: 'ops' }),
    { adapter: MICROGLIA_LEARNING_ADAPTER, taskId: 'ops', examples: 0, report: null },
  );

  const runtime = __learning.createLearningRuntime({ port: port as unknown as LearningPort });
  const recalled = await runtime.recall({ query: 'refund policy' });
  assert.equal(recalled.ok, true);
  assert.deepEqual(recalled.ok ? recalled.items : [], []);
  const recorded = await runtime.record({ kind: 'outcome', taskId: 'ops', value: 1, text: 'ok' });
  assert.equal(recorded.ok, true);
  const distilledViaRuntime = await runtime.distill({ taskId: 'ops' });
  assert.equal(distilledViaRuntime.ok, true);
  assert.equal(calls.distill, 3);
});
