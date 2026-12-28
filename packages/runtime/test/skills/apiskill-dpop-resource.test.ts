import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, DPOP_RESOURCE_SCHEME, DPOP_RESOURCE_DEFAULTS,
  dpopResourceHeaders, dpopResourceNonce, dpopResourceChallenge,
  resolveOperationAuth, prepareOperationAuth, evaluateSkill, executeReleasedSkill,
  buildReleaseChangeSet, oauth2DpopCredential,
} from '../../dist/skills/index.js';
import type { OperationDpopOptions } from '../../dist/skills/index.js';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { createDpopProver, generateDpopKeyPair, createDpopVerifier, createDpopNonceIssuer } = __sandbox;

const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;
const isInput = (err: unknown): boolean => codeOf(err) === API_SKILL_ERRORS.INPUT;
const missingRef = (ref: string) => (err: unknown): boolean =>
  codeOf(err) === API_SKILL_ERRORS.SECRET_MISSING
  && (err as { details: { ref: string } }).details.ref === ref;
const JKT = 'A'.repeat(43);
const NOW = 1_700_000_000_000;
const NONCE = 'nonce-0123456789abcdef';
const ROTATED = 'rotated-0123456789abcdef';

const athOf = (token: string): string => createHash('sha256').update(token).digest('base64url');

function proofOf(compact: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const parts = compact.split('.');
  assert.equal(parts.length, 3);
  return {
    header: JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as Record<string, unknown>,
    payload: JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>,
  };
}

test('dpop resource headers bind method, normalized htu, ath and nonce for EdDSA and ES256 keys', () => {
  assert.equal(DPOP_RESOURCE_SCHEME, 'DPoP');
  assert.equal(DPOP_RESOURCE_DEFAULTS.maxNonceRetries, 1);

  // EdDSA: a sandbox verifier accepts the header pair built from the same key.
  const ed = generateDpopKeyPair('EdDSA');
  const edProver = createDpopProver({ privateKey: ed.privateKey, now: () => NOW });
  const headers = dpopResourceHeaders({
    dpop: edProver,
    accessToken: 'at-ed',
    method: ' post ',
    url: 'https://api.example.test/orders?limit=2#frag',
  });
  assert.equal(headers.authorization, 'DPoP at-ed');
  const edVerifier = createDpopVerifier({ senderKeys: { client: ed.publicKey }, now: () => NOW });
  const verified = edVerifier.verify(headers.dpop, {
    method: 'POST', url: 'https://api.example.test/orders?other=1', holder: 'client', accessToken: 'at-ed',
  });
  assert.equal(verified.htm, 'POST');
  assert.equal(verified.htu, 'https://api.example.test/orders');
  assert.equal(verified.ath, athOf('at-ed'));

  // ES256 with a single-use server nonce.
  const ec = generateDpopKeyPair('ES256');
  const issuer = createDpopNonceIssuer({ now: () => NOW });
  const nonce = issuer.issue();
  const ecProver = createDpopProver({ privateKey: ec.privateKey, now: () => NOW });
  const bound = dpopResourceHeaders({
    dpop: ecProver, accessToken: 'at-ec', method: 'GET', url: 'https://api.example.test/r', nonce,
  });
  const ecVerifier = createDpopVerifier({
    senderKeys: { client: ec.publicKey }, nonces: issuer, now: () => NOW,
  });
  const checked = ecVerifier.verify(bound.dpop, {
    method: 'GET', url: 'https://api.example.test/r', holder: 'client', accessToken: 'at-ec',
  });
  assert.equal(checked.nonce, nonce);
  assert.equal(checked.jkt, ecProver.jkt);

  // A fake signer sees only the closed proof input (normalized method and htu).
  const seen: unknown[] = [];
  const capturing = {
    jkt: JKT,
    prove(input: unknown) {
      seen.push(input);
      return 'header.payload.signature';
    },
  };
  const custom = dpopResourceHeaders({
    dpop: capturing, accessToken: 'at-custom', method: 'delete', url: 'http://127.0.0.1:9/x?q=1',
  });
  assert.equal(custom.dpop, 'header.payload.signature');
  assert.deepEqual(seen, [{ method: 'DELETE', url: 'http://127.0.0.1:9/x', accessToken: 'at-custom' }]);
});

test('dpop resource header boundary rejects signed-invalid inputs fail-closed', () => {
  const signer = { jkt: JKT, prove: () => 'a.b.c' };
  const base = { dpop: signer, accessToken: 'at-1', method: 'GET', url: 'https://api.example.test/x' };
  assert.throws(() => dpopResourceHeaders(null), isInput);
  assert.throws(() => dpopResourceHeaders('x'), isInput);
  assert.throws(() => dpopResourceHeaders({ ...base, dpop: undefined }), isInput);
  assert.throws(() => dpopResourceHeaders({ ...base, dpop: { jkt: JKT } }), isInput);
  assert.throws(() => dpopResourceHeaders({ ...base, dpop: { jkt: 'short', prove: () => 'a' } }), isInput);
  assert.throws(() => dpopResourceHeaders({ ...base, dpop: { jkt: 7, prove: () => 'a' } }), isInput);
  assert.throws(() => dpopResourceHeaders({ ...base, dpop: { jkt: `${'A'.repeat(42)}+`, prove: () => 'a' } }), isInput);
  for (const accessToken of ['', 'has space', 'a\r\nb', 'tok!', 7, undefined]) {
    assert.throws(() => dpopResourceHeaders({ ...base, accessToken }), isInput);
  }
  assert.equal(dpopResourceHeaders({ ...base, accessToken: 'at.~+/_-0==' }).authorization, 'DPoP at.~+/_-0==');
  for (const method of [7, '', 'GET /x', 'get x']) {
    assert.throws(() => dpopResourceHeaders({ ...base, method }), isInput);
  }
  for (const url of [7, '', 'relative/path', 'ftp://api.example.test/x']) {
    assert.throws(() => dpopResourceHeaders({ ...base, url }), isInput);
  }
  for (const nonce of [7, '', 'too-short', 'bad!characters-for-a-nonce', `${'a'.repeat(129)}`]) {
    assert.throws(() => dpopResourceHeaders({ ...base, nonce }), isInput);
  }
  for (const proof of ['', 'line\nbreak', 7, undefined]) {
    assert.throws(() => dpopResourceHeaders({ ...base, dpop: { jkt: JKT, prove: () => proof } }), isInput);
  }
  // A throwing signer propagates its own failure.
  assert.throws(() => dpopResourceHeaders({
    ...base, dpop: { jkt: JKT, prove: () => { throw new Error('signer down'); } },
  }), /signer down/);
});

test('dpop nonce header reader returns valid nonces and fails closed on malformed ones', () => {
  assert.equal(dpopResourceNonce(null), null);
  assert.equal(dpopResourceNonce('x'), null);
  assert.equal(dpopResourceNonce({}), null);
  assert.equal(dpopResourceNonce({ headers: 'x' }), null);
  assert.equal(dpopResourceNonce({ headers: {} }), null);
  assert.equal(dpopResourceNonce({ headers: { 'x-other': NONCE } }), null);
  assert.equal(dpopResourceNonce({ headers: { 'DPoP-Nonce': NONCE } }), NONCE);
  assert.equal(dpopResourceNonce({ headers: { 'dpop-nonce': NONCE } }), NONCE);
  assert.equal(dpopResourceNonce({ headers: { 'dpop-nonce': [NONCE] } }), null);
  assert.throws(() => dpopResourceNonce({ headers: { 'dpop-nonce': 'short' } }), isInput);
  assert.throws(() => dpopResourceNonce({ headers: { 'dpop-nonce': `${'a'.repeat(129)}` } }), isInput);
});

test('dpop nonce challenge parser recognizes DPoP challenges and rejects malformed nonces', () => {
  const challenge = (headers: Record<string, unknown>, status = 401) => dpopResourceChallenge({ status, headers });
  assert.equal(dpopResourceChallenge(null), null);
  assert.equal(dpopResourceChallenge('x'), null);
  assert.equal(challenge({ 'www-authenticate': 'DPoP error="use_dpop_nonce"', 'dpop-nonce': NONCE }, 200), null);
  assert.equal(challenge({ 'dpop-nonce': NONCE }), null);
  assert.equal(challenge({ 'www-authenticate': 7, 'dpop-nonce': NONCE }), null);
  assert.equal(challenge({ 'www-authenticate': 'Bearer realm="x"', 'dpop-nonce': NONCE }), null);
  assert.equal(challenge({ 'www-authenticate': 'DPoP error="invalid_token"', 'dpop-nonce': NONCE }), null);
  assert.equal(challenge({ 'www-authenticate': 'DPoP algs="ES256"', 'dpop-nonce': NONCE }), null);
  assert.equal(challenge({ 'www-authenticate': 'DPoP' }), null);
  assert.equal(challenge({ 'www-authenticate': 'DPoP error=' }), null);
  assert.equal(challenge({ 'www-authenticate': 'DPoP algs' }), null);
  assert.equal(challenge({ 'www-authenticate': 'DPoP error_description="uses error=\\"use_dpop_nonce\\""' }), null);
  assert.equal(challenge({ 'www-authenticate': 'DPoP error="use_dpop_nonce" , , ', 'dpop-nonce': NONCE }), NONCE);
  assert.equal(challenge({ 'www-authenticate': 'DPoP error="use_dpop_nonce"', 'dpop-nonce': NONCE }), NONCE);
  assert.equal(challenge({ 'www-authenticate': 'DPoP error=use_dpop_nonce', 'dpop-nonce': NONCE }), NONCE);
  assert.equal(challenge({ 'www-authenticate': 'dpop ERROR = "use_dpop_nonce"', 'DPoP-Nonce': NONCE }), NONCE);
  assert.equal(
    challenge({ 'wwW-Authenticate': 'Bearer realm="a, b", DPoP algs="EdDSA", error="use_dpop_nonce", x=y', 'dpop-nonce': NONCE }),
    NONCE,
  );
  const malformed = 'DPoP error_description="a, error=\\"use_dpop_nonce\\"", DPoP error="invalid_token"';
  assert.equal(challenge({ 'www-authenticate': malformed, 'dpop-nonce': NONCE }), null);
  assert.throws(() => challenge({ 'www-authenticate': 'DPoP error="use_dpop_nonce"' }), isInput);
  assert.throws(
    () => challenge({ 'www-authenticate': 'DPoP error="use_dpop_nonce"', 'dpop-nonce': 'bad nonce' }),
    isInput,
  );
  // Response headers may carry unrelated non-dpop params before the challenge.
  assert.equal(
    challenge({ 'www-authenticate': 'error="use_dpop_nonce", DPoP error="use_dpop_nonce"', 'dpop-nonce': NONCE }),
    NONCE,
  );
  assert.equal(challenge({ 'www-authenticate': 'DPoP realm="r", error="use_dpop_nonce"', 'dpop-nonce': NONCE }), NONCE);
  assert.equal(challenge({ 'www-authenticate': 'DPoP error="bad\\"quote"', 'dpop-nonce': NONCE }), null);
});

function orderFixture(auth: unknown) {
  const catalog = {
    operations: [
      { operationId: 'createOrder', method: 'POST', pathTemplate: '/orders', summary: 'Create an order', auth },
      { operationId: 'getOrder', method: 'GET', pathTemplate: '/orders/{orderId}', summary: 'Read an order', auth },
    ],
    environments: {
      'non-prod': { baseUrl: 'http://127.0.0.1:8080/v1/' },
      prod: { baseUrl: 'https://api.example.com' },
    },
  };
  const skill = {
    schema: API_SKILL_SCHEMA,
    name: 'dpop-order-flow',
    version: '1.0.0',
    inputs: {},
    steps: [
      {
        stepId: 'create',
        operationId: 'createOrder',
        method: 'POST',
        path: '/orders',
        inputs: { path: {}, query: {}, body: {} },
        extract: { outputs: { id: 'body.id' } },
        successCriteria: [],
        onSuccess: [],
        onFailure: [],
      },
      {
        stepId: 'read',
        operationId: 'getOrder',
        method: 'GET',
        path: '/orders/{orderId}',
        inputs: { path: { orderId: '{{steps.create.outputs.id}}' }, query: {}, body: {} },
        extract: { outputs: { id: 'body.id' } },
        successCriteria: [],
        onSuccess: [],
        onFailure: [],
      },
    ],
  };
  return { skill, catalog };
}

type Call = { stepId: string; method: string; url: string; headers: Record<string, string> };

function scriptedProxy(responses: Array<Record<string, unknown>>) {
  const calls: Call[] = [];
  let index = 0;
  const proxy = {
    transport: 'staff-proxy',
    invoke: async (request: Call) => {
      calls.push({
        stepId: request.stepId, method: request.method, url: request.url, headers: request.headers,
      });
      const scripted = responses[Math.min(index, responses.length - 1)]!;
      index += 1;
      return {
        via: 'staff-proxy', allowed: true, exchangeId: `ex_${index}`, status: 200,
        body: { id: 'ord-1' }, headers: {}, ...scripted,
      };
    },
  };
  return { proxy, calls };
}

function tokenSource(initial: string, refreshed?: string) {
  const state = { issued: 0, refreshes: [] as string[], current: initial };
  return {
    source: {
      token: async (): Promise<string> => {
        state.issued += 1;
        return state.current;
      },
      refresh: async (_id: string, stale: string): Promise<string> => {
        state.refreshes.push(stale);
        state.current = refreshed as string;
        return state.current;
      },
    },
    state,
  };
}

test('dpop-bound oauth2 credential wires the DPoP scheme, proof binding and nonce lifecycle through evaluation', async () => {
  const keys = generateDpopKeyPair('EdDSA');
  const prover = createDpopProver({ privateKey: keys.privateKey, now: () => NOW });
  const verifier = createDpopVerifier({ senderKeys: { client: keys.publicKey }, now: () => NOW });
  const registry = { api: { type: 'oauth2', dpop: true } };
  const { skill, catalog } = orderFixture({ credential: 'api' });

  // Missing signer fails closed before any proxy call, with only the credential id.
  const noSigner = tokenSource('at-1');
  await assert.rejects(evaluateSkill({
    skill, catalog, credentials: registry, oauth: noSigner.source, proxy: scriptedProxy([{}]).proxy,
  }), missingRef('api'));

  // Plain success: both steps carry the DPoP scheme and a proof bound to their request.
  const plain = scriptedProxy([{}]);
  const tokens = tokenSource('at-1');
  const evaluated = await evaluateSkill({
    skill, catalog, credentials: registry, oauth: tokens.source, dpop: prover, proxy: plain.proxy,
  });
  assert.equal(evaluated.pass, true);
  assert.equal(plain.calls.length, 2);
  for (const [index, call] of plain.calls.entries()) {
    assert.equal(call.headers.authorization, 'DPoP at-1');
    const verified = verifier.verify(call.headers.dpop, {
      method: call.method, url: call.url, holder: 'client', accessToken: 'at-1',
    });
    assert.equal(verified.ath, athOf('at-1'));
    assert.equal(verified.jti.length > 0, true);
    if (index === 1) assert.notEqual(verified.jti, proofOf(plain.calls[0]!.headers.dpop as string).payload.jti);
  }
  assert.equal(JSON.stringify(evaluated).includes('at-1'), false);
  assert.equal(JSON.stringify(evaluated).includes(plain.calls[0]!.headers.dpop as string), false);
  assert.equal(tokens.state.refreshes.length, 0);

  // A nonce challenge retries the same token with a fresh proof; the rotated
  // nonce from the next response is reused by the following step.
  const challenged = scriptedProxy([
    {
      status: 401,
      headers: {
        'www-authenticate': 'DPoP error="use_dpop_nonce", algs="EdDSA"',
        'dpop-nonce': NONCE,
      },
    },
    { headers: { 'dpop-nonce': ROTATED } },
    {},
  ]);
  const challengeTokens = tokenSource('at-1');
  const recovered = await evaluateSkill({
    skill, catalog, credentials: registry, oauth: challengeTokens.source, dpop: prover, proxy: challenged.proxy,
  });
  assert.equal(recovered.pass, true);
  assert.equal(recovered.trace[0]!.attempts, 2);
  assert.equal(challenged.calls.length, 3);
  assert.equal(proofOf(challenged.calls[0]!.headers.dpop as string).payload.nonce, undefined);
  assert.equal(proofOf(challenged.calls[1]!.headers.dpop as string).payload.nonce, NONCE);
  assert.equal(proofOf(challenged.calls[2]!.headers.dpop as string).payload.nonce, ROTATED);
  assert.notEqual(challenged.calls[0]!.headers.dpop, challenged.calls[1]!.headers.dpop);
  assert.equal(challengeTokens.state.refreshes.length, 0);

  // Once the nonce retry budget is spent the step stops failing and no refresh runs.
  const stuck = scriptedProxy([{
    status: 401, headers: { 'www-authenticate': 'DPoP error="use_dpop_nonce"', 'dpop-nonce': NONCE },
  }]);
  const stuckTokens = tokenSource('at-1');
  const exhausted = await evaluateSkill({
    skill, catalog, credentials: registry, oauth: stuckTokens.source, dpop: prover, proxy: stuck.proxy,
  });
  assert.equal(exhausted.pass, false);
  assert.equal(exhausted.trace.length, 1);
  assert.equal(exhausted.trace[0]!.attempts, 2);
  assert.equal(stuck.calls.length, 2);
  assert.equal(stuckTokens.state.refreshes.length, 0);

  // A malformed nonce on any DPoP response fails closed instead of being ignored.
  const malformed = scriptedProxy([{ headers: { 'dpop-nonce': 'bad nonce' } }]);
  await assert.rejects(evaluateSkill({
    skill, catalog, credentials: registry, oauth: tokenSource('at-1').source, dpop: prover, proxy: malformed.proxy,
  }), isInput);

  // A non-challenge 401 refreshes the token once and retries with a proof bound to the new token.
  const refreshed = scriptedProxy([
    { status: 401, headers: { 'www-authenticate': 'DPoP error="invalid_token"' } },
    {},
  ]);
  const refreshTokens = tokenSource('at-1', 'at-2');
  const retried = await evaluateSkill({
    skill, catalog, credentials: registry, oauth: refreshTokens.source, dpop: prover, proxy: refreshed.proxy,
  });
  assert.equal(retried.pass, true);
  assert.equal(retried.trace[0]!.attempts, 2);
  assert.deepEqual(refreshTokens.state.refreshes, ['at-1']);
  assert.equal(refreshed.calls[0]!.headers.authorization, 'DPoP at-1');
  assert.equal(refreshed.calls[1]!.headers.authorization, 'DPoP at-2');
  assert.equal(refreshed.calls[2]!.headers.authorization, 'DPoP at-2');
  assert.equal(proofOf(refreshed.calls[1]!.headers.dpop as string).payload.ath, athOf('at-2'));

  // A second 401 after the refresh is not retried again.
  const stillUnauthorized = scriptedProxy([{ status: 401 }]);
  const onceTokens = tokenSource('at-1', 'at-2');
  const rejected = await evaluateSkill({
    skill, catalog, credentials: registry, oauth: onceTokens.source, dpop: prover, proxy: stillUnauthorized.proxy,
  });
  assert.equal(rejected.pass, false);
  assert.equal(rejected.trace.length, 1);
  assert.deepEqual(onceTokens.state.refreshes, ['at-1']);
  assert.equal(stillUnauthorized.calls.length, 2);

  // A failing refresh maps to the evaluation failure code.
  const failedRefresh = scriptedProxy([{ status: 401 }]);
  const brokenTokens = {
    token: async () => 'at-1',
    refresh: async () => { throw new Error('refresh failed'); },
  };
  const failed = await evaluateSkill({
    skill, catalog, credentials: registry, oauth: brokenTokens, dpop: prover, proxy: failedRefresh.proxy,
  });
  assert.equal(failed.pass, false);
  assert.equal(failed.error, API_SKILL_ERRORS.EVALUATION_UNAVAILABLE);
  assert.equal(failedRefresh.calls.length, 1);
});

test('dpop signer option validation and released execution carry the DPoP binding', async () => {
  const keys = generateDpopKeyPair('ES256');
  const prover = createDpopProver({ privateKey: keys.privateKey, now: () => NOW });
  const verifier = createDpopVerifier({ senderKeys: { client: keys.publicKey }, now: () => NOW });
  const registry = { api: { type: 'oauth2', dpop: true } };
  const { skill, catalog } = orderFixture({ credential: 'api' });

  for (const dpop of [5, 'signer', {}, { jkt: 'short', prove: () => '' }, { jkt: JKT, prove: 7 }]) {
    await assert.rejects(evaluateSkill({
      skill, catalog, credentials: registry, oauth: tokenSource('at-1').source, dpop, proxy: scriptedProxy([{}]).proxy,
    }), isInput);
  }

  const evaluationProxy = scriptedProxy([{}]);
  const evaluation = await evaluateSkill({
    skill, catalog, credentials: registry, oauth: tokenSource('at-1').source, dpop: prover,
    proxy: evaluationProxy.proxy,
  });
  assert.equal(evaluation.pass, true);
  const changeSet = buildReleaseChangeSet({
    skill, catalog, evaluation, requestedBy: 'analyst', at: '2026-12-27T00:00:00Z',
  });

  for (const dpop of [5, {}, { jkt: JKT, prove: 'nope' }]) {
    await assert.rejects(executeReleasedSkill({
      skill, catalog, changeSet, credentials: registry, oauth: tokenSource('at-1').source, dpop,
      proxy: scriptedProxy([{}]).proxy,
    }), isInput);
  }

  const prodProxy = scriptedProxy([{}]);
  const execution = await executeReleasedSkill({
    skill, catalog, changeSet, credentials: registry, oauth: tokenSource('at-1').source, dpop: prover,
    proxy: prodProxy.proxy,
  });
  assert.equal(execution.ok, true);
  assert.equal(prodProxy.calls.length, 2);
  for (const call of prodProxy.calls) {
    assert.equal(call.headers.authorization, 'DPoP at-1');
    assert.equal(call.url.startsWith('https://api.example.com/'), true);
    const verified = verifier.verify(call.headers.dpop, {
      method: call.method, url: call.url, holder: 'client', accessToken: 'at-1',
    });
    assert.equal(verified.htu.startsWith('https://api.example.com/'), true);
  }
  assert.equal(JSON.stringify(execution).includes('at-1'), false);

  // A non-DPoP credential ignores an injected signer and keeps the Bearer scheme.
  const bearerRegistry = {
    api: { type: 'oauth2', headerName: 'Authorization', prefix: 'Bearer' },
  };
  const bearerProxy = scriptedProxy([{}]);
  const bearer = await evaluateSkill({
    skill, catalog, credentials: bearerRegistry, oauth: tokenSource('at-1').source, dpop: prover,
    proxy: bearerProxy.proxy,
  });
  assert.equal(bearer.pass, true);
  assert.equal(bearerProxy.calls[0]!.headers.Authorization, 'Bearer at-1');
  assert.equal(bearerProxy.calls[0]!.headers.dpop, undefined);
});

test('dpop oauth2 placement, flag and signer validation fail closed at the resolver', async () => {
  const keys = generateDpopKeyPair();
  const prover = createDpopProver({ privateKey: keys.privateKey, now: () => NOW });
  const issuer = createDpopNonceIssuer({ now: () => NOW });
  const nonce = issuer.issue();
  const verifier = createDpopVerifier({
    senderKeys: { client: keys.publicKey }, nonces: issuer, now: () => NOW,
  });
  const operation = { auth: { credential: 'api' } };
  const dpop = { dpop: prover, method: 'get', url: 'https://api.example.test/orders?q=1', nonce };
  const resolved = resolveOperationAuth(operation, {}, {
    credentials: { api: { type: 'oauth2', dpop: true } }, tokens: { api: 'at-1' }, dpop,
  });
  assert.equal(resolved.headers.authorization, 'DPoP at-1');
  assert.deepEqual(resolved.query, {});
  const checked = verifier.verify(resolved.headers.dpop, {
    method: 'GET', url: 'https://api.example.test/orders', holder: 'client', accessToken: 'at-1',
  });
  assert.equal(checked.nonce, nonce);
  assert.equal(checked.ath, athOf('at-1'));

  await assert.rejects(prepareOperationAuth(operation, {}, {
    credentials: { api: { type: 'oauth2', dpop: true } }, oauth: { token: async () => 'at-1' },
  }), missingRef('api'));
  assert.throws(() => resolveOperationAuth(operation, {}, {
    credentials: { api: { type: 'oauth2', dpop: true } }, tokens: { api: 'at-1' },
    dpop: 5 as unknown as OperationDpopOptions,
  }), isInput);
  assert.throws(() => resolveOperationAuth(operation, {}, {
    credentials: { api: { type: 'oauth2', dpop: true } }, tokens: { api: 'at-1' },
  }), missingRef('api'));

  for (const placement of [
    { prefix: 'Bearer' }, { headerName: 'Authorization' }, { name: 'token' }, { in: 'query' },
  ]) {
    assert.throws(() => resolveOperationAuth(operation, {}, {
      credentials: { api: { type: 'oauth2', dpop: true, ...placement } }, tokens: { api: 'at-1' }, dpop,
    }), isInput);
  }
  assert.throws(() => resolveOperationAuth(operation, {}, {
    credentials: { api: { type: 'oauth2', dpop: 'yes' } }, tokens: { api: 'at-1' }, dpop,
  }), isInput);
  // A non-oauth2 credential cannot carry the dpop flag, inline or referenced.
  assert.throws(() => resolveOperationAuth(operation, { A: 'v' }, {
    credentials: { api: { type: 'bearer', secretRef: '$secrets.A', dpop: true } }, dpop,
  }), isInput);
  assert.throws(() => resolveOperationAuth({
    auth: { type: 'bearer', secretRef: '$secrets.A', dpop: true },
  }, { A: 'v' }, { dpop }), isInput);

  // dpop: false keeps the explicit Bearer placement.
  const plain = resolveOperationAuth(operation, {}, {
    credentials: { api: { type: 'oauth2', dpop: false, headerName: 'Authorization', prefix: 'Bearer' } },
    tokens: { api: 'at-1' },
  });
  assert.deepEqual(plain.headers, { Authorization: 'Bearer at-1' });
});

test('oauth2DpopCredential is true only for an oauth2 reference explicitly marked dpop: true', () => {
  const reference = { auth: { credential: 'api' } };
  const registry = (entry: unknown) => ({ credentials: { api: entry } });
  assert.equal(oauth2DpopCredential(reference, registry({ type: 'oauth2', dpop: true })), true);
  assert.equal(oauth2DpopCredential(reference, registry({ type: 'oauth2' })), false);
  assert.equal(oauth2DpopCredential(reference, registry({ type: 'oauth2', dpop: false })), false);
  assert.equal(oauth2DpopCredential(reference, registry({ type: 'oauth2', dpop: 'yes' })), false);
  // Shapes that are not single-reference oauth2 descriptors report false.
  assert.equal(oauth2DpopCredential(
    { auth: { credential: 'api', headerName: 'Authorization' } }, registry({ type: 'oauth2', dpop: true }),
  ), false);
  assert.equal(oauth2DpopCredential(
    { auth: { type: 'bearer', secretRef: '$secrets.A' } }, { credentials: {} },
  ), false);
  assert.equal(oauth2DpopCredential(reference, registry({ type: 'bearer', dpop: true })), false);
  assert.equal(oauth2DpopCredential(reference, registry({ type: 'oauth2', credential: 'other', dpop: true })), false);
  assert.equal(oauth2DpopCredential(reference, registry({ type: 'oauth2', dpop: true, secretRef: '$secrets.A' })), true);
  assert.equal(oauth2DpopCredential(reference, { credentials: {} }), false);
  assert.equal(oauth2DpopCredential(null), false);
  assert.equal(oauth2DpopCredential({}), false);
});
