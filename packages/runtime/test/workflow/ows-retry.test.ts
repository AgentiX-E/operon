import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileOpenWorkflowDocument, runOpenWorkflowDocument, validateOpenWorkflowDocument,
  WORKFLOW_ERRORS, WorkflowError,
} from '../../dist/workflow/index.js';
import type { FunctionRegistry, OwsRunOptions, OwsRunResult, OwsTask } from '../../dist/workflow/index.js';

const header = (name = 'retry'): Record<string, unknown> => ({
  dsl: '1.1.0', namespace: 'ns', name, version: '1.0.0',
});
const docOf = (doTasks: unknown): Record<string, unknown> => ({ document: header(), do: doTasks });
const run = (
  raw: unknown,
  input: unknown = {},
  functions: FunctionRegistry = {},
  options: Omit<OwsRunOptions, 'functions'> = {},
): Promise<OwsRunResult> => runOpenWorkflowDocument(compileOpenWorkflowDocument(raw), input, { functions, ...options });

const tryDoc = (catchRaw: unknown): Record<string, unknown> =>
  docOf([{ t: { try: [{ s: { set: { a: 1 } } }], catch: catchRaw } }]);
const hasIssue = (raw: unknown, path: string, fragment: string): boolean =>
  validateOpenWorkflowDocument(raw).issues.some((entry) => entry.path === path && entry.message.includes(fragment));

const fails: FunctionRegistry = {
  flaky: () => {
    const err = new WorkflowError('E_T', 'busy');
    err.status = 503;
    throw err;
  },
};

const flakyDoc = (retry: unknown): Record<string, unknown> => docOf([
  {
    attempt: {
      try: [{ callIt: { call: 'flaky' } }],
      catch: {
        errors: { with: { type: 'E_T', status: 503 } },
        as: 'err',
        retry,
        do: [{ mark: { set: { caught: true } } }],
      },
    },
  },
]);

const recorder = (): { sleeps: number[]; options: Omit<OwsRunOptions, 'functions'> } => {
  let t = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    options: {
      now: () => new Date(t),
      sleep: async (milliseconds) => { sleeps.push(milliseconds); t += milliseconds; },
    },
  };
};

test('retry policy validation covers durations, backoff, limits and jitter', () => {
  assert.equal(hasIssue(tryDoc({ retry: 'named' }), '/do/0/t/catch/retry', 'retry policy named is not defined in use.retries'), true);
  assert.equal(hasIssue(tryDoc({ retry: '' }), '/do/0/t/catch/retry', 'retry policy name must be a non-empty string'), true);
  assert.equal(hasIssue(tryDoc({ retry: 5 }), '/do/0/t/catch/retry', 'retry policy object'), true);
  assert.equal(hasIssue(tryDoc({ retry: { bogus: 1 } }), '/do/0/t/catch/retry/bogus', 'unknown field bogus'), true);
  assert.equal(hasIssue(tryDoc({ retry: { delay: 5 } }), '/do/0/t/catch/retry/delay', 'duration must be an object'), true);
  assert.equal(hasIssue(tryDoc({ retry: { delay: { weeks: 1 } } }), '/do/0/t/catch/retry/delay/weeks', 'unknown duration field weeks'), true);
  assert.equal(hasIssue(tryDoc({ retry: { delay: { seconds: -1 } } }), '/do/0/t/catch/retry/delay/seconds', 'non-negative integer'), true);
  assert.equal(hasIssue(tryDoc({ retry: { delay: { seconds: 1.5 } } }), '/do/0/t/catch/retry/delay/seconds', 'non-negative integer'), true);

  assert.equal(hasIssue(tryDoc({ retry: { backoff: 5 } }), '/do/0/t/catch/retry/backoff', 'backoff must be an object'), true);
  assert.equal(hasIssue(tryDoc({ retry: { backoff: { zigzag: {} } } }), '/do/0/t/catch/retry/backoff/zigzag', 'unknown backoff strategy zigzag'), true);
  assert.equal(hasIssue(tryDoc({ retry: { backoff: { exponential: 5 } } }), '/do/0/t/catch/retry/backoff/exponential', 'backoff strategy must be an object'), true);
  assert.equal(hasIssue(tryDoc({ retry: { backoff: {} } }), '/do/0/t/catch/retry/backoff', 'exactly one strategy'), true);
  assert.equal(hasIssue(tryDoc({ retry: { backoff: { constant: {}, linear: {} } } }), '/do/0/t/catch/retry/backoff', 'exactly one strategy'), true);

  assert.equal(hasIssue(tryDoc({ retry: { limit: 5 } }), '/do/0/t/catch/retry/limit', 'limit must be an object'), true);
  assert.equal(hasIssue(tryDoc({ retry: { limit: { bogus: 1 } } }), '/do/0/t/catch/retry/limit/bogus', 'unknown field bogus'), true);
  assert.equal(hasIssue(tryDoc({ retry: { limit: { attempt: 5 } } }), '/do/0/t/catch/retry/limit/attempt', 'limit.attempt must be an object'), true);
  assert.equal(hasIssue(tryDoc({ retry: { limit: { attempt: { bogus: 1 } } } }), '/do/0/t/catch/retry/limit/attempt/bogus', 'unknown field bogus'), true);
  assert.equal(hasIssue(tryDoc({ retry: { limit: { attempt: { count: 0 } } } }), '/do/0/t/catch/retry/limit/attempt/count', 'positive integer'), true);
  assert.equal(hasIssue(tryDoc({ retry: { limit: { attempt: { count: 2.5 } } } }), '/do/0/t/catch/retry/limit/attempt/count', 'positive integer'), true);

  assert.equal(hasIssue(tryDoc({ retry: { jitter: 5 } }), '/do/0/t/catch/retry/jitter', 'jitter must be an object'), true);
  assert.equal(hasIssue(tryDoc({ retry: { jitter: { bogus: 1, from: { seconds: 1 } } } }), '/do/0/t/catch/retry/jitter/bogus', 'unknown field bogus'), true);
  assert.equal(hasIssue(tryDoc({ retry: { jitter: { from: { seconds: 1 } } } }), '/do/0/t/catch/retry/jitter/to', 'jitter.to is required'), true);
  assert.equal(hasIssue(tryDoc({ retry: { jitter: { to: { seconds: 1 } } } }), '/do/0/t/catch/retry/jitter/from', 'jitter.from is required'), true);
  assert.equal(hasIssue(tryDoc({ retry: { jitter: { from: { seconds: 3 }, to: { seconds: 2 } } } }), '/do/0/t/catch/retry/jitter', 'must not exceed'), true);
  assert.equal(hasIssue(tryDoc({ retry: { jitter: { from: 5, to: { seconds: 2 } } } }), '/do/0/t/catch/retry/jitter/from', 'duration must be an object'), true);
  assert.ok(validateOpenWorkflowDocument(tryDoc({ retry: { limit: { attempt: { duration: { seconds: -4 } } } } })).issues.length > 0);

  const compiled = compileOpenWorkflowDocument(tryDoc({
    retry: {
      delay: { seconds: 1 },
      when: '.x',
      exceptWhen: '.y',
      limit: { attempt: { duration: { seconds: 5 } }, duration: { seconds: 9 } },
      jitter: { from: { seconds: 1 }, to: { seconds: 2 } },
    },
  }));
  const catcher = (compiled.tasks[0] as OwsTask & { kind: 'try' }).catcher!;
  assert.deepEqual(catcher.retry, {
    delayMs: 1000,
    backoff: null,
    maxAttempts: null,
    maxDurationMs: 5000,
    jitterMs: [1000, 2000],
    when: { kind: 'path', base: 'dot', segments: ['x'] },
    exceptWhen: { kind: 'path', base: 'dot', segments: ['y'] },
  });
  const onlyDuration = compileOpenWorkflowDocument(tryDoc({ retry: { limit: { duration: { seconds: 5 } } } }));
  assert.equal((onlyDuration.tasks[0] as OwsTask & { kind: 'try' }).catcher!.retry!.maxDurationMs, 5000);
});

test('retry backoff waits and jitter follow the declared policy', async () => {
  const constant = recorder();
  const c = await run(flakyDoc({ delay: { seconds: 1 }, backoff: { constant: {} }, limit: { attempt: { count: 2 } } }), {}, fails, constant.options);
  assert.equal(c.status, 'completed');
  assert.deepEqual(constant.sleeps, [1000]);
  assert.equal(c.context.caught, true);
  assert.deepEqual(c.trace.filter((entry) => entry.status === 'retried').map((entry) => entry.task), ['attempt']);

  const exponential = recorder();
  await run(flakyDoc({ delay: { seconds: 1 }, backoff: { exponential: {} }, limit: { attempt: { count: 4 } } }), {}, fails, exponential.options);
  assert.deepEqual(exponential.sleeps, [1000, 2000, 4000]);

  const linear = recorder();
  await run(flakyDoc({ delay: { seconds: 1 }, backoff: { linear: {} }, limit: { attempt: { count: 4 } } }), {}, fails, linear.options);
  assert.deepEqual(linear.sleeps, [1000, 2000, 3000]);

  const bare = recorder();
  await run(flakyDoc({ limit: { attempt: { count: 2 } } }), {}, fails, bare.options);
  assert.deepEqual(bare.sleeps, [0]);

  const jitterLow = recorder();
  await run(
    flakyDoc({ delay: { seconds: 9 }, backoff: { constant: {} }, jitter: { from: { seconds: 1 }, to: { seconds: 3 } }, limit: { attempt: { count: 2 } } }),
    {}, fails, { ...jitterLow.options, random: () => 0 },
  );
  assert.deepEqual(jitterLow.sleeps, [1000]);

  const jitterHigh = recorder();
  await run(
    flakyDoc({ backoff: { constant: {} }, jitter: { from: { seconds: 1 }, to: { seconds: 3 } }, limit: { attempt: { count: 2 } } }),
    {}, fails, { ...jitterHigh.options, random: () => 0.999 },
  );
  assert.equal(jitterHigh.sleeps.length, 1);
  assert.ok(jitterHigh.sleeps[0]! >= 1000 && jitterHigh.sleeps[0]! <= 3000, String(jitterHigh.sleeps[0]));

  // Default seams: a real timer, real clock and Math.random jitter all run.
  const real = await run(flakyDoc({ delay: { milliseconds: 1 }, jitter: { from: { milliseconds: 1 }, to: { milliseconds: 2 } }, limit: { attempt: { count: 2 } } }), {}, fails);
  assert.equal(real.status, 'completed');
  assert.equal(real.context.caught, true);
});

test('retry limits, duration, when and exceptWhen gate further attempts', async () => {
  const byDuration = recorder();
  await run(flakyDoc({ delay: { seconds: 1 }, limit: { duration: { seconds: 2 } } }), {}, fails, byDuration.options);
  assert.deepEqual(byDuration.sleeps, [1000, 1000]);

  const byAttemptDuration = recorder();
  await run(flakyDoc({ delay: { seconds: 1 }, limit: { attempt: { duration: { seconds: 1 } } } }), {}, fails, byAttemptDuration.options);
  assert.deepEqual(byAttemptDuration.sleeps, [1000]);

  const whenFalse = recorder();
  const wf = await run(flakyDoc({ when: '${ $err.status == 400 }', limit: { attempt: { count: 5 } } }), {}, fails, whenFalse.options);
  assert.deepEqual(whenFalse.sleeps, []);
  assert.equal(wf.context.caught, true);

  const whenTrue = recorder();
  await run(flakyDoc({ delay: { milliseconds: 0 }, when: '${ $err.status == 503 }', limit: { attempt: { count: 2 } } }), {}, fails, whenTrue.options);
  assert.deepEqual(whenTrue.sleeps, [0]);

  const exceptTrue = recorder();
  const et = await run(flakyDoc({ exceptWhen: '${ $err.status == 503 }', limit: { attempt: { count: 5 } } }), {}, fails, exceptTrue.options);
  assert.deepEqual(exceptTrue.sleeps, []);
  assert.equal(et.context.caught, true);

  const exceptFalse = recorder();
  await run(flakyDoc({ exceptWhen: '${ $err.status == 400 }', limit: { attempt: { count: 2 } } }), {}, fails, exceptFalse.options);
  assert.deepEqual(exceptFalse.sleeps, [0]);
});

test('retry stops at the step budget rather than livelocking', async () => {
  const sleeps: number[] = [];
  const result = await run(
    flakyDoc({ delay: { milliseconds: 0 }, limit: { attempt: { count: 1000 } } }),
    {}, fails, { maxSteps: 3, sleep: async (milliseconds) => { sleeps.push(milliseconds); } },
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.fault!.title, 'open workflow step limit exceeded');
  assert.equal(result.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.equal(result.fault!.instance, '/do/0/attempt');
  assert.deepEqual(sleeps, [0, 0]);
});

test('fault instance paths cover nested scopes, escaping and non-object faults', async () => {
  const nested = await run(docOf([
    {
      outer: {
        do: [
          {
            tryIt: {
              try: [{ deep: { call: 'flaky' } }],
              catch: { errors: { with: { status: 500 } } },
            },
          },
        ],
      },
    },
  ]), {}, fails);
  assert.equal(nested.status, 'failed');
  assert.equal(nested.fault!.instance, '/do/0/outer/do/0/tryIt/try/0/deep');
  assert.equal(nested.fault!.status, 503);

  const escaped = await run(docOf([{ 'a/b~c': { call: 'flaky' } }]), {}, fails);
  assert.equal(escaped.fault!.instance, '/do/0/a~1b~0c');

  const guard = await run(docOf([{ guard: { if: '${ .a | error("bad") }', set: { x: 1 } } }]));
  assert.equal(guard.status, 'failed');
  assert.equal(guard.fault!.type, WORKFLOW_ERRORS.OWS_EXPRESSION);
  assert.equal(guard.fault!.status, 400);
  assert.equal(guard.fault!.instance, '/do/0/guard');

  // An output filter fails after the task has returned; it is not a task fault
  // and therefore carries no instance path.
  const outputFault = await run(docOf([{ s: { set: { x: 1 }, output: { as: '${ error("out") }' } } }]));
  assert.equal(outputFault.status, 'failed');
  assert.equal(outputFault.fault!.instance, '');

  const plainError = await run(docOf([{ s: { call: 'plain' } }]), {}, {
    plain: () => { throw new Error('plain failure'); },
  });
  assert.equal(plainError.fault!.title, 'plain failure');
  assert.equal(plainError.fault!.instance, '/do/0/s');

  const nonError = await run(docOf([{ s: { call: 'text' } }]), {}, {
    text: () => { throw 'boom'; },
  });
  assert.equal(nonError.fault!.title, 'open workflow runtime failure');
  assert.equal(nonError.fault!.instance, '');

  const nullError = await run(docOf([{ s: { call: 'nil' } }]), {}, {
    nil: () => { throw null; },
  });
  assert.equal(nullError.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.equal(nullError.fault!.instance, '');
});
