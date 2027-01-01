import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORS_ERRORS } from '@agentix-e/operon-specs';
import {
  STREAM_ERRORS, createGatewayServer, resolveServeOptions,
} from '../../dist/gateway/index.js';

const PAGE = 'http://page.test:8080';

interface FetchAnswer {
  status: number;
  headers: Headers;
  text: string;
}

const call = async (url: string, method: string, headers: Record<string, string>): Promise<FetchAnswer> => {
  const answer = await fetch(url, { method, headers });
  return { status: answer.status, headers: answer.headers, text: await answer.text() };
};

const startGateway = async (cors: unknown, seen: string[] = []) => {
  const fakeGateway = {
    handle: (request: { method?: string; path?: string }) => {
      seen.push(`${request.method} ${request.path}`);
      if (request.path === '/gateway/explode') throw new Error('boom');
      return { status: 200, body: { ok: true, path: request.path } };
    },
  };
  const server = createGatewayServer({ gateway: fakeGateway, cors });
  const address = await server.listen();
  return { server, address, seen };
};

test('gateway http: an allowed origin gets the exact allow-origin header on a simple request', async () => {
  const seen: string[] = [];
  const { server, address } = await startGateway({ origins: [PAGE] }, seen);
  try {
    const answer = await call(`${address.url}/gateway/actions`, 'POST', {
      origin: PAGE, 'content-type': 'application/json',
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('access-control-allow-origin'), PAGE);
    assert.equal(answer.headers.get('vary'), 'Origin');
    assert.match(answer.text, /"path":"\/gateway\/actions"/);
    assert.deepEqual(seen, ['POST /gateway/actions']);
  } finally {
    await server.closeNow();
  }
});

test('gateway http: an unlisted origin gets no allow-origin header on a simple request', async () => {
  const { server, address } = await startGateway({ origins: [PAGE] });
  try {
    const answer = await call(`${address.url}/gateway/actions`, 'POST', { origin: 'http://evil.test' });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('access-control-allow-origin'), null);
    assert.equal(answer.headers.get('vary'), null);
  } finally {
    await server.closeNow();
  }
});

test('gateway http: a preflight from an allowed origin is answered before the router runs', async () => {
  const seen: string[] = [];
  const { server, address } = await startGateway({ origins: [PAGE] }, seen);
  try {
    const answer = await call(`${address.url}/gateway/agent/delegate`, 'OPTIONS', {
      origin: PAGE,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, x-operon-session',
    });
    assert.equal(answer.status, 204);
    assert.equal(answer.text, '');
    assert.equal(answer.headers.get('access-control-allow-origin'), PAGE);
    assert.equal(answer.headers.get('access-control-allow-methods'), 'GET, POST');
    assert.equal(answer.headers.get('access-control-allow-headers'), 'content-type, x-operon-session');
    assert.equal(answer.headers.get('access-control-max-age'), '600');
    assert.deepEqual(seen, [], 'the router never saw the preflight');
  } finally {
    await server.closeNow();
  }
});

test('gateway http: a refused preflight carries the shared code and no allow-origin header', async () => {
  const seen: string[] = [];
  const { server, address } = await startGateway({ origins: [PAGE] }, seen);
  try {
    const badMethod = await call(`${address.url}/gateway/actions`, 'OPTIONS', {
      origin: PAGE, 'access-control-request-method': 'DELETE',
    });
    assert.equal(badMethod.status, 403);
    assert.equal(badMethod.headers.get('access-control-allow-origin'), null);
    assert.equal(badMethod.headers.get('content-type'), 'application/json');
    assert.deepEqual(JSON.parse(badMethod.text), {
      code: CORS_ERRORS.PREFLIGHT, detail: 'method DELETE is not allowed cross-origin',
    });
    const unlisted = await call(`${address.url}/gateway/actions`, 'OPTIONS', {
      origin: 'http://evil.test', 'access-control-request-method': 'POST',
    });
    assert.equal(unlisted.status, 403);
    assert.equal((JSON.parse(unlisted.text) as { code: string }).code, CORS_ERRORS.ORIGIN);
    assert.deepEqual(seen, [], 'a refused preflight never reaches the router');
  } finally {
    await server.closeNow();
  }
});

test('gateway http: with no policy the adapter emits no CORS header and differs nothing else', async () => {
  const seen: string[] = [];
  const { server, address } = await startGateway(undefined, seen);
  try {
    const simple = await call(`${address.url}/gateway/actions`, 'POST', { origin: PAGE });
    assert.equal(simple.headers.get('access-control-allow-origin'), null);
    const preflight = await call(`${address.url}/gateway/actions`, 'OPTIONS', {
      origin: PAGE, 'access-control-request-method': 'POST',
    });
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(seen, ['POST /gateway/actions', 'OPTIONS /gateway/actions']);
  } finally {
    await server.closeNow();
  }
});

test('gateway http: a server-side failure still carries the allow-origin header for an allowed origin', async () => {
  const { server, address } = await startGateway({ origins: [PAGE] });
  try {
    const answer = await call(`${address.url}/gateway/explode`, 'GET', { origin: PAGE });
    assert.equal(answer.status, 500);
    assert.equal(answer.headers.get('access-control-allow-origin'), PAGE);
    assert.deepEqual(JSON.parse(answer.text), { code: STREAM_ERRORS.INTERNAL });
  } finally {
    await server.closeNow();
  }
});

test('gateway http: a malformed policy fails at construction with the shared config code', () => {
  const gateway = { handle: () => ({ status: 200, body: {} }) };
  assert.throws(() => createGatewayServer({ gateway, cors: { origins: ['*'] } }), { code: CORS_ERRORS.CONFIG });
  assert.throws(() => createGatewayServer({ gateway, cors: { origins: [] } }), { code: CORS_ERRORS.CONFIG });
});

test('gateway serve options: the origin allowlist resolves from the environment or the config file', () => {
  const fromEnv = resolveServeOptions({ env: { OPERON_SERVE_CORS_ORIGINS: `${PAGE}, https://other.test` } });
  assert.deepEqual(fromEnv.cors?.origins, [PAGE, 'https://other.test']);
  const fromFile = resolveServeOptions({ file: { cors: { origins: [PAGE] } } });
  assert.deepEqual(fromFile.cors?.origins, [PAGE]);
  const envWins = resolveServeOptions({
    env: { OPERON_SERVE_CORS_ORIGINS: 'https://other.test' },
    file: { cors: { origins: [PAGE] } },
  });
  assert.deepEqual(envWins.cors?.origins, ['https://other.test']);
  assert.equal(resolveServeOptions({}).cors, null);
  assert.equal(resolveServeOptions({ env: { OPERON_SERVE_CORS_ORIGINS: '  ' } }).cors, null);
  assert.equal(resolveServeOptions({ file: { cors: null } }).cors, null);
  assert.throws(
    () => resolveServeOptions({ env: { OPERON_SERVE_CORS_ORIGINS: '*' } }),
    { code: STREAM_ERRORS.CONFIG },
  );
  assert.throws(
    () => resolveServeOptions({ file: { cors: { origins: ['http://page.test/path'] } } }),
    { code: STREAM_ERRORS.CONFIG },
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

const startSecureGateway = async (cors: unknown, seen: string[] = []) => {
  const fakeGateway = {
    handle: (request: { method?: string; path?: string }) => {
      seen.push(`${request.method} ${request.path}`);
      return { status: 200, body: { ok: true, path: request.path } };
    },
  };
  const server = createGatewayServer({ gateway: fakeGateway, cors, tls: SERVER_TLS });
  const address = await server.listen();
  return { server, address, seen };
};

test('gateway over mutual TLS: a preflight is granted without entering a route', async () => {
  const seen: string[] = [];
  const { server, address } = await startSecureGateway({ origins: [PAGE] }, seen);
  try {
    assert.match(address.url, /^https:\/\/127\.0\.0\.1:\d+$/);
    const answer = await tlsCall(`${address.url}/gateway/actions`, {
      method: 'OPTIONS',
      headers: {
        origin: PAGE,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, x-operon-session',
      },
    });
    assert.equal(answer.status, 204);
    assert.equal(answer.headers['access-control-allow-origin'], PAGE);
    assert.equal(answer.headers['access-control-allow-methods'], 'GET, POST');
    assert.equal(answer.headers['access-control-allow-headers'], 'content-type, x-operon-session');
    assert.equal(answer.headers['access-control-max-age'], '600');
    assert.equal(answer.headers.vary, 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
    assert.equal(answer.text, '');
    assert.deepEqual(seen, []);
  } finally {
    await server.closeNow();
  }
});

test('gateway over mutual TLS: an allowed origin is named, an unlisted one gets no header, and an unlisted preflight is refused', async () => {
  const seen: string[] = [];
  const { server, address } = await startSecureGateway({ origins: [PAGE] }, seen);
  try {
    const allowed = await tlsCall(`${address.url}/gateway/actions`, {
      method: 'POST',
      headers: { origin: PAGE, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers['access-control-allow-origin'], PAGE);
    assert.equal(allowed.headers.vary, 'Origin');
    const unlisted = await tlsCall(`${address.url}/gateway/actions`, {
      method: 'POST',
      headers: { origin: 'http://evil.test', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(unlisted.status, 200);
    assert.equal(unlisted.headers['access-control-allow-origin'], undefined);
    assert.equal(unlisted.headers.vary, undefined);
    const refused = await tlsCall(`${address.url}/gateway/actions`, {
      method: 'OPTIONS',
      headers: { origin: 'http://evil.test', 'access-control-request-method': 'POST' },
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.headers['access-control-allow-origin'], undefined);
    assert.equal((JSON.parse(refused.text) as { code: string }).code, CORS_ERRORS.ORIGIN);
    assert.deepEqual(seen, ['POST /gateway/actions', 'POST /gateway/actions']);
  } finally {
    await server.closeNow();
  }
});

test('gateway over mutual TLS: a client without a certificate never reaches the router', async () => {
  const seen: string[] = [];
  const { server, address } = await startSecureGateway({ origins: [PAGE] }, seen);
  try {
    await assert.rejects(tlsCall(`${address.url}/gateway/actions`, {
      method: 'POST',
      headers: { origin: PAGE, 'content-type': 'application/json' },
      body: '{}',
      client: false,
    }));
    assert.deepEqual(seen, []);
  } finally {
    await server.closeNow();
  }
});

test('gateway over mutual TLS: a listener without a policy emits no CORS header at all', async () => {
  const seen: string[] = [];
  const { server, address } = await startSecureGateway(undefined, seen);
  try {
    const answer = await tlsCall(`${address.url}/gateway/actions`, {
      method: 'POST',
      headers: { origin: PAGE, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers['access-control-allow-origin'], undefined);
    assert.equal(answer.headers.vary, undefined);
    assert.deepEqual(seen, ['POST /gateway/actions']);
  } finally {
    await server.closeNow();
  }
});
