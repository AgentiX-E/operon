import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, evaluateSkill, prepareOperationAuth, resolveOperationAuth,
  createOAuth2TokenSource, OAUTH2_TOKEN_DEFAULTS, executionIsCurrent,
  buildReleaseChangeSet, createReleaseHub, requestRelease, decideRelease, executeReleasedSkill,
  fingerprintCredential, createStaffProxy, createStaffProxyClient, ingestApiSkill,
} from '../dist/index.js';
import type {
  ApiCatalog, OAuth2TokenLease, OAuth2TokenRequest, OperationTokenSource,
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
const missingRef = (ref: string) => (err: unknown): boolean =>
  codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
  && (err as { details: { ref: string } }).details.ref === ref;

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

async function withTokenServer(grants: Array<{ access_token: string; expires_in: number }>) {
  let calls = 0;
  const requests: Array<{ url: string; contentType: string | undefined; body: string }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ url: req.url ?? '/', contentType: req.headers['content-type'], body });
      const grant = grants[Math.min(calls, grants.length - 1)]!;
      calls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(grant));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    requests,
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

function attachOperationAuth(catalog: ApiCatalog, auth: unknown): ApiCatalog {
  const operations = catalog.operations.map((operation) => (operation.operationId === 'createOrder'
    ? { ...operation, auth: auth as Record<string, unknown> | null }
    : operation));
  return { ...catalog, operations, digest: '' };
}

/** Real HTTP token fetcher: POST JSON to the local token endpoint through `httpRequest`. */
function httpFetcher(port: number, now: () => number) {
  return (request: OAuth2TokenRequest): Promise<OAuth2TokenLease> => new Promise((resolve, reject) => {
    const payload = JSON.stringify({ credential_id: request.credentialId, now: request.now });
    const client = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/oauth/token',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            access_token: string; expires_in: number;
          };
          resolve({ accessToken: parsed.access_token, expiresAt: now() + parsed.expires_in * 1000 });
        } catch (err) {
          reject(err);
        }
      });
    });
    client.on('error', reject);
    client.end(payload);
  });
}

test('oauth2 credential token is refreshed through the injected source and injected at the proxy boundary', async () => {
  const nonProd = await withJsonServer();
  const prod = await withJsonServer();
  const tokens = await withTokenServer([
    { access_token: 'at-first-123', expires_in: 3600 },
    { access_token: 'at-second-456', expires_in: 3600 },
  ]);
  try {
    let clock = 10_000;
    const oauth = createOAuth2TokenSource({
      fetchToken: httpFetcher(tokens.port, () => clock),
      now: () => clock,
    });
    const registry = {
      oauth: { type: 'oauth2', headerName: 'Authorization', prefix: 'Bearer' },
    };
    const catalog = attachOperationAuth(
      ingestApiSkill({
        openapi: [orderOpenApi()],
        overrides: {
          'non-prod': `http://sandbox.orders.test:${nonProd.port}`,
          prod: `http://orders.test:${prod.port}`,
        },
      }),
      { credential: 'oauth' },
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
    assert.equal(proxy.open({ sessionId: 'eval-oauth', principal: 'alice', token: 'good' }).ok, true);
    const client = createStaffProxyClient(proxy, { sessionId: 'eval-oauth' });

    // Missing token source fails closed before any proxy call, socket or audit record.
    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry, proxy: client,
    }), missingRef('oauth'));
    assert.equal(nonProd.hits.length, 0);
    assert.equal(nonProd.connections(), 0);
    assert.equal(proxy.audit().length, 0);
    assert.equal(tokens.requests.length, 0);

    // Invalid oauth option values are rejected at the entry points.
    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry, oauth: {}, proxy: client,
    }), isCode(API_SKILL_ERRORS.INPUT));
    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry, oauth: 5, proxy: client,
    }), isCode(API_SKILL_ERRORS.INPUT));

    const evaluation = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry, oauth, proxy: client,
    });
    assert.equal(evaluation.pass, true);
    assert.equal(evaluation.error, null);
    assert.equal(nonProd.hits.length, 1);
    assert.equal(nonProd.hits[0]!.headers.authorization, 'Bearer at-first-123');
    assert.equal(tokens.requests.length, 1);
    assert.equal(tokens.requests[0]!.url, '/oauth/token');
    assert.equal(tokens.requests[0]!.contentType, 'application/json');
    assert.deepEqual(JSON.parse(tokens.requests[0]!.body), { credential_id: 'oauth', now: 10000 });
    assert.equal(JSON.stringify(evaluation).includes('at-first-123'), false);
    assert.equal(proxy.auditJsonl().includes('at-first-123'), false);

    // The released Prod execution reuses the cached token (no second refresh).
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
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' }, credentials: registry, oauth: {},
    }), isCode(API_SKILL_ERRORS.INPUT));
    await assert.rejects(executeReleasedSkill({
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' }, credentials: registry, oauth: 'nope',
    }), isCode(API_SKILL_ERRORS.INPUT));
    const execution = await executeReleasedSkill({
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' }, credentials: registry, oauth,
    });
    assert.equal(execution.ok, true);
    assert.equal(executionIsCurrent(execution, skill, catalog, changeSet), true);
    assert.equal(prod.hits.length, 1);
    assert.equal(prod.hits[0]!.headers.authorization, 'Bearer at-first-123');
    assert.equal(tokens.requests.length, 1);
    assert.equal(JSON.stringify(execution).includes('at-first-123'), false);
    assert.equal(proxy.auditJsonl().includes('at-first-123'), false);

    // Past the 60s refresh skew the next call refreshes once and injects the new token.
    clock += 3_599_000;
    const refreshed = await executeReleasedSkill({
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' }, credentials: registry, oauth,
    });
    assert.equal(refreshed.ok, true);
    assert.equal(prod.hits.length, 2);
    assert.equal(prod.hits[1]!.headers.authorization, 'Bearer at-second-456');
    assert.equal(tokens.requests.length, 2);
    assert.equal(JSON.stringify(refreshed).includes('at-second-456'), false);
  } finally {
    await nonProd.close();
    await prod.close();
    await tokens.close();
  }
});

test('oauth2 token source caches, refreshes at the skew boundary, coalesces and invalidates', async () => {
  let now = 0;
  const leases: OAuth2TokenLease[] = [
    { accessToken: 'at-1', expiresAt: 20 },
    { accessToken: 'at-2', expiresAt: 1000 },
    { accessToken: 'at-3', expiresAt: 5000 },
    { accessToken: 'at-4', expiresAt: 9000 },
  ];
  let calls = 0;
  const requests: OAuth2TokenRequest[] = [];
  const source = createOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      requests.push(request);
      const lease = leases[Math.min(calls, leases.length - 1)]!;
      calls += 1;
      return lease;
    },
    refreshSkewMs: 10,
    now: () => now,
  });
  assert.deepEqual(OAUTH2_TOKEN_DEFAULTS, { refreshSkewMs: 60000 });

  // First call fetches; repeat calls inside the skew window stay on the cache.
  assert.equal(await source.token('svc'), 'at-1');
  assert.equal(await source.token('svc'), 'at-1');
  assert.equal(calls, 1);
  assert.deepEqual(requests[0], { credentialId: 'svc', now: 0 });
  now = 9;
  assert.equal(await source.token('svc'), 'at-1');
  assert.equal(calls, 1);

  // At the boundary (expiresAt - now === skew) the cache is refreshed.
  now = 10;
  assert.equal(await source.token('svc'), 'at-2');
  assert.equal(calls, 2);
  assert.deepEqual(requests[1], { credentialId: 'svc', now: 10 });

  // Concurrent calls for one id coalesce into a single refresh.
  now = 950;
  let release: (lease: OAuth2TokenLease) => void = () => {};
  const deferred = createOAuth2TokenSource({
    fetchToken: () => new Promise<OAuth2TokenLease>((resolve) => { release = resolve; }),
    refreshSkewMs: 10,
    now: () => now,
  });
  const first = deferred.token('svc');
  const second = deferred.token('svc');
  const third = deferred.token('svc');
  release({ accessToken: 'at-shared', expiresAt: 100_000 });
  const shared = await Promise.all([first, second, third]);
  assert.deepEqual(shared, ['at-shared', 'at-shared', 'at-shared']);
  assert.equal(await deferred.token('svc'), 'at-shared');

  // Invalidate clears a cached token and forces the next call to refresh.
  source.invalidate('svc');
  now = 11;
  assert.equal(await source.token('svc'), 'at-3');
  assert.equal(calls, 3);

  // Invalidate during an in-flight refresh prevents the stale result from being cached.
  let releaseStale: (lease: OAuth2TokenLease) => void = () => {};
  let inFlightCalls = 0;
  const racing = createOAuth2TokenSource({
    fetchToken: () => {
      inFlightCalls += 1;
      if (inFlightCalls === 1) {
        return new Promise<OAuth2TokenLease>((resolve) => { releaseStale = resolve; });
      }
      return { accessToken: 'at-fresh', expiresAt: 100_000 };
    },
    now: () => 0,
  });
  const stale = racing.token('svc');
  racing.invalidate('svc');
  releaseStale({ accessToken: 'at-stale', expiresAt: 100_000 });
  assert.equal(await stale, 'at-stale');
  assert.equal(await racing.token('svc'), 'at-fresh');
  assert.equal(inFlightCalls, 2);
  assert.equal(await racing.token('svc'), 'at-fresh');
  assert.equal(inFlightCalls, 2);

  // A failed refresh is not cached and a later call can recover.
  let attempt = 0;
  const flaky = createOAuth2TokenSource({
    fetchToken: () => {
      attempt += 1;
      if (attempt === 1) throw new Error('boom');
      return { accessToken: 'at-recovered', expiresAt: 1000 };
    },
    now: () => 0,
  });
  await assert.rejects(flaky.token('svc'), missingRef('svc'));
  assert.equal(await flaky.token('svc'), 'at-recovered');
  assert.equal(attempt, 2);

  // Default clock works when no clock is injected.
  const wall = createOAuth2TokenSource({
    fetchToken: () => ({ accessToken: 'at-wall', expiresAt: Date.now() + 120_000 }),
  });
  assert.equal(await wall.token('svc'), 'at-wall');
});

test('oauth2 resolution and token source reject every malformed input fail-closed', async () => {
  const invalidSource = (options: unknown) => {
    assert.throws(() => createOAuth2TokenSource(options), isCode(API_SKILL_ERRORS.INPUT));
  };
  invalidSource(undefined);
  invalidSource(null);
  invalidSource({});
  invalidSource({ fetchToken: 'nope' });
  invalidSource({ fetchToken: () => ({}), refreshSkewMs: -1 });
  invalidSource({ fetchToken: () => ({}), refreshSkewMs: Number.NaN });
  invalidSource({ fetchToken: () => ({}), refreshSkewMs: '10' });
  invalidSource({ fetchToken: () => ({}), now: 5 });

  const oneLease = () => ({ accessToken: 'at', expiresAt: 1000 });
  for (const bad of [7, '', 'bad id']) {
    const source = createOAuth2TokenSource({ fetchToken: oneLease, now: () => 0 });
    await assert.rejects(source.token(bad as unknown as string), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => source.invalidate(bad as unknown as string), isCode(API_SKILL_ERRORS.INPUT));
  }

  const badLeases: unknown[] = [
    null,
    [],
    {},
    { accessToken: '', expiresAt: 1000 },
    { accessToken: 7, expiresAt: 1000 },
    { accessToken: 'a\nb', expiresAt: 1000 },
    { accessToken: 'at', expiresAt: '1000' },
    { accessToken: 'at', expiresAt: Number.NaN },
    { accessToken: 'at', expiresAt: 0 },
  ];
  for (const lease of badLeases) {
    const source = createOAuth2TokenSource({ fetchToken: (() => lease) as never, now: () => 0 });
    await assert.rejects(source.token('svc'), missingRef('svc'));
  }
  const rejecting = createOAuth2TokenSource({
    fetchToken: () => Promise.reject(new Error('token endpoint down')),
    now: () => 0,
  });
  await assert.rejects(rejecting.token('svc'), missingRef('svc'));

  const registry = {
    oauth: { type: 'oauth2', headerName: 'Authorization', prefix: 'Bearer' },
    query: { type: 'oauth2', in: 'query', name: 'access_token' },
  };
  const op = (auth: unknown) => ({ operationId: 'createOrder', auth });

  // Synchronous resolver paths for oauth2 tokens.
  assert.deepEqual(resolveOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry, tokens: { oauth: 'at-sync' },
  }), { headers: { Authorization: 'Bearer at-sync' }, query: {} });
  assert.deepEqual(resolveOperationAuth(op({ credential: 'query' }), {}, {
    credentials: registry, tokens: { query: 'at-q' },
  }), { headers: {}, query: { access_token: 'at-q' } });
  assert.throws(() => resolveOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry, tokens: {},
  }), missingRef('oauth'));
  assert.throws(() => resolveOperationAuth(op({ credential: 'oauth' }), {}, { credentials: registry }),
    missingRef('oauth'));
  assert.throws(() => resolveOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry, tokens: [] as unknown as Record<string, string>,
  }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry, tokens: { oauth: 7 as unknown as string },
  }), missingRef('oauth'));
  assert.throws(() => resolveOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry, tokens: { oauth: '' },
  }), missingRef('oauth'));
  assert.throws(() => resolveOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry, tokens: { oauth: 'a\r\nb' },
  }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => resolveOperationAuth(op({ type: 'oauth2', secretRef: '$secrets.X' }), { X: 'v' }),
    isCode(API_SKILL_ERRORS.INPUT));

  // Async preparation: non-oauth operations fall through unchanged.
  assert.deepEqual(await prepareOperationAuth(null), { headers: {}, query: {} });
  assert.deepEqual(await prepareOperationAuth(
    { auth: { secretRef: '$secrets.K', headerName: 'X-Key' } }, { K: 'v' },
  ), { headers: { 'X-Key': 'v' }, query: {} });
  assert.deepEqual(await prepareOperationAuth(
    op({ credential: 'plain' }), { K: 'v' },
    { credentials: { plain: { secretRef: '$secrets.K', headerName: 'X-Key' } } },
  ), { headers: { 'X-Key': 'v' }, query: {} });

  // Missing or malformed oauth sources fail closed.
  await assert.rejects(prepareOperationAuth(op({ credential: 'oauth' }), {}, { credentials: registry }),
    missingRef('oauth'));
  await assert.rejects(prepareOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry, oauth: null as unknown as OperationTokenSource,
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(prepareOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry, oauth: {} as unknown as OperationTokenSource,
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(prepareOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry,
    tokens: [] as unknown as Record<string, string>,
    oauth: { token: async () => 'at-x' },
  }), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(prepareOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry,
    oauth: { token: async () => '' },
  }), missingRef('oauth'));
  await assert.rejects(prepareOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry,
    oauth: { token: async () => 'a\nb' },
  }), isCode(API_SKILL_ERRORS.INPUT));

  // A custom token source merges into pre-existing token entries and resolves placements.
  assert.deepEqual(await prepareOperationAuth(op({ credential: 'oauth' }), {}, {
    credentials: registry,
    tokens: { other: 'keep' },
    oauth: { token: async () => 'at-custom' },
  }), { headers: { Authorization: 'Bearer at-custom' }, query: {} });
  assert.deepEqual(await prepareOperationAuth(op({ credential: 'query' }), {}, {
    credentials: registry,
    oauth: { token: async () => 'at-custom-q' },
  }), { headers: {}, query: { access_token: 'at-custom-q' } });
});
