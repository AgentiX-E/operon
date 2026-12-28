import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  dpopResourceChallenge, dpopResourceHeaders, dpopResourceNonce,
} from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createDpopProver, createDpopResourceServer, generateDpopKeyPair } = __sandbox;

interface HttpResult {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: { ok?: boolean; principal?: Record<string, unknown> };
}

test('API-skill DPoP client helpers interoperate with the sandbox resource server', async () => {
  const prover = createDpopProver({ privateKey: generateDpopKeyPair('ES256').privateKey });
  const resourceServer = createDpopResourceServer({
    tokens: (token) => (token === 'interop-token'
      ? { subject: 'interop-user', jkt: prover.jkt }
      : null),
    nonces: true,
  });
  const httpServer = createServer((req, res) => {
    const address = httpServer.address() as AddressInfo;
    const host = req.headers.host ?? `127.0.0.1:${address.port}`;
    const decision = resourceServer.authorize({
      method: req.method as string,
      url: `http://${host}${req.url as string}`,
      headers: req.headers,
    });
    res.writeHead(decision.ok ? 200 : decision.status, {
      ...decision.headers,
      'content-type': 'application/json',
    });
    res.end(JSON.stringify(decision.ok
      ? { ok: true, principal: decision.principal }
      : { ok: false, error: decision.error }));
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}/orders?status=open#top`;
  const call = (headers: Record<string, string>): Promise<HttpResult> => new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/orders?status=open',
      method: 'GET',
      headers,
    }, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const flat: Record<string, string> = {};
        for (const [name, value] of Object.entries(res.headers)) {
          if (typeof value === 'string') flat[name] = value;
        }
        resolve({
          status: res.statusCode ?? 0,
          headers: flat,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as HttpResult['body'],
        });
      });
    });
    req.on('error', reject);
    req.end();
  });

  try {
    const initial = dpopResourceHeaders({
      dpop: prover, accessToken: 'interop-token', method: 'GET', url,
    });
    const challenge = await call({ ...initial });
    assert.equal(challenge.status, 401);
    const nonce1 = dpopResourceChallenge(challenge);
    assert.match(nonce1 as string, /^[A-Za-z0-9._~-]{16,128}$/);
    assert.equal(dpopResourceNonce(challenge), nonce1);

    const acceptedHeaders = dpopResourceHeaders({
      dpop: prover, accessToken: 'interop-token', method: 'GET', url, nonce: nonce1 as string,
    });
    const accepted = await call({ ...acceptedHeaders });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.ok, true);
    assert.equal(accepted.body.principal?.subject, 'interop-user');
    assert.equal(dpopResourceChallenge(accepted), null);
    const nonce2 = dpopResourceNonce(accepted);
    assert.match(nonce2 as string, /^[A-Za-z0-9._~-]{16,128}$/);
    assert.notEqual(nonce2, nonce1);

    // Replaying the used nonce triggers a fresh challenge (the old nonce is
    // gone); the client helper reads it and recovers with a new proof.
    const stale = await call({ ...acceptedHeaders });
    assert.equal(stale.status, 401);
    const nonce3 = dpopResourceChallenge(stale);
    assert.match(nonce3 as string, /^[A-Za-z0-9._~-]{16,128}$/);
    assert.notEqual(nonce3, nonce2);
    const recovered = await call({
      ...dpopResourceHeaders({
        dpop: prover, accessToken: 'interop-token', method: 'GET', url, nonce: nonce3 as string,
      }),
    });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.principal?.subject, 'interop-user');
  } finally {
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections();
    });
  }
});
