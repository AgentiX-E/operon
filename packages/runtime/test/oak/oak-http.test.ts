import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { OAK_ERRORS, OakError, createOakRouter } from '../../dist/oak/index.js';
import { OAK_HTTP_DEFAULTS, createOakServer } from '../../dist/oak/http.js';
import type { OakHttpServer } from '../../dist/oak/http.js';
import { STAY_SCHEMA, STAY_RECORDS } from './fixtures.ts';
import { createOakProvider } from './fixtures/provider.ts';

const TLS_DIR = fileURLToPath(new URL('./fixtures/tls/', import.meta.url));
const pem = (name: string): string => readFileSync(`${TLS_DIR}${name}`, 'utf8');
const isOakError = (code: string) => (caught: unknown): boolean => caught instanceof OakError && caught.code === code;

interface RawResponse { status: number; body: string; json: () => unknown }

function send(
  base: string,
  method: string,
  path: string,
  options: { body?: string; tls?: { ca?: string; cert?: string; key?: string } } = {},
): Promise<RawResponse> {
  const secure = base.startsWith('https:');
  const make = secure ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = make(base + path, {
      method,
      ...(secure && options.tls ? options.tls : {}),
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, body, json: () => JSON.parse(body) as unknown });
      });
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const start = async (options: Parameters<typeof createOakServer>[0] = {}): Promise<{ server: OakHttpServer; url: string }> => {
  const server = createOakServer(options);
  const bound = await server.listen();
  return { server, url: bound.url };
};

test('server options validate provider, body limit and TLS material', () => {
  assert.deepEqual(OAK_HTTP_DEFAULTS, { host: '127.0.0.1', port: 0, maxBodyBytes: 1048576 });
  assert.throws(() => createOakServer(), isOakError(OAK_ERRORS.PROVIDER_CONTRACT));
  assert.throws(() => createOakServer({ provider: { contract: 'nope' } }), isOakError(OAK_ERRORS.PROVIDER_CONTRACT));
  assert.throws(() => createOakServer({ provider: createOakProvider(), maxBodyBytes: 0 }), isOakError(OAK_ERRORS.CONFIG));
  assert.throws(() => createOakServer({ provider: createOakProvider(), maxBodyBytes: 1.5 }), isOakError(OAK_ERRORS.CONFIG));

  const provider = createOakProvider();
  const badTls: unknown[] = [
    'x', 5, [], {},
    { key: '', cert: 'c' }, { key: 'k', cert: 5 },
    { key: 'k', cert: 'c', ca: '' }, { key: 'k', cert: 'c', ca: 5 },
  ];
  for (const tls of badTls) {
    assert.throws(() => createOakServer({ provider, tls }), isOakError(OAK_ERRORS.CONFIG));
  }
  const router = createOakRouter(provider);
  assert.equal(createOakServer({ router }).router, router);
  assert.equal(createOakServer({ provider }).router.routes.length, 7);
  assert.equal(createOakServer({ provider, tls: null }).router.routes.length, 7);
});

test('plain HTTP listener routes JSON requests and enforces body limits', async () => {
  const { server, url } = await start({ provider: createOakProvider(), maxBodyBytes: 4096 });
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  try {
    const head = await send(url, 'GET', '/oak/audit/head?trace=1');
    assert.equal(head.status, 200);
    assert.equal((head.json() as { length: number }).length, 0);

    const compile = await send(url, 'POST', '/oak/kernels', {
      body: JSON.stringify({ schema: STAY_SCHEMA, records: STAY_RECORDS }),
    });
    assert.equal(compile.status, 200);
    const kernelId = (compile.json() as { kernelId: string }).kernelId;
    assert.equal((await send(url, 'POST', '/oak/audit/bundle')).status, 200);

    const found = await send(url, 'GET', `/oak/kernels/${kernelId}`);
    assert.equal(found.status, 200);
    assert.equal((found.json() as { kernel: { frozen: boolean } }).kernel.frozen, true);

    const query = await send(url, 'POST', `/oak/kernels/${kernelId}/query`, {
      body: JSON.stringify({ query: { target: 'Stay', select: ['name', 'nightlyRate'] }, slots: { nights: 1, k: 1 } }),
    });
    assert.equal(query.status, 200);
    assert.equal((query.json() as { verdict: { ok: boolean } }).verdict.ok, true);

    const invalidJson = await send(url, 'POST', '/oak/kernels', { body: '{not-json' });
    assert.equal(invalidJson.status, 400);
    assert.deepEqual(invalidJson.json(), {
      ok: false, code: OAK_ERRORS.REQUEST_INVALID, message: 'request body is not valid JSON',
    });

    const emptyBody = await send(url, 'POST', '/oak/kernels', { body: '   ' });
    assert.equal(emptyBody.status, 400);
    assert.equal((emptyBody.json() as { code: string }).code, OAK_ERRORS.REQUEST_INVALID);

    const tooBig = await send(url, 'POST', '/oak/kernels', { body: 'x'.repeat(5000) });
    assert.equal(tooBig.status, 400);
    assert.equal((tooBig.json() as { code: string }).code, OAK_ERRORS.REQUEST_INVALID);

    const headMethod = await send(url, 'HEAD', '/oak/audit/head');
    assert.equal(headMethod.status, 405);
    assert.equal(headMethod.body, '');

    const unknown = await send(url, 'GET', '/nope');
    assert.equal(unknown.status, 404);
  } finally {
    await server.close();
    await server.closeNow();
  }
});

test('listener errors are contained with status mapping', async () => {
  const router = createOakRouter(createOakProvider());
  const throwing = (error: unknown) => ({
    routes: router.routes,
    handle: (request: Parameters<typeof router.handle>[0]) => {
      if (request.path === '/oak/audit/head') throw error;
      return router.handle(request);
    },
  });
  const cases: Array<{ error: unknown; status: number; code: string; message: string }> = [
    { error: new Error('boom'), status: 500, code: OAK_ERRORS.CONFIG, message: 'boom' },
    { error: 'raw', status: 500, code: OAK_ERRORS.CONFIG, message: 'internal error' },
    { error: new OakError(OAK_ERRORS.REQUEST_INVALID, 'bad'), status: 400, code: OAK_ERRORS.REQUEST_INVALID, message: 'E_OAK_REQUEST_INVALID: bad' },
    { error: new OakError(OAK_ERRORS.KERNEL_FROZEN, 'frozen'), status: 500, code: OAK_ERRORS.KERNEL_FROZEN, message: 'E_OAK_KERNEL_FROZEN: frozen' },
    { error: { code: OAK_ERRORS.REQUEST_INVALID }, status: 400, code: OAK_ERRORS.REQUEST_INVALID, message: 'internal error' },
  ];
  for (const entry of cases) {
    const { server, url } = await start({ router: throwing(entry.error) });
    try {
      const response = await send(url, 'GET', '/oak/audit/head');
      assert.equal(response.status, entry.status);
      assert.deepEqual(response.json(), { ok: false, code: entry.code, message: entry.message });
    } finally {
      await server.closeNow();
    }
  }
});

test('TLS listener serves HTTPS and mTLS verifies client certificates', async () => {
  const tls = { key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') };
  const { server, url } = await start({ provider: createOakProvider(), tls });
  assert.match(url, /^https:\/\/127\.0\.0\.1:\d+$/);
  try {
    const ca = pem('ca.pem');
    const certified = await send(url, 'GET', '/oak/audit/head', {
      tls: { ca, cert: pem('client.pem'), key: pem('client.key') },
    });
    assert.equal(certified.status, 200);
    assert.equal((certified.json() as { ok: boolean }).ok, true);

    await assert.rejects(send(url, 'GET', '/oak/audit/head', { tls: { ca } }));

    const rogueCa = pem('rogue-ca.pem');
    await assert.rejects(send(url, 'GET', '/oak/audit/head', {
      tls: { ca: rogueCa, cert: pem('rogue-client.pem'), key: pem('rogue-client.key') },
    }));
  } finally {
    await server.closeNow();
  }

  const oneWay = { key: pem('server.key'), cert: pem('server.pem'), ca: null };
  const plain = await start({ provider: createOakProvider(), tls: oneWay });
  try {
    const response = await send(plain.url, 'GET', '/oak/audit/head', { tls: { ca: pem('ca.pem') } });
    assert.equal(response.status, 200);
    assert.equal((response.json() as { length: number }).length, 0);
  } finally {
    await plain.server.close();
  }
});

test('gateway-level upstream error mapping through the router is stable', async () => {
  const throwing = createOakRouter({
    contract: 'operon.oak.provider/1',
    name: 'bad',
    compile: () => { throw new OakError('E_OAK_CONFIG', 'not wired'); },
  } as never);
  const { server, url } = await start({ router: throwing });
  try {
    const response = await send(url, 'POST', '/oak/kernels', { body: JSON.stringify({ schema: STAY_SCHEMA, records: [] }) });
    assert.equal(response.status, 400);
    assert.equal((response.json() as { code: string }).code, OAK_ERRORS.CONFIG);
  } finally {
    await server.closeNow();
  }
});
