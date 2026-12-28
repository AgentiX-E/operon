import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  TRANSPARENCY_WITNESS_ERRORS,
  TRANSPARENCY_POLICY_ERRORS,
  createTransparencyMldsaKeyPair,
  createTransparencyMldsaNoteSigner,
  createTransparencyMldsaCosigner,
  encodeTransparencyMldsaVKey,
  transparencyMldsaKeyId,
  createTransparencyNoteSigner,
  createTransparencyCosigner,
  encodeTransparencyVKey,
  encodeTransparencyCheckpointNote,
  parseTransparencySignedNote,
  verifyTransparencyLogSignatures,
  verifyTransparencyCosignedCheckpoint,
  parseTransparencyPolicy,
  formatTransparencyPolicy,
  parseTransparencyVKey,
  verifyTransparencyPolicyCheckpoint,
  createTransparencyLog,
  createTransparencySigner,
  createTransparencyWitness,
} from '../../dist/sandbox/index.js';

const MALFORMED = TRANSPARENCY_WITNESS_ERRORS.MALFORMED;
const FORGED = TRANSPARENCY_WITNESS_ERRORS.FORGED;
const UNKNOWN_LOG = TRANSPARENCY_WITNESS_ERRORS.UNKNOWN_LOG;
const QUORUM = TRANSPARENCY_POLICY_ERRORS.QUORUM;

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const isCode = (code: string) => (error: unknown): boolean => codeOf(error) === code;

const EMPTY_ROOT = createHash('sha256').update('').digest('hex');
const ORIGIN = 'log.example/mldsa-self';
const OTHER_ORIGIN = 'other.example/mldsa-self';
const NOW_SECONDS = 1_700_000_000;
const NOW_MS = NOW_SECONDS * 1000;
const ROOT_A = 'ab'.repeat(32);
const ROOT_B = 'cd'.repeat(32);

const LOG_PAIR = createTransparencyMldsaKeyPair(new Uint8Array(32).fill(0x41));
const OTHER_PAIR = createTransparencyMldsaKeyPair(new Uint8Array(32).fill(0x42));
const WITNESS_PAIR = createTransparencyMldsaKeyPair(new Uint8Array(32).fill(0x43));
const WITNESS_NAME = 'witness.example/pq-self';

interface Ed25519Pair {
  readonly privatePem: string;
  readonly publicPem: string;
}

function ed25519(): Ed25519Pair {
  const pair = generateKeyPairSync('ed25519');
  return {
    privatePem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function tamperLastByte(note: string, name: string): string {
  const lines = note.slice(0, -1).split('\n');
  const prefix = `\u2014 ${name} `;
  const index = lines.findIndex((line) => line.startsWith(prefix));
  assert.notEqual(index, -1, `signature line for ${name} exists`);
  const payload = Buffer.from(lines[index]!.slice(prefix.length), 'base64');
  payload[payload.length - 1] = payload[payload.length - 1]! ^ 0x01;
  lines[index] = `${prefix}${payload.toString('base64')}`;
  return `${lines.join('\n')}\n`;
}

function replaceBodyLine(note: string, lineIndex: number, value: string): string {
  const lines = note.slice(0, -1).split('\n');
  lines[lineIndex] = value;
  return `${lines.join('\n')}\n`;
}

function withPayload(note: string, name: string, payload: Buffer): string {
  const lines = note.slice(0, -1).split('\n');
  const prefix = `\u2014 ${name} `;
  const index = lines.findIndex((line) => line.startsWith(prefix));
  assert.notEqual(index, -1, `signature line for ${name} exists`);
  lines[index] = `${prefix}${payload.toString('base64')}`;
  return `${lines.join('\n')}\n`;
}

function memoryState(): {
  read<T>(key: string): Promise<T | undefined>;
  compareAndSet<T>(
    key: string, expect: T | undefined, next: T,
  ): Promise<{ applied: boolean; value: T | undefined; attempts: number }>;
} {
  const store = new Map<string, unknown>();
  return {
    async read<T>(key: string): Promise<T | undefined> {
      return store.has(key) ? store.get(key) as T : undefined;
    },
    async compareAndSet<T>(
      key: string, expect: T | undefined, next: T,
    ): Promise<{ applied: boolean; value: T | undefined; attempts: number }> {
      if (store.has(key) ? store.get(key) !== expect : expect !== undefined) {
        return { applied: false, value: undefined, attempts: 1 };
      }
      store.set(key, next);
      return { applied: true, value: next, attempts: 1 };
    },
  };
}

test('signs C2SP checkpoints with ML-DSA-44 log keys and verifies them', () => {
  const signer = createTransparencyMldsaNoteSigner({
    origin: ORIGIN, secretKey: LOG_PAIR.secretKey, now: () => NOW_MS,
  });
  assert.ok(Object.isFrozen(signer));
  assert.equal(signer.origin, ORIGIN);
  assert.equal(signer.keyId, transparencyMldsaKeyId(ORIGIN, LOG_PAIR.publicKey));
  assert.equal(signer.publicKey, LOG_PAIR.publicKey);

  const note = signer.signCheckpoint({ treeSize: 7, rootHash: ROOT_A });
  const body = encodeTransparencyCheckpointNote({ origin: ORIGIN, treeSize: 7, rootHash: ROOT_A });
  assert.ok(note.startsWith(`${body}\n\u2014 ${ORIGIN} `));
  const parsed = parseTransparencySignedNote(note);
  assert.equal(parsed.body, body);
  assert.deepEqual(parsed.checkpoint, {
    origin: ORIGIN, treeSize: 7, rootHash: ROOT_A, extensions: [],
  });
  assert.equal(parsed.signatures.length, 1);
  assert.equal(parsed.signatures[0]!.name, ORIGIN);
  assert.equal(parsed.signatures[0]!.keyId, signer.keyId);
  const payload = Buffer.from(parsed.signatures[0]!.signature, 'base64');
  assert.equal(payload.length, 2432);
  assert.equal(payload.subarray(0, 4).toString('hex'), signer.keyId);
  assert.equal(payload.readBigUInt64BE(4), BigInt(NOW_SECONDS));

  const verified = verifyTransparencyLogSignatures(
    parsed, { [ORIGIN]: LOG_PAIR.publicKey }, { now: () => NOW_MS },
  );
  assert.equal(verified.origin, ORIGIN);
  assert.deepEqual(verified.signerKeyIds, [signer.keyId]);
  assert.deepEqual(verified.signatureLines, [
    `\u2014 ${ORIGIN} ${parsed.signatures[0]!.signature}\n`,
  ]);
  assert.ok(Object.isFrozen(verified));
  assert.ok(Object.isFrozen(verified.signerKeyIds));
  assert.ok(Object.isFrozen(verified.signatureLines));

  // Options are optional; the ML-DSA timestamp is accepted as a past value.
  assert.deepEqual(
    verifyTransparencyLogSignatures(parsed, { [ORIGIN]: LOG_PAIR.publicKey }).signerKeyIds,
    [signer.keyId],
  );
  assert.deepEqual(
    verifyTransparencyLogSignatures(
      parsed, { [ORIGIN]: [OTHER_PAIR.publicKey, LOG_PAIR.publicKey] }, { now: () => NOW_MS },
    ).signerKeyIds,
    [signer.keyId],
  );
  assert.throws(
    () => verifyTransparencyLogSignatures(parsed, { [ORIGIN]: [OTHER_PAIR.publicKey] }, { now: () => NOW_MS }),
    isCode(FORGED),
  );
  assert.throws(
    () => verifyTransparencyLogSignatures(parsed, { [ORIGIN]: [] }, { now: () => NOW_MS }),
    isCode(MALFORMED),
  );

  // Empty trees and extension lines sign through the same CosignedSubtree input.
  const empty = signer.signCheckpoint({ treeSize: 0, rootHash: EMPTY_ROOT });
  assert.equal(
    verifyTransparencyLogSignatures(
      parseTransparencySignedNote(empty), { [ORIGIN]: LOG_PAIR.publicKey }, { now: () => NOW_MS },
    ).signerKeyIds[0],
    signer.keyId,
  );
  const extended = signer.signCheckpoint({
    treeSize: 4, rootHash: ROOT_A, extensions: ['op=extra'],
  });
  const parsedExtended = parseTransparencySignedNote(extended);
  assert.deepEqual(parsedExtended.checkpoint.extensions, ['op=extra']);
  assert.equal(
    verifyTransparencyLogSignatures(
      parsedExtended, { [ORIGIN]: LOG_PAIR.publicKey }, { now: () => NOW_MS },
    ).signerKeyIds[0],
    signer.keyId,
  );
  // ML-DSA-44 cosignatures cover only the first three checkpoint lines, so a
  // changed extension line leaves the log signature valid.
  const changedExtension = extended.replace('op=extra', 'op=other');
  assert.equal(
    verifyTransparencyLogSignatures(
      parseTransparencySignedNote(changedExtension),
      { [ORIGIN]: LOG_PAIR.publicKey }, { now: () => NOW_MS },
    ).signerKeyIds[0],
    signer.keyId,
  );

  // Future-dated ML-DSA log signatures are bounded by the configured skew.
  const futureSigner = createTransparencyMldsaNoteSigner({
    origin: ORIGIN, secretKey: LOG_PAIR.secretKey, now: () => (NOW_SECONDS + 1000) * 1000,
  });
  const futureNote = parseTransparencySignedNote(
    futureSigner.signCheckpoint({ treeSize: 3, rootHash: ROOT_A }),
  );
  assert.throws(
    () => verifyTransparencyLogSignatures(futureNote, { [ORIGIN]: LOG_PAIR.publicKey }, {
      now: () => NOW_MS, maxFutureSkewSeconds: 999,
    }),
    isCode(FORGED),
  );
  assert.deepEqual(
    verifyTransparencyLogSignatures(futureNote, { [ORIGIN]: LOG_PAIR.publicKey }, {
      now: () => NOW_MS, maxFutureSkewSeconds: 1000,
    }).signerKeyIds,
    [signer.keyId],
  );
  assert.throws(
    () => verifyTransparencyLogSignatures(futureNote, { [ORIGIN]: LOG_PAIR.publicKey }, {
      now: () => NOW_MS, maxFutureSkewSeconds: 0,
    }),
    isCode(FORGED),
  );

  for (const badOptions of [
    null, 'options', [],
    { now: () => NOW_MS, extra: true },
    { now: 1 },
    { maxFutureSkewSeconds: -1 },
    { maxFutureSkewSeconds: 1.5 },
    { maxFutureSkewSeconds: '300' },
    { maxFutureSkewSeconds: 86_401 },
  ] as unknown[]) {
    assert.throws(
      () => verifyTransparencyLogSignatures(
        parsed, { [ORIGIN]: LOG_PAIR.publicKey }, badOptions as never,
      ),
      isCode(MALFORMED),
      String(badOptions),
    );
  }
  for (const now of [
    () => Number.NaN, () => Number.POSITIVE_INFINITY, () => -1,
    () => Number.MAX_SAFE_INTEGER + 1, () => '1000', () => null,
  ] as Array<() => unknown>) {
    assert.throws(
      () => verifyTransparencyLogSignatures(parsed, { [ORIGIN]: LOG_PAIR.publicKey }, {
        now: now as never,
      }),
      isCode(MALFORMED),
    );
  }
});

test('rejects forged and malformed ML-DSA-44 log signatures', () => {
  const signer = createTransparencyMldsaNoteSigner({
    origin: ORIGIN, secretKey: LOG_PAIR.secretKey, now: () => NOW_MS,
  });
  const note = signer.signCheckpoint({ treeSize: 7, rootHash: ROOT_A });
  const trusted = { [ORIGIN]: LOG_PAIR.publicKey };
  const options = { now: () => NOW_MS };
  const parsed = parseTransparencySignedNote(note);

  assert.throws(
    () => verifyTransparencyLogSignatures(
      parseTransparencySignedNote(tamperLastByte(note, ORIGIN)), trusted, options,
    ),
    isCode(FORGED),
  );
  const changedRoot = replaceBodyLine(note, 2, Buffer.from(ROOT_B, 'hex').toString('base64'));
  assert.throws(
    () => verifyTransparencyLogSignatures(parseTransparencySignedNote(changedRoot), trusted, options),
    isCode(FORGED),
  );
  const changedSize = replaceBodyLine(note, 1, '8');
  assert.throws(
    () => verifyTransparencyLogSignatures(parseTransparencySignedNote(changedSize), trusted, options),
    isCode(FORGED),
  );

  const payload = Buffer.from(parsed.signatures[0]!.signature, 'base64');
  const wrongTimestamp = Buffer.from(payload);
  wrongTimestamp.writeBigUInt64BE(BigInt(NOW_SECONDS + 1), 4);
  assert.throws(
    () => verifyTransparencyLogSignatures(
      parseTransparencySignedNote(withPayload(note, ORIGIN, wrongTimestamp)), trusted, options,
    ),
    isCode(FORGED),
  );

  const hugeTimestamp = Buffer.from(payload);
  hugeTimestamp.fill(0xff, 4, 12);
  assert.throws(
    () => verifyTransparencyLogSignatures(
      parseTransparencySignedNote(withPayload(note, ORIGIN, hugeTimestamp)), trusted, options,
    ),
    isCode(FORGED),
  );

  const keyIdBytes = Buffer.from(signer.keyId, 'hex');
  const shortPayload = Buffer.concat([keyIdBytes, Buffer.alloc(2427)]);
  assert.throws(
    () => verifyTransparencyLogSignatures(
      parseTransparencySignedNote(withPayload(note, ORIGIN, shortPayload)), trusted, options,
    ),
    isCode(FORGED),
  );

  // A different ML-DSA log key, an Ed25519 key, and an Ed25519 note do not mix.
  const otherNote = createTransparencyMldsaNoteSigner({
    origin: ORIGIN, secretKey: OTHER_PAIR.secretKey, now: () => NOW_MS,
  }).signCheckpoint({ treeSize: 7, rootHash: ROOT_A });
  assert.throws(
    () => verifyTransparencyLogSignatures(parseTransparencySignedNote(otherNote), trusted, options),
    isCode(FORGED),
  );
  const ed = ed25519();
  const edNote = createTransparencyNoteSigner({ origin: ORIGIN, privateKey: ed.privatePem })
    .signCheckpoint({ treeSize: 7, rootHash: ROOT_A });
  assert.throws(
    () => verifyTransparencyLogSignatures(parseTransparencySignedNote(edNote), trusted, options),
    isCode(FORGED),
  );
  assert.throws(
    () => verifyTransparencyLogSignatures(parsed, { [ORIGIN]: ed.publicPem }, options),
    isCode(FORGED),
  );

  for (const badLogs of [
    null, 'logs', [], {}, { [ORIGIN]: 1 },
    { 'bad name': LOG_PAIR.publicKey },
    { [ORIGIN]: LOG_PAIR.publicKey.toUpperCase() },
    { [ORIGIN]: LOG_PAIR.publicKey.slice(0, -2) },
    { [ORIGIN]: `${LOG_PAIR.publicKey}00` },
    { [ORIGIN]: 'not a pem' },
    { [ORIGIN]: [] },
    { [ORIGIN]: [LOG_PAIR.publicKey, 1] },
  ] as unknown[]) {
    assert.throws(
      () => verifyTransparencyLogSignatures(parsed, badLogs, options),
      isCode(MALFORMED),
      String(badLogs),
    );
  }
  assert.throws(
    () => verifyTransparencyLogSignatures(parsed, { [OTHER_ORIGIN]: LOG_PAIR.publicKey }, options),
    isCode(UNKNOWN_LOG),
  );
});

test('accepts ML-DSA-44 log vkeys in policies and verifies log and witness signatures', () => {
  const logVkey = encodeTransparencyMldsaVKey({ name: ORIGIN, publicKey: LOG_PAIR.publicKey });
  const witnessVkey = encodeTransparencyMldsaVKey({
    name: WITNESS_NAME, publicKey: WITNESS_PAIR.publicKey,
  });
  const parsedLog = parseTransparencyVKey(logVkey, 'log');
  assert.equal(parsedLog.keyType, 'ml-dsa-44');
  assert.equal(parsedLog.role, 'log');
  assert.equal(parsedLog.name, ORIGIN);
  assert.equal(parsedLog.keyId, transparencyMldsaKeyId(ORIGIN, LOG_PAIR.publicKey));
  assert.equal(parsedLog.rawPublicKey, LOG_PAIR.publicKey);
  assert.equal(parsedLog.text, logVkey);
  assert.equal(parseTransparencyVKey(logVkey).role, 'witness');
  assert.equal(parseTransparencyVKey(witnessVkey, 'witness').role, 'witness');

  const ed = ed25519();
  const edWitnessName = 'witness.example/ed-self';
  const edWitnessVkey = encodeTransparencyVKey({
    role: 'witness', name: edWitnessName, publicKey: ed.publicPem,
  });
  const policyText = [
    `log ${logVkey}`,
    `witness wq ${witnessVkey}`,
    `witness we ${edWitnessVkey}`,
    'group both2 all wq we',
    'quorum both2',
    '',
  ].join('\n');
  const policy = parseTransparencyPolicy(policyText);
  assert.equal(policy.logs.length, 1);
  assert.equal(policy.logs[0]!.key.role, 'log');
  assert.equal(policy.logs[0]!.key.keyType, 'ml-dsa-44');
  assert.equal(formatTransparencyPolicy(policy), policyText);
  assert.deepEqual(parseTransparencyPolicy(formatTransparencyPolicy(policy)), policy);

  const signer = createTransparencyMldsaNoteSigner({
    origin: ORIGIN, secretKey: LOG_PAIR.secretKey, now: () => NOW_MS,
  });
  const note = signer.signCheckpoint({ treeSize: 9, rootHash: ROOT_B });
  const pqCosigner = createTransparencyMldsaCosigner({
    name: WITNESS_NAME, secretKey: WITNESS_PAIR.secretKey, now: () => NOW_MS,
  });
  const edCosigner = createTransparencyCosigner({
    name: edWitnessName, privateKey: ed.privatePem, now: () => NOW_MS,
  });
  const cosigned = note + pqCosigner.cosign(note) + edCosigner.cosign(note);
  const verified = verifyTransparencyPolicyCheckpoint(cosigned, policy, { now: () => NOW_MS });
  assert.equal(verified.logOrigin, ORIGIN);
  assert.deepEqual(verified.logSignerKeyIds, [signer.keyId]);
  assert.deepEqual(verified.cosigners.map((entry) => entry.name), ['wq', 'we']);
  assert.deepEqual(verified.cosigners[0], {
    name: 'wq', keyName: WITNESS_NAME,
    keyId: transparencyMldsaKeyId(WITNESS_NAME, WITNESS_PAIR.publicKey), timestamp: NOW_SECONDS,
  });
  assert.equal(verified.quorum, 'both2');
  assert.deepEqual(verified.checkpoint, {
    origin: ORIGIN, treeSize: 9, rootHash: ROOT_B, extensions: [],
  });

  const direct = parseTransparencyPolicy(`log ${logVkey}\nquorum none\n`);
  assert.deepEqual(
    verifyTransparencyPolicyCheckpoint(note, direct, { now: () => NOW_MS }).logSignerKeyIds,
    [signer.keyId],
  );
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(note, policy, { now: () => NOW_MS }),
    isCode(QUORUM),
  );

  const futureSigner = createTransparencyMldsaNoteSigner({
    origin: ORIGIN, secretKey: LOG_PAIR.secretKey, now: () => (NOW_SECONDS + 1000) * 1000,
  });
  const futureNote = futureSigner.signCheckpoint({ treeSize: 9, rootHash: ROOT_B });
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(futureNote, direct, { now: () => NOW_MS }),
    isCode(FORGED),
  );
  assert.deepEqual(
    verifyTransparencyPolicyCheckpoint(futureNote, direct, {
      now: () => NOW_MS, maxFutureSkewSeconds: 1000,
    }).logSignerKeyIds,
    [signer.keyId],
  );
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(tamperLastByte(note, ORIGIN), direct, { now: () => NOW_MS }),
    isCode(FORGED),
  );

  const otherSigner = createTransparencyMldsaNoteSigner({
    origin: ORIGIN, secretKey: OTHER_PAIR.secretKey, now: () => NOW_MS,
  });
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(
      otherSigner.signCheckpoint({ treeSize: 9, rootHash: ROOT_B }), direct, { now: () => NOW_MS },
    ),
    isCode(FORGED),
  );
  const unknownOriginSigner = createTransparencyMldsaNoteSigner({
    origin: OTHER_ORIGIN, secretKey: OTHER_PAIR.secretKey, now: () => NOW_MS,
  });
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(
      unknownOriginSigner.signCheckpoint({ treeSize: 9, rootHash: ROOT_B }),
      direct, { now: () => NOW_MS },
    ),
    isCode(UNKNOWN_LOG),
  );
});

test('witnesses accept ML-DSA-44 self-signed checkpoints end to end', async () => {
  const ed = ed25519();
  const log = createTransparencyLog({
    log: memoryState(),
    signer: createTransparencySigner({ logId: 'operon.test.mldsa-self', keyId: 'json-key', privateKey: ed.privatePem }),
    key: 'mldsa.log',
  });
  const roots: string[] = [EMPTY_ROOT];
  for (let i = 0; i < 3; i += 1) {
    const result = await log.append({ kind: 'audit.event', payload: { n: i } });
    roots.push(result.rootHash);
  }
  const signer = createTransparencyMldsaNoteSigner({
    origin: ORIGIN, secretKey: LOG_PAIR.secretKey, now: () => NOW_MS,
  });
  const cosigner = createTransparencyMldsaCosigner({
    name: WITNESS_NAME, secretKey: WITNESS_PAIR.secretKey, now: () => NOW_MS,
  });
  const witness = createTransparencyWitness({
    state: memoryState(),
    logs: { [ORIGIN]: LOG_PAIR.publicKey },
    cosigner,
  });

  const note1 = signer.signCheckpoint({ treeSize: 1, rootHash: roots[1]! });
  const first = await witness.addCheckpoint(`old 0\n\n${note1}`);
  assert.equal(first.status, 200);
  assert.ok(first.body.startsWith(`\u2014 ${WITNESS_NAME} `));
  const latest1 = await witness.latest(ORIGIN);
  assert.ok(latest1 !== null);
  assert.equal(latest1.treeSize, 1);
  assert.equal(latest1.rootHash, roots[1]);
  assert.equal(parseTransparencySignedNote(latest1.note).signatures.length, 2);

  const proof = await log.consistencyProof(1, 3);
  const proofLines = proof.path.map((node) => Buffer.from(node, 'hex').toString('base64'));
  const note3 = signer.signCheckpoint({ treeSize: 3, rootHash: roots[3]! });
  const third = await witness.addCheckpoint(['old 1', ...proofLines, '', note3].join('\n'));
  assert.equal(third.status, 200);
  const latest3 = await witness.latest(ORIGIN);
  assert.ok(latest3 !== null);
  assert.equal(latest3.treeSize, 3);
  assert.equal(latest3.rootHash, roots[3]);

  const policy = parseTransparencyPolicy([
    `log ${encodeTransparencyMldsaVKey({ name: ORIGIN, publicKey: LOG_PAIR.publicKey })}`,
    `witness pq ${encodeTransparencyMldsaVKey({ name: WITNESS_NAME, publicKey: WITNESS_PAIR.publicKey })}`,
    'quorum pq',
  ].join('\n'));
  const policyVerified = verifyTransparencyPolicyCheckpoint(latest3!.note, policy, {
    now: () => NOW_MS,
  });
  assert.deepEqual(policyVerified.logSignerKeyIds, [signer.keyId]);
  assert.deepEqual(policyVerified.cosigners, [{
    name: 'pq', keyName: WITNESS_NAME, keyId: cosigner.keyId, timestamp: NOW_SECONDS,
  }]);

  // An Ed25519 witness accepts the same ML-DSA-signed checkpoint, and the
  // cosigned-checkpoint verifier reports the ML-DSA log signer key id.
  const edWitnessName = 'witness.example/ed-self';
  const edWitness = createTransparencyWitness({
    state: memoryState(),
    logs: { [ORIGIN]: LOG_PAIR.publicKey },
    cosigner: createTransparencyCosigner({
      name: edWitnessName, privateKey: ed.privatePem, now: () => NOW_MS,
    }),
  });
  const edResult = await edWitness.addCheckpoint(`old 0\n\n${note1}`);
  assert.equal(edResult.status, 200);
  const storedEd = await edWitness.latest(ORIGIN);
  assert.ok(storedEd !== null);
  const cosigned = verifyTransparencyCosignedCheckpoint(storedEd.note, {
    logs: { [ORIGIN]: LOG_PAIR.publicKey },
    witnesses: { [edWitnessName]: ed.publicPem },
    minWitnesses: 1,
    now: () => NOW_MS,
  });
  assert.deepEqual(cosigned.logSigners, [signer.keyId]);
  assert.equal(cosigned.cosigners.length, 1);

  const otherSigner = createTransparencyMldsaNoteSigner({
    origin: ORIGIN, secretKey: OTHER_PAIR.secretKey, now: () => NOW_MS,
  });
  const wrongKey = await witness.addCheckpoint(
    `old 0\n\n${otherSigner.signCheckpoint({ treeSize: 1, rootHash: roots[1]! })}`,
  );
  assert.equal(wrongKey.status, 403);

  const futureSigner = createTransparencyMldsaNoteSigner({
    origin: ORIGIN, secretKey: LOG_PAIR.secretKey,
    now: () => (Math.floor(Date.now() / 1000) + 1000) * 1000,
  });
  const futureNote = futureSigner.signCheckpoint({ treeSize: 1, rootHash: roots[1]! });
  const futureResult = await witness.addCheckpoint(`old 0\n\n${futureNote}`);
  assert.equal(futureResult.status, 403);
});

test('validates ML-DSA-44 note signer options and checkpoints strictly', () => {
  const signer = createTransparencyMldsaNoteSigner({
    origin: ORIGIN, secretKey: LOG_PAIR.secretKey, now: () => NOW_MS,
  });
  const badOptions: unknown[] = [
    null, 'signer', [], {},
    { origin: ORIGIN },
    { secretKey: LOG_PAIR.secretKey },
    { origin: ORIGIN, secretKey: LOG_PAIR.secretKey, extra: true },
    { origin: 1, secretKey: LOG_PAIR.secretKey },
    { origin: '', secretKey: LOG_PAIR.secretKey },
    { origin: 'bad origin', secretKey: LOG_PAIR.secretKey },
    { origin: ORIGIN, secretKey: 1 },
    { origin: ORIGIN, secretKey: 'zz' },
    { origin: ORIGIN, secretKey: LOG_PAIR.secretKey.slice(0, -2) },
    { origin: ORIGIN, secretKey: LOG_PAIR.secretKey.toUpperCase() },
    { origin: ORIGIN, secretKey: LOG_PAIR.secretKey, now: 1 },
  ];
  for (const options of badOptions) {
    assert.throws(
      () => createTransparencyMldsaNoteSigner(options), isCode(MALFORMED), String(options),
    );
  }
  for (const now of [
    () => Number.NaN, () => Number.POSITIVE_INFINITY, () => -1,
    () => Number.MAX_SAFE_INTEGER + 1, () => '1000', () => null,
  ] as Array<() => unknown>) {
    const broken = createTransparencyMldsaNoteSigner({
      origin: ORIGIN, secretKey: LOG_PAIR.secretKey, now: now as never,
    });
    assert.throws(
      () => broken.signCheckpoint({ treeSize: 1, rootHash: ROOT_A }), isCode(MALFORMED),
    );
  }
  const badCheckpoints: unknown[] = [
    null, 'checkpoint', [], {},
    { treeSize: 1 },
    { rootHash: ROOT_A },
    { treeSize: 1, rootHash: ROOT_A, origin: ORIGIN },
    { treeSize: -1, rootHash: ROOT_A },
    { treeSize: 1.5, rootHash: ROOT_A },
    { treeSize: Number.MAX_SAFE_INTEGER + 1, rootHash: ROOT_A },
    { treeSize: '1', rootHash: ROOT_A },
    { treeSize: 1, rootHash: 'zz' },
    { treeSize: 1, rootHash: 1 },
    { treeSize: 1, rootHash: ROOT_A.toUpperCase() },
    { treeSize: 1, rootHash: ROOT_A, extensions: '' },
    { treeSize: 1, rootHash: ROOT_A, extensions: [''] },
    { treeSize: 1, rootHash: ROOT_A, extensions: [1] },
    {
      treeSize: 1, rootHash: ROOT_A,
      extensions: Array.from({ length: 9 }, (_, index) => `e${index}`),
    },
  ];
  for (const checkpoint of badCheckpoints) {
    assert.throws(
      () => signer.signCheckpoint(checkpoint), isCode(MALFORMED), String(checkpoint),
    );
  }
  const ok = signer.signCheckpoint({ treeSize: 0, rootHash: EMPTY_ROOT });
  assert.equal(parseTransparencySignedNote(ok).checkpoint.treeSize, 0);
});
