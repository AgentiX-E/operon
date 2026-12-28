import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { agent as __agent } from '@agentix-e/operon-runtime';
type AgentHostDelegateRequest = __agent.AgentHostDelegateRequest;
type CompiledProgram = __agent.CompiledProgram;
import { BROWSER_ERRORS } from '@agentix-e/operon-specs';
import {
  BrowserError, createGatewayDelegateTransport, createBrowserAgentRuntime,
} from '../dist/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectConfig = (fn: () => unknown): void => {
  assert.throws(fn, (error) => error instanceof BrowserError && codeOf(error) === BROWSER_ERRORS.AGENT_CONFIG);
};
const request: AgentHostDelegateRequest = {
  opId: 'op-1', runId: 'run-1', pc: 2,
  step: { pc: 2, id: 's2', kind: 'call', tool: 'lookup' },
  effect: { type: 'tool', tool: 'lookup', args: {} },
};

test('createGatewayDelegateTransport validates its configuration', () => {
  for (const bad of [null, 'x', 7, []]) expectConfig(() => createGatewayDelegateTransport(bad));
  expectConfig(() => createGatewayDelegateTransport({ endpoint: 'http://127.0.0.1:1/x', session: 's', extra: 1 }));
  expectConfig(() => createGatewayDelegateTransport({ session: 's' }));
  expectConfig(() => createGatewayDelegateTransport({ endpoint: '  ', session: 's' }));
  expectConfig(() => createGatewayDelegateTransport({ endpoint: 'http://127.0.0.1:1/x' }));
  expectConfig(() => createGatewayDelegateTransport({ endpoint: 'http://127.0.0.1:1/x', session: '   ' }));
  expectConfig(() => createGatewayDelegateTransport({ endpoint: 'http://127.0.0.1:1/x', session: 's', fetch: 7 }));
});

test('transport posts the session header and fails closed on bad responses', async () => {
  let output: unknown;
  let init: { method: string; headers: Record<string, string>; body: string } | undefined;
  const respond = (outcome: unknown) => createGatewayDelegateTransport({
    endpoint: 'https://gateway.test/delegate',
    session: 'sess-abc',
    fetch: (url: string, options: { method: string; headers: Record<string, string>; body: string }) => {
      assert.equal(url, 'https://gateway.test/delegate');
      init = options;
      return Promise.resolve(
        outcome as { readonly ok: boolean; json(): Promise<unknown> },
      );
    },
  });
  output = await respond({ ok: true, json: () => Promise.resolve({ ok: true, value: { sum: 3 } }) })(request);
  assert.deepEqual(output, { ok: true, value: { sum: 3 } });
  assert.equal(init?.method, 'POST');
  assert.equal(init?.headers['x-operon-session'], 'sess-abc');
  assert.equal(init?.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(init?.body ?? '{}'), request);

  const failures: Array<() => Promise<unknown>> = [
    () => Promise.reject(new Error('connection refused')),
    () => Promise.resolve({ ok: false, json: () => Promise.resolve({ ok: true }) }),
    () => Promise.resolve({ ok: true, json: () => Promise.reject(new Error('bad json')) }),
    () => Promise.resolve({ ok: true, json: () => Promise.resolve(null) }),
    () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: 'yes' }) }),
  ];
  for (const makeResponse of failures) {
    const transport = createGatewayDelegateTransport({
      endpoint: 'https://gateway.test/delegate',
      session: 'sess-abc',
      fetch: () => makeResponse() as Promise<{ readonly ok: boolean; json(): Promise<unknown> }>,
    });
    assert.deepEqual(await transport(request), { ok: false, code: BROWSER_ERRORS.AGENT_TRANSPORT });
  }
});

test('a browser runtime delegates through a real gateway HTTP server and adopts its authority', { timeout: 20000 }, async () => {
  const received: Array<{ url: string | undefined; session: string | undefined; body: Record<string, unknown> }> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      received.push({ url: req.url, session: req.headers['x-operon-session'] as string | undefined, body });
      if (req.url === '/delegate/ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, value: { sum: 3 }, authority: { position: 4, digest: 'srv-4' } }));
      } else if (req.url === '/delegate/reject') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'E_REMOTE_DENIED' }));
      } else if (req.url === '/delegate/fail') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('boom');
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('not json');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const program: CompiledProgram = {
    dsl: 'delegate', digest: 'delegate-1',
    instructions: [{ pc: 0, id: 's0', kind: 'call', tool: 'add', args: { a: 1, b: 2 } }],
  };
  const run = async (endpoint: string) => createBrowserAgentRuntime({
    runId: 'run-http', program, transport: { endpoint, session: 'sess-http' },
  }).run();
  try {
    const ok = await run(`${base}/delegate/ok`);
    assert.equal(ok.ok, true);
    assert.equal(ok.status, 'completed');
    assert.deepEqual(ok.trace[0]!.value, { sum: 3 });
    assert.deepEqual(ok.journal, { position: 4, digest: 'srv-4' });
    assert.equal(received.length, 1);
    assert.equal(received[0]!.session, 'sess-http');
    assert.equal(received[0]!.body.runId, 'run-http');
    assert.equal(received[0]!.body.pc, 0);
    assert.equal(typeof received[0]!.body.opId, 'string');
    assert.deepEqual(received[0]!.body.effect, { type: 'tool', tool: 'add', args: { a: 1, b: 2 } });

    const rejected = await run(`${base}/delegate/reject`);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'E_REMOTE_DENIED');
    const http500 = await run(`${base}/delegate/fail`);
    assert.equal(http500.ok, false);
    assert.equal(http500.code, BROWSER_ERRORS.AGENT_TRANSPORT);
    const garbage = await run(`${base}/delegate/garbage`);
    assert.equal(garbage.ok, false);
    assert.equal(garbage.code, BROWSER_ERRORS.AGENT_TRANSPORT);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const closed = await run(`${base}/delegate/ok`);
  assert.equal(closed.ok, false);
  assert.equal(closed.code, BROWSER_ERRORS.AGENT_TRANSPORT);
});
