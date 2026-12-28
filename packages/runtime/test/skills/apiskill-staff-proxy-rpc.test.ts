import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createTcpServer, createConnection } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import {
  API_SKILL_ERRORS, ApiSkillError, ProxyError, fingerprintCredential,
  createStaffProxy, createStaffProxyClient, createStaffProxyRpcClient, createStaffProxyRpcServer,
  createHitlHub, createHitlHttpServer, STAFF_PROXY_RPC_SCHEMA, ingestApiSkill, API_SKILL_SCHEMA,
  evaluationIsCurrent,
} from '../../dist/skills/index.js';
import type { StaffProxy, StaffProxyRpcClient } from '../../dist/skills/index.js';

const codeOf = (err: unknown): string | undefined => (err as { code?: string }).code;
const isCode = (code: string) => (err: unknown): boolean => err instanceof Error && codeOf(err) === code;

type JsonRecord = Record<string, unknown>;
type OpenReply = { ok?: boolean; status: string; code?: string; remaining?: number; interruptId?: string; taskId?: string; fingerprint?: string };
type AuditReply = { decision: string; host: string; url: string; code: string | null; via: string | null; rule: unknown };
type HitlTaskReply = { id: string; kind: string; title: string; status: string; prompt: unknown; binding: unknown };

const policy = { authorize: () => ({ allowed: false, via: 'deny' }) };
const transport = { request: async () => ({ status: 200, headers: {}, body: { ok: true } }) };

function allowedProxy(): StaffProxy {
  return createStaffProxy({
    policy: { authorize: () => ({ allowed: true, via: 'whitelist' }) },
    transport,
    credentials: { alice: fingerprintCredential('alice', 'good') },
    now: () => 1000,
  });
}

function deniedProxy(): StaffProxy {
  return createStaffProxy({
    policy,
    transport,
    credentials: { alice: fingerprintCredential('alice', 'good') },
    now: () => 1000,
  });
}

function waitUntil(check: () => boolean, label: string): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (check()) {
        resolve();
        return;
      }
      if (Date.now() - started > 3000) {
        reject(new Error(`timed out waiting for ${label}`));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

function rawExchange(port: number, payload: string): Promise<{ lines: string[]; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: '127.0.0.1', port });
    const chunks: string[] = [];
    sock.setEncoding('utf8');
    sock.on('connect', () => { sock.write(payload); });
    sock.on('data', (chunk: string) => { chunks.push(chunk); });
    sock.on('error', reject);
    sock.on('close', () => {
      resolve({ lines: chunks.join('').split('\n').filter((line) => line !== ''), closed: true });
    });
  });
}

type FakeServer = { port: number; close(): Promise<void> };

function fakeRpcServer(onRequest: (socket: Socket, id: number, connection: number) => void): Promise<FakeServer> {
  return new Promise((resolve) => {
    const sockets = new Set<Socket>();
    let connectionCount = 0;
    const server = createTcpServer((socket) => {
      connectionCount += 1;
      sockets.add(socket);
      socket.on('close', () => { sockets.delete(socket); });
      socket.on('error', () => {});
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline === -1) return;
        const request = JSON.parse(buffer.slice(0, newline)) as { id: number };
        onRequest(socket, request.id, connectionCount);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number };
      resolve({
        port: address.port,
        close: () => new Promise<void>((done) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

test('RPC validates server and client options before any socket exists', async () => {
  const proxy = allowedProxy();
  const serverFactory = (input: unknown): unknown => (
    createStaffProxyRpcServer as unknown as (value: unknown) => unknown
  )(input);
  assert.throws(() => serverFactory(null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => serverFactory({}), isCode(API_SKILL_ERRORS.INPUT));
  for (const missing of ['open', 'submitCredential', 'call', 'audit', 'auditJsonl', 'credentialAudit', 'metrics']) {
    const incomplete: JsonRecord = { ...proxy } as unknown as JsonRecord;
    delete incomplete[missing];
    assert.throws(() => createStaffProxyRpcServer({ proxy: incomplete }), isCode(API_SKILL_ERRORS.INPUT));
  }
  assert.throws(() => createStaffProxyRpcServer({ proxy, host: 5 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createStaffProxyRpcServer({ proxy, host: '' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createStaffProxyRpcServer({ proxy, host: '0.0.0.0' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createStaffProxyRpcServer({ proxy, allowNonLoopback: 'yes' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createStaffProxyRpcServer({ proxy, port: -1 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createStaffProxyRpcServer({ proxy, port: 70000 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createStaffProxyRpcServer({ proxy, maxLineBytes: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createStaffProxyRpcServer({ proxy, maxConnections: 0 }), isCode(API_SKILL_ERRORS.INPUT));
  const openServer = createStaffProxyRpcServer({
    proxy, host: '0.0.0.0', allowNonLoopback: true,
  });
  assert.equal(openServer.address(), null);
  await openServer.closeNow();
  await openServer.close();

  assert.throws(() => (createStaffProxyRpcClient as unknown as (v: unknown) => unknown)(null),
    isCode(API_SKILL_ERRORS.INPUT));
  for (const bad of [
    {}, { port: 0 }, { port: 70000 }, { port: 1.5 }, { port: '80' },
    { port: 1234, host: 5 }, { port: 1234, host: '' },
    { port: 1234, connectTimeoutMs: 0 }, { port: 1234, requestTimeoutMs: 0 },
    { port: 1234, maxResponseBytes: 0 }, { port: 1234, connect: 'net' },
  ]) {
    assert.throws(() => (createStaffProxyRpcClient as unknown as (v: unknown) => unknown)(bad),
      isCode(API_SKILL_ERRORS.INPUT));
  }
});

test('RPC round-trips credentials, egress denial, audit and metrics over a real loopback socket', async () => {
  const proxy = deniedProxy();
  const server = createStaffProxyRpcServer({ proxy, host: '127.0.0.1', port: 0 });
  const { host, port } = await server.listen();
  assert.deepEqual(server.address(), { host: '127.0.0.1', port });
  assert.equal(server.connections(), 0);
  await assert.rejects(server.listen(), isCode(API_SKILL_ERRORS.INPUT));

  const fresh = createStaffProxyRpcClient({
    host, port, connectTimeoutMs: 2000, requestTimeoutMs: 2000,
  });
  const [firstMetrics, secondMetrics] = await Promise.all([fresh.metrics(), fresh.metrics()]);
  assert.equal(firstMetrics.calls, 0);
  assert.equal(secondMetrics.calls, 0);
  fresh.close();
  await waitUntil(() => server.connections() === 0, 'fresh close');

  const client = createStaffProxyRpcClient({
    host, port, connectTimeoutMs: 2000, requestTimeoutMs: 2000,
  });
  try {
    const bad = await client.open({ sessionId: 's1', principal: 'alice', token: 'bad' }) as OpenReply;
    assert.equal(bad.status, 'retry');
    assert.equal(bad.remaining, 2);
    const again = await client.open({ sessionId: 's1', principal: 'alice', token: 'bad' }) as OpenReply;
    assert.equal(again.status, 'retry');
    const hitl = await client.open({ sessionId: 's1', principal: 'alice', token: 'bad' }) as OpenReply;
    assert.equal(hitl.status, 'hitl');
    assert.equal(hitl.code, API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL);
    assert.equal(typeof hitl.interruptId, 'string');
    const waiting = await client.open({ sessionId: 's1', principal: 'alice', token: 'bad' }) as OpenReply;
    assert.equal(waiting.status, 'awaiting-human');
    assert.equal(waiting.code, API_SKILL_ERRORS.CREDENTIAL_EXHAUSTED);
    const reset = await client.submitCredential({
      sessionId: 's1', interruptId: hitl.interruptId as string, credential: 'good', by: 'human:alice',
    });
    assert.equal(reset.ok, true);
    assert.equal(reset.status, 'reset');
    const admitted = await client.open({ sessionId: 's1', principal: 'alice', token: 'good' }) as OpenReply;
    assert.equal(admitted.ok, true);
    assert.equal(admitted.fingerprint, fingerprintCredential('alice', 'good'));

    await assert.rejects(client.call({
      sessionId: 's1', method: 'GET', url: 'https://api.example.com/orders?token=secret',
    }), (err: unknown) => err instanceof ProxyError
      && codeOf(err) === API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED
      && (err as ProxyError).details.host === 'api.example.com');
    await assert.rejects(client.call({
      sessionId: 's1', method: 'TRACE', url: 'https://api.example.com/orders',
    }), (err: unknown) => err instanceof ApiSkillError
      && !(err instanceof ProxyError) && codeOf(err) === API_SKILL_ERRORS.INPUT);

    const concurrent = await Promise.all([client.metrics(), client.metrics()]);
    assert.equal(concurrent[0].denied, 1);
    assert.equal(concurrent[0].calls, 0);
    const audit = await client.audit();
    assert.equal(audit.length, 1);
    assert.equal((audit[0] as AuditReply).decision, 'deny');
    const jsonl = await client.auditJsonl();
    assert.equal(jsonl, audit.map((entry) => JSON.stringify(entry)).join('\n'));
    const credentialAudit = await client.credentialAudit();
    assert.deepEqual(credentialAudit.map((entry) => entry.verdict),
      ['retry', 'retry', 'hitl', 'awaiting-human', 'reset', 'admitted']);
    assert.equal(JSON.stringify(credentialAudit).includes('bad'), false);
    assert.equal(JSON.stringify(credentialAudit).includes('good'), false);
    assert.equal(createStaffProxyClient(client, { sessionId: 's1' }).transport, 'staff-proxy');
    assert.equal(server.connections(), 1);
  } finally {
    client.close();
    client.close();
    await waitUntil(() => server.connections() === 0, 'client close');
  }
  await assert.rejects(client.metrics(), isCode(API_SKILL_ERRORS.RPC_TRANSPORT));
  await server.close();
  await server.closeNow();
});

test('RPC server fails closed on malformed frames and oversized lines', async () => {
  const server = createStaffProxyRpcServer({
    proxy: allowedProxy(), maxLineBytes: 256, maxConnections: 4,
  });
  const { port } = await server.listen();
  try {
    const cases: Array<[string, string, number | null]> = [
      ['{\n', 'invalid-json', null],
      ['[]\n', 'invalid-request', null],
      [`${JSON.stringify({ schema: STAFF_PROXY_RPC_SCHEMA, id: null, method: 'metrics' })}\n`, 'invalid-id', null],
      [`${JSON.stringify({ schema: STAFF_PROXY_RPC_SCHEMA, id: 1, method: 'metrics', extra: true })}\n`, 'unexpected-field', 1],
      [`${JSON.stringify({ schema: 'wrong', id: 1, method: 'metrics' })}\n`, 'schema-mismatch', 1],
      [`${JSON.stringify({ schema: STAFF_PROXY_RPC_SCHEMA, id: 1, method: 'unknown' })}\n`, 'unknown-method', 1],
      ['\n', 'empty-line', null],
      [`${'x'.repeat(257)}\n`, 'line-too-large', null],
    ];
    for (const [payload, reason, id] of cases) {
      const result = await rawExchange(port, payload);
      assert.equal(result.closed, true);
      assert.equal(result.lines.length, 1, `one response line for ${reason}`);
      const reply = JSON.parse(result.lines[0]!) as {
        schema: string; id: unknown; ok: boolean; error: { code: string; details: { reason: string } };
      };
      assert.equal(reply.schema, STAFF_PROXY_RPC_SCHEMA);
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, API_SKILL_ERRORS.RPC_PROTOCOL);
      assert.equal(reply.error.details.reason, reason);
      assert.equal(reply.id, id);
    }
    const partial = await rawExchange(port, 'y'.repeat(300));
    assert.equal(partial.closed, true);
    assert.equal((JSON.parse(partial.lines[0]!) as { error: { details: { reason: string } } }).error.details.reason,
      'line-too-large');

    const half = await new Promise<Socket>((resolve, reject) => {
      const sock = createConnection({ host: '127.0.0.1', port, allowHalfOpen: true });
      sock.setEncoding('utf8');
      sock.once('connect', () => resolve(sock));
      sock.once('error', reject);
    });
    await new Promise<void>((resolve) => {
      let received = '';
      half.on('data', (chunk: string) => {
        received += chunk;
        if (received.includes('\n')) {
          half.write('more\n');
          half.end();
          resolve();
        }
      });
      half.on('close', () => resolve());
      half.write('{\n');
    });
    await waitUntil(() => server.connections() === 0, 'half-open close');

    const resetter = await new Promise<Socket>((resolve, reject) => {
      const sock = createConnection({ host: '127.0.0.1', port });
      sock.once('connect', () => resolve(sock));
      sock.once('error', reject);
    });
    resetter.write(`${JSON.stringify({ schema: STAFF_PROXY_RPC_SCHEMA, id: 1, method: 'metrics' })}\n`);
    resetter.resetAndDestroy();
    await waitUntil(() => server.connections() === 0, 'reset close');
  } finally {
    await server.closeNow();
  }
});

test('RPC server enforces maxConnections and refuses an in-flight port conflict', async () => {
  const server = createStaffProxyRpcServer({ proxy: allowedProxy(), maxConnections: 1 });
  const { host, port } = await server.listen();
  const { createConnection } = await import('node:net');
  const holder = await new Promise<import('node:net').Socket>((resolve, reject) => {
    const sock = createConnection({ host, port });
    sock.once('connect', () => resolve(sock));
    sock.once('error', reject);
  });
  await waitUntil(() => server.connections() === 1, 'first connection');
  const client = createStaffProxyRpcClient({ host, port, requestTimeoutMs: 1000 });
  await assert.rejects(client.metrics(), isCode(API_SKILL_ERRORS.RPC_TRANSPORT));
  holder.destroy();
  await waitUntil(() => server.connections() === 0, 'holder close');
  const metrics = await client.metrics();
  assert.equal(metrics.schema, 'operon.apiskill.staff-proxy.metrics/v1');
  client.close();

  const other = createStaffProxyRpcServer({ proxy: allowedProxy(), port });
  await assert.rejects(other.listen(), (err: unknown) => err instanceof ApiSkillError
    && codeOf(err) === API_SKILL_ERRORS.RPC_TRANSPORT);
  await other.closeNow();
  await server.close();
});

test('RPC server close drains in-flight requests and closeNow cuts them off', async () => {
  let release!: () => void;
  let started = false;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const slow = createStaffProxy({
    policy: { authorize: () => ({ allowed: true, via: 'whitelist' }) },
    transport: {
      request: async () => {
        started = true;
        await blocked;
        return { status: 200, headers: {}, body: { ok: true } };
      },
    },
    credentials: { alice: fingerprintCredential('alice', 'good') },
  });
  const server = createStaffProxyRpcServer({ proxy: slow });
  const { host, port } = await server.listen();
  const client = createStaffProxyRpcClient({ host, port, requestTimeoutMs: 2000 });
  await client.open({ sessionId: 's1', principal: 'alice', token: 'good' });
  const pending = client.call({ sessionId: 's1', method: 'GET', url: 'https://api.example.com/x' });
  await waitUntil(() => started && server.connections() === 1, 'active call connection');
  const closing = server.close();
  release();
  const result = await pending;
  assert.equal(result.ok, true);
  await closing;
  assert.equal(server.address(), null);
  client.close();

  let release2!: () => void;
  let started2 = false;
  const blocked2 = new Promise<void>((resolve) => { release2 = resolve; });
  const slow2 = createStaffProxy({
    policy: { authorize: () => ({ allowed: true, via: 'whitelist' }) },
    transport: {
      request: async () => {
        started2 = true;
        await blocked2;
        return { status: 200, headers: {}, body: { ok: true } };
      },
    },
    credentials: { alice: fingerprintCredential('alice', 'good') },
  });
  const server2 = createStaffProxyRpcServer({ proxy: slow2 });
  const second = await server2.listen();
  const client2 = createStaffProxyRpcClient({ host: second.host, port: second.port, requestTimeoutMs: 2000 });
  await client2.open({ sessionId: 's2', principal: 'alice', token: 'good' });
  const inFlight = client2.call({ sessionId: 's2', method: 'GET', url: 'https://api.example.com/x' });
  await waitUntil(() => started2 && server2.connections() === 1, 'second active call');
  await server2.closeNow();
  await assert.rejects(inFlight, isCode(API_SKILL_ERRORS.RPC_TRANSPORT));
  release2();
  client2.close();

  let release3!: () => void;
  let started3 = false;
  const blocked3 = new Promise<void>((resolve) => { release3 = resolve; });
  const failing = createStaffProxy({
    policy: { authorize: () => ({ allowed: true, via: 'whitelist' }) },
    transport: {
      request: async () => {
        started3 = true;
        await blocked3;
        const err = new Error('upstream failed') as Error & { code?: string };
        err.code = API_SKILL_ERRORS.EGRESS_TRANSPORT;
        throw err;
      },
    },
    credentials: { alice: fingerprintCredential('alice', 'good') },
  });
  const server3 = createStaffProxyRpcServer({ proxy: failing });
  const third = await server3.listen();
  const client3 = createStaffProxyRpcClient({ host: third.host, port: third.port, requestTimeoutMs: 2000 });
  await client3.open({ sessionId: 's3', principal: 'alice', token: 'good' });
  const failedCall = client3.call({ sessionId: 's3', method: 'GET', url: 'https://api.example.com/x' });
  await waitUntil(() => started3 && server3.connections() === 1, 'failing active call');
  const closing3 = server3.close();
  release3();
  await assert.rejects(failedCall, isCode(API_SKILL_ERRORS.EGRESS_TRANSPORT));
  await closing3;
  client3.close();
});

test('RPC client times out requests, connect attempts and refused connections without leaking waiters', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const slow = createStaffProxy({
    policy: { authorize: () => ({ allowed: true, via: 'whitelist' }) },
    transport: {
      request: async () => {
        await blocked;
        return { status: 200, headers: {}, body: { ok: true } };
      },
    },
    credentials: { alice: fingerprintCredential('alice', 'good') },
  });
  const server = createStaffProxyRpcServer({ proxy: slow });
  const { host, port } = await server.listen();
  const client = createStaffProxyRpcClient({ host, port, requestTimeoutMs: 25, connectTimeoutMs: 500 });
  await client.open({ sessionId: 's1', principal: 'alice', token: 'good' });
  await assert.rejects(client.call({ sessionId: 's1', method: 'GET', url: 'https://api.example.com/slow' }),
    (err: unknown) => err instanceof ApiSkillError && codeOf(err) === API_SKILL_ERRORS.RPC_TRANSPORT
      && /timed out/.test((err as Error).message));
  await waitUntil(() => server.connections() === 0, 'timeout abort closes socket');
  release();
  client.close();
  await server.closeNow();

  const { Socket } = await import('node:net');
  const stalled = createStaffProxyRpcClient({
    host: '127.0.0.1', port: 1, connectTimeoutMs: 15, connect: () => new Socket(),
  });
  await assert.rejects(stalled.metrics(), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.RPC_TRANSPORT
    && /connection failed/.test((err as Error).message));
  stalled.close();

  const probe = await new Promise<number>((resolve) => {
    const temp = createTcpServer();
    temp.listen(0, '127.0.0.1', () => {
      const portNumber = (temp.address() as { port: number }).port;
      temp.close(() => resolve(portNumber));
    });
  });
  const refused = createStaffProxyRpcClient({ host: '127.0.0.1', port: probe, connectTimeoutMs: 500 });
  await assert.rejects(refused.metrics(), isCode(API_SKILL_ERRORS.RPC_TRANSPORT));
  refused.close();

  const throwingDial = createStaffProxyRpcClient({
    host: '127.0.0.1', port: 1, connect: () => { throw new Error('no dial'); },
  });
  await assert.rejects(throwingDial.metrics(), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.RPC_TRANSPORT
    && (err as ApiSkillError).details.cause === 'dial-error');
  throwingDial.close();

  let fake: Socket | null = null;
  const lateConnect = createStaffProxyRpcClient({
    host: '127.0.0.1', port: 1, connectTimeoutMs: 5, requestTimeoutMs: 1000,
    connect: () => { fake = new Socket(); return fake; },
  });
  await assert.rejects(lateConnect.metrics(), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.RPC_TRANSPORT
    && (err as ApiSkillError).details.cause === 'timeout');
  (fake as unknown as Socket).emit('connect');
  lateConnect.close();

  const requestBeforeConnect = createStaffProxyRpcClient({
    host: '127.0.0.1', port: 1, connectTimeoutMs: 30, requestTimeoutMs: 10,
    connect: () => new Socket(),
  });
  await assert.rejects(requestBeforeConnect.metrics(), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.RPC_TRANSPORT
    && /timed out/.test((err as Error).message));
  await new Promise<void>((resolve) => { setTimeout(resolve, 45); });
  requestBeforeConnect.close();
});

test('RPC client reconnects after a peer closes an idle socket', async () => {
  const seen: number[] = [];
  const server = await fakeRpcServer((socket, id, connection) => {
    seen.push(connection);
    socket.end(`${JSON.stringify({
      schema: STAFF_PROXY_RPC_SCHEMA, id, ok: true, result: { schema: 'operon.apiskill.staff-proxy.metrics/v1' },
    })}\n`);
  });
  const client = createStaffProxyRpcClient({ host: '127.0.0.1', port: server.port, requestTimeoutMs: 500 });
  try {
    const first = await client.metrics();
    assert.equal(first.schema, 'operon.apiskill.staff-proxy.metrics/v1');
    await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
    const second = await client.metrics();
    assert.equal(second.schema, 'operon.apiskill.staff-proxy.metrics/v1');
    assert.deepEqual(seen, [1, 2]);
  } finally {
    client.close();
    await server.close();
  }
});

test('RPC client rejects malformed responses and preserves typed remote errors', async () => {
  type Scenario = {
    write: (socket: Socket, id: number) => void;
    expect: (err: unknown) => boolean;
  };
  const scenarios: Scenario[] = [
    { write: (socket) => { socket.write('not-json\n'); }, expect: isCode(API_SKILL_ERRORS.RPC_PROTOCOL) },
    { write: (socket, id) => { socket.write(`${JSON.stringify({ schema: 'bad', id, ok: true, result: {} })}\n`); }, expect: isCode(API_SKILL_ERRORS.RPC_PROTOCOL) },
    { write: (socket) => { socket.write(`${JSON.stringify({ schema: STAFF_PROXY_RPC_SCHEMA, id: 999, ok: true, result: {} })}\n`); }, expect: isCode(API_SKILL_ERRORS.RPC_PROTOCOL) },
    { write: (socket, id) => { socket.write(`${JSON.stringify({ schema: STAFF_PROXY_RPC_SCHEMA, id, ok: 'yes', result: {} })}\n`); }, expect: isCode(API_SKILL_ERRORS.RPC_PROTOCOL) },
    { write: (socket, id) => { socket.write(`${JSON.stringify({ schema: STAFF_PROXY_RPC_SCHEMA, id, ok: false, error: { code: 5 } })}\n`); }, expect: isCode(API_SKILL_ERRORS.RPC_PROTOCOL) },
    { write: (socket, id) => { socket.write(`${JSON.stringify({ schema: STAFF_PROXY_RPC_SCHEMA, id, ok: false, error: 'boom' })}\n`); }, expect: isCode(API_SKILL_ERRORS.RPC_PROTOCOL) },
    { write: (socket, id) => { socket.write(`${JSON.stringify({ schema: STAFF_PROXY_RPC_SCHEMA, id: String(id), ok: true, result: {} })}\n`); }, expect: isCode(API_SKILL_ERRORS.RPC_PROTOCOL) },
    { write: (socket) => { socket.destroy(); }, expect: isCode(API_SKILL_ERRORS.RPC_TRANSPORT) },
  ];
  for (const scenario of scenarios) {
    const server = await fakeRpcServer((socket, id) => { scenario.write(socket, id); });
    const client = createStaffProxyRpcClient({ host: '127.0.0.1', port: server.port, requestTimeoutMs: 500 });
    try {
      await assert.rejects(client.metrics(), scenario.expect);
    } finally {
      client.close();
      await server.close();
    }
  }

  const proxyErrorServer = await fakeRpcServer((socket, id) => {
    socket.write(`${JSON.stringify({
      schema: STAFF_PROXY_RPC_SCHEMA, id, ok: false,
      error: { code: API_SKILL_ERRORS.PROXY_NO_SESSION, message: 'no session', details: { sessionId: 's1' } },
    })}\n`);
  });
  const proxyErrorClient = createStaffProxyRpcClient({
    host: '127.0.0.1', port: proxyErrorServer.port, requestTimeoutMs: 500,
  });
  try {
    await assert.rejects(proxyErrorClient.call({
      sessionId: 's1', method: 'GET', url: 'https://api.example.com/x',
    }), (err: unknown) => err instanceof ProxyError
      && codeOf(err) === API_SKILL_ERRORS.PROXY_NO_SESSION
      && (err as ProxyError).details.sessionId === 's1');
  } finally {
    proxyErrorClient.close();
    await proxyErrorServer.close();
  }

  const inputErrorServer = await fakeRpcServer((socket, id) => {
    socket.write(`${JSON.stringify({
      schema: STAFF_PROXY_RPC_SCHEMA, id, ok: false,
      error: { code: API_SKILL_ERRORS.INPUT, message: 'bad input' },
    })}\n`);
  });
  const inputErrorClient = createStaffProxyRpcClient({
    host: '127.0.0.1', port: inputErrorServer.port, requestTimeoutMs: 500,
  });
  try {
    await assert.rejects(inputErrorClient.open({ sessionId: '', principal: '', token: '' }),
      (err: unknown) => err instanceof ApiSkillError && !(err instanceof ProxyError)
        && codeOf(err) === API_SKILL_ERRORS.INPUT && Object.keys((err as ApiSkillError).details).length === 0);
  } finally {
    inputErrorClient.close();
    await inputErrorServer.close();
  }

  for (const payload of ['z'.repeat(120), `${'z'.repeat(120)}\n`]) {
    const hugeServer = await fakeRpcServer((socket) => { socket.write(payload); });
    const hugeClient = createStaffProxyRpcClient({
      host: '127.0.0.1', port: hugeServer.port, requestTimeoutMs: 500, maxResponseBytes: 32,
    });
    try {
      await assert.rejects(hugeClient.metrics(), (err: unknown) => codeOf(err) === API_SKILL_ERRORS.RPC_PROTOCOL
        && ((err as ApiSkillError).details.reason === 'response-too-large'));
    } finally {
      hugeClient.close();
      await hugeServer.close();
    }
  }
});

test('RPC server maps non-typed failures to an internal error and refuses non-JSON results', async () => {
  const base = allowedProxy();
  const stub = {
    open: () => { throw { code: 'E_REMOTE_CUSTOM', message: 7, details: 'bad' }; },
    submitCredential: base.submitCredential,
    call: async () => ({ cyclic: (() => { const loop: JsonRecord = {}; loop.self = loop; return loop; })() }),
    audit: () => { throw new Error('untyped boom'); },
    auditJsonl: () => '',
    credentialAudit: () => [],
    metrics: () => { throw 'not-an-error'; },
  };
  const server = createStaffProxyRpcServer({ proxy: stub });
  const { host, port } = await server.listen();
  const client = createStaffProxyRpcClient({ host, port, requestTimeoutMs: 500 });
  try {
    await assert.rejects(client.metrics(), isCode(API_SKILL_ERRORS.RPC_INTERNAL));
    await assert.rejects(client.audit(), isCode(API_SKILL_ERRORS.RPC_INTERNAL));
    await assert.rejects(client.call({ sessionId: 's1', method: 'GET', url: 'https://api.example.com/x' }),
      isCode(API_SKILL_ERRORS.RPC_INTERNAL));
    await assert.rejects(client.open({ sessionId: 's1', principal: 'alice', token: 'good' }),
      (err: unknown) => err instanceof ApiSkillError && codeOf(err) === 'E_REMOTE_CUSTOM'
        && (err as Error).message === ''
        && Object.keys((err as ApiSkillError).details).length === 0);
  } finally {
    client.close();
    await server.closeNow();
  }
});

test('RPC client rejects non-JSON-serializable requests and close rejects pending waiters', async () => {
  const server = createStaffProxyRpcServer({ proxy: allowedProxy() });
  const { host, port } = await server.listen();
  const client = createStaffProxyRpcClient({ host, port, requestTimeoutMs: 1000 });
  try {
    await assert.rejects(client.call({
      sessionId: 's1', method: 'POST', url: 'https://api.example.com/x', body: 1n as unknown as never,
    }), isCode(API_SKILL_ERRORS.INPUT));
  } finally {
    client.close();
    await server.closeNow();
  }

  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const slow = createStaffProxy({
    policy: { authorize: () => ({ allowed: true, via: 'whitelist' }) },
    transport: { request: async () => { await blocked; return { status: 200, headers: {}, body: {} }; } },
    credentials: { alice: fingerprintCredential('alice', 'good') },
  });
  const slowServer = createStaffProxyRpcServer({ proxy: slow });
  const second = await slowServer.listen();
  const waiting = createStaffProxyRpcClient({ host: second.host, port: second.port, requestTimeoutMs: 2000 });
  await waiting.open({ sessionId: 's1', principal: 'alice', token: 'good' });
  const pending = waiting.call({ sessionId: 's1', method: 'GET', url: 'https://api.example.com/slow' });
  await waitUntil(() => slowServer.connections() === 1, 'pending call');
  waiting.close();
  await assert.rejects(pending, isCode(API_SKILL_ERRORS.RPC_TRANSPORT));
  release();
  await slowServer.closeNow();
});

function withHttpServer(handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, body: string) => void): Promise<{ port: number; connections: () => number; hits: () => number; close(): Promise<void> }> {
  return new Promise((resolve) => {
    let connectionCount = 0;
    let hitCount = 0;
    const server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        hitCount += 1;
        handler(req, res, Buffer.concat(chunks).toString('utf8'));
      });
    });
    server.on('connection', () => { connectionCount += 1; });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as { port: number }).port,
        connections: () => connectionCount,
        hits: () => hitCount,
        close: () => new Promise<void>((done) => { server.close(() => done()); }),
      });
    });
  });
}

async function readReady(child: ChildProcess): Promise<{ rpc: { host: string; port: number }; hitl: string }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`child did not report ready: ${stderr}`));
    }, 10000);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`child exited ${code ?? 'null'} before ready: ${stderr}`));
    });
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      const newline = stdout.indexOf('\n');
      if (newline === -1) return;
      clearTimeout(timer);
      const line = stdout.slice(0, newline);
      try {
        const message = JSON.parse(line) as { ready: boolean; rpc?: { host: string; port: number }; hitl?: string; error?: string };
        if (message.ready !== true || message.rpc === undefined || message.hitl === undefined) {
          reject(new Error(`child failed to start: ${message.error ?? line}`));
          return;
        }
        resolve({ rpc: message.rpc, hitl: message.hitl });
      } catch (err) {
        reject(err as Error);
      }
    });
  });
}

test('SEPARATE staff-proxy OS process: credential HITL, evaluation egress and fail-closed audit', async () => {
  const received: JsonRecord[] = [];
  const allowed = await withHttpServer((req, res, body) => {
    if (body !== '') received.push(JSON.parse(body) as JsonRecord);
    res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ord-9', echoed: body === '' ? null : JSON.parse(body) as unknown }));
  });
  const forbidden = await withHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ leaked: true }));
  });
  const dir = mkdtempSync(join(tmpdir(), 'operon-staff-proxy-rpc-'));
  const configPath = join(dir, 'proxy-config.json');
  writeFileSync(configPath, JSON.stringify({
    whitelist: [{ host: 'allowed.api.test', port: allowed.port, methods: ['GET', 'POST'] }],
    dial: {
      'allowed.api.test': { host: '127.0.0.1', port: allowed.port },
      'denied.api.test': { host: '127.0.0.1', port: forbidden.port },
    },
    credentials: { alice: fingerprintCredential('alice', 'new-token') },
  }), 'utf8');
  const configText = readFileSync(configPath, 'utf8');
  assert.equal(configText.includes('new-token'), false);
  assert.equal(configText.includes('good-token'), false);

  const fixture = fileURLToPath(new URL('./fixtures/staff-proxy-process.mjs', import.meta.url));
  const child = spawn(process.execPath, [fixture, configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  let exit: Promise<number | null> | null = null;
  try {
    const ready = await readReady(child);
    exit = new Promise<number | null>((resolve) => { child.once('exit', (code) => resolve(code)); });
    const rpc: StaffProxyRpcClient = createStaffProxyRpcClient({
      host: ready.rpc.host, port: ready.rpc.port, requestTimeoutMs: 5000,
    });
    try {
      const attempts: OpenReply[] = [];
      for (let index = 0; index < 3; index += 1) {
        attempts.push(await rpc.open({ sessionId: 'eval-1', principal: 'alice', token: 'good-token' }) as OpenReply);
      }
      assert.deepEqual(attempts.map((entry) => entry.status), ['retry', 'retry', 'hitl']);
      assert.equal(attempts[2]!.code, API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL);
      const taskId = attempts[2]!.taskId;
      assert.equal(typeof taskId, 'string');
      const interruptId = attempts[2]!.interruptId;
      assert.equal(typeof interruptId, 'string');

      const taskResponse = await fetch(`${ready.hitl}/hitl/tasks/${taskId as string}`);
      assert.equal(taskResponse.status, 200);
      const taskText = await taskResponse.text();
      const task = (JSON.parse(taskText) as { task: HitlTaskReply }).task;
      assert.equal(task.id, taskId);
      assert.equal(task.kind, 'credential-reauth');
      assert.deepEqual(task.binding, { sessionId: 'eval-1', principal: 'alice', interruptId });
      assert.equal(taskText.includes('good-token'), false);
      assert.equal(taskText.includes('new-token'), false);
      assert.equal(taskText.includes('wrong-token'), false);

      const before = await rpc.credentialAudit();
      await assert.rejects(rpc.submitCredential({
        sessionId: 'eval-1', interruptId: interruptId as string, credential: 'new-token', by: 'human:alice',
      }), isCode(API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL));
      assert.equal((await rpc.credentialAudit()).length, before.length);

      const answered = await fetch(`${ready.hitl}/hitl/tasks/${taskId as string}/answers`, {
        method: 'POST',
        body: JSON.stringify({ answerId: 'a1', revision: 1, verdict: 'acknowledge', by: 'human:alice' }),
      });
      assert.equal(answered.status, 201);
      const submitted = await rpc.submitCredential({
        sessionId: 'eval-1', interruptId: interruptId as string, credential: 'new-token', by: 'human:alice',
      });
      assert.equal(submitted.ok, true);
      assert.equal(submitted.status, 'reset');
      assert.equal(submitted.fingerprint, fingerprintCredential('alice', 'new-token'));
      const reopened = await rpc.open({ sessionId: 'eval-1', principal: 'alice', token: 'new-token' }) as OpenReply;
      assert.equal(reopened.ok, true);

      const openapi = {
        openapi: '3.0.3',
        info: { title: 'Orders API' },
        servers: [{ url: 'https://sandbox.api.example.com' }],
        paths: {
          '/orders': {
            post: {
              operationId: 'createOrder',
              requestBody: { content: { 'application/json': { schema: { type: 'object' }, example: { item: 'x' } } } },
              responses: {
                201: {
                  description: 'created',
                  content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } }, example: { id: 'ord-1' } } },
                },
              },
            },
          },
          '/orders/{orderId}': {
            get: {
              operationId: 'getOrder',
              parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
              responses: {
                200: {
                  description: 'ok',
                  content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } }, example: { id: 'ord-1' } } },
                },
              },
            },
          },
        },
      };
      const catalog = ingestApiSkill({
        openapi: [openapi],
        overrides: { 'non-prod': `http://allowed.api.test:${allowed.port}`, prod: 'https://api.example.com' },
      });
      const deniedCatalog = ingestApiSkill({
        openapi: [openapi],
        overrides: { 'non-prod': `http://denied.api.test:${forbidden.port}`, prod: 'https://api.example.com' },
      });
      const skill = {
        schema: API_SKILL_SCHEMA,
        name: 'order-flow',
        version: '1.0.0',
        task: 'create then read',
        inputs: { item: 'widget' },
        steps: [
          {
            stepId: 'create',
            operationId: 'createOrder',
            method: 'POST',
            path: '/orders',
            inputs: { path: {}, query: {}, body: { item: '{{input.item}}', apiKey: '{{secrets.API_KEY}}' } },
            extract: { outputs: { id: 'body.id' } },
            successCriteria: [{ condition: 'status-in', status: [201] }],
            onSuccess: [],
            onFailure: [],
          },
          {
            stepId: 'read',
            operationId: 'getOrder',
            method: 'GET',
            path: '/orders/{orderId}',
            inputs: { path: { orderId: '{{steps.create.outputs.id}}' }, query: {}, body: {} },
            extract: { outputs: { id: 'body.id' } },
            successCriteria: [{ condition: 'status-in', status: [200] }],
            onSuccess: [],
            onFailure: [],
          },
        ],
      };
      const jobPath = join(dir, 'runner-job.json');
      writeFileSync(jobPath, JSON.stringify({
        rpc: ready.rpc,
        sessionId: 'eval-1',
        inputs: { item: 'widget' },
        secrets: { API_KEY: 's3cret-key' },
        allowed: { skill, catalog },
        denied: { skill, catalog: deniedCatalog },
      }), 'utf8');
      const runnerPath = fileURLToPath(new URL('./fixtures/staff-proxy-runner.mjs', import.meta.url));
      const runner = spawn(process.execPath, [runnerPath, jobPath], { stdio: ['ignore', 'pipe', 'pipe'] });
      let runnerOut = '';
      let runnerErr = '';
      runner.stdout.setEncoding('utf8');
      runner.stderr.setEncoding('utf8');
      runner.stdout.on('data', (chunk: string) => { runnerOut += chunk; });
      runner.stderr.on('data', (chunk: string) => { runnerErr += chunk; });
      const runnerCode = await new Promise<number | null>((resolve) => { runner.once('exit', (code) => resolve(code)); });
      assert.equal(runnerCode, 0, runnerErr);
      const result = JSON.parse(runnerOut) as {
        allowed: { pass: boolean; error: string | null; trace: Array<{ via: string | null; ok: boolean; error: string | null }>; outputs: JsonRecord; digest: string };
        denied: { pass: boolean; error: string | null; trace: Array<{ via: string | null; ok: boolean; error: string | null }> };
      };
      assert.equal(result.allowed.pass, true);
      assert.equal(result.allowed.error, null);
      assert.equal(result.allowed.trace.length, 2);
      for (const entry of result.allowed.trace) {
        assert.equal(entry.via, 'staff-proxy');
        assert.equal(entry.ok, true);
      }
      assert.equal(evaluationIsCurrent(result.allowed, skill, catalog), true);
      assert.equal(result.denied.pass, false);
      assert.equal(result.denied.error, API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED);
      assert.equal(result.denied.trace.length, 1);
      assert.equal(result.denied.trace[0]!.via, null);
      assert.equal(forbidden.connections(), 0);
      assert.equal(forbidden.hits(), 0);
      assert.equal(allowed.hits(), 2);
      assert.equal((received[0] as JsonRecord).apiKey, 's3cret-key');
      assert.equal(JSON.stringify(result.allowed).includes('s3cret-key'), false);

      await assert.rejects(rpc.call({
        sessionId: 'eval-1',
        method: 'GET',
        url: `http://denied.api.test:${forbidden.port}/leak?token=query-secret`,
        headers: { authorization: 'Bearer header-secret' },
        body: null,
      }), isCode(API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED));
      assert.equal(forbidden.connections(), 0);
      assert.equal(forbidden.hits(), 0);

      const audit = await rpc.audit();
      assert.deepEqual(audit.map((entry) => (entry as AuditReply).decision),
        ['allow', 'allow', 'deny', 'deny']);
      for (const deniedEntry of [audit[2] as AuditReply, audit[3] as AuditReply]) {
        assert.equal(deniedEntry.code, API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED);
        assert.equal(deniedEntry.host, 'denied.api.test');
        assert.equal(deniedEntry.via, null);
        assert.equal(deniedEntry.rule, null);
      }
      assert.equal((audit[3] as AuditReply).url.includes('query-secret'), false);
      const auditJsonl = await rpc.auditJsonl();
      assert.equal(auditJsonl.split('\n').length, 4);
      for (const secret of ['good-token', 'new-token', 's3cret-key', 'query-secret', 'header-secret']) {
        assert.equal(auditJsonl.includes(secret), false);
      }
      const credentialAudit = await rpc.credentialAudit();
      assert.deepEqual(credentialAudit.map((entry) => entry.verdict),
        ['retry', 'retry', 'hitl', 'reset', 'admitted']);
      for (const secret of ['good-token', 'new-token', 'wrong-token']) {
        assert.equal(JSON.stringify(credentialAudit).includes(secret), false);
      }
      const metrics = await rpc.metrics();
      assert.equal(metrics.denied, 2);
      assert.equal(metrics.calls, 2);
      assert.equal(metrics.attempts, 2);
    } finally {
      rpc.close();
    }
  } finally {
    child.kill('SIGTERM');
    if (exit !== null) await exit;
    await allowed.close();
    await forbidden.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RPC allows a hub-backed credential-reauth acknowledgement in the same proxy process', async () => {
  const hub = createHitlHub({ now: () => 1000 });
  const hitl = createHitlHttpServer({ hub });
  const hitlUrl = (await hitl.listen()).url;
  const proxy = createStaffProxy({
    policy: { authorize: () => ({ allowed: false, via: 'deny' }) },
    transport,
    credentials: { alice: fingerprintCredential('alice', 'good') },
    hub,
    now: () => 1000,
  });
  const server = createStaffProxyRpcServer({ proxy });
  const { host, port } = await server.listen();
  const client = createStaffProxyRpcClient({ host, port, requestTimeoutMs: 2000 });
  try {
    let taskId: string | undefined;
    let interruptId: string | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const outcome = await client.open({
        sessionId: 'rpc-hitl', principal: 'alice', token: 'bad',
      }) as OpenReply;
      taskId = outcome.taskId;
      interruptId = outcome.interruptId;
    }
    assert.equal(typeof taskId, 'string');
    await assert.rejects(client.submitCredential({
      sessionId: 'rpc-hitl', interruptId: interruptId as string, credential: 'good', by: 'human:alice',
    }), isCode(API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL));
    const posted = await fetch(`${hitlUrl}/hitl/tasks/${taskId as string}/answers`, {
      method: 'POST',
      body: JSON.stringify({ answerId: 'rpc-1', revision: 1, verdict: 'acknowledge', by: 'human:alice' }),
    });
    assert.equal(posted.status, 201);
    const reset = await client.submitCredential({
      sessionId: 'rpc-hitl', interruptId: interruptId as string, credential: 'good', by: 'human:alice',
    });
    assert.equal(reset.ok, true);
    const admitted = await client.open({
      sessionId: 'rpc-hitl', principal: 'alice', token: 'good',
    }) as OpenReply;
    assert.equal(admitted.ok, true);
  } finally {
    client.close();
    await server.closeNow();
    await hitl.closeNow();
  }
});
