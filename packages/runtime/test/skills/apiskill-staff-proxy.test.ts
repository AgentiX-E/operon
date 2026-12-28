import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest, createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, ApiSkillError, ingestApiSkill, validateSkill,
  evaluateSkill, evaluationIsCurrent, executeSkill,
  API_SKILL_STAFF_PROXY_SCHEMA, CREDENTIAL_REAUTH_TASK_KIND, API_SKILL_PROXY_DEFAULTS,
  ProxyError, fingerprintCredential, createCredentialGate, createStaffProxy, createStaffProxyClient,
} from '../../dist/skills/index.js';
import type { StaffProxy } from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createMemoryWhitelistStore, createEgressPolicy, createEgressRule } = __sandbox;

const codeOf = (err: unknown): string | undefined => (err as { code?: string }).code;
const isCode = (code: string) => (err: unknown): boolean => err instanceof Error && codeOf(err) === code;

type NodeTransportRequest = {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
};
type GateAttemptResult = {
  admitted: boolean;
  status: string;
  remaining?: number;
  code?: string;
  interruptId: string;
  task: {
    kind: string;
    interruptId: string;
    revision: number;
    instruction: Record<string, unknown>;
  };
};
type GateSubmitResult = { ok?: boolean; status: string; fingerprint?: string };
type CredentialAuditEntry = { verdict: string; fingerprint: string | null; by?: string | null };
type ProxyOpenResult = {
  ok?: boolean;
  status: string;
  code?: string;
  interruptId: string;
  remaining?: number;
  runId?: string;
  sessionId?: string;
  principal?: string;
  fingerprint?: string;
};
type ProxyCallResult = {
  allowed?: boolean;
  via: string | null;
  status: number;
  headers: Record<string, string>;
  body: unknown;
  bytes: number;
  truncated: boolean;
  exchangeId: string;
  schema?: string;
  attempts?: number;
  retries?: number;
};
type AuditEntry = {
  decision: string;
  host: string;
  url: string;
  via: string | null;
  rule: Record<string, unknown> | null;
  code: string | null;
  tool: string;
  method: string;
  exchangeId: string | null;
};
type InvokeResult = { tool: string; sessionId: string; headers: Record<string, unknown> };

const auditOf = (proxy: StaffProxy): AuditEntry[] => proxy.audit() as unknown as AuditEntry[];
const credentialAuditOf = (proxy: StaffProxy): CredentialAuditEntry[] =>
  proxy.credentialAudit() as unknown as CredentialAuditEntry[];

async function withServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  let connections = 0;
  server.on('connection', () => { connections += 1; });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    connections: () => connections,
    close: () => new Promise<void>((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function nodeTransport() {
  return {
    request(req: NodeTransportRequest) {
      return new Promise((resolve, reject) => {
        const url = new URL(req.url);
        const body = req.body === null || req.body === undefined
          ? null
          : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
        const headers: Record<string, string | number> = { ...req.headers, connection: 'close' };
        if (body !== null) {
          headers['content-type'] = headers['content-type'] ?? 'application/json';
          headers['content-length'] = Buffer.byteLength(body);
        }
        const client = httpRequest({
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: req.method,
          headers,
          timeout: req.timeoutMs as number,
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown = text;
            try { parsed = JSON.parse(text); } catch { /* keep text */ }
            resolve({ status: res.statusCode, headers: res.headers, body: parsed });
          });
        });
        client.on('timeout', () => {
          const err = new Error('timed out');
          (err as Error & { code?: string }).code = 'ETIMEDOUT';
          client.destroy(err);
        });
        client.on('error', reject);
        if (body !== null) client.write(body);
        client.end();
      });
    },
  };
}

const localPolicy = {
  authorize: ({ url, method }: { url: string; method: string }) => {
    const parsed = new URL(url);
    const local = parsed.hostname === '127.0.0.1';
    return {
      allowed: local && (method === 'GET' || method === 'POST'),
      via: 'whitelist',
      host: parsed.hostname,
      port: Number(parsed.port),
      method,
      rule: { expiresAt: null, grantedBy: 'test:local' },
    };
  },
};

test('CREDENTIAL gate fingerprints tokens, retries, opens credential-reauth HITL and resets', () => {
  const known = fingerprintCredential('alice', 'token-1');
  assert.match(known, /^[0-9a-f]{64}$/);
  assert.equal(fingerprintCredential('alice', 'token-1'), known);
  assert.notEqual(fingerprintCredential('alice', 'token-2'), known);
  assert.throws(() => fingerprintCredential('', 'x'), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => fingerprintCredential('alice', ''), isCode(API_SKILL_ERRORS.INPUT));

  assert.throws(() => createCredentialGate(null), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createCredentialGate({ config: 'bad' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createCredentialGate({ credentials: 'x' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createCredentialGate({ credentials: { alice: '' } }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => createCredentialGate({ config: { maxAttempts: 0 } }), isCode(API_SKILL_ERRORS.INPUT));

  const gate = createCredentialGate({ credentials: { alice: known }, now: () => 1000 });
  assert.equal(API_SKILL_PROXY_DEFAULTS.maxAttempts, 3);
  assert.equal(Object.isFrozen(API_SKILL_PROXY_DEFAULTS), true);

  assert.throws(() => gate.attempt(undefined as never), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => gate.attempt(null as never), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => gate.attempt({ sessionId: '', principal: 'alice', token: 't' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => gate.attempt({ sessionId: 's1', principal: '', token: 't' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => gate.attempt({ sessionId: 's1', principal: 'alice', token: '' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => gate.submitCredential(undefined as never), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => gate.submitCredential({ sessionId: '', interruptId: 'i', credential: 'c', by: 'b' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => gate.submitCredential({ sessionId: 's1', interruptId: '', credential: 'c', by: 'b' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => gate.submitCredential({ sessionId: 's1', interruptId: 'i', credential: '', by: 'b' }), isCode(API_SKILL_ERRORS.INPUT));
  assert.throws(() => gate.submitCredential({ sessionId: 's1', interruptId: 'i', credential: 'c', by: '' }), isCode(API_SKILL_ERRORS.INPUT));

  const r1 = gate.attempt({ sessionId: 's1', principal: 'alice', token: 'wrong' });
  assert.deepEqual(r1, { admitted: false, status: 'retry', remaining: 2, code: 'E_PROXY_CREDENTIAL' });
  const r2 = gate.attempt({ sessionId: 's1', principal: 'alice', token: 'wrong' });
  assert.deepEqual(r2, { admitted: false, status: 'retry', remaining: 1, code: 'E_PROXY_CREDENTIAL' });
  const r3 = gate.attempt({ sessionId: 's1', principal: 'alice', token: 'wrong' }) as unknown as GateAttemptResult;
  assert.equal(r3.admitted, false);
  assert.equal(r3.status, 'hitl');
  assert.equal(r3.code, 'E_PROXY_CREDENTIAL_HITL');
  assert.match(r3.interruptId, /^cred_[0-9a-f]{12}$/);
  assert.equal(r3.task.kind, CREDENTIAL_REAUTH_TASK_KIND);
  assert.equal(r3.task.interruptId, r3.interruptId);
  assert.equal(r3.task.revision, 1);
  assert.deepEqual(r3.task.instruction, { action: 'clear-credential-cache', credentialKey: 'alice' });
  assert.equal(Object.isFrozen(r3.task), true);

  const r4 = gate.attempt({ sessionId: 's1', principal: 'alice', token: 'wrong' });
  assert.deepEqual(r4, {
    admitted: false, status: 'awaiting-human', interruptId: r3.interruptId, code: 'E_CREDENTIAL_EXHAUSTED',
  });

  assert.throws(() => gate.submitCredential({
    sessionId: 's1', interruptId: 'cred_other', credential: 'token-2', by: 'bob',
  }), isCode(API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL));
  assert.throws(() => gate.submitCredential({
    sessionId: 'missing', interruptId: r3.interruptId, credential: 'token-2', by: 'bob',
  }), isCode(API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL));

  const reset = gate.submitCredential({
    sessionId: 's1', interruptId: r3.interruptId, credential: 'token-2', by: 'bob',
  }) as unknown as GateSubmitResult;
  assert.equal(reset.ok, true);
  assert.equal(reset.status, 'reset');
  assert.equal(reset.fingerprint, fingerprintCredential('alice', 'token-2'));
  assert.equal(Object.isFrozen(reset), true);

  const oldAgain = gate.attempt({ sessionId: 's1', principal: 'alice', token: 'token-1' }) as unknown as GateAttemptResult;
  assert.equal(oldAgain.status, 'retry');
  assert.equal(oldAgain.remaining, 2);
  const admitted = gate.attempt({ sessionId: 's1', principal: 'alice', token: 'token-2' });
  assert.deepEqual(admitted, {
    admitted: true, status: 'admitted', fingerprint: fingerprintCredential('alice', 'token-2'),
  });

  assert.throws(() => gate.submitCredential({
    sessionId: 's1', interruptId: 'anything', credential: 'token-3', by: 'bob',
  }), isCode(API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL));

  const unknownPrincipal = gate.attempt({ sessionId: 's3', principal: 'mallory', token: 'x' }) as unknown as GateAttemptResult;
  assert.equal(unknownPrincipal.status, 'retry');
  // A stored fingerprint of a different length fails the constant-time compare early.
  const shortGate = createCredentialGate({ credentials: { alice: 'short' } });
  assert.equal((shortGate.attempt({ sessionId: 's1', principal: 'alice', token: 'any' }) as unknown as GateAttemptResult).status, 'retry');
  // A gate created without a clock uses the wall clock, and without credentials admits nothing.
  const clockGate = createCredentialGate();
  assert.equal((clockGate.attempt({ sessionId: 'c1', principal: 'nobody', token: 'x' }) as unknown as GateAttemptResult).status, 'retry');
  const second = gate.attempt({ sessionId: 's2', principal: 'alice', token: 'bad' }) as unknown as GateAttemptResult;
  assert.equal(second.remaining, 2);

  const audit = gate.audit() as unknown as CredentialAuditEntry[];
  assert.equal(Object.isFrozen(audit), true);
  assert.deepEqual(audit.map((entry) => entry.verdict), [
    'retry', 'retry', 'hitl', 'awaiting-human', 'reset', 'retry', 'admitted', 'retry', 'retry',
  ]);
  assert.deepEqual(audit.map((entry) => entry.fingerprint !== null), [
    false, false, false, false, true, false, true, false, false,
  ]);
  const text = JSON.stringify(audit);
  for (const secret of ['token-1', 'token-2', 'wrong', '"credential"']) {
    assert.equal(text.includes(secret), false);
  }
  assert.equal(audit[4]!.by, 'bob');
});

test('PROXY fails closed with one deny audit line, enforces sessions and response hygiene', async () => {
  const server = await withServer((_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'set-cookie': ['sid=secret'],
      authorization: 'Bearer leak',
      'x-api-key': 'resp-key',
      'x-custom': 'ok',
    });
    res.end(JSON.stringify({ ok: true, value: 'x'.repeat(200) }));
  });
  try {
    const store = createMemoryWhitelistStore();
    store.update((state) => ({
      ...state,
      entries: [createEgressRule({ host: 'sandbox.example.com', port: 443, methods: ['get'] }, 0)],
    }));
    const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }), now: () => 0 });
    const counted = { calls: 0, request: async (req: NodeTransportRequest) => { counted.calls += 1; return nodeTransport().request(req); } };
    const credentials = { alice: fingerprintCredential('alice', 'good') };
    const proxy = createStaffProxy({ policy, transport: counted, credentials, now: () => 1000 });

    assert.throws(() => createStaffProxy(null), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => createStaffProxy({ policy, transport: counted, config: 'bad' }), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => createStaffProxy({ policy: null, transport: counted }), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => createStaffProxy({ policy, transport: null }), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => createStaffProxy({ policy, transport: counted, gate: {} }), isCode(API_SKILL_ERRORS.INPUT));
    for (const config of [
      { maxResponseBytes: 0 }, { maxRedirects: -1 }, { timeoutMs: 0 },
      { allowedMethods: [] }, { redactHeaders: 'x' },
    ]) {
      assert.throws(() => createStaffProxy({ policy, transport: counted, config }), isCode(API_SKILL_ERRORS.INPUT));
    }

    assert.equal(proxy.open({ sessionId: 's1', principal: 'alice', token: 'bad' }).status, 'retry');
    const opened = proxy.open({ sessionId: 's1', principal: 'alice', token: 'good', runId: 'run-1' });
    assert.deepEqual({ ...opened }, {
      ok: true, sessionId: 's1', principal: 'alice', runId: 'run-1',
      fingerprint: fingerprintCredential('alice', 'good'),
    });

    await assert.rejects(proxy.call(null as never), isCode(API_SKILL_ERRORS.INPUT));
    await assert.rejects(proxy.call({ sessionId: 'nope', method: 'POST', url: 'https://api.example.com/x' }),
      isCode(API_SKILL_ERRORS.PROXY_NO_SESSION));
    await assert.rejects(proxy.call({ sessionId: 5, method: 'POST', url: 'https://api.example.com/x' } as never),
      isCode(API_SKILL_ERRORS.PROXY_NO_SESSION));
    await assert.rejects(proxy.call({ sessionId: 's1', method: 'TRACE', url: 'https://api.example.com/x' }),
      isCode(API_SKILL_ERRORS.INPUT));
    await assert.rejects(proxy.call({ sessionId: 's1', method: 5, url: 'https://api.example.com/x' } as never),
      isCode(API_SKILL_ERRORS.INPUT));
    await assert.rejects(proxy.call({ sessionId: 's1', method: 'POST', url: '' }), isCode(API_SKILL_ERRORS.INPUT));

    // Denied host is refused by the real egress policy before any socket exists.
    await assert.rejects(proxy.call({
      sessionId: 's1', method: 'POST', url: 'https://api.example.com/orders?token=sekret', body: { item: 'widget' },
    }), isCode('E_EGRESS_NOT_WHITELISTED'));
    assert.equal(counted.calls, 0);
    assert.equal(server.connections(), 0);
    assert.equal(proxy.audit().length, 1);
    const denied = auditOf(proxy)[0]!;
    assert.equal(denied.decision, 'deny');
    assert.equal(denied.host, 'api.example.com');
    assert.equal(denied.url, 'https://api.example.com/orders');
    assert.equal(denied.via, null);
    assert.equal(denied.rule, null);
    assert.equal(denied.code, 'E_EGRESS_NOT_WHITELISTED');
    assert.equal(denied.tool, 'apiskill.eval');
    assert.equal(JSON.stringify(denied).includes('sekret'), false);

    // Whitelisted host passes egress; the injected transport answers.
    const stub = { request: async () => ({ status: 200, headers: { 'x-ok': 'yes' }, body: { ok: true } }) };
    const stubProxy = createStaffProxy({ policy, transport: stub, credentials, now: () => 1000 });
    assert.equal(stubProxy.open({ sessionId: 's2', principal: 'alice', token: 'good' }).runId, 'apiskill-eval:s2');
    const allowedStub = await stubProxy.call({
      sessionId: 's2', method: 'get', url: 'https://sandbox.example.com/items?q=1',
    }) as unknown as ProxyCallResult;
    assert.equal(allowedStub.allowed, true);
    assert.equal(allowedStub.via, 'staff-proxy');
    assert.equal(allowedStub.status, 200);
    assert.deepEqual(allowedStub.headers, { 'x-ok': 'yes' });
    const allowAudit = auditOf(stubProxy)[0]!;
    assert.equal(allowAudit.decision, 'allow');
    assert.equal(allowAudit.via, 'whitelist');
    assert.deepEqual(allowAudit.rule, { expiresAt: null, grantedBy: 'human' });
    assert.equal(allowAudit.url, 'https://sandbox.example.com/items');
    assert.equal(allowAudit.method, 'GET');
    assert.equal(allowAudit.exchangeId, allowedStub.exchangeId);
    assert.equal(stubProxy.auditJsonl().split('\n').length, 1);

    // Session-gated calls against a real local server with hygiene + caps.
    const localCounted = { calls: 0, request: async (req: NodeTransportRequest) => { localCounted.calls += 1; return nodeTransport().request(req); } };
    const local = createStaffProxy({
      policy: localPolicy, transport: localCounted, credentials, now: () => 1000, config: { maxResponseBytes: 64 },
    });
    local.open({ sessionId: 's3', principal: 'alice', token: 'good' });
    const capped = await local.call({
      sessionId: 's3',
      method: 'post',
      url: `http://127.0.0.1:${server.port}/path?token=sekret`,
      headers: { authorization: 'Bearer user', 'x-keep': 'yes' },
      body: { item: 'widget' },
    }) as unknown as ProxyCallResult;
    assert.equal(capped.schema, API_SKILL_STAFF_PROXY_SCHEMA);
    assert.equal(capped.status, 200);
    assert.equal(capped.headers['set-cookie'], '[redacted]');
    assert.equal(capped.headers.authorization, '[redacted]');
    assert.equal(capped.headers['x-api-key'], '[redacted]');
    assert.equal(capped.headers['x-custom'], 'ok');
    assert.equal(capped.truncated, true);
    assert.equal(typeof capped.body, 'string');
    assert.ok(Buffer.byteLength(capped.body as string, 'utf8') <= 64);
    assert.ok(capped.bytes > 64);
    assert.match(capped.exchangeId, /^ex_[0-9a-f]{16}$/);
    assert.equal(Object.isFrozen(capped), true);
    const localAudit = auditOf(local);
    assert.equal(localAudit.length, 1);
    assert.equal(localAudit[0]!.decision, 'allow');
    assert.equal(localAudit[0]!.url, `http://127.0.0.1:${server.port}/path`);
    assert.equal(localAudit[0]!.host, '127.0.0.1');
    assert.equal(localAudit[0]!.method, 'POST');
    assert.deepEqual(localAudit[0]!.rule, { expiresAt: null, grantedBy: 'test:local' });
    assert.equal(localAudit[0]!.exchangeId, capped.exchangeId);
    assert.equal(JSON.stringify(localAudit).includes('sekret'), false);
    assert.equal(JSON.stringify(localAudit).includes('Bearer user'), false);
    assert.equal(JSON.stringify(localAudit).includes('widget'), false);
    assert.equal(localCounted.calls, 1);
    assert.equal(server.connections(), 1);

    // Policy refusal (allowed: false) is converted to the typed egress code.
    await assert.rejects(local.call({
      sessionId: 's3', method: 'GET', url: 'https://other.example.com/x',
    }), isCode('E_EGRESS_NOT_WHITELISTED'));
    assert.equal(localCounted.calls, 1);
    assert.equal(server.connections(), 1);
    assert.equal(auditOf(local).length, 2);
    assert.equal(auditOf(local)[1]!.decision, 'deny');
    assert.equal(auditOf(local)[1]!.code, 'E_EGRESS_NOT_WHITELISTED');

    // Malformed URLs are audited and rethrown from the policy without a socket.
    await assert.rejects(local.call({ sessionId: 's3', method: 'GET', url: 'not a url' }),
      (err) => err instanceof TypeError);
    assert.equal(auditOf(local).length, 3);
    assert.equal(auditOf(local)[2]!.host, '');
    assert.equal(auditOf(local)[2]!.url, '');
    assert.equal(auditOf(local)[2]!.code, 'ERR_INVALID_URL');
    assert.equal(localCounted.calls, 1);

    // A minimal policy decision (no rule, no via, no host) falls back cleanly and
    // partial rules default their fields; a wall-clock proxy still audits.
    const minimal = createStaffProxy({
      policy: { authorize: () => ({ allowed: true }) },
      transport: stub,
      credentials,
    });
    minimal.open({ sessionId: 'm1', principal: 'alice', token: 'good' });
    const minimalResult = await minimal.call({ sessionId: 'm1', method: 'GET', url: 'https://sandbox.example.com/m' }) as unknown as ProxyCallResult;
    assert.equal(minimalResult.allowed, true);
    assert.deepEqual(auditOf(minimal)[0]!.rule, null);
    assert.equal(auditOf(minimal)[0]!.via, 'whitelist');
    assert.equal(auditOf(minimal)[0]!.host, 'sandbox.example.com');
    const partialRule = createStaffProxy({
      policy: { authorize: () => ({ allowed: true, rule: {} }) },
      transport: stub,
      credentials,
      now: () => 1000,
    });
    partialRule.open({ sessionId: 'm2', principal: 'alice', token: 'good' });
    await partialRule.call({ sessionId: 'm2', method: 'GET', url: 'https://sandbox.example.com/m' });
    assert.deepEqual(auditOf(partialRule)[0]!.rule, { expiresAt: null, grantedBy: null });

    // Response normalization edge cases via injected transport.
    const responses = [
      undefined,
      { status: 204, headers: null, body: 'short', bytes: 99 },
      { status: 200, body: { a: 1 }, truncated: true },
    ];
    let index = 0;
    const shapeProxy = createStaffProxy({
      policy: localPolicy,
      transport: { request: async () => responses[index++] },
      credentials,
      now: () => 1000,
      config: { maxResponseBytes: 32 },
    });
    shapeProxy.open({ sessionId: 's4', principal: 'alice', token: 'good' });
    const empty = await shapeProxy.call({ sessionId: 's4', method: 'GET', url: 'http://127.0.0.1:1/a' }) as unknown as ProxyCallResult;
    assert.deepEqual([empty.status, empty.body, empty.bytes, empty.truncated, empty.headers], [0, null, 0, false, {}]);
    const short = await shapeProxy.call({ sessionId: 's4', method: 'GET', url: 'http://127.0.0.1:1/b' }) as unknown as ProxyCallResult;
    assert.deepEqual([short.status, short.body, short.bytes, short.truncated], [204, 'short', 99, false]);
    const flagged = await shapeProxy.call({ sessionId: 's4', method: 'GET', url: 'http://127.0.0.1:1/c' }) as unknown as ProxyCallResult;
    assert.equal(flagged.truncated, true);
    assert.deepEqual(flagged.body, { a: 1 });
    const hugeBody = { text: 'y'.repeat(100) };
    const shapeProxy2 = createStaffProxy({
      policy: localPolicy,
      transport: { request: async () => ({ status: 200, body: hugeBody, headers: { 'x-custom': 'v' } }) },
      credentials,
      now: () => 1000,
      config: { maxResponseBytes: 16 },
    });
    shapeProxy2.open({ sessionId: 's4', principal: 'alice', token: 'good' });
    const truncatedObject = await shapeProxy2.call({ sessionId: 's4', method: 'GET', url: 'http://127.0.0.1:1/d' }) as unknown as ProxyCallResult;
    assert.equal(truncatedObject.truncated, true);
    assert.equal(typeof truncatedObject.body, 'string');
    assert.ok(Buffer.byteLength(truncatedObject.body as string, 'utf8') <= 16);
    assert.ok(truncatedObject.bytes > 100);

    // A policy error without a string code is audited with a null code.
    const codeLess = createStaffProxy({
      policy: { authorize: () => { throw new Error('no code'); } },
      transport: stub,
      credentials,
      now: () => 1000,
    });
    codeLess.open({ sessionId: 's4', principal: 'alice', token: 'good' });
    await assert.rejects(codeLess.call({ sessionId: 's4', method: 'GET', url: 'http://127.0.0.1:1/x' }),
      (err) => err instanceof Error && err.message === 'no code');
    assert.equal(auditOf(codeLess)[0]!.code, null);

    // Transport error mapping: timeout versus generic failure.
    const timeoutProxy = createStaffProxy({
      policy: localPolicy,
      transport: { request: async () => { const err = new Error('slow'); (err as Error & { code?: string }).code = 'ETIMEDOUT'; throw err; } },
      credentials,
      now: () => 1000,
    });
    timeoutProxy.open({ sessionId: 's5', principal: 'alice', token: 'good' });
    await assert.rejects(timeoutProxy.call({ sessionId: 's5', method: 'GET', url: 'http://127.0.0.1:1/e' }),
      (err) => err instanceof ProxyError && err.code === 'E_EGRESS_TIMEOUT');
    const timeoutByName = createStaffProxy({
      policy: localPolicy,
      transport: { request: async () => { const err = new Error('slow'); err.name = 'TimeoutError'; throw err; } },
      credentials,
      now: () => 1000,
    });
    timeoutByName.open({ sessionId: 's5', principal: 'alice', token: 'good' });
    await assert.rejects(timeoutByName.call({ sessionId: 's5', method: 'GET', url: 'http://127.0.0.1:1/e' }),
      isCode('E_EGRESS_TIMEOUT'));
    const failedTransport = createStaffProxy({
      policy: localPolicy,
      transport: { request: async () => { throw new Error('refused'); } },
      credentials,
      now: () => 1000,
    });
    failedTransport.open({ sessionId: 's5', principal: 'alice', token: 'good' });
    await assert.rejects(failedTransport.call({ sessionId: 's5', method: 'GET', url: 'http://127.0.0.1:1/e' }),
      (err) => err instanceof ProxyError && err.code === 'E_EGRESS_TRANSPORT');

    // Credential HITL reset invalidates the admitted session and re-opens with a new token.
    const resetProxy = createStaffProxy({ policy: localPolicy, transport: stub, credentials: { alice: known('old') }, now: () => 1000 });
    assert.throws(() => resetProxy.open(null as never), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => resetProxy.submitCredential(null as never), isCode(API_SKILL_ERRORS.INPUT));
    for (let attempt = 0; attempt < 3; attempt += 1) resetProxy.open({ sessionId: 's6', principal: 'alice', token: 'wrong' });
    const last = resetProxy.open({ sessionId: 's6', principal: 'alice', token: 'wrong' }) as unknown as ProxyOpenResult;
    assert.equal(last.status, 'awaiting-human');
    assert.equal(last.code, 'E_CREDENTIAL_EXHAUSTED');
    const resetOutcome = resetProxy.submitCredential({
      sessionId: 's6', interruptId: last.interruptId, credential: 'new', by: 'bob',
    }) as unknown as GateSubmitResult;
    assert.equal(resetOutcome.status, 'reset');
    await assert.rejects(resetProxy.call({ sessionId: 's6', method: 'GET', url: 'http://127.0.0.1:1/f' }),
      isCode(API_SKILL_ERRORS.PROXY_NO_SESSION));
    assert.equal(resetProxy.open({ sessionId: 's6', principal: 'alice', token: 'new' }).ok, true);
    assert.equal(credentialAuditOf(resetProxy).at(-1)!.verdict, 'admitted');

    // An injected gate is shared and its audit is visible through the proxy.
    const gate = createCredentialGate({ credentials: { alice: known('g') }, now: () => 1000 });
    const injected = createStaffProxy({ policy: localPolicy, transport: stub, gate, now: () => 1000 });
    assert.equal(injected.open({ sessionId: 's7', principal: 'alice', token: 'g' }).ok, true);
    assert.deepEqual(injected.credentialAudit(), gate.audit());
  } finally {
    await server.close();
  }
});

function known(token: string) {
  return fingerprintCredential('alice', token);
}

test('RUNNER resolves secrets before egress and records staff-proxy exchanges fail-closed', async () => {
  const hits: Array<{ method: string | undefined; url: string | undefined; body: unknown }> = [];
  const server = await withServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const body = text === '' ? null : JSON.parse(text);
      hits.push({ method: req.method, url: req.url, body });
      if (req.method === 'POST') {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'ord-9' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ord-9' }));
    });
  });
  try {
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
      overrides: { 'non-prod': `http://127.0.0.1:${server.port}`, prod: 'https://api.example.com' },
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
    assert.equal(validateSkill(skill, catalog).ok, true);

    const credentials = { alice: known('good') };
    const proxy = createStaffProxy({
      policy: localPolicy, transport: nodeTransport(), credentials, now: () => 1000,
    });
    proxy.open({ sessionId: 'eval-1', principal: 'alice', token: 'good' });
    const client = createStaffProxyClient(proxy, { sessionId: 'eval-1' });
    assert.equal(client.transport, 'staff-proxy');
    assert.equal(Object.isFrozen(client), true);
    assert.throws(() => createStaffProxyClient(null, { sessionId: 'x' }), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => createStaffProxyClient({ call() {} }, null), isCode(API_SKILL_ERRORS.INPUT));
    assert.throws(() => createStaffProxyClient({ call() {} }, { sessionId: '' }), isCode(API_SKILL_ERRORS.INPUT));
    const spy = createStaffProxyClient({ call: async (input: Record<string, unknown>) => input }, { sessionId: 'eval-x', tool: 'custom.tool' });
    const forwarded = await spy.invoke({ method: 'GET', url: 'https://x.example/y', body: null }) as InvokeResult;
    assert.equal(forwarded.tool, 'custom.tool');
    assert.equal(forwarded.sessionId, 'eval-x');
    assert.deepEqual(forwarded.headers, {});

    const evaluation = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: { API_KEY: 's3cret-key' }, proxy: client,
    });
    assert.equal(evaluation.pass, true);
    assert.equal(evaluation.error, null);
    assert.equal(evaluation.trace.length, 2);
    assert.deepEqual(evaluation.trace.map((entry) => [entry.stepId, entry.via, entry.ok, entry.error]),
      [['create', 'staff-proxy', true, null], ['read', 'staff-proxy', true, null]]);
    for (const entry of evaluation.trace) assert.match(entry.exchangeId!, /^ex_[0-9a-f]{16}$/);
    assert.deepEqual(evaluation.outputs, { create: { id: 'ord-9' }, read: { id: 'ord-9' } });
    assert.equal(evaluationIsCurrent(evaluation, skill, catalog), true);
    assert.equal(evaluationIsCurrent({ ...evaluation, error: 5 }, skill, catalog), false);
    const withoutError = Object.fromEntries(Object.entries(evaluation).filter(([key]) => key !== 'error'));
    assert.equal(evaluationIsCurrent(withoutError, skill, catalog), true);
    assert.equal(JSON.stringify(evaluation).includes('s3cret-key'), false);
    assert.equal(hits.length, 2);
    assert.deepEqual(hits[0]!.body, { item: 'widget', apiKey: 's3cret-key' });
    assert.equal(hits[1]!.url, '/orders/ord-9');
    assert.equal(proxy.audit().length, 2);
    assert.equal(proxy.auditJsonl().split('\n').length, 2);
    assert.deepEqual(proxy.audit().map((entry) => entry.decision), ['allow', 'allow']);
    assert.equal(JSON.stringify(proxy.audit()).includes('s3cret-key'), false);

    // Missing secrets fail before any socket is opened and name only the ref.
    await assert.rejects(evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: {}, proxy: client,
    }), (err) => err instanceof ApiSkillError && err.code === 'E_APISKILL_SECRET_MISSING'
      && err.details.ref === 'API_KEY' && !err.message.includes('s3cret'));
    assert.equal(hits.length, 2);
    await assert.rejects(evaluateSkill({ skill, catalog, inputs: { item: 'widget' }, secrets: 'bad', proxy: client }),
      isCode(API_SKILL_ERRORS.INPUT));

    // Denied egress fails closed with a single trace entry and a typed error.
    const denyProxy = createStaffProxy({
      policy: localPolicy, transport: nodeTransport(), credentials, now: () => 1000,
    });
    denyProxy.open({ sessionId: 'eval-2', principal: 'alice', token: 'good' });
    const deniedCatalog = { ...catalog, environments: { ...catalog.environments, 'non-prod': { ...catalog.environments['non-prod'], baseUrl: 'https://deny.example.com' } } };
    const denied = await evaluateSkill({
      skill, catalog: deniedCatalog, inputs: { item: 'widget' }, secrets: { API_KEY: 's3cret-key' },
      proxy: createStaffProxyClient(denyProxy, { sessionId: 'eval-2' }),
    });
    assert.equal(denied.pass, false);
    assert.equal(denied.error, 'E_EGRESS_NOT_WHITELISTED');
    assert.equal(denied.trace.length, 1);
    assert.deepEqual(
      [denied.trace[0]!.via, denied.trace[0]!.allowed, denied.trace[0]!.ok, denied.trace[0]!.exchangeId, denied.trace[0]!.error],
      [null, false, false, null, 'E_EGRESS_NOT_WHITELISTED'],
    );
    assert.equal(hits.length, 2);
    assert.equal(denyProxy.audit().length, 1);
    assert.equal(auditOf(denyProxy)[0]!.decision, 'deny');
    assert.equal(evaluationIsCurrent(denied, skill, deniedCatalog), true);

    // A proxy response without an exchange id is not accepted as a passing step.
    const noExchange = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: { API_KEY: 'k' },
      proxy: { transport: 'staff-proxy', invoke: async () => ({ status: 201, body: { id: 'x' }, via: 'staff-proxy' }) },
    });
    assert.equal(noExchange.pass, false);
    assert.equal(noExchange.trace[0]!.exchangeId, null);
    assert.equal(noExchange.trace[0]!.ok, false);

    // A thrown non-error from the proxy becomes a typed evaluation failure.
    const thrown = await evaluateSkill({
      skill, catalog, inputs: { item: 'widget' }, secrets: { API_KEY: 'k' },
      proxy: { transport: 'staff-proxy', invoke: async () => { throw 'boom'; } },
    });
    assert.equal(thrown.pass, false);
    assert.equal(thrown.error, API_SKILL_ERRORS.EVALUATION_UNAVAILABLE);
    assert.equal(thrown.trace[0]!.error, API_SKILL_ERRORS.EVALUATION_UNAVAILABLE);

    // executeSkill resolves the same secret bindings for an in-process transport.
    const seen: Array<{ stepId?: string; body?: unknown }> = [];
    const direct = await executeSkill(skill, catalog, {
      inputs: { item: 'widget' },
      secrets: { API_KEY: 'k-2' },
      transport: {
        invoke: async (request: { stepId?: string; body?: unknown }) => {
          seen.push(request);
          return request.stepId === 'create' ? { status: 201, body: { id: 'ord-9' } } : { status: 200, body: { id: 'ord-9' } };
        },
      },
    });
    assert.equal(direct.ok, true);
    assert.deepEqual(seen[0]!.body, { item: 'widget', apiKey: 'k-2' });
    await assert.rejects(executeSkill(skill, catalog, {
      inputs: { item: 'widget' }, transport: { invoke: async () => ({ status: 201, body: { id: 'x' } }) },
    }), isCode(API_SKILL_ERRORS.SECRET_MISSING));
    await assert.rejects(executeSkill(skill, catalog, { inputs: {}, secrets: 'bad', transport: { invoke: async () => ({}) } }),
      isCode(API_SKILL_ERRORS.INPUT));
  } finally {
    await server.close();
  }
});

test('PROXY never retries a proof-carrying request because a DPoP proof is single-use', async () => {
  const calls: Array<Record<string, string>> = [];
  const transport = {
    request: async (req: NodeTransportRequest) => {
      calls.push({ method: req.method ?? '', ...req.headers });
      return { status: 503, headers: {}, body: { error: 'unavailable' } };
    },
  };
  const credentials = { alice: fingerprintCredential('alice', 'good') };
  const proxy = createStaffProxy({
    policy: localPolicy, transport, credentials, now: () => 1000,
    sleep: async () => {}, random: () => 0.5,
  });
  proxy.open({ sessionId: 'dpop-1', principal: 'alice', token: 'good' });
  const audited = await proxy.call({
    sessionId: 'dpop-1', method: 'GET', url: 'http://127.0.0.1:8080/orders',
    headers: { Authorization: 'DPoP at-1', dPoP: 'proof-1' },
  });
  assert.equal(audited.status, 503);
  assert.equal(audited.attempts, 1);
  assert.equal(audited.retries, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.dPoP, 'proof-1');
  assert.equal(proxy.auditJsonl().includes('proof-1'), false);

  // The same read without a proof is still retried by the proxy.
  let plainCalls = 0;
  const plainTransport = {
    request: async () => {
      plainCalls += 1;
      return plainCalls === 1
        ? { status: 503, headers: {}, body: null }
        : { status: 200, headers: {}, body: { ok: true } };
    },
  };
  const retrying = createStaffProxy({
    policy: localPolicy, transport: plainTransport, credentials, now: () => 1000,
    sleep: async () => {}, random: () => 0.5,
  });
  retrying.open({ sessionId: 'plain-1', principal: 'alice', token: 'good' });
  const retried = await retrying.call({
    sessionId: 'plain-1', method: 'GET', url: 'http://127.0.0.1:8080/orders',
  });
  assert.equal(retried.status, 200);
  assert.equal(retried.attempts, 2);
  assert.equal(retried.retries, 1);
  assert.equal(plainCalls, 2);
});
