import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRemoteAgentDelegate, REMOTE_DELEGATE_DEFAULTS, DELEGATE_ERRORS, STREAM_ERRORS,
} from '../../dist/gateway/index.js';
import type { AgentDelegateRequest } from '../../dist/gateway/index.js';

const TLS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tls');
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');
const SERVER_TLS = Object.freeze({ key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') });
const CLIENT_TLS = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null | undefined)?.code;
const OP = 'f'.repeat(64);
const request = (overrides: Partial<AgentDelegateRequest> = {}): AgentDelegateRequest => ({
  opId: OP,
  runId: 'run-1',
  pc: 0,
  step: { pc: 0, id: 's0', kind: 'call', tool: 'echo' },
  effect: { type: 'tool', tool: 'echo', args: {} },
  ...overrides,
});

interface Handler {
  (req: IncomingMessage, res: ServerResponse, body: string): void;
}

async function serve(handler: Handler, secure = false): Promise<{ url: string; close: () => Promise<void> }> {
  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  };
  const server = secure
    ? https.createServer({ ...SERVER_TLS, requestCert: true, rejectUnauthorized: true }, listener)
    : http.createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `${secure ? 'https' : 'http'}://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

const json = (res: ServerResponse, status: number, payload: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
};

test('createRemoteAgentDelegate validates its options', () => {
  assert.deepEqual(REMOTE_DELEGATE_DEFAULTS, { timeoutMs: 30000, maxResponseBytes: 1048576 });
  const config = (error: unknown): boolean => codeOf(error) === STREAM_ERRORS.CONFIG;
  for (const bad of [null, 'x', 7, [], {}]) {
    assert.throws(() => createRemoteAgentDelegate(bad as never), config);
  }
  for (const endpoint of ['', '   ', 'not a url', 'ftp://host/x', 'http://user:pass@host/x', 'http://user@host/x', 7]) {
    assert.throws(() => createRemoteAgentDelegate({ endpoint } as never), config);
  }
  assert.throws(() => createRemoteAgentDelegate({ endpoint: 'https://host/x', tls: 'no' } as never), config);
  assert.throws(() => createRemoteAgentDelegate({ endpoint: 'https://host/x', tls: { key: '', cert: 'c' } } as never), config);
  assert.throws(() => createRemoteAgentDelegate({ endpoint: 'https://host/x', tls: { key: 'k', cert: ' ' } } as never), config);
  assert.throws(() => createRemoteAgentDelegate({ endpoint: 'https://host/x', tls: { key: 'k', cert: 'c', ca: 7 } } as never), config);
  assert.throws(() => createRemoteAgentDelegate({ endpoint: 'http://host/x', tls: CLIENT_TLS }), config);
  for (const timeoutMs of [0, -1, 1.5, '10']) {
    assert.throws(() => createRemoteAgentDelegate({ endpoint: 'http://host/x', timeoutMs } as never), config);
  }
  for (const maxResponseBytes of [0, -1, 1.5, '10']) {
    assert.throws(() => createRemoteAgentDelegate({ endpoint: 'http://host/x', maxResponseBytes } as never), config);
  }
  assert.throws(() => createRemoteAgentDelegate({ endpoint: 'http://host/x', headers: 'no' } as never), config);
  assert.throws(() => createRemoteAgentDelegate({ endpoint: 'http://host/x', headers: { a: 1 } } as never), config);
  assert.throws(() => createRemoteAgentDelegate({ endpoint: 'http://host/x', headers: [] } as never), config);
  assert.throws(() => createRemoteAgentDelegate({ endpoint: 'http://host/x', interpret: 'no' } as never), config);
  assert.equal(typeof createRemoteAgentDelegate({ endpoint: 'http://host/x' }).delegate, 'function');
  assert.equal(
    typeof createRemoteAgentDelegate({ endpoint: 'https://host/x', tls: CLIENT_TLS }).delegate,
    'function',
  );
});

test('the remote delegate refuses malformed requests and sessions without a round trip', async () => {
  let hits = 0;
  const server = await serve((_req, res) => { hits += 1; json(res, 200, { ok: true, authority: { position: 1, digest: 'd' } }); });
  try {
    const port = createRemoteAgentDelegate({ endpoint: `${server.url}/node/agent/delegate` });
    assert.deepEqual(await port.delegate(null as never, 's'), { ok: false, code: DELEGATE_ERRORS.INPUT });
    assert.deepEqual(await port.delegate(request(), ''), { ok: false, code: DELEGATE_ERRORS.INPUT });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.deepEqual(await port.delegate(cyclic as never, 's'), { ok: false, code: DELEGATE_ERRORS.INPUT });
    assert.equal(hits, 0);
  } finally {
    await server.close();
  }
});

test('the remote delegate forwards the closed envelope with the session header and returns the receipt', async () => {
  const received: Array<{ method: string; session: string | undefined; type: string | undefined; body: unknown }> = [];
  const server = await serve((req, res, body) => {
    received.push({
      method: req.method as string,
      session: req.headers['x-operon-session'] as string | undefined,
      type: req.headers['content-type'] as string | undefined,
      body: JSON.parse(body),
    });
    json(res, 200, { ok: true, value: { sum: 3 }, authority: { position: 4, digest: 'srv-4' } });
  });
  try {
    const port = createRemoteAgentDelegate({ endpoint: `${server.url}/node/agent/delegate` });
    const result = await port.delegate(request(), 'sess-1');
    assert.deepEqual(result, { ok: true, value: { sum: 3 }, authority: { position: 4, digest: 'srv-4' } });
    assert.deepEqual(received, [{
      method: 'POST', session: 'sess-1', type: 'application/json', body: request(),
    }]);
  } finally {
    await server.close();
  }
});

test('the remote delegate keeps named refusal codes and maps every other failure', async () => {
  const server = await serve((_req, res, body) => {
    const parsed = JSON.parse(body) as AgentDelegateRequest;
    switch (parsed.runId) {
      case 'refuse-200': json(res, 200, { ok: false, code: 'E_REMOTE_DENIED' }); return;
      case 'refuse-empty': json(res, 200, { ok: false, code: ' ' }); return;
      case 'bad-success': json(res, 200, { ok: true, value: 1 }); return;
      case 'bad-authority': json(res, 200, { ok: true, value: 1, authority: { position: -1, digest: 'd' } }); return;
      case 'bad-digest': json(res, 200, { ok: true, value: 1, authority: { position: 1, digest: '' } }); return;
      case 'bad-shape': json(res, 200, { ok: 'yes' }); return;
      case 'not-json': res.writeHead(200, { 'content-type': 'application/json' }); res.end('<html>'); return;
      case 'status-code': json(res, 501, { ok: false, code: 'E_NODE_DELEGATE_UNWIRED' }); return;
      case 'status-no-code': json(res, 503, { error: 'busy' }); return;
      case 'status-text': res.writeHead(502); res.end('bad gateway'); return;
      default: json(res, 200, { ok: true, value: null, authority: { position: 4, digest: 'srv-4' } }); return;
    }
  });
  try {
    const port = createRemoteAgentDelegate({ endpoint: `${server.url}/node/agent/delegate`, timeoutMs: 2000 });
    assert.deepEqual(await port.delegate(request({ runId: 'refuse-200' }), 's'), { ok: false, code: 'E_REMOTE_DENIED' });
    assert.deepEqual(await port.delegate(request({ runId: 'refuse-empty' }), 's'), { ok: false, code: DELEGATE_ERRORS.FAILED });
    for (const runId of ['bad-success', 'bad-authority', 'bad-digest', 'bad-shape']) {
      assert.deepEqual(await port.delegate(request({ runId }), 's'), { ok: false, code: DELEGATE_ERRORS.FAILED }, runId);
    }
    assert.deepEqual(await port.delegate(request({ runId: 'not-json' }), 's'), { ok: false, code: DELEGATE_ERRORS.TRANSPORT });
    assert.deepEqual(await port.delegate(request({ runId: 'status-code' }), 's'), { ok: false, code: 'E_NODE_DELEGATE_UNWIRED' });
    for (const runId of ['status-no-code', 'status-text']) {
      assert.deepEqual(await port.delegate(request({ runId }), 's'), { ok: false, code: DELEGATE_ERRORS.TRANSPORT }, runId);
    }
    assert.deepEqual(await port.delegate(request({ runId: 'fine' }), 's'), {
      ok: true, value: null, authority: { position: 4, digest: 'srv-4' },
    });
  } finally {
    await server.close();
  }
});

test('a success envelope without a value normalizes the value to null', async () => {
  const server = await serve((_req, res) => json(res, 200, { ok: true, authority: { position: 2, digest: 'd2' } }));
  try {
    const port = createRemoteAgentDelegate({ endpoint: `${server.url}/node/agent/delegate` });
    assert.deepEqual(await port.delegate(request(), 's'), {
      ok: true, value: null, authority: { position: 2, digest: 'd2' },
    });
  } finally {
    await server.close();
  }
});

test('the remote delegate maps oversize responses, timeouts and connection failures to a transport error', async () => {
  const noisy = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, value: 'x'.repeat(4096), authority: { position: 1, digest: 'd' } }));
  });
  try {
    const port = createRemoteAgentDelegate({ endpoint: `${noisy.url}/node/agent/delegate`, maxResponseBytes: 128 });
    assert.deepEqual(await port.delegate(request(), 's'), { ok: false, code: DELEGATE_ERRORS.TRANSPORT });
  } finally {
    await noisy.close();
  }

  const aborted = await serve((_req, res) => {
    // Declared length more than the bytes sent: the stream aborts mid-body.
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
    res.write('{"ok":true,');
    res.destroy();
  });
  try {
    const port = createRemoteAgentDelegate({ endpoint: `${aborted.url}/node/agent/delegate`, timeoutMs: 2000 });
    assert.deepEqual(await port.delegate(request(), 's'), { ok: false, code: DELEGATE_ERRORS.TRANSPORT });
  } finally {
    await aborted.close();
  }

  const hanging = await serve(() => { /* never answers */ });
  try {
    const port = createRemoteAgentDelegate({ endpoint: `${hanging.url}/node/agent/delegate`, timeoutMs: 60 });
    assert.deepEqual(await port.delegate(request(), 's'), { ok: false, code: DELEGATE_ERRORS.TRANSPORT });
  } finally {
    await hanging.close();
  }

  const closed = await serve((_req, res) => json(res, 200, {}));
  const deadUrl = closed.url;
  await closed.close();
  const port = createRemoteAgentDelegate({ endpoint: `${deadUrl}/node/agent/delegate`, timeoutMs: 2000 });
  assert.deepEqual(await port.delegate(request(), 's'), { ok: false, code: DELEGATE_ERRORS.TRANSPORT });
});

test('the remote delegate authenticates with client certificates over mutual TLS', async () => {
  let sessions: Array<string | undefined> = [];
  const server = await serve((req, res, body) => {
    sessions.push(req.headers['x-operon-session'] as string | undefined);
    json(res, 200, {
      ok: true, value: { echoed: (JSON.parse(body) as AgentDelegateRequest).runId },
      authority: { position: 2, digest: 'tls-2' },
    });
  }, true);
  try {
    const endpoint = `${server.url}/node/agent/delegate`;
    const port = createRemoteAgentDelegate({ endpoint, tls: CLIENT_TLS });
    assert.deepEqual(await port.delegate(request({ runId: 'over-tls' }), 'sess-tls'), {
      ok: true, value: { echoed: 'over-tls' }, authority: { position: 2, digest: 'tls-2' },
    });
    assert.deepEqual(sessions, ['sess-tls']);

    const anonymous = createRemoteAgentDelegate({ endpoint });
    assert.deepEqual(await anonymous.delegate(request(), 's'), { ok: false, code: DELEGATE_ERRORS.TRANSPORT });

    // Explicit null ca keeps default trust; the self-signed fixture is refused.
    const defaultTrust = createRemoteAgentDelegate({
      endpoint, tls: { key: CLIENT_TLS.key, cert: CLIENT_TLS.cert, ca: null }, timeoutMs: 2000,
    });
    assert.deepEqual(await defaultTrust.delegate(request(), 's'), { ok: false, code: DELEGATE_ERRORS.TRANSPORT });
  } finally {
    await server.close();
  }
});

test('static headers and a response interpreter adapt the client to an enveloped host', async () => {
  const seen: Array<{ auth: string | undefined; session: string | undefined; type: string | undefined }> = [];
  const server = await serve((req, res) => {
    seen.push({
      auth: req.headers.authorization as string | undefined,
      session: req.headers['x-operon-session'] as string | undefined,
      type: req.headers['content-type'] as string | undefined,
    });
    // A cluster-style envelope around the delegate receipt.
    json(res, 200, {
      results: [{ ok: true, value: { wrapped: true }, authority: { position: 7, digest: 'd7' } }],
      applied: 7, degraded: false, checks: {}, explain: {},
    });
  });
  try {
    const port = createRemoteAgentDelegate({
      endpoint: `${server.url}/agents/agent-1/delegate`,
      headers: { authorization: 'Bearer svc-token', 'x-operon-session': 'spoofed', 'content-type': 'text/plain' },
      interpret: (body) => (body as { results: unknown[] }).results[0],
    });
    assert.deepEqual(await port.delegate(request(), 'real-session'), {
      ok: true, value: { wrapped: true }, authority: { position: 7, digest: 'd7' },
    });
    assert.deepEqual(seen, [{ auth: 'Bearer svc-token', session: 'real-session', type: 'application/json' }]);

    const raw = createRemoteAgentDelegate({ endpoint: `${server.url}/agents/agent-1/delegate` });
    assert.deepEqual(await raw.delegate(request(), 's'), { ok: false, code: DELEGATE_ERRORS.FAILED });
  } finally {
    await server.close();
  }
});
