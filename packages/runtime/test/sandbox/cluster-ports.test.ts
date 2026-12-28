import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCluster, createClusterServer } from '@agentix-e/operon-cluster';
import {
  createApprovalAuthority, createProviderRegistry, createSandboxGateway, createSandboxPortGroup,
  SANDBOX_ERRORS,
} from '../../dist/sandbox/index.js';

interface EnvelopeBody {
  results?: unknown[];
  applied?: number;
  degraded?: boolean;
  code?: string;
  status?: number;
}

interface ClusterOptions {
  enabled?: boolean;
  approvals?: ReturnType<typeof createApprovalAuthority>;
  claimDir?: string;
}

function buildCluster(options: ClusterOptions = {}) {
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
  const sandbox = createSandboxPortGroup({
    gateway,
    registry,
    materialize: (digest: string) => ({ digest, files: [`pkg/${digest}`] }),
    artifacts: { get: (digest: string) => (digest === 'd1' ? { bytes: 'AAA' } : undefined) },
    egress: { authorize: (args: unknown) => ({ allowed: true, args }) },
    approvals: options.approvals,
    claimDir: options.claimDir,
  });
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
const resultOf = async (response: Response): Promise<Record<string, unknown>> => {
  const body = await response.json() as EnvelopeBody;
  return body.results?.[0] as Record<string, unknown>;
};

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

test('no sandbox route is left unwired and unwired optional ports keep named refusals', async () => {
  const ops: Array<readonly [string, string, unknown]> = [
    ['GET', '/sandbox/run/op-1', null],
    ['POST', '/sandbox/hosted/run', { opId: 'op-h', command: ['echo', 'hi'] }],
    ['POST', '/sandbox/packages/materialize', { digest: 'sha256:abc' }],
    ['GET', '/sandbox/artifacts/d1', null],
    ['POST', '/sandbox/policies/egress/check', { runId: 'r1', url: 'https://example.com' }],
    ['GET', '/sandbox/audit', null],
    ['POST', '/sandbox/replay', { opId: 'op-1' }],
    ['GET', '/sandbox/stream', null],
  ];
  await withCluster(buildCluster(), async (url) => {
    const run = await post(url, '/sandbox/run', { opId: 'op-1', command: ['echo', 'hi'] });
    assert.equal(run.status, 200);

    for (const [method, path, body] of ops) {
      const response = await fetch(`${url}${path}`, {
        method,
        headers: { ...auth, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(response.status, 200, `${method} ${path}`);
      assert.notEqual(response.headers.get('content-type'), 'application/problem+json', `${method} ${path}`);
    }

    const status = await fetch(`${url}/sandbox/run/op-1`, { headers: auth });
    const view = await resultOf(status);
    assert.equal(view.opId, 'op-1');
    assert.equal(view.state, 'completed');
    assert.equal((view.result as Record<string, unknown>).stdout, 'ran echo hi');

    const replayed = await resultOf(await post(url, '/sandbox/replay', { opId: 'op-1' }));
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.result, view.result);

    const materialized = await resultOf(await post(url, '/sandbox/packages/materialize', { digest: 'sha256:abc' }));
    assert.deepEqual(materialized, {
      materialized: true, digest: 'sha256:abc', result: { digest: 'sha256:abc', files: ['pkg/sha256:abc'] },
    });
    assert.deepEqual(await resultOf(await fetch(`${url}/sandbox/artifacts/d1`, { headers: auth })), {
      digest: 'd1', artifact: { bytes: 'AAA' },
    });
    assert.deepEqual(await resultOf(await post(url, '/sandbox/policies/egress/check', {
      runId: 'r1', url: 'https://example.com',
    })), { decision: { allowed: true, args: { runId: 'r1', url: 'https://example.com' } } });

    const audit = await resultOf(await fetch(`${url}/sandbox/audit`, { headers: auth }));
    assert.equal(audit.head, 6);
    assert.equal((audit.entries as unknown[]).length, 6);

    const stream = await fetch(`${url}/sandbox/stream`, { headers: auth });
    assert.equal(stream.headers.get('content-type'), 'text/event-stream');
    const frames = await stream.text();
    assert.match(frames, /id: 6\nevent: sandbox\.audit\ndata: \{/);
    assert.match(frames, /"op":"sandbox\.materialize"/);

    const unknown = await fetch(`${url}/sandbox/run/missing`, { headers: auth });
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json() as EnvelopeBody).code, SANDBOX_ERRORS.RUN_UNKNOWN);

    const hosted = await post(url, '/sandbox/hosted/run', { opId: 'op-h2', command: ['x'], network: 'egress' });
    assert.equal(hosted.status, 403);
    assert.equal((await hosted.json() as EnvelopeBody).code, SANDBOX_ERRORS.HOSTED_FORBIDDEN);

    const unknownArtifact = await fetch(`${url}/sandbox/artifacts/missing`, { headers: auth });
    assert.equal(unknownArtifact.status, 404);
    assert.equal((await unknownArtifact.json() as EnvelopeBody).code, SANDBOX_ERRORS.ARTIFACT_UNKNOWN);
  });

  const base = createSandboxPortGroup({
    gateway: createSandboxGateway({
      registry: (() => {
        const registry = createProviderRegistry();
        registry.register('p', { run: async () => ({ exitCode: 0 }) });
        registry.freeze();
        return registry;
      })(),
      providerId: 'p',
      declaredTier: 'J+D',
      available: ['J+D'],
    }),
  });
  const cluster = createCluster({
    ports: { sandbox: { ...base } },
    verify: () => ({ sub: 'u-1', tenant: null, scopes: ['admin', 'audit'] }),
  });
  await withCluster(cluster, async (url) => {
    const unwired: Array<readonly [string, string, unknown, string]> = [
      ['POST', '/sandbox/packages/materialize', { digest: 'd' }, SANDBOX_ERRORS.MATERIALIZER_UNWIRED],
      ['GET', '/sandbox/artifacts/d', null, SANDBOX_ERRORS.ARTIFACT_STORE_UNWIRED],
      ['POST', '/sandbox/policies/egress/check', { runId: 'r', url: 'https://example.com' }, SANDBOX_ERRORS.EGRESS_UNWIRED],
      ['POST', '/sandbox/approvals/int-1', {}, SANDBOX_ERRORS.APPROVAL_UNWIRED],
    ];
    for (const [method, path, body, code] of unwired) {
      const response = await fetch(`${url}${path}`, {
        method,
        headers: { ...auth, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(response.status, 503, `${method} ${path}`);
      assert.equal((await response.json() as EnvelopeBody).code, code, `${method} ${path}`);
    }
  });
});

test('the approval route redeems a one-time token and maps replay and mismatch', async () => {
  const approvals = createApprovalAuthority({ secret: 'secret' });
  const claimDir = mkdtempSync(join(tmpdir(), 'operon-cluster-claims-'));
  await withCluster(buildCluster({ approvals, claimDir }), async (url) => {
    const token = approvals.mint({ interruptId: 'int-1', commandDigest: 'cmd', expiresAtTick: 5, nonce: 'n1' });
    const body = { token, commandDigest: 'cmd', nowTick: 1 };
    const approved = await post(url, '/sandbox/approvals/int-1', body);
    assert.equal(approved.status, 200);
    assert.deepEqual(await resultOf(approved), { ok: true, interruptId: 'int-1', nonce: 'n1' });

    const replay = await post(url, '/sandbox/approvals/int-1', body);
    assert.equal(replay.status, 409);
    assert.equal((await replay.json() as EnvelopeBody).code, SANDBOX_ERRORS.APPROVAL_REPLAY);

    const other = approvals.mint({ interruptId: 'int-2', commandDigest: 'cmd', expiresAtTick: 5, nonce: 'n2' });
    const mismatch = await post(url, '/sandbox/approvals/int-1', { token: other, commandDigest: 'cmd', nowTick: 1 });
    assert.equal(mismatch.status, 403);
    assert.equal((await mismatch.json() as EnvelopeBody).code, SANDBOX_ERRORS.APPROVAL_MISMATCH);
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
