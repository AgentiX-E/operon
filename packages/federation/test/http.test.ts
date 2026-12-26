import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FEDERATION_ERRORS, FEDERATION_HTTP_DEFAULTS, FEDERATION_HTTP_ROUTES,
  createFederationServer, createReference, createSite,
} from '../dist/index.js';
import type {
  BoundAddress, FederationHttpServer, FederationServerOptions, FederationSite,
} from '../dist/index.js';

const asValue = <T>(value: unknown): T => value as unknown as T;
const TLS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tls');
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');
const SERVER_TLS = Object.freeze({ key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') });
const TLS_ONLY = Object.freeze({ key: pem('server.key'), cert: pem('server.pem') });

interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  ca?: string;
  key?: string;
  cert?: string;
}

interface ReferenceBody {
  epoch: number;
  lsn: number;
}

interface ResultBody {
  epoch?: number;
  role?: string;
  maxEpoch?: number;
  applied?: boolean;
  duplicate?: boolean;
  lsn?: number;
  watermark?: number;
}

interface TestBody {
  ok?: boolean;
  code?: unknown;
  message?: string;
  site?: Record<string, unknown>;
  entries?: Array<{ content?: unknown; reference?: ReferenceBody }>;
  reference?: ReferenceBody;
  result?: ResultBody;
  value?: unknown;
  authority?: { position?: number; digest?: string };
}

interface TestResponse {
  status: number | undefined;
  body: string;
  json: () => TestBody;
}

const request = (url: string, { method = 'GET', headers = {}, body, ...options }: RequestOptions = {}): Promise<TestResponse> => new Promise((resolve, reject) => {
  const transport = url.startsWith('https:') ? https : http;
  const req = transport.request(url, { method, headers, ...options }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: res.statusCode, body: text, json: () => asValue<TestBody>(JSON.parse(text)) });
    });
  });
  req.on('error', reject);
  if (body !== undefined) req.write(body);
  req.end();
});

const serverOf = (options: unknown): FederationHttpServer => createFederationServer(asValue<FederationServerOptions>(options));

const listen = async (
  site: FederationSite, options: Partial<FederationServerOptions> = {},
): Promise<{ server: FederationHttpServer; address: BoundAddress }> => {
  const server = createFederationServer({ site, ...options });
  const address = await server.listen();
  return { server, address };
};

test('createFederationServer validates the site contract, body limit and TLS material', () => {
  assert.deepEqual(FEDERATION_HTTP_DEFAULTS, { host: '127.0.0.1', port: 0, maxBodyBytes: 1048576 });
  assert.deepEqual(FEDERATION_HTTP_ROUTES, [
    'GET /federation/site', 'GET /federation/entries', 'POST /federation/append',
    'POST /federation/accept', 'POST /federation/promote', 'POST /federation/mirror',
    'POST /federation/agent/delegate',
    'POST /federation/memory/propose', 'POST /federation/memory/recall', 'POST /federation/memory/erase',
  ]);
  const site = createSite();
  assert.throws(() => createFederationServer(), TypeError);
  assert.throws(() => serverOf({ site: null }), TypeError);
  assert.throws(() => serverOf({ site: {} }), TypeError);
  assert.throws(() => serverOf({ site: { read: () => ({}) } }), TypeError);
  const configError = (err: unknown): boolean => {
    const failure = err as { code?: unknown };
    assert.equal(failure?.code, FEDERATION_ERRORS.CONFIG, `expected ${FEDERATION_ERRORS.CONFIG}, got ${String(failure?.code)}`);
    return true;
  };
  assert.throws(() => createFederationServer({ site, maxBodyBytes: 0 }), configError);
  assert.throws(() => createFederationServer({ site, maxBodyBytes: 2.5 }), configError);
  for (const tls of ['x', [], { key: ' ', cert: 'c' }, { key: 'k', cert: '' },
    { key: 'k', cert: 'c', ca: ' ' }, { key: 'k', cert: 'c', ca: 9 }]) {
    assert.throws(() => serverOf({ site, tls }), configError);
  }
  for (const agentDelegate of [5, {}, { delegate: null }]) {
    assert.throws(() => createFederationServer({ site, agentDelegate } as never), configError);
  }
});

test('a home site serves append, snapshot, entries, promote and mirror transitions', async () => {
  const site = createSite({ epoch: 1 });
  const { server, address } = await listen(site);
  try {
    const initial = await request(`${address.url}/federation/site`);
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.json(), {
      ok: true, site: { role: 'home', epoch: 1, maxEpoch: 1, lsn: 0 },
    });

    const first = await request(`${address.url}/federation/append?trace=1`, {
      method: 'POST', body: JSON.stringify({ content: { order: 1 } }),
    });
    assert.equal(first.status, 200);
    const reference = first.json().reference!;
    assert.equal(reference.epoch, 1);
    assert.equal(reference.lsn, 1);

    const second = await request(`${address.url}/federation/append`, {
      method: 'POST', body: JSON.stringify({ content: { order: 2 } }),
    });
    assert.equal(second.json().reference!.lsn, 2);

    const homeAccept = await request(`${address.url}/federation/accept`, {
      method: 'POST',
      body: JSON.stringify({
        reference: createReference({ epoch: 1, lsn: 1, content: { order: 1 } }), content: { order: 1 },
      }),
    });
    assert.equal(homeAccept.status, 409);
    assert.equal(homeAccept.json().code, FEDERATION_ERRORS.NOT_MIRROR);

    const entries = await request(`${address.url}/federation/entries`);
    assert.equal(entries.status, 200);
    assert.equal(entries.json().entries!.length, 2);
    assert.deepEqual(entries.json().entries![0]!.content, { order: 1 });

    const promoted = await request(`${address.url}/federation/promote`, {
      method: 'POST', body: JSON.stringify({ epoch: 3 }),
    });
    assert.equal(promoted.status, 200);
    assert.equal(promoted.json().result!.epoch, 3);

    const mirrored = await request(`${address.url}/federation/mirror`, {
      method: 'POST', body: JSON.stringify({ maxEpoch: 4 }),
    });
    assert.equal(mirrored.status, 200);
    assert.equal(mirrored.json().result!.role, 'mirror');
    assert.equal(mirrored.json().result!.maxEpoch, 4);

    // The demoted site keeps its old epoch, so the fence refuses the write first.
    const fenced = await request(`${address.url}/federation/append`, {
      method: 'POST', body: JSON.stringify({ content: { order: 3 } }),
    });
    assert.equal(fenced.status, 409);
    assert.equal(fenced.json().code, FEDERATION_ERRORS.EPOCH_FENCED);
  } finally {
    await server.close();
  }
});

test('a mirror site accepts replicated references and reports duplicates and conflicts', async () => {
  const mirror = createSite({ role: 'mirror', epoch: 1 });
  const { server, address } = await listen(mirror);
  try {
    const reference = createReference({ epoch: 1, lsn: 1, content: { step: 'a' } });
    const applied = await request(`${address.url}/federation/accept`, {
      method: 'POST', body: JSON.stringify({ reference, content: { step: 'a' } }),
    });
    assert.equal(applied.status, 200);
    assert.deepEqual(applied.json().result, { applied: true, duplicate: false, lsn: 1, watermark: 1 });

    const duplicate = await request(`${address.url}/federation/accept`, {
      method: 'POST', body: JSON.stringify({ reference, content: { step: 'a' } }),
    });
    assert.deepEqual(duplicate.json().result, { applied: false, duplicate: true, lsn: 1, watermark: 1 });

    const conflicting = createReference({ epoch: 1, lsn: 1, content: { step: 'b' } });
    const conflict = await request(`${address.url}/federation/accept`, {
      method: 'POST', body: JSON.stringify({ reference: conflicting, content: { step: 'b' } }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json().code, FEDERATION_ERRORS.REPLICATION_CONFLICT);

    const wrongContent = await request(`${address.url}/federation/accept`, {
      method: 'POST', body: JSON.stringify({ reference, content: { step: 'tampered' } }),
    });
    assert.equal(wrongContent.status, 400);
    assert.equal(wrongContent.json().code, FEDERATION_ERRORS.REFERENCE_INVALID);

    const append = await request(`${address.url}/federation/append`, {
      method: 'POST', body: JSON.stringify({ content: { step: 'c' } }),
    });
    assert.equal(append.status, 409);
    assert.equal(append.json().code, FEDERATION_ERRORS.NOT_HOME);

    const promotion = await request(`${address.url}/federation/promote`, {
      method: 'POST', body: JSON.stringify({ epoch: 0 }),
    });
    assert.equal(promotion.status, 409);
    assert.equal(promotion.json().code, FEDERATION_ERRORS.PROMOTION);
  } finally {
    await server.close();
  }
});

test('the federation listener refuses malformed routes, methods and bodies with named codes', async () => {
  const site = createSite();
  const { server, address } = await listen(site, { maxBodyBytes: 64 });
  try {
    const wrongMethod = await request(`${address.url}/federation/site`, { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.json().code, FEDERATION_ERRORS.METHOD_NOT_ALLOWED);

    const wrongMethodGet = await request(`${address.url}/federation/append`);
    assert.equal(wrongMethodGet.status, 405);
    assert.equal(wrongMethodGet.json().code, FEDERATION_ERRORS.METHOD_NOT_ALLOWED);

    const unknown = await request(`${address.url}/federation/nope`);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json().code, FEDERATION_ERRORS.ROUTE_UNKNOWN);

    const empty = await request(`${address.url}/federation/append`, { method: 'POST', body: '' });
    assert.equal(empty.status, 400);
    assert.equal(empty.json().code, FEDERATION_ERRORS.REQUEST_INVALID);

    const malformed = await request(`${address.url}/federation/append`, { method: 'POST', body: '{nope' });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json().code, FEDERATION_ERRORS.REQUEST_INVALID);

    const list = await request(`${address.url}/federation/append`, { method: 'POST', body: '[1,2]' });
    assert.equal(list.status, 400);
    assert.equal(list.json().code, FEDERATION_ERRORS.REQUEST_INVALID);

    const huge = await request(`${address.url}/federation/append`, {
      method: 'POST', body: JSON.stringify({ content: 'x'.repeat(200) }),
    });
    assert.equal(huge.status, 400);
    assert.equal(huge.json().code, FEDERATION_ERRORS.REQUEST_INVALID);

    const missingContent = await request(`${address.url}/federation/append`, {
      method: 'POST', body: JSON.stringify({}),
    });
    assert.equal(missingContent.status, 400);
    assert.equal(missingContent.json().code, FEDERATION_ERRORS.REFERENCE_INVALID);

    const badReference = await request(`${address.url}/federation/accept`, {
      method: 'POST', body: JSON.stringify({ reference: null, content: 1 }),
    });
    assert.equal(badReference.status, 400);
    assert.equal(badReference.json().code, FEDERATION_ERRORS.REFERENCE_INVALID);
  } finally {
    await server.close();
  }
});

test('site refusals keep their status and unknown failures become an internal refusal', async () => {
  let next: unknown = null;
  const site: FederationSite = {
    read: () => ({ role: 'home', epoch: 1, maxEpoch: 1, lsn: 0 }),
    entries: () => [],
    append: () => { throw next; },
    accept: () => { throw next; },
    assumeHome: () => { throw next; },
    assumeMirror: () => { throw next; },
  };
  const { server, address } = await listen(site);
  try {
    const cases: Array<[unknown, number, string, string]> = [
      [{ code: FEDERATION_ERRORS.SCHEMA, message: 'schema' }, 400, FEDERATION_ERRORS.SCHEMA, 'schema'],
      [{ code: FEDERATION_ERRORS.EPOCH_FENCED, message: 'fenced' }, 409, FEDERATION_ERRORS.EPOCH_FENCED, 'fenced'],
      [{ code: FEDERATION_ERRORS.SEQUENCE, message: 'sequence' }, 409, FEDERATION_ERRORS.SEQUENCE, 'sequence'],
      [{ code: FEDERATION_ERRORS.PARITY, message: 'parity' }, 409, FEDERATION_ERRORS.PARITY, 'parity'],
      [{ code: 'E_CUSTOM_FED', message: 'custom' }, 500, 'E_CUSTOM_FED', 'custom'],
      [{}, 500, FEDERATION_ERRORS.INTERNAL, 'internal error'],
      [new Error('plain'), 500, FEDERATION_ERRORS.INTERNAL, 'plain'],
    ];
    for (const [error, status, code, message] of cases) {
      next = error;
      const res = await request(`${address.url}/federation/append`, {
        method: 'POST', body: JSON.stringify({ content: 1 }),
      });
      assert.equal(res.status, status, code);
      assert.deepEqual(res.json(), { ok: false, code, message });
    }
  } finally {
    await server.close();
  }
});

test('a TLS federation listener encrypts without requiring a client certificate', async () => {
  const site = createSite();
  const { server, address } = await listen(site, { tls: TLS_ONLY });
  try {
    assert.match(address.url, /^https:\/\//);
    const res = await request(`${address.url}/federation/site`, { ca: SERVER_TLS.ca });
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
  } finally {
    await server.close();
  }
});

test('a mutual-TLS federation listener verifies client certificates', async () => {
  const site = createSite();
  const { server, address } = await listen(site, { tls: { ...SERVER_TLS, ca: pem('ca.pem') } });
  try {
    const allowed = await request(`${address.url}/federation/site`, {
      key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem'),
    });
    assert.equal(allowed.status, 200);
    await assert.rejects(request(`${address.url}/federation/site`, { ca: pem('ca.pem') }));
    await assert.rejects(request(`${address.url}/federation/site`, {
      key: pem('rogue-client.key'), cert: pem('rogue-client.pem'), ca: pem('ca.pem'),
    }));
  } finally {
    await server.close();
  }
});

test('an HTTPS append with anonymous TLS (ca omitted) still appends to the site log', async () => {
  const site = createSite();
  const { server, address } = await listen(site, { tls: { key: pem('server.key'), cert: pem('server.pem'), ca: null } });
  try {
    const res = await request(`${address.url}/federation/append`, {
      method: 'POST', body: JSON.stringify({ content: { a: 1 } }), ca: pem('ca.pem'),
    });
    assert.equal(res.status, 200);
    assert.equal(site.read().lsn, 1);
  } finally {
    await server.close();
  }
});

test('the delegate route enforces wiring, envelope, session and receipt shape', async () => {
  const site = createSite();
  const requestBody = {
    opId: 'a'.repeat(64),
    runId: 'run-1',
    pc: 0,
    step: { pc: 0, id: 's0', kind: 'call' },
    effect: { type: 'tool', tool: 'add', args: {} },
  };
  const unwired = await listen(site);
  try {
    const get = await request(`${unwired.address.url}/federation/agent/delegate`);
    assert.equal(get.status, 405);
    assert.equal(get.json().code, FEDERATION_ERRORS.METHOD_NOT_ALLOWED);
    const missing = await request(`${unwired.address.url}/federation/agent/delegate`, {
      method: 'POST', headers: { 'x-operon-session': 'sess-1' }, body: JSON.stringify(requestBody),
    });
    assert.equal(missing.status, 501);
    assert.equal(missing.json().code, FEDERATION_ERRORS.DELEGATE_UNWIRED);
  } finally {
    await unwired.server.close();
  }

  const calls: Array<{ body: unknown; session: unknown }> = [];
  let next: unknown = { ok: true, value: { done: true }, authority: { position: 1, digest: 'a'.repeat(64) } };
  let raise = false;
  const port = {
    delegate: async (body: unknown, session: unknown) => {
      calls.push({ body, session });
      if (raise) throw new Error('boom');
      return next;
    },
  };
  const wired = await listen(site, { agentDelegate: port });
  try {
    const malformed = await request(`${wired.address.url}/federation/agent/delegate`, {
      method: 'POST', headers: { 'x-operon-session': 'sess-1' }, body: '{',
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json().code, FEDERATION_ERRORS.DELEGATE_INPUT);

    const empty = await request(`${wired.address.url}/federation/agent/delegate`, {
      method: 'POST', headers: { 'x-operon-session': 'sess-1' }, body: '',
    });
    assert.equal(empty.status, 400);
    assert.equal(empty.json().code, FEDERATION_ERRORS.DELEGATE_INPUT);

    const invalid = await request(`${wired.address.url}/federation/agent/delegate`, {
      method: 'POST', headers: { 'x-operon-session': 'sess-1' }, body: JSON.stringify({}),
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json().code, FEDERATION_ERRORS.DELEGATE_INPUT);

    const noSession = await request(`${wired.address.url}/federation/agent/delegate`, {
      method: 'POST', body: JSON.stringify(requestBody),
    });
    assert.equal(noSession.status, 400);
    assert.equal(noSession.json().code, FEDERATION_ERRORS.DELEGATE_INPUT);

    const success = await request(`${wired.address.url}/federation/agent/delegate`, {
      method: 'POST', headers: { 'x-operon-session': 'sess-1' }, body: JSON.stringify(requestBody),
    });
    assert.equal(success.status, 200);
    assert.equal(success.json().ok, true);
    assert.deepEqual(success.json().authority, { position: 1, digest: 'a'.repeat(64) });
    assert.equal(calls.length, 1);

    next = { ok: false, code: 'E_TOOL_DENIED' };
    const refusal = await request(`${wired.address.url}/federation/agent/delegate`, {
      method: 'POST', headers: { 'x-operon-session': 'sess-1' }, body: JSON.stringify(requestBody),
    });
    assert.equal(refusal.status, 200);
    assert.deepEqual(refusal.json(), { ok: false, code: 'E_TOOL_DENIED' });

    for (const bad of [
      null,
      { ok: 'yes' },
      { ok: false, code: ' ' },
      { ok: true, authority: { position: 1, digest: '' } },
      { ok: true, authority: { position: -1, digest: 'a' } },
      { ok: true, authority: null },
    ]) {
      next = bad;
      const res = await request(`${wired.address.url}/federation/agent/delegate`, {
        method: 'POST', headers: { 'x-operon-session': 'sess-1' }, body: JSON.stringify(requestBody),
      });
      assert.equal(res.status, 502, JSON.stringify(bad));
      assert.equal(res.json().code, FEDERATION_ERRORS.DELEGATE_FAILED);
    }

    raise = true;
    const thrown = await request(`${wired.address.url}/federation/agent/delegate`, {
      method: 'POST', headers: { 'x-operon-session': 'sess-1' }, body: JSON.stringify(requestBody),
    });
    assert.equal(thrown.status, 502);
    assert.equal(thrown.json().code, FEDERATION_ERRORS.DELEGATE_FAILED);
  } finally {
    await wired.server.close();
  }
});
