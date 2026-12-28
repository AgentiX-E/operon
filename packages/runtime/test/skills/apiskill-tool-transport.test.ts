import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_SCHEMA, API_SKILL_TOOL_TRANSPORT_DEFAULTS, API_SKILL_TOOL_TRANSPORT_ERRORS,
  ApiSkillError, createApiCallTransport, executeSkill, createSkillDelegateExecutor,
  SKILL_DELEGATE_ERRORS,
} from '../../dist/skills/index.js';
import type { ApiSkillToolTransport, ApiSkillToolTransportError, ApiSkillToolTransportResponse } from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createSandboxToolkit } = __sandbox;
type SandboxToolkit = __sandbox.SandboxToolkit;

import { startServer, loopbackFetcher } from './fixtures/real-egress.ts';

const isCode = (code: string) => (error: unknown): boolean => error instanceof ApiSkillError && error.code === code;
const failureOf = (response: ApiSkillToolTransportResponse): ApiSkillToolTransportError => {
  assert.equal(response.status, 0);
  assert.equal(response.body, null);
  if (!('error' in response)) throw new Error('expected a transport failure response');
  return response.error;
};

const CATALOG = {
  schema: 'operon.apiskill.catalog/v1',
  operations: [
    { operationId: 'createOrder', method: 'POST', pathTemplate: '/orders' },
    { operationId: 'getOrder', method: 'GET', pathTemplate: '/orders/{orderId}' },
    { operationId: 'listOrders', method: 'GET', pathTemplate: '/orders' },
  ],
};

const SKILL = {
  schema: API_SKILL_SCHEMA,
  name: 'orders',
  version: '1.0.0',
  task: 'create an order and read it back',
  inputs: { item: { type: 'string' } },
  steps: [
    {
      stepId: 'create-order',
      operationId: 'createOrder',
      method: 'POST',
      path: '/orders',
      inputs: { path: {}, query: {}, body: { item: '{{input.item}}' } },
      extract: { outputs: { orderId: 'body.id' } },
      successCriteria: [{ condition: 'status-in', status: [201] }],
      onSuccess: [],
      onFailure: [],
    },
    {
      stepId: 'get-order',
      operationId: 'getOrder',
      method: 'GET',
      path: '/orders/{orderId}',
      inputs: { path: { orderId: '{{steps.create-order.outputs.orderId}}' }, query: { view: 'full' }, body: {} },
      extract: { outputs: { orderId: 'body.id', status: 'body.status' } },
      successCriteria: [{ condition: 'status-in', status: [200] }],
      onSuccess: [{ type: 'end', reason: 'done' }],
      onFailure: [],
    },
  ],
};

function toolkitFor(origin: string, apiClient: Record<string, unknown> = {}): SandboxToolkit {
  return createSandboxToolkit({
    fetch: loopbackFetcher(),
    apiClient: { baseUrl: `${origin}/`, allowedMethods: ['GET', 'POST'], ...apiClient },
  });
}

test('api skill tool transport validates invoker, options, tool name, credential id, headers and limits', () => {
  const toolkit = createSandboxToolkit({ fetch: loopbackFetcher() });
  for (const badInvoker of [null, {}, { execute: 1 }, 'x']) {
    assert.throws(() => createApiCallTransport(badInvoker), isCode(API_SKILL_TOOL_TRANSPORT_ERRORS.CONFIG));
  }
  for (const badOptions of [null, [], 'x', { unexpected: true }]) {
    assert.throws(() => createApiCallTransport(toolkit, badOptions), isCode(API_SKILL_TOOL_TRANSPORT_ERRORS.CONFIG));
  }
  for (const badTool of ['', 5, 'bad tool', 'x'.repeat(65)]) {
    assert.throws(() => createApiCallTransport(toolkit, { tool: badTool }),
      isCode(API_SKILL_TOOL_TRANSPORT_ERRORS.CONFIG));
  }
  for (const badCredential of [5, '', 'bad id', 'x'.repeat(129)]) {
    assert.throws(() => createApiCallTransport(toolkit, { credentialId: badCredential }),
      isCode(API_SKILL_TOOL_TRANSPORT_ERRORS.CONFIG));
  }
  for (const badHeaders of [
    5, [], Array.from({ length: 33 }, (_value, index) => [`x-${index}`, 'v']).reduce((out, entry) => {
      const [key, value] = entry as [string, string];
      return { ...out, [key]: value };
    }, {}),
    { 'bad header': 'v' }, { 'x-ok': 5 }, { 'x-ok': '' }, { 'x-ok': 'x'.repeat(1025) }, { 'x-ok': 'a\r\nb' },
  ]) {
    assert.throws(() => createApiCallTransport(toolkit, { headers: badHeaders }),
      isCode(API_SKILL_TOOL_TRANSPORT_ERRORS.CONFIG));
  }
  for (const badLimit of [15, 8193, 1.5, 'x']) {
    assert.throws(() => createApiCallTransport(toolkit, { maxPathChars: badLimit }),
      isCode(API_SKILL_TOOL_TRANSPORT_ERRORS.CONFIG));
  }
  const defaults = createApiCallTransport(toolkit);
  assert.equal(defaults.tool, API_SKILL_TOOL_TRANSPORT_DEFAULTS.tool);
  assert.equal(Object.isFrozen(defaults), true);
  assert.equal(typeof defaults.invoke, 'function');
  const configured = createApiCallTransport(toolkit, {
    tool: 'custom.tool', credentialId: 'cred-1', headers: { 'X-Skill': 'orders' }, maxPathChars: 8192,
  });
  assert.equal(configured.tool, 'custom.tool');
});

test('api skill tool transport runs a composed two-step skill over real loopback HTTP with host credentials', async () => {
  const seen: Array<{ method: string; url: string; headers: Record<string, unknown>; body: string }> = [];
  const server = await startServer((req, res, body) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: { ...req.headers }, body });
    if (req.method === 'POST' && req.url === '/orders') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ord-1', item: 'widget' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/orders/ord-1?view=full') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'ord-1', status: 'paid' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  try {
    const toolkit = toolkitFor(server.origin, {
      allowedCredentialIds: ['shop'],
      credentials: (request: { credentialId: string }) => ({ authorization: `Bearer host-${request.credentialId}` }),
    });
    const transport = createApiCallTransport(toolkit, {
      credentialId: 'shop', headers: { 'X-Skill': 'orders', 'X-Trace': 't1' },
    });
    const outcome = await executeSkill(SKILL, CATALOG, { inputs: { item: 'widget' }, transport });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.reason, 'done');
    assert.equal(outcome.calls, 2);
    assert.equal(outcome.steps.length, 2);
    assert.equal(outcome.steps[0]!.status, 201);
    assert.equal(outcome.steps[1]!.status, 200);
    assert.deepEqual(outcome.outputs['create-order'], { orderId: 'ord-1' });
    assert.deepEqual(outcome.outputs['get-order'], { orderId: 'ord-1', status: 'paid' });

    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.method, 'POST');
    assert.equal(seen[0]!.url, '/orders');
    assert.equal(seen[0]!.body, '{"item":"widget"}');
    assert.equal(seen[0]!.headers.authorization, 'Bearer host-shop');
    assert.equal(seen[0]!.headers['x-skill'], 'orders');
    assert.equal(seen[0]!.headers['x-trace'], 't1');
    assert.match(String(seen[0]!.headers['content-type']), /application\/json/);
    assert.equal(seen[1]!.method, 'GET');
    assert.equal(seen[1]!.url, '/orders/ord-1?view=full');
    assert.equal(seen[1]!.headers.authorization, 'Bearer host-shop');
    assert.equal(seen[1]!.headers['x-skill'], 'orders');
    const serialized = JSON.stringify(outcome);
    assert.equal(serialized.includes('Bearer'), false);
    assert.equal(serialized.includes('host-shop'), false);
  } finally {
    await server.close();
  }
});

test('api skill tool transport parses JSON and text response bodies', async () => {
  const server = await startServer((req, res) => {
    if (req.url === '/text') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('plain body');
      return;
    }
    if (req.url === '/empty') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('');
      return;
    }
    if (req.url === '/broken') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{');
      return;
    }
    res.writeHead(200, { 'content-type': 'Application/JSON; charset=utf-8' });
    res.end('{"ok":true}');
  });
  try {
    const transport = createApiCallTransport(toolkitFor(server.origin));
    const text = await transport.invoke({ method: 'GET', path: '/text', parameters: { path: {}, query: {} } });
    assert.deepEqual(text, { status: 200, body: 'plain body' });
    assert.equal(Object.isFrozen(text), true);
    const empty = await transport.invoke({ method: 'GET', path: '/empty', parameters: {} });
    assert.deepEqual(empty, { status: 200, body: null });
    const broken = await transport.invoke({ method: 'GET', path: '/broken' });
    assert.deepEqual(broken, { status: 200, body: '{' });
    const json = await transport.invoke({ method: 'GET', path: '/json' });
    assert.deepEqual(json, { status: 200, body: { ok: true } });

    const rawEnvelope = (output: unknown) => createApiCallTransport({ execute: async () => output });
    const withoutHeaders = await rawEnvelope({ ok: true, output: { status: 200, body: '{"a":1}' } })
      .invoke({ method: 'GET', path: '/x' });
    assert.deepEqual(withoutHeaders, { status: 200, body: '{"a":1}' });
    const badHeader = await rawEnvelope({
      ok: true, output: { status: 200, body: '{"a":1}', headers: { 'content-type': 5 } },
    }).invoke({ method: 'GET', path: '/x' });
    assert.deepEqual(badHeader, { status: 200, body: '{"a":1}' });
    const vendorJson = await rawEnvelope({
      ok: true, output: { status: 201, body: '{"a":1}', headers: { 'content-type': 'application/vnd.api+json' } },
    }).invoke({ method: 'GET', path: '/x' });
    assert.deepEqual(vendorJson, { status: 201, body: { a: 1 } });
  } finally {
    await server.close();
  }
});

test('api skill tool transport maps a step request onto the api_call input shape', async () => {
  const inputs: Array<Record<string, unknown>> = [];
  const invoker = {
    execute: async (_tool: string, input: unknown) => {
      inputs.push(input as Record<string, unknown>);
      return { ok: true, output: { status: 200, body: '{}', headers: {} } };
    },
  };
  const transport = createApiCallTransport(invoker, { credentialId: 'c1', headers: { 'X-S': '1' } });
  await transport.invoke({
    stepId: 's', operationId: 'o', method: 'post', path: '/items/{id}/tags/{flag}',
    parameters: { path: { id: 5, flag: true }, query: { q: 'x' } }, body: { name: 'n' },
  });
  assert.deepEqual(inputs[0], {
    method: 'POST', path: '/items/5/tags/true', query: { q: 'x' }, body: { name: 'n' },
    headers: { 'x-s': '1' }, credentialId: 'c1',
  });
  await transport.invoke({ method: 'GET', path: '/items/{id}', parameters: { path: { id: 'a/b 订单' }, query: {} }, body: {} });
  assert.deepEqual(inputs[1], { method: 'GET', path: '/items/a%2Fb%20%E8%AE%A2%E5%8D%95', headers: { 'x-s': '1' }, credentialId: 'c1' });
  const plain = createApiCallTransport(invoker);
  await plain.invoke({ method: 'DELETE', path: '/items' });
  assert.deepEqual(inputs[2], { method: 'DELETE', path: '/items' });
});

test('api skill tool transport refuses malformed requests before calling the tool', async () => {
  let calls = 0;
  const transport = createApiCallTransport({
    execute: async () => {
      calls += 1;
      return { ok: true, output: { status: 200, body: '{}' } };
    },
  }, { maxPathChars: 32 });
  const badRequests: unknown[] = [
    null, [], 'x', 5,
    { method: 'GET', path: '/x', unexpected: true },
    { method: 5, path: '/x' },
    { method: '', path: '/x' },
    { method: 'GET POST', path: '/x' },
    { method: 'x'.repeat(17), path: '/x' },
    { method: 'GET', path: '/x', parameters: 5 },
    { method: 'GET', path: '/x', parameters: { path: {}, query: {}, body: {} } },
    { method: 'GET', path: '/x', parameters: { path: 5 } },
    { method: 'GET', path: '/x', parameters: { query: 5 } },
    { method: 'POST', path: '/x', body: [] },
    { method: 'POST', path: '/x', body: 'text' },
    { method: 'GET', path: 5 },
    { method: 'GET', path: '' },
    { method: 'GET', path: '/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    { method: 'GET', path: 'relative' },
    { method: 'GET', path: '/x?y=1' },
    { method: 'GET', path: '/x#frag' },
    { method: 'GET', path: '/x\\y' },
    { method: 'GET', path: '/x y' },
    { method: 'GET', path: '/x\n' },
    { method: 'GET', path: '/x/{id' },
    { method: 'GET', path: '/x/{}' },
    { method: 'GET', path: '/x/{1id}' },
    { method: 'GET', path: '/x/{id}' },
    { method: 'GET', path: '/x/{id}', parameters: { path: { id: '' } } },
    { method: 'GET', path: '/x/{id}', parameters: { path: { id: Number.NaN } } },
    { method: 'GET', path: '/x/{id}', parameters: { path: { id: Number.POSITIVE_INFINITY } } },
    { method: 'GET', path: '/x/{id}', parameters: { path: { id: [] } } },
    { method: 'GET', path: '/x/{id}', parameters: { path: { id: null } } },
    { method: 'GET', path: '/x/id}', parameters: { path: { id: '1' } } },
    { method: 'GET', path: '/x', parameters: { path: { unused: '1' } } },
    { method: 'GET', path: '/x//y' },
    { method: 'GET', path: '/x/../y' },
    { method: 'GET', path: '/x/./y' },
  ];
  for (const request of badRequests) {
    await assert.rejects(transport.invoke(request), isCode(API_SKILL_TOOL_TRANSPORT_ERRORS.INPUT));
  }
  assert.equal(calls, 0);
});

test('api skill tool transport converts tool refusals and rejects malformed envelopes', async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  try {
    const toolkit = toolkitFor(server.origin, { allowedCredentialIds: ['allowed'] });
    const unknown = createApiCallTransport(toolkit, { tool: 'missing_tool' });
    const refused = await unknown.invoke({ method: 'GET', path: '/x' });
    const refusedError = failureOf(refused);
    assert.equal(refusedError.code, 'E_SANDBOX_TOOL_UNKNOWN');
    assert.equal(Object.isFrozen(refused), true);
    assert.equal(Object.isFrozen(refusedError), true);
    const withBody = await createApiCallTransport(toolkit)
      .invoke({ method: 'GET', path: '/x', body: { a: 1 } });
    assert.equal(failureOf(withBody).code, 'E_SANDBOX_TOOL_INPUT');
    const deniedCredential = await createApiCallTransport(toolkit, { credentialId: 'denied' })
      .invoke({ method: 'GET', path: '/x' });
    assert.equal(failureOf(deniedCredential).code, 'E_API_CALL_CREDENTIAL');

    const transportReturning = (result: unknown) => createApiCallTransport({ execute: async () => result });
    const bareFailure = failureOf(await transportReturning({ ok: false }).invoke({ method: 'GET', path: '/x' }));
    assert.equal(bareFailure.code, 'E_TOOL_CALL_FAILED');
    assert.equal(bareFailure.message, 'tool call failed');
    const emptyFailure = failureOf(await transportReturning({ ok: false, error: { code: '', message: '' } })
      .invoke({ method: 'GET', path: '/x' }));
    assert.equal(emptyFailure.code, 'E_TOOL_CALL_FAILED');
    const longFailure = failureOf(await transportReturning({
      ok: false, error: { code: 'C'.repeat(200), message: 'M'.repeat(600) },
    }).invoke({ method: 'GET', path: '/x' }));
    assert.equal(longFailure.code.length, 128);
    assert.equal(longFailure.message.length, 512);
    for (const malformed of [null, 'x', { ok: 'yes' }, { ok: true }, { ok: true, output: [] },
      { ok: true, output: { status: -1, body: 'x' } }, { ok: true, output: { status: 600, body: 'x' } },
      { ok: true, output: { status: 200.5, body: 'x' } }, { ok: true, output: { status: '200', body: 'x' } },
      { ok: true, output: { status: 200, body: 5 } }, { ok: true, output: { status: 200 } }]) {
      await assert.rejects(
        transportReturning(malformed).invoke({ method: 'GET', path: '/x' }),
        isCode(API_SKILL_TOOL_TRANSPORT_ERRORS.RESULT),
      );
    }
    const throwing = createApiCallTransport({ execute: () => { throw new Error('boom'); } });
    await assert.rejects(throwing.invoke({ method: 'GET', path: '/x' }),
      isCode(API_SKILL_TOOL_TRANSPORT_ERRORS.RESULT));
  } finally {
    await server.close();
  }
});

test('api skill tool transport plugs into the skill delegate executor', async () => {
  let requests = 0;
  const server = await startServer((req, res) => {
    requests += 1;
    if (req.method === 'POST') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('{"id":"ord-9"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"id":"ord-9","status":"open"}');
  });
  try {
    const transport: ApiSkillToolTransport = createApiCallTransport(toolkitFor(server.origin));
    const executor = createSkillDelegateExecutor({
      tools: [{ tool: 'orders', skill: SKILL, catalog: CATALOG, transport }],
    });
    assert.deepEqual(executor.tools, ['orders']);
    const result = await executor({ effect: { type: 'tool', tool: 'orders', args: { item: 'widget' } } }, 'sess-1');
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.receipt.tool, 'orders');
      assert.equal(typeof result.receipt.digest, 'string');
      const value = result.value as { ok: boolean; outputs: Record<string, unknown> };
      assert.equal(value.ok, true);
      assert.deepEqual(value.outputs['get-order'], { orderId: 'ord-9', status: 'open' });
    }
    assert.equal(requests, 2);
    const unknown = await executor({ effect: { type: 'tool', tool: 'other' } });
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.equal(unknown.code, SKILL_DELEGATE_ERRORS.UNKNOWN_TOOL);
  } finally {
    await server.close();
  }
});
