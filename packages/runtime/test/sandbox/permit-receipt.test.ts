import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  createEgressPolicy, createMemoryWhitelistStore,
  generatePermitKeyPair, permitReceiptSigningInput, permitReceiptDigest,
  createPermitSigner, createPermitVerifier, createPermitLedger,
  createMemoryPermitLedgerStore, validatePermitLedgerState,
  PERMIT_RECEIPT_SCHEMA, PERMIT_LEDGER_SCHEMA_VERSION, PERMIT_MAX_USES, PERMIT_REVOCATION_MODES, PERMIT_ERRORS,
  SandboxError,
} from '../../dist/sandbox/index.js';
import type { PermitReceipt, PermitReceiptClaims } from '../../dist/sandbox/index.js';

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;
const BAD = PERMIT_ERRORS.MALFORMED;
const T0 = Date.parse('2026-12-27T00:00:00.000Z');
const T_MIN = '2026-12-27T00:00:00.000Z';
const T_HOUR = '2026-12-27T01:00:00.000Z';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER_DIGEST = `sha256:${'b'.repeat(64)}`;

const rootKeys = generatePermitKeyPair();
const delegateKeys = generatePermitKeyPair();
const outsiderKeys = generatePermitKeyPair();

function signClaims(claims: PermitReceiptClaims, privateKey: string): PermitReceipt {
  const signature = sign(null, Buffer.from(permitReceiptSigningInput(claims)), privateKey).toString('base64url');
  return { ...claims, signature };
}

function resign(receipt: PermitReceipt, changes: Partial<PermitReceiptClaims>, privateKey = delegateKeys.privateKey): PermitReceipt {
  const { signature: _drop, ...claims } = receipt;
  return signClaims({ ...claims, ...changes }, privateKey);
}

function issueRoot(overrides: Record<string, unknown> = {}): PermitReceipt {
  const signer = createPermitSigner({ keyId: 'root-authority', privateKey: rootKeys.privateKey, now: () => T0 });
  return signer.issue({
    id: 'pr-root-1', holder: 'delegate-holder', host: 'api.example.test',
    methods: ['post', 'get'], argumentDigest: DIGEST, expiresAt: T_HOUR, ...overrides,
  } as never);
}

function verifierOf(now = () => T0, maxDepth?: number) {
  return createPermitVerifier({
    trustedKeys: { 'root-authority': rootKeys.publicKey, 'delegate-holder': delegateKeys.publicKey },
    now,
    ...(maxDepth === undefined ? {} : { maxDepth }),
  });
}

function demandOf(overrides: Record<string, unknown> = {}) {
  return { host: 'api.example.test', port: 443, method: 'POST', argumentDigest: DIGEST, ...overrides };
}

test('permit keys, signer validation and root issuance normalize and fail closed', () => {
  assert.match(rootKeys.publicKey, /^-----BEGIN PUBLIC KEY-----/);
  assert.match(rootKeys.privateKey, /^-----BEGIN PRIVATE KEY-----/);
  assert.notEqual(generatePermitKeyPair().publicKey, rootKeys.publicKey);
  assert.equal(Object.isFrozen(PERMIT_ERRORS), true);
  assert.equal(PERMIT_MAX_USES, 1_000_000);

  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaPrivate = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.throws(() => createPermitSigner(null as never), isCode(BAD));
  assert.throws(() => createPermitSigner({ keyId: '7bad', privateKey: rootKeys.privateKey }), isCode(BAD));
  assert.throws(() => createPermitSigner({ keyId: 'root-authority', privateKey: '' }), isCode(BAD));
  assert.throws(() => createPermitSigner({ keyId: 'root-authority', privateKey: 'not a key' }), isCode(BAD));
  assert.throws(() => createPermitSigner({ keyId: 'root-authority', privateKey: rsaPrivate }), isCode(BAD));
  assert.throws(() => createPermitSigner({ keyId: 'root-authority', privateKey: rootKeys.privateKey, now: 7 as never }), isCode(BAD));
  assert.throws(() => createPermitSigner({
    keyId: 'root-authority', privateKey: rootKeys.privateKey, now: () => Number.NaN,
  }).issue({
    holder: 'h', host: 'a.test', methods: ['GET'], argumentDigest: DIGEST, expiresAt: T_HOUR,
  }), isCode(BAD));

  const signer = createPermitSigner({ keyId: 'root-authority', privateKey: rootKeys.privateKey, now: () => T0 });
  assert.equal(signer.keyId, 'root-authority');
  const base = {
    holder: 'delegate-holder', host: 'api.example.test', methods: ['GET'],
    argumentDigest: DIGEST, expiresAt: T_HOUR,
  };
  for (const bad of [
    null, [], 'x',
    { ...base, holder: '7bad' }, { ...base, id: '7bad' }, { ...base, id: 5 },
    { ...base, host: '' }, { ...base, host: '   ' }, { ...base, host: 5 },
    { ...base, port: 0 }, { ...base, port: 65536 }, { ...base, port: 1.5 }, { ...base, port: '443' },
    { ...base, methods: [] }, { ...base, methods: 'GET' }, { ...base, methods: [5] },
    { ...base, methods: [''] }, { ...base, methods: ['bad method'] },
    { ...base, argumentDigest: '' }, { ...base, argumentDigest: 'sha256:xyz' }, { ...base, argumentDigest: 5 },
    { ...base, epoch: '' }, { ...base, epoch: '   ' }, { ...base, epoch: 5 },
    { ...base, issuedAt: 'not-a-date' }, { ...base, issuedAt: 5 },
    { ...base, expiresAt: 'not-a-date' }, { ...base, expiresAt: undefined },
    { ...base, expiresAt: T_MIN }, { ...base, expiresAt: '2026-12-26T23:59:59.000Z' },
    { ...base, maxUses: 0 }, { ...base, maxUses: PERMIT_MAX_USES + 1 }, { ...base, maxUses: 1.5 }, { ...base, maxUses: '1' },
  ]) {
    assert.throws(() => signer.issue(bad as never), isCode(BAD), JSON.stringify(bad));
  }

  const auto = signer.issue({
    holder: 'delegate-holder', host: ' API.Example.TEST. ', methods: ['post', 'GET', 'POST'],
    argumentDigest: DIGEST, expiresAt: T_HOUR,
  });
  assert.equal(Object.isFrozen(auto), true);
  assert.match(auto.id, /^pr_[A-Za-z0-9_-]+$/);
  assert.equal(auto.issuer, 'root-authority');
  assert.equal(auto.host, 'api.example.test');
  assert.equal(auto.port, null);
  assert.deepEqual(auto.methods, ['GET', 'POST']);
  assert.equal(auto.epoch, null);
  assert.equal(auto.issuedAt, T_MIN);
  assert.equal(auto.maxUses, 1);
  assert.equal(auto.revocationMode, 'direct');
  assert.equal(auto.operationKey, null);
  assert.equal(auto.parentId, null);
  assert.equal(auto.parentDigest, null);
  assert.match(auto.signature, /^[A-Za-z0-9_-]+$/);
  assert.equal(permitReceiptSigningInput(auto), permitReceiptSigningInput({
    schema: PERMIT_RECEIPT_SCHEMA, id: auto.id, issuer: auto.issuer, holder: auto.holder, host: auto.host,
    port: auto.port, methods: auto.methods, argumentDigest: auto.argumentDigest, epoch: auto.epoch,
    issuedAt: auto.issuedAt, expiresAt: auto.expiresAt, maxUses: auto.maxUses,
    revocationMode: auto.revocationMode, operationKey: auto.operationKey,
    parentId: auto.parentId, parentDigest: auto.parentDigest,
  }));
  assert.match(permitReceiptDigest(auto), /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(permitReceiptDigest(auto), permitReceiptDigest({ ...auto, signature: `${auto.signature}x` }));

  const explicit = signer.issue({
    id: 'pr-explicit', holder: 'delegate-holder', host: 'api.example.test', port: 8443,
    methods: ['get'], argumentDigest: DIGEST, epoch: 'e1', maxUses: 3,
    issuedAt: '2026-12-27T00:05:00.000Z', expiresAt: T_HOUR,
  });
  assert.equal(explicit.id, 'pr-explicit');
  assert.equal(explicit.port, 8443);
  assert.equal(explicit.epoch, 'e1');
  assert.equal(explicit.maxUses, 3);
  assert.equal(explicit.issuedAt, '2026-12-27T00:05:00.000Z');
});

test('permit delegation inherits, narrows and refuses widening without leaking a signature', () => {
  const delegate = createPermitSigner({
    keyId: 'delegate-holder', privateKey: delegateKeys.privateKey, now: () => Date.parse('2026-12-27T00:10:00.000Z'),
  });
  const root = issueRoot();
  const baseInput = { holder: 'leaf-holder' };
  assert.throws(() => delegate.delegate(null as never, baseInput), isCode(BAD));
  assert.throws(() => delegate.delegate(root, null as never), isCode(BAD));
  assert.throws(() => delegate.delegate(root, { ...baseInput, id: 'pr-root-1' }), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => delegate.delegate(root, { ...baseInput, holder: '7bad' }), isCode(BAD));
  assert.throws(() => delegate.delegate(root, { ...baseInput, port: 0 }), isCode(BAD));
  assert.throws(() => delegate.delegate(root, { ...baseInput, methods: [] }), isCode(BAD));
  assert.throws(() => delegate.delegate(root, { ...baseInput, methods: ['delete'] }), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => delegate.delegate(root, { ...baseInput, maxUses: 0 }), isCode(BAD));
  assert.throws(() => delegate.delegate(root, { ...baseInput, maxUses: 2 }), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => delegate.delegate(root, { ...baseInput, expiresAt: 'bad' }), isCode(BAD));
  assert.throws(() => delegate.delegate(root, { ...baseInput, expiresAt: '2026-12-27T02:00:00.000Z' }), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => delegate.delegate(root, { ...baseInput, issuedAt: 'bad' }), isCode(BAD));
  assert.throws(() => delegate.delegate(root, { ...baseInput, issuedAt: '2026-12-26T23:59:59.000Z' }), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => delegate.delegate(root, { ...baseInput, issuedAt: T_HOUR }), isCode(BAD));

  const wrongSigner = createPermitSigner({
    keyId: 'other-holder', privateKey: outsiderKeys.privateKey, now: () => T0,
  });
  assert.throws(() => wrongSigner.delegate(root, baseInput), isCode(PERMIT_ERRORS.MISMATCH));

  const inherited = delegate.delegate(root, baseInput);
  assert.equal(Object.isFrozen(inherited), true);
  assert.match(inherited.id, /^pr_[A-Za-z0-9_-]+$/);
  assert.equal(inherited.issuer, 'delegate-holder');
  assert.equal(inherited.holder, 'leaf-holder');
  assert.equal(inherited.host, root.host);
  assert.equal(inherited.port, null);
  assert.deepEqual(inherited.methods, ['GET', 'POST']);
  assert.equal(inherited.argumentDigest, DIGEST);
  assert.equal(inherited.epoch, null);
  assert.equal(inherited.maxUses, 1);
  assert.equal(inherited.expiresAt, root.expiresAt);
  assert.equal(inherited.issuedAt, '2026-12-27T00:10:00.000Z');
  assert.equal(inherited.parentId, root.id);
  assert.equal(inherited.parentDigest, permitReceiptDigest(root));

  const narrowSigner = createPermitSigner({
    keyId: 'delegate-holder', privateKey: delegateKeys.privateKey, now: () => T0,
  });
  const wide = issueRoot({ maxUses: 3 });
  const narrow = narrowSigner.delegate(wide, {
    id: 'pr-child-1', holder: 'leaf-holder', port: 8443, methods: ['post'], maxUses: 2,
    issuedAt: T_MIN, expiresAt: '2026-12-27T00:30:00.000Z',
  });
  assert.equal(narrow.port, 8443);
  assert.deepEqual(narrow.methods, ['POST']);
  assert.equal(narrow.maxUses, 2);
  assert.equal(narrow.expiresAt, '2026-12-27T00:30:00.000Z');
  assert.equal(narrow.parentDigest, permitReceiptDigest(wide));

  const exactRoot = issueRoot({ id: 'pr-exact-root', port: 443, maxUses: 2 });
  const samePort = narrowSigner.delegate(exactRoot, { id: 'pr-same-port', holder: 'leaf-holder', port: 443 });
  assert.equal(samePort.port, 443);
  assert.throws(() => narrowSigner.delegate(exactRoot, {
    id: 'pr-wrong-port', holder: 'leaf-holder', port: 8443,
  }), isCode(PERMIT_ERRORS.MISMATCH));
});

test('permit verifier validates config, malformed receipts, trust and demand before expiry', () => {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaPublic = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  assert.throws(() => createPermitVerifier(null as never), isCode(BAD));
  assert.throws(() => createPermitVerifier({ trustedKeys: null as never }), isCode(BAD));
  assert.throws(() => createPermitVerifier({ trustedKeys: {} }), isCode(BAD));
  assert.throws(() => createPermitVerifier({ trustedKeys: [] as never }), isCode(BAD));
  assert.throws(() => createPermitVerifier({ trustedKeys: { '7bad': rootKeys.publicKey } }), isCode(BAD));
  assert.throws(() => createPermitVerifier({ trustedKeys: { root: '' } }), isCode(BAD));
  assert.throws(() => createPermitVerifier({ trustedKeys: { root: 'bad pem' } }), isCode(BAD));
  assert.throws(() => createPermitVerifier({ trustedKeys: { root: rsaPublic } }), isCode(BAD));
  assert.throws(() => createPermitVerifier({ trustedKeys: { root: rootKeys.publicKey }, maxDepth: -1 }), isCode(BAD));
  assert.throws(() => createPermitVerifier({ trustedKeys: { root: rootKeys.publicKey }, maxDepth: 1.5 }), isCode(BAD));
  assert.throws(() => createPermitVerifier({ trustedKeys: { root: rootKeys.publicKey }, maxDepth: '1' as never }), isCode(BAD));
  assert.throws(() => createPermitVerifier({ trustedKeys: { root: rootKeys.publicKey }, now: 1 as never }), isCode(BAD));

  const root = issueRoot();
  const verifier = verifierOf();
  const malformed: unknown[] = [
    null, [], [],
    { ...root, schema: 'wrong' },
    { ...root, id: '7bad' }, { ...root, issuer: '7bad' }, { ...root, holder: '7bad' },
    { ...root, host: '' }, { ...root, host: 'API.EXAMPLE.TEST' }, { ...root, port: undefined },
    { ...root, port: 0 }, { ...root, methods: [] }, { ...root, methods: 'GET' },
    { ...root, methods: [5] }, { ...root, methods: [''] }, { ...root, methods: ['bad method'] },
    { ...root, methods: ['get', 'post'] }, { ...root, methods: ['POST', 'GET'] },
    { ...root, methods: ['GET', 'GET'] }, { ...root, argumentDigest: 'bad' },
    { ...root, epoch: '' }, { ...root, epoch: 5 }, { ...root, epoch: undefined },
    { ...root, issuedAt: 'bad' }, { ...root, expiresAt: 'bad' }, { ...root, expiresAt: T_MIN },
    { ...root, maxUses: 0 }, { ...root, parentId: undefined }, { ...root, parentDigest: undefined },
    { ...root, parentId: 'pr-parent' }, { ...root, parentDigest: DIGEST },
    { ...root, signature: undefined }, { ...root, signature: '' }, { ...root, signature: 'bad+sig' },
  ];
  for (const bad of malformed as never[]) {
    assert.throws(() => verifier.verify(bad, demandOf()), isCode(BAD), JSON.stringify(bad));
  }

  const ghost = createPermitSigner({ keyId: 'ghost', privateKey: rootKeys.privateKey, now: () => T0 }).issue({
    id: 'pr-ghost', holder: 'leaf', host: 'api.example.test', methods: ['GET'],
    argumentDigest: DIGEST, expiresAt: T_HOUR,
  });
  assert.throws(() => verifier.verify(ghost, demandOf()), isCode(PERMIT_ERRORS.FORGED));
  assert.throws(() => verifier.verify({ ...root, holder: 'leaf-holder' }, demandOf()), isCode(PERMIT_ERRORS.FORGED));
  const wrongKey = createPermitVerifier({ trustedKeys: { 'root-authority': outsiderKeys.publicKey }, now: () => T0 });
  assert.throws(() => wrongKey.verify(root, demandOf()), isCode(PERMIT_ERRORS.FORGED));

  const verified = verifier.verify(root, demandOf({ host: ' API.EXAMPLE.TEST. ', method: ' post ', port: 8443 }));
  assert.equal(Object.isFrozen(verified), true);
  assert.equal(verified.leaf.id, root.id);
  assert.deepEqual(verified.chain, [root]);
  assert.equal(verified.depth, 0);
  assert.equal(verified.digest, permitReceiptDigest(root));
  assert.equal(verifierOf(() => T0, 0).verify([root], demandOf()).leaf.id, root.id);

  const invalidDemands: unknown[] = [
    null, [], { ...demandOf(), host: '' }, { ...demandOf(), host: 5 },
    { ...demandOf(), port: 0 }, { ...demandOf(), port: 65536 }, { ...demandOf(), port: '443' },
    { ...demandOf(), method: '' }, { ...demandOf(), method: 7 },
    { ...demandOf(), method: 'BAD METHOD' }, { ...demandOf(), argumentDigest: 'bad' },
  ];
  for (const badDemand of invalidDemands) {
    assert.throws(() => verifier.verify(root, badDemand as never), isCode(BAD), JSON.stringify(badDemand));
  }
  for (const epoch of ['', '   ', 5]) {
    assert.throws(() => verifier.verify(root, demandOf(), epoch as never), isCode(BAD));
  }
  assert.throws(() => verifier.verify(root, demandOf(), 'e1'), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => verifier.verify(root, demandOf({ host: 'other.test' })), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => verifier.verify(root, demandOf({ method: 'DELETE' })), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => verifier.verify(root, demandOf({ argumentDigest: OTHER_DIGEST })), isCode(PERMIT_ERRORS.MISMATCH));

  const exact = issueRoot({ id: 'pr-exact', port: 8443 });
  assert.equal(verifier.verify(exact, demandOf({ port: 8443 })).leaf.port, 8443);
  assert.throws(() => verifier.verify(exact, demandOf({ port: 443 })), isCode(PERMIT_ERRORS.MISMATCH));

  const withEpoch = issueRoot({ id: 'pr-epoch', epoch: 'e1' });
  assert.equal(verifier.verify(withEpoch, demandOf(), 'e1').leaf.epoch, 'e1');
  assert.throws(() => verifier.verify(withEpoch, demandOf()), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => verifier.verify(withEpoch, demandOf(), 'e2'), isCode(PERMIT_ERRORS.MISMATCH));

  assert.throws(() => verifierOf(() => T0 - 1).verify(root, demandOf()), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => verifierOf(() => Date.parse(T_HOUR)).verify(root, demandOf()), isCode(PERMIT_ERRORS.EXPIRED));
  assert.throws(() => verifierOf(() => Date.parse(T_HOUR) + 1).verify(root, demandOf()), isCode(PERMIT_ERRORS.EXPIRED));
  assert.throws(() => createPermitVerifier({
    trustedKeys: { 'root-authority': rootKeys.publicKey }, now: () => Number.NaN,
  }).verify(root, demandOf()), isCode(BAD));
});

test('permit verifier checks delegation links, scope narrowing and depth', () => {
  const delegate = createPermitSigner({
    keyId: 'delegate-holder', privateKey: delegateKeys.privateKey, now: () => T0,
  });
  const verifier = verifierOf();
  const root = issueRoot({ maxUses: 3 });
  const child = delegate.delegate(root, { id: 'pr-child', holder: 'leaf-holder', issuedAt: T_MIN });
  const verified = verifier.verify([root, child], demandOf());
  assert.equal(verified.depth, 1);
  assert.equal(verified.leaf.id, child.id);
  assert.deepEqual(verified.chain, [root, child]);

  assert.throws(() => verifierOf(() => T0, 0).verify([root, child], demandOf()), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => verifier.verify([root, root], demandOf()), isCode(PERMIT_ERRORS.MISMATCH));

  const fakeRoot = signClaims({
    ...root, id: 'pr-fake-root', parentId: 'pr-parent', parentDigest: DIGEST,
  }, rootKeys.privateKey);
  assert.throws(() => verifier.verify([fakeRoot], demandOf()), isCode(PERMIT_ERRORS.MISMATCH));

  const otherIssuer = signClaims({
    ...child, id: 'pr-outsider', issuer: 'outsider', parentId: root.id,
    parentDigest: permitReceiptDigest(root), issuedAt: T_MIN, expiresAt: root.expiresAt,
  }, outsiderKeys.privateKey);
  const outsiderVerifier = createPermitVerifier({
    trustedKeys: {
      'root-authority': rootKeys.publicKey, 'outsider': outsiderKeys.publicKey,
    }, now: () => T0,
  });
  assert.throws(() => outsiderVerifier.verify([root, otherIssuer], demandOf()), isCode(PERMIT_ERRORS.MISMATCH));

  const badLinks: Array<Partial<PermitReceiptClaims>> = [
    { parentId: 'pr-wrong' }, { parentDigest: OTHER_DIGEST },
  ];
  for (const change of badLinks) {
    assert.throws(() => verifier.verify([root, resign(child, change)], demandOf()), isCode(PERMIT_ERRORS.MISMATCH));
  }

  const widenings: Array<Partial<PermitReceiptClaims>> = [
    { host: 'other.example.test' }, { methods: ['DELETE', 'POST'] },
    { argumentDigest: OTHER_DIGEST }, { maxUses: 4 },
    { expiresAt: '2026-12-27T02:00:00.000Z' }, { issuedAt: '2026-12-26T23:59:59.000Z' },
  ];
  for (const change of widenings) {
    assert.throws(() => verifier.verify([root, resign(child, change)], demandOf()), isCode(PERMIT_ERRORS.MISMATCH), JSON.stringify(change));
  }

  const exactRoot = issueRoot({ id: 'pr-port-root', port: 8443, maxUses: 3 });
  const exactChild = delegate.delegate(exactRoot, { id: 'pr-port-child', holder: 'leaf-holder', issuedAt: T_MIN });
  assert.equal(verifier.verify([exactRoot, exactChild], demandOf({ port: 8443 })).leaf.port, 8443);
  assert.throws(() => verifier.verify([exactRoot, resign(exactChild, { port: 9443 })],
    demandOf({ port: 9443 })), isCode(PERMIT_ERRORS.MISMATCH));

  const epochRoot = issueRoot({ id: 'pr-epoch-root', epoch: 'e1', maxUses: 3 });
  const epochChild = delegate.delegate(epochRoot, { id: 'pr-epoch-child', holder: 'leaf-holder', issuedAt: T_MIN });
  assert.equal(verifier.verify([epochRoot, epochChild], demandOf(), 'e1').depth, 1);
  assert.throws(() => verifier.verify([epochRoot, resign(epochChild, { epoch: null })], demandOf(), 'e1'),
    isCode(PERMIT_ERRORS.MISMATCH));
});

test('permit ledger consumes single-use receipts into tombstones and bounds capacity', () => {
  const verifier = verifierOf();
  const root = issueRoot();
  const verified = verifier.verify(root, demandOf());
  const ledger = createPermitLedger({ now: () => T0 });
  const consumed = ledger.consume(verified);
  assert.deepEqual(consumed, { leafId: root.id, remaining: 0, tombstonedIds: [root.id] });
  assert.equal(Object.isFrozen(consumed), true);
  assert.equal(ledger.isTombstoned(root.id), true);
  assert.equal(ledger.isTombstoned('pr-missing'), false);
  assert.throws(() => ledger.isTombstoned('7bad'), isCode(BAD));
  assert.match(ledger.digest(), /^[0-9a-f]{64}$/);
  assert.throws(() => ledger.consume(verified), isCode(PERMIT_ERRORS.REPLAY));

  const sharedStore = createMemoryPermitLedgerStore();
  const ledgerA = createPermitLedger({ store: sharedStore, now: () => T0 });
  const ledgerB = createPermitLedger({ store: sharedStore, now: () => T0 });
  const once = issueRoot({ id: 'pr-shared-store' });
  const onceVerified = verifier.verify(once, demandOf());
  ledgerA.consume(onceVerified);
  assert.throws(() => ledgerB.consume(onceVerified), isCode(PERMIT_ERRORS.REPLAY));

  const multi = issueRoot({ id: 'pr-multi', maxUses: 3 });
  const multiVerified = verifier.verify(multi, demandOf());
  const budgetLedger = createPermitLedger({ now: () => T0 });
  assert.equal(budgetLedger.consume(multiVerified).remaining, 2);
  assert.equal(budgetLedger.isTombstoned(multi.id), false);
  assert.equal(budgetLedger.consume(multiVerified).remaining, 1);
  assert.equal(budgetLedger.consume(multiVerified).remaining, 0);
  assert.equal(budgetLedger.isTombstoned(multi.id), true);
  assert.throws(() => budgetLedger.consume(multiVerified), isCode(PERMIT_ERRORS.REPLAY));

  const delegate = createPermitSigner({
    keyId: 'delegate-holder', privateKey: delegateKeys.privateKey, now: () => T0,
  });
  const chainRoot = issueRoot({ id: 'pr-chain-root', maxUses: 3 });
  const chainChild = delegate.delegate(chainRoot, { id: 'pr-chain-child', holder: 'leaf-holder', maxUses: 2, issuedAt: T_MIN });
  const chainVerified = verifier.verify([chainRoot, chainChild], demandOf());
  const chainLedger = createPermitLedger({ now: () => T0 });
  assert.deepEqual(chainLedger.consume(chainVerified), {
    leafId: chainChild.id, remaining: 1, tombstonedIds: [],
  });
  assert.deepEqual(chainLedger.consume(chainVerified), {
    leafId: chainChild.id, remaining: 0, tombstonedIds: [chainChild.id],
  });
  assert.throws(() => chainLedger.consume(chainVerified), isCode(PERMIT_ERRORS.REPLAY));

  const shared = issueRoot({ id: 'pr-shared-root', maxUses: 1 });
  const sharedChild = delegate.delegate(shared, { id: 'pr-shared-child', holder: 'leaf-holder', issuedAt: T_MIN });
  const sharedLedger = createPermitLedger({ now: () => T0 });
  assert.deepEqual(sharedLedger.consume(verifier.verify([shared, sharedChild], demandOf())).tombstonedIds,
    [shared.id, sharedChild.id]);

  const capacity = createPermitLedger({ now: () => T0, maxEntries: 1 });
  assert.throws(() => capacity.consume(chainVerified), isCode(PERMIT_ERRORS.BUDGET));
  assert.equal(capacity.isTombstoned(chainRoot.id), false);
  const solo = issueRoot({ id: 'pr-solo', maxUses: 2 });
  const soloVerified = verifier.verify(solo, demandOf());
  assert.equal(capacity.consume(soloVerified).remaining, 1);
  const other = issueRoot({ id: 'pr-other' });
  assert.throws(() => capacity.consume(verifier.verify(other, demandOf())), isCode(PERMIT_ERRORS.BUDGET));

  let current = T0;
  const expiring = createPermitLedger({ now: () => current, maxEntries: 1 });
  const short = issueRoot({ id: 'pr-short', expiresAt: '2026-12-27T00:00:01.000Z' });
  const shortVerified = verifierOf(() => T0).verify(short, demandOf());
  expiring.consume(shortVerified);
  current = Date.parse('2026-12-27T00:00:01.000Z');
  assert.equal(expiring.isTombstoned(short.id), false);
  assert.throws(() => expiring.consume(shortVerified), isCode(PERMIT_ERRORS.EXPIRED));
  const after = issueRoot({ id: 'pr-after' });
  const afterVerified = verifierOf(() => current).verify(after, demandOf());
  assert.equal(expiring.consume(afterVerified).leafId, after.id);

  const inconsistent = {
    read: () => ({ schemaVersion: PERMIT_LEDGER_SCHEMA_VERSION, uses: { 'pr-root-1': 1 }, tombstones: {} }),
    update: (mutator: (state: never) => never) => mutator({
      schemaVersion: PERMIT_LEDGER_SCHEMA_VERSION, uses: { 'pr-root-1': 1 }, tombstones: {},
    } as never),
  };
  const over = createPermitLedger({ store: inconsistent as never, now: () => T0 });
  assert.throws(() => over.consume(verified), isCode(PERMIT_ERRORS.BUDGET));
});

test('permit ledger validates stores, state, bounds and verified chain input', () => {
  assert.throws(() => createPermitLedger(null as never), isCode(BAD));
  assert.throws(() => createPermitLedger({ store: null as never }), isCode(BAD));
  assert.throws(() => createPermitLedger({ store: { read: () => ({}) } as never }), isCode(BAD));
  assert.throws(() => createPermitLedger({ store: { read: 1, update: 1 } as never }), isCode(BAD));
  assert.throws(() => createPermitLedger({ maxEntries: 0 }), isCode(BAD));
  assert.throws(() => createPermitLedger({ maxEntries: 1.5 }), isCode(BAD));
  assert.throws(() => createPermitLedger({ maxEntries: '1' as never }), isCode(BAD));
  assert.throws(() => createPermitLedger({ now: 1 as never }), isCode(BAD));

  const invalidStates: unknown[] = [
    null, [], { schemaVersion: 2, uses: {}, tombstones: {} },
    { schemaVersion: 1, uses: null, tombstones: {} },
    { schemaVersion: 1, uses: [], tombstones: {} },
    { schemaVersion: 1, uses: {}, tombstones: [] },
    { schemaVersion: 1, uses: { '7bad': 1 }, tombstones: {} },
    { schemaVersion: 1, uses: { good: 0 }, tombstones: {} },
    { schemaVersion: 1, uses: { good: 1.5 }, tombstones: {} },
    { schemaVersion: 1, uses: { good: '1' }, tombstones: {} },
    { schemaVersion: 1, uses: {}, tombstones: { '7bad': T_HOUR } },
    { schemaVersion: 1, uses: {}, tombstones: { good: 'bad' } },
    { schemaVersion: 1, uses: {}, tombstones: { good: 5 } },
  ];
  for (const state of invalidStates) {
    assert.throws(() => validatePermitLedgerState(state), isCode(BAD), JSON.stringify(state));
    assert.throws(() => createMemoryPermitLedgerStore(state), isCode(BAD));
  }
  const empty = createMemoryPermitLedgerStore();
  assert.deepEqual(empty.read(), { schemaVersion: 1, uses: {}, tombstones: {} });
  const snapshot = empty.read();
  snapshot.uses.changed = 1;
  assert.deepEqual(empty.read().uses, {});
  const updated = empty.update((state) => ({ ...state, uses: { 'pr-a': 1 } }));
  assert.deepEqual(updated.uses, { 'pr-a': 1 });
  updated.uses['pr-a'] = 9;
  assert.deepEqual(empty.read().uses, { 'pr-a': 1 });
  assert.throws(() => empty.update((state) => ({ ...state, schemaVersion: 2 as never })), isCode(BAD));

  const verified = verifierOf().verify(issueRoot(), demandOf());
  assert.throws(() => createPermitLedger().consume(verified), isCode(PERMIT_ERRORS.EXPIRED));
  const ledger = createPermitLedger();
  for (const bad of [
    null, {}, { chain: 'nope' }, { chain: [] }, { chain: [null] },
  ]) {
    assert.throws(() => ledger.consume(bad as never), isCode(BAD), JSON.stringify(bad));
  }
  assert.throws(() => ledger.consume({ ...verified, chain: [verified.leaf, verified.leaf] } as never),
    isCode(PERMIT_ERRORS.MISMATCH));
});

test('egress policy authorizes verified permits, enforces epoch and replays through the ledger', () => {
  const root = issueRoot({ id: 'pr-egress', maxUses: 2 });
  const digits = root.argumentDigest;
  const store = createMemoryWhitelistStore();
  let asks = 0;
  let current = T0;
  const policy = createEgressPolicy({
    store, now: () => current, epoch: 'e1', ask: () => { asks += 1; return { decision: 'deny' }; },
    permits: { trustedKeys: { 'root-authority': rootKeys.publicKey, 'delegate-holder': delegateKeys.publicKey } },
  });
  const permit = issueRoot({ id: 'pr-egress-epoch', epoch: 'e1', maxUses: 2 });
  const call = (overrides: Record<string, unknown> = {}) => policy.authorize({
    runId: 'run-permit', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: digits, permit, ...overrides,
  } as never);
  assert.throws(() => call({ permit: issueRoot({ id: 'pr-wrong-epoch' }) }), isCode(PERMIT_ERRORS.MISMATCH));
  const first = call();
  assert.deepEqual(first, {
    allowed: true, via: 'permit', host: 'api.example.test', port: 443, method: 'POST',
    rule: { expiresAt: root.expiresAt, grantedBy: 'permit:root-authority' },
  });
  assert.equal(asks, 0);
  assert.equal(store.read().entries.length, 0);
  assert.equal(call().allowed, true);
  assert.throws(() => call(), isCode(PERMIT_ERRORS.REPLAY));
  current += 1;
  assert.throws(() => call({ permit: null }), isCode(BAD));
  assert.throws(() => call({ permit: root, argumentDigest: undefined }), isCode(BAD));
  assert.throws(() => call({ permit: root, url: 'https://other.example.test/orders' }), isCode(PERMIT_ERRORS.MISMATCH));

  const plain = createEgressPolicy({ store });
  assert.throws(() => plain.authorize({
    runId: 'run-plain', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: digits, permit: root,
  } as never), isCode(BAD));

  for (const bad of [null, [], 'x']) {
    assert.throws(() => createEgressPolicy({ store, permits: bad as never }), isCode(BAD));
  }
  assert.throws(() => createEgressPolicy({ store, permits: { trustedKeys: null as never } }), isCode(BAD));
  assert.throws(() => createEgressPolicy({
    store, permits: { trustedKeys: { 'root-authority': rootKeys.publicKey }, ledger: null as never },
  }), isCode(BAD));
  assert.throws(() => createEgressPolicy({
    store, permits: { trustedKeys: { 'root-authority': rootKeys.publicKey }, ledger: {} as never },
  }), isCode(BAD));
  assert.throws(() => createEgressPolicy({
    store, permits: { trustedKeys: { 'root-authority': rootKeys.publicKey }, maxEntries: 0 },
  }), isCode(BAD));
  assert.throws(() => createEgressPolicy({
    store, permits: { trustedKeys: { 'root-authority': rootKeys.publicKey }, maxDepth: -1 },
  }), isCode(BAD));

  let consumed = 0;
  const custom = {
    consume: () => { consumed += 1; return { leafId: 'x', remaining: 0, tombstonedIds: [] }; },
    isTombstoned: () => false,
    digest: () => 'd',
  };
  const customPolicy = createEgressPolicy({
    store, now: () => T0, permits: { trustedKeys: { 'root-authority': rootKeys.publicKey }, ledger: custom },
  });
  assert.equal(customPolicy.authorize({
    runId: 'run-custom', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: digits, permit: issueRoot({ id: 'pr-custom' }),
  } as never).via, 'permit');
  assert.equal(consumed, 1);

  const delegate = createPermitSigner({
    keyId: 'delegate-holder', privateKey: delegateKeys.privateKey, now: () => T0,
  });
  const chainRoot = issueRoot({ id: 'pr-chain-policy', maxUses: 2 });
  const chainChild = delegate.delegate(chainRoot, { id: 'pr-chain-policy-child', holder: 'leaf-holder', issuedAt: T_MIN });
  const tight = createEgressPolicy({
    store, now: () => T0,
    permits: { trustedKeys: { 'root-authority': rootKeys.publicKey, 'delegate-holder': delegateKeys.publicKey }, maxEntries: 1 },
  });
  assert.throws(() => tight.authorize({
    runId: 'run-tight', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: digits, permit: [chainRoot, chainChild],
  } as never), isCode(PERMIT_ERRORS.BUDGET));

  const shallow = createEgressPolicy({
    store, now: () => T0,
    permits: { trustedKeys: { 'root-authority': rootKeys.publicKey, 'delegate-holder': delegateKeys.publicKey }, maxDepth: 0 },
  });
  assert.throws(() => shallow.authorize({
    runId: 'run-shallow', url: 'https://api.example.test/orders', method: 'POST',
    argumentDigest: digits, permit: [chainRoot, chainChild],
  } as never), isCode(PERMIT_ERRORS.MISMATCH));
});

test('permit receipts sign revocation mode and operation key bindings', () => {
  assert.deepEqual(PERMIT_REVOCATION_MODES, ['direct', 'cascade']);
  const signer = createPermitSigner({ keyId: 'root-authority', privateKey: rootKeys.privateKey, now: () => T0 });
  const base = {
    holder: 'delegate-holder', host: 'api.example.test', methods: ['GET'],
    argumentDigest: DIGEST, expiresAt: T_HOUR,
  };
  for (const bad of [
    { ...base, revocationMode: 'partial' }, { ...base, revocationMode: 5 }, { ...base, revocationMode: null },
    { ...base, operationKey: 5 }, { ...base, operationKey: '' }, { ...base, operationKey: 'bad key' },
    { ...base, operationKey: 'k'.repeat(129) }, { ...base, holder: 'h'.repeat(129) },
    { ...base, id: `pr-${'x'.repeat(126)}` },
  ]) {
    assert.throws(() => signer.issue(bad as never), isCode(BAD), JSON.stringify(bad));
  }
  assert.equal(signer.issue({ ...base, id: `pr-${'x'.repeat(125)}` }).id.length, 128);

  const bound = signer.issue({
    ...base, id: 'pr-bound', revocationMode: 'cascade', operationKey: 'op_bound', maxUses: 3,
  });
  assert.equal(bound.revocationMode, 'cascade');
  assert.equal(bound.operationKey, 'op_bound');
  assert.equal(signer.issue({ ...base, operationKey: null }).operationKey, null);

  const delegate = createPermitSigner({
    keyId: 'delegate-holder', privateKey: delegateKeys.privateKey, now: () => T0,
  });
  const inherited = delegate.delegate(bound, { id: 'pr-bound-child', holder: 'leaf-holder', issuedAt: T_MIN });
  assert.equal(inherited.revocationMode, 'cascade');
  assert.equal(inherited.operationKey, 'op_bound');
  assert.equal(delegate.delegate(bound, {
    id: 'pr-bound-same-key', holder: 'leaf-holder', issuedAt: T_MIN, operationKey: 'op_bound',
  }).operationKey, 'op_bound');
  assert.throws(() => delegate.delegate(bound, {
    id: 'pr-bound-weak', holder: 'leaf-holder', issuedAt: T_MIN, revocationMode: 'direct',
  }), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => delegate.delegate(bound, {
    id: 'pr-bound-key', holder: 'leaf-holder', issuedAt: T_MIN, operationKey: 'op_other',
  }), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => delegate.delegate(bound, {
    id: 'pr-bound-badmode', holder: 'leaf-holder', issuedAt: T_MIN, revocationMode: 'partial' as never,
  }), isCode(BAD));

  const directRoot = issueRoot({ id: 'pr-direct-root', maxUses: 2, operationKey: 'op_root' });
  assert.equal(directRoot.revocationMode, 'direct');
  const strengthened = delegate.delegate(directRoot, {
    id: 'pr-strengthened', holder: 'leaf-holder', issuedAt: T_MIN, revocationMode: 'cascade',
  });
  assert.equal(strengthened.revocationMode, 'cascade');
  assert.equal(strengthened.operationKey, 'op_root');

  const verifier = verifierOf();
  const verified = verifier.verify(bound, demandOf({ method: 'GET', operationKey: 'op_bound' }));
  assert.equal(verified.revocationMode, 'cascade');
  assert.equal(verified.operationKey, 'op_bound');
  const plain = verifier.verify(issueRoot({ id: 'pr-plain-bound' }), demandOf({ operationKey: 'op_call' }));
  assert.equal(plain.revocationMode, 'direct');
  assert.equal(plain.operationKey, null);
  assert.throws(() => verifier.verify(bound, demandOf({ method: 'GET' })), isCode(PERMIT_ERRORS.MISMATCH));
  assert.throws(() => verifier.verify(bound, demandOf({ method: 'GET', operationKey: 'op_other' })),
    isCode(PERMIT_ERRORS.MISMATCH));

  for (const badDemand of [
    { ...demandOf(), operationKey: 5 }, { ...demandOf(), operationKey: '' },
    { ...demandOf(), operationKey: 'bad key' },
  ]) {
    assert.throws(() => verifier.verify(bound, { ...badDemand, method: 'GET' } as never), isCode(BAD), JSON.stringify(badDemand));
  }

  for (const malformed of [
    { ...bound, revocationMode: undefined }, { ...bound, revocationMode: 'partial' },
    { ...bound, operationKey: undefined }, { ...bound, operationKey: 5 }, { ...bound, operationKey: 'bad key' },
  ]) {
    assert.throws(() => verifier.verify(malformed as never, demandOf({ method: 'GET', operationKey: 'op_bound' })),
      isCode(BAD), JSON.stringify(malformed));
  }

  const forged = signClaims({ ...bound, id: 'pr-forged-weak', revocationMode: 'direct', parentId: null, parentDigest: null },
    rootKeys.privateKey);
  assert.equal(verifier.verify(forged, demandOf({ method: 'GET', operationKey: 'op_bound' })).revocationMode, 'direct');
  const weakChild = signClaims({
    ...inherited, id: 'pr-weak-child', revocationMode: 'direct',
  }, delegateKeys.privateKey);
  assert.throws(() => verifier.verify([bound, weakChild], demandOf({ method: 'GET', operationKey: 'op_bound' })),
    isCode(PERMIT_ERRORS.MISMATCH));
  const keyedChild = signClaims({
    ...inherited, id: 'pr-keyed-child', operationKey: 'op_other',
    parentDigest: permitReceiptDigest(bound),
  }, delegateKeys.privateKey);
  assert.throws(() => verifier.verify([bound, keyedChild], demandOf({ method: 'GET', operationKey: 'op_other' })),
    isCode(PERMIT_ERRORS.MISMATCH));
  const sameKeyChild = signClaims({ ...inherited, id: 'pr-same-child' }, delegateKeys.privateKey);
  assert.equal(verifier.verify([bound, sameKeyChild], demandOf({ method: 'GET', operationKey: 'op_bound' })).depth, 1);
});
