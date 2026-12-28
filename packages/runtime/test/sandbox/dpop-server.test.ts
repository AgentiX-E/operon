import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DPOP_CHALLENGE_ERRORS, DPOP_ERRORS, DPOP_SERVER_DEFAULTS, DPOP_SERVER_METADATA_KEY,
  DPOP_SERVER_SCHEME,
  SandboxError,
  createDpopNonceIssuer, createDpopProver, createDpopResourceServer,
  dpopServerChallenge, dpopServerMetadata, generateDpopKeyPair,
} from '../../dist/sandbox/index.js';
import type {
  DpopProveInput, DpopProver, DpopServerRequest,
} from '../../dist/sandbox/index.js';

const MALFORMED = DPOP_ERRORS.MALFORMED;
const REPLAY = DPOP_ERRORS.REPLAY;
const isCode = (code: string) => (error: unknown): boolean =>
  error instanceof SandboxError && error.code === code;

const T0 = Date.parse('2026-12-28T00:00:00.000Z');
const IAT = Math.floor(T0 / 1000);
const BASE = 'https://api.example.test';
const URL_ORDERS = `${BASE}/orders`;
const b64j = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

const edPair = generateDpopKeyPair();
const ecPair = generateDpopKeyPair('ES256');
const otherPair = generateDpopKeyPair();
const edProver = createDpopProver({ privateKey: edPair.privateKey, now: () => T0 });
const ecProver = createDpopProver({ privateKey: ecPair.privateKey, now: () => T0 });
const otherProver = createDpopProver({ privateKey: otherPair.privateKey, now: () => T0 });

function proofOf(prover: DpopProver, overrides: Partial<DpopProveInput> = {}): string {
  return prover.prove({ method: 'GET', url: URL_ORDERS, accessToken: 'token-ed', ...overrides });
}

function requestOf(overrides: Record<string, unknown> = {}): DpopServerRequest {
  return {
    method: 'GET',
    url: URL_ORDERS,
    headers: {
      authorization: 'DPoP token-ed',
      dpop: proofOf(edProver, { jti: 'jti-default' }),
    },
    ...overrides,
  } as DpopServerRequest;
}

function tokensFor(entries: readonly [string, string, string][]): (token: string) => { subject: string; jkt: string } | null {
  const map = new Map(entries.map(([token, subject, jkt]) => [token, { subject, jkt }]));
  return (token: string) => map.get(token) ?? null;
}

const tokenMap = tokensFor([
  ['token-ed', 'user-ed', edProver.jkt],
  ['token-ec', 'user-ec', ecProver.jkt],
]);

function tamper(proof: string): string {
  const parts = proof.split('.');
  const signature = parts[2] as string;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const index = 8;
  const replacement = alphabet[(alphabet.indexOf(signature[index] as string) + 1) % alphabet.length];
  parts[2] = `${signature.slice(0, index)}${replacement}${signature.slice(index + 1)}`;
  return parts.join('.');
}

test('dpop server challenge and metadata expose the closed RFC 9449 vocabulary', () => {
  assert.equal(DPOP_SERVER_SCHEME, 'DPoP');
  assert.equal(DPOP_SERVER_METADATA_KEY, 'dpop_signing_alg_values_supported');
  assert.deepEqual(DPOP_CHALLENGE_ERRORS, [
    'invalid_token', 'invalid_dpop_proof', 'invalid_request', 'use_dpop_nonce',
  ]);
  assert.deepEqual(DPOP_SERVER_DEFAULTS, {
    maxAgeMs: 300_000,
    maxReplayEntries: 10_000,
    nonceTtlMs: 300_000,
    maxOutstandingNonces: 1024,
  });
  assert.equal(dpopServerChallenge(), 'DPoP algs="EdDSA ES256"');
  assert.equal(dpopServerChallenge({ algs: ['ES256'] }), 'DPoP algs="ES256"');
  assert.equal(
    dpopServerChallenge({ error: 'use_dpop_nonce' }),
    'DPoP error="use_dpop_nonce", algs="EdDSA ES256"',
  );
  assert.equal(
    dpopServerChallenge({
      error: 'invalid_token', errorDescription: 'Invalid DPoP key binding', algs: ['ES256'],
    }),
    'DPoP error="invalid_token", error_description="Invalid DPoP key binding", algs="ES256"',
  );
  assert.equal(
    dpopServerChallenge({ error: 'invalid_request', errorDescription: 'say "hi" \\ now' }),
    'DPoP error="invalid_request", error_description="say \\"hi\\" \\\\ now", algs="EdDSA ES256"',
  );
  const metadata = dpopServerMetadata();
  assert.deepEqual(metadata, { dpop_signing_alg_values_supported: ['EdDSA', 'ES256'] });
  assert.ok(Object.isFrozen(metadata));
  assert.deepEqual(dpopServerMetadata(['ES256']), {
    dpop_signing_alg_values_supported: ['ES256'],
  });

  const badChallenge = (value: unknown): void => {
    assert.throws(() => dpopServerChallenge(value as never), isCode(MALFORMED));
  };
  badChallenge(null);
  badChallenge('DPoP');
  badChallenge([]);
  badChallenge({ unknown: true });
  badChallenge({ error: 'oops' });
  badChallenge({ error: 1 });
  badChallenge({ error: 'invalid_token', errorDescription: '' });
  badChallenge({ error: 'invalid_token', errorDescription: 'x'.repeat(201) });
  badChallenge({ error: 'invalid_token', errorDescription: 'line\nbreak' });
  badChallenge({ error: 'invalid_token', errorDescription: 5 });
  badChallenge({ errorDescription: 'orphan description' });
  badChallenge({ algs: [] });
  badChallenge({ algs: 'ES256' });
  badChallenge({ algs: ['RS256'] });
  badChallenge({ algs: ['ES256', 'ES256'] });
  badChallenge({ algs: [1] });
  assert.throws(() => dpopServerMetadata(['RS256'] as never), isCode(MALFORMED));
});

test('dpop resource server validates options and exposes closed configuration', () => {
  const tokens = (): null => null;
  const server = createDpopResourceServer({ tokens });
  assert.equal(server.nonceRequired, false);
  const wallProver = createDpopProver({ privateKey: edPair.privateKey });
  const wallServer = createDpopResourceServer({
    tokens: () => ({ subject: 'wall', jkt: wallProver.jkt }),
  });
  const wallResult = wallServer.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: {
      authorization: 'DPoP wall-token',
      dpop: wallProver.prove({ method: 'GET', url: URL_ORDERS, accessToken: 'wall-token' }),
    },
  });
  assert.equal(wallResult.ok, true);
  if (wallResult.ok) assert.equal(wallResult.principal.subject, 'wall');
  assert.deepEqual(server.algs, ['EdDSA', 'ES256']);
  assert.ok(Object.isFrozen(server.algs));
  assert.deepEqual(server.metadata(), { dpop_signing_alg_values_supported: ['EdDSA', 'ES256'] });
  const subset = createDpopResourceServer({
    tokens, algs: ['ES256'], maxAgeMs: 1000, maxReplayEntries: 2, now: () => T0,
  });
  assert.deepEqual(subset.algs, ['ES256']);
  assert.equal(createDpopResourceServer({ tokens, nonces: true, now: () => T0 }).nonceRequired, true);
  assert.equal(createDpopResourceServer({ tokens, nonces: false }).nonceRequired, false);
  const issuer = createDpopNonceIssuer({ now: () => T0 });
  assert.equal(createDpopResourceServer({ tokens, nonces: issuer }).nonceRequired, true);

  const badCall = (value: unknown): void => {
    assert.throws(() => createDpopResourceServer(value as never), isCode(MALFORMED));
  };
  badCall(undefined);
  badCall(null);
  badCall([]);
  badCall({ tokens, extra: 1 });
  badCall({});
  badCall({ tokens: 'not-a-function' });
  badCall({ tokens, algs: ['RS256'] });
  badCall({ tokens, algs: [] });
  badCall({ tokens, maxAgeMs: 0 });
  badCall({ tokens, maxAgeMs: 1.5 });
  badCall({ tokens, maxReplayEntries: '1' });
  badCall({ tokens, now: 'clock' });
  badCall({ tokens, nonces: null });
  badCall({ tokens, nonces: 'yes' });
  badCall({ tokens, nonces: [] });
  badCall({ tokens, nonces: {} });
  badCall({ tokens, nonces: { issue: () => 'nonce' } });
  badCall({ tokens, nonces: { consume: () => undefined } });
});

test('dpop resource server grants bound EdDSA and ES256 requests without nonces', () => {
  const server = createDpopResourceServer({ tokens: tokenMap, now: () => T0 });
  const edGrant = server.authorize({
    method: 'get',
    url: `${URL_ORDERS}?page=2#fragment`,
    headers: { Authorization: 'dpop token-ed', dPoP: proofOf(edProver, { jti: 'ed-1' }) },
  });
  assert.equal(edGrant.ok, true);
  if (!edGrant.ok) return;
  assert.deepEqual(edGrant.principal, {
    subject: 'user-ed',
    jkt: edProver.jkt,
    jti: 'ed-1',
    htm: 'GET',
    htu: URL_ORDERS,
    iat: IAT,
  });
  assert.deepEqual(edGrant.headers, {});
  assert.ok(Object.isFrozen(edGrant));
  assert.ok(Object.isFrozen(edGrant.principal));
  assert.ok(Object.isFrozen(edGrant.headers));

  const ecGrant = server.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: {
      authorization: ['DPoP token-ec'],
      dpop: [proofOf(ecProver, { accessToken: 'token-ec', jti: 'ec-1' })],
    },
  });
  assert.equal(ecGrant.ok, true);
  if (!ecGrant.ok) return;
  assert.equal(ecGrant.principal.subject, 'user-ec');
  assert.equal(ecGrant.principal.jkt, ecProver.jkt);

  // The same (jkt, jti) pair is rejected once seen, even with a distinct proof attempt.
  const replay = server.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: {
      authorization: 'DPoP token-ed',
      dpop: proofOf(edProver, { jti: 'ed-1', iat: IAT }),
    },
  });
  assert.equal(replay.ok, false);
  if (replay.ok) return;
  assert.equal(replay.status, 401);
  assert.equal(replay.error, 'invalid_dpop_proof');
  assert.match(replay.headers['www-authenticate'] as string, /^DPoP error="invalid_dpop_proof"/);
});

test('dpop resource server issues, consumes and rotates single-use nonces', () => {
  const clock = { now: T0 };
  const server = createDpopResourceServer({
    tokens: tokenMap, nonces: true, now: () => clock.now,
  });
  const noCreds = server.authorize({ method: 'GET', url: URL_ORDERS, headers: {} });
  assert.equal(noCreds.ok, false);
  if (noCreds.ok) return;
  assert.equal(noCreds.status, 401);
  assert.equal(noCreds.error, null);
  assert.equal(noCreds.headers['www-authenticate'], 'DPoP algs="EdDSA ES256"');
  assert.equal(noCreds.headers['dpop-nonce'], undefined);

  const first = server.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: { authorization: 'DPoP token-ec', dpop: proofOf(ecProver, { accessToken: 'token-ec', jti: 'n-0' }) },
  });
  assert.equal(first.ok, false);
  if (first.ok) return;
  assert.equal(first.status, 401);
  assert.equal(first.error, 'use_dpop_nonce');
  assert.equal(first.headers['www-authenticate'], dpopServerChallenge({
    error: 'use_dpop_nonce',
    errorDescription: 'Resource server requires nonce in DPoP proof',
  }));
  assert.equal(first.headers['cache-control'], 'no-store');
  const nonce1 = first.headers['dpop-nonce'] as string;
  assert.match(nonce1, /^[A-Za-z0-9._~-]{16,128}$/);

  const second = server.authorize({
    method: 'GET',
    url: `${URL_ORDERS}?page=1`,
    headers: {
      authorization: 'DPoP token-ec',
      dpop: proofOf(ecProver, { accessToken: 'token-ec', jti: 'n-1', nonce: nonce1 }),
    },
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.principal.subject, 'user-ec');
  assert.equal(second.headers['cache-control'], 'no-store');
  const nonce2 = second.headers['dpop-nonce'] as string;
  assert.notEqual(nonce2, nonce1);

  const reused = server.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: {
      authorization: 'DPoP token-ec',
      dpop: proofOf(ecProver, { accessToken: 'token-ec', jti: 'n-2', nonce: nonce1 }),
    },
  });
  assert.equal(reused.ok, false);
  if (reused.ok) return;
  assert.equal(reused.error, 'use_dpop_nonce');
  const nonce3 = reused.headers['dpop-nonce'] as string;
  assert.notEqual(nonce3, nonce2);

  const accepted = server.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: {
      authorization: 'DPoP token-ec',
      dpop: proofOf(ecProver, { accessToken: 'token-ec', jti: 'fixed-jti', nonce: nonce3 }),
    },
  });
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  const nonce4 = accepted.headers['dpop-nonce'] as string;
  assert.notEqual(nonce4, nonce3);

  // The nonce is consumed before the jti check, so a replayed jti fails as a bad proof.
  const jtiReplay = server.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: {
      authorization: 'DPoP token-ec',
      dpop: proofOf(ecProver, { accessToken: 'token-ec', jti: 'fixed-jti', nonce: nonce4 }),
    },
  });
  assert.equal(jtiReplay.ok, false);
  if (jtiReplay.ok) return;
  assert.equal(jtiReplay.error, 'invalid_dpop_proof');
  assert.equal(jtiReplay.headers['dpop-nonce'], undefined);
});

test('dpop resource server challenges expired and unknown nonces', () => {
  const clock = { now: T0 };
  const issuer = createDpopNonceIssuer({ ttlMs: 1000, maxOutstanding: 8, now: () => clock.now });
  const server = createDpopResourceServer({ tokens: tokenMap, nonces: issuer, now: () => clock.now });
  const initial = server.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: { authorization: 'DPoP token-ed', dpop: proofOf(edProver, { jti: 'e-0' }) },
  });
  assert.equal(initial.ok, false);
  if (initial.ok) return;
  const issued = initial.headers['dpop-nonce'] as string;

  clock.now = T0 + 1001;
  const prover = createDpopProver({ privateKey: edPair.privateKey, now: () => clock.now });
  const expired = server.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: {
      authorization: 'DPoP token-ed',
      dpop: prover.prove({ method: 'GET', url: URL_ORDERS, accessToken: 'token-ed', jti: 'e-1', nonce: issued }),
    },
  });
  assert.equal(expired.ok, false);
  if (expired.ok) return;
  assert.equal(expired.error, 'use_dpop_nonce');
  assert.notEqual(expired.headers['dpop-nonce'], issued);

  const unknown = server.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: {
      authorization: 'DPoP token-ed',
      dpop: prover.prove({
        method: 'GET', url: URL_ORDERS, accessToken: 'token-ed', jti: 'e-2', nonce: 'abcdefghijklmnop',
      }),
    },
  });
  assert.equal(unknown.ok, false);
  if (unknown.ok) return;
  assert.equal(unknown.error, 'use_dpop_nonce');
  assert.match(unknown.headers['dpop-nonce'] as string, /^[A-Za-z0-9._~-]{16,128}$/);

  const malformedParts = prover.prove({
    method: 'GET', url: URL_ORDERS, accessToken: 'token-ed', jti: 'e-3',
  }).split('.');
  const malformedPayload = JSON.parse(
    Buffer.from(malformedParts[1] as string, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
  malformedParts[1] = b64j({ ...malformedPayload, nonce: 'short' });
  const malformed = server.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: { authorization: 'DPoP token-ed', dpop: malformedParts.join('.') },
  });
  assert.equal(malformed.ok, false);
  if (malformed.ok) return;
  assert.equal(malformed.error, 'invalid_dpop_proof');
});

test('dpop resource server fails closed on server-side nonce and clock exhaustion', () => {
  const tiny = createDpopNonceIssuer({ ttlMs: 1000, maxOutstanding: 1, now: () => T0 });
  const tinyServer = createDpopResourceServer({ tokens: tokenMap, nonces: tiny, now: () => T0 });
  const first = tinyServer.authorize(requestOf());
  assert.equal(first.ok, false);
  if (first.ok) return;
  assert.equal(first.error, 'use_dpop_nonce');
  assert.throws(() => tinyServer.authorize(requestOf()), isCode(REPLAY));

  const nanServer = createDpopResourceServer({
    tokens: tokenMap, nonces: true, now: () => Number.NaN,
  });
  const nan = nanServer.authorize(requestOf());
  assert.equal(nan.ok, false);
  if (nan.ok) return;
  assert.equal(nan.error, 'invalid_dpop_proof');

  const nonced = createDpopResourceServer({ tokens: tokenMap, nonces: true, now: () => T0 });
  const forged = nonced.authorize({
    method: 'GET',
    url: URL_ORDERS,
    headers: { authorization: 'DPoP token-ed', dpop: tamper(proofOf(edProver)) },
  });
  assert.equal(forged.ok, false);
  if (forged.ok) return;
  assert.equal(forged.error, 'invalid_dpop_proof');
  assert.equal(forged.headers['dpop-nonce'], undefined);
});

test('dpop resource server rejects malformed requests and credentials with closed errors', () => {
  const server = createDpopResourceServer({ tokens: tokenMap, now: () => T0 });
  const denyWith = (
    request: unknown,
  ): { status: number; error: string | null; headers: Record<string, string> } => {
    const result = server.authorize(request as never);
    assert.equal(result.ok, false);
    if (result.ok) throw new Error('expected denial');
    return {
      status: result.status,
      error: result.error,
      headers: result.headers as Record<string, string>,
    };
  };

  const malformedRequest = (value: unknown): void => {
    assert.throws(() => server.authorize(value as never), isCode(MALFORMED));
  };
  malformedRequest(undefined);
  malformedRequest(null);
  malformedRequest([]);
  malformedRequest({ method: 'GET', url: URL_ORDERS, headers: {}, extra: true });
  malformedRequest({ method: 'GET', url: URL_ORDERS });
  malformedRequest({ url: URL_ORDERS, headers: {} });
  malformedRequest({ method: 5, url: URL_ORDERS, headers: {} });
  malformedRequest({ method: '   ', url: URL_ORDERS, headers: {} });
  malformedRequest({ method: 'GET POST', url: URL_ORDERS, headers: {} });
  malformedRequest({ method: 'GET', url: 'not-a-url', headers: {} });
  malformedRequest({ method: 'GET', url: 'ftp://example.test/x', headers: {} });
  malformedRequest({ method: 'GET', url: URL_ORDERS, headers: null });
  malformedRequest({ method: 'GET', url: URL_ORDERS, headers: [] });
  malformedRequest({ method: 'GET', url: URL_ORDERS, headers: { authorization: 42 } });
  malformedRequest({ method: 'GET', url: URL_ORDERS, headers: { authorization: ['DPoP token-ed', 42] } });
  malformedRequest({ method: 'GET', url: URL_ORDERS, headers: { dpop: ['a', null] } });

  const noAuthorization = denyWith({ method: 'GET', url: URL_ORDERS, headers: { dpop: proofOf(edProver) } });
  assert.equal(noAuthorization.status, 401);
  assert.equal(noAuthorization.error, null);
  assert.equal(noAuthorization.headers['www-authenticate'], 'DPoP algs="EdDSA ES256"');

  const ignoredUndefined = denyWith({
    method: 'GET', url: URL_ORDERS, headers: { authorization: undefined, dpop: undefined },
  });
  assert.equal(ignoredUndefined.error, null);

  const duplicateAuth = denyWith({
    method: 'GET',
    url: URL_ORDERS,
    headers: { authorization: ['Bearer token-ed', 'DPoP token-ed'], dpop: proofOf(edProver) },
  });
  assert.equal(duplicateAuth.status, 400);
  assert.equal(duplicateAuth.error, 'invalid_request');
  assert.equal(duplicateAuth.headers['www-authenticate'], dpopServerChallenge({
    error: 'invalid_request',
    errorDescription: 'Multiple methods used to include access token',
  }));

  for (const authorization of ['Bearer token-ed', 'DPoP', 'DPoP ', 'DPoP token-ed extra', 'Basic abc', 'DPoP bad$token']) {
    const denial = denyWith({
      method: 'GET', url: URL_ORDERS, headers: { authorization, dpop: proofOf(edProver) },
    });
    assert.equal(denial.status, 401, authorization);
    assert.equal(denial.error, 'invalid_token', authorization);
  }

  const unknownToken = denyWith({
    method: 'GET',
    url: URL_ORDERS,
    headers: { authorization: 'DPoP missing-token', dpop: proofOf(edProver) },
  });
  assert.equal(unknownToken.error, 'invalid_token');
  assert.match(unknownToken.headers['www-authenticate'] as string, /Invalid access token/);

  const throwingTokens = createDpopResourceServer({
    tokens: () => { throw new Error('backend offline'); },
    now: () => T0,
  });
  const thrown = throwingTokens.authorize(requestOf());
  assert.equal(thrown.ok, false);
  if (thrown.ok) return;
  assert.equal(thrown.error, 'invalid_token');

  for (const claims of [
    'string', 42, [], null,
    { subject: '', jkt: edProver.jkt },
    { subject: 'user\u0000x', jkt: edProver.jkt },
    { subject: 'x'.repeat(257), jkt: edProver.jkt },
    { subject: 'user-ed', jkt: 'short' },
    { subject: 'user-ed', jkt: 7 },
  ]) {
    const claimsServer = createDpopResourceServer({ tokens: () => claims as never, now: () => T0 });
    const denial = claimsServer.authorize(requestOf());
    assert.equal(denial.ok, false);
    if (denial.ok) return;
    assert.equal(denial.error, 'invalid_token');
  }

  const missingProof = denyWith({
    method: 'GET', url: URL_ORDERS, headers: { authorization: 'DPoP token-ed' },
  });
  assert.equal(missingProof.error, 'invalid_dpop_proof');
  assert.match(missingProof.headers['www-authenticate'] as string, /DPoP proof is required/);

  const multipleProofs = denyWith({
    method: 'GET',
    url: URL_ORDERS,
    headers: { authorization: 'DPoP token-ed', dpop: [proofOf(edProver), proofOf(edProver, { jti: 'j2' })] },
  });
  assert.equal(multipleProofs.error, 'invalid_dpop_proof');
  assert.match(multipleProofs.headers['www-authenticate'] as string, /Multiple DPoP headers/);

  for (const proof of [
    'not-a-jwt',
    'a.b',
    'a.b.c.d',
    'a..c',
    'a+b.c.d',
    `${Buffer.from('not json').toString('base64url')}.${b64j({})}.c2ln`,
    `${b64j({})}.${Buffer.from('{oops').toString('base64url')}.c2ln`,
    `${b64j([])}.${b64j({})}.c2ln`,
    `${b64j({ typ: 'dpop+jwt', alg: 'EdDSA', jwk: {} })}.${b64j([])}.c2ln`,
    proofOf(edProver).replace(/^([^.]+)/, b64j({ typ: 'dpop+jwt', alg: 5, jwk: {} })),
  ]) {
    const denial = denyWith({
      method: 'GET', url: URL_ORDERS, headers: { authorization: 'DPoP token-ed', dpop: proof },
    });
    assert.equal(denial.status, 401, proof);
    assert.equal(denial.error, 'invalid_dpop_proof', proof);
  }

  const esOnly = createDpopResourceServer({ tokens: tokenMap, algs: ['ES256'], now: () => T0 });
  const wrongAlg = esOnly.authorize(requestOf());
  assert.equal(wrongAlg.ok, false);
  if (wrongAlg.ok) return;
  assert.equal(wrongAlg.error, 'invalid_dpop_proof');
  assert.match(wrongAlg.headers['www-authenticate'] as string, /algorithm is not accepted/);

  const wrongBinding = denyWith({
    method: 'GET',
    url: URL_ORDERS,
    headers: { authorization: 'DPoP token-ed', dpop: proofOf(otherProver, { accessToken: 'token-ed' }) },
  });
  assert.equal(wrongBinding.error, 'invalid_token');
  assert.equal(wrongBinding.headers['www-authenticate'], dpopServerChallenge({
    error: 'invalid_token',
    errorDescription: 'Invalid DPoP key binding',
  }));

  const tampered = denyWith({
    method: 'GET',
    url: URL_ORDERS,
    headers: { authorization: 'DPoP token-ed', dpop: tamper(proofOf(edProver)) },
  });
  assert.equal(tampered.error, 'invalid_dpop_proof');

  const wrongAth = denyWith({
    method: 'GET',
    url: URL_ORDERS,
    headers: { authorization: 'DPoP token-ed', dpop: proofOf(edProver, { accessToken: 'different-token' }) },
  });
  assert.equal(wrongAth.error, 'invalid_dpop_proof');

  const future = createDpopResourceServer({ tokens: tokenMap, now: () => T0 - 5000 });
  const futureResult = future.authorize(requestOf());
  assert.equal(futureResult.ok, false);
  if (futureResult.ok) return;
  assert.equal(futureResult.error, 'invalid_dpop_proof');

  const staleProver = createDpopProver({ privateKey: edPair.privateKey, now: () => T0 - 301_000 });
  const stale = denyWith({
    method: 'GET',
    url: URL_ORDERS,
    headers: { authorization: 'DPoP token-ed', dpop: staleProver.prove({ method: 'GET', url: URL_ORDERS, accessToken: 'token-ed' }) },
  });
  assert.equal(stale.error, 'invalid_dpop_proof');

  // A proof carrying a nonce is rejected when the server does not use nonces.
  const unexpectedNonce = denyWith({
    method: 'GET',
    url: URL_ORDERS,
    headers: {
      authorization: 'DPoP token-ed',
      dpop: proofOf(edProver, { nonce: 'abcdefghijklmnop' }),
    },
  });
  assert.equal(unexpectedNonce.error, 'invalid_dpop_proof');
});

test('dpop resource server rejects tampered method, URL and token bindings', () => {
  const server = createDpopResourceServer({ tokens: tokenMap, now: () => T0 });
  const cases: [string, DpopServerRequest][] = [
    ['method', {
      method: 'POST',
      url: URL_ORDERS,
      headers: { authorization: 'DPoP token-ed', dpop: proofOf(edProver) },
    }],
    ['url', {
      method: 'GET',
      url: `${BASE}/other`,
      headers: { authorization: 'DPoP token-ed', dpop: proofOf(edProver) },
    }],
    ['ath', {
      method: 'GET',
      url: URL_ORDERS,
      headers: {
        authorization: 'DPoP token-ed',
        dpop: proofOf(edProver, { accessToken: 'token-other' }),
      },
    }],
  ];
  for (const [label, request] of cases) {
    const denial = server.authorize(request);
    assert.equal(denial.ok, false, label);
    if (denial.ok) return;
    assert.equal(denial.status, 401, label);
    assert.equal(denial.error, 'invalid_dpop_proof', label);
  }
});

test('dpop resource server completes the RFC 9449 HTTP flow over real sockets', async () => {
  const clock = { now: T0 };
  const server = createDpopResourceServer({
    tokens: tokenMap, nonces: true, now: () => clock.now,
  });
  const httpServer = createHttpServer((req, res) => {
    const address = httpServer.address() as AddressInfo;
    const host = req.headers.host ?? `127.0.0.1:${address.port}`;
    const decision = server.authorize({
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
  const url = `http://127.0.0.1:${port}/orders`;
  const sign = (prover: DpopProver, overrides: Partial<DpopProveInput>): string =>
    prover.prove({ method: 'GET', url, accessToken: 'token-ed', ...overrides });
  const call = (headers: Record<string, string>): Promise<{
    status: number; headers: Record<string, string>; body: { ok?: boolean; error?: string | null; principal?: Record<string, unknown> };
  }> => new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path: '/orders', method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode as number,
          headers: res.headers as Record<string, string>,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            ok?: boolean; error?: string | null; principal?: Record<string, unknown>;
          },
        });
      });
    });
    req.on('error', reject);
    req.end();
  });

  try {
    const anonymous = await call({});
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers['www-authenticate'], 'DPoP algs="EdDSA ES256"');
    assert.equal(anonymous.headers['dpop-nonce'], undefined);

    const challenge = await call({
      authorization: 'DPoP token-ed',
      dpop: sign(edProver, { jti: 'http-0' }),
    });
    assert.equal(challenge.status, 401);
    assert.match(challenge.headers['www-authenticate'] as string, /error="use_dpop_nonce"/);
    const nonce1 = challenge.headers['dpop-nonce'] as string;
    assert.match(nonce1, /^[A-Za-z0-9._~-]{16,128}$/);

    const accepted = await call({
      authorization: 'DPoP token-ed',
      dpop: sign(edProver, { jti: 'http-1', nonce: nonce1 }),
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.ok, true);
    assert.equal((accepted.body.principal as Record<string, unknown>).subject, 'user-ed');
    assert.equal((accepted.body.principal as Record<string, unknown>).htu, url);
    assert.equal(accepted.headers['cache-control'], 'no-store');
    const nonce2 = accepted.headers['dpop-nonce'] as string;
    assert.notEqual(nonce2, nonce1);
    assert.ok(!JSON.stringify(accepted.body).includes('token-ed'));

    const rotated = await call({
      authorization: 'DPoP token-ed',
      dpop: sign(edProver, { jti: 'http-2', nonce: nonce2 }),
    });
    assert.equal(rotated.status, 200);
    const nonce3 = rotated.headers['dpop-nonce'] as string;
    assert.notEqual(nonce3, nonce2);

    const bearer = await call({
      authorization: 'Bearer token-ed',
      dpop: sign(edProver, { jti: 'http-3', nonce: nonce3 }),
    });
    assert.equal(bearer.status, 401);
    assert.equal(bearer.body.error, 'invalid_token');

    const binding = await call({
      authorization: 'DPoP token-ed',
      dpop: sign(otherProver, { accessToken: 'token-ed', jti: 'http-4', nonce: nonce3 }),
    });
    assert.equal(binding.status, 401);
    assert.equal(binding.body.error, 'invalid_token');
    assert.match(binding.headers['www-authenticate'] as string, /Invalid DPoP key binding/);
  } finally {
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections();
    });
  }
});
