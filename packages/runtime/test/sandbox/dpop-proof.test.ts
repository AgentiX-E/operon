import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify as verifySignature,
} from 'node:crypto';
import {
  SandboxError, DPOP_PROOF_TYP, DPOP_PROOF_ALG, DPOP_PROOF_ALGS, DPOP_DEFAULTS, DPOP_ERRORS,
  generateDpopKeyPair, dpopThumbprintOfPublicKey, dpopHtuOf,
  createDpopProver, createDpopNonceIssuer, createDpopVerifier,
  createEgressPolicy, createMemoryWhitelistStore,
  createPermitBudgetGate, generatePermitKeyPair, createPermitSigner,
  createPermitHolderProofSigner,
} from '../../dist/sandbox/index.js';
import type { PermitReceipt } from '../../dist/sandbox/index.js';

const isCode = (code: string) => (error: unknown): boolean => error instanceof SandboxError && error.code === code;
const BAD = DPOP_ERRORS.MALFORMED;
const FORGED = DPOP_ERRORS.FORGED;
const MISMATCH = DPOP_ERRORS.MISMATCH;
const EXPIRED = DPOP_ERRORS.EXPIRED;
const REPLAY = DPOP_ERRORS.REPLAY;
const T0 = Date.parse('2026-12-27T00:00:00.000Z');
const IAT = Math.floor(T0 / 1000);
const T_HOUR = '2026-12-27T01:00:00.000Z';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const URL_ORDERS = 'https://api.example.test/orders';

const keys = generateDpopKeyPair();
const otherKeys = generateDpopKeyPair();
const authorityKeys = generatePermitKeyPair();
const holderKeys = generatePermitKeyPair();

const b64j = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
function jwkOfPem(pem: string): { kty: string; crv: string; x: string } {
  const exported = createPublicKey(pem).export({ format: 'jwk' }) as { kty: string; crv: string; x: string };
  return { kty: exported.kty, crv: exported.crv, x: exported.x };
}
function signSegments(header: unknown, payload: unknown, privateKey: string): string {
  const h = b64j(header);
  const p = b64j(payload);
  const s = sign(null, Buffer.from(`${h}.${p}`), createPrivateKey(privateKey)).toString('base64url');
  return `${h}.${p}.${s}`;
}
const goodHeader = (overrides: Record<string, unknown> = {}, jwk = jwkOfPem(keys.publicKey)) => ({
  typ: 'dpop+jwt', alg: 'EdDSA', jwk, ...overrides,
});
const goodPayload = (overrides: Record<string, unknown> = {}) => ({
  jti: 'jti-fixed', htm: 'POST', htu: URL_ORDERS, iat: IAT, ...overrides,
});
const signed = (
  header: unknown = goodHeader(), payload: unknown = goodPayload(),
  privateKey: string = keys.privateKey,
): string => signSegments(header, payload, privateKey);

function prove(overrides: Record<string, unknown> = {}, key = keys): string {
  return createDpopProver({ privateKey: key.privateKey, now: () => T0 }).prove({
    method: 'POST', url: 'https://API.example.test:443/orders?x=1#frag', ...overrides,
  } as never);
}

test('dpop constants, key pairs, thumbprints and htu normalization are closed', () => {
  assert.equal(DPOP_PROOF_TYP, 'dpop+jwt');
  assert.equal(DPOP_PROOF_ALG, 'EdDSA');
  assert.equal(Object.isFrozen(DPOP_DEFAULTS), true);
  assert.deepEqual(DPOP_DEFAULTS, {
    maxAgeMs: 300_000, nonceTtlMs: 300_000, maxOutstandingNonces: 1024, maxReplayEntries: 10_000,
  });
  assert.equal(Object.isFrozen(DPOP_ERRORS), true);
  assert.deepEqual(DPOP_ERRORS, {
    MALFORMED: 'E_EGRESS_BAD_REQUEST',
    FORGED: 'E_APPROVAL_FORGED',
    MISMATCH: 'E_APPROVAL_MISMATCH',
    EXPIRED: 'E_APPROVAL_EXPIRED',
    REPLAY: 'E_APPROVAL_REPLAY',
  });
  const pair = generateDpopKeyPair();
  assert.match(pair.publicKey, /^-----BEGIN PUBLIC KEY-----/);
  assert.match(pair.privateKey, /^-----BEGIN PRIVATE KEY-----/);
  const thumb = dpopThumbprintOfPublicKey(pair.publicKey);
  assert.match(thumb, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(thumb, dpopThumbprintOfPublicKey(pair.publicKey));
  assert.notEqual(thumb, dpopThumbprintOfPublicKey(keys.publicKey));
  const prover = createDpopProver({ privateKey: pair.privateKey, now: () => T0 });
  assert.equal(prover.jkt, thumb);
  assert.equal(Object.isFrozen(prover), true);

  assert.equal(dpopHtuOf('https://API.example.test:443/a/b?x=1#frag'), 'https://api.example.test/a/b');
  assert.equal(dpopHtuOf('http://host.test:8080'), 'http://host.test:8080/');
  assert.equal(dpopHtuOf('http://127.0.0.1:3000/a'), 'http://127.0.0.1:3000/a');
  for (const bad of [undefined, null, 5, '', 'not a url', 'ftp://host.test/a', 'file:///tmp/x']) {
    assert.throws(() => dpopHtuOf(bad), isCode(BAD), String(bad));
  }
  for (const bad of [null, [], 'x', 5, { privateKey: '' }, { privateKey: 'not a pem' }]) {
    assert.throws(() => createDpopProver(bad as never), isCode(BAD), JSON.stringify(bad));
  }
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.throws(() => createDpopProver({
    privateKey: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }), isCode(BAD));
  assert.throws(() => createDpopProver(undefined as never), isCode(BAD));
  assert.throws(() => createDpopProver({ privateKey: keys.privateKey }).prove(undefined as never), isCode(BAD));
  assert.throws(() => dpopThumbprintOfPublicKey(''), isCode(BAD));
  assert.throws(() => dpopThumbprintOfPublicKey('not a pem'), isCode(BAD));
  assert.throws(() => dpopThumbprintOfPublicKey(
    rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  ), isCode(BAD));
});

test('dpop prover validates inputs and emits a compact EdDSA proof with closed claims', () => {
  assert.throws(() => createDpopProver({ privateKey: keys.privateKey, now: 'x' as never }), isCode(BAD));
  const badClock = createDpopProver({ privateKey: keys.privateKey, now: () => Number.NaN });
  assert.throws(() => badClock.prove({ method: 'POST', url: URL_ORDERS }), isCode(BAD));
  assert.throws(() => prove({}, { privateKey: '' } as never), isCode(BAD));

  for (const input of [null, [], 'x']) {
    assert.throws(() => createDpopProver({ privateKey: keys.privateKey }).prove(input as never), isCode(BAD));
  }
  for (const method of ['', '   ', 'get!', 'GET POST', 5]) {
    assert.throws(() => prove({ method }), isCode(BAD), String(method));
  }
  for (const url of [undefined, '', 'bad-url', 'ftp://host.test/a']) {
    assert.throws(() => prove({ url }), isCode(BAD), String(url));
  }
  for (const iat of [-1, 1.5, 9_000_000_000_001, '5']) {
    assert.throws(() => prove({ iat }), isCode(BAD), String(iat));
  }
  for (const jti of ['', 'bad/jti', 'x'.repeat(129), 5]) {
    assert.throws(() => prove({ jti }), isCode(BAD), String(jti));
  }
  for (const accessToken of ['', 5]) {
    assert.throws(() => prove({ accessToken }), isCode(BAD), String(accessToken));
  }
  for (const nonce of ['short', 'bad!nonce-bad!nonce-xx', 'x'.repeat(129), 5]) {
    assert.throws(() => prove({ nonce }), isCode(BAD), String(nonce));
  }

  const prover = createDpopProver({ privateKey: keys.privateKey, now: () => T0 });
  const compact = prover.prove({
    method: ' post ', url: 'https://API.example.test:443/orders?x=1#frag',
    accessToken: 'tok-1', nonce: 'nonce-1234567890abcdef', jti: 'jti-explicit', iat: IAT,
  });
  const parts = compact.split('.');
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
  assert.equal(header.typ, 'dpop+jwt');
  assert.equal(header.alg, 'EdDSA');
  assert.deepEqual(Object.keys(header).sort(), ['alg', 'jwk', 'typ']);
  assert.equal(header.jwk.kty, 'OKP');
  assert.equal(header.jwk.crv, 'Ed25519');
  assert.equal(header.jwk.x, jwkOfPem(keys.publicKey).x);
  const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
  assert.deepEqual(Object.keys(payload).sort(), ['ath', 'htm', 'htu', 'iat', 'jti', 'nonce']);
  assert.equal(payload.htm, 'POST');
  assert.equal(payload.htu, URL_ORDERS);
  assert.equal(payload.iat, IAT);
  assert.equal(payload.jti, 'jti-explicit');
  assert.equal(payload.nonce, 'nonce-1234567890abcdef');
  assert.match(payload.ath, /^[A-Za-z0-9_-]{43}$/);

  const defaults = prover.prove({ method: 'GET', url: 'https://api.example.test/orders' });
  const defaultPayload = JSON.parse(
    Buffer.from(defaults.split('.')[1]!, 'base64url').toString('utf8'),
  );
  assert.equal(defaultPayload.iat, IAT);
  assert.match(defaultPayload.jti, /^[A-Za-z0-9_-]{24}$/);
  assert.deepEqual(Object.keys(defaultPayload).sort(), ['htm', 'htu', 'iat', 'jti']);
  const wall = createDpopProver({ privateKey: keys.privateKey })
    .prove({ method: 'GET', url: URL_ORDERS });
  const wallPayload = JSON.parse(Buffer.from(wall.split('.')[1]!, 'base64url').toString('utf8'));
  assert.ok(Math.abs(Number(wallPayload.iat) - Math.floor(Date.now() / 1000)) <= 1);
});

test('dpop nonce issuer issues single-use nonces with bounded backlog and expiry', () => {
  for (const bad of [null, [], 'x', 5]) {
    assert.throws(() => createDpopNonceIssuer(bad as never), isCode(BAD), JSON.stringify(bad));
  }
  assert.throws(() => createDpopNonceIssuer({ ttlMs: 0 }), isCode(BAD));
  assert.throws(() => createDpopNonceIssuer({ ttlMs: 1.5 }), isCode(BAD));
  assert.throws(() => createDpopNonceIssuer({ maxOutstanding: 0 }), isCode(BAD));
  assert.throws(() => createDpopNonceIssuer({ maxOutstanding: '2' as never }), isCode(BAD));
  assert.throws(() => createDpopNonceIssuer({ now: 'x' as never }), isCode(BAD));
  assert.throws(() => createDpopNonceIssuer({ now: () => Number.NaN }).issue(), isCode(BAD));

  let clock = T0;
  const issuer = createDpopNonceIssuer({ ttlMs: 1000, maxOutstanding: 1, now: () => clock });
  const first = issuer.issue();
  assert.match(first, /^[A-Za-z0-9_-]{32}$/);
  assert.throws(() => issuer.issue(), isCode(REPLAY));
  clock += 1000;
  const fresh = issuer.issue();
  assert.match(fresh, /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(fresh, first);

  const single = createDpopNonceIssuer({ ttlMs: 1000, maxOutstanding: 1, now: () => clock });
  const nonce = single.issue();
  assert.throws(() => single.issue(), isCode(REPLAY));
  for (const bad of ['', 'short', 'bad!nonce-bad!nonce-xx', 5, undefined]) {
    assert.throws(() => single.consume(bad), isCode(BAD), String(bad));
  }
  single.consume(nonce);
  assert.throws(() => single.consume(nonce), isCode(REPLAY));
  assert.throws(() => single.consume('nonce-1234567890abcdef'), isCode(REPLAY));
  clock += 1000;
  const next = single.issue();
  assert.notEqual(next, nonce);
  assert.throws(() => single.consume(nonce), isCode(REPLAY));

  const expiring = createDpopNonceIssuer({ ttlMs: 10, now: () => clock });
  const stale = expiring.issue();
  clock += 11;
  assert.throws(() => expiring.consume(stale), isCode(EXPIRED));

  const wall = createDpopNonceIssuer();
  const wallNonce = wall.issue();
  wall.consume(wallNonce);
});

test('dpop verifier validates options, binds sender keys and returns frozen claims', () => {
  for (const bad of [null, [], 'x', 5]) {
    assert.throws(() => createDpopVerifier(bad as never), isCode(BAD), JSON.stringify(bad));
  }
  for (const senderKeys of [null, [], 'x', {}, { '7bad': keys.publicKey }, { holder: '' }]) {
    assert.throws(() => createDpopVerifier({ senderKeys: senderKeys as never }), isCode(BAD), JSON.stringify(senderKeys));
  }
  for (const nonces of [null, [], 'x', { consume: 'x' }]) {
    assert.throws(() => createDpopVerifier({ nonces: nonces as never }), isCode(BAD), JSON.stringify(nonces));
  }
  assert.throws(() => createDpopVerifier({ maxAgeMs: 0 }), isCode(BAD));
  assert.throws(() => createDpopVerifier({ maxAgeMs: 1.5 }), isCode(BAD));
  assert.throws(() => createDpopVerifier({ maxReplayEntries: 0 }), isCode(BAD));
  assert.throws(() => createDpopVerifier({ maxReplayEntries: '5' as never }), isCode(BAD));
  assert.throws(() => createDpopVerifier({ now: 'x' as never }), isCode(BAD));

  const selfSigned = createDpopVerifier({ now: () => T0 });
  const plain = prove({ jti: 'jti-self', iat: IAT });
  const claims = selfSigned.verify(plain, { method: 'POST', url: 'https://api.example.test/orders' });
  assert.equal(Object.isFrozen(claims), true);
  assert.equal(claims.jkt, createDpopProver({ privateKey: keys.privateKey }).jkt);
  assert.equal(claims.htm, 'POST');
  assert.equal(claims.htu, URL_ORDERS);
  assert.equal(claims.jti, 'jti-self');
  assert.equal(claims.iat, IAT);
  assert.equal('ath' in claims, false);
  assert.equal('nonce' in claims, false);
  assert.throws(() => selfSigned.verify(prove({ jti: 'jti-self2' }), {
    method: 'POST', url: URL_ORDERS, holder: 'holder-a',
  }), isCode(MISMATCH));

  const bound = createDpopVerifier({
    senderKeys: { 'holder-a': keys.publicKey }, now: () => T0,
  });
  const withToken = prove({ jti: 'jti-bound', accessToken: 'tok-bound', iat: IAT });
  const verified = bound.verify(withToken, {
    method: 'POST', url: 'https://api.example.test/orders?x=1',
    holder: 'holder-a', accessToken: 'tok-bound',
  });
  assert.equal(verified.jkt, createDpopProver({ privateKey: keys.privateKey }).jkt);
  assert.match(verified.ath ?? '', /^[A-Za-z0-9_-]{43}$/);

  const wall = createDpopVerifier();
  const wallProof = createDpopProver({ privateKey: keys.privateKey })
    .prove({ method: 'GET', url: URL_ORDERS });
  assert.equal(wall.verify(wallProof, { method: 'GET', url: URL_ORDERS }).htm, 'GET');
});

test('dpop verifier rejects malformed proofs, headers, payloads and demands with named errors', () => {
  const verifier = createDpopVerifier({
    senderKeys: { 'holder-a': keys.publicKey }, now: () => T0,
  });
  const demand = { method: 'POST', url: URL_ORDERS, holder: 'holder-a' };
  const jwk = jwkOfPem(keys.publicKey);

  for (const proof of [
    undefined, null, 5, '', 'a.b', 'a.b.c.d', 'a..c', '+.b.c', 'a.b+ .c',
  ]) {
    assert.throws(() => verifier.verify(proof, demand), isCode(BAD), String(proof));
  }
  const h = b64j(goodHeader());
  const p = b64j(goodPayload());
  assert.throws(() => verifier.verify(`${Buffer.from('{bad').toString('base64url')}.${p}.AAAA`, demand), isCode(BAD));
  assert.throws(() => verifier.verify(`${h}.${Buffer.from('{bad').toString('base64url')}.AAAA`, demand), isCode(BAD));
  assert.throws(() => verifier.verify(`${h}.${p}.AAAA`, demand), isCode(FORGED));

  for (const header of [
    `${b64j(['x'])}.${p}.AAAA`, `${b64j(null)}.${p}.AAAA`,
    `${b64j('text')}.${p}.AAAA`, `${b64j(5)}.${p}.AAAA`,
    signed({ typ: 'dpop+jwt', alg: 'EdDSA' }, goodPayload()),
    signed({ ...goodHeader(), extra: true }, goodPayload()),
    signed(goodHeader({ typ: 'jwt' }), goodPayload()),
    signed(goodHeader({ alg: 'none' }), goodPayload()),
    signed(goodHeader({ jwk: null }), goodPayload()),
    signed(goodHeader({ jwk: 'x' }), goodPayload()),
    signed(goodHeader({ jwk: [] }), goodPayload()),
    signed(goodHeader({ jwk: { ...jwk, extra: 1 } }), goodPayload()),
    signed(goodHeader({ jwk: { kty: 'RSA', crv: 'Ed25519', x: jwk.x } }), goodPayload()),
    signed(goodHeader({ jwk: { kty: 'OKP', crv: 'X25519', x: jwk.x } }), goodPayload()),
    signed(goodHeader({ jwk: { kty: 'OKP', crv: 'Ed25519', x: 5 } }), goodPayload()),
    signed(goodHeader({ jwk: { kty: 'OKP', crv: 'Ed25519', x: 'too-short' } }), goodPayload()),
  ]) {
    assert.throws(() => verifier.verify(header, demand), isCode(BAD), header);
  }

  for (const payload of [
    `${h}.${b64j(['x'])}.AAAA`, `${h}.${b64j(null)}.AAAA`,
    `${h}.${b64j('text')}.AAAA`, `${h}.${b64j(5)}.AAAA`,
    signed(goodHeader(), { ...goodPayload(), extra: true }),
    signed(goodHeader(), goodPayload({ htm: 'post' })),
    signed(goodHeader(), goodPayload({ htm: 'BAD METHOD' })),
    signed(goodHeader(), goodPayload({ htu: 'https://api.example.test/orders?x=1' })),
    signed(goodHeader(), goodPayload({ htu: 'https://api.example.test/orders#frag' })),
    signed(goodHeader(), goodPayload({ htu: 'relative/path' })),
    signed(goodHeader(), goodPayload({ iat: '1' })),
    signed(goodHeader(), goodPayload({ iat: -1 })),
    signed(goodHeader(), goodPayload({ iat: 1.5 })),
    signed(goodHeader(), goodPayload({ jti: '' })),
    signed(goodHeader(), goodPayload({ jti: 'bad/jti' })),
    signed(goodHeader(), goodPayload({ ath: 'short' })),
    signed(goodHeader(), goodPayload({ ath: 5 })),
    signed(goodHeader(), goodPayload({ nonce: 'short' })),
    signed(goodHeader(), goodPayload({ nonce: 5 })),
  ]) {
    assert.throws(() => verifier.verify(payload, demand), isCode(BAD), payload);
  }

  for (const badDemand of [
    null, [], 'x',
    { method: '', url: URL_ORDERS },
    { method: 'POST', url: 'ftp://api.example.test/a' },
    { method: 'POST', url: URL_ORDERS, holder: '1bad' },
    { method: 'POST', url: URL_ORDERS, holder: 5 },
    { method: 'POST', url: URL_ORDERS, accessToken: '' },
    { method: 'POST', url: URL_ORDERS, accessToken: 5 },
  ]) {
    assert.throws(() => verifier.verify(prove({ jti: 'jti-demand' }), badDemand as never), isCode(BAD), JSON.stringify(badDemand));
  }
});

test('dpop verifier enforces signature, request binding, ath, sender, freshness, nonce and replay', () => {
  const verifier = createDpopVerifier({
    senderKeys: { 'holder-a': keys.publicKey }, now: () => T0,
  });
  const demand = { method: 'POST', url: URL_ORDERS, holder: 'holder-a' };

  // A proof whose header names one key while another key signed it is forged.
  assert.throws(() => verifier.verify(
    signed(goodHeader(), goodPayload(), otherKeys.privateKey), demand,
  ), isCode(FORGED));
  const tampered = signed();
  const [th, tp, ts] = tampered.split('.') as [string, string, string];
  const flipped = `${ts.slice(0, 10)}${ts[10] === 'A' ? 'B' : 'A'}${ts.slice(11)}`;
  assert.throws(() => verifier.verify(`${th}.${tp}.${flipped}`, demand), isCode(FORGED));

  assert.throws(() => verifier.verify(prove({ jti: 'jti-method' }), { ...demand, method: 'GET', url: URL_ORDERS }),
    isCode(MISMATCH));
  assert.throws(() => verifier.verify(prove({ jti: 'jti-url' }), { ...demand, url: 'https://api.example.test/other' }),
    isCode(MISMATCH));
  assert.throws(() => verifier.verify(prove({ jti: 'jti-noath' }), { ...demand, accessToken: 'tok' }),
    isCode(MISMATCH));
  assert.throws(() => verifier.verify(prove({ jti: 'jti-extraath', accessToken: 'tok' }), demand),
    isCode(MISMATCH));
  assert.throws(() => verifier.verify(
    prove({ jti: 'jti-wrongath', accessToken: 'tok-1' }),
    { ...demand, accessToken: 'tok-2' },
  ), isCode(MISMATCH));

  assert.throws(() => verifier.verify(prove({ jti: 'jti-noholder' }), {
    method: 'POST', url: URL_ORDERS,
  }), isCode(MISMATCH));
  assert.throws(() => verifier.verify(prove({ jti: 'jti-unknown' }), {
    ...demand, holder: 'holder-z',
  }), isCode(MISMATCH));
  assert.throws(() => verifier.verify(prove({ jti: 'jti-other', iat: IAT }, otherKeys), demand),
    isCode(MISMATCH));

  assert.throws(() => createDpopVerifier({
    senderKeys: { 'holder-a': keys.publicKey }, now: () => T0 - 1000,
  }).verify(prove({ jti: 'jti-future', iat: IAT }), demand), isCode(MISMATCH));
  assert.throws(() => createDpopVerifier({
    senderKeys: { 'holder-a': keys.publicKey }, now: () => T0 + 300_001,
  }).verify(prove({ jti: 'jti-stale', iat: IAT }), demand), isCode(EXPIRED));

  let issuerClock = T0;
  const issuer = createDpopNonceIssuer({ now: () => issuerClock });
  const withNonce = createDpopVerifier({
    senderKeys: { 'holder-a': keys.publicKey }, nonces: issuer, now: () => issuerClock,
  });
  const nonce = issuer.issue();
  assert.throws(() => withNonce.verify(prove({ jti: 'jti-missing-nonce' }), demand), isCode(MISMATCH));
  const once = withNonce.verify(prove({ jti: 'jti-nonce-ok', nonce }), demand);
  assert.equal(once.nonce, nonce);
  const replayedNonce = issuer.issue();
  withNonce.verify(prove({ jti: 'jti-nonce-a', nonce: replayedNonce }), demand);
  assert.throws(() => withNonce.verify(prove({ jti: 'jti-nonce-b', nonce: replayedNonce }), demand),
    isCode(REPLAY));
  assert.throws(() => withNonce.verify(prove({ jti: 'jti-nonce-unknown', nonce: 'A'.repeat(24) }), demand),
    isCode(REPLAY));
  const expiringIssuer = createDpopNonceIssuer({ ttlMs: 10, now: () => issuerClock });
  const staleNonce = expiringIssuer.issue();
  const expiringVerifier = createDpopVerifier({
    senderKeys: { 'holder-a': keys.publicKey }, nonces: expiringIssuer, now: () => issuerClock,
  });
  issuerClock += 11;
  assert.throws(() => expiringVerifier.verify(prove({ jti: 'jti-nonce-stale', nonce: staleNonce }), demand),
    isCode(EXPIRED));

  const unconfigured = createDpopVerifier({ senderKeys: { 'holder-a': keys.publicKey }, now: () => T0 });
  assert.throws(() => unconfigured.verify(prove({ jti: 'jti-unexpected-nonce', nonce: 'B'.repeat(24) }), demand),
    isCode(MISMATCH));

  const replayProof = prove({ jti: 'jti-replay' });
  verifier.verify(replayProof, demand);
  assert.throws(() => verifier.verify(replayProof, demand), isCode(REPLAY));
  assert.throws(() => verifier.verify(prove({ jti: 'jti-replay', iat: IAT }), demand), isCode(REPLAY));

  let clock = T0;
  const bounded = createDpopVerifier({
    senderKeys: { 'holder-a': keys.publicKey }, maxReplayEntries: 1, now: () => clock,
  });
  const byClock = createDpopProver({ privateKey: keys.privateKey, now: () => clock });
  bounded.verify(byClock.prove({ method: 'POST', url: URL_ORDERS, jti: 'jti-cap-a' }), demand);
  const second = byClock.prove({ method: 'POST', url: URL_ORDERS, jti: 'jti-cap-b' });
  assert.throws(() => bounded.verify(second, demand), isCode(REPLAY));
  clock += 300_001;
  assert.equal(bounded.verify(byClock.prove({ method: 'POST', url: URL_ORDERS, jti: 'jti-cap-c' }), demand).jti,
    'jti-cap-c');
});

function issuePermit(id: string, overrides: Record<string, unknown> = {}): PermitReceipt {
  return createPermitSigner({
    keyId: 'issuer-a', privateKey: authorityKeys.privateKey, now: () => T0,
  }).issue({
    id, holder: 'holder-a', host: 'api.example.test', methods: ['POST'], argumentDigest: DIGEST,
    expiresAt: T_HOUR, maxUses: 5, ...overrides,
  } as never);
}

function holderProofFor(permit: unknown): unknown {
  return createPermitHolderProofSigner({
    keyId: 'holder-a', privateKey: holderKeys.privateKey, now: () => T0,
  }).prove({
    receipt: permit, host: 'api.example.test', port: 443, method: 'POST', argumentDigest: DIGEST,
  } as never);
}

test('egress policy verifies DPoP sender proofs before consuming permits', () => {
  const store = createMemoryWhitelistStore();
  let nonceClock = T0;
  const nonceIssuer = createDpopNonceIssuer({ now: () => nonceClock });
  const policy = createEgressPolicy({
    store, now: () => T0,
    permits: {
      trustedKeys: { 'issuer-a': authorityKeys.publicKey },
      holderKeys: { 'holder-a': holderKeys.publicKey },
      requireHolderProof: true,
      dpop: {
        senderKeys: { 'holder-a': holderKeys.publicKey },
        nonces: nonceIssuer, maxAgeMs: 600_000, maxReplayEntries: 100,
      },
    },
  });
  const prover = createDpopProver({ privateKey: holderKeys.privateKey, now: () => T0 });
  const call = (permit: PermitReceipt, overrides: Record<string, unknown> = {}) => policy.authorize({
    runId: 'run-dpop', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: DIGEST, permit, proof: holderProofFor(permit),
    dpop: prover.prove({
      method: 'POST', url: URL_ORDERS, nonce: nonceIssuer.issue(), accessToken: 'tok-egress',
    }),
    accessToken: 'tok-egress', ...overrides,
  } as never);

  const permit = issuePermit('pr_dpop_ok');
  const result = call(permit);
  assert.deepEqual(result, {
    allowed: true, via: 'permit', host: 'api.example.test', port: 443, method: 'POST',
    rule: { expiresAt: T_HOUR, grantedBy: 'permit:issuer-a' },
  });

  assert.throws(() => call(issuePermit('pr_dpop_missing'), { dpop: undefined }), isCode(BAD));
  assert.throws(() => call(issuePermit('pr_dpop_ath'), { accessToken: 'tok-other' }), isCode(MISMATCH));
  assert.throws(() => call(issuePermit('pr_dpop_wrong_method'), {
    dpop: prover.prove({ method: 'GET', url: URL_ORDERS, nonce: nonceIssuer.issue() }), accessToken: undefined,
  }), isCode(MISMATCH));
  const issued = prover.prove({ method: 'POST', url: URL_ORDERS, nonce: nonceIssuer.issue() });
  assert.throws(() => call(issuePermit('pr_dpop_wrong_url'), {
    url: 'https://api.example.test/other', dpop: issued, accessToken: undefined,
  }), isCode(MISMATCH));
  const replayProof = prover.prove({ method: 'POST', url: URL_ORDERS, nonce: nonceIssuer.issue() });
  assert.equal(policy.authorize({
    runId: 'run-dpop', url: URL_ORDERS, method: 'POST', argumentDigest: DIGEST,
    permit: issuePermit('pr_dpop_replay_a'), proof: holderProofFor(issuePermit('pr_dpop_replay_a')),
    dpop: replayProof,
  } as never).allowed, true);
  const replayPermit = issuePermit('pr_dpop_replay_b');
  assert.throws(() => policy.authorize({
    runId: 'run-dpop', url: URL_ORDERS, method: 'POST', argumentDigest: DIGEST,
    permit: replayPermit, proof: holderProofFor(replayPermit), dpop: replayProof,
  } as never), isCode(REPLAY));

  const foreign = createDpopProver({ privateKey: otherKeys.privateKey, now: () => T0 })
    .prove({ method: 'POST', url: URL_ORDERS });
  const foreignPermit = issuePermit('pr_dpop_foreign');
  assert.throws(() => policy.authorize({
    runId: 'run-dpop', url: URL_ORDERS, method: 'POST', argumentDigest: DIGEST,
    permit: foreignPermit, proof: holderProofFor(foreignPermit), dpop: foreign,
  } as never), isCode(MISMATCH));

  const loosePolicy = createEgressPolicy({
    store, now: () => T0,
    permits: { trustedKeys: { 'issuer-a': authorityKeys.publicKey }, dpop: { senderKeys: { 'holder-a': keys.publicKey } } },
  });
  const unknownPermit = issuePermit('pr_dpop_unknown', { holder: 'holder-b' });
  assert.throws(() => loosePolicy.authorize({
    runId: 'run-loose', url: URL_ORDERS, method: 'POST', argumentDigest: DIGEST,
    permit: unknownPermit,
    dpop: createDpopProver({ privateKey: otherKeys.privateKey, now: () => T0 })
      .prove({ method: 'POST', url: URL_ORDERS }),
  } as never), isCode(MISMATCH));

  const plainPolicy = createEgressPolicy({
    store, now: () => T0, permits: { trustedKeys: { 'issuer-a': authorityKeys.publicKey } },
  });
  const plainPermit = issuePermit('pr_plain');
  assert.throws(() => plainPolicy.authorize({
    runId: 'run-plain', url: URL_ORDERS, method: 'POST', argumentDigest: DIGEST,
    permit: plainPermit, dpop: prove({ jti: 'jti-unconfigured' }),
  } as never), isCode(BAD));
  assert.throws(() => plainPolicy.authorize({
    runId: 'run-plain', url: URL_ORDERS, method: 'POST', argumentDigest: DIGEST,
    permit: plainPermit, accessToken: 'tok',
  } as never), isCode(BAD));

  assert.throws(() => policy.authorize({
    runId: 'run-no-permit', url: URL_ORDERS, method: 'POST', argumentDigest: DIGEST,
    dpop: prover.prove({ method: 'POST', url: URL_ORDERS, iat: IAT }),
  } as never), isCode(BAD));
  assert.throws(() => policy.authorize({
    runId: 'run-whitelist', url: URL_ORDERS, method: 'POST', argumentDigest: DIGEST,
  } as never), (error: unknown) => error instanceof SandboxError
    && error.code === 'E_EGRESS_ASK_UNAVAILABLE');

  for (const dpop of [null, [], 'x']) {
    assert.throws(() => createEgressPolicy({
      store, permits: { trustedKeys: { 'issuer-a': authorityKeys.publicKey }, dpop: dpop as never },
    }), isCode(BAD), JSON.stringify(dpop));
  }
  assert.throws(() => createEgressPolicy({
    store, permits: { trustedKeys: { 'issuer-a': authorityKeys.publicKey }, dpop: {} as never },
  }), isCode(BAD));
  assert.throws(() => createEgressPolicy({
    store, permits: {
      trustedKeys: { 'issuer-a': authorityKeys.publicKey },
      dpop: { senderKeys: {}, maxAgeMs: 0 } as never,
    },
  }), isCode(BAD));
  assert.throws(() => createEgressPolicy({
    store, permits: { trustedKeys: { 'issuer-a': authorityKeys.publicKey }, dpop: { senderKeys: {} } },
  }), isCode(BAD));
  assert.throws(() => createEgressPolicy({
    store, permits: { budget: { gate: { charge: () => null } as never, capabilityId: 'cap', amount: 1 }, dpop: { senderKeys: { 'holder-a': holderKeys.publicKey } } },
  }), isCode(BAD));
});

test('egress permit budget mode verifies DPoP before an atomic charge and exposes read-only verify', () => {
  const store = createMemoryWhitelistStore();
  const gate = createPermitBudgetGate({
    trustedKeys: { 'issuer-a': authorityKeys.publicKey },
    now: () => T0,
  });
  gate.registerCapability({ capabilityId: 'cap_dpop', total: 10 });
  gate.registerCapability({ capabilityId: 'cap_dpop_epoch', total: 5 });
  const policy = createEgressPolicy({
    store, now: () => T0, epoch: 'e1',
    permits: {
      budget: { gate, capabilityId: 'cap_dpop', amount: 2 },
      dpop: { senderKeys: { 'holder-a': holderKeys.publicKey } },
    },
  });
  const prover = createDpopProver({ privateKey: holderKeys.privateKey, now: () => T0 });
  const permit = issuePermit('pr_budget_dpop', { epoch: 'e1' });
  const demand = { host: 'api.example.test', port: 443, method: 'POST', argumentDigest: DIGEST };

  const verified = gate.verify({ chain: permit, demand, epoch: 'e1', capabilityId: 'cap_dpop', amount: 2 });
  assert.equal(verified.leaf.id, 'pr_budget_dpop');
  const epochPermit = issuePermit('pr_budget_epoch', { epoch: 'e1' });
  assert.equal(gate.verify({
    chain: epochPermit, demand, epoch: 'e1', capabilityId: 'cap_dpop_epoch', amount: 1,
  }).leaf.id, 'pr_budget_epoch');
  const unboundPermit = issuePermit('pr_budget_unbound');
  assert.equal(gate.verify({
    chain: unboundPermit, demand, capabilityId: 'cap_dpop', amount: 1,
  }).leaf.id, 'pr_budget_unbound');
  assert.throws(() => gate.verify(null as never), isCode(BAD));
  assert.throws(() => gate.verify({ chain: permit, demand: null, capabilityId: 'cap_dpop', amount: 2 } as never),
    isCode(BAD));

  const authorize = (overrides: Record<string, unknown> = {}) => policy.authorize({
    runId: 'run-budget-dpop', url: URL_ORDERS, method: 'POST', argumentDigest: DIGEST,
    permit, operationKey: 'op_dpop', ...overrides,
  } as never);
  assert.throws(() => authorize({ dpop: prover.prove({ method: 'GET', url: URL_ORDERS }) }), isCode(MISMATCH));
  assert.throws(() => authorize(), isCode(BAD));
  assert.equal(gate.capability('cap_dpop')?.reserved, 0);
  assert.equal(gate.isPermitTombstoned('pr_budget_dpop'), false);

  const charged = authorize({ dpop: prover.prove({ method: 'POST', url: URL_ORDERS, jti: 'jti-budget' }) });
  assert.equal(charged.via, 'permit');
  assert.equal(gate.capability('cap_dpop')?.reserved, 2);
  assert.equal(gate.operation('cap_dpop', 'op_dpop')?.amount, 2);

});

test('dpop ES256 proofs use P-256 JWKs, IEEE P1363 signatures and RFC 7638 thumbprints', () => {
  assert.equal(Object.isFrozen(DPOP_PROOF_ALGS), true);
  assert.deepEqual([...DPOP_PROOF_ALGS], ['EdDSA', 'ES256']);
  for (const alg of ['RS256', '', null, 5]) {
    assert.throws(() => generateDpopKeyPair(alg as never), isCode(BAD), String(alg));
  }

  const ec = generateDpopKeyPair('ES256');
  const ecPublic = createPublicKey(ec.publicKey);
  assert.equal(ecPublic.asymmetricKeyType, 'ec');
  assert.equal(ecPublic.asymmetricKeyDetails?.namedCurve, 'prime256v1');
  const exported = ecPublic.export({ format: 'jwk' }) as {
    kty: string; crv: string; x: string; y: string;
  };
  assert.equal(exported.kty, 'EC');
  assert.equal(exported.crv, 'P-256');
  const expectedThumb = createHash('sha256')
    .update(`{"crv":"P-256","kty":"EC","x":"${exported.x}","y":"${exported.y}"}`)
    .digest('base64url');
  assert.equal(dpopThumbprintOfPublicKey(ec.publicKey), expectedThumb);

  const prover = createDpopProver({ privateKey: ec.privateKey, now: () => T0 });
  assert.equal(prover.jkt, expectedThumb);
  const nonceIssuer = createDpopNonceIssuer({ now: () => T0 });
  const issuedNonce = nonceIssuer.issue();
  const proof = prover.prove({
    method: 'POST', url: 'https://AS.example.test/token?x=1#frag',
    nonce: issuedNonce, accessToken: 'tok-es256', jti: 'jti-es256', iat: IAT,
  });
  const [h, p, s] = proof.split('.') as [string, string, string];
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  assert.equal(header.typ, 'dpop+jwt');
  assert.equal(header.alg, 'ES256');
  assert.deepEqual(Object.keys(header).sort(), ['alg', 'jwk', 'typ']);
  assert.deepEqual(header.jwk, { kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y });
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  assert.equal(payload.htm, 'POST');
  assert.equal(payload.htu, 'https://as.example.test/token');
  assert.equal(payload.nonce, issuedNonce);
  assert.equal(payload.jti, 'jti-es256');
  assert.equal(payload.iat, IAT);
  assert.equal(payload.ath, createHash('sha256').update('tok-es256').digest('base64url'));

  // Independent RFC 7515/7518 check: SHA-256 over the signing input and a raw 64-byte r||s signature.
  const signature = Buffer.from(s, 'base64url');
  assert.equal(signature.length, 64);
  assert.equal(verifySignature('sha256', Buffer.from(`${h}.${p}`), {
    key: ecPublic, dsaEncoding: 'ieee-p1363',
  }, signature), true);
  assert.equal(verifySignature('sha256', Buffer.from(`${h}.${p}`), {
    key: ecPublic, dsaEncoding: 'ieee-p1363',
  }, Buffer.concat([signature.subarray(0, 32), Buffer.alloc(32)])), false);

  const verifier = createDpopVerifier({
    senderKeys: { 'holder-ec': ec.publicKey }, nonces: nonceIssuer, now: () => T0,
  });
  const claims = verifier.verify(proof, {
    method: 'POST', url: 'https://as.example.test/token', holder: 'holder-ec', accessToken: 'tok-es256',
  });
  assert.equal(claims.jkt, expectedThumb);
  assert.equal(claims.nonce, issuedNonce);
  // External servers may use dotted base64url nonces; the nonce survives proof round-trip.
  const dotted = createDpopProver({ privateKey: ec.privateKey, now: () => T0 }).prove({
    method: 'POST', url: 'https://as.example.test/token',
    nonce: 'nonce.1234567890-abc_XYZ', jti: 'jti-dotted',
  });
  assert.equal(claims.ath, createHash('sha256').update('tok-es256').digest('base64url'));

  // A P-256 proof signed by a different P-256 key is forged, and a P-256 key
  // presented under EdDSA (or an Ed25519 key under ES256) is structurally wrong.
  const otherEc = generateDpopKeyPair('ES256');
  const forged = createDpopProver({ privateKey: otherEc.privateKey, now: () => T0 })
    .prove({ method: 'POST', url: 'https://as.example.test/token', jti: 'jti-forged' });
  assert.throws(() => verifier.verify(forged, {
    method: 'POST', url: 'https://as.example.test/token', holder: 'holder-ec',
  }), isCode(MISMATCH));
  // The dotted nonce verifies through a nonce port and the same proof then replays.
  const dottedVerifier = createDpopVerifier({
    senderKeys: { 'holder-ec': ec.publicKey }, nonces: { consume: () => {} } as never, now: () => T0,
  });
  assert.equal(dottedVerifier.verify(dotted, {
    method: 'POST', url: 'https://as.example.test/token', holder: 'holder-ec',
  }).nonce, 'nonce.1234567890-abc_XYZ');
  assert.throws(() => dottedVerifier.verify(dotted, {
    method: 'POST', url: 'https://as.example.test/token', holder: 'holder-ec',
  }), isCode(REPLAY));
  const ecJwk = header.jwk as Record<string, unknown>;
  const edJwk = jwkOfPem(keys.publicKey);
  for (const badHeader of [
    { typ: 'dpop+jwt', alg: 'EdDSA', jwk: ecJwk },
    { typ: 'dpop+jwt', alg: 'ES256', jwk: edJwk },
    { typ: 'dpop+jwt', alg: 'ES256', jwk: { ...ecJwk, kty: 'OKP' } },
    { typ: 'dpop+jwt', alg: 'ES256', jwk: { ...ecJwk, crv: 'P-384' } },
    { typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256', x: ecJwk.x } },
    { typ: 'dpop+jwt', alg: 'ES256', jwk: { ...ecJwk, extra: true } },
    { typ: 'dpop+jwt', alg: 'ES256', jwk: { ...ecJwk, x: 5 } },
    { typ: 'dpop+jwt', alg: 'ES256', jwk: { ...ecJwk, y: 'short' } },
    { typ: 'dpop+jwt', alg: 'ES256', jwk: { ...ecJwk, x: 'A'.repeat(43), y: 'A'.repeat(43) } },
  ]) {
    assert.throws(() => verifier.verify(
      signed(badHeader, goodPayload(), ec.privateKey), {
        method: 'POST', url: URL_ORDERS, holder: 'holder-ec',
      },
    ), isCode(BAD), JSON.stringify(badHeader));
  }
  assert.throws(() => prover.prove({ method: 'POST', url: URL_ORDERS, nonce: 'short' }), isCode(BAD));
  assert.throws(() => dpopThumbprintOfPublicKey(5), isCode(BAD));
  assert.throws(() => createDpopProver({ privateKey: ec.privateKey }).prove({ method: '', url: URL_ORDERS }), isCode(BAD));
});

test('egress policy accepts ES256 DPoP sender proofs against P-256 sender keys', () => {
  const ec = generateDpopKeyPair('ES256');
  const store = createMemoryWhitelistStore();
  const policy = createEgressPolicy({
    store, now: () => T0,
    permits: {
      trustedKeys: { 'issuer-a': authorityKeys.publicKey },
      holderKeys: { 'holder-a': holderKeys.publicKey },
      requireHolderProof: true,
      dpop: { senderKeys: { 'holder-a': ec.publicKey } },
    },
  });
  const permit = issuePermit('pr_dpop_es256');
  const prover = createDpopProver({ privateKey: ec.privateKey, now: () => T0 });
  const result = policy.authorize({
    runId: 'run-es256', url: URL_ORDERS, method: 'POST', argumentDigest: DIGEST,
    permit, proof: holderProofFor(permit), accessToken: 'tok-es256',
    dpop: prover.prove({ method: 'POST', url: URL_ORDERS, accessToken: 'tok-es256', jti: 'jti-e2e' }),
  } as never);
  assert.deepEqual(result, {
    allowed: true, via: 'permit', host: 'api.example.test', port: 443, method: 'POST',
    rule: { expiresAt: T_HOUR, grantedBy: 'permit:issuer-a' },
  });
  const badPermit = issuePermit('pr_dpop_es256_bad');
  assert.throws(() => policy.authorize({
    runId: 'run-es256', url: URL_ORDERS, method: 'POST', argumentDigest: DIGEST,
    permit: badPermit, proof: holderProofFor(badPermit), accessToken: 'tok-es256',
    dpop: createDpopProver({ privateKey: holderKeys.privateKey, now: () => T0 })
      .prove({ method: 'POST', url: URL_ORDERS, accessToken: 'tok-es256', jti: 'jti-ed-mismatch' }),
  } as never), isCode(MISMATCH));
});
