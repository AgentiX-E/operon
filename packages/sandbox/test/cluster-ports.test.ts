import test from 'node:test';
import assert from 'node:assert/strict';
import { createCluster, createClusterServer } from '@agentix-e/operon-cluster';
import {
  createProviderRegistry, createSandboxGateway, createSandboxPortGroup, SANDBOX_ERRORS,
} from '../dist/index.js';

interface EnvelopeBody {
  results?: unknown[];
  applied?: number;
  degraded?: boolean;
  code?: string;
  status?: number;
}

function buildCluster(options: { enabled?: boolean } = {}) {
  const registry = createProviderRegistry();
  registry.register('p', {
    run: async (request: unknown) => {
      const record = request as { command: string[] };
      return { exitCode: 0, stdout: `ran ${record.command.join(' ')}`, stderr: '' };
    },
  });
  registry.freeze();
  const gateway = createSandboxGateway({
    registry,
    providerId: 'p',
    declaredTier: 'J+D',
    available: ['J+D'],
    enabled: options.enabled !== false,
  });
  const sandbox = createSandboxPortGroup({ gateway, registry });
  return createCluster({
    ports: { sandbox: { ...sandbox } },
    // `admin` implies `read`, and `audit` is granted alongside it so the
    // unwired operation table can address every /sandbox/* route.
    verify: (token: string) => (token === 'admin' ? { sub: 'u-1', tenant: null, scopes: ['admin', 'audit'] } : null),
  });
}

async function withCluster<T>(
  cluster: ReturnType<typeof createCluster>, body: (url: string) => Promise<T>,
): Promise<T> {
  const server = createClusterServer({ cluster, port: 0 });
  const { url } = await server.listen();
  try {
    return await body(url);
  } finally {
    await server.close();
  }
}

const auth = { authorization: 'Bearer admin' };
const post = (url: string, path: string, payload: unknown) => fetch(`${url}${path}`, {
  method: 'POST',
  headers: { ...auth, 'content-type': 'application/json' },
  body: JSON.stringify(payload),
});

test('cluster sandbox routes dispatch to the injected port group over a real socket', async () => {
  await withCluster(buildCluster(), async (url) => {
    const capabilities = await fetch(`${url}/sandbox/capabilities`, { headers: auth });
    assert.equal(capabilities.status, 200);
    const caps = await capabilities.json() as EnvelopeBody;
    const view = caps.results?.[0] as Record<string, unknown>;
    assert.equal(view.isolationTier, 'S3');
    assert.equal(view.effectiveTier, 'J+D');
    assert.deepEqual(view.providers, ['p']);

    const health = await fetch(`${url}/sandbox/health`, { headers: auth });
    assert.deepEqual((await health.json() as EnvelopeBody).results?.[0], {
      ok: true, status: 'ok', tiers: ['J', 'J+D', 'J+D+R'], isolationTiers: ['S0', 'S1', 'S2', 'S3', 'S4'],
    });

    const run = await post(url, '/sandbox/run', { opId: 'op-1', command: ['echo', 'hi'] });
    assert.equal(run.status, 200);
    const ran = (await run.json() as EnvelopeBody).results?.[0] as Record<string, unknown>;
    assert.equal(ran.exitCode, 0);
    assert.equal(ran.stdout, 'ran echo hi');
    assert.equal(ran.providerId, 'p');

    const resolved = await post(url, '/sandbox/resolve', { isolationTier: 'S2' });
    assert.equal(resolved.status, 200);
    assert.equal(((await resolved.json() as EnvelopeBody).results?.[0] as Record<string, unknown>).providerTier, 'J+D');

    // Operations the gateway cannot back stay explicitly unwired rather than
    // pretending to succeed.
    const unwired = await post(url, '/sandbox/packages/materialize', { digest: 'x' });
    assert.equal(unwired.status, 500);
    assert.equal((await unwired.json() as EnvelopeBody).code, 'E_CLUSTER_NOT_WIRED');
  });
});

test('cluster sandbox refusals keep their domain codes and transport statuses', async () => {
  await withCluster(buildCluster(), async (url) => {
    const invalid = await post(url, '/sandbox/run', { opId: 'op-1', command: [], extra: 1 });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json() as EnvelopeBody).code, SANDBOX_ERRORS.REQUEST_INVALID);

    const unknownTier = await post(url, '/sandbox/resolve', { isolationTier: 'S9' });
    assert.equal(unknownTier.status, 400);
    assert.equal((await unknownTier.json() as EnvelopeBody).code, SANDBOX_ERRORS.REQUEST_INVALID);

    const productionJ = await post(url, '/sandbox/resolve', { isolationTier: 'S0' });
    assert.equal(productionJ.status, 400);
    assert.equal((await productionJ.json() as EnvelopeBody).code, SANDBOX_ERRORS.TIER_NOT_PRODUCTION);

    const missingTier = await post(url, '/sandbox/resolve', {});
    assert.equal(missingTier.status, 400);

    const anonymous = await fetch(`${url}/sandbox/health`);
    assert.equal(anonymous.status, 401);
  });
});

test('every sandbox route the gateway cannot back stays explicitly unwired', async () => {
  const ops: Array<readonly [string, string, boolean]> = [
    ['GET', '/sandbox/run/op-1', false],
    ['POST', '/sandbox/hosted/run', true],
    ['POST', '/sandbox/packages/materialize', true],
    ['GET', '/sandbox/artifacts/abc123', false],
    ['POST', '/sandbox/policies/egress/check', true],
    ['POST', '/sandbox/approvals/int-1', true],
    ['GET', '/sandbox/audit', false],
    ['POST', '/sandbox/replay', true],
    ['GET', '/sandbox/stream', false],
  ];
  await withCluster(buildCluster(), async (url) => {
    for (const [method, path, hasBody] of ops) {
      const response = await fetch(`${url}${path}`, {
        method,
        headers: { ...auth, ...(hasBody ? { 'content-type': 'application/json' } : {}) },
        ...(hasBody ? { body: JSON.stringify({ opId: 'op-1' }) } : {}),
      });
      assert.equal(response.status, 500, `${method} ${path}`);
      const body = await response.json() as EnvelopeBody;
      assert.equal(body.code, 'E_CLUSTER_NOT_WIRED', `${method} ${path}`);
    }
  });
});

test('a disabled gateway surfaces as 503 through the cluster route', async () => {
  await withCluster(buildCluster({ enabled: false }), async (url) => {
    const response = await post(url, '/sandbox/run', { opId: 'op-1', command: ['echo', 'hi'] });
    assert.equal(response.status, 503);
    const body = await response.json() as EnvelopeBody;
    assert.equal(body.code, SANDBOX_ERRORS.DISABLED);
  });
});
