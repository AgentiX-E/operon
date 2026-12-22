import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLUSTER_ERRORS, CLUSTER_HTTP_DEFAULTS, PROBLEM_CONTENT_TYPE, createCluster, createClusterServer,
} from '../dist/index.js';
import type { Cluster, ClusterServerOptions } from '../dist/index.js';

interface ResponseBody {
  results?: unknown;
  applied?: unknown;
  code?: unknown;
  checks?: Record<string, unknown>;
  [key: string]: unknown;
}
interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  ca?: string;
  key?: string;
  cert?: string;
}
interface RequestResult {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}
const asValue = <T>(value: unknown): T => value as unknown as T;
const jsonOf = async (response: Response): Promise<ResponseBody> => (await response.json()) as ResponseBody;
const TLS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tls');
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');
const SERVER_TLS = Object.freeze({ key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') });
const TLS_ONLY = Object.freeze({ key: pem('server.key'), cert: pem('server.pem') });
const CLIENT = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });
const ROGUE = Object.freeze({ key: pem('rogue-client.key'), cert: pem('rogue-client.pem'), ca: pem('ca.pem') });

const request = (
  url: string, { method = 'GET', headers = {}, body, ...tls }: RequestOptions = {},
): Promise<RequestResult> => new Promise((resolve, reject) => {
  const req = https.request(url, { method, headers, ...tls }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk) => chunks.push(chunk as Buffer));
    res.on('end', () => resolve({
      status: res.statusCode,
      headers: res.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    }));
  });
  req.on('error', reject);
  if (body !== undefined) req.write(body);
  req.end();
});

const isCodeFor = (code: string) => (err: unknown): boolean => {
  const failure = err as { code?: unknown; message?: string };
  assert.equal(failure?.code, code, `expected ${code}, got ${failure?.code}: ${failure?.message}`);
  return true;
};
const token = { authorization: 'Bearer ok' };
const verify = async () => ({ sub: 'u1', tenant: 'acme', scopes: ['read', 'admin'] });

const listen = async (cluster: Cluster) => {
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  return { server, address };
};

test('createClusterServer requires a cluster with handle()', () => {
  assert.throws(() => createClusterServer({}), TypeError);
  assert.throws(() => createClusterServer(), TypeError);
});

test('real HTTP requests round-trip envelopes, problems and SSE frames', async () => {
  let calls = 0;
  const cluster = createCluster({
    verify,
    position: () => 33,
    ports: {
      workflows: {
        getRun: () => ({ state: 'running' }),
        createRun: () => { calls += 1; return { runId: 'r-1' }; },
      },
      sandbox: {
        stream: () => ({
          sse: [
            { seq: 1, type: 'run.step', data: { n: 1 } },
            { seq: 2, type: 'run.finished', data: { ok: true } },
          ],
        }),
      },
    },
  });
  const { server, address } = await listen(cluster);
  try {
    const read = await fetch(`${address.url}/workflows/runs/r-9`, { headers: token });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('content-type'), 'application/json');
    const readBody = await jsonOf(read);
    assert.deepEqual(readBody.results, [{ state: 'running' }]);
    assert.equal(readBody.applied, 33);

    const write = await fetch(`${address.url}/workflows/ns/name/ref/runs`, {
      method: 'POST',
      headers: { ...token, 'content-type': 'application/json', 'idempotency-key': 'k-http' },
      body: JSON.stringify({ expectedLsn: 1 }),
    });
    assert.equal(write.status, 200);
    assert.deepEqual((await jsonOf(write)).results, [{ runId: 'r-1' }]);
    const replay = await fetch(`${address.url}/workflows/ns/name/ref/runs`, {
      method: 'POST',
      headers: { ...token, 'content-type': 'application/json', 'idempotency-key': 'k-http' },
      body: JSON.stringify({ expectedLsn: 1 }),
    });
    assert.equal((await jsonOf(replay)).checks!.idempotentDuplicate, true);
    assert.equal(calls, 1);

    const emptyBody = await fetch(`${address.url}/workflows/ns/name/ref/runs`, {
      method: 'POST', headers: { ...token },
    });
    assert.equal(emptyBody.status, 400);
    assert.equal((await jsonOf(emptyBody)).code, CLUSTER_ERRORS.IDEMPOTENCY_REQUIRED);

    const badJson = await fetch(`${address.url}/workflows/ns/name/ref/runs`, {
      method: 'POST', headers: token, body: '{not json',
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.headers.get('content-type'), PROBLEM_CONTENT_TYPE);
    assert.equal((await jsonOf(badJson)).code, CLUSTER_ERRORS.BODY_INVALID);

    const stream = await fetch(`${address.url}/sandbox/stream`, {
      headers: { ...token, 'Last-Event-ID': '1' },
    });
    assert.equal(stream.status, 200);
    assert.equal(stream.headers.get('content-type'), 'text/event-stream');
    const text = await stream.text();
    assert.equal(text.includes('id: 1'), false);
    assert.match(text, /id: 2\nevent: run\.finished/);

    const head = await fetch(`${address.url}/sandbox/stream`, { method: 'HEAD', headers: token });
    assert.equal(head.status, 405);

    const unknown = await fetch(`${address.url}/no-such-route`, { headers: token });
    assert.equal(unknown.status, 404);
    assert.equal((await jsonOf(unknown)).code, CLUSTER_ERRORS.ROUTE_UNKNOWN);
  } finally {
    await server.close();
  }
});

test('an unexpected exception in handle becomes an internal problem document', async () => {
  const broken: Pick<Cluster, 'handle'> = { handle: async () => { throw new Error('socket exploded'); } };
  const server = createClusterServer({ cluster: broken, port: 0 });
  const address = await server.listen();
  try {
    const response = await fetch(`${address.url}/anything`);
    assert.equal(response.status, 500);
    assert.equal(response.headers.get('content-type'), PROBLEM_CONTENT_TYPE);
    assert.equal((await jsonOf(response)).code, CLUSTER_ERRORS.INTERNAL);
  } finally {
    await server.close();
  }
});

test('createClusterServer refuses malformed TLS material with E_CLUSTER_CONFIG', () => {
  const cluster: Pick<Cluster, 'handle'> = { handle: async () => ({ status: 200, headers: {}, body: {} }) };
  const bad: unknown[] = [
    'not-tls',
    [],
    {},
    { key: '', cert: SERVER_TLS.cert },
    { key: SERVER_TLS.key, cert: '' },
    { key: 5, cert: SERVER_TLS.cert },
    { key: SERVER_TLS.key, cert: SERVER_TLS.cert, ca: '' },
    { key: SERVER_TLS.key, cert: SERVER_TLS.cert, ca: 5 },
  ];
  for (const tls of bad) {
    assert.throws(() => createClusterServer({ cluster, tls }), isCodeFor(CLUSTER_ERRORS.CONFIG));
  }
});

test('a TLS cluster listener requires a client certificate signed by the configured CA', async () => {
  const cluster = createCluster({
    verify,
    position: () => 5,
    ports: { workflows: { getRun: () => ({ state: 'running' }) } },
  });
  const server = createClusterServer({ cluster, tls: SERVER_TLS });
  const address = await server.listen();
  try {
    assert.match(address.url, /^https:\/\/127\.0\.0\.1:\d+$/);
    const ok = await request(`${address.url}/workflows/runs/r-1`, {
      headers: { authorization: 'Bearer ok' }, ...CLIENT,
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(asValue<ResponseBody>(JSON.parse(ok.body)).results, [{ state: 'running' }]);

    await assert.rejects(request(`${address.url}/workflows/runs/r-1`, {
      headers: { authorization: 'Bearer ok' }, ca: CLIENT.ca,
    }));

    await assert.rejects(request(`${address.url}/workflows/runs/r-1`, {
      headers: { authorization: 'Bearer ok' }, ...ROGUE,
    }));
    await assert.rejects(request(`${address.url}/workflows/runs/r-1`, {
      headers: { authorization: 'Bearer ok' }, ca: pem('rogue-ca.pem'),
    }));
  } finally {
    await server.close();
  }
});

test('a server-only TLS cluster listener encrypts without demanding a client certificate', async () => {
  const cluster = createCluster({
    verify,
    position: () => 6,
    ports: { workflows: { getRun: () => ({ state: 'idle' }) } },
  });
  const server = createClusterServer({ cluster, tls: TLS_ONLY });
  const address = await server.listen();
  try {
    assert.match(address.url, /^https:\/\/127\.0\.0\.1:\d+$/);
    const response = await request(`${address.url}/workflows/runs/r-1`, {
      headers: { authorization: 'Bearer ok' }, ca: CLIENT.ca,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(asValue<ResponseBody>(JSON.parse(response.body)).results, [{ state: 'idle' }]);
  } finally {
    await server.close();
  }
});

test('createClusterServer bounds JSON bodies, refuses oversize requests by name and keeps the exact limit', async () => {
  assert.deepEqual(CLUSTER_HTTP_DEFAULTS, { host: '127.0.0.1', port: 0, maxBodyBytes: 1048576 });
  const cluster = createCluster({
    verify,
    position: () => 7,
    ports: { workflows: { createRun: () => ({ runId: 'bounded' }) } },
  });
  for (const maxBodyBytes of [0, -1, 1.5, '64', null]) {
    assert.throws(() => createClusterServer(asValue<ClusterServerOptions>({ cluster, maxBodyBytes })), isCodeFor(CLUSTER_ERRORS.CONFIG));
  }
  const exact = JSON.stringify({ expectedLsn: 1 });
  const server = createClusterServer({ cluster, maxBodyBytes: Buffer.byteLength(exact) });
  const address = await server.listen();
  try {
    const path = `${address.url}/workflows/ns/name/ref/runs`;
    const headers = { ...token, 'content-type': 'application/json', 'idempotency-key': 'k-bound' };
    const ok = await fetch(path, { method: 'POST', headers, body: exact });
    assert.equal(ok.status, 200);
    assert.deepEqual((await jsonOf(ok)).results, [{ runId: 'bounded' }]);

    const tooLarge = await fetch(path, {
      method: 'POST', headers: { ...headers, 'idempotency-key': 'k-over' }, body: `${exact} `,
    });
    assert.equal(tooLarge.status, 400);
    assert.equal(tooLarge.headers.get('content-type'), PROBLEM_CONTENT_TYPE);
    assert.deepEqual(await jsonOf(tooLarge), {
      type: 'about:blank',
      title: CLUSTER_ERRORS.REQUEST_INVALID,
      status: 400,
      code: CLUSTER_ERRORS.REQUEST_INVALID,
      retryable: false,
      engineWriteDelta: 0,
    });
  } finally {
    await server.close();
  }
});
