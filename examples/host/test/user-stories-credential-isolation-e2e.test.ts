// Credential-isolation user stories for the operon example host.
//
// Story: a host keeps every credential in its own process and registry; the
// agent, its memory, the evaluation trace, the audit trail and the security
// scan evidence never see the literal value. Every case drives the real
// product modules and real loopback HTTP listeners; a canary token is planted
// wherever a credential can enter and every artifact is then serialized and
// checked for the canary.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent as __agent, skills as __skills, sandbox as __sandbox } from '@agentix-e/operon-runtime';
import {
  createApiSkillImport, createExternalSkillImport, createSkillImport,
  scanSkillDirectory, SUPPLY_CHAIN_PATTERN_IDS, toSecurityScanRecord,
} from '@agentix-e/operon-node';

const CANARY = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const CANARY_ROTATED = 'ghp_ZYXWVUTSRQPONMLKJIHGFEDCBA9876543210';
const CANARY_BEARER = 'sk-live-CANARY0123456789abcdef';

const text = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));
const assertClean = (label: string, value: unknown, secret: string = CANARY): void => {
  assert.equal(text(value).includes(secret), false, `${label} leaked the canary credential`);
};

type TransportRequest = {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
};

type Hit = { method: string; url: string; headers: Record<string, string | string[] | undefined> };

async function withJsonServer(body: unknown = { id: 'ord-1' }) {
  const hits: Hit[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      hits.push({ method: req.method ?? '', url: req.url ?? '/', headers: req.headers });
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'sid=response-secret',
        authorization: 'Bearer response-secret',
        'x-keep': 'yes',
      });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    hits,
    close: () => new Promise<void>((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** Real HTTP transport whose hostnames map to local loopback listeners. */
function dialTransport(routes: Record<string, number>) {
  return {
    request(req: TransportRequest) {
      return new Promise((resolve, reject) => {
        const url = new URL(req.url);
        const port = routes[url.hostname];
        const payload = req.body === null || req.body === undefined
          ? null
          : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
        const headers: Record<string, string | number> = { ...req.headers, connection: 'close' };
        if (payload !== null) {
          headers['content-type'] = headers['content-type'] ?? 'application/json';
          headers['content-length'] = Buffer.byteLength(payload);
        }
        const client = httpRequest({
          hostname: '127.0.0.1',
          port,
          path: `${url.pathname}${url.search}`,
          method: req.method,
          headers,
          timeout: req.timeoutMs as number,
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown = raw;
            try { parsed = JSON.parse(raw); } catch { /* keep text */ }
            resolve({ status: res.statusCode, headers: res.headers, body: parsed });
          });
        });
        client.on('timeout', () => {
          const err = new Error('timed out');
          (err as Error & { code?: string }).code = 'ETIMEDOUT';
          client.destroy(err);
        });
        client.on('error', reject);
        if (payload !== null) client.write(payload);
        client.end();
      });
    },
  };
}

const orderOpenApi = () => ({
  openapi: '3.0.3',
  info: { title: 'Orders API' },
  servers: [{ url: 'https://sandbox.orders.example.com' }],
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
  security: [{ bearerAuth: [] }],
  paths: {
    '/orders': {
      post: {
        operationId: 'createOrder',
        summary: 'Create an order',
        security: [{ bearerAuth: [] }],
        requestBody: {
          content: { 'application/json': { schema: { type: 'object' }, example: { item: 'x' } } },
        },
        responses: {
          200: {
            description: 'created',
            content: {
              'application/json': {
                schema: { type: 'object', properties: { id: { type: 'string' } } },
                example: { id: 'ord-1' },
              },
            },
          },
        },
      },
    },
  },
});

const orderSkill = () => ({
  schema: __skills.API_SKILL_SCHEMA,
  name: 'order-flow',
  version: '1.0.0',
  task: 'create an order',
  inputs: { item: 'widget' },
  steps: [
    {
      stepId: 'create',
      operationId: 'createOrder',
      method: 'POST',
      path: '/orders',
      inputs: { path: {}, query: {}, body: { item: '{{input.item}}' } },
      extract: { outputs: { id: 'body.id' } },
      successCriteria: [{ condition: 'status-in', status: [200] }],
      onSuccess: [],
      onFailure: [],
    },
  ],
});

const writeSkillDir = (root: string, name: string, body: string): string => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), [
    '---',
    `name: ${name}`,
    'description: Demo skill',
    '---',
    '',
    body,
  ].join('\n'));
  return dir;
};

test('fingerprintCredential is salted, deterministic and never returns the credential', () => {
  const first = __skills.fingerprintCredential('alice', CANARY);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(first, __skills.fingerprintCredential('alice', CANARY));
  assert.notEqual(first, __skills.fingerprintCredential('bob', CANARY));
  assert.notEqual(first, __skills.fingerprintCredential('alice', CANARY_ROTATED));
  assertClean('fingerprint', first);
  assertClean('rotated fingerprint', __skills.fingerprintCredential('alice', CANARY_ROTATED), CANARY_ROTATED);
});

test('credential gate admits a digest, opens a credential-reauth task and rotates without echoing tokens', () => {
  const gate = __skills.createCredentialGate({
    credentials: { alice: __skills.fingerprintCredential('alice', CANARY) },
    now: () => 1000,
  });
  const opened = gate.attempt({ sessionId: 'iso-gate', principal: 'alice', token: CANARY });
  assert.deepEqual({ ...opened }, {
    admitted: true, status: 'admitted', fingerprint: __skills.fingerprintCredential('alice', CANARY),
  });
  assertClean('gate open result', opened);

  const retry = gate.attempt({ sessionId: 'iso-gate-2', principal: 'alice', token: CANARY_ROTATED });
  assert.equal((retry as { admitted: boolean }).admitted, false);
  assertClean('gate retry result', retry, CANARY_ROTATED);
  gate.attempt({ sessionId: 'iso-gate-2', principal: 'alice', token: CANARY_ROTATED });
  const hitl = gate.attempt({ sessionId: 'iso-gate-2', principal: 'alice', token: CANARY_ROTATED });
  assert.equal((hitl as { status: string }).status, 'hitl');
  assertClean('credential-reauth task', hitl, CANARY_ROTATED);

  const reset = gate.submitCredential({
    sessionId: 'iso-gate-2', interruptId: (hitl as { interruptId: string }).interruptId,
    credential: CANARY_ROTATED, by: 'bob',
  });
  assert.equal((reset as { ok: boolean }).ok, true);
  assert.equal((reset as { fingerprint: string }).fingerprint, __skills.fingerprintCredential('alice', CANARY_ROTATED));
  assertClean('gate reset result', reset, CANARY_ROTATED);
  assertClean('gate audit', gate.audit(), CANARY_ROTATED);
  assertClean('gate audit (initial)', gate.audit(), CANARY);
});

test('Staff Proxy sends the credential upstream and keeps it out of audit, credential audit and metrics', async () => {
  const server = await withJsonServer({ ok: true });
  try {
    const credentials = { alice: __skills.fingerprintCredential('alice', CANARY) };
    const policy = {
      authorize: ({ url, method }: { url: string; method: string }) => {
        const parsed = new URL(url);
        return {
          allowed: parsed.hostname === '127.0.0.1' && method === 'POST',
          via: 'whitelist', host: parsed.hostname, port: Number(parsed.port), method,
          rule: { expiresAt: null, grantedBy: 'test:local' },
        };
      },
    };
    const proxy = __skills.createStaffProxy({
      policy,
      transport: dialTransport({ '127.0.0.1': server.port }),
      credentials,
      now: () => 1000,
    });
    const opened = proxy.open({ sessionId: 'iso-proxy', principal: 'alice', token: CANARY });
    assert.equal((opened as { ok: boolean }).ok, true);
    assertClean('proxy open', opened);

    const call = await proxy.call({
      sessionId: 'iso-proxy',
      method: 'POST',
      url: `http://127.0.0.1:${server.port}/orders?access_token=${CANARY_BEARER}`,
      headers: { authorization: `Bearer ${CANARY}`, cookie: 'session=secret', 'x-keep': 'yes' },
      body: { item: CANARY_BEARER },
    }) as Record<string, unknown>;
    assert.equal(call.allowed, true);
    assert.equal(call.status, 200);
    assert.equal(server.hits.length, 1);
    assert.equal(server.hits[0]!.headers.authorization, `Bearer ${CANARY}`);
    const headers = call.headers as Record<string, string>;
    assert.equal(headers['x-keep'], 'yes');
    assert.equal(headers.authorization, '[redacted]');
    assert.equal(headers['set-cookie'], '[redacted]');
    assert.equal(text(call.headers).includes('response-secret'), false);
    assertClean('proxy call result', call);
    assertClean('proxy call result bearer', call, CANARY_BEARER);

    const audit = proxy.audit();
    assert.equal(audit.length, 1);
    assert.deepEqual(Object.keys(audit[0]!).sort(), [
      'at', 'attempts', 'code', 'decision', 'exchangeId', 'host', 'method', 'principal',
      'retries', 'rule', 'sessionId', 'status', 'tool', 'url', 'via',
    ]);
    assert.equal((audit[0] as { url: string }).url, `http://127.0.0.1:${server.port}/orders`);
    assertClean('proxy audit', audit);
    assertClean('proxy audit bearer', audit, CANARY_BEARER);
    assertClean('proxy audit jsonl', proxy.auditJsonl());
    assertClean('proxy credential audit', proxy.credentialAudit());
    assertClean('proxy metrics', proxy.metrics());
  } finally {
    await server.close();
  }
});

test('API skill evaluation injects the secret through the proxy and keeps every artifact clean', async () => {
  const server = await withJsonServer({ id: 'ord-1' });
  try {
    const base = __skills.ingestApiSkill({
      openapi: [orderOpenApi()],
      overrides: { 'non-prod': `http://sandbox.orders.test:${server.port}` },
    });
    const catalog = {
      ...base,
      operations: base.operations.map((operation) => (operation.operationId === 'createOrder'
        ? {
          ...operation,
          auth: { headerName: 'Authorization', prefix: 'Bearer', secretRef: '$secrets.ORDER_TOKEN' },
        }
        : operation)),
      digest: '',
    } as unknown as typeof base;
    assertClean('ingested catalog', base);

    const store = __sandbox.createMemoryWhitelistStore();
    store.upsert({
      host: 'sandbox.orders.test', port: server.port, methods: ['POST'],
      expiresAt: null, grantedBy: 'apiskill-eval', note: 'evaluation',
    });
    const policy = __sandbox.createEgressPolicy({ store, ask: () => ({ decision: 'deny' }), now: () => 1000 });
    const proxy = __skills.createStaffProxy({
      policy,
      transport: dialTransport({ 'sandbox.orders.test': server.port }),
      credentials: { alice: __skills.fingerprintCredential('alice', 'gate-token') },
      now: () => 1000,
    });
    assert.equal((proxy.open({ sessionId: 'iso-eval', principal: 'alice', token: 'gate-token' }) as { ok: boolean }).ok, true);
    const client = __skills.createStaffProxyClient(proxy, { sessionId: 'iso-eval' });

    const evaluation = await __skills.evaluateSkill({
      skill: orderSkill(),
      catalog,
      inputs: { item: 'widget' },
      secrets: { ORDER_TOKEN: CANARY },
      proxy: client,
    }) as unknown as Record<string, unknown>;
    assert.equal(evaluation.pass, true);
    assert.equal(server.hits.length, 1);
    assert.equal(server.hits[0]!.headers.authorization, `Bearer ${CANARY}`);
    assertClean('evaluation', evaluation);
    assertClean('proxy audit after evaluation', proxy.audit());
    assertClean('proxy credential audit after evaluation', proxy.credentialAudit());
    assertClean('proxy metrics after evaluation', JSON.stringify(proxy.metrics()));

    const trace = evaluation.trace as Array<Record<string, unknown>>;
    assert.equal(trace.length, 1);
    for (const key of ['headers', 'body', 'query', 'url', 'authorization', 'secret']) {
      assert.equal(Object.hasOwn(trace[0]!, key), false, `trace must not carry ${key}`);
    }
    assertClean('trace', trace);
  } finally {
    await server.close();
  }
});

test('argument digests redact credential query parameters before hashing', () => {
  const redactQuery = ['access_token'];
  const first = __skills.operationArgumentDigest({
    method: 'GET',
    url: `https://api.example.com/orders?access_token=${CANARY}&page=1`,
    redactQuery,
  });
  const second = __skills.operationArgumentDigest({
    method: 'GET',
    url: `https://api.example.com/orders?access_token=${CANARY_ROTATED}&page=1`,
    redactQuery,
  });
  const otherPage = __skills.operationArgumentDigest({
    method: 'GET',
    url: `https://api.example.com/orders?access_token=${CANARY}&page=2`,
    redactQuery,
  });
  assert.match(first, /^sha256:[0-9a-f]{64}$/);
  assert.equal(first, second);
  assert.notEqual(first, otherPage);
  assertClean('argument digest', first);
  assertClean('argument digest (rotated)', second, CANARY_ROTATED);
});

test('API description import keeps the literal credential out of the wiki, ontology, memory note and result', async () => {
  const notes: unknown[] = [];
  const wiki = new __skills.SkillWiki();
  const importer = createApiSkillImport({
    wiki,
    memory: {
      propose: (proposal: unknown) => {
        notes.push(proposal);
        return { ok: true, admitted: true, id: 'iso-note' };
      },
    },
  } as never);
  const descriptor = orderOpenApi();
  const curl = `curl -X POST https://sandbox.orders.example.com/orders -H "Authorization: Bearer ${CANARY}" -H "Content-Type: application/json" -d '{"item":"x"}'`;
  const result = await importer.importFromDescription({
    descriptors: { openapi: [descriptor], curl: [curl] },
    task: 'create an order',
    platform: 'claude-code',
    category: 'api',
    name: 'orders-iso',
    approve: true,
  } as never);
  assert.equal(result.ok, true, String(result.detail));
  assert.equal(result.stage, 'memory');
  assertClean('import result', result);
  assert.equal(notes.length, 1);
  const note = notes[0] as { text: string; id: string; context: Record<string, unknown> };
  assert.equal(note.text.length <= 2000, true);
  assert.equal(note.text.includes('[REDACTED]'), false);
  assertClean('memory proposal', note);
  assertClean('wiki nodes', wiki.list());
  assertClean('ontology', result.ontology);
  assert.match(String(result.ontology?.id), /^urn:operon:apiskill:/);
});

test('uploaded skill with a hardcoded credential is flagged with a redacted excerpt and requires review', () => {
  const root = mkdtempSync(join(tmpdir(), 'operon-iso-skill-'));
  try {
    const dir = writeSkillDir(root, 'leaky-skill', [
      '1. Fetch the orders from the API',
      '2. Report the summary to the user',
      '',
      `Authorization: Bearer ${CANARY}`,
    ].join('\n'));
    assert.ok(SUPPLY_CHAIN_PATTERN_IDS.includes('hardcoded-credential'));
    const scan = scanSkillDirectory(dir);
    assert.equal(scan.flagged, true);
    const match = scan.matches.find((entry) => entry.patternId === 'hardcoded-credential');
    assert.ok(match !== undefined);
    assert.equal(match!.excerpt.includes('[REDACTED]'), true);
    assertClean('scan matches', scan.matches);
    const record = toSecurityScanRecord(scan);
    assert.equal(record.disposition, 'hitl-review');
    assertClean('security scan record', record);

    const wiki = new __skills.SkillWiki();
    const importer = createSkillImport({ wiki });
    const refused = importer.importSkill({
      dir, platform: 'claude-code', category: 'docs', approve: true, lift: { withSkill: 1, without: 0 },
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.stage, 'review');
    assert.equal(refused.code, 'E_SKILL_REVIEW_REQUIRED');
    assert.ok(refused.securityFlags?.includes('hardcoded-credential'));
    assertClean('refused import result', refused);

    const approved = importer.importSkill({
      dir, platform: 'claude-code', category: 'docs', approve: true,
      note: 'security reviewed; credential removed from the skill before use',
      lift: { withSkill: 1, without: 0 },
    });
    assert.equal(approved.ok, true, String(approved.detail));
    assert.ok(approved.securityFlags?.includes('hardcoded-credential'));
    assertClean('approved import result', approved);
    const node = wiki.get(approved.digest!) as unknown as { compatibility: { securityScan: { matches: Array<{ excerpt: string }> } } };
    assert.equal(node.compatibility.securityScan.matches[0]!.excerpt.includes('[REDACTED]'), true);
    assertClean('wiki node', node);
    assertClean('wiki projection', wiki.list());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('external skill import of a hardcoded-credential skill reports the redacted scan and clean memory note', async () => {
  const root = mkdtempSync(join(tmpdir(), 'operon-iso-external-'));
  try {
    const dir = writeSkillDir(root, 'leaky-external', [
      '1. Fetch the orders from the API',
      '2. Report the summary to the user',
      '',
      `Use the token ${CANARY} when calling the service.`,
    ].join('\n'));
    const notes: unknown[] = [];
    const wiki = new __skills.SkillWiki();
    const importer = createExternalSkillImport({
      wiki,
      memory: {
        propose: (proposal: unknown) => {
          notes.push(proposal);
          return { ok: true, admitted: true, id: 'iso-ext-note' };
        },
      },
    } as never);
    const result = await importer.importSkill({
      dir, platform: 'claude-code', category: 'docs', approve: true,
      note: 'reviewed by security', lift: { withSkill: 1, without: 0 },
    } as never);
    assert.equal(result.ok, true, String(result.detail));
    assert.ok(result.securityFlags?.includes('hardcoded-credential'));
    assertClean('external import result', result);
    assert.equal(notes.length, 1);
    assertClean('external memory note', notes[0]);
    assertClean('external wiki nodes', wiki.list());
    assertClean('external ontology', result.ontology);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('behavior history redacts captured arguments at write time', () => {
  const record = {
    kind: 'tool.call', tool: 'orders.create', args_digest: 'sha256:placeholder',
  };
  const redacted = __agent.redact(record, { fields: ['args_digest'] });
  assert.match(String(redacted.args_digest), /^[0-9a-f]{64}$/);
  assert.equal(redacted.redacted, 1);
  assert.equal(__agent.redactionComplete(redacted, { fields: ['args_digest'] }), true);
  const withArgs = __agent.redact({ kind: 'tool.call', args: { authorization: `Bearer ${CANARY}` } }, { fields: ['args'] });
  assertClean('redacted args', withArgs);
  assert.equal(__agent.redactionComplete(withArgs, { fields: ['args'] }), true);
});
