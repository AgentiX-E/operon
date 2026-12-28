import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, evaluateSkill, prepareOperationAuth, resolveOperationAuth,
  createOAuth2TokenSource, OAUTH2_TOKEN_DEFAULTS, evaluationIsCurrent, oauth2CredentialId,
  executionIsCurrent,
  buildReleaseChangeSet, createReleaseHub, requestRelease, decideRelease, executeReleasedSkill,
  fingerprintCredential, createStaffProxy, createStaffProxyClient, ingestApiSkill,
} from '../../dist/skills/index.js';
import type {
  ApiCatalog, OAuth2TokenLease, OAuth2TokenRequest, OperationTokenSource,
} from '../../dist/skills/index.js';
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

async function withTokenServer(grants: Array<{ access_token: string; expires_in: number } | null>) {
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
      if (grant === null) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'server_error' }));
        return;
      }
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

type GuardedHit = { method: string; url: string; headers: Record<string, string | string[] | undefined> };

/** Upstream that accepts only the currently valid access tokens and answers 401 otherwise. */
async function withGuardedServer(
  initialValid: string[], placement: 'header' | 'query' = 'header',
) {
  let valid = new Set(initialValid);
  const hits: GuardedHit[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    hits.push({ method: req.method ?? '', url, headers: req.headers });
    let presented: string | null = null;
    if (placement === 'header') {
      const header = req.headers.authorization;
      presented = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : null;
    } else {
      presented = new URL(url, 'http://local.test').searchParams.get('access_token');
    }
    if (req.method === 'POST' && url.startsWith('/orders') && presented !== null && valid.has(presented)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ord-1' }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_token' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    hits,
    setValid(next: string[]) { valid = new Set(next); },
    close: () => new Promise<void>((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function sessionClient(
  transport: ReturnType<typeof dialTransport>, sessionId: string,
) {
  const store = createMemoryWhitelistStore();
  const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }), now: () => 1000 });
  const proxy = createStaffProxy({
    policy,
    transport,
    credentials: { alice: fingerprintCredential('alice', 'good') },
    now: () => 1000,
  });
  assert.equal(proxy.open({ sessionId, principal: 'alice', token: 'good' }).ok, true);
  return { store, proxy, client: createStaffProxyClient(proxy, { sessionId }) };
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

test('upstream 401 forces one OAuth2 refresh and a single retry in evaluation and prod execution', async () => {
  const nonProd = await withGuardedServer(['at-new']);
  const prod = await withGuardedServer(['at-third']);
  const tokens = await withTokenServer([
    { access_token: 'at-old', expires_in: 3600 },
    { access_token: 'at-new', expires_in: 3600 },
    { access_token: 'at-third', expires_in: 3600 },
  ]);
  try {
    const oauth = createOAuth2TokenSource({
      fetchToken: httpFetcher(tokens.port, () => 10_000),
      now: () => 10_000,
    });
    const registry = { oauth: { type: 'oauth2', headerName: 'Authorization', prefix: 'Bearer' } };
    const catalog = attachOperationAuth(ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: {
        'non-prod': `http://sandbox.orders.test:${nonProd.port}`,
        prod: `http://orders.test:${prod.port}`,
      },
    }), { credential: 'oauth' });
    const skill = orderSkill();
    const { store, proxy, client } = sessionClient(
      dialTransport({ 'sandbox.orders.test': nonProd.port, 'orders.test': prod.port }), 'eval-401',
    );
    store.upsert({
      host: 'sandbox.orders.test',
      port: nonProd.port,
      methods: ['POST'],
      expiresAt: null,
      grantedBy: 'apiskill-eval',
      note: 'evaluation',
    });

    const evaluation = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry, oauth, proxy: client,
    });
    assert.equal(evaluation.pass, true);
    assert.equal(evaluation.error, null);
    assert.equal(evaluation.trace.length, 1);
    assert.equal(evaluation.trace[0]!.attempts, 2);
    assert.equal(evaluation.trace[0]!.status, 200);
    assert.deepEqual(
      nonProd.hits.map((hit) => hit.headers.authorization),
      ['Bearer at-old', 'Bearer at-new'],
    );
    assert.equal(tokens.requests.length, 2);
    assert.equal(JSON.stringify(evaluation).includes('at-old'), false);
    assert.equal(JSON.stringify(evaluation).includes('at-new'), false);
    assert.equal(proxy.auditJsonl().includes('at-old'), false);
    assert.equal(proxy.auditJsonl().includes('at-new'), false);
    assert.equal(evaluationIsCurrent(evaluation, skill, catalog), true);

    // A revoked Prod token triggers the same forced refresh and single retry.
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
      skill, catalog, changeSet, proxy: client, inputs: { item: 'widget' }, credentials: registry, oauth,
    });
    assert.equal(execution.ok, true);
    assert.equal(execution.trace.length, 1);
    assert.equal(execution.trace[0]!.attempts, 2);
    assert.equal(execution.trace[0]!.status, 200);
    assert.deepEqual(
      prod.hits.map((hit) => hit.headers.authorization),
      ['Bearer at-new', 'Bearer at-third'],
    );
    assert.equal(tokens.requests.length, 3);
    assert.equal(executionIsCurrent(execution, skill, catalog, changeSet), true);
    assert.equal(JSON.stringify(execution).includes('at-third'), false);
    assert.equal(proxy.auditJsonl().includes('at-third'), false);
  } finally {
    await nonProd.close();
    await prod.close();
    await tokens.close();
  }
});

test('a query-placed OAuth2 token refreshes on 401 and the retried URL carries the new token', async () => {
  const nonProd = await withGuardedServer(['at-new'], 'query');
  const tokens = await withTokenServer([
    { access_token: 'at-old', expires_in: 3600 },
    { access_token: 'at-new', expires_in: 3600 },
  ]);
  try {
    const oauth = createOAuth2TokenSource({
      fetchToken: httpFetcher(tokens.port, () => 10_000),
      now: () => 10_000,
    });
    const registry = { oauth: { type: 'oauth2', in: 'query', name: 'access_token' } };
    const catalog = attachOperationAuth(ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: { 'non-prod': `http://sandbox.orders.test:${nonProd.port}` },
    }), { credential: 'oauth' });
    const { store, client } = sessionClient(
      dialTransport({ 'sandbox.orders.test': nonProd.port }), 'eval-401-query',
    );
    store.upsert({
      host: 'sandbox.orders.test',
      port: nonProd.port,
      methods: ['POST'],
      expiresAt: null,
      grantedBy: 'apiskill-eval',
      note: 'evaluation',
    });
    const evaluation = await evaluateSkill({
      skill: orderSkill(), catalog, inputs: { item: 'widget' }, credentials: registry, oauth, proxy: client,
    });
    assert.equal(evaluation.pass, true);
    assert.equal(evaluation.trace[0]!.attempts, 2);
    assert.deepEqual(nonProd.hits.map((hit) => hit.url), [
      '/orders?access_token=at-old', '/orders?access_token=at-new',
    ]);
    assert.equal(tokens.requests.length, 2);
    assert.equal(JSON.stringify(evaluation).includes('at-old'), false);
    assert.equal(JSON.stringify(evaluation).includes('at-new'), false);
  } finally {
    await nonProd.close();
    await tokens.close();
  }
});

test('401 failures without a usable refresh path stop after the allowed attempts', async () => {
  const guarded = await withGuardedServer([]);
  const tokens = await withTokenServer([
    { access_token: 'at-old', expires_in: 3600 },
    { access_token: 'at-new', expires_in: 3600 },
  ]);
  try {
    const registry = { oauth: { type: 'oauth2', headerName: 'Authorization', prefix: 'Bearer' } };
    const catalog = attachOperationAuth(ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: { 'non-prod': `http://sandbox.orders.test:${guarded.port}` },
    }), { credential: 'oauth' });
    const skill = orderSkill();
    const { store, client } = sessionClient(
      dialTransport({ 'sandbox.orders.test': guarded.port }), 'eval-401-none',
    );
    store.upsert({
      host: 'sandbox.orders.test',
      port: guarded.port,
      methods: ['POST'],
      expiresAt: null,
      grantedBy: 'apiskill-eval',
      note: 'evaluation',
    });

    // A custom source without refresh cannot rotate the bad token: one attempt only.
    const noRefresh = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry,
      oauth: { token: async () => 'at-static' }, proxy: client,
    });
    assert.equal(noRefresh.pass, false);
    assert.equal(noRefresh.error, null);
    assert.equal(noRefresh.trace[0]!.status, 401);
    assert.equal('attempts' in noRefresh.trace[0]!, false);
    assert.equal(guarded.hits.length, 1);

    // A refresh that succeeds but still yields a 401 is not retried a second time.
    guarded.hits.length = 0;
    const oauth = createOAuth2TokenSource({
      fetchToken: httpFetcher(tokens.port, () => 10_000),
      now: () => 10_000,
    });
    const stillDenied = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry, oauth, proxy: client,
    });
    assert.equal(stillDenied.pass, false);
    assert.equal(stillDenied.error, null);
    assert.equal(stillDenied.trace[0]!.attempts, 2);
    assert.equal(stillDenied.trace[0]!.status, 401);
    assert.deepEqual(
      guarded.hits.map((hit) => hit.headers.authorization),
      ['Bearer at-old', 'Bearer at-new'],
    );
    assert.equal(tokens.requests.length, 2);

    // A refresh failure fails the step closed with the refresh error and no second call.
    guarded.hits.length = 0;
    const failingTokens = await withTokenServer([
      { access_token: 'at-old', expires_in: 3600 },
      null,
    ]);
    try {
      const typedFailure = await evaluateSkill({
        skill, catalog, inputs: { item: 'widget' }, credentials: registry,
        oauth: createOAuth2TokenSource({
          fetchToken: httpFetcher(failingTokens.port, () => 10_000),
          now: () => 10_000,
        }),
        proxy: client,
      });
      assert.equal(typedFailure.pass, false);
      assert.equal(typedFailure.error, API_SKILL_ERRORS.SECRET_MISSING);
      assert.equal(typedFailure.trace[0]!.status, 401);
      assert.equal(typedFailure.trace[0]!.error, API_SKILL_ERRORS.SECRET_MISSING);
      assert.equal('attempts' in typedFailure.trace[0]!, false);
      assert.equal(guarded.hits.length, 1);
      assert.equal(failingTokens.requests.length, 2);
    } finally {
      await failingTokens.close();
    }

    // An untyped refresh throw maps to the caller-specific fallback code.
    guarded.hits.length = 0;
    const untypedFailure = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry,
      oauth: {
        token: async () => 'at-static',
        refresh: async () => { throw new Error('refresh exploded'); },
      },
      proxy: client,
    });
    assert.equal(untypedFailure.pass, false);
    assert.equal(untypedFailure.error, API_SKILL_ERRORS.EVALUATION_UNAVAILABLE);
    assert.equal(untypedFailure.trace[0]!.error, API_SKILL_ERRORS.EVALUATION_UNAVAILABLE);
    assert.equal(guarded.hits.length, 1);

    // Non-oauth auth never retries a 401 even when an oauth source is configured.
    let unusedFetches = 0;
    const unusedSource = createOAuth2TokenSource({
      fetchToken: () => { unusedFetches += 1; return { accessToken: 'at-unused', expiresAt: 100_000 }; },
      now: () => 0,
    });
    const plainCatalog = ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: { 'non-prod': `http://sandbox.orders.test:${guarded.port}` },
    });
    guarded.hits.length = 0;
    const plain = await evaluateSkill({
      skill, catalog: plainCatalog, inputs: { item: 'widget' }, secrets: { BEARER_AUTH: 'bad-key' },
      oauth: unusedSource, proxy: client,
    });
    assert.equal(plain.pass, false);
    assert.equal(plain.trace[0]!.status, 401);
    assert.equal('attempts' in plain.trace[0]!, false);
    assert.equal(guarded.hits.length, 1);
    assert.equal(unusedFetches, 0);

    // Proxy results that were not allowed or not relayed by the staff proxy never retry.
    let probeFetches = 0;
    const probeSource = createOAuth2TokenSource({
      fetchToken: () => { probeFetches += 1; return { accessToken: 'at-probe', expiresAt: 100_000 }; },
      now: () => 0,
    });
    const foreign = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry, oauth: probeSource,
      proxy: { transport: 'staff-proxy', invoke: async () => ({
        via: 'direct', status: 401, allowed: true, exchangeId: 'ex-foreign', body: {},
      }) },
    });
    assert.equal(foreign.pass, false);
    assert.equal(foreign.trace[0]!.via, null);
    assert.equal('attempts' in foreign.trace[0]!, false);
    const denied = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry, oauth: probeSource,
      proxy: { transport: 'staff-proxy', invoke: async () => ({
        via: 'staff-proxy', status: 401, allowed: false, exchangeId: null, body: {},
      }) },
    });
    assert.equal(denied.pass, false);
    assert.equal(denied.trace[0]!.allowed, false);
    assert.equal('attempts' in denied.trace[0]!, false);
    assert.equal(probeFetches, 1);
  } finally {
    await guarded.close();
    await tokens.close();
  }
});

test('oauth2 refresh is compare-and-clear, single-flight and validated', async () => {
  let calls = 0;
  const source = createOAuth2TokenSource({
    fetchToken: () => {
      calls += 1;
      return { accessToken: `at-${calls}`, expiresAt: 10_000 };
    },
    refreshSkewMs: 10,
    now: () => 0,
  });
  assert.equal(await source.token('svc'), 'at-1');

  // A stale token that no longer matches the cache does not force another fetch.
  assert.equal(await source.refresh('svc', 'at-stale'), 'at-1');
  assert.equal(calls, 1);

  // A matching stale token forces exactly one refresh and the new token is cached.
  assert.equal(await source.refresh('svc', 'at-1'), 'at-2');
  assert.equal(calls, 2);
  assert.equal(await source.token('svc'), 'at-2');

  // Refreshing after a cache invalidation fetches from scratch.
  source.invalidate('svc');
  assert.equal(await source.refresh('svc', 'at-2'), 'at-3');
  assert.equal(calls, 3);

  // A cached token different from the stale one but inside the skew window refreshes.
  let skewNow = 0;
  let skewCalls = 0;
  const skewed = createOAuth2TokenSource({
    fetchToken: () => {
      skewCalls += 1;
      return { accessToken: `at-skew-${skewCalls}`, expiresAt: skewNow === 0 ? 100 : 10_000 };
    },
    refreshSkewMs: 10,
    now: () => skewNow,
  });
  assert.equal(await skewed.token('svc'), 'at-skew-1');
  skewNow = 95;
  assert.equal(await skewed.refresh('svc', 'other-stale'), 'at-skew-2');
  assert.equal(skewCalls, 2);

  // Concurrent forced refreshes for the same stale token coalesce into one fetch.
  let release: (lease: OAuth2TokenLease) => void = () => {};
  let fetches = 0;
  const deferred = createOAuth2TokenSource({
    fetchToken: () => {
      fetches += 1;
      if (fetches === 1) return { accessToken: 'at-base', expiresAt: 100_000 };
      return new Promise<OAuth2TokenLease>((resolve) => { release = resolve; });
    },
    refreshSkewMs: 10,
    now: () => 0,
  });
  assert.equal(await deferred.token('svc'), 'at-base');
  const first = deferred.refresh('svc', 'at-base');
  const second = deferred.refresh('svc', 'at-base');
  release({ accessToken: 'at-shared-2', expiresAt: 100_000 });
  assert.deepEqual(await Promise.all([first, second]), ['at-shared-2', 'at-shared-2']);
  assert.equal(fetches, 2);
  assert.equal(await deferred.token('svc'), 'at-shared-2');

  await assert.rejects(source.refresh('', 'at-x'), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(source.refresh('bad id', 'at-x'), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(source.refresh('svc', ''), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(source.refresh('svc', 7 as unknown as string), isCode(API_SKILL_ERRORS.INPUT));
  await assert.rejects(source.refresh('svc', 'a\nb'), isCode(API_SKILL_ERRORS.INPUT));
});

test('oauth2CredentialId recognises only single-field oauth2 credential references', () => {
  const registry = {
    oauth: { type: 'oauth2', headerName: 'Authorization', prefix: 'Bearer' },
    plain: { secretRef: '$secrets.K', headerName: 'X-Key' },
    chained: { type: 'oauth2', credential: 'other' },
  };
  assert.equal(oauth2CredentialId(null), null);
  assert.equal(oauth2CredentialId({}), null);
  assert.equal(oauth2CredentialId({ auth: null }), null);
  assert.equal(oauth2CredentialId({ auth: { type: 'bearer', secretRef: '$secrets.K' } }), null);
  assert.equal(oauth2CredentialId(
    { auth: { credential: 'oauth', secretRef: '$secrets.K' } }, { credentials: registry },
  ), null);
  assert.equal(oauth2CredentialId({ auth: { credential: 7 } }, { credentials: registry }), null);
  assert.equal(oauth2CredentialId({ auth: { credential: 'bad id' } }, { credentials: registry }), null);
  assert.equal(oauth2CredentialId({ auth: { credential: 'missing' } }, { credentials: registry }), null);
  assert.equal(oauth2CredentialId({ auth: { credential: 'plain' } }, { credentials: registry }), null);
  assert.equal(oauth2CredentialId({ auth: { credential: 'chained' } }, { credentials: registry }), null);
  assert.equal(oauth2CredentialId(
    { auth: { credential: 'oauth' } }, { credentials: { oauth: 'not-an-object' } },
  ), null);
  assert.equal(oauth2CredentialId({ auth: { credential: 'oauth' } }, { credentials: registry }), 'oauth');
  assert.throws(() => oauth2CredentialId(
    { auth: { credential: 'oauth' } }, { credentials: [] as unknown as Record<string, unknown> },
  ), isCode(API_SKILL_ERRORS.INPUT));
});
