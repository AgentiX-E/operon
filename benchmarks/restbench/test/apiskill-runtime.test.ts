// API-skill round-trip runtime, A2A export and RESTBench scoring tests.

import test from 'node:test';
import assert from 'node:assert/strict';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_CATALOG_SCHEMA, API_SKILL_SCHEMA, API_SKILL_ERRORS, ARAZZO_VERSION, ApiSkillError, ingestApiSkill, composeSkill, validateSkill, toArazzo, fromArazzo, executeSkill, runArazzo, API_SKILL_RUNTIME_SCHEMA, ARAZZO_RUNTIME_DEFAULT_MAX_TRANSITIONS, API_SKILL_A2A_SCHEMA, A2A_PROTOCOL_VERSION, toA2ASkills } = __skills;
import {
  normalizeRestBenchPath, normalizeRestBenchSolution, isSubsequence, evaluateRestBench,
} from '../dist/index.js';

type RuntimeRequest = {
  stepId: string;
  method: string;
  body: Record<string, unknown> & { arr: unknown[]; nested: Record<string, unknown> };
  parameters: { path: Record<string, unknown>; query: Record<string, unknown> };
};
const inputErrorOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof ApiSkillError ? error.code : String(error);
  }
};

const OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'Orders', version: '1.0.0' },
  servers: [{ url: 'https://api.example.com' }],
  paths: {
    '/orders': {
      get: {
        operationId: 'listOrders',
        summary: 'List orders',
        tags: ['orders'],
        parameters: [{ name: 'limit', in: 'query', required: false, schema: { type: 'integer' } }],
        responses: { '200': { description: 'ok', content: { 'application/json': { example: { id: 'ord-0' } } } } },
      },
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        tags: ['orders'],
        requestBody: {
          content: {
            'application/json': {
              schema: { type: 'object', properties: { item: { type: 'string' }, amount: { type: 'number' } } },
              example: { item: 'widget', amount: 5 },
            },
          },
        },
        responses: {
          '201': { description: 'created', content: { 'application/json': { example: { id: 'ord-1' } } } },
        },
      },
    },
    '/orders/{id}': {
      get: {
        operationId: 'getOrder',
        summary: 'Get an order',
        tags: ['orders'],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'ok', content: { 'application/json': { example: { id: 'ord-1' } } } } },
      },
    },
    '/orders/{id}/pay': {
      post: {
        operationId: 'payOrder',
        summary: 'Pay an order',
        tags: ['orders'],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { content: { 'application/json': { example: { amount: 5 } } } },
        responses: { '200': { description: 'paid', content: { 'application/json': { example: { id: 'pay-1' } } } } },
      },
    },
  },
};

function ordersCatalog() {
  return ingestApiSkill({ openapi: [OPENAPI] });
}

test('ARAZZO round-trip rebuilds an equivalent workflow and validates it', () => {
  const catalog = ordersCatalog();
  const skill = composeSkill({ catalog, task: 'create an order and then pay the order' });
  const document = toArazzo(skill, catalog);
  assert.equal(document.arazzo, ARAZZO_VERSION);
  const rebuilt = fromArazzo(document, catalog);
  assert.equal(rebuilt.schema, API_SKILL_SCHEMA);
  assert.equal(rebuilt.name, skill.name);
  assert.equal(rebuilt.version, skill.version);
  assert.equal(rebuilt.task, skill.task);
  assert.equal(rebuilt.environmentParameter, 'ENVIRONMENT');
  assert.deepEqual(rebuilt.inputs, skill.inputs);
  assert.equal(rebuilt.steps.length, skill.steps.length);
  assert.equal(rebuilt.steps[0]!.method, 'POST');
  assert.equal(rebuilt.steps[0]!.path, '/orders');
  assert.equal(rebuilt.steps[0]!.inputs.body.item, '{{input.item}}');
  assert.equal(rebuilt.steps[0]!.extract.outputs.id, 'body.id');
  assert.equal(rebuilt.steps[1]!.inputs.path.id, `{{steps.${skill.steps[0]!.stepId}.outputs.id}}`);
  assert.equal((rebuilt.steps[1]!.onSuccess[0] as { type: string }).type, 'end');
  assert.deepEqual(rebuilt.steps[1]!.onFailure, skill.steps[1]!.onFailure);
  assert.equal(validateSkill(rebuilt, catalog).ok, true);
  assert.deepEqual(toArazzo(rebuilt, catalog), document);
  assert.equal(Object.isFrozen(rebuilt), true);
});

test('ARAZZO round-trip handles minimal documents, embedded expressions and malformed input', () => {
  const catalog = ordersCatalog();
  const minimal = {
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'minimal', steps: [{ stepId: 'list', operationId: 'listOrders' }] }],
  };
  const rebuiltMinimal = fromArazzo(minimal, catalog);
  assert.equal(rebuiltMinimal.version, '0.1.0');
  assert.equal(rebuiltMinimal.task, '');
  assert.deepEqual(rebuiltMinimal.inputs, {});
  assert.deepEqual(rebuiltMinimal.steps[0]!.inputs, { path: {}, query: {}, body: {} });
  assert.deepEqual(rebuiltMinimal.steps[0]!.successCriteria, []);
  assert.deepEqual(rebuiltMinimal.steps[0]!.onSuccess, []);
  assert.deepEqual(rebuiltMinimal.steps[0]!.onFailure, []);

  const embedded = {
    arazzo: ARAZZO_VERSION,
    info: { version: '2.0.0' },
    workflows: [{
      workflowId: 'embedded',
      summary: 'embedded expressions',
      inputs: { tag: { type: 'string' } },
      steps: [{
        stepId: 'list',
        operationId: 'listOrders',
        parameters: [
          { name: 'q', in: 'query', value: 'pre-{$inputs.tag}-post' },
          { name: 'raw', in: 'query', value: 7 },
          { name: 'plain', in: 'query', value: 'plain' },
          { name: 'price', in: 'query', value: '$100' },
          { name: 'broken', in: 'query', value: 'x {$oops' },
        ],
        requestBody: { contentType: 'application/json', payload: { nested: [{ expr: '$inputs.tag' }], plain: 'x' } },
        outputs: { whole: '$response.body#/' },
        successCriteria: [{ condition: 'status-in', status: [200] }],
        onSuccess: [{ name: 'done', type: 'end' }],
        onFailure: [{ name: 'stop', type: 'end', reason: 'failed' }],
      }],
    }],
  };
  const rebuiltEmbedded = fromArazzo(embedded, catalog);
  assert.equal(rebuiltEmbedded.steps[0]!.inputs.query.q, 'pre-{{input.tag}}-post');
  assert.equal(rebuiltEmbedded.steps[0]!.inputs.query.raw, 7);
  assert.equal(rebuiltEmbedded.steps[0]!.inputs.query.plain, 'plain');
  assert.equal(rebuiltEmbedded.steps[0]!.inputs.query.price, '$100');
  assert.equal(rebuiltEmbedded.steps[0]!.inputs.query.broken, 'x {$oops');
  assert.deepEqual(rebuiltEmbedded.steps[0]!.inputs.body, { nested: [{ expr: '{{input.tag}}' }], plain: 'x' });
  assert.equal(rebuiltEmbedded.steps[0]!.extract.outputs.whole, 'body');
  assert.equal(rebuiltEmbedded.version, '2.0.0');
  assert.equal(rebuiltEmbedded.task, 'embedded expressions');
  assert.deepEqual(rebuiltEmbedded.inputs, { tag: { type: 'string' } });

  const badCatalog = [null, {}, 'nope'].map((value) => inputErrorOf(() => fromArazzo(minimal, value)));
  assert.ok(badCatalog.every((code) => code === API_SKILL_ERRORS.INPUT));
  assert.equal(inputErrorOf(() => fromArazzo(null, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({ arazzo: '1.0.0', workflows: [] }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({ arazzo: ARAZZO_VERSION, workflows: [] }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({ arazzo: ARAZZO_VERSION, workflows: [{ workflowId: 'x', steps: [] }] }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: 's', operationId: 'missing' }] }],
  }, catalog)), API_SKILL_ERRORS.UNKNOWN_OPERATION);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: '', operationId: 'listOrders' }] }],
  }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: 's', operationId: 'listOrders', parameters: [null] }] }],
  }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: 's', operationId: 'listOrders', parameters: [{ name: 'h', in: 'header', value: 'x' }] }] }],
  }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: 's', operationId: 'listOrders', requestBody: { payload: 'not-an-object' } }] }],
  }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: 's', operationId: 'listOrders', outputs: { id: '/id' } }] }],
  }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: 's', operationId: 'listOrders', parameters: [{ name: 'q', in: 'query', value: '$unknown.x' }] }] }],
  }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: 's', operationId: 'listOrders', parameters: [{ name: 'q', in: 'query', value: '{$broken}' }] }] }],
  }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: 's', operationId: 'listOrders', parameters: [{ name: 'q', in: 'query', value: '$inputs.bad-name' }] }] }],
  }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({ arazzo: ARAZZO_VERSION, workflows: [null] }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: 's' }] }],
  }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: 's', operationId: 'listOrders', outputs: { bad: 5 } }] }],
  }, catalog)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => fromArazzo({
    arazzo: ARAZZO_VERSION,
    workflows: [{ workflowId: 'x', steps: [{ stepId: 's', operationId: 'listOrders', outputs: null }] }],
  }, catalog)), API_SKILL_ERRORS.INPUT);

  // A catalog operation without string identity fields is rejected before any
  // step is rebuilt, so no unchecked field reaches validation.
  for (const broken of [
    { schema: API_SKILL_CATALOG_SCHEMA, operations: [null] },
    { schema: API_SKILL_CATALOG_SCHEMA, operations: [{ ...catalog.operations[0], pathTemplate: undefined }] },
    { schema: API_SKILL_CATALOG_SCHEMA, operations: [{ ...catalog.operations[0], method: 5 }] },
    { schema: API_SKILL_CATALOG_SCHEMA, operations: [{ ...catalog.operations[0], operationId: 7 }] },
  ]) {
    assert.equal(inputErrorOf(() => fromArazzo(minimal, broken)), API_SKILL_ERRORS.INPUT);
  }
});

test('RUNTIME executes data-bound steps, retries reads, ends writes and enforces budgets', async () => {
  const catalog = ordersCatalog();
  const skill = composeSkill({ catalog, task: 'create an order and then pay the order' });
  assert.equal(ARAZZO_RUNTIME_DEFAULT_MAX_TRANSITIONS, 100);
  const requests: RuntimeRequest[] = [];
  const okTransport = {
    invoke: async (request: RuntimeRequest) => {
      requests.push(request);
      if (request.stepId === skill.steps[0]!.stepId) return { status: 201, body: { id: 'ord-1' } };
      return { status: 200, body: { id: 'pay-1' } };
    },
  };
  const result = await executeSkill(skill, catalog, { inputs: { item: 'widget', amount: 5 }, transport: okTransport });
  assert.equal(result.schema, API_SKILL_RUNTIME_SCHEMA);
  assert.equal(result.ok, true);
  assert.equal(result.reason, null);
  assert.equal(result.calls, 2);
  assert.equal(result.steps.length, 2);
  assert.equal(result.steps[0]!.ok, true);
  assert.equal(result.outputs[skill.steps[0]!.stepId as string]!.id, 'ord-1');
  assert.equal(requests[0]!.body.item, 'widget');
  assert.equal(requests[0]!.body.amount, 5);
  assert.equal(requests[1]!.parameters.path.id, 'ord-1');
  assert.equal(requests[1]!.method, 'POST');
  assert.equal(Object.isFrozen(result), true);

  const viaArazzo = await runArazzo(toArazzo(skill, catalog), catalog, {
    inputs: { item: 'widget', amount: 5 },
    transport: okTransport,
  });
  assert.equal(viaArazzo.ok, true);
  assert.deepEqual(viaArazzo.steps.map((s) => s.stepId), result.steps.map((s) => s.stepId));
  assert.deepEqual(viaArazzo.outputs, result.outputs);

  const readSkill = composeSkill({ catalog, task: 'get an order' });
  let readCalls = 0;
  const flaky = {
    invoke: async () => {
      readCalls += 1;
      return readCalls === 1 ? { status: 503, body: {} } : { status: 200, body: { id: 'ord-7' } };
    },
  };
  const retried = await executeSkill(readSkill, catalog, { inputs: { id: 'ord-7' }, transport: flaky });
  assert.equal(retried.ok, true);
  assert.equal(retried.calls, 2);
  assert.equal(retried.steps.length, 2);
  assert.equal(retried.steps[0]!.ok, false);
  assert.equal(retried.steps[0]!.attempts, 1);
  assert.equal(retried.steps[1]!.attempts, 2);
  assert.equal(retried.outputs[readSkill.steps[0]!.stepId as string]!.id, 'ord-7');

  let exhaustedCalls = 0;
  const down = { invoke: async () => { exhaustedCalls += 1; return { status: 500, body: {} }; } };
  const exhausted = await executeSkill(readSkill, catalog, { inputs: { id: 'ord-7' }, transport: down });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.reason, 'step-failed');
  assert.equal(exhaustedCalls, 2);
  assert.equal(exhausted.steps.length, 2);

  const failedWrite = await executeSkill(skill, catalog, {
    inputs: { item: 'widget', amount: 5 },
    transport: { invoke: async () => ({ status: 500 }) },
  });
  assert.equal(failedWrite.ok, false);
  assert.equal(failedWrite.reason, 'step-failed');
  assert.equal(failedWrite.calls, 1);

  const miniCatalog = {
    schema: API_SKILL_CATALOG_SCHEMA,
    operations: [
      { operationId: 'echo', method: 'POST', pathTemplate: '/echo' },
      { operationId: 'ping', method: 'GET', pathTemplate: '/ping' },
    ],
  };
  const miniSkill = {
    schema: API_SKILL_SCHEMA,
    name: 'mini',
    version: '1.0.0',
    task: 'echo',
    inputs: { a: { type: 'string' }, n: { type: 'number' }, missingInput: { type: 'string' } },
    steps: [{
      stepId: 'echo',
      operationId: 'echo',
      method: 'POST',
      path: '/echo',
      inputs: {
        path: {},
        query: { q: 'pre-{{input.a}}-post' },
        body: {
          n: '{{input.n}}',
          arr: ['{{input.a}}', 7],
          nested: { b: '{{input.a}}' },
          literal: 'plain',
          broken: 'x {{oops',
        },
      },
      extract: { outputs: { id: 'body.id' } },
      successCriteria: [{ condition: 'status-in', status: [200] }],
      onSuccess: [{ name: 'next', type: 'goto', stepId: 'ping' }],
      onFailure: [],
    }, {
      stepId: 'ping',
      operationId: 'ping',
      method: 'GET',
      path: '/ping',
      extract: { outputs: { id: 'body.id' } },
      successCriteria: [{ condition: 'status-in', status: [200] }],
      onSuccess: [],
      onFailure: [],
      inputs: {},
    }],
  };
  const miniRequests: RuntimeRequest[] = [];
  const mini = await executeSkill(miniSkill, miniCatalog, {
    inputs: { a: 'alpha', n: 3 },
    transport: {
      invoke: async (request: RuntimeRequest) => {
        miniRequests.push(request);
        return { status: 200, body: { id: 'mini-1' } };
      },
    },
  });
  assert.equal(mini.ok, true);
  assert.equal(mini.steps.length, 2);
  assert.equal(miniRequests[0]!.parameters.query.q, 'pre-alpha-post');
  assert.equal(miniRequests[0]!.body.arr[0], 'alpha');
  assert.equal(miniRequests[0]!.body.nested.b, 'alpha');
  assert.equal(miniRequests[0]!.body.literal, 'plain');
  assert.equal(miniRequests[0]!.body.broken, 'x {{oops');
  assert.equal(miniRequests[1]!.body !== undefined && Object.keys(miniRequests[1]!.body).length, 0);

  const selfSkill = {
    ...miniSkill,
    steps: [{ ...miniSkill.steps[1], onSuccess: [{ name: 'again', type: 'goto', stepId: 'ping' }] }],
  };
  await assert.rejects(
    executeSkill(selfSkill, miniCatalog, { transport: { invoke: async () => ({ status: 200, body: {} }) }, maxTransitions: 2 }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT,
  );
  await assert.rejects(
    executeSkill({
      ...miniSkill,
      steps: [{ ...miniSkill.steps[1], onSuccess: [{ type: 'goto', stepId: 'nowhere' }] }],
    }, miniCatalog, { transport: { invoke: async () => ({ status: 200, body: {} }) } }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT,
  );
  await assert.rejects(
    executeSkill({
      ...miniSkill,
      steps: [{ ...miniSkill.steps[1], onSuccess: [{ type: 'retry' }] }],
    }, miniCatalog, { transport: { invoke: async () => ({ status: 200, body: {} }) } }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT,
  );
  await assert.rejects(
    executeSkill({
      ...miniSkill,
      steps: [{ ...miniSkill.steps[1], onSuccess: [null] }],
    }, miniCatalog, { transport: { invoke: async () => ({ status: 200, body: {} }) } }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT,
  );
  await assert.rejects(
    executeSkill({
      ...miniSkill,
      steps: [{ ...miniSkill.steps[1], successCriteria: [{ condition: 'header' }] }],
    }, miniCatalog, { transport: { invoke: async () => ({ status: 200, body: {} }) } }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT,
  );
  await assert.rejects(
    executeSkill({
      ...miniSkill,
      steps: [{ ...miniSkill.steps[1], successCriteria: [null] }],
    }, miniCatalog, { transport: { invoke: async () => ({ status: 200, body: {} }) } }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT,
  );
  await assert.rejects(
    executeSkill({
      ...miniSkill,
      steps: [{
        ...miniSkill.steps[0],
        inputs: { path: {}, query: { q: '{{input.missingInput}}' }, body: {} },
      }, miniSkill.steps[1]],
    }, miniCatalog, { inputs: {}, transport: { invoke: async () => ({ status: 200, body: { id: 'x' } }) } }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT,
  );
  await assert.rejects(
    executeSkill({
      ...miniSkill,
      steps: [miniSkill.steps[0], {
        ...miniSkill.steps[1],
        inputs: { path: {}, query: { q: '{{steps.echo.outputs.id}}' }, body: {} },
      }],
    }, miniCatalog, {
      inputs: { a: 'alpha', n: 3 },
      transport: { invoke: async (request: RuntimeRequest) => ({ status: 200, body: request.stepId === 'echo' ? {} : { id: 'p' } }) },
    }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT,
  );
  const noAttemptRetry = await executeSkill({
    ...miniSkill,
    steps: [{ ...miniSkill.steps[1], onFailure: [{ type: 'retry', maxAttempts: 0 }, { type: 'end', reason: 9 }] }],
  }, miniCatalog, { transport: { invoke: async () => ({ status: 500 }) } });
  assert.equal(noAttemptRetry.ok, false);
  assert.equal(noAttemptRetry.reason, null);
  await assert.rejects(
    executeSkill({
      ...miniSkill,
      steps: [{ ...miniSkill.steps[1], onFailure: [{ type: 'explode' }] }],
    }, miniCatalog, { transport: { invoke: async () => ({ status: 500 }) } }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT,
  );
  await assert.rejects(
    executeSkill({
      ...miniSkill,
      steps: [{ ...miniSkill.steps[1], onFailure: [null] }],
    }, miniCatalog, { transport: { invoke: async () => ({ status: 500 }) } }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT,
  );
  const recovered = await executeSkill({
    ...miniSkill,
    steps: [
      { ...miniSkill.steps[1], onFailure: [{ type: 'goto', stepId: 'echo' }], onSuccess: [] },
      { ...miniSkill.steps[0], onSuccess: [] },
    ],
  }, miniCatalog, {
    inputs: { a: 'alpha', n: 3 },
    transport: {
      invoke: async (request: RuntimeRequest) => ({ status: request.stepId === 'ping' ? 500 : 200, body: { id: 'recovered-1' } }),
    },
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.calls, 2);
  assert.equal(recovered.steps[0]!.ok, false);
  assert.equal(recovered.steps[1]!.ok, true);
  assert.equal(recovered.outputs.echo!.id, 'recovered-1');

  const failedNoActions = await executeSkill({
    ...miniSkill,
    steps: [{ ...miniSkill.steps[1], onFailure: undefined }],
  }, miniCatalog, { transport: { invoke: async () => ({ status: 500 }) } });
  assert.equal(failedNoActions.ok, false);
  assert.equal(failedNoActions.reason, null);

  const bareStep = {
    stepId: 'ping', operationId: 'ping', method: 'GET', path: '/ping',
  };
  const bare = await executeSkill({ ...miniSkill, steps: [bareStep] }, miniCatalog, {
    transport: { invoke: async () => ({ status: 204, body: null }) },
  });
  assert.equal(bare.ok, true);
  assert.equal(bare.calls, 1);
  assert.deepEqual(bare.outputs, { ping: {} });

  await assert.rejects(executeSkill(miniSkill, miniCatalog, null),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT);
  await assert.rejects(executeSkill(miniSkill, miniCatalog, { inputs: [], transport: { invoke: async () => ({}) } }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT);
  await assert.rejects(executeSkill(miniSkill, miniCatalog, { transport: {} }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT);
  await assert.rejects(executeSkill(miniSkill, miniCatalog, { transport: { invoke: async () => ({}) }, maxTransitions: 0 }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT);
  await assert.rejects(executeSkill({
    ...miniSkill,
    steps: [{ ...miniSkill.steps[1], successCriteria: [{ condition: 'status-in', status: 200 }] }],
  }, miniCatalog, { transport: { invoke: async () => ({ status: 200, body: {} }) } }),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT);
  const explicitEnd = await executeSkill({
    ...miniSkill,
    steps: [{ ...miniSkill.steps[1], onSuccess: [{ type: 'end', reason: 'done' }] }],
  }, miniCatalog, { transport: { invoke: async () => ({ status: 200, body: { id: 'e' } }) } });
  assert.equal(explicitEnd.ok, true);
  assert.equal(explicitEnd.reason, 'done');
  const nonObject = await executeSkill({
    ...miniSkill,
    steps: [{ ...miniSkill.steps[1], onFailure: [] }],
  }, miniCatalog, { transport: { invoke: async () => null } });
  assert.equal(nonObject.ok, false);
  assert.equal(nonObject.reason, null);
  await assert.rejects(executeSkill(miniSkill, miniCatalog),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT);
  await assert.rejects(runArazzo(toArazzo(skill, catalog), catalog),
    (error) => error instanceof ApiSkillError && error.code === API_SKILL_ERRORS.INPUT);
});

test('A2A export emits compliant AgentCard skills with unique ids and required tags', () => {
  const catalog = {
    operations: [
      {
        operationId: 'createOrder',
        method: 'POST',
        pathTemplate: '/orders',
        summary: 'Create an order',
        description: 'Creates an order in the store.',
        tags: ['orders', 'orders', 7],
        requestBody: { example: { item: 'widget' } },
        auth: { type: 'bearer', secretRef: '$secrets.TOKEN' },
        semantics: { entity: 'order', action: 'create' },
      },
      {
        operationId: 'createOrder',
        method: 'GET',
        pathTemplate: '/orders',
      },
      {
        operationId: '',
        method: 'GET',
        pathTemplate: '/x',
        summary: '   ',
        tags: [],
      },
      {
        operationId: 'x',
        tags: ['y'],
        requestBody: {},
      },
      {
        operationId: '--Foo__Bar--!',
        method: 'GET',
        pathTemplate: '/baz',
      },
    ],
  };
  const exported = toA2ASkills(catalog);
  assert.equal(exported.schema, API_SKILL_A2A_SCHEMA);
  assert.equal(exported.protocolVersion, A2A_PROTOCOL_VERSION);
  assert.equal(exported.agentCard.name, 'operon-api-skills');
  assert.equal(exported.agentCard.version, '0.1.0');
  assert.deepEqual(exported.agentCard.defaultInputModes, ['application/json']);
  assert.deepEqual(exported.agentCard.defaultOutputModes, ['application/json']);
  assert.equal(exported.agentCard.supportedInterfaces, undefined);
  const first = exported.agentCard.skills[0]!;
  const second = exported.agentCard.skills[1]!;
  const third = exported.agentCard.skills[2]!;
  const fourth = exported.agentCard.skills[3]!;
  const fifth = exported.agentCard.skills[4]!;
  assert.equal(fifth.id, 'foo-bar');
  assert.equal(first.id, 'createorder');
  assert.equal(second.id, 'createorder-2');
  assert.equal(third.id, 'skill-3');
  assert.equal(fourth.id, 'x');
  assert.equal(first.name, 'Create an order');
  assert.equal(first.description, 'Creates an order in the store.');
  assert.deepEqual(first.tags, ['orders', 'post', 'order']);
  assert.deepEqual(first.examples, ['{"item":"widget"}']);
  assert.equal((first.xOperon.auth as { type: string }).type, 'bearer');
  assert.equal((first.xOperon.semantics as { entity: string }).entity, 'order');
  assert.equal(second.id, 'createorder-2');
  assert.equal(second.name, 'createOrder');
  assert.equal(second.description, 'createOrder');
  assert.deepEqual(second.tags, ['get', 'order']);
  assert.equal(second.xOperon.auth, null);
  assert.equal(third.name, 'GET /x');
  assert.deepEqual(third.tags, ['get', 'x']);
  assert.equal(fourth.name, 'x');
  assert.equal(fourth.description, 'x');
  assert.deepEqual(fourth.tags, ['y']);
  assert.equal(Object.isFrozen(exported), true);

  const emptyCatalog = { operations: [null, {}] };
  const empty = toA2ASkills(emptyCatalog, { endpoint: 'https://agent.example.com', name: 'orders', description: 'Orders agent', version: '3.0.0' });
  assert.equal(empty.agentCard.skills[1]!.name, 'Skill 2');
  assert.equal(empty.agentCard.skills[1]!.description, 'Skill 2');
  assert.deepEqual(empty.agentCard.skills[1]!.tags, ['api']);
  assert.equal(empty.agentCard.skills[0]!.id, 'skill-1');
  assert.equal(empty.agentCard.name, 'orders');
  assert.equal(empty.agentCard.description, 'Orders agent');
  assert.equal(empty.agentCard.version, '3.0.0');
  assert.deepEqual(empty.agentCard.supportedInterfaces, [{
    url: 'https://agent.example.com', protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION,
  }]);

  assert.equal(inputErrorOf(() => toA2ASkills(null)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => toA2ASkills({})), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => toA2ASkills(catalog, null)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => toA2ASkills(catalog, { name: '' })), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => toA2ASkills(catalog, { endpoint: 7 })), API_SKILL_ERRORS.INPUT);
});

test('RESTBENCH scorer normalizes paths, checks subsequence gold paths and reports deltas', () => {
  assert.deepEqual(normalizeRestBenchPath('1. GET /trending/{media_type}/{time_window}'), {
    method: 'GET', path: '/trending/{}/{}',
  });
  assert.deepEqual(normalizeRestBenchPath('  post  /orders/ord-1/?x=1'), {
    method: 'POST', path: '/orders/ord-1',
  });
  assert.deepEqual(normalizeRestBenchPath({ method: 'get', path: '/movie/{movie_id}/credits/' }), {
    method: 'GET', path: '/movie/{}/credits',
  });
  assert.deepEqual(normalizeRestBenchPath('GET /'), { method: 'GET', path: '/' });
  assert.deepEqual(normalizeRestBenchPath('GET /a/{unclosed'), { method: 'GET', path: '/a/{unclosed' });
  assert.equal(inputErrorOf(() => normalizeRestBenchPath(null)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => normalizeRestBenchPath('GET')), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => normalizeRestBenchPath('FETCH /x')), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => normalizeRestBenchPath('GET x')), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => normalizeRestBenchPath({ method: 'GET' })), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => normalizeRestBenchPath({ method: null, path: '/x' })), API_SKILL_ERRORS.INPUT);

  assert.equal(normalizeRestBenchSolution('GET /a\r\n\n1. POST /b').length, 2);
  assert.equal(normalizeRestBenchSolution(['GET /a']).length, 1);
  assert.equal(inputErrorOf(() => normalizeRestBenchSolution('')), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => normalizeRestBenchSolution([])), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => normalizeRestBenchSolution(42)), API_SKILL_ERRORS.INPUT);

  const gold = normalizeRestBenchSolution(['GET /trending/{media_type}/{time_window}', 'GET /movie/{movie_id}/credits']);
  const predicted = normalizeRestBenchSolution(['GET /trending/{a}/{b}', 'GET /extra', 'GET /movie/{x}/credits']);
  assert.equal(isSubsequence(gold, predicted), true);
  assert.equal(isSubsequence(gold, normalizeRestBenchSolution(['GET /movie/{x}/credits', 'GET /trending/{a}/{b}'])), false);
  assert.equal(isSubsequence(
    normalizeRestBenchSolution(['GET /a', 'GET /a']),
    normalizeRestBenchSolution(['GET /a'])), false);
  assert.equal(isSubsequence(
    normalizeRestBenchSolution(['GET /a', 'GET /a']),
    normalizeRestBenchSolution(['GET /a', 'GET /b', 'GET /a'])), true);

  const report = evaluateRestBench({
    tasks: [
      { id: 't1', solution: ['GET /trending/{media_type}/{time_window}', 'GET /movie/{movie_id}/credits'] },
      { id: 't2', solution: 'GET /search' },
      { id: 't3', solution: ['GET /search', 'GET /me'] },
      { id: 't4', solution: ['GET /search', 'GET /me'] },
    ],
    predictions: {
      t1: ['GET /trending/{a}/{b}', 'GET /extra', 'GET /movie/{x}/credits'],
      t2: ['GET /search'],
      t3: [],
      t4: ['GET /search', 'GET /extra', 'GET /me'],
    },
  });
  assert.equal(report.total, 4);
  assert.equal(report.correctPath, 3);
  assert.equal(report.exactPath, 1);
  assert.equal(report.correctPathRate, 0.75);
  assert.equal(report.exactPathRate, 0.25);
  assert.equal(report.averageDelta, 0);
  assert.deepEqual(report.tasks.map((t) => t.id), ['t1', 't2', 't3', 't4']);
  assert.equal(report.tasks[0]!.delta, 1);
  assert.equal(report.tasks[1]!.exact, true);
  assert.equal(report.tasks[2]!.predictedSteps, 0);
  assert.equal(report.tasks[3]!.correctPath, true);

  assert.equal(inputErrorOf(() => evaluateRestBench(null)), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => evaluateRestBench({ tasks: [], predictions: {} })), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => evaluateRestBench({ tasks: [], predictions: {} })), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => evaluateRestBench({ tasks: [{ id: 'a', solution: ['GET /a'] }], predictions: null })), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => evaluateRestBench({ tasks: [null], predictions: {} })), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => evaluateRestBench({ tasks: [{ solution: ['GET /a'] }], predictions: {} })), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => evaluateRestBench({ tasks: [{ id: true, solution: ['GET /a'] }], predictions: {} })), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => evaluateRestBench({ tasks: [{ id: '', solution: ['GET /a'] }], predictions: {} })), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => evaluateRestBench({
    tasks: [{ id: 'a', solution: ['GET /a'] }, { id: 'a', solution: ['GET /b'] }], predictions: {},
  })), API_SKILL_ERRORS.INPUT);
  assert.equal(inputErrorOf(() => evaluateRestBench({ tasks: [{ id: 'a', solution: ['GET /a'] }], predictions: { a: 5 } })), API_SKILL_ERRORS.INPUT);
  assert.equal(evaluateRestBench({ tasks: [{ id: 1, solution: ['GET /a'] }], predictions: {} }).tasks[0]!.id, '1');
  assert.equal(evaluateRestBench({
    tasks: [{ id: 'a', solution: ['GET /a'] }, { id: 'b', solution: ['GET /b'] }],
    predictions: { a: undefined, b: '  ' },
  }).total, 2);
});
