import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateDefinition, compileDefinition, printDefinition, runProgram, stepOnce, initialState,
  WorkflowError, WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';
import type { FunctionDescriptor, FunctionRegistry } from '../../dist/workflow/index.js';

const doc = { dsl: '1.1.0', namespace: 'acme', name: 'flow', version: '1.0.0' };
const make = (tasks: unknown[]) => ({ document: { ...doc }, do: tasks });

test('validation refuses non-root expression paths at every expression slot', () => {
  const cases: Array<[unknown, string, string]> = [
    [make([{ set: { a: 1 }, if: '${ .query }' }]), '/do/0/if', '.query'],
    [make([{ set: { a: '${ .query }' } }]), '/do/0/set/a', '.query'],
    [make([{ set: { it: { start: '${ .bad }', each: 'x' } } }]), '/do/0/set/it/start', '.bad'],
    [make([{ call: 'f', with: { query: '${ .query }' } }]), '/do/0/with/query', '.query'],
    [make([{ run: { shell: { command: ['true'] } }, with: { x: '${ .bad }' } }]), '/do/0/with/x', '.bad'],
    [make([{ switch: { cases: [{ when: '${ .bad }', then: 't' }] } }, { name: 't', set: { a: 1 } }]),
      '/do/0/switch/cases/0/when', '.bad'],
    [make([{ for: { in: '${ .bad }', each: 'i', do: [] } }]), '/do/0/for/in', '.bad'],
    [make([{ listen: { until: '${ .bad }' } }]), '/do/0/listen/until', '.bad'],
    [make([{ emit: { event: { type: 'x', data: { a: ['${ .bad }'], b: '${ .bad }' } } } }]),
      '/do/0/emit/event/data/a/0', '.bad'],
    [make([{ emit: { event: { type: 'x', data: { a: ['${ .bad }'], b: '${ .bad }' } } } }]),
      '/do/0/emit/event/data/b', '.bad'],
    [make([{ set: { a: 1 }, if: '${ $..bad }' }]), '/do/0/if', '$'],
  ];
  for (const [definition, path, shown] of cases) {
    const result = validateDefinition(definition);
    assert.equal(result.ok, false, `expected invalid: ${JSON.stringify(definition)}`);
    const match = result.errors.find((error) => error.path === path);
    assert.ok(match, `expected error at ${path}: ${JSON.stringify(result.errors)}`);
    assert.equal(match.code, WORKFLOW_ERRORS.EXPRESSION_INVALID);
    assert.ok(match.message.includes(`expression root ${shown} is not allowed`));
    assert.ok(match.message.includes('allowed roots are .input, .vars, .output'));
  }
  assert.throws(
    () => compileDefinition(make([{ set: { x: '${ .query }' } }])),
    (err) => err instanceof WorkflowError
      && err.code === WORKFLOW_ERRORS.EXPRESSION_INVALID
      && err.details.path === '/do/0/set/x'
      && err.message.includes('/do/0/set/x')
      && err.message.includes('allowed roots are .input, .vars, .output')
      && Array.isArray(err.details.errors),
  );
});

test('validation accepts input, vars and output roots and ignores quoted path literals', () => {
  const definition = make([
    {
      set: {
        out: '${ .output }',
        lit: "eq($.vars.a, '$.nope')",
        weird: 'eq($.input.b, "$.other")',
        open: "eq($.input.a, 'unterminated)",
        iter: { start: '${ .input.items }', each: 'i' },
      },
    },
    { set: { a: 'and(.vars.x, .input.y)', b: 'add($.vars.n, 1.5)' } },
    { emit: { event: { type: 'tick', data: [1, null, true] } } },
    { for: { in: '${ .vars.rows }', each: 'row', do: [] } },
    { listen: { on: { type: 'go' }, until: '${ .vars.ready }' } },
  ]);
  const result = validateDefinition(definition);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test('compiled programs expose a frozen requirement manifest for calls and child workflows', () => {
  const definition = make([
    { call: 'a' },
    { do: [{ call: 'b' }] },
    { for: { in: '${ .input.items }', each: 'i', do: [{ call: 'a' }] } },
    { try: { do: [{ call: 'c' }], catch: { call: 'd' } } },
    { run: { workflow: { namespace: 'acme', name: 'sub', version: '1' } } },
    { run: { shell: { command: ['true'] } } },
  ]);
  const compiled = compileDefinition(definition);
  assert.deepEqual(compiled.requirements, [
    { kind: 'call', ref: 'a', path: '/do/0/call' },
    { kind: 'call', ref: 'b', path: '/do/1/do/0/call' },
    { kind: 'call', ref: 'a', path: '/do/2/for/do/0/call' },
    { kind: 'call', ref: 'c', path: '/do/3/try/do/0/call' },
    { kind: 'call', ref: 'd', path: '/do/3/try/catch/call' },
    { kind: 'child', ref: 'run:acme/sub@1', path: '/do/4/run/workflow' },
  ]);
  assert.equal(Object.isFrozen(compiled.requirements), true);
  assert.equal(Object.isFrozen(compiled.requirements[0]), true);
  assert.equal(Object.isFrozen(compiled.contracts), true);
  assert.deepEqual(compiled.contracts, []);
  const plain = compileDefinition(definition, {
    functions: {
      a: () => 1,
      b: () => 2,
      c: () => 3,
      d: () => 4,
      'run:acme/sub@1': () => ({ status: 'completed' }),
    },
  });
  assert.equal(plain.digest, compiled.digest);
  assert.deepEqual(plain.contracts, []);
});

test('compilation resolves every requirement against an injected registry', () => {
  const child = make([{ run: { workflow: { namespace: 'acme', name: 'sub', version: '1' } } }]);
  assert.throws(
    () => compileDefinition(child, { functions: {} }),
    (err) => err instanceof WorkflowError
      && err.code === WORKFLOW_ERRORS.TOOL_UNRESOLVED
      && err.details.kind === 'child'
      && err.details.ref === 'run:acme/sub@1'
      && err.details.path === '/do/0/run/workflow',
  );
  const call = make([{ do: [{ call: 'x' }] }]);
  assert.throws(
    () => compileDefinition(call, { functions: {} }),
    (err) => err instanceof WorkflowError
      && err.code === WORKFLOW_ERRORS.TOOL_UNRESOLVED
      && err.details.kind === 'call'
      && err.details.ref === 'x'
      && err.details.name === 'x'
      && err.details.path === '/do/0/do/0/call',
  );
});

test('function descriptors are validated, normalized and folded into the program digest', () => {
  const definition = make([
    { call: 'ext.read', with: { id: '${ .input.id }' } },
    { call: 'ext.write' },
    { call: 'ext.read' },
  ]);
  const readHandler = () => ({ ok: true });
  const writeHandler = () => ({ ok: true });
  const descriptor: FunctionDescriptor = {
    handler: readHandler,
    risk: 'read',
    source: 'ext',
    schema: { kind: 'object', props: { id: 'string' } },
    targets: [
      { type: 'record', operation: 'get', id: 'orders', attributes: { table: 'orders', row: 1 } },
      { type: 'record' },
    ],
  };
  const compiled = compileDefinition(definition, {
    functions: { 'ext.read': descriptor, 'ext.write': { handler: writeHandler } },
  });
  assert.deepEqual(compiled.contracts, [
    {
      ref: 'ext.read',
      risk: 'read',
      source: 'ext',
      schema: { kind: 'object', props: { id: 'string' } },
      targets: [
        { type: 'record', operation: 'get', id: 'orders', attributes: { table: 'orders', row: 1 } },
        { type: 'record' },
      ],
    },
    { ref: 'ext.write', risk: null, source: null, schema: null, targets: [] },
  ]);
  assert.equal(Object.isFrozen(compiled.contracts[0]), true);
  assert.equal(Object.isFrozen(compiled.contracts[0]!.targets), true);
  assert.equal(Object.isFrozen(compiled.contracts[0]!.targets[0]), true);
  assert.equal(Object.isFrozen(compiled.contracts[0]!.targets[0]!.attributes), true);
  const plain = compileDefinition(definition, {
    functions: { 'ext.read': readHandler, 'ext.write': writeHandler },
  });
  assert.equal(plain.digest, compileDefinition(definition).digest);
  assert.notEqual(compiled.digest, plain.digest);
  const changed = compileDefinition(definition, {
    functions: { 'ext.read': { ...descriptor, risk: 'write' }, 'ext.write': { handler: writeHandler } },
  });
  assert.notEqual(changed.digest, compiled.digest);
  const noMetadata = compileDefinition(make([{ call: 'f' }]), { functions: { f: { handler: readHandler } } });
  assert.deepEqual(noMetadata.contracts, [
    { ref: 'f', risk: null, source: null, schema: null, targets: [] },
  ]);
});

test('descriptor shapes fail closed with E_FUNCTION_DESCRIPTOR_INVALID', () => {
  const invalid: Array<[unknown, string]> = [
    [null, 'function or a descriptor object'],
    [5, 'function or a descriptor object'],
    [[], 'function or a descriptor object'],
    [{}, 'handler must be a function'],
    [{ handler: 5 }, 'handler must be a function'],
    [{ handler: () => 1, extra: true }, 'unknown descriptor field extra'],
    [{ handler: () => 1, risk: 5 }, 'risk must be a non-empty string'],
    [{ handler: () => 1, risk: '' }, 'risk must be a non-empty string'],
    [{ handler: () => 1, source: 5 }, 'source must be a non-empty string'],
    [{ handler: () => 1, source: '' }, 'source must be a non-empty string'],
    [{ handler: () => 1, targets: {} }, 'targets must be an array'],
    [{ handler: () => 1, targets: [5] }, 'targets[0] must be an object'],
    [{ handler: () => 1, targets: [{ type: 't', extra: 1 }] }, 'unknown targets[0] field extra'],
    [{ handler: () => 1, targets: [{ type: 5 }] }, 'targets[0].type must be a non-empty string'],
    [{ handler: () => 1, targets: [{ type: '' }] }, 'targets[0].type must be a non-empty string'],
    [{ handler: () => 1, targets: [{ type: 't', operation: 5 }] }, 'targets[0].operation must be a non-empty string'],
    [{ handler: () => 1, targets: [{ type: 't', operation: '' }] }, 'targets[0].operation must be a non-empty string'],
    [{ handler: () => 1, targets: [{ type: 't', id: 5 }] }, 'targets[0].id must be a non-empty string'],
    [{ handler: () => 1, targets: [{ type: 't', id: '' }] }, 'targets[0].id must be a non-empty string'],
    [{ handler: () => 1, targets: [{ type: 't', attributes: 5 }] }, 'targets[0].attributes must be an object'],
  ];
  for (const [entry, fragment] of invalid) {
    assert.throws(
      () => compileDefinition(make([{ call: 'f' }]), {
        functions: { f: entry } as unknown as FunctionRegistry,
      }),
      (err) => err instanceof WorkflowError
        && err.code === WORKFLOW_ERRORS.FUNCTION_DESCRIPTOR_INVALID
        && err.message.includes(fragment)
        && err.details.ref === 'f'
        && err.details.path === '/do/0/call',
    );
  }
});

test('the synchronous interpreter refuses thenable handler results with a named fault', () => {
  const definition = make([{ call: 'f', output: 'out' }]);
  const compiled = compileDefinition(definition, { functions: { f: () => Promise.resolve(1) } });
  const failed = runProgram(compiled, null, { f: () => Promise.resolve(1) });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.fault!.type, WORKFLOW_ERRORS.ASYNC_UNSUPPORTED);
  assert.match(failed.fault!.title, /thenable/);
  assert.equal(failed.trace.at(-1)!.pc, 0);
  assert.equal(failed.trace.at(-1)!.fault!.type, WORKFLOW_ERRORS.ASYNC_UNSUPPORTED);

  const thenableFunction = Object.assign(() => 1, { then: () => undefined });
  const fnFailed = runProgram(compiled, null, { f: () => thenableFunction });
  assert.equal(fnFailed.fault!.type, WORKFLOW_ERRORS.ASYNC_UNSUPPORTED);

  const child = compileDefinition(make([{
    run: { workflow: { namespace: 'acme', name: 'sub', version: '1' } },
  }]));
  const childFailed = runProgram(child, null, {
    'run:acme/sub@1': () => Promise.resolve({ status: 'completed' }),
  });
  assert.equal(childFailed.fault!.type, WORKFLOW_ERRORS.ASYNC_UNSUPPORTED);

  const sync = compileDefinition(make([{ call: 'f', output: 'out' }]), { functions: { f: () => null } });
  const nullResult = runProgram(sync, null, { f: () => null });
  assert.equal(nullResult.status, 'completed');
  assert.equal(nullResult.state.output, null);
  assert.equal('fault' in nullResult.trace[0]!, false);
  assert.equal(runProgram(sync, null, { f: () => 5 }).state.output, 5);
  assert.deepEqual(runProgram(sync, null, { f: () => ({ ok: true }) }).state.output, { ok: true });
  assert.equal(runProgram(sync, null, { f: () => () => 1 }).status, 'completed');
});

test('stepOnce resolves plain functions and descriptor handlers and refuses malformed entries', () => {
  const program = { code: [{ op: 'call', name: 'f', with: {}, out: 'x' }, { op: 'end' }], labels: {} };
  const step = (functions: FunctionRegistry) => stepOnce({
    program, pc: 0, state: initialState(null), functions,
  });
  assert.equal(step({ f: () => 7 }).state.vars.x, 7);
  assert.equal(step({ f: { handler: () => 8 } }).state.vars.x, 8);
  assert.equal(step({ f: null } as unknown as FunctionRegistry).fault!.type, WORKFLOW_ERRORS.TOOL_UNRESOLVED);
  assert.equal(step({ f: { handler: 5 } } as unknown as FunctionRegistry).fault!.type, WORKFLOW_ERRORS.TOOL_UNRESOLVED);
  assert.equal(step({ f: 5 } as unknown as FunctionRegistry).fault!.type, WORKFLOW_ERRORS.TOOL_UNRESOLVED);
  assert.equal(step({}).fault!.type, WORKFLOW_ERRORS.TOOL_UNRESOLVED);
});

test('printDefinition is deterministic canonical JSON that round-trips through validation and compilation', () => {
  const definition = make([
    { name: 'init', set: { empty: {}, flag: true, n: 3, none: null } },
    { name: 'shell', run: { shell: { command: ['echo', 'hi'] } }, with: {} },
    { for: { in: '${ .input.items }', each: 'i', do: [] } },
  ]);
  const printed = printDefinition(definition);
  assert.equal(printed.endsWith('\n'), true);
  assert.deepEqual(JSON.parse(printed), definition);
  const parsed = JSON.parse(printed) as unknown;
  assert.equal(validateDefinition(parsed).ok, true);
  assert.equal(compileDefinition(parsed).digest, compileDefinition(definition).digest);
  assert.equal(printDefinition(parsed), printed);
  const reordered = {
    ...definition,
    document: { version: doc.version, name: doc.name, namespace: doc.namespace, dsl: doc.dsl },
  };
  assert.equal(printDefinition(reordered), printed);
  assert.throws(
    () => printDefinition(make([{}])),
    (err) => err instanceof WorkflowError
      && err.code === WORKFLOW_ERRORS.UNKNOWN_TASK
      && err.details.path === '/do/0'
      && Array.isArray(err.details.errors),
  );
});
