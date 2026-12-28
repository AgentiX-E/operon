import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, evaluateSkill, assertOperationCredentialHosts,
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
const detailsOf = (err: unknown): Record<string, unknown> | undefined => (
  (err as { details?: Record<string, unknown> }).details
);

async function withJsonServer() {
  const hits: Hit[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = req.url ?? '/';
      hits.push({ method: req.method ?? '', url, headers: req.headers });
      if (req.method === 'POST' && url === '/orders') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'ord-1' }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    hits,
    close: () => new Promise<void>((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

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

test('credential allowedHosts binding admits bound hosts and refuses others before any proxy call', async () => {
  const server = await withJsonServer();
  try {
    const base = ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: {
        'non-prod': `http://sandbox.orders.test:${server.port}`,
        prod: `http://sandbox.orders.test:${server.port}`,
      },
    });
    const catalog = withOperationAuth(base, 'createOrder', { credential: 'svc' });
    const registry = {
      svc: {
        type: 'apiKey', headerName: 'Authorization', prefix: 'Bearer', secretRef: '$secrets.ORDERS',
        allowedHosts: ['sandbox.orders.test'],
      },
    };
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
      transport: dialTransport({
        'sandbox.orders.test': server.port, 'evil.orders.test': server.port, 'api.orders.test': server.port,
      }),
      credentials: { alice: fingerprintCredential('alice', 'good') },
      now: () => 1000,
    });
    assert.equal(proxy.open({ sessionId: 'host-1', principal: 'alice', token: 'good' }).ok, true);
    const client = createStaffProxyClient(proxy, { sessionId: 'host-1' });
    const skill = orderSkill();
    const secrets = { ORDERS: 'secret-key' };

    const evaluation = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets, credentials: registry, proxy: client,
    });
    assert.equal(evaluation.pass, true);
    assert.equal(evaluation.error, null);
    assert.equal(server.hits.length, 1);
    assert.equal(server.hits[0]!.headers.authorization, 'Bearer secret-key');
    assert.equal(JSON.stringify(evaluation).includes('secret-key'), false);
    assert.equal(proxy.auditJsonl().includes('secret-key'), false);

    // The same credential is refused on another host before the proxy is called.
    const foreign = withOperationAuth(ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: { 'non-prod': `http://evil.orders.test:${server.port}` },
    }), 'createOrder', { credential: 'svc' });
    const beforeAudit = proxy.audit().length;
    const denied = await evaluateSkill({
      skill, catalog: foreign, inputs: { item: 'widget' }, secrets, credentials: registry, proxy: client,
    });
    assert.equal(denied.pass, false);
    assert.equal(denied.error, API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED);
    assert.equal(denied.trace[0]!.allowed, false);
    assert.equal(denied.trace[0]!.via, null);
    assert.equal(denied.trace[0]!.status, null);
    assert.equal(denied.trace[0]!.exchangeId, null);
    assert.equal(denied.trace[0]!.error, API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED);
    assert.equal(server.hits.length, 1);
    assert.equal(proxy.audit().length, beforeAudit);

    // A wildcard binding allows subdomains, and the same check protects a
    // credential referenced only by a header transform.
    const wild = withOperationAuth(ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: { 'non-prod': `http://api.orders.test:${server.port}` },
    }), 'createOrder', { secretRef: '$secrets.ORDERS', headerName: 'Authorization', prefix: 'Bearer' }, {
      'X-Trace': '${credentials.trace}',
    });
    store.upsert({
      host: 'api.orders.test',
      port: server.port,
      methods: ['POST'],
      expiresAt: null,
      grantedBy: 'apiskill-eval',
      note: 'evaluation',
    });
    const wildRegistry = {
      trace: {
        type: 'apiKey', headerName: 'X-Trace', secretRef: '$secrets.TRACE',
        allowedHosts: ['*.orders.test'],
      },
    };
    const wildEval = await evaluateSkill({
      skill, catalog: wild, inputs: { item: 'widget' }, secrets: { ORDERS: 'k', TRACE: 't-1' },
      credentials: wildRegistry, proxy: client,
    });
    assert.equal(wildEval.pass, true);
    assert.equal(server.hits.length, 2);
    assert.equal(server.hits[1]!.headers['x-trace'], 't-1');

    const transformDeniedCatalog = withOperationAuth(ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: { 'non-prod': `http://evil.test:${server.port}` },
    }), 'createOrder', {
      secretRef: '$secrets.ORDERS', headerName: 'Authorization', prefix: 'Bearer',
    }, { 'X-Trace': '${credentials.trace}' });
    const transformDenied = await evaluateSkill({
      skill, catalog: transformDeniedCatalog,
      inputs: { item: 'widget' }, secrets: { ORDERS: 'k', TRACE: 't-1' },
      credentials: wildRegistry, proxy: client,
    });
    assert.equal(transformDenied.pass, false);
    assert.equal(transformDenied.error, API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED);
    assert.equal(server.hits.length, 2);

    // A matching binding still permits released Prod execution: the existing
    // store already carries both origins, so approval adds the pending Prod
    // whitelist entries and the released call resolves the same credential.
    const preProdEval = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets, credentials: registry, proxy: client,
    });
    assert.equal(preProdEval.pass, true);
    const changeSet = buildReleaseChangeSet({
      skill, catalog, evaluation: preProdEval, requestedBy: 'alice', at: '2026-12-27T00:00:00Z',
    });
    const hub = createReleaseHub();
    const task = requestRelease({ hub, changeSet });
    decideRelease({
      hub, taskId: task.taskId, whitelistStore: store,
      answer: { revision: 1, verdict: 'approve', by: 'human:alice' },
    });
    const execution = await executeReleasedSkill({
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' },
      secrets, credentials: registry,
    });
    assert.equal(execution.ok, true);
    assert.equal(execution.error, null);
    assert.equal(execution.trace[0]!.host, 'sandbox.orders.test');
    assert.equal(JSON.stringify(execution).includes('secret-key'), false);
    assert.equal(proxy.auditJsonl().includes('secret-key'), false);
    assert.equal(executionIsCurrent(execution, skill, catalog, changeSet), true);
    assert.equal(server.hits.length, 4);
  } finally {
    await server.close();
  }
});

test('assertOperationCredentialHosts classifies exact, wildcard, IPv6, legacy and malformed bindings', () => {
  const credentials = {
    bound: {
      type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: ['API.Orders.Test.'],
    },
    wild: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: ['*.orders.test'] },
    open: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K' },
    env: {
      type: 'environment_variable', variable: 'V', headerName: 'X-Env', allowedHosts: ['env.orders.test'],
    },
    badType: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: 'x' },
    badEmpty: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: [] },
    badNull: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: [null] },
    badBlank: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: ['  '] },
    badSpace: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: ['a b'] },
    badWildEmpty: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: ['*.'] },
    badWildStar: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: ['*.*'] },
    badWildDot: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: ['*..x'] },
    badWildTrail: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: ['*.x.'] },
    badStar: { type: 'apiKey', headerName: 'X-Key', secretRef: '$secrets.K', allowedHosts: ['a*b'] },
    badEntry: 7,
  };

  // Inputs without credential references or with malformed shapes never bind.
  assert.throws(() => assertOperationCredentialHosts(null, '', {}),
    (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
  assert.throws(() => assertOperationCredentialHosts(null, 7 as unknown, {}),
    (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
  assert.doesNotThrow(() => assertOperationCredentialHosts(null, 'api.orders.test', {}));
  assert.doesNotThrow(() => assertOperationCredentialHosts({}, 'api.orders.test', {}));
  assert.doesNotThrow(() => assertOperationCredentialHosts({ headers: 'nope' }, 'api.orders.test', {}));
  assert.doesNotThrow(() => assertOperationCredentialHosts({ headers: { 'X-E': 7 } }, 'api.orders.test', {}));
  assert.doesNotThrow(() => assertOperationCredentialHosts(
    { headers: { 'X-E': '${env.V}' } }, 'api.orders.test', {},
  ));
  assert.doesNotThrow(() => assertOperationCredentialHosts(
    { auth: { credential: 7 } }, 'api.orders.test', {},
  ));
  assert.doesNotThrow(() => assertOperationCredentialHosts(
    { auth: { credential: 'bad id' } }, 'api.orders.test', {},
  ));
  assert.doesNotThrow(() => assertOperationCredentialHosts(
    { auth: { credential: '' } }, 'api.orders.test', {},
  ));

  // Exact matching normalizes case and trailing dots; duplicate references dedupe.
  assert.doesNotThrow(() => assertOperationCredentialHosts(
    { auth: { credential: 'bound' }, headers: { 'X-Dup': '${credentials.bound}' } },
    'API.ORDERS.TEST.', { credentials },
  ));
  assert.doesNotThrow(() => assertOperationCredentialHosts(
    { auth: { credential: 'open' } }, 'anything.test', { credentials },
  ));
  assert.doesNotThrow(() => assertOperationCredentialHosts(
    { auth: { credential: 'wild' } }, 'a.b.orders.test', { credentials },
  ));
  assert.doesNotThrow(() => assertOperationCredentialHosts(
    { auth: { credential: 'env' } }, 'env.orders.test', { credentials },
  ));
  assert.doesNotThrow(() => assertOperationCredentialHosts(
    { auth: { credential: 'bound' } }, '[::1]', { credentials: { bound: { allowedHosts: ['[::1]'] } } },
  ));

  for (const [operation, host, options] of [
    [{ auth: { credential: 'bound' } }, 'evil.test', { credentials }],
    [{ auth: { credential: 'wild' } }, 'orders.test', { credentials }],
    [{ auth: { credential: 'wild' } }, 'evilorders.test', { credentials }],
    [{ headers: { 'X-Trace': '${credentials.bound}' } }, 'evil.test', { credentials }],
  ] as Array<[unknown, string, Record<string, unknown>]>) {
    assert.throws(() => assertOperationCredentialHosts(operation, host, options), (err: unknown) => {
      assert.equal(codeOf(err), API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED);
      assert.equal(typeof detailsOf(err)?.credential, 'string');
      assert.equal(typeof detailsOf(err)?.host, 'string');
      return true;
    });
  }

  // Unknown credentials are secret-missing; every malformed allowedHosts shape is input.
  assert.throws(() => assertOperationCredentialHosts(
    { auth: { credential: 'missing' } }, 'a.test', { credentials },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING);
  for (const id of [
    'badType', 'badEmpty', 'badNull', 'badBlank', 'badSpace', 'badWildEmpty',
    'badWildStar', 'badWildDot', 'badWildTrail', 'badStar', 'badEntry',
  ]) {
    assert.throws(() => assertOperationCredentialHosts(
      { auth: { credential: id } }, 'a.test', { credentials },
    ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT, id);
  }
  assert.throws(() => assertOperationCredentialHosts(
    { auth: { credential: 'bound' } }, 'a.test', { credentials: [] as unknown as Record<string, unknown> },
  ), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.INPUT);
});

test('single-use argumentDigest permits are consumed once and epoch rotation refuses old permits', async () => {
  const server = await withJsonServer();
  try {
    const catalog = ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: { 'non-prod': `http://sandbox.orders.test:${server.port}` },
    });
    const port = server.port;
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
      singleUse: true,
      epoch: 'epoch-1',
      expiresAt: null,
      grantedBy: 'release:cs_single',
      note: 'single-use permit',
    });
    const policy = createEgressPolicy({
      store, ask: () => ({ decision: 'deny' }), now: () => 1000, epoch: 'epoch-1',
    });
    const proxy = createStaffProxy({
      policy,
      transport: dialTransport({ 'sandbox.orders.test': port }),
      credentials: { alice: fingerprintCredential('alice', 'good') },
      now: () => 1000,
    });
    assert.equal(proxy.open({ sessionId: 'single-1', principal: 'alice', token: 'good' }).ok, true);
    const client = createStaffProxyClient(proxy, { sessionId: 'single-1' });

    const first = await evaluateSkill({
      skill: orderSkill(), catalog, inputs: { item: 'widget' },
      secrets: { BEARER_AUTH: 'tok' }, proxy: client,
    });
    assert.equal(first.pass, true);
    assert.equal(server.hits.length, 1);
    assert.deepEqual(store.read().entries, []);

    const auditBefore = proxy.audit().length;
    const replay = await evaluateSkill({
      skill: orderSkill(), catalog, inputs: { item: 'widget' },
      secrets: { BEARER_AUTH: 'tok' }, proxy: client,
    });
    assert.equal(replay.pass, false);
    assert.equal(replay.error, API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED);
    assert.equal(replay.trace[0]!.allowed, false);
    assert.equal(server.hits.length, 1);
    assert.equal(proxy.audit().length, auditBefore + 1);
    assert.equal(proxy.audit()[auditBefore]!.decision, 'deny');

    // An old-epoch permit is refused and left stored for the new epoch window.
    const epochStore = createMemoryWhitelistStore();
    epochStore.upsert({
      host: 'sandbox.orders.test',
      port,
      methods: ['POST'],
      argumentDigests: [approved],
      singleUse: true,
      epoch: 'epoch-1',
      expiresAt: null,
      grantedBy: 'release:cs_epoch',
      note: 'old epoch',
    });
    const rotated = createEgressPolicy({
      store: epochStore, ask: () => ({ decision: 'deny' }), now: () => 1000, epoch: 'epoch-2',
    });
    assert.throws(() => rotated.authorize({
      runId: 'r-epoch', url: `http://sandbox.orders.test:${port}/orders`, method: 'POST',
      argumentDigest: approved,
    }), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED);
    assert.equal(epochStore.read().entries.length, 1);
    assert.equal(server.hits.length, 1);
  } finally {
    await server.close();
  }
});
