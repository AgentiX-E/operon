import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateDefinition, compileDefinition, collectCalls, entryOf, WorkflowError, WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';

const doc = { dsl: '1.1.0', namespace: 'acme', name: 'flow', version: '1.0.0' };
const make = (tasks: unknown[], extra: Record<string, unknown> = {}) => ({ document: { ...doc }, do: tasks, ...extra });

test('definition validation reports every structural defect with an instancePath', () => {
  const cases = [
    [null, '/', WORKFLOW_ERRORS.DEFINITION_INVALID],
    [[], '/', WORKFLOW_ERRORS.DEFINITION_INVALID],
    [{ do: [] }, '/document', WORKFLOW_ERRORS.DEFINITION_INVALID],
    [{ document: doc }, '/do', WORKFLOW_ERRORS.DEFINITION_INVALID],
    [{ document: { dsl: '2.0.0', namespace: '', name: 1 }, do: [] }, '/document/namespace', WORKFLOW_ERRORS.DEFINITION_INVALID],
    [make([null]), '/do/0', WORKFLOW_ERRORS.DEFINITION_INVALID],
    [make([{ set: { a: 1 }, retries: 3 }]), '/do/0/retries', WORKFLOW_ERRORS.DEFINITION_INVALID],
    [make([{}]), '/do/0', WORKFLOW_ERRORS.UNKNOWN_TASK],
  ];
  for (const [definition, path, code] of cases) {
    const result = validateDefinition(definition);
    assert.equal(result.ok, false);
    assert.equal(result.errors[0]!.path, path);
    assert.equal(result.errors[0]!.code, code);
  }
});

test('document dsl accepts only 1.1.0 and requires four non-empty strings', () => {
  const bad = validateDefinition({ document: { dsl: '2.0.0', namespace: 'n', name: 'x', version: '1' }, do: [{ set: { a: 1 } }] });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.path === '/document/dsl'));
  const good = validateDefinition(make([{ set: { a: 1 } }]));
  assert.deepEqual(good, { ok: true, errors: [] });
});

test('each task kind rejects malformed bodies with a path', () => {
  const cases = [
    [{ set: null }, '/do/0/set'],
    [{ call: 5 }, '/do/0/call'],
    [{ raise: null }, '/do/0/raise/type'],
    [{ raise: { type: 5 } }, '/do/0/raise/type'],
    [{ wait: null }, '/do/0/wait/for'],
    [{ wait: {} }, '/do/0/wait/for'],
    [{ emit: {} }, '/do/0/emit/event/type'],
    [{ emit: { event: {} } }, '/do/0/emit/event/type'],
    [{ listen: {} }, '/do/0/listen/on'],
    [{ listen: { on: 5 } }, '/do/0/listen/on/type'],
    [{ switch: {} }, '/do/0/switch/cases'],
    [{ switch: { cases: [null] } }, '/do/0/switch/cases/0/when'],
    [{ switch: { cases: [{ when: 'true', then: 5 }] } }, '/do/0/switch/cases/0/then'],
    [{ for: null }, '/do/0/for/do'],
    [{ for: { do: [], in: 3, each: 1 } }, '/do/0/for/in'],
    [{ for: { do: [], in: '$.input.x', each: '' } }, '/do/0/for/each'],
    [{ do: {} }, '/do/0/do'],
    [{ try: {} }, '/do/0/try/do'],
    [{ try: { do: [], catch: 5 } }, '/do/0/try/catch'],
    [{ fork: {} }, '/do/0/fork'],
    [{ run: {} }, '/do/0/run'],
    [{ run: { workflow: {}, container: {} } }, '/do/0/run'],
    [{ run: { workflow: {} } }, '/do/0/run/workflow/namespace'],
    [{ run: { workflow: { namespace: '${dyn}', name: 'n', version: '1' } } }, '/do/0/run/workflow/namespace'],
    [{ run: { container: {} } }, '/do/0/run/container/image'],
    [{ run: { container: 5 } }, '/do/0/run/container/image'],
    [{ run: { container: { image: 5 } } }, '/do/0/run/container/image'],
    [{ run: { container: { image: 'alpine:3.20', command: ['id'] } } }, '/do/0/run/container/image'],
    [{ run: { container: { image: `a@sha256:${'a'.repeat(64)}` } } }, '/do/0/run/container/command'],
    [{ run: { container: { image: `a@sha256:${'a'.repeat(64)}`, command: 'id' } } }, '/do/0/run/container/command'],
    [{ run: { container: { image: `a@sha256:${'a'.repeat(64)}`, command: ['id', 3] } } }, '/do/0/run/container/command'],
    [{ run: { script: 5 } }, '/do/0/run/script/runtime'],
    [{ run: { script: {} } }, '/do/0/run/script/runtime'],
    [{ run: { script: { runtime: 'ruby', source: 's' } } }, '/do/0/run/script/runtime'],
    [{ run: { script: { runtime: 'node', source: 5 } } }, '/do/0/run/script/source'],
    [{ run: { script: { runtime: 'python', source: '' } } }, '/do/0/run/script/source'],
    [{ run: { shell: 5 } }, '/do/0/run/shell/command'],
    [{ run: { shell: { command: 'echo hi' } } }, '/do/0/run/shell/command'],
    [{ run: { shell: {} } }, '/do/0/run/shell/command'],
    [{ run: { shell: { command: ['echo', 1] } } }, '/do/0/run/shell/command'],
    [{ set: { a: 1 }, timeout: 'PT1M' }, '/do/0/timeout'],
    [{ set: { a: 1 }, timeout: { after: 5 } }, '/do/0/timeout'],
    [{ set: { a: 1 }, if: 5 }, '/do/0/if'],
    [{ name: '', set: { a: 1 } }, '/do/0/name'],
    [{ name: 7, set: { a: 1 } }, '/do/0/name'],
  ];
  for (const [task, path] of cases) {
    const result = validateDefinition(make([task]));
    assert.equal(result.ok, false, `expected invalid: ${JSON.stringify(task)}`);
    assert.equal(result.errors[0]!.path, path);
  }
});

test('valid task bodies cover every kind and nested traversal of names and targets', () => {
  const definition = make([
    { name: 'start', set: { a: 1 }, timeout: 'PT2S' },
    { name: 'load', call: 'fetch', with: { id: '$.input.id' }, output: 'body', if: 'true', then: 'done' },
    { name: 'done', do: [{ emit: { event: { type: 'x' } } }] },
    { listen: { until: '$.vars.ok' } },
    { switch: { cases: [{ when: '$.vars.a', then: 'done' }], default: 'end' } },
    { name: 'loop', for: { in: '$.vars.items', each: 'item', do: [{ set: { last: '$.vars.item' } }] } },
    { try: { do: [{ raise: { type: 'Boom', status: 422, title: 'boom' } }], catch: { set: { caught: true } } } },
    { name: 'child', run: { workflow: { namespace: 'acme', name: 'sub', version: '1.0.0' } }, with: { x: 1 }, timeout: { after: 'PT7S' } },
        { run: { container: { image: `img@sha256:${'a'.repeat(64)}`, command: ['true'] } } },
    { run: { script: { runtime: 'node', source: 'src-1' } } },
    { run: { shell: { command: ['echo', 'hi'] } } },
    { name: 'end', wait: { for: 'go' } },
  ]);
  const result = validateDefinition(definition);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(entryOf({ set: { a: 1 } }), ['set', { a: 1 }]);
  assert.deepEqual(entryOf({ unknown: 1 }), [null, undefined]);
});

test('duplicate names and unknown jump targets are rejected at every nesting level', () => {
  const dup = validateDefinition(make([{ name: 'a', set: { x: 1 } }, { do: [{ name: 'a', set: { y: 2 } }] }]));
  assert.equal(dup.ok, false);
  assert.ok(dup.errors.some((e) => e.path === '/do/1/do/0/name'));

  const target = validateDefinition(make([
    { set: { a: 1 }, then: 'ghost' },
    { switch: { cases: [{ when: 'true', then: 'ghost2' }], default: 'ghost3' } },
  ]));
  assert.deepEqual(target.errors.map((e) => e.path), [
    '/do/0/then', '/do/1/switch/cases/0/then', '/do/1/switch/default',
  ]);

  const nested = validateDefinition(make([{
    do: [
      { for: { in: '$.input.x', each: 'i', do: [{ set: { a: 1 }, then: 'none' }] } },
      { try: { do: [{ set: { b: 2 }, then: 'none' }], catch: { set: { c: 3 }, then: 'none' } } },
    ],
  }]));
  assert.equal(nested.errors.length, 3);
  assert.ok(nested.errors.every((e) => e.message.includes('unknown jump target')));
});

test('compilation flattens every executable task kind and freezes the program', () => {
  const definition = make([
    { name: 'init', set: { total: 'add(1, 2)' } },
    { switch: { cases: [{ when: 'eq($.vars.total, 3)', then: 'run' }] } },
    { name: 'run', call: 'fetch', with: { n: '$.vars.total' }, output: 'body' },
    { set: { never: true }, if: '$.vars.total', then: 'emitStep' },
    { name: 'emitStep', emit: { event: { type: 'done', source: 'test', data: { total: '$.vars.total' } } } },
    { try: { do: [{ call: 'fetch', with: { bad: '$.vars.missing' } }], catch: { set: { caught: true } } } },
    { listen: { on: { type: 'approved' } } },
    { run: { workflow: { namespace: 'acme', name: 'sub', version: '1' } } },
    { run: { shell: { command: ['true'] } } },
    { for: { in: '$.input.items', each: 'item', do: [{ set: { each: '$.vars.item' } }] } },
    { wait: { for: 'resume' } },
    { raise: { type: 'End', status: 500, title: 'stop' } },
    { do: [{ set: { final: 1 } }] },
  ]);
  const compiled = compileDefinition(definition, { functions: { fetch: () => 1, 'run:acme/sub@1': () => 1 } });
  assert.match(compiled.digest, /^[0-9a-f]{64}$/);
  assert.ok(compiled.bytes > 0);
  assert.equal(Object.isFrozen(compiled), true);
  assert.equal(Object.isFrozen(compiled.program), true);
  assert.equal(Object.isFrozen(compiled.program.code), true);
  assert.equal(compiled.program.code.at(-1)!.op, 'end');
  assert.ok(compiled.program.code.some((i) => i.op === 'runChild' && i.timeoutTicks === null));
  assert.ok(compiled.program.code.some((i) => i.op === 'runIsolated'));
  const timeout = compileDefinition(make([{ run: { workflow: { namespace: 'a', name: 'b', version: '1' } }, timeout: 'PT5S' }]));
  assert.equal(timeout.program.code.find((i) => i.op === 'runChild')!.timeoutTicks, 5);
  assert.equal(compileDefinition(make([{ set: { a: 1 } }, { set: { b: 2 } }])).digest.length, 64);
});

test('compilation refuses invalid definitions with the first named code', () => {
  assert.throws(
    () => compileDefinition(make([{}])),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.UNKNOWN_TASK && (err.details.errors as Array<{ path: string }>).length === 1,
  );
});

test('fork is a known kind refused before a run exists with its own named code', () => {
  const forked = make([{ name: 'fan', fork: { compete: true, branches: [[{ set: { a: 1 } }], [{ set: { b: 2 } }]] } }]);
  const checked = validateDefinition(forked);
  assert.equal(checked.ok, false);
  assert.deepEqual(checked.errors, [{
    path: '/do/0/fork',
    code: WORKFLOW_ERRORS.UNSUPPORTED_TASK,
    message: 'fork is not supported until static fan-out is wired',
  }]);
  assert.throws(
    () => compileDefinition(forked, { functions: {} }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.UNSUPPORTED_TASK
      && (err.details.errors as Array<{ path: string }>).length === 1 && (err.details.errors as Array<{ path: string }>)[0]!.path === '/do/0/fork',
  );
});

test('call references are collected through every nested container and resolved against the registry', () => {
  const definition = make([
    { call: 'a' },
    { do: [{ call: 'b' }] },
    { for: { in: '$.input.x', each: 'i', do: [{ call: 'c' }] } },
    { try: { do: [{ call: 'd' }] } },
  ]);
  assert.deepEqual(collectCalls(definition).map((c) => c.name), ['a', 'b', 'c', 'd']);
  assert.throws(
    () => compileDefinition(definition, { functions: { a: () => 1, b: () => 1, c: () => 1 } }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.TOOL_UNRESOLVED && err.details.name === 'd',
  );
  assert.doesNotThrow(() => compileDefinition(definition, { functions: { a: () => 1, b: () => 1, c: () => 1, d: () => 1 } }));
  // An unknown call inside a try body (the branch that adds the catch handler) is also resolved.
  assert.equal(collectCalls(make([{ try: { do: [], catch: { call: 'z' } } }])).length, 0);
});

test('collectCalls skips malformed non-object tasks instead of throwing', () => {
  assert.deepEqual(collectCalls({ do: [null, 5, 'x', [], { do: [null, { call: 'ok' }] }] }), [
    { name: 'ok', path: '/do/4/do/1/call' },
  ]);
});

test('nested try keeps the inner handler; if/then and if-without-then lower differently', () => {
  const inner = compileDefinition(make([{ try: { do: [{ raise: { type: 'Inner' } }], catch: { set: { inner: true } } } }]));
  const raiseIndex = inner.program.code.findIndex((i) => i.op === 'raise');
  assert.notEqual(inner.program.code[raiseIndex]!.handler, undefined);

  const nested = compileDefinition(make([{
    try: {
      do: [{ try: { do: [{ set: { a: 1 } }], catch: { set: { inner: true } } } }],
      catch: { set: { outer: true } },
    },
  }]));
  const setInstruction = nested.program.code.find((i) => i.op === 'set' && i.bindings?.a === 1)!;
  assert.notEqual(setInstruction.handler, undefined);

  const guarded = compileDefinition(make([{ set: { before: 1 }, if: 'true', then: 'target' }, { name: 'target', set: { a: 1 } }]));
  assert.equal(guarded.program.labels.target, guarded.program.code.findIndex((i) => i.op === 'set' && i.bindings?.a === 1));
  const implicit = compileDefinition(make([{ set: { gate: 1 }, if: 'true' }, { set: { a: 1 } }]));
  assert.equal(implicit.program.code[0]!.op, 'jmpIfNot');
  assert.ok(implicit.program.labels[implicit.program.code[0]!.target as string]! >= 1);
});

test('optional fields lower to defaults for listen, emit, run and raise', () => {
  assert.equal(validateDefinition(make([{ run: 5 }])).errors[0]!.path, '/do/0/run');

  const compiled = compileDefinition(make([
    { name: 'namedListen', listen: { on: { type: 'go' } } },
    { listen: { until: '$.vars.x' } },
    { name: 'namedEmit', emit: { event: { type: 'e' } } },
    { emit: { event: { type: 'e2' } } },
    { run: { workflow: { namespace: 'acme', name: 'sub', version: '1' } } },
    { run: { workflow: { namespace: 'acme', name: 'sub', version: '1' } }, with: { a: 1 }, output: 'res', timeout: { after: 'PT3S' } },
    { run: { script: { runtime: 'python', source: 's' } }, output: 'scriptOut' },
    { raise: { type: 'NoDefaults' } },
  ]));
  const waits = compiled.program.code.filter((i) => i.op === 'wait');
  assert.equal(waits[0]!.key, 'namedListen');
  assert.equal(waits[0]!.until, null);
  assert.equal(waits[1]!.key!.startsWith('__listen'), true);
  assert.equal(waits[1]!.on, null);
  const emits = compiled.program.code.filter((i) => i.op === 'emit');
  assert.equal(emits[0]!.name, 'namedEmit');
  assert.equal(emits[1]!.name, null);
  const children = compiled.program.code.filter((i) => i.op === 'runChild');
  assert.equal(children[0]!.name, null);
  assert.equal(children[0]!.out, 'sub_result');
  assert.equal(children[0]!.input && Object.keys(children[0]!.input).length, 0);
  assert.equal(children[1]!.out, 'res');
  assert.equal(children[1]!.timeoutTicks, 3);
  assert.equal(compiled.program.code.find((i) => i.op === 'runIsolated')!.out, 'scriptOut');
  const raise = compiled.program.code.find((i) => i.op === 'raise')!;
  assert.equal(raise.status, 500);
  assert.equal(raise.title, 'NoDefaults');
});
