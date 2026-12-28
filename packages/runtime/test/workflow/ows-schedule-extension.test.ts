import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  compileOpenWorkflowDocument, createEventBus, isValidCronExpression, nextCronTime,
  nextScheduledRunAt, runOpenWorkflowDocument, scheduledWorkflowInput, validateOpenWorkflowDocument,
  WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';
import type {
  FunctionRegistry, OwsEvent, OwsRunOptions, OwsRunResult, OwsSchedule, OwsTask,
} from '../../dist/workflow/index.js';

const header = { dsl: '1.1.0', namespace: 'test', name: 'schedule', version: '1.0.0' };
const doc = (tasks: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  document: { ...header }, do: tasks, ...extra,
});
const useDoc = (use: unknown, tasks: unknown = []): Record<string, unknown> => doc(tasks, { use });
const hasIssue = (raw: unknown, path: string, fragment: string): boolean =>
  validateOpenWorkflowDocument(raw).issues.some((entry) => entry.path === path && entry.message.includes(fragment));
const leaves = (raw: unknown): string[] => validateOpenWorkflowDocument(raw).issues.map((e) => `${e.path}:${e.message}`);
const run = (
  raw: unknown,
  input: unknown = {},
  functions: FunctionRegistry = {},
  options: Omit<OwsRunOptions, 'functions'> = {},
): Promise<OwsRunResult> => runOpenWorkflowDocument(compileOpenWorkflowDocument(raw), input, { functions, ...options });
const runExpr = async (expr: string): Promise<unknown> => {
  const result = await run(doc([{ t: { set: { v: expr } } }]));
  assert.equal(result.status, 'completed');
  return (result.output as Record<string, unknown>).v;
};
const event = (type: string, data: unknown): OwsEvent => ({
  id: `id-${type}`, specversion: '1.0', time: '2026-12-28T10:00:00.000Z',
  source: 'https://example.test/source', type, data,
});

test('cron expressions validate field grammar and reject malformed specs', () => {
  const valid = ['* * * * *', '0 0 * * *', '*/15 9-17 * * 1-5', '0,30 0 1,15 * 7', '10/5 * * * *'];
  for (const expression of valid) assert.equal(isValidCronExpression(expression), true, expression);
  const invalid = [
    '', '* * * *', '* * * * * *', '1,,2 * * * *', '*/5/2 * * * *', '*/x * * * *', '*/0 * * * *',
    'a * * * *', '1-b * * * *', '5-2 * * * *', '60 * * * *', '1-2-3 * * * *', '1 * * * 8', '-1 * * * *',
  ];
  for (const expression of invalid) assert.equal(isValidCronExpression(expression), false, expression);
});

test('nextCronTime resolves UTC schedules across day, weekday and month boundaries', () => {
  const from = new Date('2026-12-28T19:56:30.000Z');
  assert.equal(nextCronTime('0 0 * * *', from)!.toISOString(), '2026-12-29T00:00:00.000Z');
  assert.equal(nextCronTime('*/15 * * * *', from)!.toISOString(), '2026-12-28T20:00:00.000Z');
  assert.equal(nextCronTime('0 0 * * 5', new Date('2026-12-28T00:00:00.000Z'))!.toISOString(), '2027-01-01T00:00:00.000Z');
  assert.equal(nextCronTime('0 0 15 * *', from)!.toISOString(), '2027-01-15T00:00:00.000Z');
  assert.equal(nextCronTime('0 0 2 * 5', new Date('2026-12-28T00:00:00.000Z'))!.toISOString(), '2027-01-01T00:00:00.000Z');
  assert.equal(nextCronTime('0 0 31 * 1', new Date('2026-12-28T00:00:00.000Z'))!.toISOString(), '2026-12-31T00:00:00.000Z');
  assert.equal(nextCronTime('0 0 1 2 *', new Date('2026-01-01T00:00:00.000Z'))!.toISOString(), '2026-02-01T00:00:00.000Z');
  assert.equal(nextCronTime('0 0 * * 7', new Date('2026-12-28T00:00:00.000Z'))!.toISOString(), '2027-01-03T00:00:00.000Z');
  assert.equal(nextCronTime('0 0 30 2 *', from), null);
  assert.equal(nextCronTime('not a cron', from), null);
});

test('nextScheduledRunAt and scheduledWorkflowInput cover every trigger kind', () => {
  const from = new Date('2026-12-28T20:00:00.000Z');
  const completedAt = new Date('2026-12-28T20:00:30.000Z');
  const every: OwsSchedule = { kind: 'every', durationMs: 5000 };
  const after: OwsSchedule = { kind: 'after', durationMs: 3000 };
  const cron: OwsSchedule = { kind: 'cron', expression: '0 0 * * *' };
  const on: OwsSchedule = {
    kind: 'on',
    read: 'data',
    strategy: { mode: 'one', filters: [], untilExpression: null, untilStrategy: null },
  };
  assert.equal(nextScheduledRunAt(every, { from })!.toISOString(), '2026-12-28T20:00:05.000Z');
  assert.equal(nextScheduledRunAt(after, { from, completedAt })!.toISOString(), '2026-12-28T20:00:33.000Z');
  assert.equal(nextScheduledRunAt(after, { from }), null);
  assert.equal(nextScheduledRunAt(cron, { from })!.toISOString(), '2026-12-29T00:00:00.000Z');
  assert.equal(nextScheduledRunAt(on, { from }), null);

  const sample = event('tick', { n: 1 });
  assert.deepEqual(scheduledWorkflowInput(null, [sample]), []);
  assert.deepEqual(scheduledWorkflowInput(every, [sample]), []);
  assert.deepEqual(scheduledWorkflowInput(on, [sample]), [{ n: 1 }]);
  const envelopeOn: OwsSchedule = { ...on, read: 'envelope' };
  assert.equal((scheduledWorkflowInput(envelopeOn, [sample])[0] as Record<string, unknown>).type, 'tick');
  const rawOn: OwsSchedule = { ...on, read: 'raw' };
  assert.deepEqual(scheduledWorkflowInput(rawOn, [sample]), ['{"n":1}']);
});

test('schedule and timeout fields validate, compile and change the document digest', () => {
  assert.ok(hasIssue(doc([], { schedule: 5 }), '/schedule', 'schedule must be an object'));
  assert.ok(hasIssue(doc([], { schedule: { bogus: 1 } }), '/schedule/bogus', 'unknown schedule field bogus'));
  assert.ok(hasIssue(doc([], { schedule: {} }), '/schedule', 'exactly one of every, cron, after or on'));
  assert.ok(hasIssue(doc([], { schedule: { every: { seconds: 1 }, after: { seconds: 2 } } }), '/schedule', 'exactly one of every, cron, after or on'));
  assert.ok(hasIssue(doc([], { schedule: { every: { seconds: 1 }, read: 'data' } }), '/schedule/read', 'schedule.read is only allowed with schedule.on'));
  assert.ok(hasIssue(
    doc([], { schedule: { on: { one: { with: { type: 'x' } } }, read: 'xml' } }),
    '/schedule/read', 'schedule.read must be data, envelope or raw',
  ));
  assert.ok(hasIssue(doc([], { schedule: { cron: 5 } }), '/schedule/cron', 'five-field cron expression'));
  assert.ok(hasIssue(doc([], { schedule: { cron: 'bad cron' } }), '/schedule/cron', 'five-field cron expression'));
  assert.ok(hasIssue(doc([], { schedule: { on: {} } }), '/schedule/on', 'exactly one of all, any or one'));
  assert.ok(hasIssue(doc([], { schedule: { every: { bogus: 1 } } }), '/schedule/every/bogus', 'unknown duration field bogus'));
  assert.ok(hasIssue(doc([], { schedule: { after: { seconds: -1 } } }), '/schedule/after/seconds', 'non-negative integer'));

  const everyPlan = compileOpenWorkflowDocument(doc([], { schedule: { every: { seconds: 30 } } }));
  assert.deepEqual(everyPlan.schedule, { kind: 'every', durationMs: 30000 });
  const afterPlan = compileOpenWorkflowDocument(doc([], { schedule: { after: 'PT2M' } }));
  assert.deepEqual(afterPlan.schedule, { kind: 'after', durationMs: 120000 });
  const cronPlan = compileOpenWorkflowDocument(doc([], { schedule: { cron: '0 0 * * *' } }));
  assert.deepEqual(cronPlan.schedule, { kind: 'cron', expression: '0 0 * * *' });
  const onPlan = compileOpenWorkflowDocument(doc([], {
    schedule: { on: { one: { with: { type: 'com.example.tick' } } }, read: 'envelope' },
  }));
  const onSchedule = onPlan.schedule as OwsSchedule & { kind: 'on' };
  assert.equal(onSchedule.kind, 'on');
  assert.equal(onSchedule.read, 'envelope');
  assert.equal(onSchedule.strategy.mode, 'one');

  const base = compileOpenWorkflowDocument(doc([{ a: { set: { v: 1 } } }]));
  assert.notEqual(compileOpenWorkflowDocument(doc([{ a: { set: { v: 1 } } }], {
    schedule: { every: { seconds: 1 } },
  })).digest, base.digest);
  assert.equal(base.schedule, null);
  assert.equal(base.timeoutMs, null);

  assert.ok(hasIssue(doc([], { timeout: 5 }), '/timeout', 'timeout must be an object'));
  assert.ok(hasIssue(doc([], { timeout: { foo: 1 } }), '/timeout/foo', 'unknown timeout field foo'));
  assert.ok(hasIssue(doc([], { timeout: {} }), '/timeout/after', 'timeout.after is required'));
  assert.ok(hasIssue(doc([], { timeout: { after: 5 } }), '/timeout/after', 'duration'));
  const timeoutPlan = compileOpenWorkflowDocument(doc([], { timeout: { after: 'PT1.5S' } }));
  assert.equal(timeoutPlan.timeoutMs, 1500);
  assert.equal(compileOpenWorkflowDocument(doc([], { timeout: { after: { seconds: 2 } } })).timeoutMs, 2000);
});

test('use.extensions validates entries, task lists and duplicates', () => {
  assert.ok(hasIssue(doc([], { use: { extensions: 5 } }), '/use/extensions', 'use.extensions must be an array'));
  assert.ok(hasIssue(useDoc({ extensions: [5] }), '/use/extensions/0', 'extension must be an object'));
  assert.ok(hasIssue(useDoc({ extensions: [{}] }), '/use/extensions/0', 'exactly one extension name'));
  assert.ok(hasIssue(useDoc({ extensions: [{ a: {}, b: {} }] }), '/use/extensions/0', 'exactly one extension name'));
  assert.ok(hasIssue(useDoc({ extensions: [{ a: 5 }] }), '/use/extensions/0/a', 'extension body must be an object'));
  assert.ok(hasIssue(useDoc({ extensions: [{ a: { extra: 1 } }] }), '/use/extensions/0/a/extra', 'unknown extension field extra'));
  assert.ok(hasIssue(useDoc({ extensions: [{ a: {} }] }), '/use/extensions/0/a/extend', 'extension.extend is required'));
  assert.ok(hasIssue(useDoc({ extensions: [{ a: { extend: 'teleport' } }] }), '/use/extensions/0/a/extend', 'extend must name a supported task type or all'));
  assert.ok(hasIssue(useDoc({ extensions: [{ a: { extend: 'call', when: 5 } }] }), '/use/extensions/0/a/when', 'expression must be a string'));
  assert.ok(hasIssue(useDoc({ extensions: [{ a: { extend: 'call', before: 5 } }] }), '/use/extensions/0/a/before', 'task list must be an array'));
  assert.ok(hasIssue(useDoc({ extensions: [{ a: { extend: 'call', after: 5 } }] }), '/use/extensions/0/a/after', 'task list must be an array'));
  assert.ok(hasIssue(
    useDoc({ extensions: [{ dup: { extend: 'all' } }, { dup: { extend: 'all' } }] }),
    '/use/extensions/1', 'duplicate extension dup',
  ));

  assert.deepEqual(compileOpenWorkflowDocument(doc([])).use.extensions, []);
  assert.deepEqual(compileOpenWorkflowDocument(useDoc({ extensions: [] })).use.extensions, []);
  const plan = compileOpenWorkflowDocument(useDoc({
    extensions: [{
      mock: {
        extend: 'call',
        when: '${ $task.call == "http" }',
        before: [{ probe: { set: { a: 1 } } }],
        after: [{ done: { set: { b: 2 } } }],
      },
    }],
  }));
  const extension = plan.use.extensions[0]!;
  assert.equal(extension.name, 'mock');
  assert.equal(extension.extend, 'call');
  assert.equal(extension.before.length, 1);
  assert.equal(extension.after.length, 1);
  assert.equal(extension.when!.kind, 'binary');
  assert.deepEqual(leaves(useDoc({ extensions: [{ idle: { extend: 'wait' } }] })), []);
});

test('string builtins and $task evaluate inside and outside extensions', async () => {
  assert.equal(await runExpr('${ "abc" | startswith("ab") }'), true);
  assert.equal(await runExpr('${ "abc" | startswith("bc") }'), false);
  assert.equal(await runExpr('${ "abc" | endswith("bc") }'), true);
  assert.equal(await runExpr('${ "abc" | endswith("ab") }'), false);
  assert.equal(await runExpr('${ "abc" | contains("b") }'), true);
  assert.equal(await runExpr('${ "abc" | contains("z") }'), false);
  assert.equal(await runExpr('${ 5 | startswith("5") }'), false);
  assert.equal(await runExpr('${ "abc" | startswith(5) }'), false);
  assert.equal(await runExpr('${ 5 | endswith("5") }'), false);
  assert.equal(await runExpr('${ 5 | contains("5") }'), false);
  assert.equal(await runExpr('${ $task }'), null);
  assert.equal(await runExpr('${ $task.reference }'), null);

  for (const raw of [
    '${ "abc" | startswith() }',
    '${ "abc" | startswith("a", "b") }',
    '${ "abc" | endswith() }',
    '${ "abc" | contains() }',
  ]) {
    assert.ok(hasIssue(doc([{ t: { set: { v: raw } } }]), '/do/0/t/set/v', 'takes exactly one argument'), raw);
  }
});

test('extensions intercept calls with before tasks and exit directives', async () => {
  const extension = {
    mockService: {
      extend: 'call',
      when: '($task.with.endpoint != null and ($task.with.endpoint | startswith("https://mocked.service.com"))) or ($task.with.endpoint.uri != null and ($task.with.endpoint.uri | startswith("https://mocked.service.com")))',
      before: [{
        mockResponse: {
          set: { statusCode: 200, headers: { 'Content-Type': 'application/json' }, content: { foo: { bar: 'baz' } } },
          then: 'exit',
        },
      }],
    },
  };
  const mocked = await run(useDoc({ extensions: [extension] }, [
    {
      callHttp: {
        call: 'http',
        with: { method: 'get', endpoint: { uri: 'https://mocked.service.com/sample' } },
      },
    },
  ]), {}, {
    http: () => { throw new Error('http must not be called'); },
  });
  assert.equal(mocked.status, 'completed');
  assert.deepEqual(mocked.output, {
    statusCode: 200, headers: { 'Content-Type': 'application/json' }, content: { foo: { bar: 'baz' } },
  });
  assert.ok(mocked.trace.some((entry) =>
    entry.task === 'mockResponse'
    && entry.path === '/do/0/callHttp/extensions/mockService/before/0/mockResponse'
    && entry.status === 'completed'));

  const calls: Array<Record<string, unknown>> = [];
  const passThrough = await run(useDoc({ extensions: [extension] }, [
    {
      callHttp: {
        call: 'http',
        with: { method: 'get', endpoint: { uri: 'https://fake.com/sample' } },
      },
    },
  ]), {}, {
    http: async (args) => { calls.push(args); return { real: true }; },
  });
  assert.equal(passThrough.status, 'completed');
  assert.deepEqual(passThrough.output, { real: true });
  assert.equal(calls.length, 1);

  const stringCalls: Array<Record<string, unknown>> = [];
  const stringEndpoint = await run(useDoc({ extensions: [extension] }, [
    {
      callHttp: {
        call: 'http',
        with: { method: 'get', endpoint: 'https://mocked.service.com/str' },
      },
    },
  ]), {}, {
    http: async (args) => { stringCalls.push(args); return { real: true }; },
  });
  assert.equal(stringEndpoint.status, 'completed');
  assert.deepEqual(stringEndpoint.output, {
    statusCode: 200, headers: { 'Content-Type': 'application/json' }, content: { foo: { bar: 'baz' } },
  });
  assert.equal(stringCalls.length, 0);
});

test('extensions observe tasks with before and after hooks without recursing', async () => {
  const logs: Array<Record<string, unknown>> = [];
  const functions: FunctionRegistry = {
    log: async (args) => { logs.push(args); return args; },
    ping: async () => ({ pong: 1 }),
  };
  const extension = {
    logging: {
      extend: 'all',
      before: [{ beforeLog: { call: 'log', with: { phase: 'before', ref: '${ $task.reference }' } } }],
      after: [{ afterLog: { call: 'log', with: { phase: 'after', ref: '${ $task.reference }', value: '${ . }' } } }],
    },
  };
  const result = await run(useDoc({ extensions: [extension] }, [
    { sample: { call: 'ping', with: { n: 1 } } },
    { done: { set: { ok: true } } },
  ]), {}, functions);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { ok: true });
  assert.deepEqual(logs, [
    { phase: 'before', ref: 'sample' },
    { phase: 'after', ref: 'sample', value: { pong: 1 } },
    { phase: 'before', ref: 'done' },
    { phase: 'after', ref: 'done', value: { ok: true } },
  ]);
});

test('extensions support composite targeting, conditions, ordering and optional hooks', async () => {
  const logs: string[] = [];
  const functions: FunctionRegistry = {
    log: async (args) => { logs.push(String(args.msg)); return args; },
  };
  const extensions = [
    {
      afterOnly: {
        extend: 'set',
        after: [{ record: { call: 'log', with: { msg: 'after' } } }],
      },
    },
    {
      beforeOnly: {
        extend: 'set',
        before: [{ mark: { set: { marked: true } } }],
      },
    },
    {
      skipped: {
        extend: 'call',
        before: [{ never: { call: 'log', with: { msg: 'never' } } }],
      },
    },
    {
      compositeHook: {
        extend: 'composite',
        when: '${ $task.kind == "do" }',
        before: [{ see: { call: 'log', with: { msg: 'composite' } } }],
      },
    },
  ];
  const result = await run(useDoc({ extensions }, [
    { outer: { do: [{ inner: { set: { v: 1 } } }] } },
  ]), {}, functions);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.context.marked, true);
  assert.deepEqual(result.output, { v: 1 });
  assert.deepEqual(logs, ['composite', 'after']);
  const composite = result.trace.find((entry) => entry.task === 'see');
  assert.equal(composite!.path, '/do/0/outer/extensions/compositeHook/before/0/see');
});

test('extension guards can select tasks by kind and endpoint shape', async () => {
  const logs: string[] = [];
  const functions: FunctionRegistry = {
    log: async (args) => { logs.push(String(args.msg)); return args; },
  };
  const extension = {
    guard: {
      extend: 'call',
      when: '${ $task.call == "echo" }',
      before: [{ mark: { call: 'log', with: { msg: 'guarded' } } }],
    },
  };
  const result = await run(useDoc({ extensions: [extension] }, [
    { other: { call: 'echo', with: { x: 1 } } },
    { second: { call: 'echo', with: { y: 2 } } },
  ]), {}, {
    log: functions.log!,
    echo: async (args) => args,
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(logs, ['guarded', 'guarded']);
  assert.deepEqual(result.output, { y: 2 });
});

test('schedule examples execute and scheduled inputs feed event-driven workflows', async () => {
  const example = (name: string): unknown => JSON.parse(
    readFileSync(new URL(`./fixtures/openworkflow/examples/${name}.json`, import.meta.url), 'utf8'),
  ) as unknown;

  const cronPlan = compileOpenWorkflowDocument(example('schedule-cron'));
  assert.deepEqual(cronPlan.schedule, { kind: 'cron', expression: '0 0 * * *' });
  const cronCalls: Array<Record<string, unknown>> = [];
  const cronResult = await runOpenWorkflowDocument(cronPlan, {}, {
    functions: { http: async (args) => { cronCalls.push(args); return { started: true }; } },
  });
  assert.equal(cronResult.status, 'completed');
  assert.equal(cronCalls[0]!.endpoint, 'https://example.com/api/v1/backup/start');

  const eventPlan = compileOpenWorkflowDocument(example('schedule-event-driven'));
  const eventSchedule = eventPlan.schedule as OwsSchedule & { kind: 'on' };
  assert.equal(eventSchedule.kind, 'on');
  const trigger = event('com.example.hospital.events.patients.heartbeat.low', {
    patient: { id: 'p-1', name: 'Ada', room: { number: 7 }, vitals: { bpm: 42 } },
    timestamp: '2026-12-28T10:00:00.000Z',
  });
  // The upstream example indexes `.data` on each triggering event, so its
  // workflow input array is the envelope form.
  const triggerInput = [trigger];
  const eventCalls: Array<Record<string, unknown>> = [];
  const eventResult = await runOpenWorkflowDocument(eventPlan, triggerInput, {
    functions: { http: async (args) => { eventCalls.push(args); return { notified: true }; } },
  });
  assert.equal(eventResult.status, 'completed');
  const body = eventCalls[0]!.body as Record<string, unknown>;
  assert.equal(body.patientId, 'p-1');
  assert.equal(body.patientName, 'Ada');
  assert.equal(body.roomNumber, 7);
  assert.deepEqual(body.vitals, { heartRate: 42, timestamp: '2026-12-28T10:00:00.000Z' });

  const setPlan = compileOpenWorkflowDocument(example('set'));
  const setInput = scheduledWorkflowInput(setPlan.schedule, [trigger]);
  const setResult = await runOpenWorkflowDocument(setPlan, setInput);
  assert.equal(setResult.status, 'completed');
  assert.deepEqual((setResult.output as Record<string, unknown>).startEvent, trigger.data);

  const expressionPlan = compileOpenWorkflowDocument(example('set-expression'));
  const expressionResult = await runOpenWorkflowDocument(
    expressionPlan,
    scheduledWorkflowInput(expressionPlan.schedule, [trigger]),
  );
  assert.equal(expressionResult.status, 'completed');
  assert.deepEqual(expressionResult.output, trigger.data);

  const accumulate = compileOpenWorkflowDocument(example('accumulate-room-readings'));
  assert.equal(accumulate.timeoutMs, 3_600_000);
  assert.equal(accumulate.schedule, null);
});

test('extension and scheduled runtime keep task types and faults intact', async () => {
  const task = compileOpenWorkflowDocument(doc([{ a: { set: { v: 1 } } }])).tasks[0] as OwsTask;
  assert.equal(task.kind, 'set');
  const faulted = await run(useDoc({
    extensions: [{
      guard: {
        extend: 'set',
        before: [{ probe: { call: 'missing' } }],
      },
    }],
  }, [{ a: { set: { v: 1 } } }]));
  assert.equal(faulted.status, 'failed');
  assert.equal(faulted.fault!.type, WORKFLOW_ERRORS.TOOL_UNRESOLVED);
  assert.equal(faulted.fault!.instance, '/do/0/a/extensions/guard/before/0/probe');

  const bus = createEventBus();
  const listenedPromise = runOpenWorkflowDocument(
    compileOpenWorkflowDocument(useDoc({
      extensions: [{
        listenHook: {
          extend: 'listen',
          when: '${ $task.kind == "listen" }',
          after: [{ note: { set: { saw: '${ . }' } } }],
        },
      }],
    }, [{ watch: { listen: { to: { one: { with: { type: 'go' } } } } } }])),
    {},
    { eventBus: bus },
  );
  setTimeout(() => { bus.publish(event('go', { ready: true })); }, 5);
  const listened = await listenedPromise;
  assert.equal(listened.status, 'completed');
  assert.deepEqual(listened.context.saw, [{ ready: true }]);
});

