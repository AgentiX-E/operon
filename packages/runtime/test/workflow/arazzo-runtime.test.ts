import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  validateArazzo, compileArazzo, initialArazzoState, stepArazzo, runArazzo,
  evaluateArazzoExpression, evaluateArazzoCriterion,
  createWorkflowAudit,
  ARAZZO_VERSION, ARAZZO_SCHEMA, ARAZZO_DEFAULTS, ARAZZO_PARAMETER_LOCATIONS, ARAZZO_ACTION_TYPES,
  WORKFLOW_ERRORS, WorkflowError,
} from '../../dist/workflow/index.js';
import type {
  ArazzoExpressionContext, ArazzoTransport, ArazzoTransportRequest, ArazzoTransportResponse,
} from '../../dist/workflow/index.js';

const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof WorkflowError && error.code === code;

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
  run: (base: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => handler(req, res, body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const ROUTES: Record<string, { method: string; path: string }> = {
  createPet: { method: 'POST', path: '/pets' },
  getPet: { method: 'GET', path: '/pets/{id}' },
  confirmPet: { method: 'GET', path: '/pets/{id}/confirm' },
  flaky: { method: 'GET', path: '/flaky' },
  missing: { method: 'GET', path: '/missing' },
  recover: { method: 'POST', path: '/recover' },
  always503: { method: 'GET', path: '/always503' },
  secondA: { method: 'GET', path: '/second/a' },
  secondB: { method: 'GET', path: '/second/b' },
  echoQuery: { method: 'GET', path: '/echo' },
};

function httpTransport(base: string): ArazzoTransport {
  return async (request: ArazzoTransportRequest): Promise<ArazzoTransportResponse> => {
    const route = ROUTES[request.target.ref];
    if (route === undefined) throw new Error(`unknown operation ${request.target.ref}`);
    let path = route.path;
    const headers: Record<string, string> = {};
    const query: string[] = [];
    for (const parameter of request.parameters) {
      if (parameter.location === 'path') {
        path = path.replace(`{${parameter.name}}`, encodeURIComponent(String(parameter.value)));
      } else if (parameter.location === 'query') {
        query.push(`${encodeURIComponent(parameter.name)}=${encodeURIComponent(String(parameter.value))}`);
      } else if (parameter.location === 'header') {
        headers[parameter.name] = String(parameter.value);
      }
    }
    const payload = request.body === null ? undefined : JSON.stringify(request.body.payload);
    if (payload !== undefined) headers['content-type'] = request.body?.contentType ?? 'application/json';
    const response = await fetch(`${base}${path}${query.length > 0 ? `?${query.join('&')}` : ''}`, {
      method: route.method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: {
        'content-type': response.headers.get('content-type') ?? '',
        'x-trace': response.headers.get('x-trace') ?? '',
      },
      body: text === '' ? null : JSON.parse(text) as unknown,
    };
  };
}

function baseDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    arazzo: '1.0.1',
    info: { title: 'Petflow', version: '1.0.0' },
    sourceDescriptions: [{ name: 'pets', url: 'https://example.test/openapi.json', type: 'openapi' }],
    workflows: [
      {
        workflowId: 'main',
        steps: [
          {
            stepId: 'create',
            operationId: 'createPet',
            parameters: [{ name: 'name', in: 'query', value: '$inputs.name' }],
            requestBody: { contentType: 'application/json', payload: { name: '$inputs.name' } },
            successCriteria: [{ condition: '$statusCode == 201' }],
            outputs: { id: '$response.body#/id', tags: ['$response.body#/id', { status: '$statusCode' }] },
          },
          {
            stepId: 'fetch',
            operationId: 'getPet',
            parameters: [{ name: 'id', in: 'path', value: '$steps.create.outputs.id' }],
            successCriteria: [{ condition: '$statusCode == 200 && $response.body#/name == $inputs.name' }],
            outputs: { name: '$response.body#/name', trace: '$response.header.X-Trace' },
          },
        ],
        outputs: { petId: '$steps.create.outputs.id', petName: '$steps.fetch.outputs.name' },
      },
    ],
    ...overrides,
  };
}

function mutateDoc(mutate: (doc: Record<string, any>) => void): Record<string, unknown> {
  const doc = structuredClone(baseDoc()) as Record<string, any>;
  mutate(doc);
  return doc;
}

function ctx(overrides: Partial<ArazzoExpressionContext> = {}): ArazzoExpressionContext {
  return {
    statusCode: 200,
    response: {
      headers: { 'Content-Type': 'application/json', 'X-Trace': 't-1' },
      body: {
        id: 'p-1',
        items: [{ name: 'a/b' }, { name: 'c~d' }],
        nested: { ok: true, list: [10, 20] },
      },
    },
    inputs: { name: 'Rex', tags: ['a', 'b'], count: 2 },
    steps: { create: { outputs: { id: 'p-1', deep: { flag: true } } } },
    workflows: { main: { inputs: { name: 'Rex' } }, other: { inputs: {} } },
    ...overrides,
  };
}

test('arazzo vocabulary and validation accept a complete document', () => {
  assert.equal(ARAZZO_VERSION, '1.0.1');
  assert.equal(ARAZZO_SCHEMA, 'operon.workflow.arazzo/v1');
  assert.deepEqual({ ...ARAZZO_DEFAULTS }, { maxSteps: 1000, maxRetryLimit: 10, defaultRetryLimit: 1 });
  assert.deepEqual([...ARAZZO_PARAMETER_LOCATIONS], ['path', 'query', 'header', 'cookie']);
  assert.deepEqual([...ARAZZO_ACTION_TYPES], ['end', 'goto', 'retry']);
  const validation = validateArazzo(baseDoc());
  assert.deepEqual({ ok: validation.ok, errors: validation.errors }, { ok: true, errors: [] });
  assert.equal(Object.isFrozen(validation), true);
  const compiled = compileArazzo(baseDoc());
  assert.equal(compiled.schema, ARAZZO_SCHEMA);
  assert.equal(compiled.version, ARAZZO_VERSION);
  assert.equal(compiled.info.title, 'Petflow');
  assert.equal(compiled.sourceDescriptions[0]!.type, 'openapi');
  assert.equal(typeof compiled.digest, 'string');
  assert.equal(compiled.workflows.main!.steps.length, 2);
  assert.equal(compiled.workflows.main!.steps[0]!.target.kind, 'operation');
  assert.deepEqual(compiled.workflows.main!.steps[1]!.parameters[0], {
    name: 'id', location: 'path', value: '$steps.create.outputs.id',
  });
  assert.equal(Object.isFrozen(compiled), true);
  assert.equal(Object.isFrozen(compiled.workflows), true);
  // Key order does not change the digest because canonicalization sorts keys.
  const reordered = {
    workflows: baseDoc().workflows,
    sourceDescriptions: baseDoc().sourceDescriptions,
    info: { version: '1.0.0', title: 'Petflow' },
    arazzo: '1.0.1',
  };
  assert.equal(compileArazzo(reordered).digest, compiled.digest);
});

test('validation reports every structural and reference defect with a path', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['non-object', 'doc' as never, '/'],
    ['unknown top field', mutateDoc((d) => { d.bogus = 1; }), '/bogus'],
    ['wrong version', mutateDoc((d) => { d.arazzo = '1.1.0'; }), '/arazzo'],
    ['wrong version type', mutateDoc((d) => { d.arazzo = 1; }), '/arazzo'],
    ['version 1.0.0 accepted', mutateDoc((d) => { d.arazzo = '1.0.0'; }), ''],
    ['version prerelease accepted', mutateDoc((d) => { d.arazzo = '1.0.2-rc.1'; }), ''],
    ['info missing', mutateDoc((d) => { delete d.info; }), '/info'],
    ['info unknown field', mutateDoc((d) => { d.info.bogus = true; }), '/info/bogus'],
    ['info invalid summary', mutateDoc((d) => { d.info.summary = 5; }), '/info/summary'],
    ['info title empty', mutateDoc((d) => { d.info.title = ''; }), '/info/title'],
    ['sources not array', mutateDoc((d) => { d.sourceDescriptions = {}; }), '/sourceDescriptions'],
    ['source not object', mutateDoc((d) => { d.sourceDescriptions = [null]; }), '/sourceDescriptions/0'],
    ['source empty name', mutateDoc((d) => { d.sourceDescriptions[0].name = ''; }), '/sourceDescriptions/0/name'],
    ['source empty type', mutateDoc((d) => { d.sourceDescriptions[0].type = 5; }), '/sourceDescriptions/0/type'],
    ['source default type', mutateDoc((d) => { delete d.sourceDescriptions[0].type; }), ''],
    ['components not object', mutateDoc((d) => { d.components = []; }), '/components'],
    ['components unknown', mutateDoc((d) => { d.components = { bogus: {} }; }), '/components/bogus'],
    ['components bucket invalid', mutateDoc((d) => { d.components = { parameters: [] }; }), '/components/parameters'],
    ['workflows not array', mutateDoc((d) => { d.workflows = {}; }), '/workflows'],
    ['workflows empty', mutateDoc((d) => { d.workflows = []; }), '/workflows'],
    ['workflow not object', mutateDoc((d) => { d.workflows = [null]; }), '/workflows/0'],
    ['workflow id empty', mutateDoc((d) => { d.workflows[0].workflowId = ''; }), '/workflows/0/workflowId'],
    ['workflow unknown field', mutateDoc((d) => { d.workflows[0].bogus = 1; }), '/workflows/0/bogus'],
    ['workflow summary invalid', mutateDoc((d) => { d.workflows[0].summary = 1; }), '/workflows/0/summary'],
    ['workflow inputs invalid', mutateDoc((d) => { d.workflows[0].inputs = 'schema'; }), '/workflows/0/inputs'],
    ['dependsOn not array', mutateDoc((d) => { d.workflows[0].dependsOn = 'x'; }), '/workflows/0/dependsOn'],
    ['dependsOn unknown', mutateDoc((d) => { d.workflows[0].dependsOn = ['ghost']; }), '/workflows/0/dependsOn/0'],
    ['workflow successActions invalid', mutateDoc((d) => { d.workflows[0].successActions = 'x'; }), '/workflows/0/successActions'],
    ['workflow outputs invalid', mutateDoc((d) => { d.workflows[0].outputs = []; }), '/workflows/0/outputs'],
    ['steps missing', mutateDoc((d) => { d.workflows[0].steps = []; }), '/workflows/0/steps'],
    ['step not object', mutateDoc((d) => { d.workflows[0].steps[0] = 3; }), '/workflows/0/steps/0'],
    ['step unknown field', mutateDoc((d) => { d.workflows[0].steps[0].bogus = 1; }), '/workflows/0/steps/0/bogus'],
    ['step id missing', mutateDoc((d) => { delete d.workflows[0].steps[0].stepId; }), '/workflows/0/steps/0/stepId'],
    ['duplicate stepId', mutateDoc((d) => { d.workflows[0].steps[1].stepId = 'create'; }), '/workflows/0/steps/1/stepId'],
    ['step description invalid', mutateDoc((d) => { d.workflows[0].steps[0].description = 5; }), '/workflows/0/steps/0/description'],
    ['step no target', mutateDoc((d) => { delete d.workflows[0].steps[0].operationId; }), '/workflows/0/steps/0'],
    ['step two targets', mutateDoc((d) => { d.workflows[0].steps[0].operationPath = '{$sourceDescriptions.x.url}'; }), '/workflows/0/steps/0'],
    ['step empty workflowId', mutateDoc((d) => { d.workflows[0].steps[0].workflowId = ''; delete d.workflows[0].steps[0].operationId; }), '/workflows/0/steps/0/workflowId'],
    ['step unknown workflow target', mutateDoc((d) => { d.workflows[0].steps[0].workflowId = 'ghost'; delete d.workflows[0].steps[0].operationId; }), '/workflows/0/steps/0/workflowId'],
    ['step empty operationId', mutateDoc((d) => { d.workflows[0].steps[0].operationId = ''; }), '/workflows/0/steps/0/operationId'],
    ['step operationPath wrong type', mutateDoc((d) => { d.workflows[0].steps[0].operationPath = 5; delete d.workflows[0].steps[0].operationId; }), '/workflows/0/steps/0/operationPath'],
    ['parameter not object', mutateDoc((d) => { d.workflows[0].steps[0].parameters = ['x']; }), '/workflows/0/steps/0/parameters/0'],
    ['parameter list not array', mutateDoc((d) => { d.workflows[0].steps[0].parameters = {}; }), '/workflows/0/steps/0/parameters'],
    ['parameter missing name', mutateDoc((d) => { delete d.workflows[0].steps[0].parameters[0].name; }), '/workflows/0/steps/0/parameters/0/name'],
    ['parameter invalid in', mutateDoc((d) => { d.workflows[0].steps[0].parameters[0].in = 'body'; }), '/workflows/0/steps/0/parameters/0/in'],
    ['parameter missing value', mutateDoc((d) => { delete d.workflows[0].steps[0].parameters[0].value; }), '/workflows/0/steps/0/parameters/0/value'],
    ['parameter unknown field', mutateDoc((d) => { d.workflows[0].steps[0].parameters[0].bogus = 1; }), '/workflows/0/steps/0/parameters/0/bogus'],
    ['component ref malformed', mutateDoc((d) => { d.components = { parameters: {} }; d.workflows[0].steps[0].parameters[0] = '$components.parameters'; }), '/workflows/0/steps/0/parameters/0'],
    ['component ref wrong kind', mutateDoc((d) => { d.components = { successActions: { a: {} } }; d.workflows[0].steps[0].parameters[0] = '$components.successActions.a'; }), '/workflows/0/steps/0/parameters/0'],
    ['component ref unknown', mutateDoc((d) => { d.components = { parameters: {} }; d.workflows[0].steps[0].parameters[0] = '$components.parameters.ghost'; }), '/workflows/0/steps/0/parameters/0'],
    ['requestBody not object', mutateDoc((d) => { d.workflows[0].steps[0].requestBody = 5; }), '/workflows/0/steps/0/requestBody'],
    ['requestBody unknown field', mutateDoc((d) => { d.workflows[0].steps[0].requestBody.bogus = 1; }), '/workflows/0/steps/0/requestBody/bogus'],
    ['requestBody contentType invalid', mutateDoc((d) => { d.workflows[0].steps[0].requestBody.contentType = 5; }), '/workflows/0/steps/0/requestBody/contentType'],
    ['requestBody payload missing', mutateDoc((d) => { delete d.workflows[0].steps[0].requestBody.payload; }), '/workflows/0/steps/0/requestBody/payload'],
    ['criteria not array', mutateDoc((d) => { d.workflows[0].steps[0].successCriteria = {}; }), '/workflows/0/steps/0/successCriteria'],
    ['criterion not object', mutateDoc((d) => { d.workflows[0].steps[0].successCriteria = ['x']; }), '/workflows/0/steps/0/successCriteria/0'],
    ['criterion condition missing', mutateDoc((d) => { delete d.workflows[0].steps[0].successCriteria[0].condition; }), '/workflows/0/steps/0/successCriteria/0/condition'],
    ['criterion type invalid', mutateDoc((d) => { d.workflows[0].steps[0].successCriteria[0].type = 'jmespath'; }), '/workflows/0/steps/0/successCriteria/0/type'],
    ['criterion expression type invalid', mutateDoc((d) => { d.workflows[0].steps[0].successCriteria[0].type = 'jsonpath'; }), '/workflows/0/steps/0/successCriteria/0/context'],
    ['criterion expression type version invalid', mutateDoc((d) => { d.workflows[0].steps[0].successCriteria[0] = { condition: '$', type: { type: 'jsonpath', version: 'rfc9535' }, context: '$response.body' }; }), '/workflows/0/steps/0/successCriteria/0/type/version'],
    ['criterion context invalid', mutateDoc((d) => { d.workflows[0].steps[0].successCriteria[0].context = 5; }), '/workflows/0/steps/0/successCriteria/0/context'],
    ['regex criterion needs context', mutateDoc((d) => { d.workflows[0].steps[0].successCriteria = [{ type: 'regex', condition: 'ok' }]; }), '/workflows/0/steps/0/successCriteria/0/context'],
    ['regex criterion bad pattern', mutateDoc((d) => { d.workflows[0].steps[0].successCriteria = [{ type: 'regex', condition: '(', context: '$response.body' }]; }), '/workflows/0/steps/0/successCriteria/0/condition'],
    ['actions not array', mutateDoc((d) => { d.workflows[0].steps[0].onSuccess = {}; }), '/workflows/0/steps/0/onSuccess'],
    ['action not object', mutateDoc((d) => { d.workflows[0].steps[0].onSuccess = ['x']; }), '/workflows/0/steps/0/onSuccess/0'],
    ['action missing name', mutateDoc((d) => { d.workflows[0].steps[0].onSuccess = [{ type: 'end' }]; }), '/workflows/0/steps/0/onSuccess/0/name'],
    ['action bad type', mutateDoc((d) => { d.workflows[0].steps[0].onSuccess = [{ name: 'a', type: 'retry' }]; }), '/workflows/0/steps/0/onSuccess/0/type'],
    ['action unknown type', mutateDoc((d) => { d.workflows[0].steps[0].onSuccess = [{ name: 'a', type: 'jump' }]; }), '/workflows/0/steps/0/onSuccess/0/type'],
    ['action unknown field', mutateDoc((d) => { d.workflows[0].steps[0].onSuccess = [{ name: 'a', type: 'end', bogus: 1 }]; }), '/workflows/0/steps/0/onSuccess/0/bogus'],
    ['action goto unknown workflow', mutateDoc((d) => { d.workflows[0].steps[0].onSuccess = [{ name: 'a', type: 'goto', workflowId: 'ghost' }]; }), '/workflows/0/steps/0/onSuccess/0/workflowId'],
    ['action goto unknown step', mutateDoc((d) => { d.workflows[0].steps[0].onSuccess = [{ name: 'a', type: 'goto', stepId: 'ghost' }]; }), '/workflows/0/steps/0/onSuccess/0/stepId'],
    ['action non-goto workflowId', mutateDoc((d) => { d.workflows[0].steps[0].onSuccess = [{ name: 'a', type: 'end', workflowId: 'main' }]; }), '/workflows/0/steps/0/onSuccess/0/workflowId'],
    ['action non-goto stepId', mutateDoc((d) => { d.workflows[0].steps[0].onSuccess = [{ name: 'a', type: 'end', stepId: 'fetch' }]; }), '/workflows/0/steps/0/onSuccess/0/stepId'],
    ['action non-retry retryAfter', mutateDoc((d) => { d.workflows[0].steps[0].onFailure = [{ name: 'a', type: 'end', retryAfter: 5 }]; }), '/workflows/0/steps/0/onFailure/0/retryAfter'],
    ['action retryAfter invalid', mutateDoc((d) => { d.workflows[0].steps[0].onFailure = [{ name: 'a', type: 'retry', retryAfter: -1 }]; }), '/workflows/0/steps/0/onFailure/0/retryAfter'],
    ['action retryAfter wrong type', mutateDoc((d) => { d.workflows[0].steps[0].onFailure = [{ name: 'a', type: 'retry', retryAfter: '5' }]; }), '/workflows/0/steps/0/onFailure/0/retryAfter'],
    ['action non-retry retryLimit', mutateDoc((d) => { d.workflows[0].steps[0].onFailure = [{ name: 'a', type: 'end', retryLimit: 2 }]; }), '/workflows/0/steps/0/onFailure/0/retryLimit'],
    ['action retryLimit invalid', mutateDoc((d) => { d.workflows[0].steps[0].onFailure = [{ name: 'a', type: 'retry', retryLimit: 11 }]; }), '/workflows/0/steps/0/onFailure/0/retryLimit'],
    ['action retryLimit zero', mutateDoc((d) => { d.workflows[0].steps[0].onFailure = [{ name: 'a', type: 'retry', retryLimit: 0 }]; }), '/workflows/0/steps/0/onFailure/0/retryLimit'],
    ['action criteria invalid', mutateDoc((d) => { d.workflows[0].steps[0].onSuccess = [{ name: 'a', type: 'end', criteria: 'x' }]; }), '/workflows/0/steps/0/onSuccess/0/criteria'],
    ['duplicate workflowId', mutateDoc((d) => { d.workflows.push(structuredClone(d.workflows[0])); }), '/workflows/1/workflowId'],
  ];
  for (const [name, doc, path] of cases) {
    const result = validateArazzo(doc);
    if (path === '') {
      assert.equal(result.ok, true, `expected valid: ${name}`);
      continue;
    }
    assert.equal(result.ok, false, `expected invalid: ${name}`);
    assert.ok(result.errors.some((error) => error.path === path), `expected error at ${path} for ${name}: ${JSON.stringify(result.errors)}`);
    assert.equal(result.errors.every((error) => error.code === WORKFLOW_ERRORS.ARAZZO_INVALID), true);
  }
  assert.throws(
    () => compileArazzo(mutateDoc((d) => { d.arazzo = '0.9'; })),
    (error: unknown) => error instanceof WorkflowError
      && error.code === WORKFLOW_ERRORS.ARAZZO_INVALID
      && Array.isArray(error.details.errors),
  );
});

test('validation accepts extensions, components, regex criteria and cross references', () => {
  const doc = {
    arazzo: '1.0.1',
    'x-vendor': { note: 'extension' },
    info: { title: 'T', summary: 'S', description: 'D', version: '2' },
    sourceDescriptions: [{ name: 's', url: 'https://example.test/spec', type: 'arazzo' }],
    components: {
      inputs: { name: { type: 'string' } },
      parameters: {
        petName: { name: 'name', in: 'query', value: '$inputs.name', description: 'pet name' },
        cookieFlag: { name: 'flag', in: 'cookie', value: true },
      },
      successActions: { finish: { name: 'finish', type: 'end' } },
      failureActions: { giveUp: { name: 'giveUp', type: 'end' } },
    },
    workflows: [
      {
        workflowId: 'second',
        parameters: [{ name: 'shared', in: 'header', value: 'yes' }],
        steps: [
          { stepId: 'a', operationPath: '/second/a', parameters: [{ name: 'shared', in: 'header', value: 'override' }] },
          { stepId: 'b', operationId: 'secondB' },
        ],
      },
      {
        workflowId: 'main',
        summary: 'Main',
        description: 'Main flow',
        inputs: { type: 'object' },
        dependsOn: ['second'],
        steps: [
          {
            stepId: 'one',
            description: 'first',
            workflowId: 'second',
            parameters: ['$components.parameters.petName', '$components.parameters.cookieFlag'],
            successCriteria: [
              { condition: '^2[0-9]{2}$', type: 'regex', context: '$statusCode' },
              { condition: '$statusCode == 200', context: '$statusCode' },
            ],
            onSuccess: ['$components.successActions.finish'],
            onFailure: ['$components.failureActions.giveUp'],
          },
        ],
      },
    ],
  };
  const result = validateArazzo(doc);
  assert.deepEqual({ ok: result.ok, errors: result.errors }, { ok: true, errors: [] });
  const compiled = compileArazzo(doc);
  const main = compiled.workflows.main!;
  const second = compiled.workflows.second!;
  assert.equal(main.steps[0]!.target.kind, 'workflow');
  assert.equal(main.steps[0]!.target.ref, 'second');
  assert.equal(main.steps[0]!.parameters.length, 2);
  assert.equal(main.steps[0]!.onSuccess![0]!.type, 'end');
  // Workflow parameters merge with step overrides by (location, name).
  assert.deepEqual(second.steps[0]!.parameters, [{ name: 'shared', location: 'header', value: 'override' }]);
  assert.deepEqual(second.steps[1]!.parameters, [{ name: 'shared', location: 'header', value: 'yes' }]);
  assert.equal(compiled.sourceDescriptions[0]!.type, 'arazzo');
  assert.equal(main.inputs !== null, true);
  assert.equal(main.summary, 'Main');
});

test('runtime expressions resolve inputs, responses, steps, workflows and refuse invalid paths', () => {
  const context = ctx();
  assert.equal(evaluateArazzoExpression('$statusCode', context), 200);
  assert.deepEqual(evaluateArazzoExpression('$response.body', context), context.response.body);
  assert.equal(evaluateArazzoExpression('$response.body#/id', context), 'p-1');
  assert.equal(evaluateArazzoExpression('$response.body#/items/0/name', context), 'a/b');
  assert.equal(evaluateArazzoExpression('$response.body#/items/1/name', context), 'c~d');
  assert.equal(evaluateArazzoExpression('$response.body#/nested/list/1', context), 20);
  assert.equal(evaluateArazzoExpression('$response.header.content-type', context), 'application/json');
  assert.equal(evaluateArazzoExpression('$response.header.X-TRACE', context), 't-1');
  assert.equal(evaluateArazzoExpression('$inputs', context), context.inputs);
  assert.equal(evaluateArazzoExpression('$inputs.name', context), 'Rex');
  assert.equal(evaluateArazzoExpression('$inputs.tags[1]', context), 'b');
  assert.equal(evaluateArazzoExpression('$steps.create.outputs', context), context.steps.create!.outputs);
  assert.equal(evaluateArazzoExpression('$steps.create.outputs.id', context), 'p-1');
  assert.equal(evaluateArazzoExpression('$steps.create.outputs.deep.flag', context), true);
  assert.equal(evaluateArazzoExpression('$workflows.main.inputs.name', context), 'Rex');
  assert.equal(evaluateArazzoExpression('$workflows.other.inputs', context), context.workflows.other!.inputs);

  // JSON pointer escapes and escapes in keys.
  const escaped = ctx({
    response: { headers: {}, body: { 'a/b': { 'c~d': 7 } } },
  });
  assert.equal(evaluateArazzoExpression('$response.body#/a~1b/c~0d', escaped), 7);

  const expressionError = (expression: string, custom: ArazzoExpressionContext = context): void => {
    assert.throws(() => evaluateArazzoExpression(expression, custom), isCode(WORKFLOW_ERRORS.ARAZZO_EXPRESSION));
  };
  expressionError('$response.body#/missing');
  expressionError('$response.body#/nested/list/9');
  expressionError('$response.body#/nested/ok/deeper');
  expressionError('$response.body#no-slash');
  assert.deepEqual(evaluateArazzoExpression('$response.body#', context), context.response.body);
  expressionError('$response.header.');
  expressionError('$response.header.missing');
  expressionError('$inputs..name');
  expressionError('$inputs.missing');
  expressionError('$inputs.tags[9]');
  expressionError('$inputs.name.deeper');
  expressionError('$steps.nope.outputs.id');
  expressionError('$steps.create.bad');
  expressionError('$workflows.nope.inputs');
  expressionError('$workflows.main.bad');
  expressionError('$unknown');
  // Non-string roots that are not objects fail path reads instead of leaking.
  const primitive = ctx({ inputs: 'text' as never });
  expressionError('$inputs.name', primitive);
  const arrayRoot = ctx({ inputs: [] as never });
  expressionError('$inputs.name', arrayRoot);
});

test('success criteria evaluate simple expressions, logical operators and regex criteria', () => {
  const context = ctx();
  const check = (condition: string, expected: boolean, extra: Record<string, unknown> = {}): void => {
    assert.equal(evaluateArazzoCriterion({ condition, type: 'simple', context: null }, context), expected, condition);
    void extra;
  };
  check('$statusCode == 200', true);
  check('$statusCode == 201', false);
  check("$statusCode != '200'", true);
  check('$statusCode < 300', true);
  check('$statusCode <= 200', true);
  check('$statusCode > 200', false);
  check('$statusCode >= 200', true);
  check("$response.header.content-type contains 'json'", true);
  check("$inputs.tags contains 'b'", true);
  check("$inputs.tags contains 'z'", false);
  check("$inputs.count contains '2'", false);
  check('1 < 2 && 2 >= 2', true);
  check('1 > 2 || false', false);
  check('!false', true);
  check('!(1 == 2)', true);
  check('(($statusCode == 200) && (true)) || false', true);
  check('true', true);
  check('false', false);
  check('null', false);
  check("'text'", true);
  check('-2.5 < -1', true);
  assert.equal(evaluateArazzoCriterion(
    { condition: '^p-[0-9]+$', type: 'regex', context: '$response.body#/id' }, context,
  ), true);
  assert.equal(evaluateArazzoCriterion(
    { condition: '200', type: 'regex', context: '$statusCode' }, context,
  ), true);
  assert.equal(evaluateArazzoCriterion(
    { condition: '^x$', type: 'regex', context: '$response.body#/id' }, context,
  ), false);

  const criterionError = (condition: string): void => {
    assert.throws(
      () => evaluateArazzoCriterion({ condition, type: 'simple', context: null }, context),
      isCode(WORKFLOW_ERRORS.ARAZZO_CRITERION),
    );
  };
  criterionError("'unterminated");
  criterionError('1 @ 2');
  criterionError('$statusCode ==');
  criterionError('true false');
  criterionError('(1 == 1');
  criterionError('(1 == 1 2');
  criterionError('foo');
  criterionError('equals = 1');
});

test('runArazzo executes a two-step workflow over real HTTP and records an audit trace', async () => {
  await withServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/pets?name=Rex') {
      const parsed = JSON.parse(body) as { name: string };
      res.writeHead(201, { 'content-type': 'application/json', 'x-trace': 't-1' });
      res.end(JSON.stringify({ id: 'p-42', name: parsed.name }));
      return;
    }
    if (req.method === 'GET' && req.url === '/pets/p-42') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-trace': 't-2' });
      res.end(JSON.stringify({ id: 'p-42', name: 'Rex' }));
      return;
    }
    res.writeHead(500).end();
  }, async (base) => {
    const compiled = compileArazzo(baseDoc());
    const audit = createWorkflowAudit();
    const result = await runArazzo(compiled, 'main', { name: 'Rex' }, {
      transport: httpTransport(base), runId: 'run-1', audit,
    });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.output, { petId: 'p-42', petName: 'Rex' });
    assert.equal(result.steps, 2);
    assert.equal(result.fault, null);
    assert.equal(result.auditDigest, audit.head().digest);
    assert.equal(result.state.transitions, 2);
    assert.equal(result.state.steps.create!.statusCode, 201);
    assert.deepEqual(result.state.steps.create!.outputs.tags, ['p-42', { status: 201 }]);
    assert.equal(result.state.steps.fetch!.outputs.trace, 't-2');
    assert.equal((result.state.attempts as Record<string, number>).create, undefined);
    assert.equal(Object.isFrozen(result), true);
    const trace = audit.trace('run-1');
    assert.equal(trace.status, 'completed');
    assert.equal(trace.startedSeq, 1);
    assert.equal(trace.endedSeq, audit.head().seq);
    assert.equal(trace.spans.filter((span) => span.status === 'completed').length, 2);
    assert.equal(audit.verify().ok, true);
  });
});

test('failure actions route with goto, retry, end and workflow-level defaults', async () => {
  let flakyCalls = 0;
  let alwaysCalls = 0;
  await withServer((req, res, body) => {
    void body;
    if (req.url === '/flaky') {
      flakyCalls += 1;
      if (flakyCalls < 3) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ retry: flakyCalls }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/always503') {
      alwaysCalls += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ busy: true }));
      return;
    }
    if (req.url === '/missing') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'gone' }));
      return;
    }
    if (req.url === '/recover' && req.method === 'POST') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/pets' && req.method === 'POST') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'p-1', name: JSON.parse(body).name }));
      return;
    }
    res.writeHead(500).end();
  }, async (base) => {
    const transport = httpTransport(base);
    const workflowDoc = (workflow: Record<string, unknown>): Record<string, unknown> => ({
      arazzo: '1.0.1',
      info: { title: 'Flow', version: '1' },
      sourceDescriptions: [{ name: 's', url: 'https://example.test/spec' }],
      workflows: [workflow],
    });

    // 1) retry then explicit goto to recovery (404 -> recover).
    const recoverDoc = workflowDoc({
      workflowId: 'recover',
      steps: [
        {
          stepId: 'callMissing',
          operationId: 'missing',
          successCriteria: [{ condition: '$statusCode == 200' }],
          onFailure: [{ name: 'goRecover', type: 'goto', stepId: 'recoverStep', criteria: [{ condition: '$statusCode == 404' }] }],
        },
        { stepId: 'recoverStep', operationId: 'recover', onSuccess: [{ name: 'done', type: 'end' }] },
      ],
      outputs: { recovered: true },
    });
    const audit = createWorkflowAudit();
    const recovered = await runArazzo(compileArazzo(recoverDoc), 'recover', {}, {
      transport, runId: 'run-recover', audit,
    });
    assert.equal(recovered.status, 'completed');
    assert.deepEqual(recovered.output, { recovered: true });
    assert.equal(recovered.state.steps.callMissing, undefined);
    assert.equal(recovered.state.steps.recoverStep!.statusCode, 204);
    assert.equal(audit.trace('run-recover').status, 'completed');
    assert.equal(audit.trace('run-recover').spans.length, 2);

    // 2) retry workflow over a 503 endpoint: retry twice, then terminal failure when exhausted.
    const alwaysDoc = (retryLimit: number): Record<string, unknown> => workflowDoc({
      workflowId: 'always',
      steps: [{
        stepId: 'busy',
        operationId: 'always503',
        onFailure: [{ name: 'retry', type: 'retry', retryLimit, criteria: [{ condition: '$statusCode == 503' }] }],
      }],
    });
    const exhaustedAudit = createWorkflowAudit();
    const exhausted = await runArazzo(compileArazzo(alwaysDoc(1)), 'always', {}, {
      transport, runId: 'run-always', audit: exhaustedAudit,
    });
    assert.equal(exhausted.status, 'failed');
    assert.equal(exhausted.fault!.code, WORKFLOW_ERRORS.ARAZZO_FAILED);
    assert.equal(exhausted.fault!.statusCode, 503);
    assert.equal(exhausted.state.attempts['always/busy'], 2);
    assert.equal(exhausted.state.retries['always/busy'], 1);
    assert.equal(exhaustedAudit.trace('run-always').retries, 1);
    assert.equal(exhaustedAudit.trace('run-always').status, 'failed');

    // Retry succeeds on the third attempt (two retries allowed).
    flakyCalls = 0;
    const flakyDoc = workflowDoc({
      workflowId: 'flaky',
      steps: [{
        stepId: 'flaky',
        operationId: 'flaky',
        successCriteria: [{ condition: '$statusCode == 200' }],
        onFailure: [{ name: 'retry', type: 'retry', retryAfter: 0.25, retryLimit: 2 }],
        outputs: { ok: '$response.body#/ok' },
      }],
      outputs: { ok: '$steps.flaky.outputs.ok' },
    });
    const flakyAudit = createWorkflowAudit();
    const flaky = await runArazzo(compileArazzo(flakyDoc), 'flaky', {}, {
      transport, runId: 'run-flaky', audit: flakyAudit,
    });
    assert.equal(flaky.status, 'completed');
    assert.deepEqual(flaky.output, { ok: true });
    assert.equal(flaky.state.attempts['flaky/flaky'], 3);
    assert.equal(flaky.state.retries['flaky/flaky'], 2);
    assert.equal(flakyAudit.trace('run-flaky').retries, 2);
    // Default retry limit is 1 when omitted.
    alwaysCalls = 0;
    const defaultLimit = await runArazzo(compileArazzo(workflowDoc({
      workflowId: 'default',
      steps: [{ stepId: 'busy', operationId: 'always503', onFailure: [{ name: 'retry', type: 'retry' }] }],
    })), 'default', {}, { transport });
    assert.equal(defaultLimit.status, 'failed');
    assert.equal(alwaysCalls, 2);

    // 3) failure end action ends the workflow as failed.
    const endDoc = workflowDoc({
      workflowId: 'end',
      steps: [{ stepId: 'stop', operationId: 'missing', onFailure: [{ name: 'stop', type: 'end' }] }],
    });
    const ended = await runArazzo(compileArazzo(endDoc), 'end', {}, { transport, runId: 'run-end' });
    assert.equal(ended.status, 'failed');
    assert.equal(ended.fault!.code, WORKFLOW_ERRORS.ARAZZO_FAILED);
    assert.equal(ended.fault!.stepId, 'stop');

    // 4) no matching failure action fails the run without output.
    const noneDoc = workflowDoc({
      workflowId: 'none',
      steps: [{ stepId: 'stop', operationId: 'missing' }],
    });
    const failed = await runArazzo(compileArazzo(noneDoc), 'none', {}, { transport });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.output, null);

    // 5) workflow-level failureActions apply when the step omits onFailure.
    alwaysCalls = 0;
    const inherited = workflowDoc({
      workflowId: 'inherits',
      failureActions: [{ name: 'retry', type: 'retry', retryLimit: 1 }],
      steps: [{ stepId: 'busy', operationId: 'always503' }],
    });
    const inheritedRun = await runArazzo(compileArazzo(inherited), 'inherits', {}, { transport });
    assert.equal(inheritedRun.status, 'failed');
    assert.equal(alwaysCalls, 2);

    // 6) workflow-level successActions end the workflow after the first step.
    const successDefault = workflowDoc({
      workflowId: 'end-early',
      successActions: [{ name: 'done', type: 'end' }],
      steps: [
        {
          stepId: 'create', operationId: 'createPet', requestBody: { payload: { name: 'Rex' } },
          outputs: { id: '$response.body#/id' },
        },
        { stepId: 'never', operationId: 'confirmPet', parameters: [{ name: 'id', in: 'path', value: 'x' }] },
      ],
      outputs: { id: '$steps.create.outputs.id' },
    });
    const early = await runArazzo(compileArazzo(successDefault), 'end-early', {}, { transport });
    assert.equal(early.status, 'completed');
    assert.equal(early.state.transitions, 1);
    assert.equal(early.state.steps.never, undefined);
    assert.deepEqual(early.output, { id: 'p-1' });
  });
});

test('successful goto jumps within and across workflows and explicit end stops early', async () => {
  await withServer((req, res) => {
    if (req.url === '/pets' && req.method === 'POST') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'p-1' }));
      return;
    }
    if (req.url === '/second/a' || req.url === '/second/b') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url }));
      return;
    }
    res.writeHead(404).end();
  }, async (base) => {
    const transport = httpTransport(base);
    const doc = {
      arazzo: '1.0.1',
      info: { title: 'Jumps', version: '1' },
      sourceDescriptions: [{ name: 's', url: 'https://example.test/spec' }],
      workflows: [
        {
          workflowId: 'skip',
          steps: [
            { stepId: 'first', operationId: 'createPet', requestBody: { payload: { name: 'Rex' } }, onSuccess: [{ name: 'skip', type: 'goto', stepId: 'third' }] },
            { stepId: 'second', operationId: 'secondA' },
            { stepId: 'third', operationId: 'secondB', outputs: { path: '$response.body#/path' } },
          ],
          outputs: { path: '$steps.third.outputs.path' },
        },
        {
          workflowId: 'jumpDefault',
          steps: [{ stepId: 'go', operationId: 'createPet', requestBody: { payload: {} }, onSuccess: [{ name: 'go', type: 'goto', workflowId: 'second' }] }],
        },
        {
          workflowId: 'jumpStep',
          steps: [{ stepId: 'go', operationId: 'createPet', requestBody: { payload: {} }, onSuccess: [{ name: 'go', type: 'goto', workflowId: 'onlyB', stepId: 'b' }] }],
        },
        {
          workflowId: 'onlyB',
          steps: [{ stepId: 'b', operationId: 'secondB', outputs: { path: '$response.body#/path' } }],
          outputs: { path: '$steps.b.outputs.path' },
        },
        {
          workflowId: 'second',
          steps: [
            { stepId: 'a', operationId: 'secondA', outputs: { path: '$response.body#/path' } },
            { stepId: 'b', operationId: 'secondB', outputs: { path: '$response.body#/path' } },
          ],
          outputs: { path: '$steps.b.outputs.path', seenA: '$steps.a.outputs.path' },
        },
        {
          workflowId: 'early',
          steps: [{
            stepId: 'only', operationId: 'createPet', requestBody: { payload: {} },
            onSuccess: [{ name: 'stop', type: 'end' }],
            outputs: { id: '$response.body#/id', tags: ['$response.body#/id', { status: '$statusCode' }] },
          }],
          outputs: { id: '$steps.only.outputs.id' },
        },
      ],
    };
    const compiled = compileArazzo(doc);
    const skipped = await runArazzo(compiled, 'skip', {}, { transport });
    assert.equal(skipped.status, 'completed');
    assert.deepEqual(skipped.output, { path: '/second/b' });
    assert.equal(skipped.state.transitions, 2);
    const defaultJump = await runArazzo(compiled, 'jumpDefault', {}, { transport });
    assert.equal(defaultJump.status, 'completed');
    assert.equal(defaultJump.state.workflowId, 'second');
    assert.deepEqual(defaultJump.output, { path: '/second/b', seenA: '/second/a' });
    assert.equal(defaultJump.state.steps.a!.outputs.path, '/second/a');
    const stepJump = await runArazzo(compiled, 'jumpStep', {}, { transport });
    assert.equal(stepJump.status, 'completed');
    assert.equal(stepJump.state.workflowId, 'onlyB');
    assert.equal(stepJump.state.steps.a, undefined);
    assert.deepEqual(stepJump.output, { path: '/second/b' });
    const early = await runArazzo(compiled, 'early', {}, { transport });
    assert.equal(early.status, 'completed');
    assert.deepEqual(early.output, { id: 'p-1' });
    assert.equal(early.state.transitions, 1);
  });
});

test('stepArazzo enforces state shape and converts transport, response and expression faults', async () => {
  const compiled = compileArazzo(baseDoc());
  await assert.rejects(
    stepArazzo(compiled, initialArazzoState(compiled, 'main', { name: 'Rex' }), { transport: 'nope' as never }),
    isCode(WORKFLOW_ERRORS.ARAZZO_TRANSPORT),
  );
  assert.throws(() => initialArazzoState(compiled, 'ghost', {}), isCode(WORKFLOW_ERRORS.ARAZZO_INVALID));
  assert.throws(() => initialArazzoState(compiled, 'main', 'nope'), isCode(WORKFLOW_ERRORS.ARAZZO_INVALID));
  const initial = initialArazzoState(compiled, 'main');
  assert.deepEqual(initial.inputs, {});
  await assert.rejects(
    stepArazzo(compiled, { ...initial, workflowId: 'ghost' }, { transport: async () => ({ status: 200 }) }),
    isCode(WORKFLOW_ERRORS.ARAZZO_INVALID),
  );
  await assert.rejects(
    stepArazzo(compiled, { ...initial, stepIndex: 99 }, { transport: async () => ({ status: 200 }) }),
    isCode(WORKFLOW_ERRORS.ARAZZO_INVALID),
  );
  const terminal = { ...initial, status: 'completed' as const };
  assert.equal(await stepArazzo(compiled, terminal, { transport: async () => ({ status: 200 }) }), terminal);

  // Direct step call defaults runId and accepts an audit sink without a run wrapper.
  const stepAudit = createWorkflowAudit();
  const stepped = await stepArazzo(compiled, initialArazzoState(compiled, 'main', { name: 'Rex' }), {
    transport: async () => ({ status: 201, headers: { 'x-trace': 't-9' }, body: { id: 'p-1', name: 'Rex' } }),
    audit: stepAudit,
  });
  assert.equal(stepped.stepIndex, 1);
  assert.equal(stepped.steps.create!.outputs.id, 'p-1');
  assert.equal(stepAudit.trace('arazzo-run').spans.length, 1);

  const errorDoc = (workflow: Record<string, unknown>): ReturnType<typeof compileArazzo> => compileArazzo({
    arazzo: '1.0.1',
    info: { title: 'Errors', version: '1' },
    sourceDescriptions: [{ name: 's', url: 'https://example.test/spec' }],
    workflows: [workflow],
  });

  // Transport throws (Error and non-Error), and malformed responses are named faults.
  for (const transport of [
    async (): Promise<ArazzoTransportResponse> => { throw new Error('socket down'); },
    async (): Promise<ArazzoTransportResponse> => { throw 'raw-string'; },
    async (): Promise<ArazzoTransportResponse> => null as never,
    async (): Promise<ArazzoTransportResponse> => ({ status: 600 }),
    async (): Promise<ArazzoTransportResponse> => ({ status: 200, headers: 'bad' as never }),
    async (): Promise<ArazzoTransportResponse> => ({ status: 200, headers: { a: 1 as never } }),
  ] as ArazzoTransport[]) {
    const audit = createWorkflowAudit();
    const result = await runArazzo(errorDoc({
      workflowId: 'w',
      steps: [{ stepId: 's', operationId: 'missing' }],
    }), 'w', {}, { transport, runId: 'run-err', audit });
    assert.equal(result.status, 'failed');
    assert.equal(result.fault!.code, WORKFLOW_ERRORS.ARAZZO_TRANSPORT);
    assert.equal(result.fault!.statusCode, null);
    assert.equal(audit.trace('run-err').status, 'failed');
  }
  const rawFault = await runArazzo(errorDoc({
    workflowId: 'w', steps: [{ stepId: 's', operationId: 'missing' }],
  }), 'w', {}, { transport: async () => { throw 'raw-string'; } });
  assert.equal(rawFault.fault!.message, 'raw-string');

  // Parameter expression failure happens before the transport is called.
  let calls = 0;
  const paramFault = await runArazzo(errorDoc({
    workflowId: 'w',
    steps: [{ stepId: 's', operationId: 'missing', parameters: [{ name: 'q', in: 'query', value: '$inputs.missing' }] }],
  }), 'w', {}, { transport: async () => { calls += 1; return { status: 200 }; } });
  assert.equal(paramFault.status, 'failed');
  assert.equal(paramFault.fault!.code, WORKFLOW_ERRORS.ARAZZO_EXPRESSION);
  assert.equal(calls, 0);

  // Criteria expression failure keeps the observed status code on the fault.
  const criterionFault = await runArazzo(errorDoc({
    workflowId: 'w',
    steps: [{ stepId: 's', operationId: 'missing', successCriteria: [{ condition: '$steps.ghost.outputs.id == 1' }] }],
  }), 'w', {}, { transport: async () => ({ status: 200, body: {} }) });
  assert.equal(criterionFault.status, 'failed');
  assert.equal(criterionFault.fault!.code, WORKFLOW_ERRORS.ARAZZO_EXPRESSION);
  assert.equal(criterionFault.fault!.statusCode, 200);

  // Action criteria failure is also a named fault.
  const actionFault = await runArazzo(errorDoc({
    workflowId: 'w',
    steps: [{
      stepId: 's', operationId: 'missing',
      onFailure: [{ name: 'go', type: 'end', criteria: [{ condition: '$inputs.missing == 1' }] }],
    }],
  }), 'w', {}, { transport: async () => ({ status: 404, body: {} }) });
  assert.equal(actionFault.status, 'failed');
  assert.equal(actionFault.fault!.code, WORKFLOW_ERRORS.ARAZZO_EXPRESSION);

  // Output projection failure on a successful response is a named fault.
  const outputFault = await runArazzo(errorDoc({
    workflowId: 'w',
    steps: [{ stepId: 's', operationId: 'missing', outputs: { x: '$response.body#/missing' } }],
  }), 'w', {}, { transport: async () => ({ status: 200, body: {} }) });
  assert.equal(outputFault.status, 'failed');
  assert.equal(outputFault.fault!.code, WORKFLOW_ERRORS.ARAZZO_EXPRESSION);

  // Default success criteria accept 2xx and reject 3xx.
  const thirdRedirect = await runArazzo(errorDoc({
    workflowId: 'w', steps: [{ stepId: 's', operationId: 'missing' }],
  }), 'w', {}, { transport: async () => ({ status: 302, body: null }) });
  assert.equal(thirdRedirect.status, 'failed');
  assert.equal(thirdRedirect.fault!.code, WORKFLOW_ERRORS.ARAZZO_FAILED);
});

test('runArazzo enforces the step budget and default run options', async () => {
  const compiled = compileArazzo({
    arazzo: '1.0.1',
    info: { title: 'Loop', version: '1' },
    sourceDescriptions: [{ name: 's', url: 'https://example.test/spec' }],
    workflows: [{
      workflowId: 'loop',
      steps: [{
        stepId: 'spin',
        operationId: 'createPet',
        onSuccess: [{ name: 'again', type: 'goto', stepId: 'spin' }],
      }],
    }],
  });
  const audit = createWorkflowAudit();
  const counted = await runArazzo(compiled, 'loop', {}, {
    transport: async () => ({ status: 200 }),
    runId: 'run-loop',
    maxSteps: 3,
    audit,
  });
  assert.equal(counted.status, 'failed');
  assert.equal(counted.steps, 3);
  assert.equal(counted.fault!.code, WORKFLOW_ERRORS.ARAZZO_LIMIT);
  assert.equal(audit.trace('run-loop').status, 'failed');
  assert.equal(audit.verify().ok, true);
  await assert.rejects(
    runArazzo(compiled, 'loop', {}, { transport: async () => ({ status: 200 }), maxSteps: 0 }),
    isCode(WORKFLOW_ERRORS.ARAZZO_INVALID),
  );
  await assert.rejects(
    runArazzo(compiled, 'loop', {}, { transport: async () => ({ status: 200 }), maxSteps: 1.5 }),
    isCode(WORKFLOW_ERRORS.ARAZZO_INVALID),
  );
  // Without an audit sink the digest is null and the default runId is used.
  const defaultAudit = createWorkflowAudit();
  const unbounded = await runArazzo(compiled, 'loop', {}, {
    transport: async () => ({ status: 200 }),
    maxSteps: 2,
    audit: defaultAudit,
  });
  assert.equal(unbounded.auditDigest, defaultAudit.head().digest);
  assert.equal(defaultAudit.trace('arazzo-run').status, 'failed');
  const noAudit = await runArazzo(compiled, 'loop', {}, {
    transport: async () => ({ status: 200 }),
    maxSteps: 2,
  });
  assert.equal(noAudit.auditDigest, null);
  assert.equal(noAudit.fault!.code, WORKFLOW_ERRORS.ARAZZO_LIMIT);
});
