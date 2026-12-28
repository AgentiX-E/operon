import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import {
  compileOpenWorkflowDocument, createEventBus, readEventValue, runOpenWorkflowDocument,
  validateOpenWorkflowDocument, WORKFLOW_ERRORS, WorkflowError,
} from '../../dist/workflow/index.js';
import type {
  FunctionRegistry, OwsEvent, OwsEventBus, OwsEventSubscription, OwsRunOptions, OwsRunResult, OwsTask,
} from '../../dist/workflow/index.js';

const header = { dsl: '1.1.0', namespace: 'test', name: 'listen', version: '1.0.0' };
const doc = (tasks: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  document: { ...header }, do: tasks, ...extra,
});
const leaves = (raw: unknown): string[] => {
  const issues = validateOpenWorkflowDocument(raw).issues;
  return issues.map((entry) => `${entry.path}:${entry.message}`);
};
const hasIssue = (raw: unknown, path: string, fragment: string): boolean =>
  validateOpenWorkflowDocument(raw).issues.some((entry) => entry.path === path && entry.message.includes(fragment));

function event(type: string, data: unknown, extra: Record<string, unknown> = {}): OwsEvent {
  return {
    id: `id-${type}`, specversion: '1.0', time: '2026-12-28T00:00:00.000Z',
    source: 'https://example.test/source', type, data, ...extra,
  } as OwsEvent;
}

const run = (
  raw: unknown,
  input: unknown = {},
  options: OwsRunOptions = {},
): Promise<OwsRunResult> => runOpenWorkflowDocument(compileOpenWorkflowDocument(raw), input, options);

const listenDoc = (listen: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  doc([{ watch: { listen, ...((extra.task ?? {}) as Record<string, unknown>) } }], (extra.top ?? {}) as Record<string, unknown>);

function listenTaskOf(raw: unknown): OwsTask & { kind: 'listen' } {
  const plan = compileOpenWorkflowDocument(raw);
  const task = plan.tasks[0]!;
  assert.equal(task.kind, 'listen');
  return task as OwsTask & { kind: 'listen' };
}

test('event bus delivers ordered fan-out, supports abort and idempotent close', async () => {
  const bus = createEventBus();
  assert.equal(bus.subscriberCount, 0);
  const first = bus.subscribe();
  const second = bus.subscribe();
  assert.equal(bus.subscriberCount, 2);

  const queued = event('a', { n: 1 });
  bus.publish(queued);
  assert.deepEqual(await first.next(), queued);
  assert.equal(await second.next(), queued);

  const waiterPromise = first.next();
  bus.publish(event('b', { n: 2 }));
  assert.equal((await waiterPromise)!.type, 'b');
  assert.equal((await second.next())!.type, 'b');

  const controller = new AbortController();
  const aborted = second.next(controller.signal);
  controller.abort();
  assert.equal(await aborted, null);

  const preAborted = new AbortController();
  preAborted.abort();
  assert.equal(await second.next(preAborted.signal), null);

  first.close();
  first.close();
  assert.equal(bus.subscriberCount, 1);
  assert.equal(await first.next(), null);
  bus.publish(event('c', { n: 3 }));
  second.close();
  assert.equal(bus.subscriberCount, 0);

  const sample = event('sample', { x: 1 });
  assert.deepEqual(readEventValue(sample, 'data'), { x: 1 });
  const envelope = readEventValue(sample, 'envelope') as Record<string, unknown>;
  assert.equal(envelope.type, 'sample');
  assert.equal(envelope.specversion, '1.0');
  assert.deepEqual(envelope.data, { x: 1 });
  assert.equal(readEventValue(sample, 'raw'), '{"x":1}');
  assert.equal(readEventValue(event('s', 'plain'), 'raw'), 'plain');
  assert.equal(readEventValue(event('n', null), 'raw'), 'null');
});

test('listen one awaits a matching event, filters expressions and reads data, envelope or raw', async () => {
  const bus = createEventBus();
  const running = run(listenDoc({ to: { one: { with: { type: 'com.example.temp' } } } }), {}, { eventBus: bus });
  setTimeout(() => {
    bus.publish(event('com.example.other', { ignored: true }));
    bus.publish(event('com.example.temp', { temperature: 39 }));
  }, 5);
  const completed = await running;
  assert.equal(completed.status, 'completed');
  assert.deepEqual(completed.output, [{ temperature: 39 }]);
  assert.equal(completed.trace.at(-1)!.status, 'completed');

  const expressionBus = createEventBus();
  const expressionRun = run(listenDoc({
    to: {
      any: [
        { with: { type: '/^com\\.example\\./', data: '${ .temperature > 38 }' } },
        { with: { type: 'exact', data: '${ .flag }' } },
        { with: { data: { kind: 'literal' } } },
      ],
    },
  }), {}, { eventBus: expressionBus });
  setTimeout(() => {
    expressionBus.publish(event('com.example.cold', { temperature: 20, flag: false }));
    expressionBus.publish(event('exact', { temperature: 10, flag: true }));
    expressionBus.publish(event('anything', { kind: 'literal' }));
  }, 5);
  const expressionResult = await expressionRun;
  assert.equal(expressionResult.status, 'completed');
  assert.deepEqual(expressionResult.output, [{ temperature: 10, flag: true }]);

  const literalBus = createEventBus();
  const literalRun = run(listenDoc({
    to: { one: { with: { type: 'regex-miss', count: '/^1/' } } },
    read: 'envelope',
  }), {}, { eventBus: literalBus });
  setTimeout(() => {
    literalBus.publish(event('regex-miss', { count: 12 }) as OwsEvent);
    literalBus.publish({ ...event('regex-miss', { count: '12' }), count: '12' } as unknown as OwsEvent);
  }, 5);
  const literalResult = await literalRun;
  assert.equal(literalResult.status, 'completed');
  const envelope = (literalResult.output as Array<Record<string, unknown>>)[0]!;
  assert.equal(envelope.type, 'regex-miss');
  assert.equal(envelope.count, '12');
  assert.deepEqual(envelope.data, { count: '12' });

  const rawBus = createEventBus();
  const rawRun = run(listenDoc({ to: { one: { with: { type: 'raw' } } }, read: 'raw' }), {}, { eventBus: rawBus });
  setTimeout(() => { rawBus.publish(event('raw', { text: 'body' })); }, 5);
  assert.deepEqual((await rawRun).output, ['{"text":"body"}']);
});

test('listen filters reject missing attributes, mismatched literals and predicate false values', async () => {
  const bus = createEventBus();
  const running = run(listenDoc({
    to: {
      one: {
        with: { type: 'flag', absent: 'value', data: '${ . }' },
      },
    },
  }), {}, { eventBus: bus });
  setTimeout(() => {
    bus.publish(event('flag', true));
    bus.publish({ ...event('flag', false), absent: 'value' } as unknown as OwsEvent);
    bus.publish({ ...event('flag', true), absent: 'other' } as unknown as OwsEvent);
    bus.publish({ ...event('flag', true), absent: 'value' } as unknown as OwsEvent);
  }, 5);
  const result = await running;
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, [true]);
});

function controllableBus(): OwsEventBus & { publish: (event: OwsEvent) => void; close: () => void } {
  const inner = createEventBus();
  let opened: { close(): void } | null = null;
  return {
    publish: (item: OwsEvent) => inner.publish(item),
    subscribe(): OwsEventSubscription {
      const subscription = inner.subscribe();
      opened = subscription;
      return subscription;
    },
    close: () => { opened?.close(); },
  };
}

test('listen any collects until an expression condition and ignores until-strategy events', async () => {
  const bus = createEventBus();
  const expressionRun = run(listenDoc({
    to: {
      any: [
        { with: { type: 'temp', data: '${ .temperature > 38 }' } },
        { with: { type: 'bpm' } },
      ],
      until: '( . | length ) > 1',
    },
  }), {}, { eventBus: bus });
  setTimeout(() => {
    bus.publish(event('noise', {}));
    bus.publish(event('temp', { temperature: 40 }));
    bus.publish(event('bpm', { bpm: 50 }));
    bus.publish(event('temp', { temperature: 41 }));
  }, 5);
  const expressionResult = await expressionRun;
  assert.equal(expressionResult.status, 'completed');
  assert.deepEqual(expressionResult.output, [{ temperature: 40 }, { bpm: 50 }]);

  const untilBus = createEventBus();
  const untilRun = run(listenDoc({
    to: {
      any: [],
      until: { one: { with: { type: 'stop' } } },
    },
  }), {}, { eventBus: untilBus });
  setTimeout(() => {
    untilBus.publish(event('tick', 1));
    untilBus.publish(event('stop', null));
    untilBus.publish(event('late', 2));
  }, 5);
  const untilResult = await untilRun;
  assert.equal(untilResult.status, 'completed');
  assert.deepEqual(untilResult.output, [1]);

  const allUntilBus = createEventBus();
  const allUntilRun = run(listenDoc({
    to: {
      any: [],
      until: { all: [{ with: { type: 'a' } }, { with: { type: 'b' } }] },
    },
  }), {}, { eventBus: allUntilBus });
  setTimeout(() => {
    allUntilBus.publish(event('a', 'first'));
    allUntilBus.publish(event('tick', 'collected'));
    allUntilBus.publish(event('b', 'second'));
  }, 5);
  const allUntilResult = await allUntilRun;
  assert.equal(allUntilResult.status, 'completed');
  assert.deepEqual(allUntilResult.output, ['collected']);

  const foreverBus = controllableBus();
  const foreverRun = run(listenDoc({
    to: { any: [], until: '${ false }' },
    foreach: { do: [{ note: { set: { seen: '${ . }' } } }] },
  }), {}, { eventBus: foreverBus });
  setTimeout(() => { foreverBus.publish(event('tick', 1)); }, 5);
  await new Promise<void>((resolve) => { setTimeout(resolve, 15); });
  foreverBus.publish(event('tick', 2));
  await new Promise<void>((resolve) => { setTimeout(resolve, 15); });
  foreverBus.publish(event('tick', 3));
  await new Promise<void>((resolve) => { setTimeout(resolve, 15); });
  foreverBus.close();
  const foreverResult = await foreverRun;
  assert.equal(foreverResult.status, 'completed');
  assert.deepEqual(foreverResult.output, [{ seen: 1 }, { seen: 2 }, { seen: 3 }]);
});

test('listen all correlates shared attributes and rejects mismatched expectations', async () => {
  const bus = createEventBus();
  const running = run(listenDoc({
    to: {
      all: [
        { with: { type: 'temperature' }, correlate: { roomId: { from: '.room' } } },
        {
          with: { type: 'humidity' },
          correlate: { roomId: { from: '.room', expect: 8 } },
        },
      ],
    },
  }), {}, { eventBus: bus });
  setTimeout(() => {
    bus.publish(event('temperature', { room: 8 }));
    bus.publish(event('temperature', { room: 9 }));
    bus.publish(event('humidity', { room: 9 }));
    bus.publish(event('humidity', { room: 8 }));
  }, 5);
  const result = await running;
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, [{ room: 8 }, { room: 8 }]);

  const expectBus = createEventBus();
  const expected = run(listenDoc({
    to: { one: { with: { type: 'reading' }, correlate: { id: { from: '.id', expect: 5 } } } },
  }), {}, { eventBus: expectBus });
  setTimeout(() => {
    expectBus.publish(event('reading', { id: 7 }));
    expectBus.publish(event('reading', { id: 5 }));
  }, 5);
  const expectResult = await expected;
  assert.equal(expectResult.status, 'completed');
  assert.deepEqual(expectResult.output, [{ id: 5 }]);
});

test('listen subscription closure before completion fails strict strategies', async () => {
  class ClosingBus implements OwsEventBus {
    subscribe() {
      return {
        next: async (): Promise<OwsEvent | null> => null,
        close(): void {},
      };
    }
  }
  const one = await run(listenDoc({ to: { one: { with: { type: 'x' } } } }), {}, { eventBus: new ClosingBus() });
  assert.equal(one.status, 'failed');
  assert.equal(one.fault!.type, WORKFLOW_ERRORS.OWS_RUNTIME);
  assert.equal(one.fault!.title, 'event subscription closed before the listen condition was met');
  assert.equal(one.fault!.instance, '/do/0/watch');

  const all = await run(listenDoc({ to: { all: [{ with: { type: 'x' } }] } }), {}, { eventBus: new ClosingBus() });
  assert.equal(all.status, 'failed');
  assert.equal(all.fault!.title, 'event subscription closed before the listen condition was met');

  const open = await run(listenDoc({ to: { any: [], until: '${ false }' } }), {}, { eventBus: new ClosingBus() });
  assert.equal(open.status, 'completed');
  assert.deepEqual(open.output, []);

  const openUntil = await run(
    listenDoc({ to: { any: [], until: { one: { with: { type: 'stop' } } } } }),
    {},
    { eventBus: new ClosingBus() },
  );
  assert.equal(openUntil.status, 'completed');
  assert.deepEqual(openUntil.output, []);

  const emitted = await run(doc([{ ping: { emit: { event: { type: 'ping', data: 1 } } } }]), {}, { eventBus: new ClosingBus() });
  assert.equal(emitted.status, 'completed');
});

test('listen foreach iterates items in order with context variables, output and export', async () => {
  const bus = createEventBus();
  const running = run(listenDoc({
    to: { any: [], until: '( . | length ) > 1' },
    foreach: {
      item: 'evt',
      at: 'idx',
      do: [
        { remember: { set: { label: '${ $evt.v }' } } },
        { number: { set: { n: '${ $idx }' } } },
      ],
      output: { as: { label: '${ $context.label }', n: '${ $context.n }' } },
      export: { as: { lastLabel: '${ $evt.v }' } },
    },
  }), {}, { eventBus: bus });
  setTimeout(() => {
    bus.publish(event('tick', { v: 'alpha' }));
    bus.publish(event('tick', { v: 'beta' }));
  }, 5);
  const result = await running;
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, [{ label: 'alpha', n: 0 }, { label: 'beta', n: 1 }]);
  assert.equal(result.context.lastLabel, 'beta');

  const plainBus = createEventBus();
  const plain = run(listenDoc({
    to: { any: [], until: '( . | length ) > 0' },
    foreach: { do: [{ touch: { set: { seen: '${ . }' } } }] },
  }), {}, { eventBus: plainBus });
  setTimeout(() => { plainBus.publish(event('tick', { v: 1 })); }, 5);
  const plainResult = await plain;
  assert.equal(plainResult.status, 'completed');
  assert.deepEqual(plainResult.output, [{ seen: { v: 1 } }]);
  assert.deepEqual(plainResult.context.item, { v: 1 });
  assert.equal(plainResult.context.index, 0);
});

test('listen foreach flow directives end or exit the iteration early', async () => {
  const endBus = createEventBus();
  const ended = run(doc([
    {
      watch: {
        listen: { to: { any: [], until: '( . | length ) > 1' } },
        foreach: {
          do: [{ stop: { set: { v: '${ . }' }, then: 'end' } }],
        },
      },
    },
    { never: { set: { reached: true } } },
  ]), {}, { eventBus: endBus });
  setTimeout(() => {
    endBus.publish(event('tick', 1));
    endBus.publish(event('tick', 2));
  }, 5);
  const endResult = await ended;
  assert.equal(endResult.status, 'completed');
  assert.deepEqual(endResult.output, [{ v: 1 }]);
  assert.equal(endResult.context.reached, undefined);

  const exitBus = createEventBus();
  const exited = run(doc([
    {
      watch: {
        listen: { to: { any: [], until: '( . | length ) > 0' } },
        foreach: {
          do: [{ stop: { set: { v: '${ . }' }, then: 'exit' } }],
        },
      },
    },
    { never: { set: { reached: true } } },
  ]), {}, { eventBus: exitBus });
  setTimeout(() => { exitBus.publish(event('tick', 5)); }, 5);
  const exitResult = await exited;
  assert.equal(exitResult.status, 'completed');
  assert.deepEqual(exitResult.output, [{ v: 5 }]);
  assert.equal(exitResult.context.reached, undefined);
});

test('listen validates strategy, filter, foreach and schedule shapes', () => {
  assert.ok(hasIssue(doc([{ a: { listen: 5 } }]), '/do/0/a/listen', 'listen must be an object'));
  assert.ok(hasIssue(listenDoc({ to: { one: { with: { type: 'x' } } }, extra: 1 }), '/do/0/watch/listen/extra', 'unknown listen field extra'));
  assert.ok(hasIssue(listenDoc({}), '/do/0/watch/listen/to', 'listen.to is required'));
  assert.ok(hasIssue(listenDoc({ to: { one: { with: { type: 'x' } } }, read: 'xml' }), '/do/0/watch/listen/read', 'listen.read must be data, envelope or raw'));
  assert.ok(hasIssue(listenDoc({ to: { one: { with: { type: 'x' } } }, read: 5 }), '/do/0/watch/listen/read', 'listen.read must be data, envelope or raw'));

  assert.ok(hasIssue(listenDoc({ to: 5 }), '/do/0/watch/listen/to', 'event consumption strategy must be an object'));
  assert.ok(hasIssue(listenDoc({ to: { one: { with: { type: 'x' } }, bogus: 1 } }), '/do/0/watch/listen/to/bogus', 'unknown event consumption field bogus'));
  assert.ok(hasIssue(listenDoc({ to: {} }), '/do/0/watch/listen/to', 'must declare exactly one of all, any or one'));
  assert.ok(hasIssue(listenDoc({ to: { any: [], one: { with: { type: 'x' } } } }), '/do/0/watch/listen/to', 'must declare exactly one of all, any or one'));
  assert.ok(hasIssue(listenDoc({ to: { all: 'x' } }), '/do/0/watch/listen/to/all', 'event consumption all must be an array'));
  assert.ok(hasIssue(listenDoc({ to: { all: [] } }), '/do/0/watch/listen/to/all', 'event consumption all must not be empty'));
  assert.ok(hasIssue(listenDoc({ to: { any: 'x' } }), '/do/0/watch/listen/to/any', 'event consumption any must be an array'));
  assert.ok(hasIssue(listenDoc({ to: { any: { with: { type: 'x' } } } }), '/do/0/watch/listen/to/any', 'event consumption any must be an array'));
  assert.ok(hasIssue(listenDoc({ to: { any: [5] } }), '/do/0/watch/listen/to/any/0', 'event filter must be an object'));
  assert.ok(hasIssue(listenDoc({ to: { one: { with: { type: 'x' }, extra: 1 } } }), '/do/0/watch/listen/to/one/extra', 'unknown event filter field extra'));
  assert.ok(hasIssue(listenDoc({ to: { one: {} } }), '/do/0/watch/listen/to/one/with', 'at least one with property'));
  assert.ok(hasIssue(listenDoc({ to: { one: { with: [] } } }), '/do/0/watch/listen/to/one/with', 'at least one with property'));
  assert.ok(hasIssue(listenDoc({ to: { one: { with: { type: '/[/' } } } }), '/do/0/watch/listen/to/one/with/type', 'invalid regular expression'));
  assert.equal(leaves(listenDoc({ to: { one: { with: { type: 'plain' } } } })).length, 0);
  assert.equal(leaves(listenDoc({ to: { one: { with: { type: '/abc' } } } })).length, 0);
  assert.equal(leaves(listenDoc({ to: { one: { with: { type: '/abc/1' } } } })).length, 0);

  assert.ok(hasIssue(listenDoc({ to: { one: { with: { type: 'x' }, correlate: 5 } } }), '/do/0/watch/listen/to/one/correlate', 'correlate must be an object'));
  assert.ok(hasIssue(listenDoc({ to: { one: { with: { type: 'x' }, correlate: { room: 5 } } } }), '/do/0/watch/listen/to/one/correlate/room', 'correlation must be an object'));
  assert.ok(hasIssue(listenDoc({ to: { one: { with: { type: 'x' }, correlate: { room: { from: '.r', extra: 1 } } } } }), '/do/0/watch/listen/to/one/correlate/room/extra', 'unknown correlation field extra'));
  assert.ok(hasIssue(listenDoc({ to: { one: { with: { type: 'x' }, correlate: { room: { from: '' } } } } }), '/do/0/watch/listen/to/one/correlate/room/from', 'correlation.from must be a non-empty expression'));
  assert.ok(hasIssue(listenDoc({ to: { one: { with: { type: 'x' }, correlate: { room: { from: '${ @ }' } } } } }), '/do/0/watch/listen/to/one/correlate/room/from', 'unsupported token'));

  assert.ok(hasIssue(listenDoc({ to: { any: [] }, }, { task: { foreach: 5 } }), '/do/0/watch/foreach', 'listen.foreach must be an object'));
  assert.ok(hasIssue(listenDoc({ to: { any: [] }, foreach: { extra: 1 } }), '/do/0/watch/foreach/extra', 'unknown foreach field extra'));
  assert.ok(hasIssue(listenDoc({ to: { any: [] }, foreach: { item: '' } }), '/do/0/watch/foreach/item', 'foreach.item must be a non-empty string'));
  assert.ok(hasIssue(listenDoc({ to: { any: [] }, foreach: { at: 5 } }), '/do/0/watch/foreach/at', 'foreach.at must be a non-empty string'));
  assert.ok(hasIssue(listenDoc({ to: { any: [] }, foreach: { do: 5 } }), '/do/0/watch/foreach/do', 'task list must be an array'));
  assert.equal(leaves(listenDoc({ to: { any: [] }, foreach: { do: [] } })).length, 0);
  const both = doc([{ a: { listen: { to: { any: [] }, foreach: { do: [] } }, foreach: { do: [] } } }]);
  assert.ok(hasIssue(both, '/do/0/a/foreach', 'listen foreach must be declared once'));

  assert.ok(hasIssue(listenDoc({ to: { any: [], until: 5 } }), '/do/0/watch/listen/to/until', 'until must be an expression string or an event consumption strategy'));
  assert.ok(hasIssue(listenDoc({ to: { any: [], until: '${ @ }' } }), '/do/0/watch/listen/to/until', 'unsupported token'));
  assert.ok(hasIssue(listenDoc({ to: { any: [], until: { one: {} } } }), '/do/0/watch/listen/to/until/one/with', 'at least one with property'));
  const nested = doc([{ a: { listen: { to: { any: [], until: { any: [], until: '${ true }' } } } } }]);
  assert.ok(hasIssue(nested, '/do/0/a/listen/to/until/until', 'nested until strategy is not allowed'));
  assert.equal(leaves(listenDoc({ to: { one: { with: { type: 'x' } } } })).length, 0);

  const task = listenTaskOf(listenDoc({
    to: { any: [], until: '${ true }' },
    foreach: { item: 'e', at: 'i', do: [], output: { as: '.x' }, export: { as: { out: '.x' } } },
  }));
  assert.equal(task.read, 'data');
  assert.equal(task.strategy.mode, 'any');
  assert.ok(task.strategy.untilExpression !== null);
  assert.equal(task.foreach!.item, 'e');
  assert.equal(task.foreach!.at, 'i');
  const inside = listenTaskOf(listenDoc({
    to: { one: { with: { type: 'x' } } },
    read: 'raw',
    foreach: { do: [] },
  }));
  assert.equal(inside.read, 'raw');
  assert.equal(inside.foreach!.item, 'item');
  assert.equal(inside.foreach!.at, 'index');
});

test('listen examples from the official suite execute against the event bus', async () => {
  const example = (name: string): unknown => JSON.parse(
    readFileSync(new URL(`./fixtures/openworkflow/examples/${name}.json`, import.meta.url), 'utf8'),
  ) as unknown;
  const runExample = (name: string, bus: OwsEventBus, input: unknown = {}, tools: FunctionRegistry = {}): Promise<OwsRunResult> =>
    runOpenWorkflowDocument(compileOpenWorkflowDocument(example(name)), input, { functions: tools, eventBus: bus });

  const anyBus = createEventBus();
  const anyRun = runExample('listen-to-any', anyBus);
  setTimeout(() => { anyBus.publish(event('com.fake-hospital.vitals.measurements.temperature', { temperature: 39 })); }, 5);
    const anyResult = await anyRun;
  assert.equal(anyResult.status, 'completed');

  const allBus = createEventBus();
  const allRun = runExample('listen-to-all_read-envelope', allBus);
  setTimeout(() => {
    allBus.publish(event('com.fake-hospital.vitals.measurements.temperature', { temperature: 40 }));
    allBus.publish(event('com.fake-hospital.vitals.measurements.bpm', { bpm: 40 }));
  }, 5);
    const allResult = await allRun;
  assert.equal(allResult.status, 'completed');
  const envelopeList = allResult.output as Array<Record<string, unknown>>;
  assert.equal(envelopeList.length, 2);
  assert.equal(envelopeList[0]!.time, '2026-12-28T00:00:00.000Z');

  const conditionBus = createEventBus();
  const conditionRun = runExample('listen-to-any-until-condition', conditionBus);
  setTimeout(() => {
    conditionBus.publish(event('com.example.tick', 1));
    conditionBus.publish(event('com.example.tick', 2));
    conditionBus.publish(event('com.example.tick', 3));
    conditionBus.publish(event('com.example.tick', 4));
  }, 5);
    const conditionResult = await conditionRun;
  assert.equal(conditionResult.status, 'completed');
  assert.equal((conditionResult.output as unknown[]).length, 4);

  const consumedBus = createEventBus();
  const consumedRun = runExample('listen-to-any-until-consumed', consumedBus);
  setTimeout(() => {
    consumedBus.publish(event('com.fake-hospital.vitals.measurements.temperature', { temperature: 39 }));
    consumedBus.publish(event('com.fake-hospital.patient.checked-out', {}));
  }, 5);
    const consumedResult = await consumedRun;
  assert.equal(consumedResult.status, 'completed');
  assert.equal((consumedResult.output as unknown[]).length, 1);

  const filterBus = createEventBus();
  const filterRun = runExample('listen-to-any-filter', filterBus);
  setTimeout(() => {
    filterBus.publish(event('com.fake-hospital.vitals.measurements.temperature', { temperature: 36 }));
    filterBus.publish(event('com.fake-hospital.vitals.measurements.bpm', { bpm: 50 }));
  }, 5);
    const filterResult = await filterRun;
  assert.equal(filterResult.status, 'completed');

  const oneBus = createEventBus();
  const calls: Array<Record<string, unknown>> = [];
  const oneRun = runExample('listen-to-one', oneBus, { carId: 'car-7' }, {
    http: async (args) => { calls.push(args); return { started: true }; },
  });
  setTimeout(() => {
    oneBus.publish(event('com.virtual-wf-powered-race.events.race.started.v1', { car: 'car-7' }));
  }, 5);
    const oneResult = await oneRun;
  assert.equal(oneResult.status, 'completed');
  assert.equal(calls.length, 1);
  assert.equal((calls[0]!.endpoint as Record<string, unknown>).uri, 'https://virtual-wf-powered-race.com/api/v4/cars/{carId}/start');

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/room/')) {
        const body = chunks.length === 0 ? null : JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ body, path: url.pathname }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: url.pathname }));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const { port } = server.address() as AddressInfo;
    const foreverBus = createEventBus();
    const foreverCalls: Array<Record<string, unknown>> = [];
    const foreverRun = runExample('listen-to-any-forever-foreach', foreverBus, { roomId: 'room-1' }, {
      http: async (args) => {
        foreverCalls.push(args);
        const endpoint = typeof args.endpoint === 'string'
          ? args.endpoint
          : String((args.endpoint as Record<string, unknown>).uri);
        const body = args.body as Record<string, unknown>;
        const uri = endpoint.replace('{roomId}', String(body.roomId ?? 'room-1'));
        const response = await fetch(`http://127.0.0.1:${port}${new URL(uri).pathname}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(args.body ?? null),
        });
        return response.json();
      },
    });
    const foreverDone = foreverRun.then(() => 'done');
    await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
    foreverBus.publish(event('gossip', { text: 'one' }));
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (foreverCalls.length >= 1) resolve();
        else setTimeout(check, 5);
      };
      check();
    });
    foreverBus.publish(event('gossip', { text: 'two' }));
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (foreverCalls.length >= 2) resolve();
        else setTimeout(check, 5);
      };
      check();
    });
    assert.equal(foreverCalls.length, 2);
    assert.equal((await Promise.race([foreverDone, new Promise((resolve) => { setTimeout(() => resolve('pending'), 10); })])), 'pending');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => { server.close((err) => (err ? reject(err) : resolve())); });
  }
});

test('workflow timeout aborts listen and lets fast workflows complete', async () => {
  const timedOut = await run(
    listenDoc({ to: { one: { with: { type: 'never' } } } }, { top: { timeout: { after: { milliseconds: 10 } } } }),
  );
  assert.equal(timedOut.status, 'failed');
  assert.equal(timedOut.fault!.type, WORKFLOW_ERRORS.OWS_TIMEOUT);
  assert.equal(timedOut.fault!.instance, '');
  assert.equal(timedOut.fault!.status, 500);

  const fast = await run(doc([{ a: { set: { ok: true } } }], { timeout: { after: { milliseconds: 1000 } } }));
  assert.equal(fast.status, 'completed');
  assert.deepEqual(fast.output, { ok: true });

  try {
    compileOpenWorkflowDocument(doc([], { timeout: 5 }));
    assert.fail('timeout must be an object');
  } catch (error) {
    assert.ok(error instanceof WorkflowError);
    assert.equal(error.code, WORKFLOW_ERRORS.OWS_INVALID);
  }
});
