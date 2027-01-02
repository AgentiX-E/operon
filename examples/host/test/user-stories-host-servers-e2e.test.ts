// Host server user stories for the operon example host.
//
// Story: a self-hosted operator runs the node journal, the cluster control
// plane and a federated pair of sites as separate HTTP/TLS listeners. Each
// listener is driven over a real loopback socket; state, refusals, durable
// memory, delegation receipts, idempotent replays and mutual TLS are checked
// from the outside, the way an operator's tools see them.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createNodeStorage, createNodeServer, createNodeAgentDelegate, createNodeMemoryHost,
  validateStoragePort, createAssembly, NODE_ERRORS, NODE_HTTP_ROUTES, NODE_MEMORY_PATHS,
} from '@agentix-e/operon-node';
import {
  createCluster, createClusterServer, createClusterFence, CLUSTER_ERRORS, CLUSTER_ROUTES,
  CLUSTER_HTTP_DEFAULTS, PROBLEM_CONTENT_TYPE, createClusterBudgetPorts, createClusterDecisionLog,
  createClusterTransparencyPorts, createClusterMemoryPorts,
} from '@agentix-e/operon-cluster';
import {
  createSite, createReference, verifyReference, createFederation, createFederationServer,
  createFederationMemory, createFederationAgentDelegate, createCausalClock, assertParity,
  decisionDigest, FEDERATION_ERRORS, FEDERATION_HTTP_ROUTES,
} from '@agentix-e/operon-federation';
import { MEMORY_PROVIDER_CONTRACT, MEMORY_SCHEMA_VERSIONS } from '@agentix-e/operon-specs';

const TLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..',
  'packages', 'cluster', 'test', 'fixtures', 'tls');
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');
const SERVER_TLS = Object.freeze({ key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') });
const TLS_ONLY = Object.freeze({ key: pem('server.key'), cert: pem('server.pem') });
const CLIENT_TLS = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });
const ROGUE_TLS = Object.freeze({ key: pem('rogue-client.key'), cert: pem('rogue-client.pem'), ca: pem('ca.pem') });

interface Reply {
  readonly status: number | undefined;
  readonly headers: http.IncomingHttpHeaders;
  readonly text: string;
  json<T = Record<string, unknown>>(): T;
}

interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  key?: string;
  cert?: string;
  ca?: string;
}

const request = (url: string, options: RequestOptions = {}): Promise<Reply> => new Promise((resolve, reject) => {
  const { method = 'GET', headers = {}, body, ...tls } = options;
  const transport = url.startsWith('https:') ? https : http;
  const req = transport.request(url, { method, headers, ...tls }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({
        status: res.statusCode,
        headers: res.headers,
        text,
        json<T = Record<string, unknown>>(): T { return JSON.parse(text) as T; },
      });
    });
  });
  req.on('error', reject);
  if (body !== undefined) req.write(body);
  req.end();
});

const post = (url: string, payload: unknown, headers: Record<string, string> = {}, tls: RequestOptions = {}): Promise<Reply> =>
  request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
    ...tls,
  });

const codeOf = (error: unknown): string | undefined =>
  (error as { code?: string } | null | undefined)?.code;

// ════════════════════════════════════════════════════════════════════════
// Part one: the node journal listener
// ════════════════════════════════════════════════════════════════════════

const journal = (): string => join(mkdtempSync(join(tmpdir(), 'operon-host-')), 'journal.json');

const memoryTicket = (): Record<string, unknown> => ({ schema: 'operon.memory.ticket/1', token: 't-1' });

const memoryBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  contract: MEMORY_PROVIDER_CONTRACT,
  schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
  scope: 'remote',
  query: 'alpha',
  limit: 8,
  ticket: null,
  owner: null,
  deviceId: null,
  context: null,
  ...overrides,
});

const proposeBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  contract: MEMORY_PROVIDER_CONTRACT,
  schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
  entry: { id: null, text: 'alpha note' },
  owner: null,
  deviceId: null,
  context: null,
  ...overrides,
});

test('node server validates its storage port, body limit, TLS material and optional ports', () => {
  const storage = createNodeStorage();
  assert.throws(() => createNodeServer({} as never), TypeError);
  assert.throws(() => createNodeServer({ storage: null } as never), TypeError);
  assert.throws(() => createNodeServer({ storage: {} } as never), TypeError);
  for (const maxBodyBytes of [0, -1, 1.5, '10']) {
    assert.throws(() => createNodeServer({ storage, maxBodyBytes } as never),
      (error) => codeOf(error) === NODE_ERRORS.CONFIG);
  }
  for (const tls of ['x', [], { key: ' ', cert: 'c' }, { key: 'k', cert: '' },
    { key: 'k', cert: 'c', ca: '   ' }]) {
    assert.throws(() => createNodeServer({ storage, tls } as never),
      (error) => codeOf(error) === NODE_ERRORS.CONFIG);
  }
  for (const memory of [{}, { provider: {} }, 'host']) {
    assert.throws(() => createNodeServer({ storage, memory } as never),
      (error) => codeOf(error) === NODE_ERRORS.CONFIG);
  }
  for (const agentDelegate of [5, {}, { delegate: 'no' }]) {
    assert.throws(() => createNodeServer({ storage, agentDelegate } as never),
      (error) => codeOf(error) === NODE_ERRORS.CONFIG);
  }
  assert.deepEqual(NODE_HTTP_ROUTES, [
    'GET /node/position', 'POST /node/append', 'POST /node/agent/delegate',
    'POST /node/memory/recall', 'POST /node/memory/propose', 'POST /node/memory/tickets',
    'POST /node/proactive/consult', 'POST /node/proactive/spoken',
    'POST /node/session/turn', 'POST /node/session/recall', 'GET /node/session/summary',
    'POST /node/skills/resources:import', 'POST /node/skills/validate', 'POST /node/skills/optimize',
    'POST /node/skills/extend', 'POST /node/skills/documents:import', 'GET /node/skills/wiki',
    'POST /node/vision/annotate', 'POST /node/models/select',
    'POST /node/skills/environments:materialize', 'POST /node/skills/environments:verify',
    'POST /node/skills/environments:gc',
  ]);
  assert.deepEqual(NODE_MEMORY_PATHS, {
    recall: '/node/memory/recall', propose: '/node/memory/propose', tickets: '/node/memory/tickets',
  });
});

test('node server serves position and appends with idempotency over HTTP', async () => {
  const server = createNodeServer({ storage: createNodeStorage({ file: journal() }) });
  const address = await server.listen();
  try {
    const initial = await request(`${address.url}/node/position`);
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.json().storage, { position: 0, committedPosition: 0, appliedPosition: 0, epoch: 0 });
    const first = await request(`${address.url}/node/append`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ body: { n: 1 } }),
    });
    assert.equal(first.status, 200);
    assert.equal(first.json<{ receipt: { position: number; replayed: boolean } }>().receipt.position, 1);
    const replay = await post(`${address.url}/node/append`, { body: { n: 1 }, idempotency: { key: 'k1', scope: 'content' } });
    assert.equal(replay.json<{ receipt: { replayed: boolean } }>().receipt.replayed, false);
    const duplicate = await post(`${address.url}/node/append`, { body: { n: 1 }, idempotency: { key: 'k1', scope: 'content' } });
    assert.equal(duplicate.json<{ receipt: { replayed: boolean } }>().receipt.replayed, true);
  } finally {
    await server.close();
  }
});

test('node server maps storage refusals to their status codes over HTTP', async () => {
  const server = createNodeServer({ storage: createNodeStorage({ file: journal() }) });
  const address = await server.listen();
  try {
    const conflict = await post(`${address.url}/node/append`, { expectedPosition: 9, body: { n: 1 } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json().code, 'E_STORAGE_POSITION_CONFLICT');
    const schema = await post(`${address.url}/node/append`, { nope: true });
    assert.equal(schema.status, 400);
    assert.equal(schema.json().code, 'E_STORAGE_SCHEMA');
    await post(`${address.url}/node/append`, { body: { n: 1 }, idempotency: { key: 'k', scope: 'content' } });
    const idem = await post(`${address.url}/node/append`, { body: { other: true }, idempotency: { key: 'k', scope: 'content' } });
    assert.equal(idem.status, 409);
    assert.equal(idem.json().code, 'E_STORAGE_IDEMPOTENCY_CONFLICT');
  } finally {
    await server.close();
  }
});

test('node server refuses unknown routes, wrong methods and malformed bodies with named codes', async () => {
  const server = createNodeServer({ storage: createNodeStorage({ file: journal() }), maxBodyBytes: 128 });
  const address = await server.listen();
  try {
    const wrongMethod = await request(`${address.url}/node/position`, { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.json().code, NODE_ERRORS.METHOD_NOT_ALLOWED);
    const wrongAppend = await request(`${address.url}/node/append`);
    assert.equal(wrongAppend.status, 405);
    const unknown = await request(`${address.url}/node/nope`);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json().code, NODE_ERRORS.ROUTE_UNKNOWN);
    const empty = await post(`${address.url}/node/append`, undefined);
    assert.equal(empty.status, 400);
    const malformed = await request(`${address.url}/node/append`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope',
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json().code, NODE_ERRORS.REQUEST_INVALID);
    const list = await request(`${address.url}/node/append`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '[1]',
    });
    assert.equal(list.status, 400);
    const huge = await post(`${address.url}/node/append`, { body: 'x'.repeat(300) });
    assert.equal(huge.status, 400);
    assert.equal(huge.json().code, NODE_ERRORS.REQUEST_INVALID);
  } finally {
    await server.close();
  }
});

test('node storage failures keep their status and unknown failures become 500', async () => {
  const position = async () => ({
    position: 0 as never, committedPosition: 0 as never, appliedPosition: 0 as never, epoch: 0,
  });
  let next: unknown = null;
  const storage = { position, append: async () => { throw next; } };
  const server = createNodeServer({ storage });
  const address = await server.listen();
  try {
    const coded = Object.assign(new Error('stale'), { code: 'E_STORAGE_EPOCH_FENCED', status: 409 });
    next = coded;
    const refused = await post(`${address.url}/node/append`, { body: 1 });
    assert.equal(refused.status, 409);
    assert.equal(refused.json().code, 'E_STORAGE_EPOCH_FENCED');
    next = new Error('plain failure');
    const internal = await post(`${address.url}/node/append`, { body: 1 });
    assert.equal(internal.status, 500);
  } finally {
    await server.close();
  }
});

test('node listener encrypts one-way and requires a trusted client certificate when a CA is set', async () => {
  const storage = createNodeStorage({ file: journal() });
  const plainTls = createNodeServer({ storage, tls: TLS_ONLY as never });
  const plainAddress = await plainTls.listen();
  try {
    assert.match(plainAddress.url, /^https:\/\//);
    const response = await request(`${plainAddress.url}/node/position`, { ca: CLIENT_TLS.ca });
    assert.equal(response.status, 200);
  } finally {
    await plainTls.close();
  }
  const mutual = createNodeServer({ storage, tls: SERVER_TLS as never });
  const mutualAddress = await mutual.listen();
  try {
    const ok = await request(`${mutualAddress.url}/node/position`, CLIENT_TLS);
    assert.equal(ok.status, 200);
    await assert.rejects(
      () => request(`${mutualAddress.url}/node/position`, ROGUE_TLS),
      (error: unknown) => Boolean(error),
    );
    await assert.rejects(
      () => request(`${mutualAddress.url}/node/position`, { ca: CLIENT_TLS.ca }),
      (error: unknown) => Boolean(error),
    );
  } finally {
    await mutual.close();
  }
});

test('node memory routes refuse an unwired host and require a session header', async () => {
  const storage = createNodeStorage({ file: journal() });
  const unwired = createNodeServer({ storage });
  const unwiredAddress = await unwired.listen();
  try {
    const recall = await post(`${unwiredAddress.url}/node/memory/recall`, memoryBody());
    assert.equal(recall.status, 501);
    assert.equal(recall.json().code, NODE_ERRORS.MEMORY_UNWIRED);
    const propose = await post(`${unwiredAddress.url}/node/memory/propose`, proposeBody());
    assert.equal(propose.status, 501);
    const tickets = await post(`${unwiredAddress.url}/node/memory/tickets`, {});
    assert.equal(tickets.status, 501);
  } finally {
    await unwired.close();
  }
  const host = createNodeMemoryHost({
    storage, deviceId: 'dev-1', token: (() => { let n = 0; return () => `t-${++n}`; })(),
  });
  const wired = createNodeServer({ storage, memory: host });
  const wiredAddress = await wired.listen();
  try {
    const noSession = await post(`${wiredAddress.url}/node/memory/tickets`, {});
    assert.equal(noSession.status, 400);
    assert.equal(noSession.json().code, NODE_ERRORS.MEMORY_INPUT);
    const empty = await request(`${wiredAddress.url}/node/memory/tickets`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-operon-session': 's-1' }, body: '',
    });
    assert.equal(empty.status, 400);
    assert.equal(empty.json().code, NODE_ERRORS.MEMORY_INPUT);
  } finally {
    await wired.close();
  }
});

test('node memory tickets, propose and recall round-trip over HTTP', async () => {
  const storage = createNodeStorage({ file: journal() });
  const host = createNodeMemoryHost({
    storage, deviceId: 'dev-1', now: () => 1000,
    token: (() => { let n = 0; return () => `t-${++n}`; })(),
  });
  const server = createNodeServer({ storage, memory: host });
  const address = await server.listen();
  const headers = { 'x-operon-session': 's-1' };
  try {
    const ticket = await post(`${address.url}/node/memory/tickets`, { query: 'alpha', deviceId: 'dev-1', expiresAt: 2000 }, headers);
    assert.equal(ticket.status, 200);
    assert.deepEqual(ticket.json(), { ok: true, ticket: { schema: 'operon.memory.ticket/1', token: 't-1' } });
    const stored = await post(`${address.url}/node/memory/propose`, proposeBody({ entry: { id: null, text: 'alpha highway' } }), headers);
    assert.equal(stored.status, 200);
    const storedBody = stored.json<{ admitted: boolean; id: string }>();
    assert.equal(storedBody.admitted, true);
    const listed = await post(`${address.url}/node/memory/recall`, memoryBody(), headers);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json<{ items: Array<{ id: string }> }>().items.map((item) => item.id), [storedBody.id]);
    const local = await post(`${address.url}/node/memory/recall`, memoryBody({ scope: 'local', ticket: memoryTicket() }), headers);
    assert.equal(local.json<{ items: unknown[] }>().items.length, 1);
    const replay = await post(`${address.url}/node/memory/recall`, memoryBody({ scope: 'local', ticket: memoryTicket() }), headers);
    assert.deepEqual(replay.json(), { skipped: { code: 'E_MEMORY_TICKET_REPLAYED' } });
  } finally {
    await server.close();
  }
});

test('node memory routes validate closed request fields before the provider', async () => {
  const storage = createNodeStorage({ file: journal() });
  const host = createNodeMemoryHost({ storage });
  const server = createNodeServer({ storage, memory: host });
  const address = await server.listen();
  const headers = { 'x-operon-session': 's-1' };
  try {
    for (const bad of [memoryBody({ scope: 'sideways' }), memoryBody({ query: '' }), memoryBody({ limit: 0 }),
      memoryBody({ limit: 99 }), memoryBody({ extra: 1 })]) {
      const response = await post(`${address.url}/node/memory/recall`, bad, headers);
      assert.equal(response.status, 400);
      assert.equal(response.json().code, NODE_ERRORS.MEMORY_INPUT);
    }
    for (const bad of [proposeBody({ entry: { id: null, text: '' } }),
      proposeBody({ entry: { id: null, text: 'x'.repeat(2001) } }), proposeBody({ extra: 1 })]) {
      const response = await post(`${address.url}/node/memory/propose`, bad, headers);
      assert.equal(response.status, 400);
      assert.equal(response.json().code, NODE_ERRORS.MEMORY_INPUT);
    }
    for (const bad of [{ query: 7 }, { extra: true }, { deviceId: '' }]) {
      const response = await post(`${address.url}/node/memory/tickets`, bad, headers);
      assert.equal(response.status, 400);
      assert.equal(response.json().code, NODE_ERRORS.MEMORY_INPUT);
    }
  } finally {
    await server.close();
  }
});

test('node memory routes reject malformed provider results and map throws to 502', async () => {
  const storage = createNodeStorage({ file: journal() });
  let recallResult: unknown = { items: [] };
  let recallThrows = false;
  const fake = {
    provider: {
      name: 'fake',
      recall: async () => { if (recallThrows) throw new Error('boom'); return recallResult; },
      propose: async () => ({ admitted: false, id: null, reason: 'duplicate' }),
      describe: () => ({ localRecall: true }),
      deviceId: () => 'd',
      ownerOf: () => null,
    },
    issueTicket: async () => ({ schema: 'operon.memory.ticket/1', token: 't' }),
  };
  const server = createNodeServer({ storage, memory: fake as never });
  const address = await server.listen();
  const headers = { 'x-operon-session': 's-1' };
  try {
    for (const bad of [null, 'x', { items: 'x' }, { items: [], skipped: { code: 'E_MEMORY_TICKET_MISSING' } },
      { items: [null] }, { skipped: { code: 'E_OTHER' } }]) {
      recallResult = bad;
      const response = await post(`${address.url}/node/memory/recall`, memoryBody(), headers);
      assert.equal(response.status, 502, JSON.stringify(bad));
    }
    recallThrows = true;
    const failed = await post(`${address.url}/node/memory/recall`, memoryBody(), headers);
    assert.equal(failed.status, 502);
  } finally {
    await server.close();
  }
});

test('node delegate route forwards a valid envelope and receipts authority', async () => {
  const storage = createNodeStorage({ file: journal() });
  const delegate = createNodeAgentDelegate({
    storage,
    execute: (req) => ({ ok: true, value: { tool: req.effect.tool } }),
  });
  const server = createNodeServer({ storage, agentDelegate: delegate });
  const address = await server.listen();
  const opId = 'a'.repeat(64);
  const envelope = {
    opId, runId: 'run-1', pc: 0,
    step: { pc: 0, id: 's0', kind: 'call', tool: 'echo' },
    effect: { type: 'tool', tool: 'echo', args: {} },
  };
  try {
    const first = await post(`${address.url}/node/agent/delegate`, envelope, { 'x-operon-session': 's1' });
    assert.equal(first.status, 200);
    const body = first.json<{ ok: boolean; value: { tool: string }; authority: { position: number } }>();
    assert.equal(body.ok, true);
    assert.deepEqual(body.value, { tool: 'echo' });
    assert.equal(body.authority.position, 1);
    const replay = await post(`${address.url}/node/agent/delegate`, envelope, { 'x-operon-session': 's1' });
    assert.equal(replay.status, 200);
    assert.equal(replay.json<{ authority: { position: number } }>().authority.position, 1);
  } finally {
    await server.close();
  }
});

test('node delegate route refuses unwired, malformed and missing-session requests', async () => {
  const storage = createNodeStorage({ file: journal() });
  const unwired = createNodeServer({ storage });
  const unwiredAddress = await unwired.listen();
  try {
    const response = await post(`${unwiredAddress.url}/node/agent/delegate`, {}, { 'x-operon-session': 's1' });
    assert.equal(response.status, 501);
    assert.equal(response.json().code, NODE_ERRORS.DELEGATE_UNWIRED);
  } finally {
    await unwired.close();
  }
  let calls = 0;
  const delegate = createNodeAgentDelegate({
    storage,
    execute: () => { calls += 1; return { ok: true, value: null }; },
  });
  const server = createNodeServer({ storage, agentDelegate: delegate });
  const address = await server.listen();
  try {
    const bad = await post(`${address.url}/node/agent/delegate`, { ...{}, extra: true }, { 'x-operon-session': 's1' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json().code, NODE_ERRORS.DELEGATE_INPUT);
    const noSession = await post(`${address.url}/node/agent/delegate`, {});
    assert.equal(noSession.status, 400);
    const wrongMethod = await request(`${address.url}/node/agent/delegate`, { method: 'GET' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(calls, 0);
  } finally {
    await server.close();
  }
});

test('node delegate maps coded execution refusals and preserves refusal results', async () => {
  const storage = createNodeStorage({ file: journal() });
  const refusing = createNodeAgentDelegate({
    storage,
    execute: () => ({ ok: false, code: 'E_TOOL_DENIED' }),
  });
  const server = createNodeServer({ storage, agentDelegate: refusing });
  const address = await server.listen();
  const opId = 'b'.repeat(64);
  try {
    const response = await post(`${address.url}/node/agent/delegate`, {
      opId, runId: 'r', pc: 0,
      step: { pc: 0, id: 's', kind: 'call', tool: 'x' },
      effect: { type: 'tool', tool: 'x', args: {} },
    }, { 'x-operon-session': 's1' });
    assert.equal(response.status, 200);
    assert.equal(response.json<{ ok: boolean; code: string }>().code, 'E_TOOL_DENIED');
  } finally {
    await server.close();
  }
});

test('node assembly and storage port validation expose the host contract', async () => {
  const storage = createNodeStorage();
  assert.equal(validateStoragePort(storage), storage);
  assert.throws(() => validateStoragePort({}), (error) => codeOf(error) === NODE_ERRORS.STORAGE_PORT);
  const assembly = createAssembly({
    storage,
    capabilities: { agent: true, sandbox: true, skills: true, gateway: true },
  });
  assert.equal(assembly.state, 'created');
  assert.deepEqual(await assembly.ready(), { agent: true, sandbox: true, skills: true, gateway: true });
  assert.equal(assembly.state, 'ready');
  assert.deepEqual(await assembly.ready(), assembly.capabilities);
  assert.equal(await assembly.close(), true);
  assert.equal(assembly.state, 'closed');
  assert.equal(await assembly.close(), false);
  await assert.rejects(() => assembly.ready(), (error) => codeOf(error) === NODE_ERRORS.STOPPED);
});

// ════════════════════════════════════════════════════════════════════════
// Part two: the cluster control plane listener
// ════════════════════════════════════════════════════════════════════════

const verify = async (token: string) => {
  if (token === 'admin-token') return { sub: 'svc-admin', tenant: 'acme', scopes: ['admin'] };
  if (token === 'read-token') return { sub: 'svc-reader', tenant: 'acme', scopes: ['read'] };
  if (token === 'audit-token') return { sub: 'svc-auditor', tenant: 'acme', scopes: ['audit'] };
  if (token === 'tenant-token') return { sub: 'svc-tenant', tenant: 'tenant-a', scopes: ['admin'] };
  return null;
};

const auth = (token = 'admin-token'): Record<string, string> => ({ authorization: `Bearer ${token}` });

test('cluster construction validates options and the route table stays closed', () => {
  assert.throws(() => createCluster(null as never), (error) => codeOf(error) === CLUSTER_ERRORS.CONFIG);
  for (const options of [{}, { verify }, { ports: {}, verify: 'x' }, { ports: {}, verify, position: 5 },
    { ports: {}, verify, multiTenant: 'yes' }, { ports: {}, verify, idempotency: {} }]) {
    assert.throws(() => createCluster(options as never), (error) => codeOf(error) === CLUSTER_ERRORS.CONFIG);
  }
  assert.ok(CLUSTER_ROUTES.some((route) => route.operation === 'agents.delegate'
    && route.method === 'POST' && route.path === '/agents/{id}/delegate'));
  assert.equal(CLUSTER_HTTP_DEFAULTS.host, '127.0.0.1');
});

test('cluster serves a read route with a five-key envelope and applied position', async () => {
  const cluster = createCluster({
    verify,
    position: () => 12,
    ports: { workflows: { getRun: () => ({ state: 'running', runId: 'r-1' }) } },
  });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const response = await request(`${address.url}/workflows/runs/r-1`, { headers: auth('read-token') });
    assert.equal(response.status, 200);
    const body = response.json();
    assert.deepEqual(Object.keys(body).sort(), ['applied', 'checks', 'degraded', 'explain', 'results']);
    assert.deepEqual(body.results, [{ state: 'running', runId: 'r-1' }]);
    assert.equal(body.applied, 12);
  } finally {
    await server.close();
  }
});

test('cluster enforces admin scope on writes and advertises insufficient_scope', async () => {
  const cluster = createCluster({
    verify,
    protectedResource: { resource: 'https://cluster.example' },
    ports: { workflows: { createRun: () => ({ runId: 'r-9' }) } },
  });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const denied = await post(`${address.url}/workflows/ns/name/ref/runs`, {},
      { ...auth('read-token'), 'idempotency-key': 'k-1' });
    assert.equal(denied.status, 403);
    assert.equal(denied.json().code, CLUSTER_ERRORS.FORBIDDEN);
    assert.match(denied.headers['www-authenticate'] ?? '',
      /^Bearer realm="operon-cluster", error="insufficient_scope", scope="admin"/);
    const allowed = await post(`${address.url}/workflows/ns/name/ref/runs`, {},
      { ...auth('admin-token'), 'idempotency-key': 'k-1' });
    assert.equal(allowed.status, 200);
    assert.deepEqual(allowed.json().results, [{ runId: 'r-9' }]);
  } finally {
    await server.close();
  }
});

test('cluster authentication refuses missing, malformed and unknown tokens with challenges', async () => {
  const cluster = createCluster({ verify, ports: { workflows: { getRun: () => ({}) } } });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const missing = await request(`${address.url}/workflows/runs/r-1`);
    assert.equal(missing.status, 401);
    assert.equal(missing.json().code, CLUSTER_ERRORS.UNAUTHENTICATED);
    assert.equal(missing.headers['www-authenticate'], 'Bearer realm="operon-cluster"');
    const scheme = await request(`${address.url}/workflows/runs/r-1`, { headers: { authorization: 'Basic abc' } });
    assert.equal(scheme.status, 401);
    assert.equal(scheme.json().code, CLUSTER_ERRORS.AUTH_SCHEME);
    const invalid = await request(`${address.url}/workflows/runs/r-1`, { headers: auth('nope') });
    assert.equal(invalid.status, 401);
    assert.equal(invalid.json().code, CLUSTER_ERRORS.TOKEN_INVALID);
    assert.match(invalid.headers['www-authenticate'] ?? '', /error="invalid_token"/);
  } finally {
    await server.close();
  }
});

test('cluster enforces tenant headers on a multi-tenant deployment', async () => {
  const cluster = createCluster({
    verify,
    multiTenant: true,
    ports: { workflows: { getRun: () => ({ ok: true }) } },
  });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const missing = await request(`${address.url}/workflows/runs/r-1`, { headers: auth('read-token') });
    assert.equal(missing.status, 403);
    assert.equal(missing.json().code, CLUSTER_ERRORS.TENANT_SCOPE);
    const wrong = await request(`${address.url}/workflows/runs/r-1`, {
      headers: { ...auth('read-token'), 'x-tenant-id': 'other' },
    });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.json().code, CLUSTER_ERRORS.TENANT_SCOPE);
    const ok = await request(`${address.url}/workflows/runs/r-1`, {
      headers: { ...auth('read-token'), 'x-tenant-id': 'acme' },
    });
    assert.equal(ok.status, 200);
  } finally {
    await server.close();
  }
});

test('cluster idempotency-key replays a write without calling the port twice', async () => {
  let calls = 0;
  const cluster = createCluster({
    verify,
    position: () => 4,
    ports: { workflows: { createRun: () => { calls += 1; return { runId: `r-${calls}` }; } } },
  });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const headers = { ...auth('admin-token'), 'idempotency-key': 'create-1' };
    const first = await post(`${address.url}/workflows/ns/name/ref/runs`, {}, headers);
    assert.equal(first.status, 200);
    assert.deepEqual(first.json().results, [{ runId: 'r-1' }]);
    const replay = await post(`${address.url}/workflows/ns/name/ref/runs`, {}, headers);
    assert.equal(replay.json<{ checks: { idempotentDuplicate: boolean } }>().checks.idempotentDuplicate, true);
    assert.equal(replay.headers['idempotent-replayed'], 'true');
    assert.equal(calls, 1);
  } finally {
    await server.close();
  }
});

test('cluster requires an idempotency key on idempotent writes', async () => {
  const cluster = createCluster({ verify, ports: { workflows: { createRun: () => ({}) } } });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const response = await post(`${address.url}/workflows/ns/name/ref/runs`, {}, auth('admin-token'));
    assert.equal(response.status, 400);
    assert.equal(response.json().code, CLUSTER_ERRORS.IDEMPOTENCY_REQUIRED);
  } finally {
    await server.close();
  }
});

test('cluster writes behind a fencing guard refuse stale and missing tokens', async () => {
  const cluster = createCluster({
    verify,
    fence: createClusterFence({ requireToken: true }),
    ports: { workflows: { createRun: () => ({ runId: 'r' }) } },
  });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const base = { ...auth('admin-token'), 'idempotency-key': 'f-1' };
    const missing = await post(`${address.url}/workflows/ns/name/ref/runs`, {}, base);
    assert.equal(missing.status, 409);
    const fenced = await post(`${address.url}/workflows/ns/name/ref/runs`, {}, { ...base, 'x-operon-fencing-token': '2/1' });
    assert.equal(fenced.status, 200);
    const stale = await post(`${address.url}/workflows/ns/name/ref/runs`, {}, {
      ...auth('admin-token'), 'idempotency-key': 'f-2', 'x-operon-fencing-token': '1/1',
    });
    assert.equal(stale.status, 409);
  } finally {
    await server.close();
  }
});

test('cluster stream route emits SSE frames and honours Last-Event-ID', async () => {
  const cluster = createCluster({
    verify,
    ports: {
      sandbox: {
        stream: () => ({
          sse: [
            { seq: 1, type: 'run.step', data: { n: 1 } },
            { seq: 2, type: 'run.step', data: { n: 2 } },
            { seq: 4, type: 'run.finished', data: { ok: true } },
          ],
        }),
      },
    },
  });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const fresh = await request(`${address.url}/sandbox/stream`, { headers: auth('read-token') });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.headers['content-type'], 'text/event-stream');
    assert.match(fresh.text, /^id: 1\nevent: run\.step\ndata: /);
    assert.match(fresh.text, /id: 4\nevent: run\.finished/);
    const resumed = await request(`${address.url}/sandbox/stream`, {
      headers: { ...auth('read-token'), 'last-event-id': '1' },
    });
    assert.equal(resumed.text.includes('\nid: 1\n') && resumed.text.startsWith('id: 1'), false);
    assert.match(resumed.text, /^id: 2\nevent: run\.step/);
    const badCursor = await request(`${address.url}/sandbox/stream`, {
      headers: { ...auth('read-token'), 'last-event-id': 'abc' },
    });
    assert.equal(badCursor.status, 400);
    assert.equal(badCursor.json().code, CLUSTER_ERRORS.CURSOR_INVALID);
  } finally {
    await server.close();
  }
});

test('cluster stream route refuses wrong methods and malformed event streams', async () => {
  const cluster = createCluster({
    verify,
    ports: {
      sandbox: {
        stream: () => ({ sse: [{ seq: 2, type: 'a', data: 1 }, { seq: 1, type: 'b', data: 2 }] }),
      },
    },
  });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const head = await request(`${address.url}/sandbox/stream`, { method: 'HEAD', headers: auth('read-token') });
    assert.equal(head.status, 405);
    const broken = await request(`${address.url}/sandbox/stream`, { headers: auth('read-token') });
    assert.equal(broken.status, 500);
    assert.equal(broken.json().code, CLUSTER_ERRORS.STREAM_EVENTS);
  } finally {
    await server.close();
  }
});

test('cluster delegate route forwards the envelope and returns the port receipt', async () => {
  const seen: Array<{ id: string; session: string }> = [];
  const cluster = createCluster({
    verify,
    ports: {
      agents: {
        delegate: ((context: { params: Record<string, string>; headers: Record<string, unknown> }) => {
          seen.push({ id: String(context.params.id), session: String(context.headers['x-operon-session']) });
          return { ok: true, value: { n: 7 }, authority: { position: 2, digest: 'd2' } };
        }) as never,
      },
    },
  });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const response = await post(`${address.url}/agents/agent-1/delegate`, { opId: 'x' }, {
      ...auth('admin-token'), 'x-operon-session': 'sess-9',
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.json().results, [{
      ok: true, value: { n: 7 }, authority: { position: 2, digest: 'd2' },
    }]);
    assert.deepEqual(seen, [{ id: 'agent-1', session: 'sess-9' }]);
  } finally {
    await server.close();
  }
});

test('cluster delegate route refuses GET, read scope and unwired ports as problems', async () => {
  const cluster = createCluster({ verify, ports: {} });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const wrongMethod = await request(`${address.url}/agents/a/delegate`, { headers: auth('admin-token') });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.json().code, CLUSTER_ERRORS.METHOD_NOT_ALLOWED);
    const denied = await post(`${address.url}/agents/a/delegate`, {}, auth('read-token'));
    assert.equal(denied.status, 403);
    const unwired = await post(`${address.url}/agents/a/delegate`, {}, auth('admin-token'));
    assert.equal(unwired.status, 500);
    assert.equal(unwired.json().code, CLUSTER_ERRORS.NOT_WIRED);
    assert.equal(unwired.headers['content-type'], PROBLEM_CONTENT_TYPE);
  } finally {
    await server.close();
  }
});

test('cluster maps port refusals to problem status and unknown throws to 500', async () => {
  let next: unknown = null;
  const cluster = createCluster({
    verify,
    ports: {
      workflows: {
        getRun: () => { throw next; },
      },
    },
  });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    next = Object.assign(new Error('no job'), { code: CLUSTER_ERRORS.JOB_INVALID });
    const coded = await request(`${address.url}/workflows/runs/r-1`, { headers: auth('read-token') });
    assert.equal(coded.status, 400);
    assert.equal(coded.json().code, CLUSTER_ERRORS.JOB_INVALID);
    next = new Error('plain explosion');
    const internal = await request(`${address.url}/workflows/runs/r-1`, { headers: auth('read-token') });
    assert.equal(internal.status, 500);
    assert.equal(internal.json().code, CLUSTER_ERRORS.INTERNAL);
  } finally {
    await server.close();
  }
});

test('cluster listener answers unknown routes, bad JSON and protected resource metadata', async () => {
  const cluster = createCluster({
    verify,
    protectedResource: { resource: 'https://cluster.example' },
    ports: { workflows: { getRun: () => ({}) } },
  });
  const server = createClusterServer({ cluster });
  const address = await server.listen();
  try {
    const discovery = await request(`${address.url}/.well-known/oauth-protected-resource`);
    assert.equal(discovery.status, 200);
    assert.equal(discovery.json().resource, 'https://cluster.example');
    assert.ok(Array.isArray(discovery.json().scopes_supported));
    const unknown = await request(`${address.url}/no-such-route`, { headers: auth('read-token') });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json().code, CLUSTER_ERRORS.ROUTE_UNKNOWN);
    const malformed = await request(`${address.url}/workflows/ns/name/ref/runs`, {
      method: 'POST', headers: auth('admin-token'), body: '{not json',
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json().code, CLUSTER_ERRORS.BODY_INVALID);
    assert.equal(malformed.headers['content-type'], PROBLEM_CONTENT_TYPE);
  } finally {
    await server.close();
  }
});

test('cluster serves mutual TLS and refuses a rogue client certificate', async () => {
  const cluster = createCluster({ verify, ports: { workflows: { getRun: () => ({ ok: true }) } } });
  const server = createClusterServer({ cluster, tls: SERVER_TLS as never });
  const address = await server.listen();
  try {
    assert.match(address.url, /^https:\/\//);
    const ok = await request(`${address.url}/workflows/runs/r-1`, { ...CLIENT_TLS, headers: auth('read-token') });
    assert.equal(ok.status, 200);
    await assert.rejects(
      () => request(`${address.url}/workflows/runs/r-1`, { ...ROGUE_TLS, headers: auth('read-token') }),
      (error: unknown) => Boolean(error),
    );
  } finally {
    await server.close();
  }
});

test('cluster server requires a cluster with a handle method', () => {
  assert.throws(() => createClusterServer({} as never), TypeError);
  assert.throws(() => createClusterServer({ cluster: {} } as never), TypeError);
});

test('cluster assistant ports validate configuration before serving', () => {
  const ledger = {
    register: () => ({}), revoke: () => ({}), reserve: () => ({}), commit: () => ({}),
    reconcile: () => ({}), capability: () => ({}), operation: () => ({}), state: () => ({}), digest: () => ({}),
  };
  assert.equal(typeof createClusterBudgetPorts({ ledger }).budgets.register, 'function');
  assert.equal(typeof createClusterDecisionLog({ port: { proposeAt: async () => ({ index: 0, term: 0 }), waitForApplied: async () => {}, isLeader: async () => true, leaderId: async () => null } }).read, 'function');
  assert.equal(typeof createClusterTransparencyPorts({ log: {
    append: () => ({}), checkpoint: () => ({}), leaf: () => ({}),
    inclusionProof: () => ({}), consistencyProof: () => ({}),
  } }).transparency.append, 'function');
  assert.equal(typeof createClusterMemoryPorts().memory.query, 'function');
});

// ════════════════════════════════════════════════════════════════════════
// Part three: federation sites and the edge
// ════════════════════════════════════════════════════════════════════════

test('federation sites validate their epoch and role arguments', () => {
  for (const bad of [{ epoch: -1 }, { epoch: 1.5 }, { epoch: '1' }, { role: 'leader' }, { file: '' }]) {
    assert.throws(() => createSite(bad as never), (error) => codeOf(error) === FEDERATION_ERRORS.SCHEMA);
  }
  const site = createSite({ epoch: 2 });
  assert.deepEqual(site.read(), { role: 'home', epoch: 2, maxEpoch: 2, lsn: 0 });
  assert.deepEqual(site.entries(), []);
});

test('federation home appends, entries and promotion follow the site contract', () => {
  const home = createSite({ epoch: 1 });
  const first = home.append({ order: 1 });
  assert.equal(first.epoch, 1);
  assert.equal(first.lsn, 1);
  assert.equal(home.entries().length, 1);
  assert.equal(home.entries()[0]?.reference.digest, first.digest);
  const promoted = home.assumeHome(3);
  assert.equal(promoted.role, 'home');
  assert.equal(promoted.epoch, 3);
  const mirrored = home.assumeMirror(4);
  assert.equal(mirrored.role, 'mirror');
  assert.equal(mirrored.maxEpoch, 4);
  assert.throws(() => home.append('stale'), (error) => codeOf(error) === FEDERATION_ERRORS.EPOCH_FENCED);
});

test('federation mirror accepts in order, refuses conflicts and rejects malformed references', () => {
  const mirror = createSite({ role: 'mirror', epoch: 1 });
  const reference = createReference({ epoch: 1, lsn: 1, content: { a: 1 } });
  assert.deepEqual(mirror.accept(reference, { a: 1 }), {
    applied: true, duplicate: false, lsn: 1, watermark: 1,
  });
  assert.deepEqual(mirror.accept(reference, { a: 1 }), {
    applied: false, duplicate: true, lsn: 1, watermark: 1,
  });
  assert.throws(() => mirror.accept(createReference({ epoch: 1, lsn: 1, content: { a: 2 } }), { a: 2 }),
    (error) => codeOf(error) === FEDERATION_ERRORS.REPLICATION_CONFLICT);
  assert.throws(() => mirror.accept(reference, { tampered: true }),
    (error) => codeOf(error) === FEDERATION_ERRORS.REFERENCE_INVALID);
  assert.throws(() => mirror.append('x'), (error) => codeOf(error) === FEDERATION_ERRORS.NOT_HOME);
});

test('federation references are immutable canonical values that verify their digest', () => {
  const ref = createReference({ epoch: 1, lsn: 3, content: { b: 1, a: [2, 3] } });
  assert.equal(Object.isFrozen(ref), true);
  assert.deepEqual(Object.keys(ref).sort(), ['contentDigest', 'digest', 'epoch', 'lsn']);
  assert.equal(verifyReference(ref).digest, ref.digest);
  assert.notEqual(createReference({ epoch: 2, lsn: 3, content: { a: [2, 3], b: 1 } }).digest, ref.digest);
  const tampered = { ...ref, lsn: 4 };
  assert.throws(() => verifyReference(tampered), (error) => codeOf(error) === FEDERATION_ERRORS.REFERENCE_INVALID);
});

test('federation edge replicates writes, degrades during a partition and promotes the mirror', () => {
  const home = createSite({ epoch: 1 });
  const mirror = createSite({ role: 'mirror', epoch: 1 });
  const edge = createFederation({ home, mirror });
  edge.write({ effect: 'a' });
  edge.write({ effect: 'b' });
  assert.deepEqual(edge.replicate(), { transferred: 2, blocked: false, watermark: 2, homeLsn: 2 });
  assert.equal(edge.replicate().transferred, 0);
  edge.setPartition(true);
  edge.write({ effect: 'c' });
  const blocked = edge.replicate();
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.transferred, 0);
  assert.equal(edge.read().degraded, true);
  edge.setPartition(false);
  assert.equal(edge.replicate().transferred, 1);
  edge.write({ effect: 'd' });
  assert.throws(() => edge.promote(2), (error) => codeOf(error) === FEDERATION_ERRORS.PROMOTION);
  edge.replicate();
  const promoted = edge.promote(2);
  assert.equal(promoted.epoch, 2);
  assert.equal(mirror.read().role, 'home');
  assert.equal(home.read().role, 'mirror');
});

test('federation parity and causal clocks compare deterministically', () => {
  assert.equal(decisionDigest({ decision: 'allow', b: 1 }), decisionDigest({ b: 1, decision: 'allow' }));
  assert.equal(assertParity({ a: 1 }, { a: 1 }).agree, true);
  assert.throws(() => assertParity({ a: 1 }, { a: 2 }),
    (error) => codeOf(error) === FEDERATION_ERRORS.PARITY);
  const clock = createCausalClock({ nodeId: 'n1' });
  const first = clock.tick();
  const second = clock.tick();
  assert.ok(clock.compare(second, first) > 0);
  const observed = clock.observe({ wallTime: first.wallTime + 5000n, logical: 99, nodeId: 'n2' });
  const after = clock.tick();
  assert.ok(after.wallTime >= observed.wallTime);
  assert.throws(() => createCausalClock({ nodeId: '' }), (error) => codeOf(error) === FEDERATION_ERRORS.SCHEMA);
});

test('federation memory stores, ranks, isolates owners and erases idempotently', async () => {
  const site = createSite();
  const memory = createFederationMemory(site);
  const first = await memory.propose({ owner: 'tenant-a', entry: { text: 'alpha beta' } });
  assert.equal(first.admitted, true);
  assert.equal(first.reason, 'stored');
  const duplicate = await memory.propose({ owner: 'tenant-a', entry: { text: 'alpha beta' } });
  assert.equal(duplicate.admitted, false);
  assert.equal(duplicate.reason, 'duplicate');
  await memory.propose({ owner: 'tenant-a', entry: { id: 'z-1', text: 'alpha zulu' } });
  const ranked = await memory.recall({ owner: 'tenant-a', query: 'alpha' });
  assert.deepEqual(ranked.items.map((item) => item.text), ['alpha beta', 'alpha zulu']);
  const isolated = await memory.recall({ owner: 'tenant-b', query: 'alpha' });
  assert.deepEqual(isolated.items, []);
  const erased = await memory.erase({ owner: 'tenant-a', token: 'erase-1', ids: ['z-1'] });
  assert.deepEqual(erased, { erased: 1, replayed: false });
  const replayed = await memory.erase({ owner: 'tenant-a', token: 'erase-1', ids: ['z-1'] });
  assert.deepEqual(replayed, { erased: 0, replayed: true });
});

test('federation memory refuses malformed requests with a named input code', async () => {
  const memory = createFederationMemory(createSite());
  await assert.rejects(() => memory.propose(null as never),
    (error) => codeOf(error) === FEDERATION_ERRORS.MEMORY_INPUT);
  await assert.rejects(() => memory.propose({ owner: 'o', entry: { text: '' } }),
    (error) => codeOf(error) === FEDERATION_ERRORS.MEMORY_INPUT);
  await assert.rejects(() => memory.recall({ owner: 'o', query: '' }),
    (error) => codeOf(error) === FEDERATION_ERRORS.MEMORY_INPUT);
  await assert.rejects(() => memory.recall({ owner: 'o', query: 'x', limit: 0 }),
    (error) => codeOf(error) === FEDERATION_ERRORS.MEMORY_INPUT);
  await assert.rejects(() => memory.erase({ owner: 'o', token: 't', ids: [] }),
    (error) => codeOf(error) === FEDERATION_ERRORS.MEMORY_INPUT);
});

test('federation HTTP site serves append, entries, promote and mirror transitions', async () => {
  const site = createSite({ epoch: 1 });
  const server = createFederationServer({ site });
  const address = await server.listen();
  try {
    const initial = await request(`${address.url}/federation/site`);
    assert.deepEqual(initial.json(), { ok: true, site: { role: 'home', epoch: 1, maxEpoch: 1, lsn: 0 } });
    const first = await post(`${address.url}/federation/append`, { content: { order: 1 } });
    assert.equal(first.status, 200);
    assert.equal(first.json<{ reference: { lsn: number } }>().reference.lsn, 1);
    const entries = await request(`${address.url}/federation/entries`);
    assert.equal(entries.json<{ entries: unknown[] }>().entries.length, 1);
    const promoted = await post(`${address.url}/federation/promote`, { epoch: 3 });
    assert.equal(promoted.json<{ result: { epoch: number } }>().result.epoch, 3);
    const mirrored = await post(`${address.url}/federation/mirror`, { maxEpoch: 4 });
    assert.equal(mirrored.json<{ result: { role: string } }>().result.role, 'mirror');
    const fenced = await post(`${address.url}/federation/append`, { content: { order: 2 } });
    assert.equal(fenced.status, 409);
    assert.equal(fenced.json().code, FEDERATION_ERRORS.EPOCH_FENCED);
  } finally {
    await server.close();
  }
});

test('federation HTTP mirror accepts replicated references and reports conflicts', async () => {
  const mirror = createSite({ role: 'mirror', epoch: 1 });
  const server = createFederationServer({ site: mirror });
  const address = await server.listen();
  try {
    const reference = createReference({ epoch: 1, lsn: 1, content: { step: 'a' } });
    const applied = await post(`${address.url}/federation/accept`, { reference, content: { step: 'a' } });
    assert.deepEqual(applied.json().result, { applied: true, duplicate: false, lsn: 1, watermark: 1 });
    const duplicate = await post(`${address.url}/federation/accept`, { reference, content: { step: 'a' } });
    assert.equal(duplicate.json<{ result: { duplicate: boolean } }>().result.duplicate, true);
    const conflicting = createReference({ epoch: 1, lsn: 1, content: { step: 'b' } });
    const conflict = await post(`${address.url}/federation/accept`, { reference: conflicting, content: { step: 'b' } });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json().code, FEDERATION_ERRORS.REPLICATION_CONFLICT);
    const append = await post(`${address.url}/federation/append`, { content: { step: 'c' } });
    assert.equal(append.status, 409);
    assert.equal(append.json().code, FEDERATION_ERRORS.NOT_HOME);
  } finally {
    await server.close();
  }
});

test('federation HTTP memory routes propose, recall and erase for one owner', async () => {
  const site = createSite();
  const server = createFederationServer({ site });
  const address = await server.listen();
  try {
    const proposed = await post(`${address.url}/federation/memory/propose`,
      { owner: 'tenant-a', entry: { text: 'alpha beta' } });
    assert.equal(proposed.status, 200);
    assert.equal(proposed.json().ok, true);
    assert.equal(proposed.json().admitted, true);
    const recalled = await post(`${address.url}/federation/memory/recall`, { owner: 'tenant-a', query: 'alpha' });
    assert.equal(recalled.status, 200);
    assert.equal(recalled.json<{ items: unknown[] }>().items.length, 1);
    const erased = await post(`${address.url}/federation/memory/erase`, { owner: 'tenant-a', token: 'tok-1' });
    assert.deepEqual(erased.json(), { ok: true, erased: 1, replayed: false });
    const invalid = await post(`${address.url}/federation/memory/recall`, { owner: 'tenant-a', query: '' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json().code, FEDERATION_ERRORS.MEMORY_INPUT);
  } finally {
    await server.close();
  }
});

test('federation HTTP delegate forwards a valid envelope and refuses malformed requests', async () => {
  const site = createSite();
  const port = createFederationAgentDelegate({
    site,
    execute: (request) => ({ ok: true, value: { tool: request.effect.tool } }),
  });
  const server = createFederationServer({ site, agentDelegate: port });
  const address = await server.listen();
  const opId = 'c'.repeat(64);
  const envelope = {
    opId, runId: 'run-1', pc: 0,
    step: { pc: 0, id: 's0', kind: 'call', tool: 'echo' },
    effect: { type: 'tool', tool: 'echo', args: {} },
  };
  try {
    const response = await post(`${address.url}/federation/agent/delegate`, envelope, { 'x-operon-session': 's1' });
    assert.equal(response.status, 200);
    assert.equal(response.json().ok, true);
    const malformed = await post(`${address.url}/federation/agent/delegate`, { opId: 'short' },
      { 'x-operon-session': 's1' });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json().code, FEDERATION_ERRORS.DELEGATE_INPUT);
    const noSession = await post(`${address.url}/federation/agent/delegate`, envelope);
    assert.equal(noSession.status, 400);
  } finally {
    await server.close();
  }
});

test('federation HTTP refuses an unwired delegate port and validates routes and bodies', async () => {
  const site = createSite();
  const server = createFederationServer({ site, maxBodyBytes: 96 });
  const address = await server.listen();
  try {
    const unwired = await post(`${address.url}/federation/agent/delegate`, {}, { 'x-operon-session': 's1' });
    assert.equal(unwired.status, 501);
    assert.equal(unwired.json().code, FEDERATION_ERRORS.DELEGATE_UNWIRED);
    const wrongMethod = await request(`${address.url}/federation/site`, { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.json().code, FEDERATION_ERRORS.METHOD_NOT_ALLOWED);
    const unknown = await request(`${address.url}/federation/nope`);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json().code, FEDERATION_ERRORS.ROUTE_UNKNOWN);
    const malformed = await request(`${address.url}/federation/append`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope',
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json().code, FEDERATION_ERRORS.REQUEST_INVALID);
    const missing = await post(`${address.url}/federation/append`, {});
    assert.equal(missing.status, 400);
    assert.equal(missing.json().code, FEDERATION_ERRORS.REFERENCE_INVALID);
    const huge = await post(`${address.url}/federation/append`, { content: 'x'.repeat(200) });
    assert.equal(huge.status, 400);
    assert.equal(huge.json().code, FEDERATION_ERRORS.REQUEST_INVALID);
    assert.deepEqual(FEDERATION_HTTP_ROUTES.length, 10);
  } finally {
    await server.close();
  }
});

test('federation HTTP maps site refusals to statuses and exposes protected resource metadata', async () => {
  let next: unknown = null;
  const site = {
    read: () => ({ role: 'home', epoch: 1, maxEpoch: 1, lsn: 0 }),
    entries: () => [],
    append: () => { throw next; },
    accept: () => { throw next; },
    assumeHome: () => { throw next; },
    assumeMirror: () => { throw next; },
  };
  const server = createFederationServer({
    site: site as never,
    protectedResource: { resource: 'https://federation.example' },
  });
  const address = await server.listen();
  try {
    const discovery = await request(`${address.url}/.well-known/oauth-protected-resource`);
    assert.equal(discovery.status, 200);
    assert.equal(discovery.json().resource, 'https://federation.example');
    next = Object.assign(new Error('fenced'), { code: FEDERATION_ERRORS.EPOCH_FENCED });
    const fenced = await post(`${address.url}/federation/append`, { content: 1 });
    assert.equal(fenced.status, 409);
    assert.equal(fenced.json().code, FEDERATION_ERRORS.EPOCH_FENCED);
    next = new Error('plain');
    const internal = await post(`${address.url}/federation/append`, { content: 1 });
    assert.equal(internal.status, 500);
    assert.equal(internal.json().code, FEDERATION_ERRORS.INTERNAL);
  } finally {
    await server.close();
  }
});

test('federation HTTP serves mutual TLS and requires a trusted client certificate', async () => {
  const site = createSite();
  const server = createFederationServer({ site, tls: SERVER_TLS as never });
  const address = await server.listen();
  try {
    assert.match(address.url, /^https:\/\//);
    const ok = await request(`${address.url}/federation/site`, CLIENT_TLS);
    assert.equal(ok.status, 200);
    await assert.rejects(
      () => request(`${address.url}/federation/site`, ROGUE_TLS),
      (error: unknown) => Boolean(error),
    );
  } finally {
    await server.close();
  }
});

test('federation server validates its site, options and TLS material', () => {
  for (const site of [undefined, null, {}, { read: () => ({}) }]) {
    assert.throws(() => createFederationServer({ site } as never), TypeError);
  }
  const site = createSite();
  for (const options of [{ maxBodyBytes: 0 }, { maxBodyBytes: 1.5 }, { tls: 'x' },
    { agentDelegate: { delegate: 'no' } }, { protectedResource: { resource: 'nope' } }]) {
    assert.throws(() => createFederationServer({ site, ...options } as never),
      (error) => codeOf(error) === FEDERATION_ERRORS.CONFIG);
  }
});

test('federation reference and memory helpers require valid inputs', () => {
  assert.throws(() => createReference(null as never),
    (error) => codeOf(error) === FEDERATION_ERRORS.REFERENCE_INVALID);
  assert.throws(() => createReference({ epoch: 0, lsn: 1, content: 1 }),
    (error) => codeOf(error) === FEDERATION_ERRORS.REFERENCE_INVALID);
  assert.throws(() => createFederationMemory({} as never),
    (error) => codeOf(error) === FEDERATION_ERRORS.CONFIG);
  assert.equal(typeof createFederationMemory(createSite(), {}).propose, 'function');
});

test('federation helper module keeps a deterministic device fingerprint path', () => {
  const site = createSite({ epoch: 5 });
  const ref = site.append({ hello: 'world' });
  assert.equal(ref.epoch, 5);
  assert.equal(ref.lsn, 1);
  const verified = verifyReference(ref);
  assert.equal(verified.digest, ref.digest);
  assert.equal(verified.contentDigest, ref.contentDigest);
  assert.deepEqual(site.read(), { role: 'home', epoch: 5, maxEpoch: 5, lsn: 1 });
});
