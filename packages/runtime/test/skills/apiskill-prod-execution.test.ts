import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, ReleaseError, ingestApiSkill, validateSkill, hash,
  API_SKILL_EXECUTION_SCHEMA, evaluateSkill, executeReleasedSkill, executionIsCurrent,
  buildReleaseChangeSet, createReleaseHub, requestRelease, decideRelease,
  fingerprintCredential, createStaffProxy, createStaffProxyClient,
} from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createMemoryWhitelistStore, createEgressPolicy, SandboxError } = __sandbox;

type Hit = { method: string; url: string; body: unknown };
type TransportRequest = {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
};

const codeOf = (err: unknown): string | undefined => (err as { code?: string }).code;
const isCode = (code: string) => (err: unknown): boolean => err instanceof Error && codeOf(err) === code;

async function withJsonServer() {
  const hits: Hit[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = null;
      if (text !== '') {
        try { body = JSON.parse(text); } catch { body = text; }
      }
      const url = req.url ?? '/';
      hits.push({ method: req.method ?? '', url, body });
      if (req.method === 'POST' && url === '/orders') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'ord-7' }));
        return;
      }
      if (req.method === 'GET' && url === '/orders/ord-7') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'ord-7' }));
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

const OPENAPI = {
  openapi: '3.0.3',
  info: { title: 'Orders API' },
  servers: [{ url: 'https://sandbox.orders.example.com', description: 'sandbox' }],
  paths: {
    '/orders': {
      post: {
        operationId: 'createOrder',
        requestBody: {
          content: { 'application/json': { schema: { type: 'object' }, example: { item: 'x' } } },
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

function skillDoc() {
  return {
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
        inputs: {
          path: {}, query: {},
          body: { item: '{{input.item}}', apiKey: '{{secrets.API_KEY}}' },
        },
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
        successCriteria: [{ condition: 'status-in', status: [200] }],
        onSuccess: [],
        onFailure: [],
      },
    ],
  };
}

test('RELEASED prod execution is denied by default and runs only through the approved staff proxy', async () => {
  const nonProd = await withJsonServer();
  const prod = await withJsonServer();
  try {
    const catalog = ingestApiSkill({
      openapi: [OPENAPI],
      overrides: {
        'non-prod': `http://sandbox.orders.test:${nonProd.port}`,
        prod: `http://orders.test:${prod.port}`,
      },
    });
    const skill = skillDoc();
    assert.equal(validateSkill(skill, catalog).ok, true);

    const store = createMemoryWhitelistStore();
    store.upsert({
      host: 'sandbox.orders.test',
      port: nonProd.port,
      methods: ['GET', 'POST'],
      expiresAt: null,
      grantedBy: 'apiskill-eval',
      note: 'evaluation',
    });
    const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }), now: () => 1000 });
    const proxy = createStaffProxy({
      policy,
      transport: dialTransport({
        'sandbox.orders.test': nonProd.port,
        'orders.test': prod.port,
      }),
      credentials: { alice: fingerprintCredential('alice', 'good') },
      now: () => 1000,
    });
    assert.equal(proxy.open({ sessionId: 'eval-1', principal: 'alice', token: 'good' }).ok, true);
    const client = createStaffProxyClient(proxy, { sessionId: 'eval-1' });

    const evaluation = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: { API_KEY: 's3cret-key' }, proxy: client,
    });
    assert.equal(evaluation.pass, true);
    assert.equal(nonProd.hits.length, 2);
    const evaluationAudit = proxy.audit();
    assert.equal(evaluationAudit.length, 2);
    assert.deepEqual(evaluationAudit.map((entry) => [entry.decision, entry.via]),
      [['allow', 'whitelist'], ['allow', 'whitelist']]);
    assert.equal(evaluationAudit.every((entry) => (entry.rule as { grantedBy?: string }).grantedBy === 'apiskill-eval'), true);

    const changeSet = buildReleaseChangeSet({
      skill, catalog, evaluation, requestedBy: 'alice', at: '2026-12-27T00:00:00Z',
    });
    const hub = createReleaseHub();
    const task = requestRelease({ hub, changeSet });

    // Default deny: before any human approval the prod origin is denied, no
    // socket is opened and exactly one deny line is audited.
    const before = await executeReleasedSkill({
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' }, secrets: { API_KEY: 's3cret-key' },
    });
    assert.equal(before.schema, API_SKILL_EXECUTION_SCHEMA);
    assert.equal(before.ok, false);
    assert.equal(before.environment, 'prod');
    assert.equal(before.transport, 'staff-proxy');
    assert.equal(before.error, API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED);
    assert.equal(before.trace.length, 1);
    assert.deepEqual(
      [before.trace[0]!.stepId, before.trace[0]!.via, before.trace[0]!.allowed,
        before.trace[0]!.ok, before.trace[0]!.exchangeId, before.trace[0]!.error],
      ['create', null, false, false, null, API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED],
    );
    assert.equal(prod.connections(), 0);
    assert.equal(prod.hits.length, 0);
    const afterDenial = proxy.audit();
    assert.equal(afterDenial.length, 3);
    assert.equal(afterDenial[2]!.decision, 'deny');
    assert.equal(afterDenial[2]!.via, null);
    assert.equal(afterDenial[2]!.code, API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED);
    assert.equal(executionIsCurrent(before, skill, catalog, changeSet), true);
    assert.equal(JSON.stringify(before).includes('s3cret-key'), false);
    assert.equal(Object.isFrozen(before), true);
    assert.equal(Object.isFrozen(before.trace[0]), true);

    // A human approval materializes the permanent method-scoped prod entry.
    const decided = decideRelease({
      hub, taskId: task.taskId, whitelistStore: store,
      answer: { revision: 1, verdict: 'approve', by: 'human:alice' },
    });
    assert.deepEqual(decided, { applied: 2, ok: true, duplicate: false, verdict: 'approve' });
    const prodEntry = store.read().entries.find((entry) => (entry as { host?: string }).host === 'orders.test');
    assert.deepEqual(prodEntry, {
      host: 'orders.test',
      port: prod.port,
      methods: ['GET', 'POST'],
      expiresAt: null,
      grantedBy: `release:${changeSet.id}`,
      note: 'GET /orders/{orderId} (getOrder), POST /orders (createOrder)',
    });

    // With the approval in the store the same skill executes both steps in
    // order through the proxy, projecting the chained id.
    const execution = await executeReleasedSkill({
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' }, secrets: { API_KEY: 's3cret-key' },
    });
    assert.equal(execution.schema, API_SKILL_EXECUTION_SCHEMA);
    assert.equal(execution.ok, true);
    assert.equal(execution.error, null);
    assert.equal(execution.changeSetId, changeSet.id);
    assert.equal(execution.manifestDigest, changeSet.manifestDigest);
    assert.equal(execution.skillDigest, hash(skill));
    assert.equal(execution.catalogDigest, catalog.digest);
    assert.deepEqual(execution.trace.map((entry) => [entry.stepId, entry.via, entry.allowed, entry.ok, entry.status]),
      [['create', 'staff-proxy', true, true, 201], ['read', 'staff-proxy', true, true, 200]]);
    for (const entry of execution.trace) assert.match(entry.exchangeId!, /^ex_[0-9a-f]{16}$/);
    assert.deepEqual(execution.outputs, { create: { id: 'ord-7' }, read: { id: 'ord-7' } });
    assert.equal(prod.hits.length, 2);
    assert.deepEqual(prod.hits[0]!.body, { item: 'widget', apiKey: 's3cret-key' });
    assert.equal(prod.hits[1]!.url, '/orders/ord-7');
    assert.equal(JSON.stringify(execution).includes('s3cret-key'), false);
    assert.equal(JSON.stringify(proxy.audit()).includes('s3cret-key'), false);
    const afterApproval = proxy.audit();
    assert.equal(afterApproval.length, 5);
    assert.deepEqual(afterApproval.map((entry) => entry.decision), ['allow', 'allow', 'deny', 'allow', 'allow']);
    for (const entry of afterApproval.slice(3)) {
      assert.equal((entry.rule as { grantedBy?: string }).grantedBy, `release:${changeSet.id}`);
      assert.equal(entry.tool, 'apiskill.eval');
    }
    assert.equal(executionIsCurrent(execution, skill, catalog, changeSet), true);

    // The approval is method-scoped: other verbs on the approved origin stay denied.
    assert.throws(
      () => policy.authorize({ runId: 'probe', url: `http://orders.test:${prod.port}/orders`, method: 'DELETE' }),
      (err) => err instanceof SandboxError && err.code === 'E_EGRESS_NOT_WHITELISTED',
    );
  } finally {
    await nonProd.close();
    await prod.close();
  }
});

test('RELEASED prod execution guards release freshness and malformed options', async () => {
  const stub = {
    transport: 'staff-proxy',
    invoke: async (request: { stepId: string }) => ({
      status: request.stepId === 'create' ? 201 : 200,
      body: { id: 'ord-1' },
      via: 'staff-proxy',
      exchangeId: 'ex_stub',
    }),
  };
  const catalog = ingestApiSkill({
    openapi: [OPENAPI],
    overrides: { prod: 'https://api.example.com/' },
  });
  const skill = skillDoc();
  const evaluation = await evaluateSkill({
    skill, catalog, inputs: { item: 'widget' }, secrets: { API_KEY: 'k' }, proxy: stub,
  });
  const changeSet = buildReleaseChangeSet({
    skill, catalog, evaluation, requestedBy: 'alice', at: '2026-12-27T00:00:00Z',
  });

  await assert.rejects(executeReleasedSkill(null), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(executeReleasedSkill('bad'), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(executeReleasedSkill({
    skill, catalog, changeSet, proxy: stub, inputs: 'bad',
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(executeReleasedSkill({
    skill, catalog, changeSet, proxy: stub, secrets: 'bad',
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(executeReleasedSkill({
    skill, catalog, changeSet, proxy: stub, environment: 'non-prod',
  }), (err) => err instanceof ReleaseError && err.code === API_SKILL_ERRORS.NOT_PROD);
  await assert.rejects(executeReleasedSkill({
    skill, catalog, changeSet: null, proxy: stub,
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(executeReleasedSkill({
    skill, catalog, changeSet: { ...changeSet, note: 'tampered' }, proxy: stub,
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(executeReleasedSkill({
    skill, catalog, changeSet, proxy: { transport: 'staff-proxy' },
  }), isCode(API_SKILL_ERRORS.INPUT));

  const staleSkill = { ...skill, version: '2.0.0' };
  await assert.rejects(executeReleasedSkill({
    skill: staleSkill, catalog, changeSet, proxy: stub,
  }), (err) => err instanceof ReleaseError && err.code === API_SKILL_ERRORS.RELEASE_STALE);
  const otherCatalog = ingestApiSkill({
    openapi: [OPENAPI],
    overrides: { prod: 'https://other.example.com/' },
  });
  await assert.rejects(executeReleasedSkill({
    skill, catalog: otherCatalog, changeSet, proxy: stub,
  }), (err) => err instanceof ReleaseError && err.code === API_SKILL_ERRORS.RELEASE_STALE);

  // Successful execution, then the currency matrix.
  const execution = await executeReleasedSkill({
    skill, catalog, changeSet, proxy: stub, inputs: { item: 'widget' }, secrets: { API_KEY: 'k' },
  });
  assert.equal(execution.ok, true);
  assert.equal(executionIsCurrent(execution, skill, catalog, changeSet), true);
  const withoutError = Object.fromEntries(Object.entries(execution).filter(([key]) => key !== 'error'));
  assert.equal(executionIsCurrent(withoutError, skill, catalog, changeSet), true);
  const bad = [
    null,
    {},
    { ...execution, schema: 'other' },
    { ...execution, environment: 'non-prod' },
    { ...execution, transport: 'other' },
    { ...execution, digest: 7 },
    { ...execution, trace: 'bad' },
    { ...execution, outputs: [] },
    { ...execution, error: 5 },
    { ...execution, changeSetId: 'cs_api_other' },
    { ...execution, manifestDigest: 'other' },
    { ...execution, skillDigest: 'other' },
    { ...execution, catalogDigest: 'other' },
    { ...execution, ok: false },
    { ...execution, digest: '0'.repeat(64) },
  ];
  for (const candidate of bad) {
    assert.equal(executionIsCurrent(candidate, skill, catalog, changeSet), false);
  }
  assert.equal(executionIsCurrent(execution, staleSkill, catalog, changeSet), false);
  assert.equal(executionIsCurrent(execution, skill, otherCatalog, changeSet), false);
  assert.equal(executionIsCurrent(execution, skill, catalog, null), false);
  assert.equal(executionIsCurrent(execution, skill, catalog, { ...changeSet, note: 'tampered' }), false);

  // Omitting secrets defaults to an empty map, so a secret binding fails before any egress.
  await assert.rejects(executeReleasedSkill({
    skill, catalog, changeSet, proxy: stub, inputs: { item: 'widget' },
  }), (err) => codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING);

  // A non-matching success status is a completed failure with no thrown code.
  const wrongStatus = await executeReleasedSkill({
    skill, catalog, changeSet, inputs: { item: 'widget' }, secrets: { API_KEY: 'k' },
    proxy: {
      transport: 'staff-proxy',
      invoke: async (request: { stepId: string }) => ({
        status: request.stepId === 'create' ? 400 : 200,
        body: { id: 'x' },
        via: 'staff-proxy',
        exchangeId: 'ex_wrong',
      }),
    },
  });
  assert.equal(wrongStatus.ok, false);
  assert.equal(wrongStatus.error, null);
  assert.equal(wrongStatus.trace.length, 1);
  assert.deepEqual([wrongStatus.trace[0]!.status, wrongStatus.trace[0]!.ok, wrongStatus.trace[0]!.error],
    [400, false, null]);

  // A typed proxy failure is preserved; an untyped throw maps to egress transport.
  const typed = await executeReleasedSkill({
    skill, catalog, changeSet, inputs: { item: 'widget' }, secrets: { API_KEY: 'k' },
    proxy: {
      transport: 'staff-proxy',
      invoke: async () => { throw Object.assign(new Error('timeout'), { code: 'E_EGRESS_TIMEOUT' }); },
    },
  });
  assert.equal(typed.ok, false);
  assert.equal(typed.error, 'E_EGRESS_TIMEOUT');
  assert.equal(typed.trace[0]!.error, 'E_EGRESS_TIMEOUT');
  const untyped = await executeReleasedSkill({
    skill, catalog, changeSet, inputs: { item: 'widget' }, secrets: { API_KEY: 'k' },
    proxy: {
      transport: 'staff-proxy',
      invoke: async () => { throw 'boom'; },
    },
  });
  assert.equal(untyped.ok, false);
  assert.equal(untyped.error, API_SKILL_ERRORS.EGRESS_TRANSPORT);
});
