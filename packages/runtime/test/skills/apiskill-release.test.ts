import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, ApiSkillError, ingestApiSkill, composeSkill, validateSkill,
  API_SKILL_ENVIRONMENTS, resolveTarget,
  API_SKILL_EVALUATION_SCHEMA, API_SKILL_RELEASE_SCHEMA, API_SKILL_EVALUATION_TRANSPORT, ReleaseError,
  evaluateSkill, evaluationIsCurrent, releaseManifest, buildReleaseChangeSet,
  API_SKILL_FACT_SCHEMA, API_SKILL_FACT_KINDS, evaluatedFact, releaseRequestedFact, releaseApprovedFact,
  validateApiSkillFact, reduceApiSkillFacts, hash,
} from '../../dist/skills/index.js';

type ProxyRequest = {
  stepId: string;
  url?: string;
  body?: Record<string, unknown>;
};
type ProxyInvoke = (request: ProxyRequest) => Promise<unknown>;

type MutableStep = {
  stepId: unknown;
  operationId: unknown;
  method: unknown;
  status: unknown;
  via: unknown;
};
type MutablePayload = {
  changeSetId: unknown;
  skillDigest: unknown;
  catalogDigest: unknown;
  evaluationDigest: unknown;
  pass: unknown;
  environment: unknown;
  transport: unknown;
  proxyAllowed: unknown;
  steps: Array<MutableStep | null> | null;
  [key: string]: unknown;
};
type MutableFact = {
  kind: unknown;
  runId: unknown;
  taskPath: unknown;
  idemKey: unknown;
  payload: MutablePayload;
};

const errorOf = (code: string, type: unknown = ApiSkillError) => (err: unknown) =>
  err instanceof (type as new (...args: never[]) => object) && (err as { code?: unknown }).code === code;

const OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'Orders API' },
  servers: [{ url: 'https://sandbox.api.example.com', description: 'sandbox' }],
  paths: {
    '/orders': {
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        requestBody: {
          content: {
            'application/json': {
              schema: { type: 'object' },
              example: { item: 'x' },
            },
          },
        },
        responses: {
          201: {
            description: 'created',
            content: {
              'application/json': {
                schema: { type: 'object', properties: { id: { type: 'string' } } },
                example: { id: 'ord-1' },
              },
            },
          },
        },
      },
    },
    '/orders/{orderId}': {
      get: {
        operationId: 'getOrder',
        summary: 'Get an order',
        parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description: 'ok',
            content: {
              'application/json': {
                schema: { type: 'object', properties: { id: { type: 'string' } } },
                example: { id: 'ord-1' },
              },
            },
          },
        },
      },
    },
  },
};

const CATALOG = ingestApiSkill({ openapi: [OPENAPI], overrides: { prod: 'https://api.example.com/' } });

const SKILL = {
  schema: API_SKILL_SCHEMA,
  name: 'order-flow',
  version: '1.0.0',
  task: 'create an order then read it',
  inputs: { item: 'widget' },
  steps: [
    {
      stepId: 'create',
      operationId: 'createOrder',
      method: 'POST',
      path: '/orders',
      inputs: { path: {}, query: {}, body: { item: '{{input.item}}' } },
      extract: { outputs: { id: 'body.id' } },
      successCriteria: [{ condition: 'status-in', status: [201] }],
      onSuccess: [],
      onFailure: [],
    },
    {
      stepId: 'read',
      operationId: 'getOrder',
      method: 'GET',
      path: '/orders/{orderId}',
      inputs: { path: { orderId: '{{steps.create.outputs.id}}' }, query: {}, body: {} },
      extract: { outputs: { id: 'body.id' } },
      onSuccess: [],
      onFailure: [],
    },
  ],
};

const PING_CATALOG = {
  operations: [{ operationId: 'ping', method: 'GET', pathTemplate: '/ping', summary: 'Ping' }],
  environments: {
    'non-prod': { baseUrl: 'http://127.0.0.1:8080/v1/' },
    prod: { baseUrl: 'https://api.example.com' },
  },
};

const PING_SKILL = {
  schema: API_SKILL_SCHEMA,
  inputs: {},
  steps: [{
    stepId: 'ping',
    operationId: 'ping',
    method: 'GET',
    path: '/ping',
    inputs: {},
    extract: { outputs: {} },
    successCriteria: [],
    onSuccess: [],
    onFailure: [],
  }],
};

function proxyOf(invoke: ProxyInvoke, transport = 'staff-proxy') {
  return { transport, invoke };
}

function okProxy(requests: ProxyRequest[] = []) {
  return proxyOf(async (request: ProxyRequest) => {
    requests.push(request);
    return {
      status: request.stepId === 'create' ? 201 : 200,
      body: { id: 'ord-1' },
      via: 'staff-proxy', exchangeId: 'ex_test',
    };
  });
}

const evaluateOk = () => evaluateSkill({ skill: SKILL, catalog: CATALOG, inputs: { item: 'widget' }, proxy: okProxy() });

const clone = <T>(value: T): T => structuredClone(value);

test('ENVIRONMENT resolves targets per environment without cross-environment fallback', () => {
  assert.deepEqual(API_SKILL_ENVIRONMENTS, ['non-prod', 'prod']);
  const nonProd = resolveTarget(CATALOG, 'createOrder', 'non-prod', {
    query: { b: 2, a: 'x y', skip: undefined, nil: null, flag: true },
  });
  assert.equal(nonProd.operationId, 'createOrder');
  assert.equal(nonProd.method, 'POST');
  assert.equal(nonProd.environment, 'non-prod');
  assert.equal(nonProd.baseUrl, 'https://sandbox.api.example.com');
  assert.equal(nonProd.path, '/orders');
  assert.equal(nonProd.pathTemplate, '/orders');
  assert.equal(nonProd.url, 'https://sandbox.api.example.com/orders?a=x%20y&b=2&flag=true');
  assert.equal(nonProd.host, 'sandbox.api.example.com');
  assert.equal(nonProd.port, 443);
  assert.equal(nonProd.hostKey, 'sandbox.api.example.com:443');
  assert.ok(Object.isFrozen(nonProd));

  const getOrder = CATALOG.operations.find((operation) => operation.operationId === 'getOrder');
  const prod = resolveTarget(CATALOG, getOrder, 'prod', { path: { orderId: 42 } });
  assert.equal(prod.environment, 'prod');
  assert.equal(prod.method, 'GET');
  assert.equal(prod.path, '/orders/42');
  assert.equal(prod.pathTemplate, '/orders/{orderId}');
  assert.equal(prod.url, 'https://api.example.com/orders/42');
  assert.equal(prod.host, 'api.example.com');
  assert.equal(prod.port, 443);
  assert.equal(prod.hostKey, 'api.example.com:443');

  const encoded = resolveTarget(PING_CATALOG, 'ping', 'non-prod', { path: {} });
  assert.equal(encoded.url, 'http://127.0.0.1:8080/v1/ping');
  assert.equal(encoded.port, 8080);
  assert.equal(encoded.hostKey, '127.0.0.1:8080');
  const defaultPort = resolveTarget({
    ...PING_CATALOG,
    environments: { 'non-prod': { baseUrl: 'http://example.test' } },
  }, 'ping', 'non-prod');
  assert.equal(defaultPort.port, 80);
  assert.equal(defaultPort.hostKey, 'example.test:80');

  const encodedParam = resolveTarget({
    operations: [{ operationId: 'item', method: 'GET', pathTemplate: '/items/{id}' }],
    environments: { 'non-prod': { baseUrl: 'https://api.example.com' } },
  }, 'item', 'non-prod', { path: { id: 'a b' } });
  assert.equal(encodedParam.path, '/items/a%20b');

  assert.throws(() => resolveTarget(null, 'ping'), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveTarget(CATALOG, null), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveTarget(CATALOG, ''), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveTarget(CATALOG, 'nope'), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveTarget(CATALOG, 'createOrder', 'stage'), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveTarget(CATALOG, 'createOrder', 'non-prod', null), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveTarget(CATALOG, 'createOrder', 'non-prod', { path: 'x' }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveTarget(CATALOG, 'createOrder', 'non-prod', { query: 'x' }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveTarget(CATALOG, 'createOrder', 'non-prod', { query: { q: [] } }),
    errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveTarget(CATALOG, 'getOrder', 'non-prod', { path: {} }),
    errorOf(API_SKILL_ERRORS.PATH_PARAM));
  assert.throws(() => resolveTarget(CATALOG, 'getOrder', 'non-prod', { path: { orderId: '' } }),
    errorOf(API_SKILL_ERRORS.PATH_PARAM));

  const noEnvironments = { operations: PING_CATALOG.operations };
  assert.throws(() => resolveTarget(noEnvironments, 'ping'), errorOf(API_SKILL_ERRORS.ENV_UNAVAILABLE));
  assert.throws(() => resolveTarget({ operations: PING_CATALOG.operations, environments: { 'non-prod': null } }, 'ping'),
    errorOf(API_SKILL_ERRORS.ENV_UNAVAILABLE));
  assert.throws(() => resolveTarget({
    operations: PING_CATALOG.operations, environments: { 'non-prod': { baseUrl: 7 } },
  }, 'ping'), errorOf(API_SKILL_ERRORS.ENV_UNAVAILABLE));
  assert.throws(() => resolveTarget({
    operations: PING_CATALOG.operations, environments: { 'non-prod': { baseUrl: '' } },
  }, 'ping'), errorOf(API_SKILL_ERRORS.ENV_UNAVAILABLE));
  assert.throws(() => resolveTarget({
    operations: PING_CATALOG.operations, environments: { 'non-prod': { baseUrl: 'not a url' } },
  }, 'ping'), errorOf(API_SKILL_ERRORS.ENV_UNAVAILABLE));
  assert.throws(() => resolveTarget({
    operations: PING_CATALOG.operations, environments: { 'non-prod': { baseUrl: 'ftp://example.test' } },
  }, 'ping'), errorOf(API_SKILL_ERRORS.ENV_UNAVAILABLE));
  assert.throws(() => resolveTarget(CATALOG, 'createOrder', 'prod', { query: { q: {} } }),
    errorOf(API_SKILL_ERRORS.INPUT));

  const oddTemplates = {
    operations: [{ operationId: 'odd', method: 'GET', pathTemplate: '/x/{unclosed' }],
    environments: { 'non-prod': { baseUrl: 'https://api.example.com' } },
  };
  assert.equal(resolveTarget(oddTemplates, 'odd').path, '/x/{unclosed');
  const emptyBrace = {
    operations: [{ operationId: 'odd', method: 'GET', pathTemplate: '/x/{}/tail' }],
    environments: { 'non-prod': { baseUrl: 'https://api.example.com' } },
  };
  assert.equal(resolveTarget(emptyBrace, 'odd').path, '/x/{}/tail');
});

test('EVALUATION runs only through the staff proxy, binds outputs and hashes its evidence', async () => {
  const requests: ProxyRequest[] = [];
  const evaluation = await evaluateSkill({
    skill: SKILL, catalog: CATALOG, inputs: { item: 'widget' }, proxy: okProxy(requests),
  });
  assert.equal(evaluation.schema, API_SKILL_EVALUATION_SCHEMA);
  assert.equal(evaluation.pass, true);
  assert.equal(evaluation.environment, 'non-prod');
  assert.equal(evaluation.transport, API_SKILL_EVALUATION_TRANSPORT);
  assert.equal(evaluation.skillDigest, hash(SKILL));
  assert.equal(evaluation.catalogDigest, CATALOG.digest);
  assert.match(evaluation.digest, /^[0-9a-f]{64}$/);
  assert.equal(evaluation.trace.length, 2);
  assert.deepEqual(evaluation.trace.map((entry) => [entry.stepId, entry.status, entry.via, entry.allowed, entry.ok]),
    [['create', 201, 'staff-proxy', true, true], ['read', 200, 'staff-proxy', true, true]]);
  assert.equal(evaluation.trace[1]!.hostKey, 'sandbox.api.example.com:443');
  assert.equal(evaluation.trace[1]!.pathTemplate, '/orders/{orderId}');
  assert.deepEqual(evaluation.outputs, { create: { id: 'ord-1' }, read: { id: 'ord-1' } });
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.url, 'https://sandbox.api.example.com/orders');
  assert.deepEqual(requests[0]!.body, { item: 'widget' });
  assert.equal(requests[1]!.url, 'https://sandbox.api.example.com/orders/ord-1');

  assert.equal(evaluationIsCurrent(evaluation, SKILL, CATALOG), true);
  assert.equal(evaluationIsCurrent(null, SKILL, CATALOG), false);
  assert.equal(evaluationIsCurrent({ ...evaluation, transport: 'direct' }, SKILL, CATALOG), false);
  assert.equal(evaluationIsCurrent({ ...evaluation, digest: 7 }, SKILL, CATALOG), false);
  assert.equal(evaluationIsCurrent({ ...evaluation, trace: {} }, SKILL, CATALOG), false);
  assert.equal(evaluationIsCurrent({ ...evaluation, outputs: null }, SKILL, CATALOG), false);
  assert.equal(evaluationIsCurrent({ ...evaluation, skillDigest: 'a'.repeat(64) }, SKILL, CATALOG), false);
  assert.equal(evaluationIsCurrent({ ...evaluation, catalogDigest: 'a'.repeat(64) }, SKILL, CATALOG), false);
  assert.equal(evaluationIsCurrent({ ...evaluation, digest: 'a'.repeat(64) }, SKILL, CATALOG), false);
  assert.equal(evaluationIsCurrent(evaluation, { ...SKILL, name: 'changed' }, CATALOG), false);
  assert.equal(evaluationIsCurrent(evaluation, SKILL, { ...CATALOG, digest: 'b'.repeat(64) }), false);

  const ping = await evaluateSkill({
    skill: PING_SKILL,
    catalog: PING_CATALOG,
    proxy: proxyOf(async () => ({ status: 200, body: {}, via: 'staff-proxy', exchangeId: 'ex_test' })),
  });
  assert.equal(ping.pass, true);
  assert.equal(ping.catalogDigest, hash(PING_CATALOG));
  assert.deepEqual(ping.outputs, { ping: {} });

  await assert.rejects(evaluateSkill(), errorOf(API_SKILL_ERRORS.INPUT));
  await assert.rejects(evaluateSkill(null), errorOf(API_SKILL_ERRORS.INPUT));
  await assert.rejects(evaluateSkill({
    skill: SKILL, catalog: CATALOG, inputs: {}, proxy: okProxy(), environment: 'prod',
  }), errorOf(API_SKILL_ERRORS.ENVIRONMENT_NOT_EVALUABLE, ReleaseError));
  await assert.rejects(evaluateSkill({ skill: SKILL, catalog: CATALOG, inputs: {} }),
    errorOf(API_SKILL_ERRORS.EVALUATION_UNAVAILABLE, ReleaseError));
  await assert.rejects(evaluateSkill({
    skill: SKILL, catalog: CATALOG, inputs: {}, proxy: { transport: 'direct', invoke: async () => ({}) },
  }), errorOf(API_SKILL_ERRORS.EVALUATION_UNAVAILABLE, ReleaseError));
  await assert.rejects(evaluateSkill({
    skill: SKILL, catalog: CATALOG, inputs: {}, proxy: { transport: 'staff-proxy', invoke: 1 },
  }), errorOf(API_SKILL_ERRORS.EVALUATION_UNAVAILABLE, ReleaseError));
  await assert.rejects(evaluateSkill({
    skill: SKILL, catalog: CATALOG, inputs: 'x', proxy: okProxy(),
  }), errorOf(API_SKILL_ERRORS.INPUT));
  await assert.rejects(evaluateSkill({
    skill: { ...SKILL, steps: [{ ...SKILL.steps[0], successCriteria: [{ condition: 'header' }] }] },
    catalog: CATALOG,
    inputs: { item: 'widget' },
    proxy: okProxy(),
  }), errorOf(API_SKILL_ERRORS.INPUT));

  const nullResponse = await evaluateSkill({
    skill: SKILL, catalog: CATALOG, inputs: { item: 'w' }, proxy: proxyOf(async () => null),
  });
  assert.equal(nullResponse.pass, false);
  assert.equal(nullResponse.trace.length, 1);
  assert.deepEqual(
    [nullResponse.trace[0]!.status, nullResponse.trace[0]!.via, nullResponse.trace[0]!.allowed, nullResponse.trace[0]!.ok],
    [null, null, true, false],
  );

  const direct = await evaluateSkill({
    skill: SKILL,
    catalog: CATALOG,
    inputs: { item: 'w' },
    proxy: proxyOf(async () => ({ status: 201, body: { id: 'x' }, via: 'direct' })),
  });
  assert.equal(direct.pass, false);
  assert.equal(direct.trace[0]!.via, null);
  assert.equal(direct.trace[0]!.ok, false);

  const denied = await evaluateSkill({
    skill: SKILL,
    catalog: CATALOG,
    inputs: { item: 'w' },
    proxy: proxyOf(async () => ({ status: 201, body: { id: 'x' }, via: 'staff-proxy', exchangeId: 'ex_test', allowed: false })),
  });
  assert.equal(denied.pass, false);
  assert.equal(denied.trace[0]!.allowed, false);
  assert.equal(denied.trace[0]!.ok, false);

  const wrongStatus = await evaluateSkill({
    skill: SKILL,
    catalog: CATALOG,
    inputs: { item: 'w' },
    proxy: proxyOf(async () => ({ status: 500, body: {}, via: 'staff-proxy', exchangeId: 'ex_test' })),
  });
  assert.equal(wrongStatus.pass, false);
  assert.equal(wrongStatus.trace[0]!.ok, false);

  const nonNumeric = await evaluateSkill({
    skill: SKILL,
    catalog: CATALOG,
    inputs: { item: 'w' },
    proxy: proxyOf(async () => ({ status: '201', body: { id: 'x' }, via: 'staff-proxy', exchangeId: 'ex_test' })),
  });
  assert.equal(nonNumeric.trace[0]!.status, null);
  assert.equal(nonNumeric.pass, false);

  const missingOutput = await evaluateSkill({
    skill: SKILL,
    catalog: CATALOG,
    inputs: { item: 'w' },
    proxy: proxyOf(async () => ({ status: 201, body: {}, via: 'staff-proxy', exchangeId: 'ex_test' })),
  });
  assert.equal(missingOutput.pass, false);
  assert.equal(missingOutput.trace.length, 1);
  assert.deepEqual(missingOutput.outputs, {});

  const readFailure = await evaluateSkill({
    skill: SKILL,
    catalog: CATALOG,
    inputs: { item: 'w' },
    proxy: proxyOf(async (request) => (request.stepId === 'create'
      ? { status: 201, body: { id: 'ord-1' }, via: 'staff-proxy', exchangeId: 'ex_test' }
      : { status: 500, body: {}, via: 'staff-proxy', exchangeId: 'ex_test' })),
  });
  assert.equal(readFailure.pass, false);
  assert.equal(readFailure.trace.length, 2);
  assert.equal(readFailure.trace[1]!.ok, false);
  assert.deepEqual(readFailure.outputs, { create: { id: 'ord-1' } });
});

test('RELEASE change sets require a current non-prod staff-proxy evaluation and list prod operations', async () => {
  const evaluation = await evaluateOk();
  const baseOptions = {
    skill: SKILL, catalog: CATALOG, evaluation, requestedBy: 'alice', at: '2026-12-20T04:00:00Z',
  };
  const changeSet = buildReleaseChangeSet(baseOptions);
  assert.equal(changeSet.schema, API_SKILL_RELEASE_SCHEMA);
  assert.equal(changeSet.kind, 'api-skill-release');
  assert.match(changeSet.manifestDigest, /^[0-9a-f]{64}$/);
  assert.equal(changeSet.id, `cs_api_${changeSet.manifestDigest.slice(0, 12)}`);
  assert.equal(changeSet.skill.name, 'order-flow');
  assert.equal(changeSet.skill.version, '1.0.0');
  assert.equal(changeSet.skill.digest, hash(SKILL));
  assert.equal(changeSet.skill.stepCount, 2);
  assert.deepEqual(changeSet.skill.operations.map((operation) => [operation.stepId, operation.operationId,
    operation.method, operation.path]), [
    ['create', 'createOrder', 'POST', '/orders'],
    ['read', 'getOrder', 'GET', '/orders/{orderId}'],
  ]);
  assert.equal(changeSet.catalogDigest, CATALOG.digest);
  assert.deepEqual(changeSet.evaluation, {
    digest: evaluation.digest,
    pass: true,
    environment: 'non-prod',
    transport: 'staff-proxy',
    skillDigest: evaluation.skillDigest,
    catalogDigest: evaluation.catalogDigest,
    steps: [
      { stepId: 'create', operationId: 'createOrder', method: 'POST', status: 201, via: 'staff-proxy' },
      { stepId: 'read', operationId: 'getOrder', method: 'GET', status: 200, via: 'staff-proxy' },
    ],
  });
  assert.deepEqual(changeSet.networkWhitelist, [
    {
      environment: 'prod', permanent: true, host: 'api.example.com', port: 443,
      hostKey: 'api.example.com:443', method: 'GET', path: '/orders/{orderId}',
      urlTemplate: 'https://api.example.com/orders/{orderId}',
      operationId: 'getOrder', stepId: 'read', reason: 'release:order-flow@1.0.0 calls GET /orders/{orderId}',
    },
    {
      environment: 'prod', permanent: true, host: 'api.example.com', port: 443,
      hostKey: 'api.example.com:443', method: 'POST', path: '/orders',
      urlTemplate: 'https://api.example.com/orders',
      operationId: 'createOrder', stepId: 'create', reason: 'release:order-flow@1.0.0 calls POST /orders',
    },
  ]);
  assert.deepEqual(changeSet.evaluationNetwork, [
    {
      environment: 'non-prod', permanent: false, host: 'sandbox.api.example.com', port: 443,
      hostKey: 'sandbox.api.example.com:443', method: 'GET', path: '/orders/{orderId}',
      urlTemplate: 'https://sandbox.api.example.com/orders/{orderId}',
      operationId: 'getOrder', stepId: 'read', reason: 'evaluation:order-flow@1.0.0 calls GET /orders/{orderId}',
    },
    {
      environment: 'non-prod', permanent: false, host: 'sandbox.api.example.com', port: 443,
      hostKey: 'sandbox.api.example.com:443', method: 'POST', path: '/orders',
      urlTemplate: 'https://sandbox.api.example.com/orders',
      operationId: 'createOrder', stepId: 'create', reason: 'evaluation:order-flow@1.0.0 calls POST /orders',
    },
  ]);
  assert.equal(changeSet.requestedBy, 'alice');
  assert.equal(changeSet.at, '2026-12-20T04:00:00Z');
  assert.equal(changeSet.note, '');
  assert.ok(Object.isFrozen(changeSet));
  const manifest = releaseManifest(changeSet);
  assert.equal(hash(manifest), changeSet.manifestDigest);
  assert.deepEqual(buildReleaseChangeSet({ ...baseOptions, note: 'ticket-7' }).note, 'ticket-7');
  assert.deepEqual(buildReleaseChangeSet(baseOptions), changeSet);

  const unnamedSkill = { ...SKILL };
  delete (unnamedSkill as Record<string, unknown>).name;
  delete (unnamedSkill as Record<string, unknown>).version;
  const unnamedEvaluation = await evaluateSkill({
    skill: unnamedSkill, catalog: CATALOG, inputs: { item: 'w' }, proxy: okProxy(),
  });
  const unnamed = buildReleaseChangeSet({
    skill: unnamedSkill,
    catalog: CATALOG,
    evaluation: unnamedEvaluation,
    requestedBy: 'alice',
    at: '2026-12-20T04:00:00Z',
  });
  assert.equal(unnamed.skill.name, '');
  assert.equal(unnamed.skill.version, '');

  assert.throws(() => releaseManifest(null), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => releaseManifest({ kind: 'other' }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildReleaseChangeSet(), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildReleaseChangeSet(null), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, requestedBy: '' }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, requestedBy: 5 }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, at: '' }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, at: 5 }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, note: 5 }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, skill: null }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, evaluation: undefined }),
    errorOf(API_SKILL_ERRORS.EVALUATION_UNAVAILABLE, ReleaseError));
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, evaluation: { ...evaluation, transport: 'direct' } }),
    errorOf(API_SKILL_ERRORS.EVALUATION_UNAVAILABLE, ReleaseError));
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, evaluation: { ...evaluation, environment: 'prod' } }),
    errorOf(API_SKILL_ERRORS.ENVIRONMENT_NOT_EVALUABLE, ReleaseError));

  const failing = await evaluateSkill({
    skill: SKILL,
    catalog: CATALOG,
    inputs: { item: 'w' },
    proxy: proxyOf(async () => ({ status: 500, body: {}, via: 'staff-proxy', exchangeId: 'ex_test' })),
  });
  assert.equal(failing.pass, false);
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, evaluation: failing }),
    errorOf(API_SKILL_ERRORS.EVALUATION_NOT_PASSING, ReleaseError));
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, evaluation: { ...evaluation, digest: 'a'.repeat(64) } }),
    errorOf(API_SKILL_ERRORS.EVALUATION_STALE, ReleaseError));
  assert.throws(() => buildReleaseChangeSet({ ...baseOptions, skill: { ...SKILL, name: 'moved' } }),
    errorOf(API_SKILL_ERRORS.EVALUATION_STALE, ReleaseError));

  const withoutProd = (environments: unknown) => ({ ...CATALOG, environments });
  for (const environments of [
    null,
    { ...CATALOG.environments, prod: null },
    { ...CATALOG.environments, prod: {} },
    { ...CATALOG.environments, prod: { baseUrl: 7 } },
    { ...CATALOG.environments, prod: { baseUrl: '' } },
  ]) {
    assert.throws(() => buildReleaseChangeSet({
      ...baseOptions, catalog: withoutProd(environments),
    }), errorOf(API_SKILL_ERRORS.NOT_PROD, ReleaseError));
  }
});

test('FACTS entries validate invariants and reduce idempotently with conflict checks', async () => {
  const evaluation = await evaluateOk();
  const changeSet = buildReleaseChangeSet({
    skill: SKILL, catalog: CATALOG, evaluation, requestedBy: 'alice', at: '2026-12-20T04:00:00Z',
  });
  const evalFact = evaluatedFact({ changeSetId: changeSet.id, evaluation });
  assert.equal(evalFact.kind, API_SKILL_FACT_KINDS.EVALUATED);
  assert.equal(evalFact.runId, 'apiskill');
  assert.equal(evalFact.taskPath, 'apiskill/facts');
  assert.equal(evalFact.idemKey, `apiskill:eval:${evaluation.digest}`);
  assert.equal(evalFact.payload.environment, 'non-prod');
  assert.equal(evalFact.payload.transport, 'staff-proxy');
  assert.equal(evalFact.payload.proxyAllowed, true);
  assert.deepEqual(evalFact.payload.steps, [
    { stepId: 'create', operationId: 'createOrder', method: 'POST', status: 201, via: 'staff-proxy' },
    { stepId: 'read', operationId: 'getOrder', method: 'GET', status: 200, via: 'staff-proxy' },
  ]);
  assert.ok(Object.isFrozen(evalFact));

  const deniedEval = await evaluateSkill({
    skill: SKILL,
    catalog: CATALOG,
    inputs: { item: 'w' },
    proxy: proxyOf(async () => ({ status: 201, body: { id: 'x' }, via: 'staff-proxy', exchangeId: 'ex_test', allowed: false })),
  });
  const deniedFact = evaluatedFact({
    changeSetId: changeSet.id, evaluation: deniedEval, proxyAllowed: false, runId: 'run-2', taskPath: 'apiskill/eval',
  });
  assert.equal(deniedFact.payload.pass, false);
  assert.equal(deniedFact.payload.proxyAllowed, false);
  assert.equal(deniedFact.runId, 'run-2');
  assert.equal(deniedFact.taskPath, 'apiskill/eval');
  const sparseTraceFact = evaluatedFact({
    changeSetId: changeSet.id,
    evaluation: { ...evaluation, pass: false, trace: [{ stepId: 'create', operationId: 'createOrder', method: 'POST' }] },
  });
  assert.deepEqual(sparseTraceFact.payload.steps, [
    { stepId: 'create', operationId: 'createOrder', method: 'POST', status: null, via: null },
  ]);

  const reqFact = releaseRequestedFact({ changeSet });
  assert.equal(reqFact.kind, API_SKILL_FACT_KINDS.REQUESTED);
  assert.equal(reqFact.idemKey, `apiskill:release:${changeSet.manifestDigest}`);
  assert.equal(reqFact.payload.changeSetId, changeSet.id);
  assert.equal(reqFact.payload.manifestDigest, changeSet.manifestDigest);
  assert.equal(reqFact.payload.skillDigest, changeSet.skill.digest);
  assert.equal(reqFact.payload.evaluationDigest, evaluation.digest);
  assert.equal(reqFact.payload.requestedBy, 'alice');
  assert.deepEqual(reqFact.payload.networkWhitelist, changeSet.networkWhitelist);
  assert.deepEqual(reqFact.payload.evaluationNetwork, changeSet.evaluationNetwork);

  const appFact = releaseApprovedFact({
    changeSet, approvedBy: 'bob', appliedAt: '2026-12-20T05:00:00Z',
  });
  assert.equal(appFact.kind, API_SKILL_FACT_KINDS.APPROVED);
  assert.equal(appFact.idemKey, `apiskill:release-approved:${changeSet.manifestDigest}`);
  assert.equal(appFact.payload.approvedBy, 'bob');
  assert.equal(appFact.payload.networkWhitelistDigest, hash(changeSet.networkWhitelist));
  assert.equal(appFact.payload.permanentItems, 2);
  assert.equal(appFact.payload.appliedAt, '2026-12-20T05:00:00Z');

  assert.equal(validateApiSkillFact(evalFact), evalFact);
  assert.equal(validateApiSkillFact(reqFact), reqFact);
  assert.equal(validateApiSkillFact(appFact), appFact);

  const state = reduceApiSkillFacts([evalFact, reqFact, appFact]);
  assert.equal(state.schema, API_SKILL_FACT_SCHEMA);
  assert.deepEqual(Object.keys(state.evaluations), [evaluation.digest]);
  assert.deepEqual(Object.keys(state.releases), [changeSet.manifestDigest]);
  assert.deepEqual(Object.keys(state.approvals), [changeSet.manifestDigest]);
  assert.equal(state.approvals[changeSet.manifestDigest]!.approvedBy, 'bob');
  assert.deepEqual(reduceApiSkillFacts([]), {
    schema: API_SKILL_FACT_SCHEMA, evaluations: {}, releases: {}, approvals: {}, pendingApprovals: {},
  });
  assert.deepEqual(reduceApiSkillFacts([reqFact, reqFact]), {
    schema: API_SKILL_FACT_SCHEMA,
    evaluations: {},
    releases: { [changeSet.manifestDigest]: reqFact.payload },
    approvals: {},
    pendingApprovals: {},
  });
  // Entries fold independent of order: an approval before its request resolves.
  const reordered = reduceApiSkillFacts([appFact, reqFact, evalFact]);
  assert.equal(reordered.approvals[changeSet.manifestDigest]!.approvedBy, 'bob');
  const parked = reduceApiSkillFacts([appFact], { parkUnknownApprovals: true });
  assert.deepEqual(Object.keys(parked.pendingApprovals), [changeSet.manifestDigest]);
  assert.deepEqual(parked.approvals, {});
  assert.throws(() => reduceApiSkillFacts([], null), errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => reduceApiSkillFacts(null), errorOf(API_SKILL_ERRORS.FACT_INVALID));

  const conflictingEval = evaluatedFact({ changeSetId: 'cs_other', evaluation });
  assert.throws(() => reduceApiSkillFacts([evalFact, conflictingEval]),
    errorOf(API_SKILL_ERRORS.FACT_CONFLICT));
  assert.throws(() => reduceApiSkillFacts([appFact]),
    errorOf(API_SKILL_ERRORS.FACT_UNKNOWN_RELEASE));
  const wrongDigest = clone(appFact);
  wrongDigest.payload.networkWhitelistDigest = 'a'.repeat(64);
  assert.throws(() => reduceApiSkillFacts([reqFact, wrongDigest]),
    errorOf(API_SKILL_ERRORS.FACT_MISMATCH));
  const wrongCount = clone(appFact);
  wrongCount.payload.permanentItems = 1;
  assert.throws(() => reduceApiSkillFacts([reqFact, wrongCount]),
    errorOf(API_SKILL_ERRORS.FACT_MISMATCH));

  assert.throws(() => evaluatedFact(), errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => evaluatedFact(null), errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => evaluatedFact({ changeSetId: changeSet.id, evaluation: null }),
    errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => evaluatedFact({ changeSetId: changeSet.id, evaluation: { ...evaluation, trace: null } }),
    errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => evaluatedFact({ changeSetId: changeSet.id, evaluation: { ...evaluation, trace: [null] } }),
    errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => releaseRequestedFact(), errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => releaseRequestedFact(null), errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => releaseApprovedFact(), errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => releaseApprovedFact(null), errorOf(API_SKILL_ERRORS.FACT_INVALID));
  const customReq = releaseRequestedFact({ changeSet, runId: 'run-3', taskPath: 'apiskill/release' });
  assert.equal(customReq.runId, 'run-3');
  assert.equal(customReq.taskPath, 'apiskill/release');
  const customApp = releaseApprovedFact({
    changeSet, approvedBy: 'bob', appliedAt: '2026-12-20T05:00:00Z', runId: 'run-3', taskPath: 'apiskill/approve',
  });
  assert.equal(customApp.runId, 'run-3');
  assert.equal(customApp.taskPath, 'apiskill/approve');
  assert.throws(() => releaseApprovedFact({ changeSet, approvedBy: '', appliedAt: 'x' }),
    errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => releaseApprovedFact({ changeSet, approvedBy: 5, appliedAt: 'x' }),
    errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => releaseApprovedFact({ changeSet, approvedBy: 'bob', appliedAt: '' }),
    errorOf(API_SKILL_ERRORS.FACT_INVALID));
  assert.throws(() => releaseApprovedFact({ changeSet, approvedBy: 'bob', appliedAt: 5 }),
    errorOf(API_SKILL_ERRORS.FACT_INVALID));

  const invalidEntries = [
    null,
    { ...evalFact, kind: 'Other' },
    { ...evalFact, runId: 5 },
    { ...evalFact, runId: '' },
    { ...evalFact, taskPath: '' },
    { ...evalFact, idemKey: '' },
    { ...evalFact, idemKey: 'apiskill:eval:other' },
  ];
  for (const entry of invalidEntries) {
    assert.throws(() => validateApiSkillFact(entry), errorOf(API_SKILL_ERRORS.FACT_INVALID));
  }

  const evalMutations = [
    (entry: MutableFact) => { entry.payload = null as unknown as MutablePayload; },
    (entry: MutableFact) => { entry.payload.changeSetId = 5; },
    (entry: MutableFact) => { entry.payload.changeSetId = ''; },
    (entry: MutableFact) => { entry.payload.skillDigest = 5; },
    (entry: MutableFact) => { entry.payload.skillDigest = 'xyz'; },
    (entry: MutableFact) => { entry.payload.catalogDigest = 'xyz'; },
    (entry: MutableFact) => { entry.payload.evaluationDigest = 'xyz'; },
    (entry: MutableFact) => { entry.payload.pass = 'yes'; },
    (entry: MutableFact) => { entry.payload.environment = 'prod'; },
    (entry: MutableFact) => { entry.payload.transport = 'direct'; },
    (entry: MutableFact) => { entry.payload.proxyAllowed = 'yes'; },
    (entry: MutableFact) => { entry.payload.steps = null; },
    (entry: MutableFact) => { entry.payload.steps = [null]; },
    (entry: MutableFact) => { entry.payload.steps![0]!.stepId = ''; },
    (entry: MutableFact) => { entry.payload.steps![0]!.operationId = 5; },
    (entry: MutableFact) => { entry.payload.steps![0]!.method = ''; },
    (entry: MutableFact) => { entry.payload.steps![0]!.status = 'x'; },
    (entry: MutableFact) => { entry.payload.steps![0]!.via = 'direct'; },
    (entry: MutableFact) => { entry.payload.steps![0]!.via = null; },
  ];
  for (const mutate of evalMutations) {
    const entry = clone(evalFact);
    mutate(entry as unknown as MutableFact);
    assert.throws(() => validateApiSkillFact(entry), errorOf(API_SKILL_ERRORS.FACT_INVALID));
  }

  const prodItem = changeSet.networkWhitelist[0];
  const nonProdItem = changeSet.evaluationNetwork[0];
  const requestedBad = [
    (entry: MutableFact) => { entry.payload = null as unknown as MutablePayload; },
    (entry: MutableFact) => { entry.payload.changeSetId = ''; },
    (entry: MutableFact) => { entry.payload.manifestDigest = 'xyz'; },
    (entry: MutableFact) => { entry.payload.skillDigest = 'xyz'; },
    (entry: MutableFact) => { entry.payload.catalogDigest = 'xyz'; },
    (entry: MutableFact) => { entry.payload.evaluationDigest = 'xyz'; },
    (entry: MutableFact) => { entry.payload.requestedBy = ''; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = null; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = []; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [null]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, environment: 'non-prod' }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, permanent: false }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, host: 5 }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, host: '' }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, port: '80' }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, port: 0 }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, port: 70000 }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, hostKey: 5 }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, hostKey: '' }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, method: 5 }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, method: '' }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, path: 5 }]; },
    (entry: MutableFact) => { entry.payload.networkWhitelist = [{ ...prodItem, path: 'orders' }]; },
    (entry: MutableFact) => { entry.payload.evaluationNetwork = null; },
    (entry: MutableFact) => { entry.payload.evaluationNetwork = []; },
    (entry: MutableFact) => { entry.payload.evaluationNetwork = [{ ...nonProdItem, environment: 'prod' }]; },
    (entry: MutableFact) => { entry.payload.evaluationNetwork = [{ ...nonProdItem, permanent: true }]; },
    (entry: MutableFact) => { entry.payload.evaluationNetwork = [{ ...nonProdItem, host: '' }]; },
    (entry: MutableFact) => {
      entry.payload.evaluationNetwork = [{ ...prodItem, environment: 'non-prod', permanent: false }];
    },
    (entry: MutableFact) => { entry.idemKey = 'apiskill:release:other'; },
  ];
  for (const mutate of requestedBad) {
    const entry = clone(reqFact);
    mutate(entry as unknown as MutableFact);
    assert.throws(() => validateApiSkillFact(entry), errorOf(API_SKILL_ERRORS.FACT_INVALID));
  }

  const approvedBad = [
    (entry: MutableFact) => { entry.payload = null as unknown as MutablePayload; },
    (entry: MutableFact) => { entry.payload.changeSetId = ''; },
    (entry: MutableFact) => { entry.payload.manifestDigest = 'xyz'; },
    (entry: MutableFact) => { entry.payload.approvedBy = ''; },
    (entry: MutableFact) => { entry.payload.networkWhitelistDigest = 'xyz'; },
    (entry: MutableFact) => { entry.payload.permanentItems = '2'; },
    (entry: MutableFact) => { entry.payload.permanentItems = 0; },
    (entry: MutableFact) => { entry.payload.appliedAt = ''; },
    (entry: MutableFact) => { entry.idemKey = 'apiskill:release-approved:other'; },
  ];
  for (const mutate of approvedBad) {
    const entry = clone(appFact);
    mutate(entry as unknown as MutableFact);
    assert.throws(() => validateApiSkillFact(entry), errorOf(API_SKILL_ERRORS.FACT_INVALID));
  }

  const changeSetBad = [
    null,
    { ...changeSet, kind: 'other' },
    { ...changeSet, id: '' },
    { ...changeSet, manifestDigest: 'xyz' },
    { ...changeSet, skill: null },
    { ...changeSet, skill: { ...changeSet.skill, digest: 'xyz' } },
    { ...changeSet, catalogDigest: 'xyz' },
    { ...changeSet, evaluation: null },
    { ...changeSet, evaluation: { ...changeSet.evaluation, digest: 'xyz' } },
    { ...changeSet, requestedBy: '' },
    { ...changeSet, networkWhitelist: 'x' },
    { ...changeSet, networkWhitelist: [] },
    { ...changeSet, networkWhitelist: [{ ...prodItem, host: '' }] },
    { ...changeSet, evaluationNetwork: [] },
    { ...changeSet, evaluationNetwork: [{ ...nonProdItem, host: '' }] },
    {
      ...changeSet,
      evaluationNetwork: [{ ...prodItem, environment: 'non-prod', permanent: false }],
    },
  ];
  for (const bad of changeSetBad) {
    assert.throws(() => releaseRequestedFact({ changeSet: bad }), errorOf(API_SKILL_ERRORS.FACT_INVALID));
    assert.throws(() => releaseApprovedFact({ changeSet: bad, approvedBy: 'bob', appliedAt: 'x' }),
      errorOf(API_SKILL_ERRORS.FACT_INVALID));
  }

  assert.equal(validateSkill(composeSkill({ catalog: CATALOG, task: 'create an order' }), CATALOG).ok, true);
});
