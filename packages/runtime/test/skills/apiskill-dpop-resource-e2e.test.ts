import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS,
  evaluateSkill, executeReleasedSkill, buildReleaseChangeSet, evaluationIsCurrent,
  executionIsCurrent, createOAuth2TokenSource, createOAuth2DpopTokenFetcher,
  dpopResourceHeaders, fingerprintCredential, createStaffProxy, createStaffProxyClient,
} from '../../dist/skills/index.js';
import type { OAuth2DpopTokenRequest, OAuth2DpopTokenResponse } from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createDpopProver, generateDpopKeyPair, createMemoryWhitelistStore, createEgressPolicy } = __sandbox;

const FIXTURE = fileURLToPath(new URL('./fixtures/dpop-resource-server.mjs', import.meta.url));

type Stats = {
  tokenRequests: number;
  tokenGrants: number;
  resourceRequests: number;
  challenges: number;
  allowed: number;
  rejected: Record<string, number>;
};

type HttpResult = { status: number; headers: Record<string, string>; body: unknown };

function httpCall(
  port: number, path: string, options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const body = options.body ?? null;
    const headers: Record<string, string | number> = {
      ...options.headers, connection: 'close',
    };
    if (body !== null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(body);
    }
    const client = httpRequest({
      hostname: '127.0.0.1',
      port,
      path,
      method: options.method ?? 'GET',
      headers,
      timeout: 5000,
    }, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* keep text */ }
        const flat: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) {
          if (typeof value === 'string') flat[name] = value;
        }
        resolve({ status: res.statusCode ?? 0, headers: flat, body: parsed });
      });
    });
    client.on('timeout', () => client.destroy(new Error('timed out')));
    client.on('error', reject);
    if (body !== null) client.write(body);
    client.end();
  });
}

async function startFixture(): Promise<{
  port: number; child: ChildProcess; stats: () => Promise<Stats>; stop: () => Promise<void>;
}> {
  const child = spawn(process.execPath, [FIXTURE], {
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const port = await new Promise<number>((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error(`fixture did not start: ${stderr}`)), 10_000);
    child.stdout!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (const line of buffer.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed) as { ready?: boolean; port?: number };
          if (parsed.ready === true && typeof parsed.port === 'number') {
            clearTimeout(timer);
            resolve(parsed.port);
          }
        } catch { /* wait for more output */ }
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`fixture exited early with ${code}: ${stderr}`));
    });
  });
  return {
    port,
    child,
    stats: async () => (await httpCall(port, '/__stats')).body as Stats,
    stop: () => new Promise<void>((resolve) => {
      if (child.exitCode !== null) { resolve(); return; }
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
      setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000).unref();
    }),
  };
}

function orderSkill(auth: unknown) {
  const catalog = {
    operations: [
      { operationId: 'readResource', method: 'GET', pathTemplate: '/resource', summary: 'Read resource', auth },
      {
        operationId: 'confirmResource', method: 'POST', pathTemplate: '/resource/confirm',
        summary: 'Confirm resource', auth,
      },
    ],
    environments: {
      'non-prod': { baseUrl: '' },
      prod: { baseUrl: '' },
    },
  };
  const skill = {
    schema: API_SKILL_SCHEMA,
    name: 'dpop-resource-flow',
    version: '1.0.0',
    inputs: {},
    steps: [
      {
        stepId: 'read',
        operationId: 'readResource',
        method: 'GET',
        path: '/resource',
        inputs: { path: {}, query: {}, body: {} },
        extract: { outputs: { id: 'body.id' } },
        successCriteria: [],
        onSuccess: [],
        onFailure: [],
      },
      {
        stepId: 'confirm',
        operationId: 'confirmResource',
        method: 'POST',
        path: '/resource/confirm',
        inputs: { path: {}, query: {}, body: {} },
        extract: { outputs: { id: 'body.id' } },
        successCriteria: [],
        onSuccess: [],
        onFailure: [],
      },
    ],
  };
  return { skill, catalog };
}

type TransportRequest = {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
};

test('dpop resource client, staff proxy and independent resource server pass RFC 9449 checks end to end', async () => {
  const fixture = await startFixture();
  try {
    const { port } = fixture;
    const publicHost = `api.dpop.test:${port}`;
    const clientKeys = generateDpopKeyPair('EdDSA');
    const attackerKeys = generateDpopKeyPair('ES256');
    const clientProver = createDpopProver({ privateKey: clientKeys.privateKey });
    const attackerProver = createDpopProver({ privateKey: attackerKeys.privateKey });

    const issuedTokens: string[] = [];
    const fetchToken = async (request: OAuth2DpopTokenRequest): Promise<OAuth2DpopTokenResponse> => {
      const response = await httpCall(port, '/oauth/token', {
        method: 'POST',
        headers: { dpop: request.dpopProof },
        body: JSON.stringify({ credential_id: request.credentialId, now: request.now }),
      });
      if (response.status !== 200) {
        throw new Error(`token endpoint returned ${response.status}`);
      }
      const payload = response.body as { access_token: string; expires_in: number };
      issuedTokens.push(payload.access_token);
      return {
        accessToken: payload.access_token,
        expiresAt: request.now + payload.expires_in * 1000,
      };
    };
    const oauth = createOAuth2TokenSource({
      fetchToken: createOAuth2DpopTokenFetcher({
        endpoint: `http://127.0.0.1:${port}/oauth/token`,
        dpop: clientProver,
        fetch: fetchToken,
      }),
      now: () => Date.now(),
    });

    // The real product transport stack, with test hostnames resolved to the
    // fixture process and the logical Host preserved as a reverse proxy would.
    const transport = {
      request(req: TransportRequest) {
        return new Promise((resolve, reject) => {
          const url = new URL(req.url);
          const body = req.body === null || req.body === undefined
            ? null
            : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
          const headers: Record<string, string | number> = {
            ...req.headers, host: url.host, connection: 'close',
          };
          if (body !== null) {
            headers['content-type'] = headers['content-type'] ?? 'application/json';
            headers['content-length'] = Buffer.byteLength(body);
          }
          const client = httpRequest({
            hostname: '127.0.0.1',
            port,
            path: `${url.pathname}${url.search}`,
            method: req.method,
            headers,
            timeout: req.timeoutMs as number,
          }, (res: IncomingMessage) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              let parsed: unknown = text;
              try { parsed = JSON.parse(text); } catch { /* keep text */ }
              const flat: Record<string, string> = {};
              for (const [name, value] of Object.entries(res.headers)) {
                if (typeof value === 'string') flat[name] = value;
              }
              resolve({ status: res.statusCode, headers: flat, body: parsed });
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

    const store = createMemoryWhitelistStore();
    store.upsert({
      host: 'api.dpop.test',
      port,
      methods: ['GET', 'POST'],
      expiresAt: null,
      grantedBy: 'e2e',
      note: 'dpop resource e2e',
    });
    const policy = createEgressPolicy({ store, ask: () => ({ decision: 'deny' }), now: () => Date.now() });
    const proxy = createStaffProxy({
      policy,
      transport,
      credentials: { alice: fingerprintCredential('alice', 'good') },
      now: () => Date.now(),
    });
    assert.equal(proxy.open({ sessionId: 'e2e-dpop', principal: 'alice', token: 'good' }).ok, true);
    const client = createStaffProxyClient(proxy, { sessionId: 'e2e-dpop' });

    const { skill, catalog } = orderSkill({ credential: 'api' });
    const nonProd = {
      ...catalog,
      environments: {
        'non-prod': { baseUrl: `http://${publicHost}/v1` },
        prod: { baseUrl: `http://${publicHost}/v1` },
      },
    };
    const registry = { api: { type: 'oauth2', dpop: true } };

    const evaluation = await evaluateSkill({
      skill, catalog: nonProd, inputs: {}, credentials: registry, oauth, dpop: clientProver, proxy: client,
    });
    assert.equal(evaluation.pass, true);
    assert.equal(evaluation.error, null);
    assert.equal(evaluation.trace.length, 2);
    assert.equal(evaluation.trace[0]!.attempts, 2);
    assert.equal(evaluation.trace[1]!.attempts, undefined);
    const serialized = JSON.stringify(evaluation);
    assert.equal(serialized.includes(issuedTokens[0]!), false);
    for (const match of serialized.matchAll(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g)) {
      assert.fail(`evaluation leaked a proof JWT: ${match[0]}`);
    }

    const afterEvaluation = await fixture.stats();
    assert.equal(afterEvaluation.tokenRequests, 1);
    assert.equal(afterEvaluation.tokenGrants, 1);
    assert.equal(afterEvaluation.resourceRequests, 3);
    assert.equal(afterEvaluation.challenges, 1);
    assert.equal(afterEvaluation.allowed, 2);
    assert.deepEqual(afterEvaluation.rejected, { nonce: 1 });

    // The released Prod execution shares the cached DPoP-bound token and
    // rediscovers the rotated nonce through one challenge.
    assert.equal(evaluationIsCurrent(evaluation, skill, nonProd), true);
    const changeSet = buildReleaseChangeSet({
      skill, catalog: nonProd, evaluation, requestedBy: 'analyst', at: '2026-12-27T00:00:00Z',
    });
    const execution = await executeReleasedSkill({
      skill, catalog: nonProd, changeSet, inputs: {}, credentials: registry, oauth, dpop: clientProver,
      proxy: client,
    });
    assert.equal(execution.ok, true);
    assert.equal(execution.trace.length, 2);
    assert.equal(execution.trace[0]!.attempts, 2);
    assert.equal(executionIsCurrent(execution, skill, nonProd, changeSet), true);
    const afterExecution = await fixture.stats();
    assert.equal(afterExecution.tokenRequests, 1);
    assert.equal(afterExecution.tokenGrants, 1);
    assert.equal(afterExecution.resourceRequests, 6);
    assert.equal(afterExecution.challenges, 2);
    assert.equal(afterExecution.allowed, 4);

    // A stolen token presented with another key is rejected on the jkt binding.
    const stolen = issuedTokens[0]!;
    const resourceUrl = `http://${publicHost}/v1/resource`;
    const wrongKey = dpopResourceHeaders({
      dpop: attackerProver, accessToken: stolen, method: 'GET', url: resourceUrl,
    });
    const stolenAttempt = await httpCall(port, '/v1/resource', {
      method: 'GET',
      headers: {
        host: publicHost,
        authorization: wrongKey.authorization,
        dpop: wrongKey.dpop,
      },
    });
    assert.equal(stolenAttempt.status, 401);
    assert.equal(stolenAttempt.headers['www-authenticate'], 'DPoP error="invalid_token"');
    assert.deepEqual(stolenAttempt.body, { error: 'invalid_token' });

    // A DPoP-bound token downgraded to Bearer is refused.
    const downgrade = await httpCall(port, '/v1/resource', {
      method: 'GET',
      headers: { host: publicHost, authorization: `Bearer ${stolen}` },
    });
    assert.equal(downgrade.status, 401);
    assert.equal(downgrade.headers['www-authenticate'], 'DPoP error="invalid_token"');

    // A resource request without a proof is refused as a malformed DPoP attempt.
    const noProof = await httpCall(port, '/v1/resource', {
      method: 'GET',
      headers: { host: publicHost, authorization: `DPoP ${stolen}` },
    });
    assert.equal(noProof.status, 401);
    assert.equal(noProof.headers['www-authenticate'], 'DPoP error="invalid_dpop_proof"');

    // A nonce challenge, one accepted request with that nonce, then a replay of
    // the exact proof: the jti window refuses it even though the nonce rotated.
    const first = dpopResourceHeaders({
      dpop: clientProver, accessToken: stolen, method: 'GET', url: resourceUrl,
    });
    const challenge = await httpCall(port, '/v1/resource', {
      method: 'GET',
      headers: { host: publicHost, authorization: first.authorization, dpop: first.dpop },
    });
    assert.equal(challenge.status, 401);
    const nonce = challenge.headers['dpop-nonce']!;
    assert.match(challenge.headers['www-authenticate'] ?? '', /error="use_dpop_nonce"/);
    const accepted = dpopResourceHeaders({
      dpop: clientProver, accessToken: stolen, method: 'GET', url: resourceUrl, nonce,
    });
    const okResponse = await httpCall(port, '/v1/resource', {
      method: 'GET',
      headers: { host: publicHost, authorization: accepted.authorization, dpop: accepted.dpop },
    });
    assert.equal(okResponse.status, 200);
    assert.deepEqual(okResponse.body, { id: 'res-1' });
    assert.notEqual(okResponse.headers['dpop-nonce'], nonce);
    const replay = await httpCall(port, '/v1/resource', {
      method: 'GET',
      headers: { host: publicHost, authorization: accepted.authorization, dpop: accepted.dpop },
    });
    assert.equal(replay.status, 401);
    assert.equal(replay.headers['www-authenticate'], 'DPoP error="invalid_dpop_proof"');

    const finalStats = await fixture.stats();
    assert.equal(finalStats.tokenRequests, 1);
    assert.equal(finalStats.resourceRequests, 12);
    assert.equal(finalStats.allowed, 5);
    assert.equal(finalStats.challenges, 3);
    assert.deepEqual(finalStats.rejected, {
      nonce: 3, binding: 1, downgrade: 1, 'proof-missing': 1, replay: 1,
    });
    assert.equal(proxy.auditJsonl().includes(stolen), false);
    assert.equal(proxy.auditJsonl().includes('eyJ'), false);
    assert.equal(API_SKILL_ERRORS.INPUT, 'E_API_SKILL_INPUT');
  } finally {
    await fixture.stop();
  }
});
