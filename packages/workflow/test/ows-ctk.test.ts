import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileOpenWorkflowDocument, runOpenWorkflowDocument, WORKFLOW_ERRORS,
} from '../dist/index.js';
import type { FunctionRegistry, OwsRunResult } from '../dist/index.js';

// These cases mirror the executable scenarios in the pinned Open Workflow CTK
// feature files (`test/fixtures/openworkflow/ctk/*.feature`). External-service
// scenarios (petstore/httpbin), fork/branch, and the instance-path variants
// remain counted but not executed here.

const header = (name: string): Record<string, unknown> => ({
  dsl: '1.1.0', namespace: 'default', name, version: '1.0.0',
});
const doc = (name: string, doTasks: unknown): Record<string, unknown> => ({
  document: header(name), do: doTasks,
});
const run = async (
  raw: unknown,
  input: unknown = {},
  functions: FunctionRegistry = {},
): Promise<OwsRunResult> => runOpenWorkflowDocument(compileOpenWorkflowDocument(raw), input, { functions });

test('CTK data-flow: Input Filtering', async () => {
  const result = await run(doc('output-filtering', [
    {
      setPlayerId: {
        input: { from: '.user.claims.subject' },
        set: { playerId: '${ . }' },
      },
    },
  ]), { user: { claims: { subject: '6AsnRgGEB0q2O7ux9JXFAw' } } });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { playerId: '6AsnRgGEB0q2O7ux9JXFAw' });
});

test('CTK data-flow: Output Filtering', async () => {
  const result = await run(doc('output-filtering', [
    {
      getPet: {
        call: 'http',
        with: { method: 'get', endpoint: { uri: 'https://petstore.swagger.io/v2/pet/{petId}' } },
        output: { as: '.id' },
      },
    },
  ]), { petId: 1 }, {
    http: () => ({ id: 1, name: 'doggie' }),
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 1);
});

test('CTK data-flow: Use Non-object Output', async () => {
  const result = await run(doc('non-object-output', [
    {
      getPetById1: {
        call: 'http',
        with: { method: 'get', endpoint: { uri: 'https://petstore.swagger.io/v2/pet/{petId}' } },
        output: { as: '.id' },
      },
    },
    {
      getPetById2: {
        call: 'http',
        with: { method: 'get', endpoint: { uri: 'https://petstore.swagger.io/v2/pet/2' } },
        output: { as: '{ ids: [ $input, .id ] }' },
      },
    },
  ]), { petId: 1 }, {
    http: (args) => ({ id: String((args.endpoint as { uri: string }).uri).endsWith('/2') ? 2 : 1 }),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { ids: [1, 2] });
});

test('CTK expression: Expression emitting a single value is returned as-is', async () => {
  const result = await run(doc('expression-single-value', [
    { pickFirst: { set: { result: '${ .numbers[0] }' } } },
  ]), { numbers: [1, 2, 3] });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { result: 1 });
});

test('CTK expression: Expression emitting multiple values is collected into an array', async () => {
  const result = await run(doc('expression-multiple-values', [
    { collectAll: { set: { result: '${ .numbers[] }' } } },
  ]), { numbers: [1, 2, 3] });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { result: [1, 2, 3] });
});

test('CTK expression: Expression emitting no value yields null', async () => {
  const result = await run(doc('expression-no-value', [
    { emitNothing: { set: { result: '${ empty }' } } },
  ]), { numbers: [1, 2, 3] });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { result: null });
});

test('CTK expression: Expression emitting null yields null', async () => {
  const result = await run(doc('expression-null-value', [
    { emitNull: { set: { result: '${ null }' } } },
  ]), { numbers: [1, 2, 3] });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { result: null });
});

test('CTK expression: Expression raising an error after emitting a value fails evaluation', async () => {
  const result = await run(doc('expression-error-after-value', [
    { emitThenFail: { set: { value: 'ok' }, output: { as: '1, error("boom")' } } },
  ]), { numbers: [1, 2, 3] });
  assert.equal(result.status, 'failed');
  assert.equal(result.fault!.type, WORKFLOW_ERRORS.OWS_EXPRESSION);
  assert.equal(result.fault!.status, 400);
  assert.equal(result.fault!.title, 'boom');
});

test('CTK do: Task With Sequential Sub Tasks', async () => {
  const result = await run(doc('do', [
    {
      compositeExample: {
        do: [
          { setRed: { set: { colors: '${ .colors + ["red"] }' } } },
          { setGreen: { set: { colors: '${ .colors + ["green"] }' } } },
          { setBlue: { set: { colors: '${ .colors + ["blue"] }' } } },
        ],
      },
    },
  ]));
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { colors: ['red', 'green', 'blue'] });
});

test('CTK set: Set Task', async () => {
  const result = await run(doc('set', [
    {
      setShape: {
        set: {
          shape: 'circle',
          size: '${ .configuration.size }',
          fill: '${ .configuration.fill }',
        },
      },
    },
  ]), {
    configuration: {
      size: { width: 6, height: 6 },
      fill: { red: 69, green: 69, blue: 69 },
    },
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, {
    shape: 'circle',
    size: { width: 6, height: 6 },
    fill: { red: 69, green: 69, blue: 69 },
  });
});

test('CTK flow: Implicit Sequence Flow', async () => {
  const result = await run(doc('implicit-sequence', [
    { setRed: { set: { colors: '${ .colors + [ "red" ] }' } } },
    { setGreen: { set: { colors: '${ .colors + [ "green" ] }' } } },
    { setBlue: { set: { colors: '${ .colors + [ "blue" ] }' } } },
  ]));
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { colors: ['red', 'green', 'blue'] });
  assert.deepEqual(result.trace.map((entry) => entry.task), ['setRed', 'setGreen', 'setBlue']);
});

test('CTK flow: Explicit Sequence Flow', async () => {
  const result = await run(doc('explicit-sequence', [
    { setRed: { set: { colors: '${ .colors + [ "red" ] }' }, then: 'setGreen' } },
    { setBlue: { set: { colors: '${ .colors + [ "blue" ] }' }, then: 'end' } },
    { setGreen: { set: { colors: '${ .colors + [ "green" ] }' }, then: 'setBlue' } },
  ]));
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { colors: ['red', 'green', 'blue'] });
  assert.deepEqual(result.trace.map((entry) => entry.task), ['setRed', 'setGreen', 'setBlue']);
});

test('CTK for: For Task', async () => {
  const result = await run(doc('for', [
    {
      loopColors: {
        for: { each: 'color', in: '.colors' },
        do: [
          {
            markProcessed: {
              set: {
                processed: '${ { colors: (.processed.colors + [ $color ]), indexes: (.processed.indexes + [ $index ])} }',
              },
            },
          },
        ],
      },
    },
  ]), { colors: ['red', 'green', 'blue'] });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, {
    processed: {
      colors: ['red', 'green', 'blue'],
      indexes: [0, 1, 2],
    },
  });
});

test('CTK switch: Switch task with matching case', async () => {
  const result = await run(doc('switch-match', [
    {
      switchColor: {
        switch: [
          { red: { when: '.color == "red"', then: 'setRed' } },
          { green: { when: '.color == "green"', then: 'setGreen' } },
          { blue: { when: '.color == "blue"', then: 'setBlue' } },
        ],
      },
    },
    { setRed: { set: { colors: '${ .colors + [ "red" ] }' }, then: 'end' } },
    { setGreen: { set: { colors: '${ .colors + [ "green" ] }' }, then: 'end' } },
    { setBlue: { set: { colors: '${ .colors + [ "blue" ] }' }, then: 'end' } },
  ]), { color: 'red' });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { colors: ['red'] });
  assert.deepEqual(result.trace.map((entry) => entry.task), ['switchColor', 'setRed']);
});

test('CTK switch: Switch task with implicit default case', async () => {
  const result = await run(doc('switch-default-implicit', [
    {
      switchColor: {
        switch: [
          { red: { when: '.color == "red"', then: 'setRed' } },
          { green: { when: '.color == "green"', then: 'setGreen' } },
          { blue: { when: '.color == "blue"', then: 'setBlue' } },
        ],
        then: 'end',
      },
    },
    { setRed: { set: { colors: '${ .colors + [ "red" ] }' } } },
    { setGreen: { set: { colors: '${ .colors + [ "green" ] }' } } },
    { setBlue: { set: { colors: '${ .colors + [ "blue" ] }' } } },
  ]), { color: 'yellow' });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { color: 'yellow' });
  assert.deepEqual(result.trace.map((entry) => entry.task), ['switchColor']);
});

test('CTK switch: Switch task with explicit default case', async () => {
  const result = await run(doc('switch-default-explicit', [
    {
      switchColor: {
        switch: [
          { red: { when: '.color == "red"', then: 'setRed' } },
          { green: { when: '.color == "green"', then: 'setGreen' } },
          { blue: { when: '.color == "blue"', then: 'setBlue' } },
          { anyOtherColor: { then: 'setCustomColor' } },
        ],
      },
    },
    { setRed: { set: { colors: '${ .colors + [ "red" ] }' } } },
    { setGreen: { set: { colors: '${ .colors + [ "green" ] }' } } },
    { setBlue: { set: { colors: '${ .colors + [ "blue" ] }' } } },
    { setCustomColor: { set: { colors: '${ .colors + [ $input.color ] }' } } },
  ]), { color: 'yellow' });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output, { colors: ['yellow'] });
  assert.deepEqual(result.trace.map((entry) => entry.task), ['switchColor', 'setCustomColor']);
});
