import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ViewRegistry, LinkageBus, Gateway, STREAM_ERRORS, DELEGATE_ERRORS,
  createGatewayServer,
} from '../../dist/gateway/index.js';
import type { AgentDelegateRequest, GatewayResponse } from '../../dist/gateway/index.js';

const TLS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tls');
const pem = (name: string) => readFileSync(join(TLS_DIR, name), 'utf8');
const SERVER_TLS = Object.freeze({ key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') });
const CLIENT_TLS = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });

const isCode = (code: string) => (err: unknown): boolean => Boolean(err) && (err as { code?: string }).code === code;

const OP_ID = 'a'.repeat(64);
const request = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  opId: OP_ID,
  runId: 'run-1',
  pc: 1,
  step: { pc: 1, id: 's1', kind: 'call', tool: 'lookup' },
  effect: { type: 'tool', tool: 'lookup', args: {} },
  ...overrides,
});

function makeGateway(agentDelegate?: unknown, sessions?: unknown) {
  const views = new ViewRegistry();
  views.register({ viewId: 'run.account', project: () => ({ ok: true }) });
  const gateway = new Gateway({
    views,
    bus: new LinkageBus({ capacity: 8 }),
    ...(agentDelegate === undefined ? {} : { agentDelegate }),
    ...(sessions === undefined ? {} : { sessions }),
  });
  gateway.openSession('s1');
  return gateway;
}

const call = (gateway: Gateway, body: unknown, headers: Record<string, string | undefined> = { 'x-operon-session': 's1' }) =>
  gateway.handleAsync({ method: 'POST', path: '/gateway/agent/delegate', headers, body });

test('the delegate port is validated at construction', () => {
  for (const bad of ['x', 5, [], {}, { delegate: 'no' }, { delegate: null }]) {
    assert.throws(() => makeGateway(bad), isCode(STREAM_ERRORS.CONFIG));
  }
  const port = { delegate: () => ({ ok: true }) };
  assert.equal(makeGateway(port).enabled, true);
});

test('the delegate route refuses before the port on protocol and envelope errors', async () => {
  let calls = 0;
  const port = { delegate: () => { calls += 1; return { ok: true }; } };
  const gateway = makeGateway(port);

  const disabled = new Gateway({
    views: new ViewRegistry(), bus: new LinkageBus({ capacity: 8 }),
    capabilities: { agent: true, sandbox: true, skills: true, gateway: false },
    agentDelegate: port,
  });
  assert.equal((await call(disabled, request())).body.code, STREAM_ERRORS.DISABLED);

  assert.equal((await gateway.handleAsync({ method: 'GET', path: '/gateway/agent/delegate', headers: { 'x-operon-session': 's1' } })).status, 404);
  assert.equal((await gateway.handleAsync({ method: 'POST', path: '/gateway/agent/delegate', headers: { 'x-operon-session': 's1' } })).status, 400);

  const token = await call(gateway, request(), { authorization: 'Bearer x', 'x-operon-session': 's1' });
  assert.equal(token.status, 401);
  assert.equal(token.body.code, STREAM_ERRORS.TOKEN);
  assert.equal((await call(gateway, request(), {})).body.code, STREAM_ERRORS.SESSION);
  assert.equal((await call(gateway, request(), { 'x-operon-session': 'missing' })).body.code, STREAM_ERRORS.SESSION_UNKNOWN);

  const unwired = await call(makeGateway(), request());
  assert.equal(unwired.status, 501);
  assert.equal(unwired.body.code, DELEGATE_ERRORS.UNWIRED);

  const sync = gateway.handle({
    method: 'POST', path: '/gateway/agent/delegate', headers: { 'x-operon-session': 's1' }, body: request(),
  });
  assert.equal(sync.status, 501);
  assert.equal(sync.body.code, DELEGATE_ERRORS.UNWIRED);

  const malformed: unknown[] = [
    null, 'x', 7, [],
    { ...request(), extra: true },
    { ...request(), opId: 'short' },
    { ...request(), opId: 'A'.repeat(64) },
    { ...request(), opId: `${'a'.repeat(63)}g` },
    { ...request(), runId: '' },
    { ...request(), runId: '   ' },
    { ...request(), pc: -1 },
    { ...request(), pc: 1.5 },
    { ...request(), pc: '1' },
    { ...request(), step: [] },
    { ...request(), effect: null },
  ];
  for (const body of malformed) {
    const response = await call(gateway, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.body.code, DELEGATE_ERRORS.INPUT);
  }
  assert.equal(calls, 0, 'refusals must happen before the delegate port is touched');

  const revoked = makeGateway(port, { get: () => null });
  revoked.openSession('s1');
  const gone = await call(revoked, request());
  assert.equal(gone.status, 404);
  assert.equal(gone.body.code, STREAM_ERRORS.SESSION_UNKNOWN);
});

test('the delegate port failure and malformed envelopes fail closed while refusals stay 200', async () => {
  const seen: Array<[AgentDelegateRequest, string]> = [];
  const port = {
    delegate: (req: AgentDelegateRequest, session: string) => {
      seen.push([req, session]);
      if (req.runId === 'throw') throw new Error('boom');
      if (req.runId === 'bad') return 'nope';
      if (req.runId === 'refuse-empty') return { ok: false, code: ' ' };
      if (req.runId === 'refuse') return { ok: false, code: 'E_REMOTE_DENIED' };
      return { ok: true, value: { sum: 3 }, authority: { position: 4, digest: 'srv-4' } };
    },
  };
  const gateway = makeGateway(port);

  assert.deepEqual((await call(gateway, request())).body, {
    ok: true, value: { sum: 3 }, authority: { position: 4, digest: 'srv-4' },
  });
  assert.deepEqual(seen[0], [request(), 's1']);

  const refused = await call(gateway, request({ runId: 'refuse' }));
  assert.equal(refused.status, 200);
  assert.deepEqual(refused.body, { ok: false, code: 'E_REMOTE_DENIED' });

  for (const [runId, expected] of [['throw', DELEGATE_ERRORS.FAILED], ['bad', DELEGATE_ERRORS.FAILED], ['refuse-empty', DELEGATE_ERRORS.FAILED]] as const) {
    const response = await call(gateway, request({ runId }));
    assert.equal(response.status, 502);
    assert.equal(response.body.code, expected);
  }
});

interface HttpsEnvelope {
  status: number | undefined;
  body: string;
}

function httpsCall(url: string, body: unknown, tls: { key: string; cert: string; ca: string } | null): Promise<HttpsEnvelope> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-operon-session': 's1',
        'content-length': Buffer.byteLength(payload),
      },
      ...(tls === null ? {} : tls),
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('the delegate route crosses a real mutual-TLS gateway socket and returns the host receipt', { timeout: 20000 }, async () => {
  const received: AgentDelegateRequest[] = [];
  const gateway = makeGateway({
    delegate: (req: AgentDelegateRequest) => {
      received.push(req);
      return { ok: true, value: { answer: 42 }, authority: { position: 9, digest: 'srv-9' } };
    },
  });
  const server = createGatewayServer({ gateway, host: '127.0.0.1', port: 0, tls: SERVER_TLS });
  const address = await server.listen();
  try {
    const response = await httpsCall(`${address.url}/gateway/agent/delegate`, request(), CLIENT_TLS);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), {
      ok: true, value: { answer: 42 }, authority: { position: 9, digest: 'srv-9' },
    });
    assert.deepEqual(received, [request()]);

    await assert.rejects(httpsCall(`${address.url}/gateway/agent/delegate`, request(), null));
  } finally {
    await server.closeNow();
  }
});

test('synchronous handlers still work behind the async gateway adapter', async () => {
  const gateway = makeGateway({ delegate: () => ({ ok: true }) });
  const server = createGatewayServer({
    gateway: { handle: (input?: Parameters<Gateway['handle']>[0]): GatewayResponse => gateway.handle(input) },
    host: '127.0.0.1', port: 0,
  });
  const address = await server.listen();
  try {
    const response = await fetch(`${address.url}/gateway/stream`, { headers: { 'x-operon-session': 's1' } });
    assert.equal(response.status, 200);
  } finally {
    await server.closeNow();
  }
});
