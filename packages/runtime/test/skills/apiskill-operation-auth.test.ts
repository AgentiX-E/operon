import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, evaluateSkill, resolveOperationAuth, resolveOperationHeaders,
  executionIsCurrent,
  buildReleaseChangeSet, createReleaseHub, requestRelease, decideRelease, executeReleasedSkill,
  fingerprintCredential, createStaffProxy, createStaffProxyClient, ingestApiSkill,
} from '../../dist/skills/index.js';
import type { ApiCatalog } from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createMemoryWhitelistStore, createEgressPolicy } = __sandbox;

type Hit = { method: string; url: string; headers: Record<string, string | string[] | undefined> };
type TransportRequest = {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
};

const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;
const isCode = (code: string) => (err: unknown): boolean => (err as { code?: string }).code === code;

async function withJsonServer() {
  const hits: Hit[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = req.url ?? '/';
      hits.push({ method: req.method ?? '', url, headers: req.headers });
      if (req.method === 'POST' && (url === '/orders' || url.startsWith('/orders?'))) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'ord-1' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  let connections = 0;
  server.on('connection', () => { connections += 1; });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    hits,
    connections: () => connections,
    close: () => new Promise<void>((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** Real HTTP transport whose hostnames map to local test listeners. */
function dialTransport(routes: Record<string, number>) {
  return {
    request(req: TransportRequest) {
      return new Promise((resolve, reject) => {
        const url = new URL(req.url);
        const port = routes[url.hostname];
        const body = req.body === null || req.body === undefined
          ? null
          : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
        const headers: Record<string, string | number> = { ...req.headers, connection: 'close' };
        if (body !== null) {
          headers['content-type'] = headers['content-type'] ?? 'application/json';
          headers['content-length'] = Buffer.byteLength(body);
        }
        const client = httpRequest({
          hostname: '127.0.0.1',
          port,
          path: `${url.pathname}${url.search}`,
          method: req.method,
          headers,
          timeout: req.timeoutMs as number,
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown = text;
            try { parsed = JSON.parse(text); } catch { /* keep text */ }
            resolve({ status: res.statusCode, headers: res.headers, body: parsed });
          });
        });
        client.on('timeout', () => {
          const err = new Error('timed out');
          (err as Error & { code?: string }).code = 'ETIMEDOUT';
          client.destroy(err);
        });
        client.on('error', reject);
        if (body !== null) client.write(body);
        client.end();
      });
    },
  };
}

function orderOpenApi(securitySchemes: Record<string, unknown>) {
  return {
    openapi: '3.0.3',
    info: { title: 'Orders API' },
    servers: [{ url: 'https://sandbox.orders.example.com' }],
    components: { securitySchemes },
    security: [{ bearerAuth: [] }],
    paths: {
      '/orders': {
        post: {
          operationId: 'createOrder',
          security: Object.keys(securitySchemes).map((name) => ({ [name]: [] })),
          requestBody: {
            content: { 'application/json': { schema: { type: 'object' }, example: { item: 'x' } } },
          },
          responses: {
            200: {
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
    },
  };
}

function orderSkill() {
  return {
    schema: API_SKILL_SCHEMA,
    name: 'order-flow',
    version: '1.0.0',
    task: 'create an order',
    inputs: { item: 'widget' },
    steps: [
      {
        stepId: 'create',
        operationId: 'createOrder',
        method: 'POST',
        path: '/orders',
        inputs: { path: {}, query: {}, body: { item: '{{input.item}}' } },
        extract: { outputs: { id: 'body.id' } },
        successCriteria: [{ condition: 'status-in', status: [200] }],
        onSuccess: [],
        onFailure: [],
      },
    ],
  };
}

test('operation auth is injected at the proxy boundary for evaluation and released prod execution', async () => {
  const nonProd = await withJsonServer();
  const prod = await withJsonServer();
  try {
    const catalog = ingestApiSkill({
      openapi: [orderOpenApi({ bearerAuth: { type: 'http', scheme: 'bearer' } })],
      overrides: {
        'non-prod': `http://sandbox.orders.test:${nonProd.port}`,
        prod: `http://orders.test:${prod.port}`,
      },
    });
    const operation = catalog.operations.find((entry: { operationId: string }) => entry.operationId === 'createOrder');
    assert.ok(operation !== undefined);
    assert.deepEqual(operation.auth, {
      type: 'bearer', headerName: 'Authorization', prefix: 'Bearer', secretRef: '$secrets.BEARER_AUTH',
    });
    const skill = orderSkill();

    const store = createMemoryWhitelistStore();
    store.upsert({
      host: 'sandbox.orders.test',
      port: nonProd.port,
      methods: ['POST'],
      expiresAt: null,
      grantedBy: 'apiskill-eval',
      note: 'evaluation',
    });
    const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }), now: () => 1000 });
    const proxy = createStaffProxy({
      policy,
      transport: dialTransport({ 'sandbox.orders.test': nonProd.port, 'orders.test': prod.port }),
      credentials: { alice: fingerprintCredential('alice', 'good') },
      now: () => 1000,
    });
    assert.equal(proxy.open({ sessionId: 'eval-1', principal: 'alice', token: 'good' }).ok, true);
    const client = createStaffProxyClient(proxy, { sessionId: 'eval-1' });

    const evaluation = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: { BEARER_AUTH: 'tok-secret' }, proxy: client,
    });
    assert.equal(evaluation.pass, true);
    assert.equal(evaluation.error, null);
    assert.deepEqual(evaluation.outputs, { create: { id: 'ord-1' } });
    assert.equal(nonProd.hits.length, 1);
    assert.equal(nonProd.hits[0]!.headers.authorization, 'Bearer tok-secret');
    assert.equal(JSON.stringify(evaluation).includes('tok-secret'), false);
    assert.equal(proxy.auditJsonl().includes('tok-secret'), false);

    // Missing secret fails closed before the proxy is called or a socket opens.
    const connectionsBefore = nonProd.connections();
    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: {}, proxy: client,
    }), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
      && (err as { details: { ref: string } }).details.ref === 'BEARER_AUTH');
    assert.equal(nonProd.hits.length, 1);
    assert.equal(nonProd.connections(), connectionsBefore);
    assert.equal(proxy.audit().length, 1);

    // The released Prod execution path resolves the same descriptor.
    const changeSet = buildReleaseChangeSet({
      skill, catalog, evaluation, requestedBy: 'alice', at: '2026-12-27T00:00:00Z',
    });
    const hub = createReleaseHub();
    const task = requestRelease({ hub, changeSet });
    decideRelease({
      hub, taskId: task.taskId, whitelistStore: store,
      answer: { revision: 1, verdict: 'approve', by: 'human:alice' },
    });
    const execution = await executeReleasedSkill({
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' }, secrets: { BEARER_AUTH: 'tok-secret' },
    });
    assert.equal(execution.ok, true);
    assert.equal(execution.error, null);
    assert.deepEqual(execution.outputs, { create: { id: 'ord-1' } });
    assert.equal(prod.hits.length, 1);
    assert.equal(prod.hits[0]!.headers.authorization, 'Bearer tok-secret');
    assert.equal(JSON.stringify(execution).includes('tok-secret'), false);
    assert.equal(proxy.auditJsonl().includes('tok-secret'), false);
  } finally {
    await nonProd.close();
    await prod.close();
  }
});

test('query and cookie auth placements reach the upstream request', async () => {
  const server = await withJsonServer();
  try {
    const queryCatalog = ingestApiSkill({
      openapi: [orderOpenApi({ queryKey: { type: 'apiKey', in: 'query', name: 'api_key' } })],
      overrides: { 'non-prod': `http://sandbox.orders.test:${server.port}` },
    });
    const store = createMemoryWhitelistStore();
    store.upsert({
      host: 'sandbox.orders.test',
      port: server.port,
      methods: ['POST'],
      expiresAt: null,
      grantedBy: 'apiskill-eval',
      note: 'evaluation',
    });
    const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }), now: () => 1000 });
    const proxy = createStaffProxy({
      policy,
      transport: dialTransport({ 'sandbox.orders.test': server.port }),
      credentials: { alice: fingerprintCredential('alice', 'good') },
      now: () => 1000,
    });
    assert.equal(proxy.open({ sessionId: 'eval-q', principal: 'alice', token: 'good' }).ok, true);
    const client = createStaffProxyClient(proxy, { sessionId: 'eval-q' });
    const skill = orderSkill();
    const evaluation = await evaluateSkill({
      skill, catalog: queryCatalog, inputs: { item: 'widget' }, secrets: { QUERY_KEY: 'q-secret' }, proxy: client,
    });
    assert.equal(evaluation.pass, true);
    assert.equal(server.hits.length, 1);
    assert.equal(server.hits[0]!.url, '/orders?api_key=q-secret');

    const cookieCatalog = ingestApiSkill({
      openapi: [orderOpenApi({ cookieKey: { type: 'apiKey', in: 'cookie', name: 'session' } })],
      overrides: { 'non-prod': `http://sandbox.orders.test:${server.port}` },
    });
    const cookieEvaluation = await evaluateSkill({
      skill, catalog: cookieCatalog, inputs: { item: 'widget' }, secrets: { COOKIE_KEY: 'c-secret' }, proxy: client,
    });
    assert.equal(cookieEvaluation.pass, true);
    assert.equal(server.hits.length, 2);
    assert.equal(server.hits[1]!.headers.cookie, 'session=c-secret');
    assert.equal(proxy.auditJsonl().includes('q-secret'), false);
    assert.equal(proxy.auditJsonl().includes('c-secret'), false);
  } finally {
    await server.close();
  }
});

test('resolveOperationAuth covers every descriptor branch and fails closed on malformed input', () => {
  assert.deepEqual(resolveOperationAuth(null), { headers: {}, query: {} });
  assert.deepEqual(resolveOperationAuth({ auth: null }), { headers: {}, query: {} });
  assert.deepEqual(resolveOperationAuth({}, { T: 'v' }), { headers: {}, query: {} });

  const bearer = resolveOperationAuth(
    { auth: { type: 'bearer', headerName: 'Authorization', prefix: 'Bearer', secretRef: '$secrets.T' } },
    { T: 'token' },
  );
  assert.deepEqual(bearer, { headers: { Authorization: 'Bearer token' }, query: {} });
  assert.equal(Object.isFrozen(bearer), true);
  assert.equal(Object.isFrozen(bearer.headers), true);

  assert.deepEqual(resolveOperationAuth(
    { auth: { type: 'apiKey', headerName: 'X-API-Key', prefix: '', secretRef: '$secrets.T' } },
    { T: 'plain' },
  ), { headers: { 'X-API-Key': 'plain' }, query: {} });

  assert.deepEqual(resolveOperationAuth(
    { auth: { type: 'apiKey', in: 'header', name: 'X-Trace', secretRef: '$secrets.T' } },
    { T: 'trace' },
  ), { headers: { 'X-Trace': 'trace' }, query: {} });

  assert.deepEqual(resolveOperationAuth(
    { auth: { type: 'apiKey', in: 'query', name: 'key', prefix: 'K', secretRef: '$secrets.T' } },
    { T: 'q' },
  ), { headers: {}, query: { key: 'K q' } });

  assert.deepEqual(resolveOperationAuth(
    { auth: { type: 'apiKey', in: 'cookie', name: 'sid', secretRef: '$secrets.T' } },
    { T: 'c' },
  ), { headers: { cookie: 'sid=c' }, query: {} });

  const missing = (secrets: Record<string, unknown>, auth: Record<string, unknown> = { secretRef: '$secrets.T' }) => {
    assert.throws(() => resolveOperationAuth({ auth }, secrets), (err: unknown) =>
      codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
      && (err as { details: { ref: string } }).details.ref === 'T');
  };
  missing({});
  missing({ T: '' });
  missing({ T: 7 });
  assert.throws(() => resolveOperationAuth(
    { auth: { secretRef: '$secrets.T', headerName: 'Authorization' } },
    { T: 'a\nb' },
  ), isCode(API_SKILL_ERRORS.INPUT));

  const invalid = (auth: unknown) => {
    assert.throws(() => resolveOperationAuth({ auth }, { T: 'v' }), isCode(API_SKILL_ERRORS.INPUT));
  };
  invalid({});
  invalid({ secretRef: 'secrets.T' });
  invalid({ secretRef: '$secrets.T' });
  invalid({ secretRef: '$secrets.T', headerName: 'Bad Header' });
  invalid({ secretRef: '$secrets.T', in: 'header', name: 'Bad Header' });
  invalid({ secretRef: '$secrets.T', in: 'path', name: 'x' });
  invalid({ secretRef: '$secrets.T', name: '' });
  assert.deepEqual(resolveOperationAuth(
    { auth: { secretRef: '$secrets.T', headerName: '', name: 'key', in: 'query' } },
    { T: 'v' },
  ), { headers: {}, query: { key: 'v' } });
});

function withOperationAuth(
  catalog: ApiCatalog,
  operationId: string,
  auth: unknown,
  headers?: unknown,
): ApiCatalog {
  const operations = catalog.operations.map((operation) => (operation.operationId === operationId
    ? {
      ...operation,
      auth: auth as Record<string, unknown> | null,
      ...(headers === undefined ? {} : { headers: headers as Record<string, string> }),
    }
    : operation));
  return { ...catalog, operations, digest: '' };
}

const REGISTRY = {
  orders: { type: 'bearer', headerName: 'Authorization', prefix: 'Bearer', secretRef: '$secrets.BEARER_AUTH' },
  trace: { type: 'apiKey', headerName: 'X-Trace', secretRef: '$secrets.TRACE_KEY' },
};

test('named credential registry and header transforms reach the upstream with fail-closed resolution', async () => {
  const nonProd = await withJsonServer();
  const prod = await withJsonServer();
  try {
    const base = ingestApiSkill({
      openapi: [orderOpenApi({ bearerAuth: { type: 'http', scheme: 'bearer' } })],
      overrides: {
        'non-prod': `http://sandbox.orders.test:${nonProd.port}`,
        prod: `http://orders.test:${prod.port}`,
      },
    });
    const catalog = withOperationAuth(
      base,
      'createOrder',
      { credential: 'orders' },
      { 'X-Tenant': 'acme', 'X-Cred': 'token ${credentials.trace}' },
    );
    const skill = orderSkill();
    const store = createMemoryWhitelistStore();
    store.upsert({
      host: 'sandbox.orders.test',
      port: nonProd.port,
      methods: ['POST'],
      expiresAt: null,
      grantedBy: 'apiskill-eval',
      note: 'evaluation',
    });
    const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }), now: () => 1000 });
    const proxy = createStaffProxy({
      policy,
      transport: dialTransport({ 'sandbox.orders.test': nonProd.port, 'orders.test': prod.port }),
      credentials: { alice: fingerprintCredential('alice', 'good') },
      now: () => 1000,
    });
    assert.equal(proxy.open({ sessionId: 'eval-reg', principal: 'alice', token: 'good' }).ok, true);
    const client = createStaffProxyClient(proxy, { sessionId: 'eval-reg' });
    const allSecrets = { BEARER_AUTH: 'tok-secret', TRACE_KEY: 'trace-secret' };

    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: allSecrets, proxy: client,
    }), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
      && (err as { details: { ref: string } }).details.ref === 'orders');
    assert.equal(nonProd.hits.length, 0);
    assert.equal(nonProd.connections(), 0);
    assert.equal(proxy.audit().length, 0);

    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: { BEARER_AUTH: 'tok-secret' },
      credentials: REGISTRY, proxy: client,
    }), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
      && (err as { details: { ref: string } }).details.ref === 'TRACE_KEY');
    assert.equal(nonProd.hits.length, 0);
    assert.equal(nonProd.connections(), 0);
    assert.equal(proxy.audit().length, 0);

    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: allSecrets, credentials: 'nope', proxy: client,
    }), isCode(API_SKILL_ERRORS.INPUT));

    const evaluation = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: allSecrets, credentials: REGISTRY, proxy: client,
    });
    assert.equal(evaluation.pass, true);
    assert.equal(nonProd.hits.length, 1);
    assert.equal(nonProd.hits[0]!.headers.authorization, 'Bearer tok-secret');
    assert.equal(nonProd.hits[0]!.headers['x-tenant'], 'acme');
    assert.equal(nonProd.hits[0]!.headers['x-cred'], 'token trace-secret');
    assert.equal(JSON.stringify(evaluation).includes('tok-secret'), false);
    assert.equal(JSON.stringify(evaluation).includes('trace-secret'), false);
    assert.equal(proxy.auditJsonl().includes('tok-secret'), false);
    assert.equal(proxy.auditJsonl().includes('trace-secret'), false);

    const changeSet = buildReleaseChangeSet({
      skill, catalog, evaluation, requestedBy: 'alice', at: '2026-12-27T00:00:00Z',
    });
    const hub = createReleaseHub();
    const task = requestRelease({ hub, changeSet });
    decideRelease({
      hub, taskId: task.taskId, whitelistStore: store,
      answer: { revision: 1, verdict: 'approve', by: 'human:alice' },
    });
    await assert.rejects(executeReleasedSkill({
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' }, secrets: allSecrets,
      credentials: 7,
    }), isCode(API_SKILL_ERRORS.INPUT));
    const execution = await executeReleasedSkill({
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' }, secrets: allSecrets,
      credentials: REGISTRY,
    });
    assert.equal(execution.ok, true);
    assert.equal(executionIsCurrent(execution, skill, catalog, changeSet), true);
    assert.equal(prod.hits.length, 1);
    assert.equal(prod.hits[0]!.headers.authorization, 'Bearer tok-secret');
    assert.equal(prod.hits[0]!.headers['x-tenant'], 'acme');
    assert.equal(prod.hits[0]!.headers['x-cred'], 'token trace-secret');
    assert.equal(JSON.stringify(execution).includes('tok-secret'), false);
    assert.equal(proxy.auditJsonl().includes('trace-secret'), false);
  } finally {
    await nonProd.close();
    await prod.close();
  }
});

test('credential registry and header transform cover every branch and reject malformed input', () => {
  assert.deepEqual(resolveOperationHeaders(null), {});
  assert.deepEqual(resolveOperationHeaders({}), {});
  assert.deepEqual(resolveOperationHeaders({ headers: null }, { K: 'v' }), {});
  assert.deepEqual(resolveOperationHeaders({ headers: { 'X-A': 'a' } }, {}, { credentials: REGISTRY })['X-A'], 'a');
  assert.deepEqual(resolveOperationAuth(
    { auth: { credential: 'orders' } }, { BEARER_AUTH: 'tok' }, { credentials: REGISTRY },
  ), { headers: { Authorization: 'Bearer tok' }, query: {} });
  assert.deepEqual(resolveOperationAuth(
    { auth: { credential: 'q' } }, { K: 'v' },
    { credentials: { q: { type: 'apiKey', in: 'query', name: 'key', secretRef: '$secrets.K' } } },
  ), { headers: {}, query: { key: 'v' } });

  const invalidAuth = (operation: unknown, secrets: Record<string, unknown> = { K: 'v' },
    options: unknown = { credentials: REGISTRY }) => {
    assert.throws(
      () => resolveOperationAuth(operation, secrets, options as { credentials?: Record<string, unknown> }),
      isCode(API_SKILL_ERRORS.INPUT),
    );
  };
  invalidAuth({ auth: { credential: 'orders' } }, { BEARER_AUTH: 'tok' }, null);
  invalidAuth({ auth: { credential: 'orders' } }, { BEARER_AUTH: 'tok' }, { credentials: [] });
  invalidAuth({ auth: { credential: 7 } });
  invalidAuth({ auth: { credential: 'bad id' } });
  invalidAuth({ auth: { credential: 'orders', type: 'bearer' } }, { BEARER_AUTH: 'tok' });
  assert.throws(() => resolveOperationAuth(
    { auth: { credential: 'vacant' } }, {}, { credentials: REGISTRY },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
    && (err as { details: { ref: string } }).details.ref === 'vacant');
  assert.throws(() => resolveOperationAuth(
    { auth: { credential: 'bad' } }, {}, { credentials: { bad: 'nope' } },
  ), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveOperationAuth(
    { auth: { credential: 'outer' } }, {}, {
      credentials: { outer: { credential: 'orders' }, orders: REGISTRY.orders },
    },
  ), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveOperationAuth(
    { auth: { credential: 'broken' } }, {}, { credentials: { broken: { type: 'bearer' } } },
  ), isCode(API_SKILL_ERRORS.INPUT));

  const invalidHeaders = (headers: unknown, secrets: Record<string, unknown> = { K: 'v' },
    options: unknown = { credentials: { K: { secretRef: '$secrets.K' } } }) => {
    assert.throws(
      () => resolveOperationHeaders({ headers }, secrets, options as { credentials?: Record<string, unknown> }),
      isCode(API_SKILL_ERRORS.INPUT),
    );
  };
  invalidHeaders('bad');
  invalidHeaders({ 'Bad Header': 'v' });
  invalidHeaders({ Authorization: 'Bearer raw' });
  invalidHeaders({ Cookie: 'a=b' });
  invalidHeaders({ 'X-API-Key': 'raw' });
  invalidHeaders({ 'X-A': 7 });
  invalidHeaders({ 'X-A': 'a\r\nb' });
  invalidHeaders({ 'X-A': 'a ${other}' });
  invalidHeaders({ 'X-A': 'a ${credentials.}' });
  invalidHeaders({ 'X-A': 'a ${credentials.K' });
  invalidHeaders({ 'X-A': '${credentials.K}' }, { K: 'a\nb' });
  invalidHeaders({ 'X-A': '${credentials.K}' }, {}, null);
  invalidHeaders({ 'X-A': '${credentials.K}' }, {}, { credentials: 'nope' });
  assert.throws(() => resolveOperationHeaders({ headers: { 'X-A': '${credentials.absent}' } }, {}, {
    credentials: { K: { secretRef: '$secrets.K' } },
  }), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
    && (err as { details: { ref: string } }).details.ref === 'absent');
});
