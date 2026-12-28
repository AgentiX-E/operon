import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SandboxError, SANDBOX_TOOL_ERRORS, API_CLIENT_ERRORS, createApiClientTool,
} from '../../dist/sandbox/index.js';
import type { ApiCredentialRequest, EgressFetcher, ToolServices } from '../../dist/sandbox/index.js';
import { startServer, loopbackFetcher } from './fixtures/real-egress.ts';

const isCode = (code: string) => (error: unknown): boolean => error instanceof SandboxError && error.code === code;

function harness(options: Record<string, unknown>, fetch: EgressFetcher) {
  const services: ToolServices = {
    fetch, now: () => 1_700_000_000_000, sleep: () => undefined, random: () => 0.5,
  };
  return { tool: createApiClientTool(options, services) };
}

test('api_call allowedCredentialIds rejects malformed configuration', () => {
  const fetch = loopbackFetcher();
  for (const bad of [
    [], 'cred', 5, [5], ['bad id'], Array.from({ length: 65 }, (_value, index) => `cred-${index}`),
  ]) {
    assert.throws(
      () => harness({ baseUrl: 'http://127.0.0.1:1/', allowedCredentialIds: bad }, fetch),
      isCode(SANDBOX_TOOL_ERRORS.CONFIG),
    );
  }
  const duplicates = harness({
    baseUrl: 'http://127.0.0.1:1/', allowedCredentialIds: ['cred', 'cred'],
  }, fetch);
  assert.equal(duplicates.tool.name, 'api_call');
});

test('api_call enforces allowedCredentialIds before resolving or calling the network', async () => {
  const received: Array<Record<string, unknown>> = [];
  const server = await startServer((req, res) => {
    received.push({ ...req.headers });
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req-1' });
    res.end('{"ok":true}');
  });
  try {
    let resolverCalls = 0;
    const { tool } = harness({
      baseUrl: `${server.origin}/api/`,
      allowedCredentialIds: ['cred-allowed'],
      credentials: (request: ApiCredentialRequest) => {
        resolverCalls += 1;
        return { authorization: `Bearer token-for-${request.credentialId}` };
      },
    }, loopbackFetcher());

    const allowed = await tool.execute({ path: 'items', credentialId: 'cred-allowed' }, {});
    assert.equal(allowed.status, 200);
    assert.equal(resolverCalls, 1);
    assert.equal(received.length, 1);
    assert.equal((received[0] as Record<string, unknown>).authorization, 'Bearer token-for-cred-allowed');
    assert.equal(Object.isFrozen(allowed.headers), true);
    assert.equal(String(allowed.body).includes('token-for'), false);

    await assert.rejects(
      tool.execute({ path: 'items', credentialId: 'cred-denied' }, {}),
      isCode(API_CLIENT_ERRORS.CREDENTIAL),
    );
    assert.equal(resolverCalls, 1);
    assert.equal(received.length, 1);

    const anonymous = await tool.execute({ path: 'items' }, {});
    assert.equal(anonymous.status, 200);
    assert.equal(resolverCalls, 1);
    assert.equal(received.length, 2);
    assert.equal((received[1] as Record<string, unknown>).authorization, undefined);

    const withoutResolver = harness({
      baseUrl: `${server.origin}/api/`, allowedCredentialIds: ['cred-allowed'],
    }, loopbackFetcher());
    const resolvedNone = await withoutResolver.tool.execute({ path: 'items' }, {});
    assert.equal(resolvedNone.status, 200);
    await assert.rejects(
      withoutResolver.tool.execute({ path: 'items', credentialId: 'cred-other' }, {}),
      isCode(API_CLIENT_ERRORS.CREDENTIAL),
    );
  } finally {
    await server.close();
  }
});
