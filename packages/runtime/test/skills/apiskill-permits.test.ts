import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, evaluateSkill, resolveOperationAuth, resolveOperationHeaders,
  executionIsCurrent, operationArgumentDigest,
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
const refOf = (err: unknown): unknown => (err as { details?: { ref?: unknown } }).details?.ref;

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

function orderOpenApi() {
  return {
    openapi: '3.0.3',
    info: { title: 'Orders API' },
    servers: [{ url: 'https://sandbox.orders.example.com' }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    security: [{ bearerAuth: [] }],
    paths: {
      '/orders': {
        post: {
          operationId: 'createOrder',
          security: [{ bearerAuth: [] }],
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

const ENV_REGISTRY = {
  envToken: {
    type: 'environment_variable', variable: 'ORDERS_TOKEN', headerName: 'Authorization', prefix: 'Bearer',
  },
  plain: { type: 'apiKey', headerName: 'X-Plain', secretRef: '$secrets.PLAIN' },
};

test('environment_variable credentials and ${env.NAME} transforms reach the upstream without entering evidence', async () => {
  const nonProd = await withJsonServer();
  const prod = await withJsonServer();
  try {
    const base = ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: {
        'non-prod': `http://sandbox.orders.test:${nonProd.port}`,
        prod: `http://orders.test:${prod.port}`,
      },
    });
    const catalog = withOperationAuth(
      base,
      'createOrder',
      { credential: 'envToken' },
      { 'X-Region': '${env.REGION}', 'X-Mix': 'v=${credentials.plain}' },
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
    assert.equal(proxy.open({ sessionId: 'env-1', principal: 'alice', token: 'good' }).ok, true);
    const client = createStaffProxyClient(proxy, { sessionId: 'env-1' });
    const env = { ORDERS_TOKEN: 'env-tok', REGION: 'eu-1' };
    const secrets = { PLAIN: 'p-1' };

    const evaluation = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets, credentials: ENV_REGISTRY, env, proxy: client,
    });
    assert.equal(evaluation.pass, true);
    assert.equal(evaluation.error, null);
    assert.equal(nonProd.hits.length, 1);
    assert.equal(nonProd.hits[0]!.headers.authorization, 'Bearer env-tok');
    assert.equal(nonProd.hits[0]!.headers['x-region'], 'eu-1');
    assert.equal(nonProd.hits[0]!.headers['x-mix'], 'v=p-1');
    assert.equal(JSON.stringify(evaluation).includes('env-tok'), false);
    assert.equal(JSON.stringify(evaluation).includes('eu-1'), false);
    assert.equal(proxy.auditJsonl().includes('env-tok'), false);
    assert.equal(proxy.auditJsonl().includes('eu-1'), false);

    // A missing environment variable fails closed before the proxy dials anything.
    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets,
      credentials: ENV_REGISTRY, env: { REGION: 'eu-1' }, proxy: client,
    }), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
      && refOf(err) === 'ORDERS_TOKEN');
    assert.equal(nonProd.hits.length, 1);
    assert.equal(proxy.audit().length, 1);

    // Non-object env maps are refused by both evaluators before any call.
    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets,
      credentials: ENV_REGISTRY, env: [] as unknown as Record<string, unknown>, proxy: client,
    }), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);

    // A multi-line environment value is refused as malformed input.
    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets,
      credentials: ENV_REGISTRY, env: { ORDERS_TOKEN: 'a\nb', REGION: 'eu-1' }, proxy: client,
    }), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
    assert.equal(nonProd.hits.length, 1);

    // The released Prod execution resolves the same environment credential.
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
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' },
      secrets, credentials: ENV_REGISTRY, env: 'nope' as unknown as Record<string, unknown>,
    }), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
    const execution = await executeReleasedSkill({
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' },
      secrets, credentials: ENV_REGISTRY, env,
    });
    assert.equal(execution.ok, true);
    assert.equal(execution.error, null);
    assert.equal(prod.hits.length, 1);
    assert.equal(prod.hits[0]!.headers.authorization, 'Bearer env-tok');
    assert.equal(executionIsCurrent(execution, skill, catalog, changeSet), true);
    assert.equal(JSON.stringify(execution).includes('env-tok'), false);
    assert.equal(proxy.auditJsonl().includes('env-tok'), false);
  } finally {
    await nonProd.close();
    await prod.close();
  }
});

test('environment_variable and ${env.NAME} resolution covers every branch and fails closed', () => {
  const credentials = {
    e: { type: 'environment_variable', variable: 'V', headerName: 'X-V' },
    bad: { type: 'environment_variable', variable: 'bad-name', headerName: 'X-V' },
    mixed: { type: 'environment_variable', variable: 'V', secretRef: '$secrets.K', headerName: 'X-V' },
    plain: { type: 'apiKey', headerName: 'X-P', secretRef: '$secrets.K' },
  };
  assert.deepEqual(resolveOperationAuth(
    { auth: { credential: 'e' } }, {}, { credentials, env: { V: 'ok' } },
  ), { headers: { 'X-V': 'ok' }, query: {} });
  assert.deepEqual(resolveOperationAuth(
    { auth: { type: 'environment_variable', variable: 'V', in: 'query', name: 'token' } },
    {}, { env: { V: 'ok' } },
  ), { headers: {}, query: { token: 'ok' } });

  // Missing, empty or non-string environment values are secret-missing; the
  // error carries only the variable name.
  for (const env of [{}, { V: '' }, { V: 7 }]) {
    assert.throws(() => resolveOperationAuth(
      { auth: { credential: 'e' } }, {}, { credentials, env },
    ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING && refOf(err) === 'V');
  }
  assert.throws(() => resolveOperationAuth(
    { auth: { credential: 'e' } }, {}, { credentials, env: { V: 'a\r\nb' } },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
  assert.throws(() => resolveOperationAuth(
    { auth: { credential: 'e' } }, {}, { credentials, env: [] as unknown as Record<string, unknown> },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
  assert.throws(() => resolveOperationAuth(
    { auth: { credential: 'e' } }, {}, { credentials, env: 'nope' as unknown as Record<string, unknown> },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);

  // Malformed registry entries are refused.
  assert.throws(() => resolveOperationAuth(
    { auth: { credential: 'bad' } }, {}, { credentials, env: { V: 'ok' } },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
  assert.throws(() => resolveOperationAuth(
    { auth: { credential: 'mixed' } }, {}, { credentials, env: { V: 'ok' } },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
  assert.throws(() => resolveOperationAuth(
    { auth: { type: 'environment_variable' } }, {}, { env: { V: 'ok' } },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);

  // Plain registry entries still resolve from the secret map.
  assert.deepEqual(resolveOperationAuth(
    { auth: { credential: 'plain' } }, { K: 'k' }, { credentials, env: { V: 'ok' } },
  ), { headers: { 'X-P': 'k' }, query: {} });

  // Header transforms resolve ${env.NAME} next to ${credentials.ID}.
  assert.deepEqual(resolveOperationHeaders(
    { headers: { 'X-E': '${env.V}', 'X-C': '${credentials.plain}' } },
    { K: 'k' }, { credentials, env: { V: 'ok' } },
  ), { 'X-E': 'ok', 'X-C': 'k' });
  assert.throws(() => resolveOperationHeaders(
    { headers: { 'X-E': '${env.MISSING}' } }, {}, { env: {} },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING && refOf(err) === 'MISSING');
  assert.throws(() => resolveOperationHeaders(
    { headers: { 'X-E': '${env.bad-name}' } }, {}, { env: { 'bad-name': 'x' } },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
  assert.throws(() => resolveOperationHeaders(
    { headers: { 'X-E': '${env.V}' } }, {}, { env: [] as unknown as Record<string, unknown> },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
  assert.throws(() => resolveOperationHeaders(
    { headers: { 'X-E': '${env.V}' } }, {}, { env: { V: '${leak}' } },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
});

test('operationArgumentDigest is canonical over method, target, query and body', () => {
  const base = {
    method: 'post',
    url: 'https://api.orders.test:8443/orders?a=1&b=2',
    body: { item: 'widget', nested: { z: 1, a: 2 } },
  };
  const digest = operationArgumentDigest(base);
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(digest, operationArgumentDigest({
    method: 'POST',
    url: 'https://api.orders.test:8443/orders?b=2&a=1',
    body: { nested: { a: 2, z: 1 }, item: 'widget' },
  }));
  assert.notEqual(digest, operationArgumentDigest({ ...base, body: { item: 'gadget' } }));
  assert.notEqual(digest, operationArgumentDigest({ ...base, url: 'https://api.orders.test:8443/orders?a=1&b=3' }));
  assert.notEqual(digest, operationArgumentDigest({ ...base, method: 'PUT' }));
  assert.notEqual(digest, operationArgumentDigest({ ...base, url: 'https://api.orders.test:8443/orders/1?a=1&b=2' }));

  // Credential query parameters are excluded from the digest.
  const withToken = operationArgumentDigest({
    method: 'POST',
    url: 'https://api.orders.test/orders?a=1&access_token=secret-1',
    body: { item: 'widget' },
    redactQuery: ['access_token'],
  });
  const withOtherToken = operationArgumentDigest({
    method: 'POST',
    url: 'https://api.orders.test/orders?a=1&access_token=secret-2',
    body: { item: 'widget' },
    redactQuery: ['access_token'],
  });
  assert.equal(withToken, withOtherToken);
  assert.equal(operationArgumentDigest({
    method: 'POST',
    url: 'https://api.orders.test/orders?a=1',
    body: { item: 'widget' },
  }), withToken);
  // Without redaction the token changes the digest.
  assert.notEqual(operationArgumentDigest({
    method: 'POST', url: 'https://api.orders.test/orders?access_token=secret-1',
  }), operationArgumentDigest({
    method: 'POST', url: 'https://api.orders.test/orders?access_token=secret-2',
  }));

  // Body forms.
  assert.equal(operationArgumentDigest({ method: 'GET', url: 'https://h.test/p' }),
    operationArgumentDigest({ method: 'GET', url: 'https://h.test/p', body: null }));
  assert.notEqual(operationArgumentDigest({ method: 'POST', url: 'https://h.test/p', body: 'raw' }),
    operationArgumentDigest({ method: 'POST', url: 'https://h.test/p', body: { raw: 'raw' } }));
  assert.equal(operationArgumentDigest({ method: 'GET', url: 'https://h.test/p#frag' }),
    operationArgumentDigest({ method: 'GET', url: 'https://h.test/p' }));
  assert.equal(operationArgumentDigest({ method: 'GET', url: 'http://h.test:80/p' }),
    operationArgumentDigest({ method: 'GET', url: 'http://h.test/p' }));
  assert.equal(operationArgumentDigest({ method: 'GET', url: 'http://H.TEST/p', redactQuery: [] }),
    operationArgumentDigest({ method: 'GET', url: 'http://h.test/p' }));

  // Repeated query keys sort deterministically and equal keys coalesce in order.
  assert.equal(operationArgumentDigest({ method: 'GET', url: 'https://h.test/p?b=2&a=2&a=1&a=1' }),
    operationArgumentDigest({ method: 'GET', url: 'https://h.test/p?a=1&a=1&a=2&b=2' }));

  // Malformed input fails closed.
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  for (const bad of [
    null,
    {},
    { method: '', url: 'https://h.test/p' },
    { method: 'GET', url: '' },
    { method: 'GET', url: 'not a url' },
    { method: 'GET', url: 'ftp://h.test/p' },
    { method: 'GET', url: 'https://user:pw@h.test/p' },
    { method: 'GET', url: 'https://h.test/p', redactQuery: 'token' },
    { method: 'GET', url: 'https://h.test/p', redactQuery: [''] },
    { method: 'GET', url: 'https://h.test/p', redactQuery: [7] },
    { method: 'GET', url: 'https://h.test/p', body: () => 'x' },
    { method: 'GET', url: 'https://h.test/p', body: 1n },
    { method: 'GET', url: 'https://h.test/p', body: cyclic },
  ]) {
    assert.throws(() => operationArgumentDigest(bad), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
  }
});

test('argument digest permits bind each call to an approved digest and deny altered arguments with zero transfer', async () => {
  const nonProd = await withJsonServer();
  try {
    const catalog = ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: { 'non-prod': `http://sandbox.orders.test:${nonProd.port}` },
    });
    const skill = orderSkill();
    const port = nonProd.port;
    const approved = operationArgumentDigest({
      method: 'POST',
      url: `http://sandbox.orders.test:${port}/orders`,
      body: { item: 'widget' },
    });
    const store = createMemoryWhitelistStore();
    store.upsert({
      host: 'sandbox.orders.test',
      port,
      methods: ['POST'],
      argumentDigests: [approved],
      expiresAt: null,
      grantedBy: 'release:cs_api_arguments',
      note: 'per-call argument permit',
    });
    const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }), now: () => 1000 });
    const proxy = createStaffProxy({
      policy,
      transport: dialTransport({ 'sandbox.orders.test': port }),
      credentials: { alice: fingerprintCredential('alice', 'good') },
      now: () => 1000,
    });
    assert.equal(proxy.open({ sessionId: 'ebdp-1', principal: 'alice', token: 'good' }).ok, true);
    const client = createStaffProxyClient(proxy, { sessionId: 'ebdp-1' });

    const allowed = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: { BEARER_AUTH: 'tok' }, proxy: client,
    });
    assert.equal(allowed.pass, true);
    assert.equal(allowed.error, null);
    assert.equal(nonProd.hits.length, 1);

    // Altering the approved argument changes the digest: denied before any transfer.
    const connections = nonProd.connections();
    const auditBefore = proxy.audit().length;
    const denied = await evaluateSkill({
      skill, catalog, inputs: { item: 'gadget' }, secrets: { BEARER_AUTH: 'tok' }, proxy: client,
    });
    assert.equal(denied.pass, false);
    assert.equal(denied.error, API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED);
    assert.equal(denied.trace[0]!.allowed, false);
    assert.equal(denied.trace[0]!.via, null);
    assert.equal(nonProd.hits.length, 1);
    assert.equal(nonProd.connections(), connections);
    const audit = proxy.audit();
    assert.equal(audit.length, auditBefore + 1);
    assert.equal(audit[audit.length - 1]!.decision, 'deny');
  } finally {
    await nonProd.close();
  }
});

test('egress policy enforces argumentDigests only on entries that declare them', () => {
  const store = createMemoryWhitelistStore();
  const digest = 'sha256:good';
  store.upsert({
    host: 'permits.test',
    port: 443,
    methods: ['POST'],
    argumentDigests: [digest],
    expiresAt: null,
    grantedBy: 'release:cs_1',
    note: 'bound',
  });
  store.upsert({
    host: 'open.test',
    port: 443,
    methods: ['POST'],
    expiresAt: null,
    grantedBy: 'apiskill-eval',
    note: 'open',
  });
  store.upsert({
    host: 'broken.test',
    port: 443,
    methods: ['POST'],
    argumentDigests: 'sha256:good',
    expiresAt: null,
    grantedBy: 'release:cs_2',
    note: 'malformed',
  });
  const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }), now: () => 1000 });
  assert.equal(policy.authorize({
    runId: 'r1', url: 'https://permits.test/a', method: 'POST', argumentDigest: digest,
  }).allowed, true);
  assert.throws(() => policy.authorize({
    runId: 'r1', url: 'https://permits.test/a', method: 'POST', argumentDigest: 'sha256:other',
  }), (err: unknown) => codeOf(err) === 'E_EGRESS_NOT_WHITELISTED');
  assert.throws(() => policy.authorize({
    runId: 'r1', url: 'https://permits.test/a', method: 'POST',
  }), (err: unknown) => codeOf(err) === 'E_EGRESS_NOT_WHITELISTED');
  assert.throws(() => policy.authorize({
    runId: 'r1', url: 'https://permits.test/a', method: 'POST', argumentDigest: '',
  }), (err: unknown) => codeOf(err) === 'E_EGRESS_NOT_WHITELISTED');
  assert.throws(() => policy.authorize({
    runId: 'r1', url: 'https://broken.test/a', method: 'POST', argumentDigest: digest,
  }), (err: unknown) => codeOf(err) === 'E_EGRESS_NOT_WHITELISTED');
  // Entries without permits keep the origin-scoped meaning.
  assert.equal(policy.authorize({
    runId: 'r1', url: 'https://open.test/a', method: 'POST', argumentDigest: 'sha256:any',
  }).allowed, true);
  assert.equal(policy.authorize({
    runId: 'r1', url: 'https://open.test/a', method: 'POST',
  }).allowed, true);
});
