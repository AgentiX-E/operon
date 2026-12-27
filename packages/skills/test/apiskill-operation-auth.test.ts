import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, evaluateSkill, resolveOperationAuth,
  buildReleaseChangeSet, createReleaseHub, requestRelease, decideRelease, executeReleasedSkill,
  fingerprintCredential, createStaffProxy, createStaffProxyClient, ingestApiSkill,
} from '../dist/index.js';
import {
  createMemoryWhitelistStore, createEgressPolicy,
} from '@agentix-e/operon-sandbox';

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
