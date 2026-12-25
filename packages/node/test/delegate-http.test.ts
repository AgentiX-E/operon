import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createNodeAgentDelegate, createNodeServer, createNodeStorage, NODE_ERRORS,
} from '../dist/index.js';
import type { NodeAgentDelegate } from '../dist/index.js';

const TLS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'tls');
const pem = (name: string): string => readFileSync(join(TLS_DIR, name), 'utf8');
const SERVER_TLS = Object.freeze({ key: pem('server.key'), cert: pem('server.pem'), ca: pem('ca.pem') });
const CLIENT_TLS = Object.freeze({ key: pem('client.key'), cert: pem('client.pem'), ca: pem('ca.pem') });

const tmpJournal = (): string => join(mkdtempSync(join(tmpdir(), 'operon-delegate-http-')), 'journal.json');

interface Reply {
  status: number | undefined;
  text: string;
  json: () => Record<string, unknown>;
}

function call(
  url: string, method: string, body: string | null, headers: Record<string, string> = {},
  tls: { key: string; cert: string; ca: string } | null = null,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const chunks: Buffer[] = [];
    const options: http.RequestOptions = {
      method,
      headers: { ...(body === null ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(tls === null ? {} : tls),
    };
    const onResponse = (res: IncomingMessage): void => {
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, text, json: () => JSON.parse(text) as Record<string, unknown> });
      });
    };
    const req = target.protocol === 'https:'
      ? https.request(target, options, onResponse)
      : http.request(target, options, onResponse);
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

const OP = 'd'.repeat(64);
const envelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  opId: OP,
  runId: 'run-http',
  pc: 0,
  step: { pc: 0, id: 's0', kind: 'call', tool: 'echo' },
  effect: { type: 'tool', tool: 'echo', args: {} },
  ...overrides,
});

async function start(options: { tls?: unknown; agentDelegate?: unknown } = {}) {
  const storage = createNodeStorage({ file: tmpJournal() });
  const server = createNodeServer({ storage, ...options } as Parameters<typeof createNodeServer>[0]);
  const address = await server.listen();
  return { server, address, storage };
}

test('the node server validates its delegate port and refuses an unwired route', async () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  for (const bad of ['x', 5, [], {}, { delegate: 'no' }]) {
    assert.throws(() => createNodeServer({ storage, agentDelegate: bad }), (error) =>
      (error as { code?: string }).code === NODE_ERRORS.CONFIG);
  }
  const { server, address } = await start();
  try {
    const unwired = await call(`${address.url}/node/agent/delegate`, 'POST', JSON.stringify(envelope()), {
      'x-operon-session': 's1',
    });
    assert.equal(unwired.status, 501);
    assert.equal(unwired.json().code, NODE_ERRORS.DELEGATE_UNWIRED);
    const wrongMethod = await call(`${address.url}/node/agent/delegate`, 'GET', null, { 'x-operon-session': 's1' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.json().code, NODE_ERRORS.METHOD_NOT_ALLOWED);
  } finally {
    await server.closeNow();
  }
});

test('the node delegate route refuses malformed envelopes and missing sessions before the port', async () => {
  let calls = 0;
  const port: NodeAgentDelegate = {
    delegate: () => { calls += 1; return { ok: true, value: null, authority: { position: 1, digest: 'x' } }; },
  };
  const { server, address } = await start({ agentDelegate: port });
  try {
    const url = `${address.url}/node/agent/delegate`;
    const badJson = await call(url, 'POST', '{', { 'x-operon-session': 's1' });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json().code, NODE_ERRORS.DELEGATE_INPUT);

    const malformed = await call(url, 'POST', JSON.stringify(envelope({ extra: true })), { 'x-operon-session': 's1' });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json().code, NODE_ERRORS.DELEGATE_INPUT);

    const noSession = await call(url, 'POST', JSON.stringify(envelope()));
    assert.equal(noSession.status, 400);
    assert.equal(noSession.json().code, NODE_ERRORS.DELEGATE_INPUT);
    assert.match(String(noSession.json().message), /x-operon-session/);

    assert.equal(calls, 0);
  } finally {
    await server.closeNow();
  }
});

test('the node delegate route returns receipts, refusals and port failures with distinct statuses', async () => {
  const port: NodeAgentDelegate = {
    delegate: (request) => {
      if (request.runId === 'throw') throw new Error('boom');
      if (request.runId === 'text') return 'nope' as never;
      if (request.runId === 'no-authority') return { ok: true, value: 1 } as never;
      if (request.runId === 'bad-authority') {
        return { ok: true, value: 1, authority: { position: -1, digest: '' } } as never;
      }
      if (request.runId === 'blank-code') return { ok: false, code: '  ' } as never;
      if (request.runId === 'refuse') return { ok: false, code: 'E_POLICY' };
      return { ok: true, value: { ok: true }, authority: { position: 3, digest: 'digest-3' } };
    },
  };
  const { server, address } = await start({ agentDelegate: port });
  try {
    const url = `${address.url}/node/agent/delegate`;
    const post = (runId: string) => call(url, 'POST', JSON.stringify(envelope({ runId })), { 'x-operon-session': 's1' });

    const ok = await post('fine');
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json(), { ok: true, value: { ok: true }, authority: { position: 3, digest: 'digest-3' } });

    const refused = await post('refuse');
    assert.equal(refused.status, 200);
    assert.deepEqual(refused.json(), { ok: false, code: 'E_POLICY' });

    for (const runId of ['throw', 'text', 'no-authority', 'bad-authority', 'blank-code']) {
      const response = await post(runId);
      assert.equal(response.status, 502, runId);
      const body = response.json();
      assert.equal(body.code, NODE_ERRORS.DELEGATE_FAILED);
      assert.equal(typeof body.message, 'string');
    }
  } finally {
    await server.closeNow();
  }
});

test('the delegate route runs over real mutual TLS and refuses a client without a certificate', async () => {
  const storage = createNodeStorage({ file: tmpJournal() });
  let executions = 0;
  const port = createNodeAgentDelegate({
    storage,
    execute: () => { executions += 1; return { ok: true, value: { executions } }; },
  });
  const { server, address } = await start({ tls: SERVER_TLS, agentDelegate: port });
  try {
    const url = `${address.url}/node/agent/delegate`;
    const first = await call(url, 'POST', JSON.stringify(envelope()), { 'x-operon-session': 's1' }, CLIENT_TLS);
    assert.equal(first.status, 200);
    const receipt = first.json() as { ok: boolean; value: unknown; authority: { position: number } };
    assert.equal(receipt.ok, true);
    assert.deepEqual(receipt.value, { executions: 1 });
    assert.equal(receipt.authority.position, 1);

    const replay = await call(url, 'POST', JSON.stringify(envelope()), { 'x-operon-session': 's2' }, CLIENT_TLS);
    assert.equal(replay.status, 200);
    assert.deepEqual((replay.json() as { value: unknown }).value, { executions: 1 });
    assert.equal(executions, 1);

    await assert.rejects(call(url, 'POST', JSON.stringify(envelope()), { 'x-operon-session': 's1' }, null));
  } finally {
    await server.closeNow();
  }
});
