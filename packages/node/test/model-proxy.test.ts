import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { BROWSER_ERRORS } from '@agentix-e/operon-specs';
import { MODEL_PROXY_DEFAULTS, createModelProxy, createNodeServer, NodeError, NODE_ERRORS } from '../dist/index.js';

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const fileText = 'ONNX-MODEL-BYTES';
const fileBytes = encode(fileText);
const fileSha = sha(fileBytes);
const otherBytes = encode('OTHER-MODEL-BYTES');
const otherSha = sha(otherBytes);

const descriptor = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'operon.model.descriptor/1',
  modelId: 'florence-2-base-ft',
  family: 'florence',
  license: 'MIT',
  source: { repo: 'onnx-community/Florence-2-base-ft', revision: 'b'.repeat(40) },
  files: [
    { path: 'onnx/vision_encoder_q4.onnx', sha256: fileSha, bytes: fileBytes.byteLength },
  ],
  runtime: { browser: { preferred: ['webgpu'] }, node: { executionProviders: ['cpu'] } },
  capabilities: ['caption'],
  ...overrides,
});

const expectNodeError = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof NodeError && error.code === code);
};

test('model proxy validates options and rejects malformed descriptors', () => {
  assert.equal(MODEL_PROXY_DEFAULTS.baseUrl, 'https://huggingface.co');
  assert.equal(MODEL_PROXY_DEFAULTS.timeoutMs, 120000);
  assert.equal(Object.isFrozen(MODEL_PROXY_DEFAULTS), true);
  const cases: unknown[] = [
    null, [],
    {},
    { descriptors: [] },
    { descriptors: descriptor(), extra: 1 },
    { descriptors: [{}] },
    { descriptors: [descriptor()], baseUrl: '' },
    { descriptors: [descriptor()], baseUrl: 'not a url' },
    { descriptors: [descriptor()], baseUrl: 'ftp://example.test' },
    { descriptors: [descriptor()], token: 42 },
    { descriptors: [descriptor()], token: '' },
    { descriptors: [descriptor()], timeoutMs: 0 },
    { descriptors: [descriptor()], timeoutMs: 3600001 },
    { descriptors: [descriptor()], fetchImpl: 'x' },
    {
      descriptors: [
        descriptor(),
        descriptor({
          files: [{ path: 'other.bin', sha256: fileSha, bytes: fileBytes.byteLength + 1 }],
        }),
      ],
    },
  ];
  for (const bad of cases) expectNodeError(() => createModelProxy(bad), NODE_ERRORS.CONFIG);
  const proxy = createModelProxy({
    descriptors: [descriptor(), descriptor({ modelId: 'alias', files: [{ path: 'alias.bin', sha256: fileSha, bytes: fileBytes.byteLength }] })],
    fetchImpl: async () => new Response(otherBytes),
  });
  assert.equal(proxy.size, 1);
  assert.equal(proxy.has(fileSha), true);
  assert.equal(proxy.has(otherSha), false);
  assert.equal(proxy.asset(fileSha)?.path, 'onnx/vision_encoder_q4.onnx');
  assert.equal(proxy.asset('../../etc/passwd'), null);
});

test('model proxy serves whitelisted assets with immutable headers and answers 304 from cache', async () => {
  const calls: Array<{ url: string; headers: Record<string, string>; method: string | undefined }> = [];
  const proxy = createModelProxy({
    descriptors: [descriptor()],
    baseUrl: 'https://mirror.example.test///',
    token: () => 'hf-secret-token',
    timeoutMs: 5000,
    fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(_url), headers: (init?.headers ?? {}) as Record<string, string>, method: init?.method });
      return new Response(fileBytes, { status: 200 });
    },
  });
  const hit = await proxy.handle(fileSha);
  assert.equal(hit.status, 200);
  assert.deepEqual(hit.body, fileBytes);
  assert.equal(hit.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(hit.headers.etag, `"${fileSha}"`);
  assert.equal(hit.headers['content-type'], 'application/octet-stream');
  assert.equal(hit.headers['content-length'], String(fileBytes.byteLength));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `https://mirror.example.test/onnx-community/Florence-2-base-ft/resolve/${'b'.repeat(40)}/onnx/vision_encoder_q4.onnx`);
  assert.equal(calls[0]!.headers.authorization, 'Bearer hf-secret-token');
  assert.equal(calls[0]!.method, 'GET');
  assert.equal(JSON.stringify(hit).includes('hf-secret-token'), false);

  for (const ifNoneMatch of [`"${fileSha}"`, fileSha, `W/"${fileSha}"`, `  "${fileSha}"  `]) {
    const cached = await proxy.handle(fileSha, { ifNoneMatch });
    assert.equal(cached.status, 304);
    assert.equal(cached.body, null);
    assert.equal(cached.headers.etag, `"${fileSha}"`);
  }
  assert.equal(calls.length, 1);

  const miss = await proxy.handle(fileSha, { ifNoneMatch: '"other"' });
  assert.equal(miss.status, 200);
  assert.equal(calls.length, 2);

  const missing = await proxy.handle(otherSha);
  assert.equal(missing.status, 404);
  assert.equal(missing.body, null);
  const malformed = await proxy.handle('not-a-sha');
  assert.equal(malformed.status, 404);
  assert.equal(calls.length, 2);

  const anonymous = createModelProxy({
    descriptors: [descriptor()],
    fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
      assert.equal(((init?.headers ?? {}) as Record<string, string>).authorization, undefined);
      return new Response(fileBytes, { status: 200 });
    },
  });
  assert.equal((await anonymous.handle(fileSha)).status, 200);
});

test('model proxy refuses mismatched, oversized, failed and slow upstream bodies without leaking the token', async () => {
  const token = 'hf-leaky-token';
  const scenarios: Array<() => Promise<Response>> = [
    async () => new Response('nope', { status: 404 }),
    async () => new Response('X'.repeat(fileBytes.byteLength), { status: 200 }),
    async () => new Response(encode('short'), { status: 200 }),
    async () => { throw new Error(`socket closed for ${token}`); },
  ];
  for (const scenario of scenarios) {
    const proxy = createModelProxy({
      descriptors: [descriptor()],
      token,
      fetchImpl: scenario,
    });
    const response = await proxy.handle(fileSha);
    assert.equal(response.status, 502);
    assert.equal(response.body, null);
    assert.equal(JSON.stringify(response).includes(token), false);
  }
  const slow = createModelProxy({
    descriptors: [descriptor()],
    timeoutMs: 5,
    fetchImpl: (_url: string | URL | Request, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  assert.equal((await slow.handle(fileSha)).status, 502);
});

test('the node server mounts the model proxy under /node/models and keeps the route table unchanged', async () => {
  const proxy = createModelProxy({
    descriptors: [descriptor()],
    fetchImpl: async () => new Response(fileBytes, { status: 200 }),
  });
  const storage = {
    position: async () => ({ epoch: 0, seq: 0, digest: 'd' }),
    append: async () => ({ ok: true }),
  };
  const server = createNodeServer({ storage: storage as never, models: proxy });
  const address = await server.listen();
  try {
    const first = await fetch(`${address.url}/node/models/${fileSha}`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(first.headers.get('etag'), `"${fileSha}"`);
    assert.deepEqual(new Uint8Array(await first.arrayBuffer()), fileBytes);
    const conditional = await fetch(`${address.url}/node/models/${fileSha}`, {
      headers: { 'if-none-match': `"${fileSha}"` },
    });
    assert.equal(conditional.status, 304);
    assert.equal((await conditional.arrayBuffer()).byteLength, 0);
    const unknown = await fetch(`${address.url}/node/models/${otherSha}`);
    assert.equal(unknown.status, 404);
    const body = await unknown.json() as { code: string };
    assert.equal(body.code, NODE_ERRORS.ROUTE_UNKNOWN);
    const malformed = await fetch(`${address.url}/node/models/../secret`);
    assert.equal(malformed.status, 404);
    const post = await fetch(`${address.url}/node/models/${fileSha}`, { method: 'POST' });
    assert.equal(post.status, 405);
    const unwired = createNodeServer({ storage: storage as never });
    const address2 = await unwired.listen();
    const missing = await fetch(`${address2.url}/node/models/${fileSha}`);
    assert.equal(missing.status, 404);
    await unwired.close();
    expectNodeError(() => createNodeServer({ storage: storage as never, models: {} }), NODE_ERRORS.CONFIG);
  } finally {
    await server.close();
  }
});

test('the proxy configuration refuses an unreachable local upstream with 502 rather than hanging', async () => {
  const httpServer = createServer((_req, res) => {
    res.writeHead(503);
    res.end('down');
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const port = (httpServer.address() as { port: number }).port;
  try {
    const proxy = createModelProxy({
      descriptors: [descriptor()],
      baseUrl: `http://127.0.0.1:${port}`,
      timeoutMs: 2000,
    });
    assert.equal((await proxy.handle(fileSha)).status, 502);
  } finally {
    httpServer.close();
  }
});

void BROWSER_ERRORS;
