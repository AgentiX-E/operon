import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';
import { request as httpRequest, createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  API_SKILL_ERRORS, createOAuth2TokenSource, createOAuth2DpopTokenFetcher,
  OAuth2DpopNonceChallenge, OAUTH2_DPOP_DEFAULTS, OAUTH2_DPOP_MAX_NONCE_RETRIES,
} from '../../dist/skills/index.js';
import type {
  OAuth2DpopTokenRequest, OAuth2DpopTokenResponse, OAuth2RefreshTokenWriteback,
  OAuth2TokenLease, OAuth2TokenRequest,
} from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createDpopProver, generateDpopKeyPair } = __sandbox;

const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;
const isInput = (err: unknown): boolean => codeOf(err) === API_SKILL_ERRORS.INPUT;
const missingRef = (ref: string) => (err: unknown): boolean =>
  codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
  && (err as { details: { ref: string } }).details.ref === ref;

type Hit = {
  dpop: string | undefined;
  header: { alg?: string; typ?: string; jwk?: Record<string, unknown> } | null;
  payload: { htm?: string; htu?: string; nonce?: string; jti?: string; ath?: string } | null;
  body: { credential_id?: string; refresh_token?: string };
  role: 'challenge' | 'grant' | 'rejected';
  reason?: string;
};

type DpopServerOptions = {
  alg: 'EdDSA' | 'ES256';
  publicKeyPem: string;
  challenges?: number;
};

async function withDpopTokenServer({ alg, publicKeyPem, challenges = 1 }: DpopServerOptions) {
  const exportedJwk = createPublicKey(publicKeyPem).export({ format: 'jwk' }) as unknown as
    Record<string, unknown>;
  const hits: Hit[] = [];
  const seenJti = new Set<string>();
  let challengeRemaining = challenges;
  let nonce: string | undefined;
  let issued = 0;
  let port = 0;
  const htu = () => `http://127.0.0.1:${port}/oauth/token`;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Hit['body'];
      const dpop = typeof req.headers.dpop === 'string' ? req.headers.dpop : undefined;
      const hit: Hit = { dpop, header: null, payload: null, body, role: 'rejected' };
      hits.push(hit);
      const reject = (status: number, error: string, reason: string) => {
        hit.reason = reason;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error }));
      };
      if (req.method !== 'POST' || req.url !== '/oauth/token') {
        reject(404, 'not_found', 'route');
        return;
      }
      if (dpop === undefined) {
        reject(400, 'invalid_dpop_proof', 'missing-proof');
        return;
      }
      const parts = dpop.split('.');
      if (parts.length !== 3) {
        reject(400, 'invalid_dpop_proof', 'malformed-proof');
        return;
      }
      const [h, p, s] = parts as [string, string, string];
      const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as NonNullable<Hit['header']>;
      const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as NonNullable<Hit['payload']>;
      hit.header = header;
      hit.payload = payload;
      if (header.typ !== 'dpop+jwt' || header.alg !== alg) {
        reject(400, 'invalid_dpop_proof', 'header');
        return;
      }
      if (header.jwk === undefined
        || header.jwk.kty !== exportedJwk.kty || header.jwk.crv !== exportedJwk.crv
        || header.jwk.x !== exportedJwk.x || header.jwk.y !== exportedJwk.y) {
        reject(400, 'invalid_dpop_proof', 'jwk');
        return;
      }
      const key = createPublicKey(publicKeyPem);
      const ok = alg === 'ES256'
        ? verifySignature('sha256', Buffer.from(`${h}.${p}`), {
          key, dsaEncoding: 'ieee-p1363',
        }, Buffer.from(s, 'base64url'))
        : verifySignature(null, Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'));
      if (!ok) {
        reject(400, 'invalid_dpop_proof', 'signature');
        return;
      }
      if (payload.htm !== 'POST' || payload.htu !== htu()) {
        reject(400, 'invalid_dpop_proof', 'binding');
        return;
      }
      if (payload.ath !== undefined) {
        reject(400, 'invalid_dpop_proof', 'ath');
        return;
      }
      if (typeof payload.jti !== 'string' || seenJti.has(payload.jti)) {
        reject(400, 'invalid_dpop_proof', 'replay');
        return;
      }
      seenJti.add(payload.jti);
      if (challengeRemaining > 0) {
        challengeRemaining -= 1;
        hit.role = 'challenge';
        nonce = `server-challenge-nonce.${'0'.repeat(8)}${challengeRemaining}`;
        res.writeHead(400, {
          'content-type': 'application/json',
          'dpop-nonce': nonce,
        });
        res.end(JSON.stringify({ error: 'use_dpop_nonce' }));
        return;
      }
      if (nonce === undefined || payload.nonce !== nonce) {
        reject(401, 'invalid_dpop_nonce', 'nonce');
        return;
      }
      hit.role = 'grant';
      issued += 1;
      nonce = `rotated-nonce-${issued}-abcdefghij`;
      res.writeHead(200, {
        'content-type': 'application/json',
        'dpop-nonce': nonce,
      });
      res.end(JSON.stringify({
        access_token: `at-${issued}`,
        token_type: 'DPoP',
        expires_in: 3600,
        refresh_token: `rt-${issued}`,
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as AddressInfo).port;
  return {
    port,
    endpoint: `http://127.0.0.1:${port}/oauth/token`,
    hits,
    close: () => new Promise<void>((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** Real HTTP fetcher that sends the DPoP proof and translates the nonce challenge. */
function httpDpopFetcher(port: number) {
  return (request: OAuth2DpopTokenRequest): Promise<OAuth2DpopTokenResponse> => new Promise(
    (resolve, reject) => {
      const payload = JSON.stringify({
        credential_id: request.credentialId,
        now: request.now,
        ...(request.refreshToken === undefined ? {} : { refresh_token: request.refreshToken }),
      });
      const client = httpRequest({
        hostname: '127.0.0.1',
        port,
        path: '/oauth/token',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          dpop: request.dpopProof,
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const headerNonce = res.headers['dpop-nonce'];
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch (error) {
            reject(error);
            return;
          }
          if (res.statusCode === 400 && parsed.error === 'use_dpop_nonce'
            && typeof headerNonce === 'string') {
            reject(new OAuth2DpopNonceChallenge(headerNonce));
            return;
          }
          if (res.statusCode !== 200) {
            reject(new Error(`unexpected token endpoint status ${String(res.statusCode)}: ${text}`));
            return;
          }
          resolve({
            accessToken: parsed.access_token as string,
            expiresAt: request.now + (parsed.expires_in as number) * 1000,
            ...(typeof parsed.refresh_token === 'string' ? { refreshToken: parsed.refresh_token } : {}),
            ...(typeof headerNonce === 'string' ? { dpopNonce: headerNonce } : {}),
          });
        });
      });
      client.on('error', reject);
      client.end(payload);
    },
  );
}

async function runSourceFlow(alg: 'EdDSA' | 'ES256') {
  let clock = 1_000_000;
  const keys = generateDpopKeyPair(alg);
  const prover = createDpopProver({ privateKey: keys.privateKey, now: () => clock });
  const server = await withDpopTokenServer({ alg, publicKeyPem: keys.publicKey, challenges: 1 });
  const writes: OAuth2RefreshTokenWriteback[] = [];
  const wrapped = createOAuth2DpopTokenFetcher({
    endpoint: server.endpoint,
    dpop: prover,
    fetch: httpDpopFetcher(server.port),
  });
  const source = createOAuth2TokenSource({
    fetchToken: wrapped,
    refreshSkewMs: 1000,
    now: () => clock,
    writeRefreshToken: (writeback: OAuth2RefreshTokenWriteback) => { writes.push(writeback); },
  });
  try {
    assert.equal(await source.token('svc'), 'at-1');
    assert.equal(server.hits.length, 2);
    const [first, retry] = server.hits as [Hit, Hit];
    assert.equal(first.role, 'challenge');
    assert.equal(first.payload?.nonce, undefined);
    assert.equal(first.payload?.htm, 'POST');
    assert.equal(first.payload?.htu, server.endpoint);
    assert.equal(first.payload?.ath, undefined);
    assert.equal(retry.role, 'grant');
    assert.equal(retry.payload?.nonce, 'server-challenge-nonce.000000000');
    assert.notEqual(retry.payload?.jti, first.payload?.jti);
    assert.notEqual(retry.dpop, first.dpop);
    assert.equal(retry.header?.alg, alg);
    assert.equal(retry.body.credential_id, 'svc');
    assert.equal(retry.body.refresh_token, undefined);
    assert.deepEqual(writes, [{ credentialId: 'svc', refreshToken: 'rt-1', now: 1_000_000 }]);

    // Past expiry the source sends the persisted refresh token and the fetcher
    // reuses the rotated nonce supplied by the previous successful response.
    clock += 3_600_000;
    assert.equal(await source.token('svc'), 'at-2');
    assert.equal(server.hits.length, 3);
    const rotated = server.hits[2] as Hit;
    assert.equal(rotated.role, 'grant');
    assert.equal(rotated.payload?.nonce, 'rotated-nonce-1-abcdefghij');
    assert.equal(rotated.body.refresh_token, 'rt-1');
    assert.equal(rotated.payload?.htu, server.endpoint);
    assert.deepEqual(writes[1], { credentialId: 'svc', refreshToken: 'rt-2', now: 4_600_000 });
    assert.equal(await source.token('svc'), 'at-2');
    assert.equal(server.hits.length, 3);
  } finally {
    await server.close();
  }
}

test('oauth2 token endpoint DPoP flow uses ES256 proofs, nonce challenge retry and nonce rotation', async () => {
  assert.equal(Object.isFrozen(OAUTH2_DPOP_DEFAULTS), true);
  assert.deepEqual(OAUTH2_DPOP_DEFAULTS, { maxNonceRetries: 2 });
  assert.equal(OAUTH2_DPOP_MAX_NONCE_RETRIES, 8);
  const challenge = new OAuth2DpopNonceChallenge('nonce-1234567890abcdef');
  assert.equal(challenge.name, 'OAuth2DpopNonceChallenge');
  assert.equal(challenge.nonce, 'nonce-1234567890abcdef');
  assert.equal(challenge.message, 'oauth2 token endpoint requires a DPoP nonce');
  await runSourceFlow('ES256');
});

test('oauth2 token endpoint DPoP flow also interoperates with EdDSA proofs', async () => {
  await runSourceFlow('EdDSA');
});

test('oauth2 dpop fetcher validates options and fails closed on malformed nonces, proofs and responses', async () => {
  const jkt = createHash('sha256').update('jkt').digest('base64url');
  const signer = { jkt, prove: () => 'h.p.s' };
  const fetchLease = (): OAuth2TokenLease => ({ accessToken: 'at', expiresAt: 10 });
  const base = { endpoint: 'https://as.example.test/token', dpop: signer, fetch: fetchLease };

  for (const options of [undefined, null, [], 'x', 5]) {
    assert.throws(() => createOAuth2DpopTokenFetcher(options as never), isInput, String(options));
  }
  for (const endpoint of [
    undefined, '', 5, null, 'not a url', 'ftp://as.example.test/token',
    'https://as.example.test/token?x=1', 'https://as.example.test/token#frag',
  ]) {
    assert.throws(() => createOAuth2DpopTokenFetcher({ ...base, endpoint: endpoint as never }), isInput,
      String(endpoint));
  }
  for (const dpop of [
    undefined, null, [], 'x',
    { jkt, prove: 'x' },
    { prove: () => 'h.p.s', jkt: 5 }, { prove: () => 'h.p.s', jkt: 'short' },
  ]) {
    assert.throws(() => createOAuth2DpopTokenFetcher({ ...base, dpop: dpop as never }), isInput,
      JSON.stringify(dpop));
  }
  for (const fetch of [undefined, null, 'x', 5]) {
    assert.throws(() => createOAuth2DpopTokenFetcher({ ...base, fetch: fetch as never }), isInput,
      String(fetch));
  }
  for (const maxNonceRetries of [-1, 1.5, 9, '2', null]) {
    assert.throws(() => createOAuth2DpopTokenFetcher({
      ...base, maxNonceRetries: maxNonceRetries as never,
    }), isInput, String(maxNonceRetries));
  }

  const request: OAuth2TokenRequest = { credentialId: 'svc', now: 5 };
  const proofs: Array<{ method: string; url: string; nonce?: string }> = [];
  const forwarded: OAuth2DpopTokenRequest[] = [];
  const observed = createOAuth2DpopTokenFetcher({
    endpoint: 'https://as.example.test/token',
    dpop: {
      jkt,
      prove: (input) => { proofs.push(input); return `proof-${proofs.length}`; },
    },
    fetch: (input) => { forwarded.push(input); return fetchLease(); },
  });
  assert.deepEqual(await observed(request), { accessToken: 'at', expiresAt: 10 });
  assert.deepEqual(proofs, [{ method: 'POST', url: 'https://as.example.test/token' }]);
  assert.deepEqual(Object.keys(forwarded[0]!).sort(), ['credentialId', 'dpopProof', 'now']);
  assert.deepEqual(forwarded[0], { credentialId: 'svc', now: 5, dpopProof: 'proof-1' });

  // A refreshed request forwards its refresh token and the response nonce is
  // stripped from the leased value and reused on the following proof.
  assert.deepEqual(await observed({ ...request, refreshToken: 'rt-1' }).then(() => observed(request)), {
    accessToken: 'at', expiresAt: 10,
  });
  assert.equal(forwarded[1]!.refreshToken, 'rt-1');
  assert.equal(forwarded[2]!.refreshToken, undefined);

  let calls = 0;
  const challengeSequence: string[] = [];
  const fetchSequence: string[] = [];
  const recovered = createOAuth2DpopTokenFetcher({
    endpoint: 'https://as.example.test/token',
    dpop: { jkt, prove: (input) => { calls += 1; challengeSequence.push(String(input.nonce)); return `p${calls}`; } },
    fetch: (input) => {
      fetchSequence.push(input.dpopProof);
      if (input.dpopProof === 'p1') throw new OAuth2DpopNonceChallenge('nonce-aaaaaaaaaaaaaaaa');
      return { accessToken: 'at', expiresAt: 10, refreshToken: 'rt-9', dpopNonce: 'nonce.bbbbbbbbbbbbbbbb' };
    },
  });
  assert.deepEqual(await recovered(request), { accessToken: 'at', expiresAt: 10, refreshToken: 'rt-9' });
  assert.deepEqual(challengeSequence, ['undefined', 'nonce-aaaaaaaaaaaaaaaa']);
  assert.deepEqual(fetchSequence, ['p1', 'p2']);
  await recovered(request);
  assert.equal(challengeSequence[2], 'nonce.bbbbbbbbbbbbbbbb');
  assert.deepEqual(fetchSequence, ['p1', 'p2', 'p3']);

  // Every challenge consumes one retry; the default budget allows two.
  const alwaysChallenge = createOAuth2DpopTokenFetcher({
    ...base,
    fetch: () => { throw new OAuth2DpopNonceChallenge('nonce-cccccccccccccccc'); },
  });
  await assert.rejects(alwaysChallenge(request), (error: unknown) =>
    error instanceof OAuth2DpopNonceChallenge);
  const exhausted = createOAuth2DpopTokenFetcher({
    ...base, maxNonceRetries: 0,
    fetch: () => { throw new OAuth2DpopNonceChallenge('nonce-cccccccccccccccc'); },
  });
  await assert.rejects(exhausted(request), (error: unknown) =>
    error instanceof OAuth2DpopNonceChallenge && error.nonce === 'nonce-cccccccccccccccc');

  for (const nonce of ['short', 'bad!nonce-bad!nonce-xx', 5, null]) {
    const malformed = createOAuth2DpopTokenFetcher({
      ...base,
      fetch: () => { throw new OAuth2DpopNonceChallenge(nonce as never); },
    });
    await assert.rejects(malformed(request), isInput, String(nonce));
  }
  const otherError = new Error('token endpoint down');
  const failing = createOAuth2DpopTokenFetcher({
    ...base, fetch: () => { throw otherError; },
  });
  await assert.rejects(failing(request), (error: unknown) => error === otherError);

  for (const proof of [undefined, null, 5, '', 'a\nb']) {
    const badSigner = createOAuth2DpopTokenFetcher({
      ...base,
      dpop: { jkt, prove: () => proof as never },
    });
    await assert.rejects(badSigner(request), isInput, String(proof));
  }
  for (const dpopNonce of ['bad', 5, null]) {
    const badResponse = createOAuth2DpopTokenFetcher({
      ...base,
      fetch: () => ({ accessToken: 'at', expiresAt: 10, dpopNonce: dpopNonce as never }),
    });
    await assert.rejects(badResponse(request), isInput, String(dpopNonce));
  }
  const nonObject = createOAuth2DpopTokenFetcher({ ...base, fetch: () => null as never });
  assert.equal(await nonObject(request), null);

  // A persistent nonce challenge is mapped by the token source to a fail-closed
  // credential error carrying only the credential id.
  const source = createOAuth2TokenSource({
    fetchToken: createOAuth2DpopTokenFetcher({
      ...base,
      maxNonceRetries: 1,
      fetch: () => { throw new OAuth2DpopNonceChallenge('nonce-dddddddddddddddd'); },
    }),
    now: () => 0,
  });
  await assert.rejects(source.token('svc'), missingRef('svc'));
});
