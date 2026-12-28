import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  createEgressPolicy, createMemoryWhitelistStore, hash,
  generatePermitKeyPair, permitReceiptDigest,
  createPermitSigner, createPermitHolderProofSigner, createPermitVerifier,
  permitHolderProofSigningInput,
  PERMIT_HOLDER_PROOF_SCHEMA, PERMIT_HOLDER_PROOF_DEFAULTS, PERMIT_ERRORS,
  SandboxError,
} from '../../dist/sandbox/index.js';
import type {
  PermitReceipt, PermitHolderProof, PermitHolderProofClaims, PermitHolderProofInput,
} from '../../dist/sandbox/index.js';

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;
const BAD = PERMIT_ERRORS.MALFORMED;
const T0 = Date.parse('2026-12-27T00:00:00.000Z');
const T0_ISO = '2026-12-27T00:00:00.000Z';
const T_HOUR = '2026-12-27T01:00:00.000Z';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER_DIGEST = `sha256:${'b'.repeat(64)}`;

const issuerKeys = generatePermitKeyPair();
const holderKeys = generatePermitKeyPair();
const otherHolderKeys = generatePermitKeyPair();
const delegateKeys = generatePermitKeyPair();

function issueRoot(overrides: Record<string, unknown> = {}): PermitReceipt {
  return createPermitSigner({
    keyId: 'issuer-a', privateKey: issuerKeys.privateKey, now: () => T0,
  }).issue({
    id: 'pr_root_a', holder: 'holder-a', host: 'api.example.test',
    methods: ['POST', 'GET'], argumentDigest: DIGEST, expiresAt: T_HOUR, ...overrides,
  } as never);
}

function proofSignerOf(keyId = 'holder-a', keys = holderKeys, now: () => number = () => T0) {
  return createPermitHolderProofSigner({ keyId, privateKey: keys.privateKey, now });
}

function proofOf(receipt: PermitReceipt, overrides: Record<string, unknown> = {}): PermitHolderProof {
  return proofSignerOf().prove({
    receipt, host: 'api.example.test', port: 443, method: 'POST',
    argumentDigest: DIGEST, ...overrides,
  } as PermitHolderProofInput);
}

function demandOf(overrides: Record<string, unknown> = {}) {
  return { host: 'api.example.test', port: 443, method: 'POST', argumentDigest: DIGEST, ...overrides };
}

test('holder proof signer validates configuration, normalizes calls and proves receipt binding', () => {
  assert.equal(PERMIT_HOLDER_PROOF_SCHEMA, 'operon.permit.holder-proof/v1');
  assert.equal(Object.isFrozen(PERMIT_HOLDER_PROOF_DEFAULTS), true);
  assert.equal(PERMIT_HOLDER_PROOF_DEFAULTS.maxAgeMs, 300_000);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaPrivate = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  assert.throws(() => createPermitHolderProofSigner(null as never), isCode(BAD));
  assert.throws(() => createPermitHolderProofSigner({
    keyId: '7bad', privateKey: holderKeys.privateKey,
  } as never), isCode(BAD));
  assert.throws(() => createPermitHolderProofSigner({
    keyId: 'holder-a', privateKey: '',
  } as never), isCode(BAD));
  assert.throws(() => createPermitHolderProofSigner({
    keyId: 'holder-a', privateKey: 'not a key',
  } as never), isCode(BAD));
  assert.throws(() => createPermitHolderProofSigner({
    keyId: 'holder-a', privateKey: rsaPrivate,
  } as never), isCode(BAD));
  assert.throws(() => createPermitHolderProofSigner({
    keyId: 'holder-a', privateKey: holderKeys.privateKey, now: 7 as never,
  }), isCode(BAD));
  assert.throws(() => proofSignerOf('holder-a', holderKeys, () => Number.NaN).prove({
    receipt: issueRoot(), host: 'api.example.test', port: 443, method: 'POST', argumentDigest: DIGEST,
  }), isCode(BAD));

  const signer = proofSignerOf();
  assert.equal(signer.keyId, 'holder-a');
  const root = issueRoot();
  const base = {
    receipt: root, host: 'api.example.test', port: 443, method: 'POST', argumentDigest: DIGEST,
  };
  for (const bad of [
    null, [], 'x',
    { ...base, receipt: null }, { ...base, receipt: { id: 'pr_x' } },
    { ...base, host: '' }, { ...base, host: '   ' }, { ...base, host: 5 },
    { ...base, port: null }, { ...base, port: 0 }, { ...base, port: 65536 },
    { ...base, port: 1.5 }, { ...base, port: '443' },
    { ...base, method: '' }, { ...base, method: 'bad method' }, { ...base, method: 5 },
    { ...base, argumentDigest: '' }, { ...base, argumentDigest: 'sha256:xyz' }, { ...base, argumentDigest: 5 },
    { ...base, issuedAt: 'not-a-date' }, { ...base, issuedAt: 5 },
  ]) {
    assert.throws(() => signer.prove(bad as never), isCode(BAD), JSON.stringify(bad));
  }
  assert.throws(() => signer.prove({
    ...base, receipt: issueRoot({ holder: 'other-holder' }),
  }), isCode(PERMIT_ERRORS.MISMATCH));

  const proof = signer.prove({
    ...base, host: ' API.Example.TEST. ', method: ' post ',
  } as PermitHolderProofInput);
  assert.equal(Object.isFrozen(proof), true);
  assert.equal(proof.schema, PERMIT_HOLDER_PROOF_SCHEMA);
  assert.equal(proof.holder, 'holder-a');
  assert.equal(proof.receiptId, root.id);
  assert.equal(proof.receiptDigest, permitReceiptDigest(root));
  assert.equal(proof.host, 'api.example.test');
  assert.equal(proof.port, 443);
  assert.equal(proof.method, 'POST');
  assert.equal(proof.argumentDigest, DIGEST);
  assert.equal(proof.epoch, null);
  assert.equal(proof.issuedAt, T0_ISO);
  assert.match(proof.signature, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(signer.prove({ ...base, issuedAt: '2026-12-27T00:00:01.000Z' }).signature, proof.signature);

  const explicit = proofSignerOf('holder-a', holderKeys, () => T0 + 9_000).prove({
    ...base, issuedAt: '2026-12-27T00:00:02.000Z',
  });
  assert.equal(explicit.issuedAt, '2026-12-27T00:00:02.000Z');
  const epochProof = proofOf(issueRoot({ id: 'pr_epoch', epoch: 'e1' }));
  assert.equal(epochProof.epoch, 'e1');

  const claims: PermitHolderProofClaims = {
    schema: proof.schema, holder: proof.holder, receiptId: proof.receiptId,
    receiptDigest: proof.receiptDigest, host: proof.host, port: proof.port,
    method: proof.method, argumentDigest: proof.argumentDigest, epoch: proof.epoch,
    issuedAt: proof.issuedAt,
  };
  const input = permitHolderProofSigningInput(claims);
  assert.equal(input, permitHolderProofSigningInput(proof));
  assert.equal(input.startsWith('operon.permit.holder-proof/v1\0'), true);
  assert.notEqual(permitHolderProofSigningInput({ ...claims, port: 8443 }), input);
  assert.notEqual(permitHolderProofSigningInput({ ...claims, issuedAt: '2026-12-27T00:00:01.000Z' }), input);
});

test('holder proof verifier validates options and requires holderKeys for proof enforcement', () => {
  const trustedKeys = { 'issuer-a': issuerKeys.publicKey };
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaPublic = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  for (const holderKeys of [[], {}, null, 5, [], ['x']] as unknown[]) {
    assert.throws(() => createPermitVerifier({ trustedKeys, holderKeys } as never), isCode(BAD));
  }
  assert.throws(() => createPermitVerifier({
    trustedKeys, holderKeys: { '7bad': holderKeysPublic() },
  }), isCode(BAD));
  assert.throws(() => createPermitVerifier({
    trustedKeys, holderKeys: { 'holder-a': 'not a key' },
  }), isCode(BAD));
  assert.throws(() => createPermitVerifier({
    trustedKeys, holderKeys: { 'holder-a': '' },
  }), isCode(BAD));
  assert.throws(() => createPermitVerifier({
    trustedKeys, holderKeys: { 'holder-a': rsaPublic },
  }), isCode(BAD));
  for (const requireHolderProof of ['yes', 1, null] as unknown[]) {
    assert.throws(() => createPermitVerifier({ trustedKeys, requireHolderProof } as never), isCode(BAD));
  }
  assert.throws(() => createPermitVerifier({ trustedKeys, requireHolderProof: true }), isCode(BAD));
  assert.throws(() => createPermitVerifier({
    trustedKeys, holderKeys: {}, requireHolderProof: true,
  }), isCode(BAD));
  for (const proofMaxAgeMs of [0, -1, 1.5, '5', null] as unknown[]) {
    assert.throws(() => createPermitVerifier({ trustedKeys, proofMaxAgeMs } as never), isCode(BAD));
  }
  const optional = createPermitVerifier({
    trustedKeys, holderKeys: { 'holder-a': holderKeys.publicKey },
    requireHolderProof: false, proofMaxAgeMs: 1_000, now: () => T0,
  });
  const root = issueRoot();
  const proof = proofOf(root);
  assert.equal(optional.verify(root, demandOf()).holderProofDigest, undefined);
  assert.match(optional.verify(root, demandOf(), undefined, proof).holderProofDigest ?? '', /^sha256:[0-9a-f]{64}$/);
});

function holderKeysPublic(): string {
  return holderKeys.publicKey;
}

test('holder proof verification binds presenter, receipt, demand, epoch, signature and freshness', () => {
  const root = issueRoot();
  const proof = proofOf(root);
  const base = {
    trustedKeys: { 'issuer-a': issuerKeys.publicKey },
    holderKeys: { 'holder-a': holderKeys.publicKey },
    requireHolderProof: true, proofMaxAgeMs: 1_000, now: () => T0,
  };
  const verifierOf = (overrides: Record<string, unknown> = {}) => (
    createPermitVerifier({ ...base, ...overrides } as never)
  );
  const verified = verifierOf().verify(root, demandOf(), undefined, proof);
  assert.equal(Object.isFrozen(verified), true);
  assert.equal(verified.holderProofDigest, `sha256:${hash(proof)}`);
  assert.equal(verified.digest, permitReceiptDigest(root));

  assert.throws(() => verifierOf().verify(root, demandOf()), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => createPermitVerifier({
    trustedKeys: { 'issuer-a': issuerKeys.publicKey }, now: () => T0,
  }).verify(root, demandOf(), undefined, proof), isCode(PERMIT_ERRORS.FORGED));
  assert.throws(() => verifierOf({
    holderKeys: { 'other-holder': otherHolderKeys.publicKey },
  }).verify(root, demandOf(), undefined, proof), isCode(PERMIT_ERRORS.FORGED));
  const flippedSignature = `${proof.signature.startsWith('A') ? 'B' : 'A'}${proof.signature.slice(1)}`;
  assert.throws(() => verifierOf().verify(
    root, demandOf(), undefined, { ...proof, signature: flippedSignature },
  ), isCode(PERMIT_ERRORS.FORGED));

  for (const tampered of [
    { ...proof, holder: 'other-holder' },
    { ...proof, receiptId: 'pr_other' },
    { ...proof, receiptDigest: OTHER_DIGEST },
    { ...proof, host: 'other.example' },
    { ...proof, port: 8443 },
    { ...proof, method: 'GET' },
    { ...proof, argumentDigest: OTHER_DIGEST },
    { ...proof, epoch: 'other-epoch' },
  ]) {
    assert.throws(() => verifierOf().verify(root, demandOf(), undefined, tampered),
      isCode(PERMIT_ERRORS.MISMATCH), JSON.stringify(tampered));
  }

  const second = issueRoot({ id: 'pr_root_b' });
  assert.throws(() => verifierOf().verify(root, demandOf(), undefined, proofOf(second)),
    isCode(PERMIT_ERRORS.MISMATCH));

  for (const bad of [
    null, [], 'x',
    { ...proof, extra: true },
    { ...proof, schema: 'operon.permit.holder-proof/v2' },
    { ...proof, holder: '7bad' },
    { ...proof, receiptId: '7bad' },
    { ...proof, receiptDigest: OTHER_DIGEST.replace('sha256:', 'sha512:') },
    { ...proof, host: 'API.EXAMPLE.TEST' },
    { ...proof, host: ' ' },
    { ...proof, port: null },
    { ...proof, port: 0 },
    { ...proof, port: 65536 },
    { ...proof, port: '443' },
    { ...proof, method: 'post' },
    { ...proof, method: '' },
    { ...proof, method: 'bad method' },
    { ...proof, argumentDigest: 'bad' },
    { ...proof, epoch: '' },
    { ...proof, issuedAt: 'not-a-date' },
    { ...proof, signature: 5 },
    { ...proof, signature: '***' },
    (() => { const { signature: _drop, ...rest } = proof; return rest; })(),
  ]) {
    assert.throws(() => verifierOf().verify(root, demandOf(), undefined, bad), isCode(BAD), JSON.stringify(bad));
  }

  assert.throws(() => verifierOf({ now: () => T0 - 1 }).verify(root, demandOf(), undefined, proof),
    isCode(PERMIT_ERRORS.MISMATCH));
  assert.equal(verifierOf({ now: () => T0 + 1_000 }).verify(root, demandOf(), undefined, proof).leaf.id, root.id);
  assert.throws(() => verifierOf({ now: () => T0 + 1_001 }).verify(root, demandOf(), undefined, proof),
    isCode(PERMIT_ERRORS.EXPIRED));

  const epochRoot = issueRoot({ id: 'pr_epoch_verify', epoch: 'e1' });
  const epochProof = proofOf(epochRoot);
  assert.equal(verifierOf().verify(epochRoot, demandOf(), 'e1', epochProof).leaf.epoch, 'e1');
  assert.throws(() => verifierOf().verify(
    epochRoot, demandOf(), 'e1', { ...epochProof, epoch: null },
  ), isCode(PERMIT_ERRORS.MISMATCH));

  const delegate = createPermitSigner({
    keyId: 'delegate-holder', privateKey: delegateKeys.privateKey, now: () => T0,
  });
  const chainRoot = issueRoot({ id: 'pr_chain_root', holder: 'delegate-holder', maxUses: 2 });
  const child = delegate.delegate(chainRoot, { id: 'pr_chain_child', holder: 'holder-a' });
  const chainProof = proofOf(child);
  const chainVerifier = createPermitVerifier({
    trustedKeys: {
      'issuer-a': issuerKeys.publicKey, 'delegate-holder': delegateKeys.publicKey,
    },
    holderKeys: { 'holder-a': holderKeys.publicKey },
    requireHolderProof: true, now: () => T0,
  });
  const chainVerified = chainVerifier.verify([chainRoot, child], demandOf(), undefined, chainProof);
  assert.equal(chainVerified.depth, 1);
  assert.match(chainVerified.holderProofDigest ?? '', /^sha256:[0-9a-f]{64}$/);
});

test('egress policy forwards holder proof options and enforces presenter proof on permit calls', () => {
  const store = createMemoryWhitelistStore();
  const trustedKeys = { 'issuer-a': issuerKeys.publicKey };
  for (const permits of [
    { trustedKeys, holderKeys: null },
    { trustedKeys, holderKeys: [] },
    { trustedKeys, requireHolderProof: true },
    { trustedKeys, proofMaxAgeMs: 0 },
  ]) {
    assert.throws(() => createEgressPolicy({ store, permits } as never), isCode(BAD));
  }

  const policy = createEgressPolicy({
    store, now: () => T0, epoch: 'e1',
    permits: {
      trustedKeys, holderKeys: { 'holder-a': holderKeys.publicKey },
      requireHolderProof: true, proofMaxAgeMs: 60_000, maxDepth: 1, maxEntries: 4,
    },
  });
  const root = issueRoot({ id: 'pr_egress_proof', epoch: 'e1', maxUses: 1 });
  const proof = proofOf(root);
  const call = (overrides: Record<string, unknown> = {}) => policy.authorize({
    runId: 'run-proof', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: DIGEST, permit: root, proof, ...overrides,
  } as never);
  assert.deepEqual(call(), {
    allowed: true, via: 'permit', host: 'api.example.test', port: 443, method: 'POST',
    rule: { expiresAt: root.expiresAt, grantedBy: 'permit:issuer-a' },
  });
  assert.throws(() => call(), isCode(PERMIT_ERRORS.REPLAY));
  assert.throws(() => policy.authorize({
    runId: 'run-missing-proof', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: DIGEST, permit: issueRoot({ id: 'pr_missing_proof', epoch: 'e1' }),
  } as never), isCode(PERMIT_ERRORS.MISMATCH));

  const noHolder = createEgressPolicy({ store, now: () => T0, permits: { trustedKeys } });
  assert.throws(() => noHolder.authorize({
    runId: 'run-untrusted-proof', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: DIGEST, permit: issueRoot({ id: 'pr_untrusted_proof' }), proof,
  } as never), isCode(PERMIT_ERRORS.FORGED));
});
