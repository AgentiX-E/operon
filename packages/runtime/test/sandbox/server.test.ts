import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import {
  createProviderRegistry, createSandboxGateway, createSandboxHttpHandler,
  startSandboxHttpServer, SandboxError, SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';
import type { SandboxGateway } from '../../dist/sandbox/index.js';

const provider = {
  run: async (req: unknown) => {
    const record = req as { command: string[] };
    return {
      exitCode: 0,
      stdout: record.command.join(' '),
      stderr: 'warn',
      artifacts: [{ path: 'out.txt', digest: 'abc' }],
      sbomDigest: 'sbom-1',
      attestation: 'att-1',
    };
  },
};

function registryOf() {
  const registry = createProviderRegistry();
  registry.register('p', provider);
  registry.freeze();
  return registry;
}

function gatewayOf() {
  const registry = registryOf();
  return {
    registry,
    gateway: createSandboxGateway({ registry, providerId: 'p', declaredTier: 'J+D', available: ['J+D'] }),
  };
}

const runBody = { opId: 'op-1', command: ['echo', 'hi'] };

async function withServer(
  gateway: SandboxGateway,
  extra: { registry?: ReturnType<typeof registryOf>; maxBodyBytes?: number } = {},
  run: (url: string) => Promise<void>,
) {
  const server = await startSandboxHttpServer({
    gateway,
    ...(extra.registry === undefined ? {} : { registry: extra.registry }),
    ...(extra.maxBodyBytes === undefined ? {} : { maxBodyBytes: extra.maxBodyBytes }),
    declaredTier: 'J+D',
    available: ['J+D'],
  });
  try {
    await run(server.url);
  } finally {
    await server.close();
  }
}

test('sandbox http exposes health, capabilities and providers over a real socket', async () => {
  const { gateway, registry } = gatewayOf();
  await withServer(gateway, { registry }, async (url) => {
    const health = await fetch(`${url}/sandbox/health?probe=1`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, status: 'ok' });

    const capabilities = await fetch(`${url}/sandbox/capabilities`);
    assert.deepEqual(await capabilities.json(), {
      declaredTier: 'J+D',
      effectiveTier: 'J+D',
      degraded: false,
      tiers: ['J', 'J+D', 'J+D+R'],
      providers: ['p'],
    });

    const providers = await fetch(`${url}/sandbox/providers`);
    assert.deepEqual(await providers.json(), { providers: ['p'] });
  });
});

test('sandbox http reports empty providers when no registry is injected', async () => {
  const { gateway } = gatewayOf();
  await withServer(gateway, {}, async (url) => {
    const capabilities = await fetch(`${url}/sandbox/capabilities`);
    assert.deepEqual((await capabilities.json() as { providers: string[] }).providers, []);
    const providers = await fetch(`${url}/sandbox/providers`);
    assert.deepEqual(await providers.json(), { providers: [] });
  });
});

test('sandbox http runs a request and returns lossless byte fields', async () => {
  const { gateway } = gatewayOf();
  await withServer(gateway, { registry: gatewayOf().registry }, async (url) => {
    const response = await fetch(`${url}/sandbox/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(runBody),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, any>;
    assert.equal(body.exitCode, 0);
    assert.equal(body.stdout, 'echo hi');
    assert.equal(body.stderr, 'warn');
    assert.equal(Buffer.from(body.stdoutBytes, 'base64').toString('utf8'), 'echo hi');
    assert.equal(Buffer.from(body.stderrBytes, 'base64').toString('utf8'), 'warn');
    assert.deepEqual(body.artifacts, [{ path: 'out.txt', digest: 'abc' }]);
    assert.equal(body.providerId, 'p');
    assert.deepEqual(body.checks, { effectiveTier: 'J+D', degraded: false, providerId: 'p' });
  });
});

test('sandbox http rejects unknown routes, wrong methods and malformed bodies', async () => {
  const { gateway } = gatewayOf();
  await withServer(gateway, {}, async (url) => {
    const missing = await fetch(`${url}/sandbox/nope`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { error: { code: string } }).error.code, 'E_SANDBOX_ROUTE_NOT_FOUND');

    const wrongMethod = await fetch(`${url}/sandbox/run`);
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST');
    assert.equal((await wrongMethod.json() as { error: { code: string } }).error.code, 'E_SANDBOX_METHOD_NOT_ALLOWED');

    const invalidJson = await fetch(`${url}/sandbox/run`, { method: 'POST', body: '{' });
    assert.equal(invalidJson.status, 400);
    assert.equal((await invalidJson.json() as { error: { code: string } }).error.code, 'E_SANDBOX_BODY_INVALID');

    const unknownField = await fetch(`${url}/sandbox/run`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...runBody, extra: true }),
    });
    assert.equal(unknownField.status, 400);
    assert.equal((await unknownField.json() as { error: { code: string } }).error.code, SANDBOX_ERRORS.REQUEST_INVALID);
  });
});

test('sandbox http maps gateway refusals to status codes', async () => {
  const cases: Array<[string, number]> = [
    [SANDBOX_ERRORS.DISABLED, 503],
    [SANDBOX_ERRORS.UNAVAILABLE, 503],
    [SANDBOX_ERRORS.REQUEST_INVALID, 400],
    [SANDBOX_ERRORS.TIER_NOT_PRODUCTION, 400],
    [SANDBOX_ERRORS.PROVIDER_UNKNOWN, 404],
    [SANDBOX_ERRORS.REGISTRY_FROZEN, 409],
    [SANDBOX_ERRORS.CRASH, 502],
    [SANDBOX_ERRORS.LOCKED, 500],
  ];
  for (const [code, status] of cases) {
    const gateway = {
      run: async () => { throw new SandboxError(code, `refused ${code}`); },
    } as unknown as SandboxGateway;
    await withServer(gateway, {}, async (url) => {
      const response = await fetch(`${url}/sandbox/run`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(runBody),
      });
      assert.equal(response.status, status, code);
      assert.equal((await response.json() as { error: { code: string } }).error.code, code);
    });
  }
});

test('sandbox http maps unexpected non-Error rejections to 500 crash envelopes', async () => {
  const throwing = { run: async () => { throw 'boom'; } } as unknown as SandboxGateway;
  await withServer(throwing, {}, async (url) => {
    const response = await fetch(`${url}/sandbox/run`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(runBody),
    });
    assert.equal(response.status, 500);
    assert.deepEqual((await response.json() as { error: unknown }).error, { code: SANDBOX_ERRORS.CRASH, message: 'sandbox request failed' });
  });

  const erroring = { run: async () => { throw new Error('exploded'); } } as unknown as SandboxGateway;
  await withServer(erroring, {}, async (url) => {
    const response = await fetch(`${url}/sandbox/run`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(runBody),
    });
    assert.equal(response.status, 500);
    assert.deepEqual((await response.json() as { error: unknown }).error, { code: SANDBOX_ERRORS.CRASH, message: 'exploded' });
  });
});

test('sandbox http enforces the body limit across multiple chunks', async () => {
  const { gateway } = gatewayOf();
  await withServer(gateway, { maxBodyBytes: 32 }, async (url) => {
    const status = await new Promise<number>((resolve, reject) => {
      const parsed = new URL(url);
      const req = httpRequest({
        hostname: parsed.hostname, port: parsed.port, path: '/sandbox/run', method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.write('x'.repeat(20));
      req.write('y'.repeat(20));
      req.end();
    });
    assert.equal(status, 413);
  });
});

test('sandbox http survives a client that aborts mid-body', async () => {
  const { gateway } = gatewayOf();
  await withServer(gateway, {}, async (url) => {
    const parsed = new URL(url);
    await new Promise<void>((resolve) => {
      const req = httpRequest({
        hostname: parsed.hostname, port: parsed.port, path: '/sandbox/run', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '100' },
      });
      req.on('error', () => resolve());
      req.write('{"opId":');
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 20);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const health = await fetch(`${url}/sandbox/health`);
    assert.equal(health.status, 200);
  });
});

test('sandbox http handler validates its configuration at assembly time', () => {
  assert.throws(() => createSandboxHttpHandler({} as never), TypeError);
  assert.throws(() => createSandboxHttpHandler(null as never), TypeError);
  assert.throws(() => createSandboxHttpHandler('nope' as never), TypeError);
  const { gateway } = gatewayOf();
  assert.throws(
    () => createSandboxHttpHandler({ gateway, declaredTier: 'J', available: ['J'], profile: 'production' }),
    (error: unknown) => error instanceof SandboxError && error.code === SANDBOX_ERRORS.TIER_NOT_PRODUCTION,
  );
  const handler = createSandboxHttpHandler({ gateway, profile: 'development', declaredTier: 'J', available: ['J'] });
  assert.equal(typeof handler, 'function');
});

test('sandbox http server accepts explicit host and port options', async () => {
  const { gateway } = gatewayOf();
  const server = await startSandboxHttpServer({ gateway, host: '127.0.0.1', port: 0 });
  try {
    const health = await fetch(`${server.url}/sandbox/health`);
    assert.equal(health.status, 200);
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  } finally {
    await server.close();
  }
});
