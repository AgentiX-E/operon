// Conformance tests driven by the published Arazzo 1.0.x examples.
//
// Fixtures under `test/fixtures/arazzo` are verbatim JSON translations of the
// examples in OAI/Arazzo-Specification at the commit recorded in
// PROVENANCE.json; the provenance digest is verified against the fixture bytes
// so the suite fails if a fixture is edited without updating its source record.
// Workflows execute against a real loopback HTTP server through `fetch`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  validateArazzo, compileArazzo, runArazzo, evaluateArazzoExpression,
  evaluateArazzoCriterion,
  ARAZZO_VERSION, WORKFLOW_ERRORS, WorkflowError,
} from '../../dist/workflow/index.js';
import type {
  ArazzoExpressionContext, ArazzoTransport, ArazzoTransportRequest, ArazzoTransportResponse,
} from '../../dist/workflow/index.js';

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/arazzo/', import.meta.url));
const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(`${FIXTURE_DIR}${name}`, 'utf8')) as Record<string, unknown>;

const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof WorkflowError && error.code === code;

interface OpRoute {
  readonly method: string;
  readonly path: string;
}

interface CapturedRequest {
  readonly key: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly headers: Record<string, string>;
  readonly rawBody: string | null;
}

function opKey(ref: string): string {
  const hashIndex = ref.indexOf('#');
  if (hashIndex !== -1) {
    const segments = ref.slice(hashIndex + 1).split('/');
    const path = segments[2]?.replace(/~1/g, '/') ?? '';
    const method = segments[3] ?? '';
    return `${method}:${path}`;
  }
  return ref.split('.').pop() ?? ref;
}

async function withOfficialRun(
  routes: Readonly<Record<string, OpRoute>>,
  handler: (captured: CapturedRequest, res: ServerResponse) => void,
  run: (base: string, transport: ArazzoTransport, captured: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const captured: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const query: Record<string, string> = {};
      for (const [key, value] of url.searchParams) query[key] = value;
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers[key] = value;
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const key = `${req.method ?? 'GET'}:${url.pathname}`;
      const record: CapturedRequest = {
        key, path: url.pathname, query, headers, rawBody: rawBody === '' ? null : rawBody,
      };
      captured.push(record);
      handler(record, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const transport: ArazzoTransport = async (request: ArazzoTransportRequest): Promise<ArazzoTransportResponse> => {
    const key = opKey(request.target.ref);
    const route = routes[key];
    if (route === undefined) throw new Error(`unrouted operation ${key}`);
    let path = route.path;
    const headers: Record<string, string> = {};
    const query = new URLSearchParams();
    for (const parameter of request.parameters) {
      if (parameter.location === 'path') {
        path = path.replace(`{${parameter.name}}`, encodeURIComponent(String(parameter.value)));
      } else if (parameter.location === 'query') {
        query.set(parameter.name, String(parameter.value));
      } else if (parameter.location === 'header') {
        headers[parameter.name] = String(parameter.value);
      }
    }
    let rawBody: string | undefined;
    if (request.body !== null) {
      const payload = request.body.payload;
      rawBody = typeof payload === 'string' ? payload : JSON.stringify(payload);
      headers['content-type'] = request.body.contentType ?? 'application/json';
    }
    const search = query.toString();
    const response = await fetch(`${base}${path}${search === '' ? '' : `?${search}`}`, {
      method: route.method,
      headers,
      redirect: 'manual',
      ...(rawBody === undefined ? {} : { body: rawBody }),
    });
    const text = await response.text();
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => { responseHeaders[name] = value; });
    let parsed: unknown = null;
    if (text !== '') {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = text;
      }
    }
    return { status: response.status, headers: responseHeaders, body: parsed };
  };
  try {
    await run(base, transport, captured);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const SWAGGER_PET_STORE = 'https://raw.githubusercontent.com/swagger-api/swagger-petstore/master/src/main/resources/openapi.yaml';

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

test('official Arazzo 1.0 examples validate, compile deterministically and match provenance', () => {
  const provenance = JSON.parse(readFileSync(`${FIXTURE_DIR}PROVENANCE.json`, 'utf8')) as {
    files: Record<string, { sourceSha256: string; fixtureSha256: string }>;
  };
  const expectedWorkflows: Record<string, string[]> = {
    'login-and-retrieve-pets.arazzo.json': ['loginUserRetrievePet'],
    'bnpl.arazzo.json': ['ApplyForLoanAtCheckout'],
    'oauth.arazzo.json': ['refresh-token-flow', 'client-credentials-flow', 'authorization-code-flow'],
    'fapi-par.arazzo.json': ['OIDC-PAR-AuthzCode'],
    'pet-coupons.arazzo.json': ['apply-coupon', 'buy-available-pet', 'place-order'],
    'extended-parameters.arazzo.json': ['animal-workflow'],
  };
  const fixtures = Object.keys(expectedWorkflows).sort();
  assert.deepEqual(Object.keys(provenance.files).sort(), fixtures);
  for (const name of fixtures) {
    const raw = readFileSync(`${FIXTURE_DIR}${name}`);
    const digest = createHash('sha256').update(raw).digest('hex');
    assert.equal(digest, provenance.files[name]!.fixtureSha256, `fixture digest for ${name}`);
    assert.match(provenance.files[name]!.sourceSha256, /^[0-9a-f]{64}$/);
    const doc = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    const validation = validateArazzo(doc);
    assert.deepEqual(validation, { ok: true, errors: [] }, `official fixture must validate: ${name}`);
    const first = compileArazzo(doc);
    const second = compileArazzo(structuredClone(doc));
    assert.equal(first.digest, second.digest);
    assert.equal(first.version, ARAZZO_VERSION);
    assert.equal(first.schema, 'operon.workflow.arazzo/v1');
    assert.equal(Object.isFrozen(first), true);
    assert.deepEqual(Object.keys(first.workflows).sort(), expectedWorkflows[name]!.slice().sort());
  }
  assert.ok(Object.keys(provenance.files).length === 6);
});

test('official login-and-retrieve-pets workflow runs over real HTTP with headers and outputs', async () => {
  const compiled = compileArazzo(fixture('login-and-retrieve-pets.arazzo.json'));
  const routes: Record<string, OpRoute> = {
    loginUser: { method: 'GET', path: '/user/login' },
    'get:/pet/findByStatus': { method: 'GET', path: '/pet/findByStatus' },
  };
  await withOfficialRun(routes, (captured, res) => {
    if (captured.path === '/user/login') {
      assert.equal(captured.query.username, 'ada');
      assert.equal(captured.query.password, 'secret');
      sendJson(res, 200, 'sess-1', {
        'x-expires-after': '2030-01-01', 'x-rate-limit': '99',
      });
      return;
    }
    assert.equal(captured.path, '/pet/findByStatus');
    assert.equal(captured.query.status, 'available');
    assert.equal(captured.headers.authorization, 'sess-1');
    sendJson(res, 200, [{ id: 1 }, { id: 2 }]);
  }, async (_base, transport, captured) => {
    const result = await runArazzo(compiled, 'loginUserRetrievePet', {
      username: 'ada', password: 'secret',
    }, { transport });
    assert.equal(result.status, 'completed');
    assert.equal(result.fault, null);
    assert.deepEqual(result.output, { available: [{ id: 1 }, { id: 2 }] });
    const login = result.state.steps.loginStep!;
    assert.equal(login.statusCode, 200);
    assert.deepEqual({ ...login.outputs }, {
      tokenExpires: '2030-01-01', rateLimit: '99', sessionToken: 'sess-1',
    });
    assert.deepEqual(result.state.steps.getPetStep!.outputs.availablePets, [{ id: 1 }, { id: 2 }]);
    assert.equal(captured.length, 2);
    assert.equal(captured[0]!.headers['content-type'], undefined);
  });
});

test('official oauth workflows exercise nested workflow steps, jsonpath criteria and form payloads', async () => {
  const compiled = compileArazzo(fixture('oauth.arazzo.json'));
  const routes: Record<string, OpRoute> = {
    authorize: { method: 'GET', path: '/authorize' },
    'get-token': { method: 'POST', path: '/token' },
  };
  await withOfficialRun(routes, (captured, res) => {
    if (captured.path === '/authorize') {
      assert.equal(captured.query.client_id, 'client-1');
      assert.equal(captured.query.redirect_uri, 'https://app.example/cb');
      assert.equal(captured.query.response_type, 'code');
      assert.equal(captured.query.scope, 'read');
      assert.equal(captured.query.state, '12345');
      sendJson(res, 200, { code: 'code-1', access_token: 'issued' });
      return;
    }
    const body = JSON.parse(captured.rawBody ?? '{}') as Record<string, string>;
    if (body.grant_type === 'authorization_code') {
      assert.equal(body.code, 'code-1');
      assert.equal(body.redirect_uri, 'https://app.example/cb');
      assert.equal(body.client_id, 'client-1');
      assert.equal(body.client_secret, 'shh');
      sendJson(res, 200, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
      return;
    }
    if (body.grant_type === 'refresh_token') {
      assert.equal(body.refresh_token, 'rt-1');
      sendJson(res, 200, { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 7200 });
      return;
    }
    assert.equal(body.grant_type, 'client_credentials');
    assert.equal(body.client_id, 'client-1');
    assert.equal(body.client_secret, 'shh');
    sendJson(res, 200, { access_token: 'at-3' });
  }, async (_base, transport, captured) => {
    const refresh = await runArazzo(compiled, 'refresh-token-flow', {
      my_client_id: 'client-1', my_client_secret: 'shh', my_redirect_uri: 'https://app.example/cb',
    }, { transport });
    assert.equal(refresh.status, 'completed');
    assert.deepEqual(refresh.output, {
      access_token: 'at-2', refresh_token: 'rt-2', expires_in: 7200,
    });
    const authStep = refresh.state.steps['do-the-auth-flow']!;
    assert.equal(authStep.statusCode, 200);
    assert.deepEqual({ ...authStep.outputs }, { my_refresh_token: 'rt-1' });
    assert.equal(refresh.state.steps['do-the-refresh']!.statusCode, 200);

    const creds = await runArazzo(compiled, 'client-credentials-flow', {
      client_id: 'client-1', client_secret: 'shh',
    }, { transport });
    assert.equal(creds.status, 'completed');
    assert.deepEqual(creds.output, { access_token: 'at-3' });

    const codes = captured.map((entry) => entry.path);
    assert.deepEqual(codes, ['/authorize', '/token', '/token', '/token']);
  });
});

test('official bnpl workflow exercises jsonpath filters, template bodies and goto chains', async () => {
  const compiled = compileArazzo(fixture('bnpl.arazzo.json'));
  const routes: Record<string, OpRoute> = {
    findEligibleProducts: { method: 'POST', path: '/eligible-products' },
    getTermsAndConditions: { method: 'GET', path: '/terms' },
    createCustomer: { method: 'POST', path: '/customers' },
    createBnplTransaction: { method: 'POST', path: '/transactions' },
    getAuthorization: { method: 'GET', path: '/authorization' },
    retrieveBnplLoanTransaction: { method: 'GET', path: '/transactions/{loanTransactionId}' },
    updateBnplLoanTransactionStatus: { method: 'PATCH', path: '/transactions/{loanTransactionId}' },
  };
  await withOfficialRun(routes, (captured, res) => {
    if (captured.path === '/eligible-products') {
      assert.match(captured.rawBody ?? '', /cust:1/);
      sendJson(res, 200, {
        existingCustomerNotEligible: true,
        eligibilityCheckRequired: true,
        products: [{ sku: 'p-1' }],
        totalAmount: 120,
      });
      return;
    }
    if (captured.path === '/terms') {
      sendJson(res, 200, { terms: 'ok' });
      return;
    }
    if (captured.path === '/customers') {
      const body = JSON.parse(captured.rawBody ?? '{}') as Record<string, string>;
      assert.equal(body.firstName, 'Ada');
      assert.equal(body.lastName, 'Lovelace');
      sendJson(res, 201, { links: { self: 'cust:2' } });
      return;
    }
    if (captured.path === '/transactions' && captured.key === 'POST:/transactions') {
      const raw = captured.rawBody ?? '';
      assert.match(raw, /"enrolledCustomer":\s*"cust:1"/);
      assert.match(raw, /"newCustomer":\s*"cust:2"/);
      assert.match(raw, /"products":\s*"\[\{"sku":"p-1"\}\]"/);
      sendJson(res, 202, {
        redirectAuthToken: 'rt-123', loanTransactionId: 'loan-9', links: { self: '/loans/9' },
      });
      return;
    }
    if (captured.path === '/authorization') {
      assert.equal(captured.query.redirectAuthToken, 'rt-123');
      res.writeHead(302, { location: 'https://idp.example/auth' });
      res.end();
      return;
    }
    if (captured.key === 'GET:/transactions/loan-9') {
      sendJson(res, 200, { plan: 'standard', installments: 4 });
      return;
    }
    assert.equal(captured.key, 'PATCH:/transactions/loan-9');
    assert.deepEqual(JSON.parse(captured.rawBody ?? '{}'), { loanStatus: 'Completed' });
    res.writeHead(204);
    res.end();
  }, async (_base, transport, captured) => {
    const result = await runArazzo(compiled, 'ApplyForLoanAtCheckout', {
      customer: {
        uri: 'cust:1', firstName: 'Ada', lastName: 'Lovelace',
        dateOfBirth: '1815-12-10', postalCode: 'SW1',
      },
      products: [{ sku: 'p-1' }],
    }, { transport });
    assert.equal(result.status, 'completed');
    assert.equal(result.fault, null);
    assert.deepEqual(result.output, {
      finalizedPaymentPlan: { plan: 'standard', installments: 4 },
    });
    assert.equal(captured.length, 7);
    assert.equal(result.state.steps.authenticateCustomerAndAuthorizeLoan!.outputs.redirectUrl,
      'https://idp.example/auth');
    assert.equal(result.state.steps.initiateBnplTransaction!.statusCode, 202);
  });
});

test('official pet-coupons reusable parameters and fapi-par templates compile and step', async () => {
  const coupons = compileArazzo(fixture('pet-coupons.arazzo.json'));
  const findPet = coupons.workflows['buy-available-pet']!.steps[0]!;
  assert.deepEqual(findPet.parameters.map((p) => [p.name, p.location, p.value]), [
    ['status', 'query', 'available'],
    ['page', 'query', 1],
    ['pageSize', 'query', 10],
  ]);
  assert.equal(coupons.workflows['buy-available-pet']!.steps[1]!.target.kind, 'workflow');
  const apply = coupons.workflows['apply-coupon']!;
  assert.equal(apply.steps[2]!.target.kind, 'workflow');

  const fapi = compileArazzo(fixture('fapi-par.arazzo.json'));
  const workflow = fapi.workflows['OIDC-PAR-AuthzCode']!;
  assert.deepEqual(workflow.steps.map((s) => s.stepId), ['PARStep', 'AuthzCodeStep', 'TokenStep']);
  assert.equal((workflow.steps[0]!.target as { ref: string }).ref, '$sourceDescriptions.auth-api.Par');
  assert.deepEqual(Object.keys(workflow.steps[0]!.outputs), ['request_uri']);

  const routes: Record<string, OpRoute> = {
    Par: { method: 'POST', path: '/par' },
    Authorization: { method: 'GET', path: '/authorize' },
    Token: { method: 'POST', path: '/token' },
  };
  await withOfficialRun(routes, (captured, res) => {
    if (captured.path === '/par') {
      assert.equal(captured.query.client_id, 'client-1');
      assert.equal(captured.query.client_assertion_type, 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      assert.deepEqual(JSON.parse(captured.rawBody ?? '{}'), {
        response_type: 'code_oauth2', client_id: 'client-1',
      });
      sendJson(res, 200, { request_uri: 'urn:par:1' });
      return;
    }
    if (captured.path === '/authorize') {
      assert.equal(captured.query.request_uri, 'urn:par:1');
      assert.equal(captured.query.client_id, 'client-1');
      sendJson(res, 302, { code: 'auth-code-1' }, { location: 'https://app.example/cb' });
      return;
    }
    assert.equal(captured.path, '/token');
    assert.deepEqual(JSON.parse(captured.rawBody ?? '{}'), {
      grant_type: 'authorization_code',
      code: 'auth-code-1',
      redirect_uri: 'https://app.example/cb',
      code_verifier: 'verifier',
    });
    sendJson(res, 200, { access_token: 'par-token' });
  }, async (_base, transport, captured) => {
    const inputs = {
      client_id: 'client-1',
      client_assertion: { iss: 'tpp', sub: 'tpp' },
      redirect_uri: 'https://app.example/cb',
      code_verifier: 'verifier',
      PARrequestBody: { response_type: 'code_oauth2', client_id: 'client-1' },
      TokenRequestBody: { grant_type: 'authorization_code' },
    };
    const result = await runArazzo(fapi, 'OIDC-PAR-AuthzCode', inputs, { transport });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.output, { access_token: { access_token: 'par-token' } });
    assert.equal(result.state.steps.PARStep!.outputs.request_uri, 'urn:par:1');
    assert.equal(result.state.steps.AuthzCodeStep!.statusCode, 302);
    assert.equal(result.state.steps.AuthzCodeStep!.outputs.code, 'auth-code-1');
    assert.equal(captured.length, 3);
  });
});

test('arazzo version acceptance and reusable parameter validation matrix', () => {
  const base = (): Record<string, any> => ({
    arazzo: '1.0.1',
    info: { title: 'T', version: '1' },
    sourceDescriptions: [{ name: 'api', url: SWAGGER_PET_STORE, type: 'openapi' }],
    components: {
      parameters: {
        page: { name: 'page', in: 'query', value: 1 },
        bad: 'not-an-object',
      },
    },
    workflows: [{
      workflowId: 'w',
      steps: [{
        stepId: 's',
        operationId: 'list',
        parameters: [{ reference: '$components.parameters.page', value: 2 }],
      }],
    }],
  });
  const good = compileArazzo(base());
  assert.deepEqual(good.workflows.w!.steps[0]!.parameters.map((p) => [p.name, p.location, p.value]), [['page', 'query', 2]]);
  const inherited = base();
  (inherited.workflows[0]!.steps[0]!.parameters as unknown[])[0] = { reference: '$components.parameters.page' };
  assert.equal(compileArazzo(inherited).workflows.w!.steps[0]!.parameters[0]!.value, 1);

  const cases: Array<[string, (doc: Record<string, any>) => void, string]> = [
    ['reference not string', (d) => { d.workflows[0].steps[0].parameters = [{ reference: 5 }]; }, '/workflows/0/steps/0/parameters/0/reference'],
    ['reference not component', (d) => { d.workflows[0].steps[0].parameters = [{ reference: 'foo' }]; }, '/workflows/0/steps/0/parameters/0/reference'],
    ['reference unknown', (d) => { d.workflows[0].steps[0].parameters = [{ reference: '$components.parameters.ghost', value: 1 }]; }, '/workflows/0/steps/0/parameters/0/reference'],
    ['reference target not object', (d) => { d.workflows[0].steps[0].parameters = [{ reference: '$components.parameters.bad', value: 1 }]; }, '/workflows/0/steps/0/parameters/0/reference'],
    ['reference extra field', (d) => { d.workflows[0].steps[0].parameters = [{ reference: '$components.parameters.page', value: 1, in: 'query' }]; }, '/workflows/0/steps/0/parameters/0/in'],
  ];
  for (const [name, mutate, path] of cases) {
    const doc = base();
    mutate(doc);
    const result = validateArazzo(doc);
    assert.equal(result.ok, false, name);
    assert.ok(result.errors.some((e) => e.path === path), `${name}: ${JSON.stringify(result.errors)}`);
  }
});

test('expression pointers, $outputs scope and embedded template resolution', async () => {
  const context: ArazzoExpressionContext = {
    statusCode: 200,
    response: { headers: { Location: 'https://idp.example' }, body: { items: [{ id: 7 }] } },
    inputs: { customer: { uri: 'cust:9' }, name: 'Ada', list: [1, 2] },
    steps: { prev: { outputs: { value: 'v' } } },
    workflows: {},
  };
  assert.equal(evaluateArazzoExpression('$inputs.customer#/uri', context), 'cust:9');
  assert.equal(evaluateArazzoExpression('$inputs.list#/1', context), 2);
  assert.equal(evaluateArazzoExpression('$response.body#/items/0/id', context), 7);
  assert.equal(evaluateArazzoExpression('$response.header.location', context), 'https://idp.example');
  assert.deepEqual(evaluateArazzoExpression('$steps.prev.outputs', context), { value: 'v' });
  assert.throws(
    () => evaluateArazzoExpression('$outputs.value', context),
    isCode(WORKFLOW_ERRORS.ARAZZO_EXPRESSION),
  );
  assert.equal(evaluateArazzoExpression('$outputs.value', { ...context, outputs: { value: 42 } }), 42);
  assert.equal(evaluateArazzoExpression('$outputs', { ...context, outputs: 'whole' }), 'whole');
  assert.throws(
    () => evaluateArazzoExpression('$inputs.customer#/missing', context),
    isCode(WORKFLOW_ERRORS.ARAZZO_EXPRESSION),
  );

  const doc = () => ({
    arazzo: '1.0.1',
    info: { title: 'Template', version: '1' },
    sourceDescriptions: [{ name: 'api', url: 'https://example.test/openapi', type: 'openapi' }],
    workflows: [{
      workflowId: 'w',
      steps: [{
        stepId: 'send',
        operationId: 'send',
        parameters: [
          { name: 'label', in: 'query', value: 'hi {$inputs.name}' },
          { name: 'extra', in: 'query', value: 'n{$inputs.nothing}b{$inputs.undef}e{$inputs.flag}a{$inputs.list}' },
        ],
        requestBody: {
          contentType: 'application/json',
          payload: '{"customer":"{$inputs.customer}","name":"{$inputs.name}","count":{$inputs.list#/1}}',
        },
        outputs: { service: '$response.body#/ok' },
      }],
    }],
  });
  const transport: ArazzoTransport = async (request) => {
    assert.equal(request.parameters[0]!.value, 'hi Ada');
    assert.equal(request.parameters[1]!.value, 'nbetruea[1,2]');
    assert.equal(request.body!.payload,
      '{"customer":"{"uri":"cust:9"}","name":"Ada","count":2}');
    return { status: 200, body: { ok: 'yes' } };
  };
  const ok = await runArazzo(compileArazzo(doc()), 'w', {
    name: 'Ada', customer: { uri: 'cust:9' }, list: [1, 2], nothing: null, undef: undefined, flag: true,
  }, { transport });
  assert.equal(ok.status, 'completed');
  assert.deepEqual(ok.output, {});
  assert.equal(ok.state.steps.send!.outputs.service, 'yes');

  const broken = doc();
  (broken.workflows[0]!.steps[0]! as Record<string, any>).parameters = [{ name: 'x', in: 'query', value: 'oops {$inputs.name' }];
  const failed = await runArazzo(compileArazzo(broken), 'w', { name: 'Ada' }, { transport });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.fault!.code, WORKFLOW_ERRORS.ARAZZO_EXPRESSION);
});

test('jsonpath criteria evaluate selectors, filters, functions and null nullishness', () => {
  const ctx = (body: unknown): ArazzoExpressionContext => ({
    statusCode: 200,
    response: { headers: {}, body },
    inputs: {}, steps: {}, workflows: {},
  });
  const check = (condition: string, body: unknown, expected: boolean): void => {
    const criterion = { condition, type: 'jsonpath' as const, context: '$response.body' };
    assert.equal(evaluateArazzoCriterion(criterion, ctx(body)), expected, `${condition} on ${JSON.stringify(body)}`);
  };
  check('$[?@.access_token != null]', { access_token: 'x' }, true);
  check('$[?@.access_token != null]', { access_token: null }, false);
  check('$[?@.access_token != null]', { other: 1 }, false);
  check('$[?@.tag == "v1"]', { tag: 'v1' }, true);
  check('$[?@.tag == "v2"]', { tag: 'v1' }, false);
  check('$[?@.count >= 2 && @.count <= 5]', { count: 3 }, true);
  check('$[?@.count > 5]', { count: 3 }, false);
  check('$[?@.count < 5]', { count: 3 }, true);
  check('$[?@.a == @.b]', { a: [1, { b: 2 }], b: [1, { b: 2 }] }, true);
  check('$[?@.a != @.b]', { a: [1], b: [1] }, false);
  check('$[?@.a > 1]', { other: 1 }, false);
  check('$[?@.a > "x"]', { a: 2 }, false);
  check('$[?@.a && @.b]', { a: 1, b: 2 }, true);
  check('$[?@.a && @.b]', { a: 1 }, false);
  check('$[?@.a || @.b]', { b: 2 }, true);
  check('$[?!( @.a == 1 ) && @.b > 2]', { a: 2, b: 3 }, true);
  check('$[?(!@.a)]', { a: 0 }, false);
  check('$[?(!@.a)]', { b: 1 }, true);
  check('$[?(@.a == 1 || @.b == 2) && @.c == 3]', { a: 1, c: 3 }, true);
  check('$[?true]', { a: 1 }, true);
  check('$[?false]', { a: 1 }, false);
  check('$[?"lit"]', { a: 1 }, true);
  check('$[?0.5]', { a: 1 }, true);
  check('$[?@.ok]', { ok: 'yes' }, true);
  check('$[?@.ok]', { ok: '' }, true);
  check('$[?@.ok]', {}, false);
  check('$[?count(@.products) > 0]', { products: [1] }, true);
  check('$[?count(@.products) > 0]', { products: [] }, false);
  check('$[?count(@.products) == 0]', { products: [] }, true);
  check('$[?count(@.products) == 0]', { products: [1] }, false);
  check('$[?count(@.name) == 1]', { name: 5 }, true);
  check('$[?count(@.name) == 1]', { name: null }, true);
  check('$[?length(@.name) == 3]', { name: 'abc' }, true);
  check('$[?length(@.name) > 3]', { name: 'abc' }, false);
  check('$[?length(@.name) == 2]', { name: { a: 1, b: 2 } }, true);
  check('$[?length(@.name) > 0]', { name: 5 }, false);
  check('$[?length(@.name) == 1]', { name: null }, false);
  check('$[?length(@.nothing) > 0]', { name: 1 }, false);
  check('$[?count(@) == 1]', { name: 1 }, true);
  check('$[?@.id == 1]', [{ id: 1 }, { id: 2 }], true);
  check('$[?@.id == 3]', [{ id: 1 }, { id: 2 }], false);
  check('$[-1]', [1, 2, 3], true);
  check('$[5]', [1, 2, 3], false);
  check('$.*', { a: 1 }, true);
  check('$.*', [], false);
  check('$[*]', [], false);
  check('$[*]', 'text', false);
  check('$..id', { a: { b: { id: 1 } } }, true);
  check('$..*', { a: 1 }, true);
  check('$..[?@.id == 1]', { a: { id: 1 } }, true);
  check('$..[?@.id == 2]', { a: { id: 1 } }, false);
  check("$['spaced key']", { 'spaced key': 1 }, true);
  check('$.missing', { a: 1 }, false);
  check('$[?@.id == $.b]', [{ id: 1 }], false);
  check('$[?@.a == $.b]', { a: 5, b: 5 }, true);
  check('$[?@.arr[0] == 1]', { arr: [1] }, true);
  check('$[?@.obj.value == "x"]', { obj: { value: 'x' } }, true);
  check('$[?1 == 1]', { a: 1 }, true);
  check('$[?count(1) > 0]', { a: 1 }, false);
  check('$[?count($.products) > 0]', { products: [1] }, true);
  check('$[?count(@.obj) == 2]', { obj: { a: 1, b: 2 } }, true);
  check('$[?count(@.arr[*]) == 2]', { arr: [1, 2] }, true);
  check('$[?@.arr[*] == 1]', { arr: [1, 2] }, false);
  check('$[?@.a == @.missing]', { a: null }, true);
  check('$[?@.missing == @.a]', { a: null }, true);
  check('$[?@.missing == @.other]', { a: null }, true);
  check('$[?count(@.products)]', { products: [1] }, true);
  check('$[?null]', { a: 1 }, false);
  check('$[?""]', { a: 1 }, false);
});

test('jsonpath parse and xpath evaluation rejection matrix', () => {
  const malformed = [
    '', 'a', '$[', '$.', '$..', '$[?]', '$[?@.a ==]', '$[?@.a == 1', '$[?@.a === 1]',
    '$[?count(@.a]', '$[?foo(@.a)]', '$[?@.a == "x]', '$.a b', '$[0', '$[]', '$..[',
    '$[?(@.a]', '$[?@.a == 1)]',     '$[?@.a == 1 && ]', '$[?count @.a]',
  ];
  for (const condition of malformed) {
    assert.throws(() => evaluateArazzoCriterion(
      { condition, type: 'jsonpath', context: '$response.body' },
      {
        statusCode: 200, response: { headers: {}, body: {} }, inputs: {}, steps: {}, workflows: {},
      },
    ), isCode(WORKFLOW_ERRORS.ARAZZO_CRITERION), `malformed jsonpath: ${condition}`);
  }
  const docWith = (criterion: Record<string, unknown>): Record<string, unknown> => ({
    arazzo: '1.0.0',
    info: { title: 'C', version: '1' },
    sourceDescriptions: [{ name: 'api', url: 'https://example.test/openapi', type: 'openapi' }],
    workflows: [{
      workflowId: 'w',
      steps: [{ stepId: 's', operationId: 'op', successCriteria: [criterion] }],
    }],
  });
  const invalidCases: Array<[Record<string, unknown>, string]> = [
    [{ condition: '$[?]', type: 'jsonpath', context: '$response.body' }, '/workflows/0/steps/0/successCriteria/0/condition'],
    [{ condition: '$..', type: 'jsonpath', context: '$response.body' }, '/workflows/0/steps/0/successCriteria/0/condition'],
    [{ condition: '$', type: { type: 'regex', version: '1' }, context: '$response.body' }, '/workflows/0/steps/0/successCriteria/0/type/type'],
    [{ condition: '$', type: { type: 'xpath', version: 'xpath-31' }, context: '$response.body' }, '/workflows/0/steps/0/successCriteria/0/type/version'],
    [{ condition: '$', type: { type: 'jsonpath' }, context: '$response.body' }, '/workflows/0/steps/0/successCriteria/0/type/version'],
    [{ condition: '$', type: 5, context: '$response.body' }, '/workflows/0/steps/0/successCriteria/0/type'],
    [{ condition: '$', type: { type: 'jsonpath', version: 'draft-goessner-dispatch-jsonpath-00', extra: 1 }, context: '$response.body' }, '/workflows/0/steps/0/successCriteria/0/type/extra'],
    [{ condition: '$', type: 'xpath', context: '$response.body' }, ''],
    [{ condition: '$', type: { type: 'jsonpath', version: 'draft-goessner-dispatch-jsonpath-00' }, context: '$response.body' }, ''],
  ];
  for (const [criterion, path] of invalidCases) {
    const result = validateArazzo(docWith(criterion));
    if (path === '') {
      assert.equal(result.ok, true, JSON.stringify(criterion));
    } else {
      assert.equal(result.ok, false, JSON.stringify(criterion));
      assert.ok(result.errors.some((e) => e.path === path), `${JSON.stringify(criterion)} -> ${JSON.stringify(result.errors)}`);
    }
  }
  const xpathDoc = compileArazzo(docWith({ condition: '/root', type: 'xpath', context: '$response.body' }));
  assert.throws(
    () => evaluateArazzoCriterion(xpathDoc.workflows.w!.steps[0]!.successCriteria[0]!, {
      statusCode: 200, response: { headers: {}, body: {} }, inputs: {}, steps: {}, workflows: {},
    }),
    isCode(WORKFLOW_ERRORS.ARAZZO_CRITERION),
  );
});

test('workflow steps propagate nested completion and failures and bound nesting depth', async () => {
  const doc = () => ({
    arazzo: '1.0.1',
    info: { title: 'Nested', version: '1' },
    sourceDescriptions: [{ name: 'api', url: 'https://example.test/openapi', type: 'openapi' }],
    workflows: [
      {
        workflowId: 'outer',
        steps: [{
          stepId: 'callInner',
          workflowId: 'inner',
          parameters: [{ name: 'value', value: '$inputs.value' }],
          outputs: { result: '$outputs.doubled' },
        }],
        outputs: { result: '$steps.callInner.outputs.result' },
      },
      {
        workflowId: 'inner',
        steps: [{
          stepId: 'work',
          operationId: 'compute',
          outputs: { doubled: '$response.body#/doubled' },
        }],
        outputs: { doubled: '$steps.work.outputs.doubled' },
      },
    ],
  });
  const ok = await runArazzo(compileArazzo(doc()), 'outer', { value: 4 }, {
    transport: async () => ({ status: 200, body: { doubled: 8 } }),
  });
  assert.equal(ok.status, 'completed');
  assert.deepEqual(ok.output, { result: 8 });
  assert.equal(ok.state.steps.callInner!.statusCode, 200);

  const innerFailed = await runArazzo(compileArazzo(doc()), 'outer', { value: 4 }, {
    transport: async () => ({ status: 503 }),
  });
  assert.equal(innerFailed.status, 'failed');
  assert.equal(innerFailed.fault!.code, WORKFLOW_ERRORS.ARAZZO_FAILED);
  assert.equal(innerFailed.fault!.statusCode, 503);

  const innerDefaultStatus = await runArazzo(compileArazzo(doc()), 'outer', { value: 4 }, {
    transport: async () => ({ status: 500 }),
  });
  assert.equal(innerDefaultStatus.status, 'failed');
  assert.equal(innerDefaultStatus.fault!.statusCode, 500);

  const innerError = await runArazzo(compileArazzo(doc()), 'outer', { value: 4 }, {
    transport: async () => { throw new Error('inner transport failed'); },
  });
  assert.equal(innerError.status, 'failed');
  assert.equal(innerError.fault!.code, WORKFLOW_ERRORS.ARAZZO_FAILED);
  assert.equal(innerError.fault!.statusCode, 500);

  const bigSteps = Array.from({ length: 10001 }, (_, index) => ({
    stepId: `step${index}`, operationId: 'compute',
  }));
  const capped = await runArazzo(compileArazzo({
    arazzo: '1.0.1',
    info: { title: 'Capped', version: '1' },
    sourceDescriptions: [{ name: 'api', url: 'https://example.test/openapi', type: 'openapi' }],
    workflows: [
      { workflowId: 'outer', steps: [{ stepId: 'call', workflowId: 'big' }] },
      { workflowId: 'big', steps: bigSteps },
    ],
  }), 'outer', {}, { transport: async () => ({ status: 200 }) });
  assert.equal(capped.status, 'failed');
  assert.equal(capped.fault!.code, WORKFLOW_ERRORS.ARAZZO_LIMIT);

  const recursive = {
    arazzo: '1.0.1',
    info: { title: 'Loop', version: '1' },
    sourceDescriptions: [{ name: 'api', url: 'https://example.test/openapi', type: 'openapi' }],
    workflows: [
      { workflowId: 'a', steps: [{ stepId: 'toB', workflowId: 'b' }] },
      { workflowId: 'b', steps: [{ stepId: 'toA', workflowId: 'a' }] },
    ],
  };
  const limited = await runArazzo(compileArazzo(recursive), 'a', {}, {
    transport: async () => ({ status: 200 }),
  });
  assert.equal(limited.status, 'failed');
  assert.equal(limited.fault!.code, WORKFLOW_ERRORS.ARAZZO_LIMIT);
});

test('a goto in a workflow with an invalid id reports errors instead of throwing', () => {
  const result = validateArazzo({
    arazzo: '1.0.1',
    info: { title: 'T', version: '1' },
    sourceDescriptions: [{ name: 'api', url: 'https://example.test/openapi.yaml', type: 'openapi' }],
    workflows: [{
      workflowId: 0,
      steps: [{
        stepId: 's1', operationId: 'op',
        onSuccess: [{ name: 'g', type: 'goto', stepId: 's1' }],
      }],
    }],
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.path === '/workflows/0/workflowId'), JSON.stringify(result.errors));
  assert.ok(result.errors.some((e) => e.path === '/workflows/0/steps/0/onSuccess/0/workflowId'), JSON.stringify(result.errors));
});
