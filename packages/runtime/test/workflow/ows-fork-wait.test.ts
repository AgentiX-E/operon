import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileOpenWorkflowDocument, runOpenWorkflowDocument, validateOpenWorkflowDocument,
  WORKFLOW_ERRORS, WorkflowError,
} from '../../dist/workflow/index.js';
import type {
  FunctionRegistry, OwsRunOptions, OwsRunResult, OwsTask,
} from '../../dist/workflow/index.js';

const header = (name = 'fork-wait'): Record<string, unknown> => ({
  dsl: '1.1.0', namespace: 'ns', name, version: '1.0.0',
});
const doc = (doTasks: unknown): Record<string, unknown> => ({ document: header(), do: doTasks });
const run = (
  raw: unknown,
  input: unknown = {},
  functions: FunctionRegistry = {},
  options: Omit<OwsRunOptions, 'functions'> = {},
): Promise<OwsRunResult> =>
  runOpenWorkflowDocument(compileOpenWorkflowDocument(raw), input, { functions, ...options });
const hasIssue = (raw: unknown, path: string, fragment: string): boolean =>
  validateOpenWorkflowDocument(raw).issues.some((entry) => entry.path === path && entry.message.includes(fragment));

test('wait parses duration objects and ISO 8601 durations with full validation', async () => {
  assert.equal(hasIssue(doc([{ w: { wait: undefined } }]), '/do/0/w/wait', 'wait duration is required'), true);
  assert.equal(hasIssue(doc([{ w: { wait: '30s' } }]), '/do/0/w/wait', 'wait duration must be an ISO 8601 duration'), true);
  assert.equal(hasIssue(doc([{ w: { wait: 'P' } }]), '/do/0/w/wait', 'wait duration must be an ISO 8601 duration'), true);
  assert.equal(hasIssue(doc([{ w: { wait: 'PT' } }]), '/do/0/w/wait', 'wait duration must be an ISO 8601 duration'), true);
  assert.equal(hasIssue(doc([{ w: { wait: 5 } }]), '/do/0/w/wait', 'duration must be an object of time fields'), true);
  assert.equal(hasIssue(doc([{ w: { wait: { weeks: 1 } } }]), '/do/0/w/wait/weeks', 'unknown duration field weeks'), true);

  const iso = compileOpenWorkflowDocument(doc([{ w: { wait: 'P1W2DT3H4M5.5S' } }]));
  assert.equal((iso.tasks[0] as OwsTask & { kind: 'wait' }).durationMs, 788_645_500);
  const noSeconds = compileOpenWorkflowDocument(doc([{ w: { wait: 'P2D' } }]));
  assert.equal((noSeconds.tasks[0] as OwsTask & { kind: 'wait' }).durationMs, 172_800_000);
  const objectForm = compileOpenWorkflowDocument(doc([{ w: { wait: { seconds: 30 } } }]));
  assert.equal((objectForm.tasks[0] as OwsTask & { kind: 'wait' }).durationMs, 30_000);

  const sleeps: number[] = [];
  const result = await run(doc([{ w: { wait: 'PT0.25S' } }, { after: { set: { kept: '${ .id }' } } }]), { id: 7 }, {}, {
    sleep: async (milliseconds) => { sleeps.push(milliseconds); },
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(sleeps, [250]);
  assert.deepEqual(result.output, { kept: 7 });
});

test('fork validates compete and branches', () => {
  assert.equal(hasIssue(doc([{ f: { fork: 5 } }]), '/do/0/f/fork', 'fork must be an object'), true);
  assert.equal(hasIssue(doc([{ f: { fork: { branches: [], bogus: 1 } } }]), '/do/0/f/fork/bogus', 'unknown fork field bogus'), true);
  assert.equal(hasIssue(doc([{ f: { fork: { compete: 'yes', branches: [{ a: { set: { x: 1 } } }] } } }]), '/do/0/f/fork/compete', 'fork.compete must be a boolean'), true);
  assert.equal(hasIssue(doc([{ f: { fork: {} } }]), '/do/0/f/fork/branches', 'fork.branches is required'), true);
  assert.equal(hasIssue(doc([{ f: { fork: { branches: [] } } }]), '/do/0/f/fork/branches', 'fork.branches must not be empty'), true);
  assert.equal(hasIssue(doc([{ f: { fork: { branches: 5 } } }]), '/do/0/f/fork/branches', 'task list must be an array'), true);
  const parsed = compileOpenWorkflowDocument(doc([{
    f: { fork: { branches: [{ a: { set: { x: 1 } } }, { b: { set: { y: 2 } } }] } },
  }]));
  const task = parsed.tasks[0] as OwsTask & { kind: 'fork'; compete: boolean; branches: readonly OwsTask[] };
  assert.equal(task.compete, false);
  assert.equal(task.branches.length, 2);
});

test('fork without compete returns ordered outputs and merges branch state', async () => {
  const result = await run(doc([{
    f: {
      fork: {
        branches: [
          { red: { set: { colors: '${ .colors + ["red"] }' } } },
          { green: { set: { colors: '${ .colors + ["green"] }' } } },
          { announce: { emit: { event: { type: 'com.example.red', data: { red: true } } } } },
        ],
      },
    },
  }]), { colors: [] });
  assert.equal(result.status, 'completed');
  const outputs = result.output as unknown[];
  assert.deepEqual(outputs[0], { colors: ['red'] });
  assert.deepEqual(outputs[1], { colors: ['green'] });
  assert.equal((outputs[2] as Record<string, unknown>).specversion, '1.0');
  assert.deepEqual(result.context.colors, ['green']);
  assert.deepEqual(result.events.map((event) => event.type), ['com.example.red']);
  assert.deepEqual(
    result.trace.map((entry) => `${entry.task}:${entry.path}`),
    [
      'red:/do/0/f/fork/branches/0/red',
      'green:/do/0/f/fork/branches/1/green',
      'announce:/do/0/f/fork/branches/2/announce',
      'f:/do/0/f',
    ],
  );
});

test('fork without compete propagates the lowest-index branch failure', async () => {
  const result = await run(doc([{
    f: {
      fork: {
        branches: [
          { bad: { call: 'boom' } },
          { good: { set: { ok: true } } },
        ],
      },
    },
  }]), {}, {
    boom: () => { throw new WorkflowError('E_BOOM', 'branch exploded'); },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.fault!.title, 'branch exploded');
  assert.equal(result.fault!.instance, '/do/0/f/fork/branches/0/bad');
});

test('fork with compete lets a slow success win when the other branch fails', async () => {
  const result = await run(doc([{
    f: {
      fork: {
        compete: true,
        branches: [
          { slow: { call: 'slowed' } },
          { quick: { call: 'broken' } },
        ],
      },
    },
  }]), {}, {
    slowed: () => new Promise<string>((resolve) => setTimeout(() => resolve('slow-result'), 10)),
    broken: () => { throw new WorkflowError('E_QUICK', 'broken branch'); },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'slow-result');
  assert.deepEqual(result.trace.map((entry) => entry.task), ['slow', 'f']);
});

test('fork with compete fails with the lowest-index error when every branch fails', async () => {
  const result = await run(doc([{
    f: {
      fork: {
        compete: true,
        branches: [
          { first: { call: 'brokenFirst' } },
          { second: { call: 'brokenSecond' } },
        ],
      },
    },
  }]), {}, {
    brokenFirst: async () => { throw new WorkflowError('E_FIRST', 'first branch failed'); },
    brokenSecond: async () => { throw new WorkflowError('E_SECOND', 'second branch failed'); },
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.fault!.title, 'first branch failed');
  assert.equal(result.fault!.instance, '/do/0/f/fork/branches/0/first');
});

test('fork with compete commits the winning branch context, events and trace only', async () => {
  const started: string[] = [];
  const result = await run(doc([{
    f: {
      fork: {
        compete: true,
        branches: [
          {
            late: {
              do: [
                {
                  callLate: {
                    call: 'delayed',
                    export: { as: { winner: 'late' } },
                  },
                },
                { emitLate: { emit: { event: { type: 'com.example.late' } } } },
                { markLate: { set: { winner: 'late' } } },
              ],
            },
          },
          {
            early: {
              do: [
                { callEarly: { call: 'immediate' } },
                { emitEarly: { emit: { event: { type: 'com.example.early' } } } },
                { markEarly: { set: { winner: 'early' } } },
              ],
            },
          },
        ],
      },
    },
  }]), {}, {
    delayed: () => new Promise<void>((resolve) => {
      started.push('delayed');
      setTimeout(() => resolve(), 25);
    }),
    immediate: () => {
      started.push('immediate');
      return 'fast';
    },
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { winner: 'early' });
  assert.deepEqual(result.context, { winner: 'early' });
  assert.deepEqual(result.events.map((event) => event.type), ['com.example.early']);
  assert.deepEqual(result.trace.map((entry) => entry.task), ['callEarly', 'emitEarly', 'markEarly', 'early', 'f']);
  assert.deepEqual(started, ['delayed', 'immediate']);
});

test('fork and wait respect the step budget', async () => {
  const result = await run(doc([{
    f: {
      fork: {
        branches: [
          { a: { set: { x: 1 } } },
          { b: { set: { y: 2 } } },
        ],
      },
    },
  }]), {}, {}, { maxSteps: 2 });
  assert.equal(result.status, 'failed');
  assert.equal(result.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.equal(result.fault!.title, 'open workflow step limit exceeded');
  assert.equal(result.fault!.instance, '/do/0/f');

  const contested = await run(doc([{
    f: {
      fork: {
        compete: true,
        branches: [
          { a: { set: { x: 1 } } },
          { b: { set: { y: 2 } } },
        ],
      },
    },
  }]), {}, {}, { maxSteps: 2 });
  assert.equal(contested.status, 'failed');
  assert.equal(contested.fault!.title, 'open workflow step limit exceeded');
});
