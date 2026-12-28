import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, evaluateSkill,
  createOAuth2TokenSource, ingestApiSkill, fingerprintCredential,
  createStaffProxy, createStaffProxyClient,
} from '../../dist/skills/index.js';
import type {
  OAuth2RefreshTokenWriteback, OAuth2TokenLease, OAuth2TokenRequest, OAuth2TokenSourceOptions,
} from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createMemoryWhitelistStore, createEgressPolicy } = __sandbox;

const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;
const isCode = (code: string) => (err: unknown): boolean => (err as { code?: string }).code === code;
const missingRef = (ref: string) => (err: unknown): boolean =>
  codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
  && (err as { details: { ref: string } }).details.ref === ref;

test('refresh token rotation is written back once per new token and superseded tokens are never replayed', async () => {
  let now = 0;
  const requests: OAuth2TokenRequest[] = [];
  const writes: OAuth2RefreshTokenWriteback[] = [];
  const grants: Array<{ accessToken: string; expiresAt: number; refreshToken?: string }> = [
    { accessToken: 'at-1', expiresAt: 100, refreshToken: 'rt-1' },
    { accessToken: 'at-2', expiresAt: 200, refreshToken: 'rt-1' },
    { accessToken: 'at-3', expiresAt: 300, refreshToken: 'rt-2' },
    { accessToken: 'at-4', expiresAt: 400, refreshToken: 'rt-3' },
  ];
  let granted = 0;
  const source = createOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      requests.push(request);
      const grant = grants[Math.min(granted, grants.length - 1)]!;
      granted += 1;
      return grant;
    },
    writeRefreshToken: (writeback: OAuth2RefreshTokenWriteback) => { writes.push(writeback); },
    refreshSkewMs: 10,
    now: () => now,
  });

  // First acquisition carries no refresh token and persists the one issued.
  assert.equal(await source.token('svc'), 'at-1');
  assert.deepEqual(requests[0], { credentialId: 'svc', now: 0 });
  assert.deepEqual(writes, [{ credentialId: 'svc', refreshToken: 'rt-1', now: 0 }]);
  assert.equal(await source.token('svc'), 'at-1');
  assert.equal(granted, 1);

  // A second credential starts without the first credential's refresh token.
  const otherRequests: OAuth2TokenRequest[] = [];
  const otherWrites: OAuth2RefreshTokenWriteback[] = [];
  const isolated = createOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      otherRequests.push(request);
      return { accessToken: 'at-other', expiresAt: 100, refreshToken: 'rt-other' };
    },
    writeRefreshToken: (writeback: OAuth2RefreshTokenWriteback) => { otherWrites.push(writeback); },
    refreshSkewMs: 10,
    now: () => now,
  });
  assert.equal(await isolated.token('other'), 'at-other');
  assert.deepEqual(otherRequests, [{ credentialId: 'other', now: 0 }]);
  assert.deepEqual(otherWrites, [{ credentialId: 'other', refreshToken: 'rt-other', now: 0 }]);

  // Past the refresh window the held refresh token is sent; an echoed token is
  // not written back again.
  now = 100;
  assert.equal(await source.token('svc'), 'at-2');
  assert.deepEqual(requests[1], { credentialId: 'svc', now: 100, refreshToken: 'rt-1' });
  assert.equal(writes.length, 1);

  // A rotated token is written back before the new access token is returned, and
  // the next request carries the rotation rather than the superseded token.
  now = 200;
  assert.equal(await source.token('svc'), 'at-3');
  assert.deepEqual(requests[2], { credentialId: 'svc', now: 200, refreshToken: 'rt-1' });
  assert.deepEqual(writes[1], { credentialId: 'svc', refreshToken: 'rt-2', now: 200 });

  now = 300;
  assert.equal(await source.token('svc'), 'at-4');
  assert.deepEqual(requests[3], { credentialId: 'svc', now: 300, refreshToken: 'rt-2' });
  assert.deepEqual(writes[2], { credentialId: 'svc', refreshToken: 'rt-3', now: 300 });
  assert.deepEqual(
    requests.map((request) => request.refreshToken),
    [undefined, 'rt-1', 'rt-1', 'rt-2'],
  );

  // A lease without a refresh token after a persisted rotation needs no write.
  let plainNow = 0;
  const plainRequests: OAuth2TokenRequest[] = [];
  let plainWrites = 0;
  const plain = createOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      plainRequests.push(request);
      return plainRequests.length === 1
        ? { accessToken: 'p-1', expiresAt: 10, refreshToken: 'p-rt' }
        : { accessToken: 'p-2', expiresAt: 20 };
    },
    writeRefreshToken: () => { plainWrites += 1; },
    refreshSkewMs: 5,
    now: () => plainNow,
  });
  assert.equal(await plain.token('p'), 'p-1');
  plainNow = 6;
  assert.equal(await plain.token('p'), 'p-2');
  assert.deepEqual(plainRequests[1], { credentialId: 'p', now: 6, refreshToken: 'p-rt' });
  assert.equal(plainWrites, 1);
});

test('write-back failures fail closed, discard the new access token and retry without replaying the old refresh token', async () => {
  let now = 0;
  const requests: OAuth2TokenRequest[] = [];
  const attempts: OAuth2RefreshTokenWriteback[] = [];
  let failNext = true;
  const source = createOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      requests.push(request);
      return requests.length === 1
        ? { accessToken: 'at-1', expiresAt: 100, refreshToken: 'rt-1' }
        : { accessToken: 'at-2', expiresAt: 200, refreshToken: 'rt-2' };
    },
    writeRefreshToken: (writeback: OAuth2RefreshTokenWriteback) => {
      attempts.push(writeback);
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error('vault unavailable'));
      }
      return undefined;
    },
    now: () => now,
  });

  // The first write-back rejects: nothing is cached, the access token is not
  // returned, and the next fetch uses the rotated refresh token instead of the
  // superseded one.
  await assert.rejects(source.token('svc'), missingRef('svc'));
  assert.equal(requests.length, 1);
  now = 1;
  assert.equal(await source.token('svc'), 'at-2');
  assert.deepEqual(requests[1], { credentialId: 'svc', now: 1, refreshToken: 'rt-1' });
  assert.deepEqual(attempts, [
    { credentialId: 'svc', refreshToken: 'rt-1', now: 0 },
    { credentialId: 'svc', refreshToken: 'rt-2', now: 1 },
  ]);

  // A synchronous writer throw also fails closed; a later grant that omits the
  // refresh token still retries persisting the held rotated value.
  let throwNext = true;
  const heldRetries: OAuth2RefreshTokenWriteback[] = [];
  const syncRequests: OAuth2TokenRequest[] = [];
  const sync = createOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      syncRequests.push(request);
      return syncRequests.length === 1
        ? { accessToken: 's-1', expiresAt: 100, refreshToken: 's-rt' }
        : { accessToken: 's-2', expiresAt: 200 };
    },
    writeRefreshToken: (writeback: OAuth2RefreshTokenWriteback) => {
      heldRetries.push(writeback);
      if (throwNext) {
        throwNext = false;
        throw new Error('disk full');
      }
    },
    now: () => 5,
  });
  await assert.rejects(sync.token('sync'), missingRef('sync'));
  assert.equal(await sync.token('sync'), 's-2');
  assert.deepEqual(syncRequests[1], { credentialId: 'sync', now: 5, refreshToken: 's-rt' });
  assert.deepEqual(heldRetries, [
    { credentialId: 'sync', refreshToken: 's-rt', now: 5 },
    { credentialId: 'sync', refreshToken: 's-rt', now: 5 },
  ]);

  // Once persisted, the held refresh token is not written again.
  const persistedRequests: OAuth2TokenRequest[] = [];
  let persistedWrites = 0;
  const persisted = createOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      persistedRequests.push(request);
      return persistedRequests.length === 1
        ? { accessToken: 'w-1', expiresAt: 10, refreshToken: 'w-rt' }
        : { accessToken: 'w-2', expiresAt: 20 };
    },
    writeRefreshToken: () => { persistedWrites += 1; },
    refreshSkewMs: 5,
    now: () => 7,
  });
  assert.equal(await persisted.token('w'), 'w-1');
  assert.equal(await persisted.token('w'), 'w-2');
  assert.equal(persistedWrites, 1);
  assert.equal(persistedRequests.length, 2);
  assert.deepEqual(persistedRequests[1], { credentialId: 'w', now: 7, refreshToken: 'w-rt' });

  // A lease that introduces a refresh token without a write-back port fails
  // closed rather than silently dropping the rotated credential.
  const requestsWithoutWriter: OAuth2TokenRequest[] = [];
  const noWriter = createOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      requestsWithoutWriter.push(request);
      return { accessToken: 'n-1', expiresAt: 100, refreshToken: 'n-rt' };
    },
    now: () => 0,
  });
  await assert.rejects(noWriter.token('n'), missingRef('n'));
  await assert.rejects(noWriter.token('n'), missingRef('n'));
  assert.equal(requestsWithoutWriter.length, 2);
  assert.equal(requestsWithoutWriter[1]!.refreshToken, 'n-rt');

  // Malformed refresh tokens fail closed like any other malformed lease.
  const badRefreshTokens: unknown[] = [null, 7, '', 'a\nb', 'a\rb', []];
  for (const refreshToken of badRefreshTokens) {
    const bad = createOAuth2TokenSource({
      fetchToken: (() => ({
        accessToken: 'at', expiresAt: 1000, refreshToken,
      })) as never,
      writeRefreshToken: () => {},
      now: () => 0,
    });
    await assert.rejects(bad.token('svc'), missingRef('svc'));
  }

  // Malformed options are rejected at construction.
  assert.throws(() => createOAuth2TokenSource({
    fetchToken: () => ({ accessToken: 'at', expiresAt: 1000 }),
    writeRefreshToken: 'nope',
  } as unknown as OAuth2TokenSourceOptions), isCode(API_SKILL_ERRORS.INPUT));
});

test('concurrent rotations and forced refreshes coalesce into a single fetch and a single write-back', async () => {
  let now = 0;
  let fetches = 0;
  const writes: OAuth2RefreshTokenWriteback[] = [];
  let release: (lease: OAuth2TokenLease) => void = () => {};
  const source = createOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      fetches += 1;
      if (fetches === 1) {
        return {
          accessToken: `at-${request.refreshToken ?? 'root'}`,
          expiresAt: request.refreshToken === undefined ? 100 : 1000,
          refreshToken: request.refreshToken === undefined ? 'rt-1' : 'rt-2',
        };
      }
      return new Promise<OAuth2TokenLease>((resolve) => { release = resolve; });
    },
    writeRefreshToken: (writeback: OAuth2RefreshTokenWriteback) => { writes.push(writeback); },
    refreshSkewMs: 10,
    now: () => now,
  });

  const shared = await Promise.all([source.token('svc'), source.token('svc'), source.token('svc')]);
  assert.deepEqual(shared, ['at-root', 'at-root', 'at-root']);
  assert.equal(fetches, 1);
  assert.deepEqual(writes, [{ credentialId: 'svc', refreshToken: 'rt-1', now: 0 }]);

  // Three concurrent forced refreshes of the stale token share one rotation and
  // one write-back, then all observe the rotated access token.
  now = 100;
  const forced = Promise.all([
    source.refresh('svc', 'at-root'),
    source.refresh('svc', 'at-root'),
    source.refresh('svc', 'at-root'),
  ]);
  release({ accessToken: 'at-rt-1', expiresAt: 1000, refreshToken: 'rt-2' });
  assert.deepEqual(await forced, ['at-rt-1', 'at-rt-1', 'at-rt-1']);
  assert.equal(fetches, 2);
  assert.deepEqual(writes[1], { credentialId: 'svc', refreshToken: 'rt-2', now: 100 });

  // A forced refresh whose rejected token was already replaced reuses the newer
  // cached token without fetching or writing again.
  assert.equal(await source.refresh('svc', 'at-root'), 'at-rt-1');
  assert.equal(fetches, 2);
  assert.equal(writes.length, 2);

  // A forced refresh with a near-expiry cached token joins the normal refresh path.
  const nearExpiry = createOAuth2TokenSource({
    fetchToken: () => new Promise<OAuth2TokenLease>((resolve) => { release = resolve; }),
    writeRefreshToken: () => {},
    now: () => 950,
  });
  const pending = nearExpiry.refresh('svc', 'stale-1');
  release({ accessToken: 'at-fresh', expiresAt: 2000, refreshToken: 'rt-fresh' });
  assert.equal(await pending, 'at-fresh');

  // Invalidating keeps the held refresh token for the next acquisition.
  const invalidatedRequests: OAuth2TokenRequest[] = [];
  const invalidated = createOAuth2TokenSource({
    fetchToken: (request: OAuth2TokenRequest) => {
      invalidatedRequests.push(request);
      return invalidatedRequests.length === 1
        ? { accessToken: 'i-1', expiresAt: 100, refreshToken: 'i-rt' }
        : { accessToken: 'i-2', expiresAt: 200 };
    },
    writeRefreshToken: () => {},
    now: () => 0,
  });
  assert.equal(await invalidated.token('i'), 'i-1');
  invalidated.invalidate('i');
  assert.equal(await invalidated.token('i'), 'i-2');
  assert.deepEqual(invalidatedRequests[1], { credentialId: 'i', now: 0, refreshToken: 'i-rt' });
});

function jsonServer(
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void,
) {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res));
  });
  return new Promise<{ port: number; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise<void>((done) => {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(() => done());
        }),
      });
    });
  });
}

/** Rotation-enforcing token endpoint: reused or unknown refresh tokens answer 400. */
async function withRotatingTokenServer() {
  let issued = 0;
  let currentRefresh: string | null = null;
  const consumed = new Set<string>();
  const requests: Array<{ credentialId: string; refreshToken: string | null }> = [];
  let reuseAttempts = 0;
  const server = await jsonServer((_req, body, res) => {
    const parsed = JSON.parse(body) as { credential_id: string; refresh_token?: string };
    const refreshToken = parsed.refresh_token === undefined ? null : parsed.refresh_token;
    requests.push({ credentialId: parsed.credential_id, refreshToken });
    if (refreshToken !== null
      && (consumed.has(refreshToken) || refreshToken !== currentRefresh)) {
      reuseAttempts += 1;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant' }));
      return;
    }
    if (refreshToken !== null) consumed.add(refreshToken);
    issued += 1;
    const accessToken = `at-rot-${issued}`;
    currentRefresh = `rt-rot-${issued}`;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      access_token: accessToken, expires_in: 3600, refresh_token: currentRefresh,
    }));
  });
  return {
    port: server.port,
    requests,
    reuseAttempts: () => reuseAttempts,
    close: server.close,
  };
}

function httpRotationFetcher(port: number, now: () => number) {
  return (request: OAuth2TokenRequest): Promise<OAuth2TokenLease> => new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      credential_id: request.credentialId,
      now: request.now,
      ...(request.refreshToken === undefined ? {} : { refresh_token: request.refreshToken }),
    });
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
            access_token: string; expires_in: number; refresh_token?: string;
          };
          resolve({
            accessToken: parsed.access_token,
            expiresAt: now() + parsed.expires_in * 1000,
            ...(parsed.refresh_token === undefined ? {} : { refreshToken: parsed.refresh_token }),
          });
        } catch (err) {
          reject(err);
        }
      });
    });
    client.on('error', reject);
    client.end(payload);
  });
}

async function withGuardedUpstream(initialValid: string[]) {
  let valid = new Set(initialValid);
  const hits: Array<{ authorization: string | undefined }> = [];
  const server = await jsonServer((req, _body, res) => {
    const header = req.headers.authorization;
    hits.push({ authorization: header });
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : null;
    if (req.method === 'POST' && token !== null && valid.has(token)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ord-1' }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_token' }));
  });
  return {
    port: server.port,
    hits,
    allow(tokens: string[]) { valid = new Set(tokens); },
    close: server.close,
  };
}

type TransportRequest = {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
};

function dialTransport(routes: Record<string, number>) {
  return {
    request(req: TransportRequest) {
      return new Promise((resolve, reject) => {
        const url = new URL(req.url);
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
          port: routes[url.hostname],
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

function attachOperationAuth(catalog: ReturnType<typeof ingestApiSkill>, auth: unknown) {
  const operations = catalog.operations.map((operation) => (operation.operationId === 'createOrder'
    ? { ...operation, auth: auth as Record<string, unknown> | null }
    : operation));
  return { ...catalog, operations, digest: '' };
}

function sessionFor(upstreamPort: number, sessionId: string) {
  const store = createMemoryWhitelistStore();
  const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }), now: () => 1000 });
  const proxy = createStaffProxy({
    policy,
    transport: dialTransport({ 'sandbox.orders.test': upstreamPort }),
    credentials: { alice: fingerprintCredential('alice', 'good') },
    now: () => 1000,
  });
  assert.equal(proxy.open({ sessionId, principal: 'alice', token: 'good' }).ok, true);
  const client = createStaffProxyClient(proxy, { sessionId });
  store.upsert({
    host: 'sandbox.orders.test',
    port: upstreamPort,
    methods: ['POST'],
    expiresAt: null,
    grantedBy: 'apiskill-eval',
    note: 'evaluation',
  });
  return { store, proxy, client };
}

test('401 rotation over real HTTP writes back the new refresh token and never sends a reused one', async () => {
  const tokens = await withRotatingTokenServer();
  const upstream = await withGuardedUpstream(['at-rot-1']);
  try {
    let clock = 10_000;
    const writes: OAuth2RefreshTokenWriteback[] = [];
    const vault: { refreshToken: string | null } = { refreshToken: null };
    const oauth = createOAuth2TokenSource({
      fetchToken: httpRotationFetcher(tokens.port, () => clock),
      writeRefreshToken: (writeback: OAuth2RefreshTokenWriteback) => {
        writes.push(writeback);
        vault.refreshToken = writeback.refreshToken;
      },
      now: () => clock,
    });
    const registry = { oauth: { type: 'oauth2', headerName: 'Authorization', prefix: 'Bearer' } };
    const catalog = attachOperationAuth(ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: { 'non-prod': `http://sandbox.orders.test:${upstream.port}` },
    }), { credential: 'oauth' });
    const skill = orderSkill();
    const { proxy, client } = sessionFor(upstream.port, 'rotate-401');

    const first = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry, oauth, proxy: client,
    });
    assert.equal(first.pass, true);
    assert.equal(tokens.requests.length, 1);
    assert.equal(tokens.requests[0]!.refreshToken, null);
    assert.deepEqual(writes, [{ credentialId: 'oauth', refreshToken: 'rt-rot-1', now: 10_000 }]);
    assert.equal(vault.refreshToken, 'rt-rot-1');

    // The upstream revokes the first access token: the retry rotates the grant,
    // writes the new refresh token back and succeeds with the new access token.
    upstream.allow(['at-rot-2']);
    clock += 1000;
    const second = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry, oauth, proxy: client,
    });
    assert.equal(second.pass, true);
    assert.equal(second.trace[0]!.attempts, 2);
    assert.deepEqual(upstream.hits.map((hit) => hit.authorization), [
      'Bearer at-rot-1', 'Bearer at-rot-1', 'Bearer at-rot-2',
    ]);
    assert.equal(tokens.requests.length, 2);
    assert.equal(tokens.requests[1]!.refreshToken, 'rt-rot-1');
    assert.deepEqual(writes[1], { credentialId: 'oauth', refreshToken: 'rt-rot-2', now: 11_000 });
    assert.equal(vault.refreshToken, 'rt-rot-2');
    assert.equal(tokens.reuseAttempts(), 0);
    for (const secret of ['at-rot-1', 'at-rot-2', 'rt-rot-1', 'rt-rot-2']) {
      assert.equal(JSON.stringify(second).includes(secret), false);
      assert.equal(proxy.auditJsonl().includes(secret), false);
    }
  } finally {
    await upstream.close();
    await tokens.close();
  }
});

test('a write-back failure fails closed before use and during 401 rotation without retrying the upstream', async () => {
  const tokens = await withRotatingTokenServer();
  const upstream = await withGuardedUpstream([]);
  try {
    let clock = 10_000;
    const registry = { oauth: { type: 'oauth2', headerName: 'Authorization', prefix: 'Bearer' } };
    const catalog = attachOperationAuth(ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: { 'non-prod': `http://sandbox.orders.test:${upstream.port}` },
    }), { credential: 'oauth' });
    const skill = orderSkill();
    const { client } = sessionFor(upstream.port, 'rotate-fail');

    // An initial acquisition whose write-back fails rejects before any upstream call.
    const initialWrites: OAuth2RefreshTokenWriteback[] = [];
    const failingInitial = createOAuth2TokenSource({
      fetchToken: httpRotationFetcher(tokens.port, () => clock),
      writeRefreshToken: (writeback: OAuth2RefreshTokenWriteback) => {
        initialWrites.push(writeback);
        if (initialWrites.length === 1) throw new Error('vault write failed');
      },
      now: () => clock,
    });
    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry,
      oauth: failingInitial, proxy: client,
    }), missingRef('oauth'));
    assert.equal(upstream.hits.length, 0);
    assert.equal(tokens.requests.length, 1);
    assert.deepEqual(initialWrites, [{ credentialId: 'oauth', refreshToken: 'rt-rot-1', now: 10_000 }]);

    // The next attempt retries write-back with the held refresh token (never the
    // failed one), acquires at-rot-2, and then the 401 rotates exactly once more;
    // the second retry is still rejected so the step stops after two attempts.
    clock += 1000;
    const writes: OAuth2RefreshTokenWriteback[] = [];
    const recovered = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry,
      oauth: createOAuth2TokenSource({
        fetchToken: httpRotationFetcher(tokens.port, () => clock),
        writeRefreshToken: (writeback: OAuth2RefreshTokenWriteback) => { writes.push(writeback); },
        now: () => clock,
      }),
      proxy: client,
    });
    assert.equal(recovered.pass, false);
    assert.equal(recovered.trace[0]!.status, 401);
    assert.equal(recovered.trace[0]!.attempts, 2);
    assert.equal(tokens.reuseAttempts(), 0);
    assert.deepEqual(upstream.hits.map((hit) => hit.authorization), [
      'Bearer at-rot-2', 'Bearer at-rot-3',
    ]);
    assert.deepEqual(writes.map((write) => write.refreshToken), ['rt-rot-2', 'rt-rot-3']);

    // A revoked token whose rotation write-back fails stops after the failed 401
    // with no second upstream call and no leaked token material.
    const before = upstream.hits.length;
    const requestsBefore = tokens.requests.length;
    let writeCount = 0;
    const guarded = createOAuth2TokenSource({
      fetchToken: httpRotationFetcher(tokens.port, () => clock),
      writeRefreshToken: () => {
        writeCount += 1;
        if (writeCount > 1) throw new Error('vault locked');
      },
      now: () => clock,
    });
    const stopped = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, credentials: registry, oauth: guarded, proxy: client,
    });
    assert.equal(stopped.pass, false);
    assert.equal(stopped.error, API_SKILL_ERRORS.SECRET_MISSING);
    assert.equal(stopped.trace[0]!.status, 401);
    assert.equal(stopped.trace[0]!.error, API_SKILL_ERRORS.SECRET_MISSING);
    assert.equal('attempts' in stopped.trace[0]!, false);
    assert.equal(upstream.hits.length, before + 1);
    assert.equal(tokens.requests.length, requestsBefore + 2);
    assert.equal(tokens.requests[requestsBefore]!.refreshToken, null);
    assert.equal(tokens.requests[requestsBefore + 1]!.refreshToken, 'rt-rot-4');
    assert.equal(tokens.reuseAttempts(), 0);
    for (const secret of ['at-rot-4', 'at-rot-5', 'rt-rot-4', 'rt-rot-5']) {
      assert.equal(JSON.stringify(stopped).includes(secret), false);
    }
  } finally {
    await upstream.close();
    await tokens.close();
  }
});
