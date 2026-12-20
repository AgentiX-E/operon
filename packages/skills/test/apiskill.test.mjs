import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_CATALOG_SCHEMA, API_SKILL_SCHEMA, API_SKILL_ERRORS, API_SKILL_ENVIRONMENT_PARAMETER,
  ARAZZO_VERSION, ApiSkillError, ingestApiSkill, classifyEnvironment, normalizePathTemplate,
  composeSkill, validateSkill, toArazzo,
} from '../src/index.mjs';

const errorOf = (code) => (err) => err instanceof ApiSkillError && err.code === code;

// ── Fixtures ────────────────────────────────────────────────────────────────

const OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'Orders API' },
  servers: [
    { url: 'https://{env}.api.example.com/', description: 'sandbox', variables: { env: { default: 'sandbox' } } },
    { url: 'https://api.example.com', 'x-operon-environment': 'prod' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer' },
      basicAuth: { type: 'http', scheme: 'basic' },
      apiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      apiKeyQuery: { type: 'apiKey', in: 'query', name: 'api_key' },
      oauth2: { type: 'oauth2' },
    },
    parameters: {
      orderId: { name: 'orderId', in: 'path', required: true, schema: { type: 'string', example: 'ord-1' }, description: 'Order id' },
    },
    requestBodies: {
      createOrder: {
        content: {
          'application/json': {
            schema: { type: 'object', example: { item: 'widget', quantity: 1 } },
            examples: { one: { value: { item: 'widget', quantity: 1 } } },
          },
        },
      },
    },
    schemas: {
      Order: { type: 'object', properties: { id: { type: 'string' } } },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    'x-meta': 'not-a-path-item',
    '/orders': {
      parameters: [{ name: 'X-Trace', in: 'header', schema: { type: 'string' } }],
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        description: 'Creates an order for an item.',
        tags: ['orders', 'write'],
        parameters: [{ name: 'X-Trace', in: 'header' }],
        requestBody: { $ref: '#/components/requestBodies/createOrder' },
        responses: {
          '201': {
            description: 'created',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' }, example: { id: 'ord-1' } } },
          },
          '400': { description: 'bad request', content: { 'text/plain': { schema: { type: 'string' } } } },
          '500': { description: 'server error' },
          default: 'ignored?'.length ? { description: 'other' } : null,
        },
      },
      get: {
        summary: 'List orders',
        tags: ['orders', 'read', 7],
        parameters: [{ name: 'page', in: 'query', required: 'true', schema: { type: 'integer' }, example: 2 }, null, { name: 'optional', in: 'query' }],
        security: [],
        responses: { '200': { description: 'ok', content: { 'application/json': { examples: { a: { value: [{ id: 'ord-1' }] } } } } } },
      },
    },
    '/orders/{orderId}': {
      parameters: [{ $ref: '#/components/parameters/orderId' }],
      get: {
        operationId: 'getOrder',
        summary: 'Get one order',
        security: [{ apiKeyHeader: [] }, { bearerAuth: [] }],
        responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', example: { id: 'ord-7' } } } } } },
      },
      delete: {
        operationId: 'deleteOrder',
        security: [{ basicAuth: [] }],
        responses: { '204': { description: 'gone' } },
      },
    },
    '/search': {
      get: {
        operationId: 'searchOrders',
        security: [{ apiKeyQuery: [] }],
        responses: { '200': { description: 'ok' } },
      },
    },
    '/reports': {
      get: {
        operationId: 'getReport',
        security: [{ oauth2: [] }],
        requestBody: { content: {} },
        responses: { '200': { description: 'ok', content: { 'application/json': {} } } },
      },
    },
  },
};

const POSTMAN = {
  info: { name: 'Orders Collection', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  variable: [{ key: 'base_url', value: 'https://sandbox.api.example.com' }],
  auth: { type: 'bearer', bearer: [{ key: 'token', value: 'POSTMAN_SECRET_TOKEN_9f2c' }] },
  event: [{ listen: 'prerequest', script: { exec: ['console.log("POSTMAN_COLLECTION_SCRIPT")'] } }],
  item: [
    {
      name: 'Orders',
      event: [{ listen: 'test', script: { exec: ['// POSTMAN_FOLDER_SCRIPT'] } }],
      auth: { type: 'apikey', apikey: [{ key: 'key', value: 'X-API-Key' }, { key: 'value', value: 'POSTMAN_APIKEY_VALUE' }] },
      item: [
        {
          name: 'Create order',
          event: [{ listen: 'prerequest', script: { exec: [] } }],
          request: {
            method: 'POST',
            url: { raw: '{{base_url}}/orders?dry=1' },
            header: [
              { key: 'Content-Type', value: 'application/json' },
              { key: 'X-Client', value: 'postman' },
              { key: 'X-Off', value: 'ignored', disabled: true },
            ],
            body: { mode: 'raw', raw: '{"item":"widget","quantity":1}', options: { raw: { language: 'json' } } },
            description: { content: 'Postman description' },
          },
          response: [{ code: 201, status: 'Created', body: '{"id":"ord-1"}' }, 'skip-me'],
        },
        {
          name: 'Raw text',
          request: {
            method: 'POST',
            url: 'https://api.example.com/notes',
            header: 'Content-Type: text/plain\nX-Raw: yes',
            body: { mode: 'raw', raw: 'hello' },
          },
        },
        {
          name: 'Form',
          request: {
            method: 'POST',
            url: 'https://api.example.com/forms',
            header: 'X-Form-Header: 1',
            auth: { type: 'noauth' },
            body: { mode: 'urlencoded', urlencoded: [{ key: 'field', value: 'value' }, { key: 'off', value: 'x', disabled: true }] },
          },
        },
        {
          name: 'Multipart',
          request: {
            method: 'POST',
            url: 'https://api.example.com/uploads',
            auth: { type: 'basic', basic: [] },
            body: { mode: 'formdata', formdata: [{ key: 'file', value: 'bytes' }] },
          },
        },
        {
          name: 'Opaque body',
          request: {
            method: 'POST',
            url: 'https://api.example.com/graphql',
            body: { mode: 'graphql', graphql: { query: 'POSTMAN_GRAPHQL_QUERY' } },
          },
        },
        {
          name: 'Fallback key',
          request: {
            method: 'POST',
            url: 'https://api.example.com/fallback-key',
            auth: { type: 'apikey', apikey: [] },
            body: { mode: 'raw' },
          },
        },
        {
          name: 'Introduces virtual host',
          request: { method: 'GET', url: 'https://sandbox.api.example.com/orders/ord-100' },
        },
      ],
    },
  ],
};

const INSOMNIA = {
  _type: 'export',
  resources: [
    { _id: 'wrk', _type: 'workspace', name: 'Orders', parentId: null },
    { _id: 'env1', _type: 'environment', name: 'Base Environment', data: { base_url: 'https://sandbox.api.example.com', token: 'INSOMNIA_ENV_TOKEN_1234' } },
    { _id: 'env2', _type: 'environment', name: 'Prod', data: { base_url: 'https://api.example.com' } },
    { _id: 'env3', _type: 'environment', name: 'Other', data: { base_url: 'https://staging.api.example.com' } },
    {
      _id: 'req1',
      _type: 'request',
      name: 'Create order',
      method: 'POST',
      url: '{{ _.base_url }}/orders',
      description: 'Insomnia description',
      headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'X-Client', value: 'insomnia' }, { name: 'Authorization', value: 'Bearer INSOMNIA_SECRET_TOKEN' }],
      body: { mimeType: 'application/json', text: '{"item":"widget","quantity":1}' },
      preRequestScript: 'console.log("INSOMNIA_PRE_SCRIPT")',
      afterResponseScript: 'console.log("INSOMNIA_AFTER_SCRIPT")',
    },
    {
      _id: 'req2',
      _type: 'request',
      method: 'GET',
      url: '{{ _.base_url }}/orders/{{ _.orderId }}',
      parameters: [{ name: 'verbose', value: '1' }, { name: 'empty', value: '' }, 'skip'],
    },
    { _id: 'grp', _type: 'request_group', name: 'Group', parentId: 'wrk' },
  ],
};

const CURL_CREATE = `curl -X POST 'https://sandbox.api.example.com/orders' \\
  -H 'Content-Type: application/json' \\
  -H 'Authorization: Bearer CURL_SECRET_TOKEN' \\
  -H 'X-Client: curl' \\
  -H 'X-Client: curl-duplicate' \\
  -d '{"item":"widget","quantity":1}'`;

const CURL_EXTRA = [
  'curl https://sanbox.invalid/status -G -H "X-Page: 2"',
  'echo ignored && curl --url https://localhost:4000/orders/:id -u alice:curl_secret_pw_1 -H "Accept: application/json"',
  'curl https://sandbox.api.example.com/forms -F name=value -F bare',
  'curl https://sandbox.api.example.com/form-urlencoded -d a=1 -d b=2',
  'curl https://sandbox.api.example.com/put -X PUT -d "{\\"a\\":1}" -H "Content-Type: application/json"',
  'curl https://sandbox.api.example.com/plain -d hello',
  'curl https://sandbox.api.example.com/cookie -b "sid=CURL_COOKIE_SECRET"',
  'curl --silent --compressed https://sandbox.api.example.com/flags -o out.txt',
  'not-a-curl command',
];

const SAMPLE_RAW = [
  'POST /orders HTTP/1.1',
  'Host: sandbox.api.example.com',
  'Content-Type: application/json',
  'Authorization: Bearer SAMPLE_SECRET_TOKEN',
  '',
  '{"item":"widget","quantity":1}',
  '',
  'HTTP/1.1 201 Created',
  'Content-Type: application/json',
  '',
  '{"id":"ord-1"}',
].join('\n');

const SAMPLE_OBJECT = {
  request: { method: 'GET', path: '/orders/ord-100', headers: { authorization: 'Bearer SAMPLE_OBJECT_SECRET' }, body: '' },
  response: { status: 200, body: '{"id":"ord-100"}' },
};

// ── Ingest: adapters ───────────────────────────────────────────────────────

test('INGEST openapi normalizes operations, refs, auth, servers and environments', () => {
  const catalog = ingestApiSkill({ openapi: [OPENAPI] });
  assert.equal(catalog.schema, API_SKILL_CATALOG_SCHEMA);
  assert.equal(catalog.sources.openapi, 1);
  const byId = new Map(catalog.operations.map((op) => [op.operationId, op]));
  assert.deepEqual([...byId.keys()].sort(), [
    'createOrder', 'deleteOrder', 'getOrder', 'getOrders', 'getReport', 'searchOrders',
  ]);
  const orderIdParam = byId.get('getOrder').parameters.find((p) => p.name === 'orderId');
  assert.deepEqual(orderIdParam, {
    name: 'orderId', in: 'path', required: true, schema: { type: 'string', example: 'ord-1' }, example: 'ord-1', description: 'Order id',
  });
  assert.equal(byId.get('getOrder').responses['200'].example.id, 'ord-7');
  const list = byId.get('getOrders');
  assert.equal(list.parameters.find((p) => p.name === 'page').required, true);
  assert.equal(list.parameters.find((p) => p.name === 'page').example, 2);
  assert.equal(list.parameters.find((p) => p.name === 'X-Trace').in, 'header');
  assert.equal(list.auth, null);
  assert.deepEqual(list.tags, ['orders', 'read']);
  assert.deepEqual(catalog.environments['non-prod'].sources, ['openapi']);
  assert.equal(catalog.environments['non-prod'].baseUrl, 'https://sandbox.api.example.com');
  assert.equal(catalog.environments.prod.baseUrl, 'https://api.example.com');
  assert.deepEqual(catalog.environments.prod.sources, ['openapi']);

  const create = byId.get('createOrder');
  assert.deepEqual(create.auth, { type: 'bearer', headerName: 'Authorization', prefix: 'Bearer', secretRef: '$secrets.BEARER_AUTH' });
  assert.equal(create.parameters.filter((p) => p.name === 'X-Trace').length, 1);
  assert.equal(create.requestBody.contentType, 'application/json');
  assert.equal(create.requestBody.example.item, 'widget');
  assert.equal(create.responses['201'].schema.properties.id.type, 'string');
  assert.equal(create.responses['400'].description, 'bad request');
  assert.equal(create.responses['400'].schema.type, 'string');
  assert.equal(create.responses['500'].example, null);
  assert.equal(create.responses.default.description, 'other');
  assert.equal(create.description, 'Creates an order for an item.');
  assert.deepEqual(create.servers.map((s) => s.environment), ['non-prod', 'prod']);
  assert.equal(byId.get('deleteOrder').auth.type, 'basic');
  assert.equal(byId.get('deleteOrder').auth.prefix, 'Basic');
  assert.equal(byId.get('searchOrders').auth.type, 'apiKey');
  assert.equal(byId.get('searchOrders').auth.name, 'api_key');
  assert.equal(byId.get('searchOrders').auth.in, 'query');
  assert.equal(byId.get('searchOrders').auth.headerName, undefined);
  assert.equal(byId.get('getReport').auth.type, 'bearer');
  assert.equal(byId.get('getReport').requestBody, null);
  assert.equal(byId.get('getReport').responses['200'].schema, null);
  const listed = byId.get('getOrders');
  assert.equal(listed.summary, 'List orders');
  assert.equal(catalog.digest.length, 64);
  assert.equal(Object.isFrozen(catalog), true);
});

test('INGEST openapi rejects malformed documents, remote or cyclic refs and missing schemes', () => {
  assert.throws(() => ingestApiSkill({ openapi: [null] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ openapi: [{ openapi: '2.0', paths: {} }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ openapi: [{ openapi: '3.0.0', paths: [] }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({
    openapi: [{ openapi: '3.0.0', paths: {}, components: { schemas: { A: { $ref: 'https://example.com/a.json' } } } }],
  }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({
    openapi: [{ openapi: '3.0.0', paths: {}, components: { schemas: { A: { $ref: '#/components/schemas/Missing' } } } }],
  }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({
    openapi: [{
      openapi: '3.0.0',
      paths: {},
      components: { schemas: { A: { properties: { self: { $ref: '#/components/schemas/A' } } } } },
    }],
  }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({
    openapi: [{ openapi: '3.0.0', paths: { '/x': { get: { security: [{ nope: [] }], responses: {} } } } }],
  }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({
    openapi: [{ openapi: '3.0.0', info: { title: 'x' }, components: { schemas: { A: { allOf: [{ $ref: '#/info/title/nope' }] } } }, paths: {} }],
  }), errorOf(API_SKILL_ERRORS.INPUT));
  // An operation without operationId derives its identifier; the path prefix
  // from the first server is folded into the template.
  const derived = ingestApiSkill({
    openapi: [{
      openapi: '3.0.0',
      servers: [{ url: 'https://api.example.com' }],
      paths: { '/things/{thingId}/parts': { get: { responses: {} } } },
    }],
  });
  assert.equal(derived.operations[0].operationId, 'getThingsByThingIdParts');
  assert.equal(derived.operations[0].pathTemplate, '/things/{thingId}/parts');
  const prefixed = ingestApiSkill({
    openapi: [{
      openapi: '3.0.0',
      servers: [{ url: 'https://api.example.com/v1' }],
      paths: { '/things': { get: { responses: {} } } },
    }],
  });
  assert.equal(prefixed.operations[0].pathTemplate, '/v1/things');
});

test('INGEST curl tokenizes shell forms, maps auth to refs and quarantines substitutions', () => {
  const catalog = ingestApiSkill({ curl: [CURL_CREATE, ...CURL_EXTRA, 'curl https://sandbox.api.example.com/dynamic -H "X-When: $(date)"'] });
  assert.equal(catalog.sources.curl, CURL_EXTRA.length + 2);
  assert.ok(catalog.ignoredCode.some((entry) => entry.source === 'curl' && entry.kind === 'shell-substitution' && entry.bytes > 0));
  const serialized = JSON.stringify(catalog);
  for (const secret of ['CURL_SECRET_TOKEN', 'curl_secret_pw_1', 'CURL_COOKIE_SECRET', 'date']) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
  const create = catalog.operations.find((op) => op.operationId === 'postOrders' && op.method === 'POST');
  assert.ok(create);
  assert.equal(create.auth.secretRef, '$secrets.AUTHORIZATION');
  assert.equal(create.requestBody.contentType, 'application/json');
  assert.equal(create.requestBody.example.item, 'widget');
  assert.equal(create.parameters.filter((p) => p.name === 'X-Client').length, 1);
  assert.equal(create.parameters.find((p) => p.name === 'X-Client').in, 'header');
  assert.equal(create.provenance[0].source, 'curl');

  const put = catalog.operations.find((op) => op.operationId === 'putPut');
  assert.equal(put.method, 'PUT');
  assert.equal(put.requestBody.contentType, 'application/json');

  const forms = catalog.operations.find((op) => op.operationId === 'postForms');
  assert.equal(forms.requestBody.contentType, 'multipart/form-data');
  assert.deepEqual(forms.requestBody.example, { name: 'value', bare: '' });

  const urlencoded = catalog.operations.find((op) => op.operationId === 'postFormUrlencoded');
  assert.equal(urlencoded.requestBody.contentType, 'application/x-www-form-urlencoded');
  assert.equal(urlencoded.requestBody.example, 'a=1&b=2');

  const plain = catalog.operations.find((op) => op.operationId === 'postPlain');
  assert.equal(plain.requestBody.example, 'hello');

  const cookie = catalog.operations.find((op) => op.operationId === 'getCookie');
  assert.deepEqual(cookie.auth, { type: 'apiKey', headerName: 'Cookie', secretRef: '$secrets.COOKIE' });

  const local = catalog.operations.find((op) => op.operationId === 'getOrdersById');
  assert.equal(local.auth.type, 'basic');
  assert.equal(local.servers[0].environment, 'non-prod');
  assert.equal(local.pathTemplate, '/orders/{id}');

  const flags = catalog.operations.find((op) => op.operationId === 'getFlags');
  assert.equal(flags.method, 'GET');

  const status = catalog.operations.find((op) => op.operationId === 'getStatus');
  assert.equal(status.parameters.find((p) => p.name === 'X-Page').in, 'header');
  assert.equal(status.summary, '');
  assert.equal(status.pathTemplate, '/status');
  assert.equal(catalog.operations.some((op) => op.operationId === 'postDynamic'), false);
});

test('INGEST curl reports malformed commands and keeps the raw text out of the catalog', () => {
  assert.throws(() => ingestApiSkill({ curl: [42] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ curl: ['curl https://api.example.com/x  -H'] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ curl: ['curl'] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ curl: ['curl -X BREW https://api.example.com/x'] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ curl: ['curl api.example.com/x'] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ curl: ['curl https://api.example.com/x -H "no-colon"'] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ curl: [''] }), errorOf(API_SKILL_ERRORS.INPUT));
  const escaped = ingestApiSkill({ curl: ["curl \"https://api.example.com/a\\\"b\" -H 'X-Tag: \"quoted\"'"] });
  assert.equal(escaped.operations[0].pathTemplate, '/a"b');
  assert.equal(escaped.operations[0].parameters.find((p) => p.name === 'X-Tag').in, 'header');

  // Shell edges: a bare origin, an escaped space, a semicolon command
  // separator, a root-relative URL, Basic and scheme-less authorization.
  const edges = ingestApiSkill({
    curl: [
      'curl https://api.example.com',
      'curl https://api.example.com/a?flag&empty=&x=1',
      'curl https://api.example.com/a\\ b',
      'curl https://api.example.com/one;curl https://api.example.com/two',
      'curl /relative',
      'curl https://api.example.com/basic -H "Authorization: Basic dXNlcjpwYXNz"',
      'curl https://api.example.com/plain-auth -H "Authorization: opaque-token-value"',
    ],
  });
  const serialized = JSON.stringify(edges);
  assert.equal(serialized.includes('opaque-token-value'), false);
  assert.equal(serialized.includes('dXNlcjpwYXNz'), false);
  const root = edges.operations.find((op) => op.pathTemplate === '/');
  assert.deepEqual(root.servers, [{ url: 'https://api.example.com', environment: 'prod' }]);
  const flags = edges.operations.find((op) => op.pathTemplate === '/a');
  assert.equal(flags.parameters.find((p) => p.name === 'flag').example, undefined);
  assert.equal(flags.parameters.find((p) => p.name === 'empty').example, undefined);
  const basic = edges.operations.find((op) => op.pathTemplate === '/basic');
  assert.deepEqual(basic.auth, { type: 'basic', headerName: 'Authorization', prefix: 'Basic', secretRef: '$secrets.BASIC_AUTH' });
  const opaque = edges.operations.find((op) => op.pathTemplate === '/plain-auth');
  assert.deepEqual(opaque.auth, { type: 'bearer', headerName: 'Authorization', prefix: '', secretRef: '$secrets.AUTHORIZATION' });
  const relative = edges.operations.find((op) => op.pathTemplate === '/relative');
  assert.deepEqual(relative.servers, []);
  assert.equal(edges.operations.some((op) => op.pathTemplate === '/one'), true);
  assert.equal(edges.operations.some((op) => op.pathTemplate === '/two'), true);
});

test('INGEST postman walks folders, maps auth/body/responses and quarantines events', () => {
  const catalog = ingestApiSkill({ postman: [POSTMAN] });
  assert.equal(catalog.sources.postman, 1);
  const serialized = JSON.stringify(catalog);
  for (const secret of ['POSTMAN_SECRET_TOKEN_9f2c', 'POSTMAN_APIKEY_VALUE', 'POSTMAN_COLLECTION_SCRIPT', 'POSTMAN_FOLDER_SCRIPT']) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
  assert.ok(catalog.ignoredCode.some((entry) => entry.source === 'postman' && entry.kind === 'event-script'));
  const create = catalog.operations.find((op) => op.operationId === 'postOrders');
  assert.equal(create.summary, 'Create order');
  assert.equal(create.description, 'Postman description');
  assert.equal(create.auth.headerName, 'X-API-Key');
  assert.equal(create.auth.secretRef, '$secrets.X_API_KEY');
  assert.equal(create.requestBody.contentType, 'application/json');
  assert.equal(create.requestBody.example.item, 'widget');
  assert.equal(create.responses['201'].example.id, 'ord-1');
  assert.equal(create.parameters.find((p) => p.name === 'dry').in, 'query');
  assert.equal(create.parameters.find((p) => p.name === 'X-Client').in, 'header');

  const raw = catalog.operations.find((op) => op.operationId === 'postNotes');
  assert.equal(raw.requestBody.contentType, 'text/plain');
  assert.equal(raw.requestBody.example, 'hello');
  assert.equal(raw.auth.secretRef, '$secrets.X_API_KEY');
  const collectionAuth = ingestApiSkill({ postman: [{ info: {}, auth: { type: 'bearer' }, item: [{ name: 'x', request: { url: 'https://api.example.com/x' } }] }] });
  assert.equal(collectionAuth.operations[0].auth.secretRef, '$secrets.POSTMAN_TOKEN');

  const form = catalog.operations.find((op) => op.operationId === 'postForms');
  assert.equal(form.requestBody.contentType, 'application/x-www-form-urlencoded');
  assert.deepEqual(form.requestBody.example, { field: 'value' });
  assert.equal(form.auth, null);

  const multipart = catalog.operations.find((op) => op.operationId === 'postUploads');
  assert.equal(multipart.requestBody.contentType, 'multipart/form-data');
  assert.equal(multipart.auth.type, 'basic');

  const opaque = catalog.operations.find((op) => op.operationId === 'postGraphql');
  assert.equal(opaque.requestBody.contentType, 'application/octet-stream');
  assert.equal(opaque.requestBody.example, null);

  const fallback = catalog.operations.find((op) => op.operationId === 'postFallbackKey');
  assert.equal(fallback.auth.headerName, 'X-API-Key');
  assert.equal(fallback.requestBody.example, null);

  const list = catalog.operations.find((op) => op.operationId === 'getOrdersOrd100');
  assert.equal(list.summary, 'Introduces virtual host');
  assert.equal(list.requestBody, null);
});

test('INGEST postman rejects malformed items, urls, headers, methods and auth types', () => {
  const base = () => ({ info: { name: 'C' }, item: [] });
  assert.throws(() => ingestApiSkill({ postman: [null] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ postman: [{ info: {}, item: 'x' }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ postman: [{ ...base(), item: [null] }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ postman: [{ ...base(), item: [{ name: 'no request' }] }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ postman: [{ ...base(), item: [{ name: 'x', request: { method: 'GET' } }] }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ postman: [{ ...base(), item: [{ name: 'x', request: { url: 'https://a.example.com/x', header: 7 } }] }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ postman: [{ ...base(), item: [{ name: 'x', request: { method: 'BREW', url: 'https://a.example.com/x' } }] }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ postman: [{ ...base(), item: [{ name: 'x', request: { url: 'https://a.example.com/x', auth: { type: 'digest' } } }] }] }), errorOf(API_SKILL_ERRORS.INPUT));
  // Relative URLs without a resolved base are rejected by splitUrl.
  assert.throws(() => ingestApiSkill({ postman: [{ ...base(), item: [{ name: 'x', request: { url: 'orders' } }] }] }), errorOf(API_SKILL_ERRORS.INPUT));
  const folderAuth = ingestApiSkill({
    postman: [{
      ...base(),
      item: [{ name: 'f', auth: { type: 'bearer' }, item: [{ name: 'i', request: { url: 'https://api.example.com/items' } }] }],
    }],
  });
  assert.equal(folderAuth.operations[0].auth.secretRef, '$secrets.POSTMAN_TOKEN');
  const invalidHeaderString = ingestApiSkill({
    ...{ postman: [{ ...base(), item: [{ name: 'i', request: { url: 'https://api.example.com/x', header: 'Content-Type: application/json' } }] }] },
  });
  assert.equal(invalidHeaderString.operations[0].parameters.length, 0);
});

test('INGEST insomnia resolves environment base urls, parameters and quarantines scripts', () => {
  const catalog = ingestApiSkill({ insomnia: [INSOMNIA] });
  assert.equal(catalog.sources.insomnia, 1);
  const serialized = JSON.stringify(catalog);
  for (const secret of ['INSOMNIA_SECRET_TOKEN', 'INSOMNIA_PRE_SCRIPT', 'INSOMNIA_AFTER_SCRIPT']) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
  assert.ok(catalog.ignoredCode.some((entry) => entry.kind === 'pre-request-script'));
  assert.ok(catalog.ignoredCode.some((entry) => entry.kind === 'after-response-script'));
  const create = catalog.operations.find((op) => op.operationId === 'postOrders');
  assert.equal(create.description, 'Insomnia description');
  assert.equal(create.auth.secretRef, '$secrets.AUTHORIZATION');
  assert.equal(create.requestBody.contentType, 'application/json');
  assert.equal(create.requestBody.example.item, 'widget');
  assert.equal(create.summary, 'Create order');
  const get = catalog.operations.find((op) => op.operationId === 'getOrdersByOrderId');
  assert.equal(get.parameters.find((p) => p.name === 'verbose').example, '1');
  assert.equal(get.parameters.find((p) => p.name === 'orderId').in, 'path');
  assert.equal(get.requestBody, null);
  assert.equal(catalog.environments['non-prod'].baseUrl, 'https://sandbox.api.example.com');
  assert.equal(catalog.environments.prod.baseUrl, 'https://api.example.com');
  assert.ok(catalog.environments['non-prod'].sources.includes('insomnia'));
});

test('INGEST insomnia rejects malformed exports and requests', () => {
  assert.throws(() => ingestApiSkill({ insomnia: [{}] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ insomnia: [{ resources: [null] }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ insomnia: [{ resources: [{ _type: 'request' }] }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ insomnia: [{ resources: [{ _type: 'request', url: 'https://api.example.com/x', method: 'BREW' }] }] }), errorOf(API_SKILL_ERRORS.INPUT));
  const defaults = ingestApiSkill({ insomnia: [{ resources: [{ _type: 'request', url: 'https://api.example.com/x' }] }] });
  assert.equal(defaults.operations[0].method, 'GET');
  assert.equal(defaults.operations[0].parameters.length, 0);
});

test('INGEST samples handles raw HTTP and structured pairs while stripping credentials', () => {
  const catalog = ingestApiSkill({ samples: [SAMPLE_RAW, SAMPLE_OBJECT] });
  assert.equal(catalog.sources.samples, 2);
  const serialized = JSON.stringify(catalog);
  assert.equal(serialized.includes('SAMPLE_SECRET_TOKEN'), false);
  assert.equal(serialized.includes('SAMPLE_OBJECT_SECRET'), false);
  const post = catalog.operations.find((op) => op.method === 'POST' && op.pathTemplate === '/orders');
  assert.equal(post.requestBody.example.item, 'widget');
  assert.equal(post.auth.secretRef, '$secrets.AUTHORIZATION');
  assert.equal(post.responses['201'].example.id, 'ord-1');
  const get = catalog.operations.find((op) => op.method === 'GET' && op.pathTemplate === '/orders/ord-100');
  assert.equal(get.responses['200'].example.id, 'ord-100');
  assert.equal(get.requestBody, null);
  const rawRequestOnly = ingestApiSkill({ samples: ['GET http://localhost:3000/ping HTTP/1.1\nAccept: */*\n\n'] });
  assert.equal(rawRequestOnly.operations[0].responses['200'], undefined);
  assert.equal(rawRequestOnly.environments['non-prod'].baseUrl, 'http://localhost:3000');
  const pairHeaders = ingestApiSkill({
    samples: [{ request: { url: 'https://api.example.com/x', headers: [['X-A', '1'], { name: 'X-B', value: '2' }] } }],
  });
  assert.equal(pairHeaders.operations[0].parameters.length, 2);
  const numericBody = ingestApiSkill({ samples: [{ request: { url: 'https://api.example.com/x', body: 'x' }, response: { body: 'not json' } }] });
  assert.equal(numericBody.operations[0].requestBody.example, 'x');
  assert.equal(numericBody.operations[0].responses['200'].example, 'not json');
});

test('INGEST samples rejects malformed input', () => {
  assert.throws(() => ingestApiSkill({ samples: [42] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ samples: ['no request line here'] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ samples: [{ request: {} }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ samples: [{ request: { url: '/x', method: 'BREW' } }] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ samples: [{ request: { url: '/x', headers: 7 } }] }), errorOf(API_SKILL_ERRORS.INPUT));
});

test('INGEST adapters cover raw bodies, optional fields and relative URLs', () => {
  const postman = ingestApiSkill({
    postman: [{
      info: { name: 'Edges' },
      variable: [{ key: 7 }, { key: 'empty' }, null],
      item: [
        {
          item: [
            {
              request: {
                method: 'GET',
                url: '/relative/items/{{itemId}}?flag&empty=',
                description: 'plain description',
                headers: [['X-Empty']],
              },
            },
          ],
        },
        { name: 'RawNoType', request: { method: 'POST', url: 'https://api.example.com/raw', body: { mode: 'raw', raw: 'plain' } } },
        { name: 'UrlencodedNoList', request: { method: 'POST', url: 'https://api.example.com/enc', body: { mode: 'urlencoded' } } },
        {
          name: 'FormdataNullField',
          request: {
            method: 'POST',
            url: 'https://api.example.com/form2',
            body: { mode: 'formdata', formdata: [null, { key: 'empty' }] },
          },
        },
        {
          name: 'Responses',
          request: { method: 'GET', url: 'https://api.example.com/resp' },
          response: [{ status: 'OK', body: '{}' }, { code: 404 }],
        },
        { name: 'ApikeyNoArray', request: { method: 'GET', url: 'https://api.example.com/ak', auth: { type: 'apikey' } } },
        { name: 'Relative', request: { method: 'GET', url: '/rel' } },
        { name: 'StringDesc', request: { method: 'GET', url: 'https://api.example.com/sd', description: 'string desc' } },
      ],
    }],
  });
  const relativeItem = postman.operations.find((op) => op.pathTemplate === '/relative/items/{itemId}');
  assert.ok(relativeItem);
  assert.equal(relativeItem.description, 'plain description');
  assert.equal(relativeItem.parameters.find((p) => p.name === 'itemId').in, 'path');
  assert.equal(relativeItem.parameters.find((p) => p.name === 'flag').example, undefined);
  assert.equal(relativeItem.summary, '');
  assert.deepEqual(relativeItem.servers, []);
  const raw = postman.operations.find((op) => op.pathTemplate === '/raw');
  assert.equal(raw.requestBody.contentType, 'text/plain');
  const urlenc = postman.operations.find((op) => op.pathTemplate === '/enc');
  assert.deepEqual(urlenc.requestBody.example, {});
  const form2 = postman.operations.find((op) => op.pathTemplate === '/form2');
  assert.deepEqual(form2.requestBody.example, { empty: '' });
  const responses = postman.operations.find((op) => op.pathTemplate === '/resp');
  assert.equal(responses.responses['200'].example.id, undefined);
  assert.equal(responses.responses['404'].description, '');
  assert.equal(responses.responses['404'].example, null);
  const ak = postman.operations.find((op) => op.pathTemplate === '/ak');
  assert.equal(ak.auth.secretRef, '$secrets.X_API_KEY');
  const rel = postman.operations.find((op) => op.pathTemplate === '/rel');
  assert.deepEqual(rel.servers, []);
  assert.equal(postman.operations.find((op) => op.pathTemplate === '/sd').description, 'string desc');

  const insomnia = ingestApiSkill({
    insomnia: [{
      resources: [
        { _type: 'environment', data: { base_url: 'https://sandbox.api.example.com' } },
        { _type: 'environment', name: 'Dev', data: { base_url: 'https://sandbox.api.example.com' } },
        { _type: 'request', method: 'POST', url: '/relative-ins', body: { text: '{"a":1}' } },
      ],
    }],
  });
  const ins = insomnia.operations.find((op) => op.pathTemplate === '/relative-ins');
  assert.equal(ins.requestBody.contentType, 'application/json');
  assert.equal(ins.requestBody.example.a, 1);
  assert.deepEqual(ins.servers, []);
  assert.equal(insomnia.environments['non-prod'].baseUrl, 'https://sandbox.api.example.com');

  const samples = ingestApiSkill({
    samples: [
      { request: { path: '/items/{itemId}', headers: [['X-Empty']], body: { a: 1 } }, response: { status: 204 } },
    ],
  });
  const sample = samples.operations[0];
  assert.equal(sample.parameters.find((p) => p.name === 'itemId').in, 'path');
  assert.deepEqual(sample.requestBody.example, { a: 1 });
  assert.equal(sample.responses['204'].example, null);
  assert.deepEqual(sample.servers, []);
});

test('INGEST openapi edge shapes cover optional media, schemes and response forms', () => {
  const catalog = ingestApiSkill({
    openapi: [{
      openapi: '3.0.3',
      info: { title: 'Edges' },
      servers: [{ description: 'no url' }, { url: 'https://api.example.com', description: 'prod' }],
      components: { securitySchemes: { httpNoFlavor: { type: 'http' }, bearerAuth: { type: 'http', scheme: 'bearer' } } },
      paths: {
        '/media': {
          post: {
            operationId: 'uploadMedia',
            requestBody: { content: { 'text/plain': { schema: { type: 'string' }, example: 'hi' } } },
            security: [null, {}, { httpNoFlavor: [] }],
            responses: {
              '200': 7,
              '201': { description: 7, content: { 'text/plain': null } },
            },
          },
        },
        '/noresponses': { get: { operationId: 'noResponses', parameters: ['bad', { name: 'p', in: 'query' }] } },
        '/jsonnull': {
          get: {
            operationId: 'nullMedia',
            requestBody: { content: { 'application/json': null } },
            responses: { '200': { description: 'ok', content: { 'application/json': null } } },
          },
        },
      },
    }],
  });
  const media = catalog.operations.find((op) => op.operationId === 'uploadMedia');
  assert.equal(media.requestBody.contentType, 'text/plain');
  assert.equal(media.requestBody.example, 'hi');
  assert.equal(media.auth.type, 'bearer');
  assert.equal(media.auth.prefix, 'Bearer');
  assert.equal(media.responses['201'].description, '');
  assert.equal(media.responses['201'].example, null);
  const noResponses = catalog.operations.find((op) => op.operationId === 'noResponses');
  assert.deepEqual(noResponses.responses, {});
  const nullMedia = catalog.operations.find((op) => op.operationId === 'nullMedia');
  assert.equal(nullMedia.requestBody.example, null);
  assert.equal(nullMedia.responses['200'].example, null);
  assert.deepEqual([...new Set(catalog.operations.flatMap((op) => op.servers.map((s) => s.url)))], ['https://api.example.com']);
});

test('INGEST merges response and body gaps without overwriting stronger data', () => {
  const catalog = ingestApiSkill({
    openapi: [
      {
        openapi: '3.0.0',
        paths: {
          '/a': {
            post: {
              operationId: 'a',
              requestBody: { content: { 'application/json': {} } },
              responses: { '200': { description: '' } },
            },
          },
          '/b': {
            post: {
              operationId: 'b',
              requestBody: { content: { 'application/json': { schema: { type: 'string' }, example: 'x' } } },
              responses: { '201': { description: 'ok', content: { 'application/json': { schema: { type: 'object' }, example: { id: '1' } } } } },
            },
          },
          '/c': {
            post: {
              operationId: 'c',
              requestBody: { content: { '': { schema: { type: 'string' } } } },
              responses: { '200': { description: '', content: { 'application/json': { example: 7 } } } },
            },
          },
        },
      },
      {
        openapi: '3.0.0',
        paths: {
          '/a': {
            post: {
              operationId: 'a',
              requestBody: { content: { 'application/json': { schema: { type: 'string' }, example: 'filled' } } },
              responses: { '200': { description: 'filled' } },
            },
          },
          '/b': {
            post: {
              operationId: 'b',
              responses: { '201': { description: '' }, '500': { description: 'err' } },
            },
          },
          '/c': {
            post: {
              operationId: 'c',
              requestBody: { content: { 'application/json': { schema: { type: 'string' }, example: 'e' } } },
              responses: { '200': { description: 'filled', content: {} } },
            },
          },
        },
      },
    ],
    curl: ["curl -X POST https://api.example.com/a -d '{\"x\":1}'", 'curl -X POST https://api.example.com/c'],
  });
  const a = catalog.operations.find((op) => op.operationId === 'a');
  assert.equal(a.requestBody.example.filled ?? 'filled', 'filled');
  assert.equal(a.responses['200'].description, 'filled');
  const b = catalog.operations.find((op) => op.operationId === 'b');
  assert.equal(b.requestBody.example, 'x');
  assert.equal(b.responses['500'].description, 'err');
  const c = catalog.operations.find((op) => op.operationId === 'c');
  assert.equal(c.requestBody.contentType, 'application/json');
  assert.equal(c.requestBody.example, 'e');
  assert.equal(c.responses['200'].example, 7);
  assert.equal(c.responses['200'].description, 'filled');

  const duplicates = ingestApiSkill({
    openapi: [{
      openapi: '3.0.0',
      paths: {
        '/z': {
          get: { operationId: 'dup', responses: {} },
          post: { operationId: 'dup', responses: {} },
        },
        '/a': { get: { operationId: 'dup', responses: {} } },
      },
    }],
  });
  assert.deepEqual(duplicates.operations.map((op) => `${op.method} ${op.pathTemplate}`), ['GET /a', 'GET /z', 'POST /z']);
});

test('INGEST merges descriptors on method and path shape and records provenance', () => {
  const catalog = ingestApiSkill({
    openapi: [OPENAPI],
    postman: [POSTMAN],
    insomnia: [INSOMNIA],
    curl: [CURL_CREATE, 'curl "https://api.example.com/orders/ord-9" -X GET'],
    samples: [SAMPLE_RAW, SAMPLE_OBJECT],
  });
  const createNodes = catalog.operations.filter((op) => op.method === 'POST' && /^\/orders(\/\{\w+\})?$|^\/orders$/.test(op.pathTemplate));
  const merged = catalog.operations.find((op) => op.operationId === 'createOrder');
  assert.ok(merged);
  assert.equal(merged.pathTemplate, '/orders');
  assert.deepEqual(merged.provenance.map((p) => p.source), ['curl', 'insomnia', 'openapi', 'postman', 'sample'].sort());
  assert.ok(createNodes.length >= 1);
  assert.equal(merged.requestBody.example.item, 'widget');
  assert.equal(merged.auth.secretRef, '$secrets.BEARER_AUTH');
  assert.equal(new Set(merged.parameters.map((p) => `${p.in}:${p.name}`)).size, merged.parameters.length);
  assert.ok(catalog.environments['non-prod'].sources.includes('postman'));
  assert.ok(catalog.environments.prod.sources.includes('insomnia'));
  assert.equal(catalog.sources.curl, 2);
  assert.equal(catalog.digest.length, 64);

  // Template paths from two OpenAPI documents merge even when the first one is
  // concrete and the second is templated; the explicit operationId wins.
  const mergedOpenApi = ingestApiSkill({
    openapi: [
      { openapi: '3.0.0', paths: { '/things/abc': { get: { description: 'concrete', responses: {} } } } },
      { openapi: '3.0.0', paths: { '/things/{thingId}': { get: { operationId: 'getThing', responses: {} } } } },
    ],
  });
  assert.equal(mergedOpenApi.operations.length, 1);
  assert.equal(mergedOpenApi.operations[0].operationId, 'getThing');
  assert.equal(mergedOpenApi.operations[0].pathTemplate, '/things/{thingId}');
  assert.equal(mergedOpenApi.operations[0].description, 'concrete');

  // Different methods or non-template segments are distinct operations.
  const distinct = ingestApiSkill({
    curl: [
      'curl https://api.example.com/v1/orders',
      'curl https://api.example.com/v2/orders',
      'curl -X POST https://api.example.com/v1/orders',
      'curl https://api.example.com/v1/orders/ord-1',
    ],
  });
  assert.equal(distinct.operations.length, 4);

  // Structure-only summary/description filling from a later source.
  const filled = ingestApiSkill({
    postman: [{ info: {}, item: [{ name: 'Create order', request: { method: 'POST', url: 'https://api.example.com/orders' } }] }],
    curl: ['curl -X POST https://api.example.com/orders'],
  });
  assert.equal(filled.operations[0].summary, 'Create order');
  assert.equal(filled.operations[0].provenance.length, 2);
});

test('INGEST environment overrides win and validation rejects malformed input', () => {
  const catalog = ingestApiSkill({
    curl: ['curl https://sandbox.api.example.com/x'],
    overrides: { 'non-prod': 'https://override.example.com/', prod: 'https://prod.example.com' },
  });
  assert.equal(catalog.environments['non-prod'].baseUrl, 'https://override.example.com');
  assert.deepEqual(catalog.environments['non-prod'].sources, ['curl', 'override']);
  assert.equal(catalog.environments.prod.baseUrl, 'https://prod.example.com');

  assert.throws(() => ingestApiSkill(null), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill([]), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ unknown: [] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ curl: 'curl https://api.example.com' }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ overrides: 'non-prod' }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ overrides: { staging: 'https://x.example.com' } }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ overrides: { prod: '' } }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => ingestApiSkill({ overrides: { prod: 7 } }), errorOf(API_SKILL_ERRORS.INPUT));
});

test('INGEST classification and path normalization are explicit and deterministic', () => {
  assert.equal(classifyEnvironment('https://sandbox.api.example.com'), 'non-prod');
  assert.equal(classifyEnvironment('https://api.example.com'), 'prod');
  assert.equal(classifyEnvironment('https://api.example.com', 'non-prod'), 'non-prod');
  assert.equal(normalizePathTemplate('orders/:id/'), '/orders/{id}');
  assert.equal(normalizePathTemplate('https://api.example.com/v1//orders'), '/v1/orders');
  assert.equal(normalizePathTemplate('{{ _.base_url }}/items'), '/{base_url}/items');
  assert.equal(normalizePathTemplate('/'), '/');
  const first = ingestApiSkill({ curl: [CURL_CREATE, ...CURL_EXTRA], postman: [POSTMAN] });
  const second = ingestApiSkill({ postman: [POSTMAN], curl: [CURL_CREATE, ...CURL_EXTRA] });
  assert.equal(first.digest, second.digest);
});

// ── Compose ────────────────────────────────────────────────────────────────

const COMPOSE_SPEC = {
  openapi: '3.0.3',
  info: { title: 'Orders' },
  servers: [{ url: 'https://sandbox.api.example.com' }],
  paths: {
    '/orders': {
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        description: 'Creates an order for an item.',
        requestBody: { content: { 'application/json': { schema: { type: 'object' }, example: { item: 'widget', quantity: 1 } } } },
        responses: { '201': { description: 'created', content: { 'application/json': { example: { id: 'ord-1' } } } } },
      },
      get: { operationId: 'getOrders', summary: 'List orders', responses: { '200': { description: 'ok' } } },
    },
    '/orders/{orderId}': {
      get: {
        operationId: 'getOrder',
        summary: 'Get one order',
        parameters: [{ name: 'orderId', in: 'path', required: true }],
        responses: { '200': { description: 'ok' } },
      },
      delete: {
        operationId: 'deleteOrder',
        summary: 'Delete an order',
        parameters: [{ name: 'orderId', in: 'path', required: true }],
        responses: { '204': { description: 'gone' } },
      },
    },
    '/orders/{orderId}/payments': {
      post: {
        operationId: 'payOrder',
        summary: 'Pay an order',
        parameters: [{ name: 'orderId', in: 'path', required: true }],
        requestBody: { content: { 'application/json': { example: { orderId: 'x', amount: 1 } } } },
        responses: { '200': { description: 'paid' } },
      },
    },
    '/notes': {
      post: {
        operationId: 'createNote',
        summary: 'Create a note',
        requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
        responses: { '201': { description: 'created' } },
      },
    },
  },
};

const CATALOG = ingestApiSkill({ openapi: [COMPOSE_SPEC] });

test('COMPOSE builds an ordered, data-bound skill for a two-clause task', () => {
  const skill = composeSkill({ catalog: CATALOG, task: 'create an order for widget and then pay the order' });
  assert.equal(skill.schema, API_SKILL_SCHEMA);
  assert.equal(skill.environmentParameter, API_SKILL_ENVIRONMENT_PARAMETER);
  assert.equal(skill.steps.length, 2);
  assert.equal(skill.steps[0].operationId, 'createOrder');
  assert.equal(skill.steps[0].safety, 'write');
  assert.deepEqual(skill.steps[0].inputs.body, { item: '{{input.item}}', quantity: '{{input.quantity}}' });
  assert.equal(skill.steps[0].onSuccess[0].type, 'goto');
  assert.equal(skill.steps[0].onSuccess[0].stepId, skill.steps[1].stepId);
  assert.equal(skill.steps[1].onSuccess[0].type, 'end');
  assert.equal(skill.steps[0].onFailure.length, 1);
  assert.deepEqual(skill.steps[0].successCriteria, [{ condition: 'status-in', status: [200, 201, 202] }]);
  assert.equal(skill.name, `${skill.steps[0].stepId}-${skill.steps[1].stepId}`);
  assert.equal(skill.version, '0.1.0');
  assert.equal(skill.inputs.item.type, 'string');
  assert.equal(skill.steps[1].operationId, 'payOrder');
  assert.equal(skill.steps[1].inputs.path.orderId, `{{steps.${skill.steps[0].stepId}.outputs.id}}`);
  assert.equal(skill.steps[1].inputs.body.orderId, `{{steps.${skill.steps[0].stepId}.outputs.id}}`);
  assert.equal(skill.steps[1].inputs.body.amount, '{{input.amount}}');
  assert.equal(validateSkill(skill, CATALOG).ok, true);
  assert.throws(() => { skill.steps.push({}); }, TypeError);

  // A body-less POST keeps an empty body binding; a leading "and then" still
  // splits into one real clause.
  const note = composeSkill({ catalog: CATALOG, task: 'and then create a note' });
  assert.equal(note.steps.length, 1);
  assert.deepEqual(note.steps[0].inputs.body, {});
  assert.equal(note.steps[0].safety, 'write');
});

test('COMPOSE binds path and body ids to producing steps, falls back to inputs and distinguishes read/write', () => {
  const catalog = ingestApiSkill({
    openapi: [{
      openapi: '3.0.3',
      paths: {
        '/movies': {
          get: {
            operationId: 'searchCatalog',
            summary: 'Search movies',
            parameters: [{ name: 'q', in: 'query', required: true }, { name: 'limit', in: 'query' }],
            responses: { '200': { description: 'ok', example: { id: 'x' } } },
          },
        },
        '/movies/{movieId}': {
          put: {
            operationId: 'updateMovie',
            parameters: [{ name: 'movieId', in: 'path', required: true }],
            requestBody: { content: { 'application/json': { example: { movieId: 'm', title: 't' } } } },
            responses: { '200': { description: 'ok' } },
          },
        },
        '/movies/{id}/ratings': {
          head: {
            operationId: 'headRating',
            parameters: [{ name: 'id', in: 'path', required: true }],
            responses: { '200': { description: 'ok' } },
          },
          delete: {
            operationId: 'deleteRating',
            parameters: [{ name: 'id', in: 'path', required: true }],
            responses: { '204': { description: 'gone' } },
          },
        },
        '/external/{external-id}': {
          get: {
            operationId: 'getExternal',
            parameters: [{ name: 'external-id', in: 'path', required: true }],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    }],
  });
  const skill = composeSkill({
    catalog,
    task: 'list movies then update movie then delete rating',
    name: 'movie-flow',
    version: '2.0.0',
    inputs: { extra: { type: 'number' } },
  });
  assert.equal(skill.name, 'movie-flow');
  assert.equal(skill.version, '2.0.0');
  assert.equal(skill.inputs.extra.type, 'number');
  assert.equal(skill.steps.length, 3);
  const [list, update, remove] = skill.steps;
  assert.equal(list.operationId, 'searchCatalog');
  assert.equal(list.safety, 'read');
  assert.deepEqual(list.inputs.query, { q: '{{input.q}}' });
  assert.equal(list.onFailure[0].type, 'retry');
  assert.equal(list.onFailure[0].maxAttempts, 2);
  assert.deepEqual(list.successCriteria[0].status, [200]);
  assert.equal(update.operationId, 'updateMovie');
  assert.equal(update.inputs.path.movieId, `{{steps.${list.stepId}.outputs.id}}`);
  assert.equal(update.inputs.body.movieId, `{{steps.${list.stepId}.outputs.id}}`);
  assert.equal(update.inputs.body.title, '{{input.title}}');
  assert.deepEqual(update.successCriteria[0].status, [200, 204]);
  assert.equal(remove.operationId, 'deleteRating');
  assert.equal(remove.inputs.path.id, `{{steps.${update.stepId}.outputs.id}}`);
  assert.equal(remove.onFailure.length, 1);
  assert.deepEqual(remove.successCriteria[0].status, [200, 204]);

  // First-step path parameters become declared skill inputs; hyphenated names
  // are normalized to valid binding keys.
  const external = composeSkill({ catalog, task: 'fetch external' });
  assert.equal(external.steps[0].operationId, 'getExternal');
  assert.equal(external.steps[0].inputs.path['external-id'], '{{input.external_id}}');
  assert.equal(Object.keys(external.inputs).includes('external_id'), true);

  // A numeric-leading path parameter gets a safe prefix.
  const numeric = ingestApiSkill({ curl: ['curl -I https://api.example.com/items/{1st-id}'] });
  const viaZero = composeSkill({ catalog: numeric, task: 'get items' });
  assert.equal(viaZero.steps[0].inputs.path['1st-id'], '{{input._1st_id}}');
});

test('COMPOSE handles stepId collisions, empty kebab identifiers and unmatched resources', () => {
  const catalog = {
    schema: API_SKILL_CATALOG_SCHEMA,
    operations: [
      { operationId: 'get_Orders', method: 'GET', pathTemplate: '/alpha' },
      { operationId: 'getOrders', method: 'GET', pathTemplate: '/beta' },
      { operationId: '---', method: 'GET', pathTemplate: '/gamma' },
    ],
  };
  const skill = composeSkill({ catalog, task: 'list alpha then list beta' });
  assert.deepEqual(skill.steps.map((s) => s.stepId), ['get-orders', 'get-orders-2']);
  const empty = composeSkill({ catalog, task: 'list gamma' });
  assert.equal(empty.steps[0].stepId, 'step');

  // A path parameter whose resource was never produced binds to an input.
  const widgets = {
    schema: API_SKILL_CATALOG_SCHEMA,
    operations: [
      { operationId: 'listAlpha', method: 'GET', pathTemplate: '/movies', summary: 'alpha', description: '', tags: [], parameters: [], requestBody: null, responses: {}, auth: null, servers: [], provenance: [] },
      { operationId: 'putBeta', method: 'PUT', pathTemplate: '/widgets/{widgetId}', summary: 'beta', description: '', tags: [], parameters: [{ name: 'widgetId', in: 'path', required: true }], requestBody: null, responses: {}, auth: null, servers: [], provenance: [] },
    ],
  };
  const unproduced = composeSkill({ catalog: widgets, task: 'list alpha then update beta' });
  assert.equal(unproduced.steps[1].inputs.path.widgetId, '{{input.widgetId}}');

  // Word stemming and unmatched vocabulary tokens still resolve a clause.
  const stemmed = {
    schema: API_SKILL_CATALOG_SCHEMA,
    operations: [
      { operationId: 'fixBoxes', method: 'POST', pathTemplate: '/fixes', summary: 'boxes class issues', description: '', tags: [], parameters: [], requestBody: null, responses: {}, auth: null, servers: [], provenance: [] },
    ],
  };
  assert.equal(composeSkill({ catalog: stemmed, task: 'list boxes class issues zzz' }).steps[0].operationId, 'fixBoxes');
  assert.throws(() => composeSkill({ catalog: widgets, task: 'payment' }), errorOf(API_SKILL_ERRORS.NO_OPERATION));
  assert.equal(composeSkill({ catalog: CATALOG, task: 'orders' }).steps.length, 1);

  // Punctuation-wrapped and unclosed template fragments normalize safely while
  // keeping every matched path parameter bound.
  const oddCatalog = {
    schema: API_SKILL_CATALOG_SCHEMA,
    operations: [
      { operationId: 'oddPath', method: 'GET', pathTemplate: '/odd/{--movieId--}/{---}/{unclosed', summary: 'odd path', description: '', tags: [], parameters: [], requestBody: null, responses: {}, auth: null, servers: [], provenance: [] },
    ],
  };
  const odd = composeSkill({ catalog: oddCatalog, task: 'odd path' });
  assert.equal(odd.steps[0].inputs.path['--movieId--'], '{{input.__movieId__}}');
  assert.equal(odd.steps[0].inputs.path['---'], '{{input.___}}');
  assert.equal(validateSkill(odd, oddCatalog).ok, true);
});

test('COMPOSE rejects malformed options, empty catalogs and unmatched or empty clauses', () => {
  assert.throws(() => composeSkill(null), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => composeSkill({ catalog: null, task: 'x' }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => composeSkill({ catalog: { schema: 'nope', operations: [] }, task: 'x' }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => composeSkill({ catalog: CATALOG, task: '   ' }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => composeSkill({ catalog: CATALOG, task: 7 }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => composeSkill({ catalog: CATALOG, task: 'list orders', name: '' }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => composeSkill({ catalog: CATALOG, task: 'list orders', version: 2 }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => composeSkill({ catalog: CATALOG, task: 'list orders', inputs: [] }), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => composeSkill({ catalog: { schema: API_SKILL_CATALOG_SCHEMA, operations: [] }, task: 'list orders' }), errorOf(API_SKILL_ERRORS.NO_OPERATION));
  assert.throws(() => composeSkill({ catalog: CATALOG, task: 'then the' }), errorOf(API_SKILL_ERRORS.NO_OPERATION));
  assert.throws(() => composeSkill({ catalog: CATALOG, task: 'zebra stripes' }), errorOf(API_SKILL_ERRORS.NO_OPERATION));
  const single = { schema: API_SKILL_CATALOG_SCHEMA, operations: [CATALOG.operations.find((op) => op.operationId === 'getOrders')] };
  assert.throws(() => composeSkill({ catalog: single, task: 'list orders then list orders' }), errorOf(API_SKILL_ERRORS.NO_OPERATION));
});

// ── Validate ───────────────────────────────────────────────────────────────

const VALID_SKILL = () => {
  const skill = composeSkill({ catalog: CATALOG, task: 'create an order for widget' });
  return JSON.parse(JSON.stringify(skill));
};

test('VALIDATE enforces structure, operations, bindings and cycles with typed codes', () => {
  const catalog = { schema: API_SKILL_CATALOG_SCHEMA, operations: CATALOG.operations };
  assert.deepEqual(validateSkill(VALID_SKILL(), catalog), { ok: true, steps: 1 });
  assert.throws(() => validateSkill(null, catalog), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => validateSkill({ schema: 'nope', steps: [], inputs: {} }, catalog), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => validateSkill({ schema: API_SKILL_SCHEMA, steps: [{}], inputs: {} }, catalog), errorOf(API_SKILL_ERRORS.INPUT));
  assert.throws(() => validateSkill(VALID_SKILL(), null), errorOf(API_SKILL_ERRORS.INPUT));

  const duplicate = VALID_SKILL();
  duplicate.steps.push({ ...JSON.parse(JSON.stringify(duplicate.steps[0])) });
  assert.throws(() => validateSkill(duplicate, catalog), errorOf(API_SKILL_ERRORS.INPUT));

  const missingStepId = VALID_SKILL();
  missingStepId.steps[0].stepId = '';
  assert.throws(() => validateSkill(missingStepId, catalog), errorOf(API_SKILL_ERRORS.INPUT));

  const badStep = VALID_SKILL();
  badStep.steps[0] = null;
  assert.throws(() => validateSkill(badStep, catalog), errorOf(API_SKILL_ERRORS.INPUT));

  const unknown = VALID_SKILL();
  unknown.steps[0].operationId = 'nope';
  assert.throws(() => validateSkill(unknown, catalog), errorOf(API_SKILL_ERRORS.UNKNOWN_OPERATION));

  const wrongMethod = VALID_SKILL();
  wrongMethod.steps[0].method = 'GET';
  assert.throws(() => validateSkill(wrongMethod, catalog), errorOf(API_SKILL_ERRORS.UNKNOWN_OPERATION));

  const two = VALID_SKILL();
  two.steps = [
    {
      ...JSON.parse(JSON.stringify(two.steps[0])),
      stepId: 'a',
      onSuccess: [{ name: 'next', type: 'goto', stepId: 'b' }],
    },
    {
      ...JSON.parse(JSON.stringify(two.steps[0])),
      stepId: 'b',
      inputs: { path: {}, query: {}, body: { link: '{{steps.a.outputs.id}}' } },
    },
  ];
  assert.equal(validateSkill(two, catalog).ok, true);

  const forward = JSON.parse(JSON.stringify(two));
  forward.steps[0].inputs.body.link = '{{steps.b.outputs.id}}';
  assert.throws(() => validateSkill(forward, catalog), errorOf(API_SKILL_ERRORS.CYCLE));

  const self = JSON.parse(JSON.stringify(two));
  self.steps[0].inputs.body.link = '{{steps.a.outputs.id}}';
  assert.throws(() => validateSkill(self, catalog), errorOf(API_SKILL_ERRORS.CYCLE));

  const unknownStep = JSON.parse(JSON.stringify(two));
  unknownStep.steps[1].inputs.body.link = '{{steps.zzz.outputs.id}}';
  assert.throws(() => validateSkill(unknownStep, catalog), errorOf(API_SKILL_ERRORS.UNRESOLVED_BINDING));

  const unknownOutput = JSON.parse(JSON.stringify(two));
  unknownOutput.steps[1].inputs.body.link = '{{steps.a.outputs.missing}}';
  assert.throws(() => validateSkill(unknownOutput, catalog), errorOf(API_SKILL_ERRORS.UNRESOLVED_BINDING));

  const noExtract = JSON.parse(JSON.stringify(two));
  delete noExtract.steps[0].extract;
  assert.throws(() => validateSkill(noExtract, catalog), errorOf(API_SKILL_ERRORS.UNRESOLVED_BINDING));

  const unknownInput = JSON.parse(JSON.stringify(two));
  unknownInput.steps[1].inputs.body.link = '{{input.nope}}';
  assert.throws(() => validateSkill(unknownInput, catalog), errorOf(API_SKILL_ERRORS.UNRESOLVED_BINDING));

  const malformed = JSON.parse(JSON.stringify(two));
  malformed.steps[1].inputs.body.link = '{{secrets.TOKEN}}';
  assert.throws(() => validateSkill(malformed, catalog), errorOf(API_SKILL_ERRORS.UNRESOLVED_BINDING));

  // A path parameter without a string binding is unresolved; an operation with
  // path parameters and an absent step.inputs object is unresolved as well.
  const unbound = JSON.parse(JSON.stringify(VALID_SKILL()));
  unbound.steps[0].inputs.path = {};
  unbound.steps[0].operationId = 'getOrder';
  unbound.steps[0].method = 'GET';
  unbound.steps[0].path = '/orders/{orderId}';
  assert.throws(() => validateSkill(unbound, catalog), errorOf(API_SKILL_ERRORS.UNRESOLVED_BINDING));

  const bareStepInputs = JSON.parse(JSON.stringify(VALID_SKILL()));
  bareStepInputs.steps[0].operationId = 'getOrder';
  bareStepInputs.steps[0].method = 'GET';
  bareStepInputs.steps[0].path = '/orders/{orderId}';
  bareStepInputs.steps[0].inputs = { query: {} };
  assert.throws(() => validateSkill(bareStepInputs, catalog), errorOf(API_SKILL_ERRORS.UNRESOLVED_BINDING));

  // A step without inputs still validates for an operation without path
  // parameters; non-string scalars and nested containers are walked.
  const noStepInputs = JSON.parse(JSON.stringify(VALID_SKILL()));
  delete noStepInputs.steps[0].inputs;
  assert.equal(validateSkill(noStepInputs, catalog).ok, true);

  const nested = JSON.parse(JSON.stringify(two));
  nested.steps[1].inputs.body = { items: [{ id: '{{steps.a.outputs.id}}' }], count: 3 };
  assert.equal(validateSkill(nested, catalog).ok, true);
  nested.steps[1].inputs.body.items[0].id = '{{input.nope}}';
  assert.throws(() => validateSkill(nested, catalog), errorOf(API_SKILL_ERRORS.UNRESOLVED_BINDING));
});

test('VALIDATE rejects inline code and credential-shaped literals', () => {
  const catalog = { schema: API_SKILL_CATALOG_SCHEMA, operations: CATALOG.operations };
  const withScript = VALID_SKILL();
  withScript.steps[0].inputs.body.script = 'run()';
  assert.throws(() => validateSkill(withScript, catalog), errorOf(API_SKILL_ERRORS.INLINE_CODE));

  const withCode = VALID_SKILL();
  withCode.inputs.eval = 'x';
  assert.throws(() => validateSkill(withCode, catalog), errorOf(API_SKILL_ERRORS.INLINE_CODE));

  const withHeader = VALID_SKILL();
  withHeader.inputs.authorization = { type: 'string' };
  assert.throws(() => validateSkill(withHeader, catalog), errorOf(API_SKILL_ERRORS.SECRET_LITERAL));

  const withBearer = VALID_SKILL();
  withBearer.inputs.token = { type: 'string', example: 'Bearer abc12345' };
  assert.throws(() => validateSkill(withBearer, catalog), errorOf(API_SKILL_ERRORS.SECRET_LITERAL));

  const withToken = VALID_SKILL();
  withToken.inputs.token = { type: 'string', example: 'ghp_abcdef123456' };
  assert.throws(() => validateSkill(withToken, catalog), errorOf(API_SKILL_ERRORS.SECRET_LITERAL));

  const secretArray = VALID_SKILL();
  secretArray.inputs.tokens = ['Basic dXNlcjpwYXNz'];
  assert.throws(() => validateSkill(secretArray, catalog), errorOf(API_SKILL_ERRORS.SECRET_LITERAL));

  const numeric = VALID_SKILL();
  numeric.steps[0].inputs.body.quantity = 1;
  assert.equal(validateSkill(numeric, catalog).ok, true);
});

// ── Arazzo ─────────────────────────────────────────────────────────────────

test('ARAZZO exports a validated skill with runtime expressions, outputs and transitions', () => {
  const skill = composeSkill({ catalog: CATALOG, task: 'create an order then get the order', name: 'order-flow' });
  const arazzo = toArazzo(skill, CATALOG);
  assert.equal(arazzo.arazzo, ARAZZO_VERSION);
  assert.equal(arazzo.info.title, 'order-flow');
  assert.equal(arazzo.sourceDescriptions[0].type, CATALOG.schema);
  const workflow = arazzo.workflows[0];
  assert.equal(workflow.workflowId, 'order-flow');
  assert.equal(workflow.summary, skill.task);
  assert.equal(workflow.inputs, skill.inputs);
  assert.equal(workflow.steps.length, 2);
  const [create, get] = workflow.steps;
  assert.equal(create.stepId, skill.steps[0].stepId);
  assert.equal(create.requestBody.contentType, 'application/json');
  assert.equal(create.requestBody.payload.item, '$input.item');
  assert.equal(create.outputs.id, '$response.body#/id');
  assert.deepEqual(create.successCriteria, [{ condition: 'status-in', status: [200, 201, 202] }]);
  assert.equal(create.onSuccess[0].type, 'goto');
  assert.ok(get.parameters.some((p) => p.in === 'path' && p.value === `$steps.${create.stepId}.outputs.id`));

  // A parameterless, bodyless GET step omits parameters and requestBody.
  const bareCatalog = {
    schema: API_SKILL_CATALOG_SCHEMA,
    operations: [{ operationId: 'ping', method: 'GET', pathTemplate: '/ping', summary: '', description: '', tags: [], parameters: [], requestBody: null, responses: {}, auth: null, servers: [], provenance: [] }],
  };
  const bare = composeSkill({ catalog: bareCatalog, task: 'ping' });
  const bareStep = toArazzo(bare, bareCatalog).workflows[0].steps[0];
  assert.equal('parameters' in bareStep, false);
  assert.equal('requestBody' in bareStep, false);

  // Query parameters, embedded expressions, nested payload values, non-string
  // values and a catalog operation without a request body all round-trip.
  const queryCatalog = ingestApiSkill({
    openapi: [{
      openapi: '3.0.0',
      paths: {
        '/search': {
          get: {
            operationId: 'searchThings',
            parameters: [{ name: 'page', in: 'query', required: true }],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    }],
  });
  const querySkill = composeSkill({ catalog: queryCatalog, task: 'list things' });
  const crafted = JSON.parse(JSON.stringify(querySkill));
  crafted.inputs.extra = { type: 'number' };
  crafted.steps[0].inputs.query = { page: 'top-{{input.extra}}', count: 3 };
  crafted.steps[0].inputs.body = { wrapped: ['{{input.extra}}'], nested: { item: '{{input.page}}' }, label: 'x-{{input.extra}}-y', count: 4 };
  crafted.steps[0].extract.outputs = { id: 'body.items.0.id', raw: 'value' };
  delete crafted.steps[0].onSuccess;
  const craftedStep = toArazzo(crafted, queryCatalog).workflows[0].steps[0];
  assert.equal(craftedStep.parameters[0].value, 'top-{$input.extra}');
  assert.equal(craftedStep.parameters[1].value, 3);
  assert.deepEqual(craftedStep.requestBody, {
    payload: { wrapped: ['$input.extra'], nested: { item: '$input.page' }, label: 'x-{$input.extra}-y', count: 4 },
  });
  assert.equal(craftedStep.outputs.id, '$response.body#/items/0/id');
  assert.equal(craftedStep.outputs.raw, '$response.body#/value');
  assert.equal(craftedStep.onSuccess, undefined);

  // Strings without expressions and malformed brace fragments pass through
  // unchanged, while multiple valid expressions in one string all rewrite.
  const tricky = JSON.parse(JSON.stringify(querySkill));
  tricky.inputs.extra = { type: 'number' };
  tricky.steps[0].inputs.query = {
    plain: 'no-expr', open: 'x{{a', brace: 'x{{a}y', empty: 'x{{}}', empty0: '{{}}', two: '{{input.extra}}{{input.extra}}',
  };
  tricky.steps[0].extract.outputs = { id: 'body.id' };
  const trickyStep = toArazzo(tricky, queryCatalog).workflows[0].steps[0];
  assert.deepEqual(
    trickyStep.parameters.map((p) => p.value),
    ['no-expr', 'x{{a', 'x{{a}y', 'x{{}}', '{{}}', '{$input.extra}{$input.extra}'],
  );
});

test('INGEST covers remaining adapter forms: api-key headers, --form and raw body languages', () => {
  const catalog = ingestApiSkill({
    curl: [
      "curl --form upload=@a.txt -H 'X-API-Key: CURL_KEY' https://api.example.com/upload",
      "curl -H 'Cookie: sid=1' https://api.example.com/session",
    ],
    postman: [
      {
        info: { name: 'Raw', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
        item: [
          {
            name: 'JsonRaw',
            request: {
              method: 'POST',
              header: [],
              body: { mode: 'raw', raw: '{"a":1}', options: { raw: { language: 'json' } } },
              url: { raw: 'https://api.example.com/json-raw' },
            },
          },
          {
            name: 'TextRaw',
            request: {
              method: 'POST',
              header: [],
              body: { mode: 'raw', raw: 'plain text' },
              url: { raw: 'https://api.example.com/text-raw' },
            },
          },
          {
            name: 'TypedRaw',
            request: {
              method: 'POST',
              header: [{ key: 'Content-Type', value: 'text/csv' }],
              body: { mode: 'raw', raw: 'a,b' },
              url: { raw: 'https://api.example.com/typed-raw' },
            },
          },
        ],
      },
    ],
  });
  const upload = catalog.operations.find((op) => op.pathTemplate === '/upload');
  assert.deepEqual(upload.auth, { type: 'apiKey', headerName: 'X-API-Key', secretRef: '$secrets.API_KEY' });
  assert.equal(upload.requestBody.contentType, 'multipart/form-data');
  const session = catalog.operations.find((op) => op.pathTemplate === '/session');
  assert.deepEqual(session.auth, { type: 'apiKey', headerName: 'Cookie', secretRef: '$secrets.COOKIE' });
  const jsonRaw = catalog.operations.find((op) => op.pathTemplate === '/json-raw');
  assert.equal(jsonRaw.requestBody.contentType, 'application/json');
  assert.deepEqual(jsonRaw.requestBody.example, { a: 1 });
  const textRaw = catalog.operations.find((op) => op.pathTemplate === '/text-raw');
  assert.equal(textRaw.requestBody.contentType, 'text/plain');
  assert.equal(textRaw.requestBody.example, 'plain text');
  const typedRaw = catalog.operations.find((op) => op.pathTemplate === '/typed-raw');
  assert.equal(typedRaw.requestBody.contentType, 'text/csv');
  assert.equal(typedRaw.requestBody.example, 'a,b');

  // A credential-shaped header on a Postman request folds into an auth
  // reference instead of being consumed and dropped.
  const headerAuth = ingestApiSkill({
    postman: [{
      info: { name: 'HeaderAuth' },
      item: [{
        name: 'Keyed',
        request: {
          method: 'GET',
          header: [{ key: 'X-API-Key', value: 'POSTMAN_HEADER_SECRET' }],
          url: { raw: 'https://api.example.com/keyed' },
        },
      }],
    }],
  });
  const keyed = headerAuth.operations.find((op) => op.pathTemplate === '/keyed');
  assert.deepEqual(keyed.auth, { type: 'apiKey', headerName: 'X-API-Key', secretRef: '$secrets.API_KEY' });
  assert.equal(JSON.stringify(headerAuth).includes('POSTMAN_HEADER_SECRET'), false);
});
