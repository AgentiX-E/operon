import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORS_ERRORS } from '@agentix-e/operon-specs';
import {
  NODE_ERRORS, createNodeServer, createNodeStorage, resolveServeOptions,
} from '../dist/index.js';

const PAGE = 'http://page.test:8080';

const call = async (url: string, method: string, headers: Record<string, string>) => {
  const answer = await fetch(url, { method, headers });
  return { status: answer.status, headers: answer.headers, text: await answer.text() };
};

const withServer = async (
  cors: unknown,
  body: (url: string) => Promise<void>,
): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-node-cors-'));
  try {
    const storage = createNodeStorage({ file: join(dir, 'journal.json') });
    const server = createNodeServer({ storage, cors });
    const address = await server.listen();
    try {
      await body(address.url);
    } finally {
      await server.closeNow();
    }
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
};

test('node http: an allowed origin is named on a simple request and an unlisted one is not', async () => {
  await withServer({ origins: [PAGE] }, async (url) => {
    const allowed = await call(`${url}/node/position`, 'GET', { origin: PAGE });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('access-control-allow-origin'), PAGE);
    assert.equal(allowed.headers.get('vary'), 'Origin');
    const unlisted = await call(`${url}/node/position`, 'GET', { origin: 'http://evil.test' });
    assert.equal(unlisted.status, 200);
    assert.equal(unlisted.headers.get('access-control-allow-origin'), null);
  });
});

test('node http: a preflight for the memory routes is granted without reaching a route', async () => {
  await withServer({ origins: [PAGE] }, async (url) => {
    const answer = await call(`${url}/node/memory/tickets`, 'OPTIONS', {
      origin: PAGE,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, x-operon-session',
    });
    assert.equal(answer.status, 204);
    assert.equal(answer.headers.get('access-control-allow-origin'), PAGE);
    assert.equal(answer.headers.get('access-control-allow-methods'), 'GET, POST');
    assert.equal(answer.headers.get('access-control-allow-headers'), 'content-type, x-operon-session');
    assert.equal(answer.headers.get('access-control-max-age'), '600');
    assert.equal(answer.text, '');
  });
});

test('node http: a refused preflight and a disabled policy both leave the origin unnamed', async () => {
  await withServer({ origins: [PAGE] }, async (url) => {
    const bad = await call(`${url}/node/memory/recall`, 'OPTIONS', {
      origin: PAGE, 'access-control-request-method': 'DELETE',
    });
    assert.equal(bad.status, 403);
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    const parsed = JSON.parse(bad.text) as { ok: boolean; code: string; message: string };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, CORS_ERRORS.PREFLIGHT);
    const unlisted = await call(`${url}/node/memory/recall`, 'OPTIONS', {
      origin: 'http://evil.test', 'access-control-request-method': 'POST',
    });
    assert.equal(unlisted.status, 403);
    assert.equal((JSON.parse(unlisted.text) as { code: string }).code, CORS_ERRORS.ORIGIN);
  });
  await withServer(undefined, async (url) => {
    const answer = await call(`${url}/node/position`, 'GET', { origin: PAGE });
    assert.equal(answer.headers.get('access-control-allow-origin'), null);
    const preflight = await call(`${url}/node/append`, 'OPTIONS', {
      origin: PAGE, 'access-control-request-method': 'POST',
    });
    assert.equal(preflight.status, 405);
    assert.equal((JSON.parse(preflight.text) as { code: string }).code, NODE_ERRORS.METHOD_NOT_ALLOWED);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  });
});

test('node http: a malformed policy fails at construction with the shared config code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-node-cors-config-'));
  try {
    const storage = createNodeStorage({ file: join(dir, 'journal.json') });
    assert.throws(() => createNodeServer({ storage, cors: { origins: ['*'] } }), { code: CORS_ERRORS.CONFIG });
    assert.throws(() => createNodeServer({ storage, cors: 'http://page.test' }), { code: CORS_ERRORS.CONFIG });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('node serve options: the origin allowlist resolves from the environment or the config file', () => {
  const fromEnv = resolveServeOptions({ env: { OPERON_SERVE_CORS_ORIGINS: `${PAGE},https://other.test` } });
  assert.deepEqual(fromEnv.cors?.origins, [PAGE, 'https://other.test']);
  const fromFile = resolveServeOptions({ file: { cors: { origins: [PAGE] } } });
  assert.deepEqual(fromFile.cors?.origins, [PAGE]);
  assert.equal(resolveServeOptions({}).cors, null);
  assert.equal(resolveServeOptions({ env: { OPERON_SERVE_CORS_ORIGINS: '' } }).cors, null);
  assert.throws(
    () => resolveServeOptions({ env: { OPERON_SERVE_CORS_ORIGINS: 'http://page.test/x' } }),
    { code: NODE_ERRORS.CONFIG },
  );
  assert.throws(
    () => resolveServeOptions({ file: { cors: { origins: [] } } }),
    { code: NODE_ERRORS.CONFIG },
  );
});


// ── Mutual TLS x CORS: the separate-origin read policy over the TLS listener ──

const TLS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tls');
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');
const SERVER_TLS = Object.freeze({ key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') });
const CLIENT_TLS = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });

interface TlsAnswer {
  status: number | undefined;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

const tlsCall = (
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; client?: boolean } = {},
): Promise<TlsAnswer> => new Promise((resolve, reject) => {
  const { method = 'GET', headers = {}, body, client = true } = options;
  const request = https.request(url, {
    method,
    headers: body === undefined ? headers : { ...headers, 'content-length': String(Buffer.byteLength(body)) },
    ...(client ? CLIENT_TLS : { ca: CLIENT_TLS.ca }),
  }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => resolve({
      status: res.statusCode,
      headers: res.headers as Record<string, string | string[] | undefined>,
      text: Buffer.concat(chunks).toString('utf8'),
    }));
  });
  request.on('error', reject);
  if (body !== undefined) request.write(body);
  request.end();
});

const withSecureServer = async (cors: unknown, body: (url: string) => Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), 'operon-node-mtls-cors-'));
  try {
    const storage = createNodeStorage({ file: join(dir, 'journal.json') });
    const server = createNodeServer({ storage, cors, tls: SERVER_TLS });
    const address = await server.listen();
    try {
      assert.match(address.url, /^https:\/\/127\.0\.0\.1:\d+$/);
      await body(address.url);
    } finally {
      await server.closeNow();
    }
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
};

test('node http over mutual TLS: a memory preflight is granted and an allowed read is named', async () => {
  await withSecureServer({ origins: [PAGE] }, async (url) => {
    const preflight = await tlsCall(`${url}/node/memory/tickets`, {
      method: 'OPTIONS',
      headers: {
        origin: PAGE,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, x-operon-session',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], PAGE);
    assert.equal(preflight.headers['access-control-allow-methods'], 'GET, POST');
    assert.equal(preflight.headers['access-control-allow-headers'], 'content-type, x-operon-session');
    assert.equal(preflight.headers['access-control-max-age'], '600');
    assert.equal(preflight.text, '');
    const read = await tlsCall(`${url}/node/position`, { headers: { origin: PAGE } });
    assert.equal(read.status, 200);
    assert.equal(read.headers['access-control-allow-origin'], PAGE);
    assert.equal(read.headers.vary, 'Origin');
  });
});

test('node http over mutual TLS: an unlisted origin is unnamed and its preflight is refused', async () => {
  await withSecureServer({ origins: [PAGE] }, async (url) => {
    const read = await tlsCall(`${url}/node/position`, { headers: { origin: 'http://evil.test' } });
    assert.equal(read.status, 200);
    assert.equal(read.headers['access-control-allow-origin'], undefined);
    const refused = await tlsCall(`${url}/node/memory/recall`, {
      method: 'OPTIONS',
      headers: { origin: 'http://evil.test', 'access-control-request-method': 'POST' },
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.headers['access-control-allow-origin'], undefined);
    assert.equal((JSON.parse(refused.text) as { code: string }).code, CORS_ERRORS.ORIGIN);
  });
});

test('node http over mutual TLS: a client without a certificate is refused the handshake', async () => {
  await withSecureServer({ origins: [PAGE] }, async (url) => {
    await assert.rejects(tlsCall(`${url}/node/position`, { headers: { origin: PAGE }, client: false }));
  });
});

test('node http over mutual TLS: a listener without a policy emits no CORS header', async () => {
  await withSecureServer(undefined, async (url) => {
    const read = await tlsCall(`${url}/node/position`, { headers: { origin: PAGE } });
    assert.equal(read.status, 200);
    assert.equal(read.headers['access-control-allow-origin'], undefined);
    assert.equal(read.headers.vary, undefined);
  });
});
