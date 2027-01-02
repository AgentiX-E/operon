import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { RequestOptions as HttpsRequestOptions } from 'node:https';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Position, StoragePort } from '@agentix-e/operon-specs';
import {
  NODE_ERRORS, NODE_HTTP_DEFAULTS, NODE_HTTP_ROUTES, createNodeServer, createNodeStorage,
} from '../dist/index.js';

const TLS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tls');
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');
const SERVER_TLS = Object.freeze({ key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') });
const TLS_ONLY = Object.freeze({ key: pem('server.key'), cert: pem('server.pem') });

interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  ca?: string;
  key?: string;
  cert?: string;
}

interface HttpJson {
  ok: boolean;
  code: string;
  message: string;
  storage: { position: number; committedPosition: number; appliedPosition: number; epoch: number };
  receipt: { position: number; replayed: boolean };
}

interface HttpResult {
  status: number | undefined;
  body: string;
  json: () => HttpJson;
}

const request = (url: string, { method = 'GET', headers = {}, body, ...options }: RequestOptions = {}): Promise<HttpResult> => new Promise<HttpResult>((resolve, reject) => {
  const chunks: Buffer[] = [];
  const requestOptions: HttpsRequestOptions = { method, headers, ...options };
  const onResponse = (res: IncomingMessage): void => {
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({
        status: res.statusCode,
        body: text,
        json: () => JSON.parse(text) as unknown as HttpJson,
      });
    });
  };
  const req = url.startsWith('https:')
    ? https.request(url, requestOptions, onResponse)
    : http.request(url, requestOptions, onResponse);
  req.on('error', reject);
  if (body !== undefined) req.write(body);
  req.end();
});

type ServerStorage = Pick<StoragePort, 'position' | 'append'>;
interface TlsInput {
  readonly key?: unknown;
  readonly cert?: unknown;
  readonly ca?: unknown;
}
interface ListenOptions {
  readonly host?: string;
  readonly port?: number;
  readonly tls?: TlsInput | null;
  readonly maxBodyBytes?: number;
}

const asPosition = (value: number): Position => value as unknown as Position;

const listen = async (storage: ServerStorage, options: ListenOptions = {}) => {
  const server = createNodeServer({ storage, ...options });
  const address = await server.listen();
  return { server, address };
};

const errorCode = (err: unknown): unknown =>
  (err as { code?: unknown } | null | undefined)?.code;

test('createNodeServer validates the storage port, body limit and TLS material', () => {
  assert.deepEqual(NODE_HTTP_DEFAULTS, { host: '127.0.0.1', port: 0, maxBodyBytes: 1048576 });
  assert.deepEqual(NODE_HTTP_ROUTES, ['GET /node/position', 'POST /node/append', 'POST /node/agent/delegate',
    'POST /node/memory/recall', 'POST /node/memory/propose', 'POST /node/memory/tickets',
    'POST /node/proactive/consult', 'POST /node/proactive/spoken',
    'POST /node/session/turn', 'POST /node/session/recall', 'GET /node/session/summary',
    'POST /node/skills/resources:import', 'POST /node/skills/validate', 'POST /node/skills/optimize',
    'POST /node/skills/extend', 'POST /node/skills/documents:import', 'GET /node/skills/wiki',
    'POST /node/vision/annotate', 'POST /node/models/select',
    'POST /node/skills/environments:materialize', 'POST /node/skills/environments:verify',
    'POST /node/skills/environments:gc']);
  const storage = createNodeStorage();
  assert.throws(() => createNodeServer(), TypeError);
  assert.throws(() => createNodeServer({ storage: null } as unknown as Parameters<typeof createNodeServer>[0]), TypeError);
  assert.throws(() => createNodeServer({ storage: {} } as unknown as Parameters<typeof createNodeServer>[0]), TypeError);
  assert.throws(() => createNodeServer({ storage: { position: async () => ({}) } } as unknown as Parameters<typeof createNodeServer>[0]), TypeError);
  const configError = (err: unknown): boolean => {
    const code = errorCode(err);
    assert.equal(code, NODE_ERRORS.CONFIG, `expected ${NODE_ERRORS.CONFIG}, got ${String(code)}`);
    return true;
  };
  assert.throws(() => createNodeServer({ storage, maxBodyBytes: 0 }), configError);
  assert.throws(() => createNodeServer({ storage, maxBodyBytes: 1.5 }), configError);
  const badTls: unknown[] = ['x', [], { key: '   ', cert: 'c' }, { key: 'k', cert: '' },
    { key: 'k', cert: 'c', ca: ' ' }, { key: 'k', cert: 'c', ca: 7 }];
  for (const tls of badTls) {
    assert.throws(() => createNodeServer({ storage, tls } as unknown as Parameters<typeof createNodeServer>[0]), configError);
  }
});

test('the node listener exposes position and append over real HTTP with port defaults', async () => {
  const storage = createNodeStorage();
  const { server, address } = await listen(storage);
  try {
    const empty = await request(`${address.url}/node/position`);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json(), {
      ok: true,
      storage: { position: 0, committedPosition: 0, appliedPosition: 0, epoch: 0 },
    });

    const appended = await request(`${address.url}/node/append?trace=1`, {
      method: 'POST', body: JSON.stringify({ body: { n: 1 } }),
    });
    assert.equal(appended.status, 200);
    const receipt = appended.json();
    assert.equal(receipt.ok, true);
    assert.equal(receipt.receipt.position, 1);
    assert.equal(receipt.receipt.replayed, false);

    const explicit = await request(`${address.url}/node/append`, {
      method: 'POST',
      body: JSON.stringify({
        epoch: 2, expectedPosition: 1, body: { n: 2 }, idempotency: { key: 'k1', scope: 'content' },
      }),
    });
    assert.equal(explicit.status, 200);
    assert.equal(explicit.json().receipt.position, 2);
    const replay = await request(`${address.url}/node/append`, {
      method: 'POST',
      body: JSON.stringify({ body: { n: 2 }, idempotency: { key: 'k1', scope: 'content' } }),
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json().receipt.replayed, true);
    assert.equal(replay.json().receipt.position, 2);

    const conflict = await request(`${address.url}/node/append`, {
      method: 'POST', body: JSON.stringify({ expectedPosition: 9, body: { n: 3 } }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json().code, 'E_STORAGE_POSITION_CONFLICT');

    const schema = await request(`${address.url}/node/append`, {
      method: 'POST', body: JSON.stringify({ nope: true }),
    });
    assert.equal(schema.status, 400);
    assert.equal(schema.json().code, 'E_STORAGE_SCHEMA');

    const idemConflict = await request(`${address.url}/node/append`, {
      method: 'POST',
      body: JSON.stringify({ body: { other: true }, idempotency: { key: 'k1', scope: 'content' } }),
    });
    assert.equal(idemConflict.status, 409);
    assert.equal(idemConflict.json().code, 'E_STORAGE_IDEMPOTENCY_CONFLICT');
  } finally {
    await server.close();
  }
});

test('the node listener refuses malformed routes, methods and bodies with named codes', async () => {
  const storage = createNodeStorage();
  const { server, address } = await listen(storage, { maxBodyBytes: 64 });
  try {
    const wrongMethod = await request(`${address.url}/node/position`, { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.json().code, NODE_ERRORS.METHOD_NOT_ALLOWED);

    const wrongMethodAppend = await request(`${address.url}/node/append`);
    assert.equal(wrongMethodAppend.status, 405);
    assert.equal(wrongMethodAppend.json().code, NODE_ERRORS.METHOD_NOT_ALLOWED);

    const unknown = await request(`${address.url}/node/nope`);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json().code, NODE_ERRORS.ROUTE_UNKNOWN);

    const empty = await request(`${address.url}/node/append`, { method: 'POST', body: '' });
    assert.equal(empty.status, 400);
    assert.equal(empty.json().code, NODE_ERRORS.REQUEST_INVALID);

    const malformed = await request(`${address.url}/node/append`, { method: 'POST', body: '{nope' });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json().code, NODE_ERRORS.REQUEST_INVALID);

    const list = await request(`${address.url}/node/append`, { method: 'POST', body: '[1,2]' });
    assert.equal(list.status, 400);
    assert.equal(list.json().code, NODE_ERRORS.REQUEST_INVALID);

    const huge = await request(`${address.url}/node/append`, {
      method: 'POST', body: JSON.stringify({ body: 'x'.repeat(200) }),
    });
    assert.equal(huge.status, 400);
    assert.equal(huge.json().code, NODE_ERRORS.REQUEST_INVALID);
  } finally {
    await server.close();
  }
});

test('storage refusals keep their status and unknown failures become an internal refusal', async () => {
  let next: unknown = null;
  const storage: ServerStorage = {
    position: async () => ({
      position: asPosition(0),
      committedPosition: asPosition(0),
      appliedPosition: asPosition(0),
      epoch: 0,
    }),
    append: async () => { throw next; },
  };
  const { server, address } = await listen(storage);
  try {
    const cases = [
      [{ code: 'E_STORAGE_NOT_FOUND', message: 'missing' }, 404, 'E_STORAGE_NOT_FOUND', 'missing'],
      [{ code: 'E_STORAGE_READ_ONLY', message: 'read only' }, 409, 'E_STORAGE_READ_ONLY', 'read only'],
      [{ code: 'E_STORAGE_EPOCH_FENCED', message: 'fenced' }, 409, 'E_STORAGE_EPOCH_FENCED', 'fenced'],
      [{ code: 'E_STORAGE_UNSUPPORTED', message: 'unsupported' }, 409, 'E_STORAGE_UNSUPPORTED', 'unsupported'],
      [{ code: 'E_CUSTOM_THING', message: 'custom' }, 500, 'E_CUSTOM_THING', 'custom'],
      [{}, 500, NODE_ERRORS.INTERNAL, 'internal error'],
      [new Error('plain'), 500, NODE_ERRORS.INTERNAL, 'plain'],
    ];
    for (const [error, status, code, message] of cases) {
      next = error;
      const res = await request(`${address.url}/node/append`, { method: 'POST', body: JSON.stringify({ body: 1 }) });
      assert.equal(res.status, status, JSON.stringify(code));
      assert.deepEqual(res.json(), { ok: false, code, message });
    }
  } finally {
    await server.close();
  }
});

test('a TLS node listener encrypts without requiring a client certificate', async () => {
  const storage = createNodeStorage();
  const { server, address } = await listen(storage, { tls: TLS_ONLY });
  try {
    assert.match(address.url, /^https:\/\//);
    const res = await request(`${address.url}/node/position`, { ca: SERVER_TLS.ca });
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
  } finally {
    await server.close();
  }
});

test('a mutual-TLS node listener verifies client certificates', async () => {
  const storage = createNodeStorage();
  const { server, address } = await listen(storage, { tls: { ...SERVER_TLS, ca: pem('ca.pem') } });
  try {
    const allowed = await request(`${address.url}/node/position`, {
      key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem'),
    });
    assert.equal(allowed.status, 200);
    await assert.rejects(request(`${address.url}/node/position`, { ca: pem('ca.pem') }));
    await assert.rejects(request(`${address.url}/node/position`, {
      key: pem('rogue-client.key'), cert: pem('rogue-client.pem'), ca: pem('ca.pem'),
    }));
  } finally {
    await server.close();
  }
});

test('an HTTPS append with anonymous TLS (ca omitted) still persists through the storage port', async () => {
  const storage = createNodeStorage();
  const { server, address } = await listen(storage, { tls: { key: pem('server.key'), cert: pem('server.pem'), ca: null } });
  try {
    const res = await request(`${address.url}/node/append`, {
      method: 'POST', body: JSON.stringify({ body: { a: 1 } }), ca: pem('ca.pem'),
    });
    assert.equal(res.status, 200);
    const position = await storage.position();
    assert.equal(position.position, 1);
  } finally {
    await server.close();
  }
});
