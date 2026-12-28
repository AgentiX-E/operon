import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  compileOpenWorkflowDocument, runOpenWorkflowDocument, WORKFLOW_ERRORS, WorkflowError,
} from '../dist/index.js';
import type { FunctionRegistry, GlobalFunction, OwsRunResult } from '../dist/index.js';

// These cases mirror the executable scenarios in the pinned Open Workflow CTK
// feature files (`test/fixtures/openworkflow/ctk/*.feature`). External-service
// scenarios (petstore/httpbin), fork/branch, and the instance-path variants
// remain counted but not executed here.

const COMMUNICATION_ERROR = 'https://open-workflow-specification.org/spec/1.0.0/errors/communication';

function plain(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function withPetServer(
  status: number,
  body: unknown,
  run_: (tools: FunctionRegistry) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    assert.equal(url.pathname, '/v2/pet/getPetByName/Milou');
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const { port } = server.address() as AddressInfo;
    const http: GlobalFunction = async (args, ctx) => {
      const endpoint = plain(args.endpoint);
      const input = { ...plain(ctx.context), ...plain(ctx.input) };
      const resolved = String(endpoint.uri ?? '').replace('{petName}', String(input.petName));
      const upstream = new URL(resolved);
      const response = await fetch(`http://127.0.0.1:${port}${upstream.pathname}`);
      if (!response.ok) {
        const err = new WorkflowError(COMMUNICATION_ERROR, `http ${response.status}`);
        err.status = response.status;
        throw err;
      }
      return response.json();
    };
    await run_({ http });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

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

test('CTK try: Try Handle Caught Error exposes the error instance path', async () => {
  await withPetServer(404, { message: 'not found' }, async (tools) => {
    const result = await run(doc('try-catch-404', [
      {
        tryGetPet: {
          try: [
            {
              getPet: {
                call: 'http',
                with: {
                  method: 'get',
                  endpoint: { uri: 'https://petstore.swagger.io/v2/pet/getPetByName/{petName}' },
                },
              },
            },
          ],
          catch: {
            errors: { with: { type: COMMUNICATION_ERROR, status: 404 } },
            as: 'err',
            do: [{ setError: { set: { error: '${ $err }' } } }],
          },
        },
      },
    ]), { petName: 'Milou' }, tools);
    assert.equal(result.status, 'completed');
    const error = (result.output as { error: Record<string, unknown> }).error;
    assert.equal(error.type, COMMUNICATION_ERROR);
    assert.equal(error.status, 404);
    assert.equal(error.title, 'http 404');
    assert.equal(error.instance, '/do/0/tryGetPet/try/0/getPet');
  });
});

test('CTK try: Try Raise Uncaught Error faults with the originating instance path', async () => {
  await withPetServer(404, { message: 'not found' }, async (tools) => {
    const result = await run(doc('try-catch-503', [
      {
        tryGetPet: {
          try: [
            {
              getPet: {
                call: 'http',
                with: {
                  method: 'get',
                  endpoint: { uri: 'https://petstore.swagger.io/v2/pet/getPetByName/{petName}' },
                },
              },
            },
          ],
          catch: {
            errors: { with: { type: COMMUNICATION_ERROR, status: 503 } },
            as: 'err',
            do: [{ setError: { set: { error: '${ $err }' } } }],
          },
        },
      },
    ]), { petName: 'Milou' }, tools);
    assert.equal(result.status, 'failed');
    assert.equal(result.fault!.type, COMMUNICATION_ERROR);
    assert.equal(result.fault!.status, 404);
    assert.equal(result.fault!.instance, '/do/0/tryGetPet/try/0/getPet');
  });
});

test('CTK raise: Raise task with inline error sets the instance path', async () => {
  const result = await run(doc('raise-custom-error', [
    {
      raiseError: {
        raise: {
          error: {
            status: 400,
            type: 'https://open-workflow-specification.org/errors/types/compliance',
            title: 'Compliance Error',
          },
        },
      },
    },
  ]));
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.fault, {
    status: 400,
    type: 'https://open-workflow-specification.org/errors/types/compliance',
    title: 'Compliance Error',
    instance: '/do/0/raiseError',
    detail: null,
  });
});

test('CTK emit: Emit task publishes a CloudEvents envelope as its output', async () => {
  const at = new Date('2026-03-04T05:06:07.000Z');
  const compiled = compileOpenWorkflowDocument(doc('emit', [
    {
      emitEvent: {
        emit: {
          event: {
            with: {
              source: 'https://fake-source.com',
              type: 'com.fake-source.user.greeted.v1',
              data: { greetings: '${ "Hello \\(.user.firstName) \\(.user.lastName)!" }' },
            },
          },
        },
      },
    },
  ]));
  const result = await runOpenWorkflowDocument(compiled, {
    user: { firstName: 'John', lastName: 'Doe' },
  }, { now: () => at });
  assert.equal(result.status, 'completed');
  const out = result.output as Record<string, unknown>;
  assert.deepEqual(Object.keys(out), ['id', 'specversion', 'time', 'source', 'type', 'data']);
  assert.equal(out.specversion, '1.0');
  assert.equal(out.time, '2026-03-04T05:06:07.000Z');
  assert.equal(out.source, 'https://fake-source.com');
  assert.equal(out.type, 'com.fake-source.user.greeted.v1');
  assert.deepEqual(out.data, { greetings: 'Hello John Doe!' });
});
