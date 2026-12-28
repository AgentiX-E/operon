import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  TRANSPARENCY_MLDSA_SCHEMA_VERSION, TRANSPARENCY_MLDSA_SIGNATURE_TYPE,
  TRANSPARENCY_MLDSA_LENGTHS, TRANSPARENCY_MLDSA_ERRORS,
  isTransparencySubtree, encodeTransparencyMldsaCosignatureInput,
  createTransparencyMldsaKeyPair, transparencyMldsaKeyId,
  encodeTransparencyMldsaVKey, parseTransparencyMldsaVKey,
  createTransparencyMldsaCosigner, verifyTransparencyMldsaCosignatures,
  verifyTransparencyMldsaSubtreeCosignature,
  createTransparencyNoteSigner, parseTransparencySignedNote,
} from '../../dist/sandbox/index.js';

const MALFORMED = TRANSPARENCY_MLDSA_ERRORS.MALFORMED;
const FORGED = TRANSPARENCY_MLDSA_ERRORS.FORGED;
const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const isCode = (code: string) => (error: unknown): boolean => codeOf(error) === code;

const SEED_A = new Uint8Array(32).fill(0x11);
const SEED_B = new Uint8Array(32).fill(0x22);
const SEED_C = new Uint8Array(32).fill(0x33);

const ALICE_PAIR = createTransparencyMldsaKeyPair(SEED_A);
const BOB_PAIR = createTransparencyMldsaKeyPair(SEED_B);
const CAROL_PAIR = createTransparencyMldsaKeyPair(SEED_C);
const ALICE = 'witness.example/alice';
const BOB = 'witness.example/bob';
const CAROL = 'witness.example/carol';

const LOG_ORIGIN = 'log.example/mldsa';
const LOG_ED25519 = generateKeyPairSync('ed25519');
const NOTE_SIGNER = createTransparencyNoteSigner({
  origin: LOG_ORIGIN,
  privateKey: LOG_ED25519.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
});

const NOW_SECONDS = 1_700_000_000;
const NOW_MS = NOW_SECONDS * 1000;
const ROOT_HASH = 'ab'.repeat(32);

function signedNote(treeSize = 5, rootHash = ROOT_HASH, extensions?: readonly string[]): string {
  return NOTE_SIGNER.signCheckpoint({
    treeSize,
    rootHash,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

function materialOf(typeByte: number, publicKeyHex: string): string {
  return Buffer.concat([
    Buffer.from([typeByte]), Buffer.from(publicKeyHex, 'hex'),
  ]).toString('base64');
}

function cosignatureLine(name: string, payload: Buffer): string {
  return `\u2014 ${name} ${payload.toString('base64')}\n`;
}

function tamperLine(note: string, name: string): string {
  const prefix = `\u2014 ${name} `;
  const lines = note.slice(0, -1).split('\n');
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

function nonCanonicalBase64(value: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const padding = value.endsWith('=') ? 1 : 0;
  assert.equal(padding, 1, 'expected a padded base64 value');
  const data = value.slice(0, -2);
  const last = value[value.length - 2]!;
  const index = alphabet.indexOf(last);
  const low = index & 3;
  const replacement = alphabet[(index & ~3) | ((low + 1) & 3)]!;
  return `${data}${replacement}=`;
}

test('builds ML-DSA-44 keys, verifier keys, and CosignedSubtree inputs strictly', () => {
  assert.equal(TRANSPARENCY_MLDSA_SCHEMA_VERSION, 1);
  assert.equal(TRANSPARENCY_MLDSA_SIGNATURE_TYPE, 0x06);
  assert.equal(TRANSPARENCY_MLDSA_LENGTHS.publicKey, 1312);
  assert.equal(TRANSPARENCY_MLDSA_LENGTHS.secretKey, 2560);
  assert.equal(TRANSPARENCY_MLDSA_LENGTHS.signature, 2420);

  assert.deepEqual(createTransparencyMldsaKeyPair(SEED_A), ALICE_PAIR);
  assert.equal(ALICE_PAIR.publicKey.length, 1312 * 2);
  assert.equal(ALICE_PAIR.secretKey.length, 2560 * 2);
  const randomPair = createTransparencyMldsaKeyPair();
  assert.equal(randomPair.publicKey.length, 1312 * 2);
  assert.notEqual(randomPair.secretKey, ALICE_PAIR.secretKey);
  for (const invalid of [null, 'seed', 42, new Uint8Array(31), new Uint8Array(33), []]) {
    assert.throws(() => createTransparencyMldsaKeyPair(invalid), isCode(MALFORMED), String(invalid));
  }

  const expectedKeyId = createHash('sha256')
    .update(ALICE, 'utf8').update('\n').update(Buffer.from([0x06]))
    .update(Buffer.from(ALICE_PAIR.publicKey, 'hex'))
    .digest().subarray(0, 4).toString('hex');
  assert.equal(transparencyMldsaKeyId(ALICE, ALICE_PAIR.publicKey), expectedKeyId);
  assert.throws(() => transparencyMldsaKeyId(30, ALICE_PAIR.publicKey), isCode(MALFORMED));
  assert.throws(() => transparencyMldsaKeyId(ALICE, 'ab'), isCode(MALFORMED));

  const aliceVkey = encodeTransparencyMldsaVKey({
    name: ALICE, publicKey: ALICE_PAIR.publicKey,
  });
  const first = aliceVkey.indexOf('+');
  const second = aliceVkey.indexOf('+', first + 1);
  assert.equal(aliceVkey.slice(0, first), ALICE);
  assert.equal(aliceVkey.slice(first + 1, second), expectedKeyId);
  const material = Buffer.from(aliceVkey.slice(second + 1), 'base64');
  assert.equal(material.length, 1313);
  assert.equal(material[0], 0x06);
  assert.equal(material.subarray(1).toString('hex'), ALICE_PAIR.publicKey);
  const parsed = parseTransparencyMldsaVKey(aliceVkey);
  assert.ok(Object.isFrozen(parsed));
  assert.deepEqual(parsed, {
    keyType: 'ml-dsa-44',
    name: ALICE,
    keyId: expectedKeyId,
    publicKey: ALICE_PAIR.publicKey,
    text: aliceVkey,
  });
  assert.deepEqual(parseTransparencyMldsaVKey(aliceVkey), parsed);

  const badEncodeOptions: unknown[] = [
    null, 'vkey', [], {},
    { name: ALICE },
    { publicKey: ALICE_PAIR.publicKey },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, extra: true },
    { name: 1, publicKey: ALICE_PAIR.publicKey },
    { name: '', publicKey: ALICE_PAIR.publicKey },
    { name: 'a b', publicKey: ALICE_PAIR.publicKey },
    { name: 'a+b', publicKey: ALICE_PAIR.publicKey },
    { name: 'a'.repeat(256), publicKey: ALICE_PAIR.publicKey },
    { name: ALICE, publicKey: 1 },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey.toUpperCase() },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey.slice(0, -2) },
    { name: ALICE, publicKey: `${ALICE_PAIR.publicKey}00` },
  ];
  for (const options of badEncodeOptions) {
    assert.throws(() => encodeTransparencyMldsaVKey(options), isCode(MALFORMED), String(options));
  }

  const validMaterial = materialOf(0x06, ALICE_PAIR.publicKey);
  const badVkeys: unknown[] = [
    null, '', 'no-plus', 'only+one', `+${expectedKeyId}+${validMaterial}`,
    `bad name+${expectedKeyId}+${validMaterial}`,
    `${ALICE}+ABCDEF12+${validMaterial}`,
    `${ALICE}+123+${validMaterial}`,
    `${ALICE}+${expectedKeyId}+***`,
    `${ALICE}+${expectedKeyId}+`,
    `${ALICE}+${expectedKeyId}+AAAA`,
    `${ALICE}+${expectedKeyId}+${nonCanonicalBase64(validMaterial)}`,
    `${ALICE}+${expectedKeyId}+${materialOf(0x01, ALICE_PAIR.publicKey)}`,
    `${ALICE}+${expectedKeyId}+${materialOf(0x06, ALICE_PAIR.publicKey.slice(0, -2))}`,
    `${ALICE}+00000000+${validMaterial}`,
    `${BOB}+${expectedKeyId}+${validMaterial}`,
    `${ALICE}+${expectedKeyId}+${validMaterial}!`,
  ];
  for (const vkey of badVkeys) {
    assert.throws(() => parseTransparencyMldsaVKey(vkey), isCode(MALFORMED), String(vkey));
  }

  assert.equal(isTransparencySubtree(0, 0), true);
  assert.equal(isTransparencySubtree(0, 13), true);
  assert.equal(isTransparencySubtree(4, 8), true);
  assert.equal(isTransparencySubtree(8, 13), true);
  assert.equal(isTransparencySubtree(2, 3), true);
  assert.equal(isTransparencySubtree(0, 2 ** 40), true);
  assert.equal(isTransparencySubtree(1, 3), false);
  assert.equal(isTransparencySubtree(4, 9), false);
  assert.equal(isTransparencySubtree('0', 3), false);
  assert.equal(isTransparencySubtree(0, '3'), false);
  assert.equal(isTransparencySubtree(1.5, 4), false);
  assert.equal(isTransparencySubtree(0, 2.5), false);
  assert.equal(isTransparencySubtree(-1, 2), false);
  assert.equal(isTransparencySubtree(5, 4), false);
  assert.equal(isTransparencySubtree(Number.NaN, 1), false);
  assert.equal(isTransparencySubtree(0, Number.POSITIVE_INFINITY), false);
  assert.equal(isTransparencySubtree(Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 2), false);

  const inputHex = encodeTransparencyMldsaCosignatureInput({
    cosigner: ALICE,
    timestamp: NOW_SECONDS,
    origin: LOG_ORIGIN,
    start: 0,
    end: 5,
    hash: ROOT_HASH,
  });
  const input = Buffer.from(inputHex, 'hex');
  const nameBytes = Buffer.from(ALICE, 'utf8');
  const originBytes = Buffer.from(LOG_ORIGIN, 'utf8');
  assert.equal(input.length, 12 + 1 + nameBytes.length + 8 + 1 + originBytes.length + 8 + 8 + 32);
  assert.equal(input.subarray(0, 12).toString('latin1'), 'subtree/v1\n\0');
  let offset = 12;
  assert.equal(input[offset], nameBytes.length);
  offset += 1;
  assert.deepEqual(input.subarray(offset, offset + nameBytes.length), nameBytes);
  offset += nameBytes.length;
  assert.equal(input.readBigUInt64BE(offset), BigInt(NOW_SECONDS));
  offset += 8;
  assert.equal(input[offset], originBytes.length);
  offset += 1;
  assert.deepEqual(input.subarray(offset, offset + originBytes.length), originBytes);
  offset += originBytes.length;
  assert.equal(input.readBigUInt64BE(offset), 0n);
  offset += 8;
  assert.equal(input.readBigUInt64BE(offset), 5n);
  offset += 8;
  assert.deepEqual(input.subarray(offset), Buffer.from(ROOT_HASH, 'hex'));

  const subtreeHex = encodeTransparencyMldsaCosignatureInput({
    cosigner: ALICE, timestamp: 0, origin: LOG_ORIGIN, start: 8, end: 13, hash: ROOT_HASH,
  });
  assert.notEqual(subtreeHex, inputHex);

  const badInputs: unknown[] = [
    null, 'input', [], {},
    {
      cosigner: ALICE, timestamp: NOW_SECONDS, origin: LOG_ORIGIN, start: 0, end: 5, hash: ROOT_HASH,
      extra: true,
    },
    { timestamp: NOW_SECONDS, origin: LOG_ORIGIN, start: 0, end: 5, hash: ROOT_HASH },
    { cosigner: ALICE, timestamp: NOW_SECONDS, origin: LOG_ORIGIN, start: 0, end: 5 },
    { cosigner: 1, timestamp: NOW_SECONDS, origin: LOG_ORIGIN, start: 0, end: 5, hash: ROOT_HASH },
    { cosigner: ALICE, timestamp: -1, origin: LOG_ORIGIN, start: 0, end: 5, hash: ROOT_HASH },
    { cosigner: ALICE, timestamp: 1.5, origin: LOG_ORIGIN, start: 0, end: 5, hash: ROOT_HASH },
    { cosigner: ALICE, timestamp: '1', origin: LOG_ORIGIN, start: 0, end: 5, hash: ROOT_HASH },
    { cosigner: ALICE, timestamp: NOW_SECONDS, origin: 'bad origin', start: 0, end: 5, hash: ROOT_HASH },
    { cosigner: ALICE, timestamp: NOW_SECONDS, origin: LOG_ORIGIN, start: -1, end: 5, hash: ROOT_HASH },
    { cosigner: ALICE, timestamp: NOW_SECONDS, origin: LOG_ORIGIN, start: 0, end: 1.5, hash: ROOT_HASH },
    { cosigner: ALICE, timestamp: NOW_SECONDS, origin: LOG_ORIGIN, start: 5, end: 4, hash: ROOT_HASH },
    { cosigner: ALICE, timestamp: NOW_SECONDS, origin: LOG_ORIGIN, start: 4, end: 9, hash: ROOT_HASH },
    { cosigner: ALICE, timestamp: NOW_SECONDS, origin: LOG_ORIGIN, start: 0, end: 5, hash: 'zz' },
    { cosigner: ALICE, timestamp: NOW_SECONDS, origin: LOG_ORIGIN, start: 0, end: 5, hash: 1 },
    { cosigner: ALICE, timestamp: NOW_SECONDS, origin: LOG_ORIGIN, start: 8, end: 13, hash: ROOT_HASH },
  ];
  for (const badInput of badInputs) {
    assert.throws(
      () => encodeTransparencyMldsaCosignatureInput(badInput), isCode(MALFORMED), String(badInput),
    );
  }
  assert.match(
    encodeTransparencyMldsaCosignatureInput({
      cosigner: ALICE, timestamp: 0, origin: LOG_ORIGIN, start: 8, end: 13, hash: ROOT_HASH,
    }),
    /^[0-9a-f]+$/,
  );
});

test('cosigns checkpoints with ML-DSA-44 and verifies trusted witnesses', () => {
  const alice = createTransparencyMldsaCosigner({
    name: ALICE, secretKey: ALICE_PAIR.secretKey, now: () => NOW_MS,
  });
  assert.equal(alice.name, ALICE);
  assert.equal(alice.publicKey, ALICE_PAIR.publicKey);
  assert.equal(alice.keyId, transparencyMldsaKeyId(ALICE, ALICE_PAIR.publicKey));
  assert.ok(Object.isFrozen(alice));

  const note = signedNote(7);
  const line = alice.cosign(note);
  assert.ok(line.startsWith(`\u2014 ${ALICE} `));
  assert.ok(line.endsWith('\n'));
  const payload = Buffer.from(line.slice(`\u2014 ${ALICE} `.length, -1), 'base64');
  assert.equal(payload.length, 2432);
  assert.equal(payload.subarray(0, 4).toString('hex'), alice.keyId);
  assert.equal(payload.readBigUInt64BE(4), BigInt(NOW_SECONDS));
  const parsed = parseTransparencySignedNote(`${note}${line}`);
  assert.equal(parsed.signatures.length, 2);
  assert.equal(parsed.signatures[1]!.name, ALICE);
  assert.equal(parsed.signatures[1]!.keyId, alice.keyId);

  const verified = verifyTransparencyMldsaCosignatures(
    parsed, { [ALICE]: ALICE_PAIR.publicKey }, { now: () => NOW_MS },
  );
  assert.deepEqual(verified, [{ name: ALICE, keyId: alice.keyId, timestamp: NOW_SECONDS }]);
  assert.ok(Object.isFrozen(verified));
  assert.ok(Object.isFrozen(verified[0]));

  // The default clock accepts a past cosignature, and unknown witnesses are ignored.
  assert.deepEqual(
    verifyTransparencyMldsaCosignatures(parsed, { [ALICE]: ALICE_PAIR.publicKey }),
    [{ name: ALICE, keyId: alice.keyId, timestamp: NOW_SECONDS }],
  );
  assert.deepEqual(
    verifyTransparencyMldsaCosignatures(parsed, { [BOB]: BOB_PAIR.publicKey }, { now: () => NOW_MS }),
    [],
  );
  assert.deepEqual(verifyTransparencyMldsaCosignatures(parsed, {}, { now: () => NOW_MS }), []);
  assert.deepEqual(
    verifyTransparencyMldsaCosignatures(parsed, { [ALICE]: BOB_PAIR.publicKey }, { now: () => NOW_MS }),
    [],
  );

  // Cosignatures commit to the cosigner name, origin, size, and root, but not extensions.
  const bob = createTransparencyMldsaCosigner({
    name: BOB, secretKey: BOB_PAIR.secretKey, now: () => NOW_MS + 450,
  });
  const twoCosigners = `${note}${line}${bob.cosign(note)}`;
  const parsedTwo = parseTransparencySignedNote(twoCosigners);
  const verifiedTwo = verifyTransparencyMldsaCosignatures(
    parsedTwo,
    { [ALICE]: ALICE_PAIR.publicKey, [BOB]: BOB_PAIR.publicKey },
    { now: () => NOW_MS + 1000 },
  );
  assert.deepEqual(verifiedTwo, [
    { name: ALICE, keyId: alice.keyId, timestamp: NOW_SECONDS },
    { name: BOB, keyId: bob.keyId, timestamp: NOW_SECONDS },
  ]);

  const extended = signedNote(4, ROOT_HASH, ['extension-line']);
  const extendedCosignature = alice.cosign(extended);
  const parsedExtended = parseTransparencySignedNote(`${extended}${extendedCosignature}`);
  assert.equal(parsedExtended.checkpoint.extensions[0], 'extension-line');
  assert.equal(
    verifyTransparencyMldsaCosignatures(
      parsedExtended, { [ALICE]: ALICE_PAIR.publicKey }, { now: () => NOW_MS },
    ).length,
    1,
  );

  assert.throws(() => alice.cosign('not a note'), isCode(MALFORMED));
  assert.throws(() => alice.cosign(null), isCode(MALFORMED));

  const fractional = createTransparencyMldsaCosigner({
    name: CAROL, secretKey: CAROL_PAIR.secretKey, now: () => NOW_MS + 999,
  });
  const fractionalLine = fractional.cosign(note);
  const fractionalPayload = Buffer.from(
    fractionalLine.slice(`\u2014 ${CAROL} `.length, -1), 'base64',
  );
  assert.equal(fractionalPayload.readBigUInt64BE(4), BigInt(NOW_SECONDS));

  const badCosignerOptions: unknown[] = [
    null, 'cosigner', [], {},
    { name: ALICE },
    { secretKey: ALICE_PAIR.secretKey },
    { name: ALICE, secretKey: ALICE_PAIR.secretKey, extra: true },
    { name: 1, secretKey: ALICE_PAIR.secretKey },
    { name: '', secretKey: ALICE_PAIR.secretKey },
    { name: ALICE, secretKey: 1 },
    { name: ALICE, secretKey: 'zz' },
    { name: ALICE, secretKey: ALICE_PAIR.secretKey.slice(0, -2) },
    { name: ALICE, secretKey: ALICE_PAIR.secretKey.toUpperCase() },
    { name: ALICE, secretKey: ALICE_PAIR.secretKey, now: 1 },
  ];
  for (const options of badCosignerOptions) {
    assert.throws(
      () => createTransparencyMldsaCosigner(options), isCode(MALFORMED), String(options),
    );
  }

  const badClocks: Array<() => unknown> = [
    () => Number.NaN, () => Number.POSITIVE_INFINITY, () => -1,
    () => Number.MAX_SAFE_INTEGER + 1, () => '1000', () => null,
  ];
  for (const now of badClocks) {
    const broken = createTransparencyMldsaCosigner({
      name: ALICE, secretKey: ALICE_PAIR.secretKey, now: now as never,
    });
    assert.throws(() => broken.cosign(note), isCode(MALFORMED));
  }
});

test('rejects forged, malformed, and future-dated ML-DSA-44 cosignatures', () => {
  const alice = createTransparencyMldsaCosigner({
    name: ALICE, secretKey: ALICE_PAIR.secretKey, now: () => NOW_MS,
  });
  const note = signedNote(6);
  const valid = `${note}${alice.cosign(note)}`;
  const parsed = parseTransparencySignedNote(valid);
  const witnesses = { [ALICE]: ALICE_PAIR.publicKey };
  const options = { now: () => NOW_MS };

  assert.throws(
    () => verifyTransparencyMldsaCosignatures(parseTransparencySignedNote(tamperLine(valid, ALICE)), witnesses, options),
    isCode(FORGED),
  );

  const aliceKeyId = Buffer.from(alice.keyId, 'hex');
  const shortPayload = Buffer.concat([aliceKeyId, Buffer.alloc(8), Buffer.alloc(64)]);
  const shortNote = parseTransparencySignedNote(
    `${note}${cosignatureLine(ALICE, shortPayload)}`,
  );
  assert.throws(
    () => verifyTransparencyMldsaCosignatures(shortNote, witnesses, options),
    isCode(FORGED),
  );

  const hugeTimestamp = Buffer.alloc(8);
  hugeTimestamp.fill(0xff);
  const hugePayload = Buffer.concat([aliceKeyId, hugeTimestamp, Buffer.alloc(2420)]);
  const hugeNote = parseTransparencySignedNote(
    `${note}${cosignatureLine(ALICE, hugePayload)}`,
  );
  assert.throws(
    () => verifyTransparencyMldsaCosignatures(hugeNote, witnesses, options),
    isCode(FORGED),
  );

  const validLine = alice.cosign(note);
  const validPayload = Buffer.from(validLine.slice(`\u2014 ${ALICE} `.length, -1), 'base64');
  const wrongTimestampPayload = Buffer.from(validPayload);
  wrongTimestampPayload.writeBigUInt64BE(BigInt(NOW_SECONDS + 1), 4);
  const wrongTimestampNote = parseTransparencySignedNote(
    `${note}${cosignatureLine(ALICE, wrongTimestampPayload)}`,
  );
  assert.throws(
    () => verifyTransparencyMldsaCosignatures(wrongTimestampNote, witnesses, options),
    isCode(FORGED),
  );

  const changedRoot = replaceBodyLine(valid, 2, Buffer.from('cd'.repeat(32), 'hex').toString('base64'));
  assert.throws(
    () => verifyTransparencyMldsaCosignatures(parseTransparencySignedNote(changedRoot), witnesses, options),
    isCode(FORGED),
  );
  const changedSize = replaceBodyLine(valid, 1, '7');
  assert.throws(
    () => verifyTransparencyMldsaCosignatures(parseTransparencySignedNote(changedSize), witnesses, options),
    isCode(FORGED),
  );

  const future = createTransparencyMldsaCosigner({
    name: ALICE, secretKey: ALICE_PAIR.secretKey, now: () => (NOW_SECONDS + 1000) * 1000,
  });
  const futureNote = parseTransparencySignedNote(`${note}${future.cosign(note)}`);
  assert.throws(
    () => verifyTransparencyMldsaCosignatures(futureNote, witnesses, {
      now: () => NOW_MS, maxFutureSkewSeconds: 999,
    }),
    isCode(FORGED),
  );
  assert.deepEqual(
    verifyTransparencyMldsaCosignatures(futureNote, witnesses, {
      now: () => NOW_MS, maxFutureSkewSeconds: 1000,
    }),
    [{ name: ALICE, keyId: alice.keyId, timestamp: NOW_SECONDS + 1000 }],
  );
  assert.throws(
    () => verifyTransparencyMldsaCosignatures(futureNote, witnesses, {
      now: () => NOW_MS, maxFutureSkewSeconds: 0,
    }),
    isCode(FORGED),
  );

  const badWitnessMaps: unknown[] = [
    null, 'witnesses', [], { [ALICE]: 1 },
    { 'bad name': ALICE_PAIR.publicKey },
    { [ALICE]: ALICE_PAIR.publicKey.toUpperCase() },
    { [ALICE]: ALICE_PAIR.publicKey.slice(0, -2) },
  ];
  for (const badWitnesses of badWitnessMaps) {
    assert.throws(
      () => verifyTransparencyMldsaCosignatures(parsed, badWitnesses, options),
      isCode(MALFORMED),
      String(badWitnesses),
    );
  }

  const badOptions: unknown[] = [
    null, 'options', [],
    { now: () => NOW_MS, extra: true },
    { now: 1 },
    { maxFutureSkewSeconds: -1 },
    { maxFutureSkewSeconds: 1.5 },
    { maxFutureSkewSeconds: 86_401 },
    { maxFutureSkewSeconds: '300' },
  ];
  for (const badOptionsEntry of badOptions) {
    assert.throws(
      () => verifyTransparencyMldsaCosignatures(parsed, witnesses, badOptionsEntry as never),
      isCode(MALFORMED),
      String(badOptionsEntry),
    );
  }
  assert.throws(
    () => verifyTransparencyMldsaCosignatures(parsed, witnesses, { now: () => Number.NaN }),
    isCode(MALFORMED),
  );
  assert.throws(
    () => verifyTransparencyMldsaCosignatures(parsed, witnesses, { now: () => -1 }),
    isCode(MALFORMED),
  );
  assert.throws(
    () => verifyTransparencyMldsaCosignatures(parsed, witnesses, { now: () => Number.MAX_SAFE_INTEGER + 1 }),
    isCode(MALFORMED),
  );
});

test('cosigns and verifies ML-DSA-44 subtree cosignatures', () => {
  const alice = createTransparencyMldsaCosigner({
    name: ALICE, secretKey: ALICE_PAIR.secretKey, now: () => NOW_MS,
  });
  const request = { origin: LOG_ORIGIN, start: 8, end: 13, hash: ROOT_HASH };
  const signature = alice.cosignSubtree(request);
  assert.equal(Buffer.from(signature, 'base64').length, 2420);
  assert.equal(Buffer.from(signature, 'base64').toString('base64'), signature);
  const verified = verifyTransparencyMldsaSubtreeCosignature({
    name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, signature,
  });
  assert.deepEqual(verified, {
    name: ALICE,
    keyId: alice.keyId,
    origin: LOG_ORIGIN,
    start: 8,
    end: 13,
    hash: ROOT_HASH,
  });
  assert.ok(Object.isFrozen(verified));

  for (const [start, end] of [[0, 0], [0, 1], [2, 3], [4, 8], [8, 13]] as const) {
    const sig = alice.cosignSubtree({ origin: LOG_ORIGIN, start, end, hash: ROOT_HASH });
    assert.equal(
      verifyTransparencyMldsaSubtreeCosignature({
        name: ALICE, publicKey: ALICE_PAIR.publicKey, origin: LOG_ORIGIN, start, end,
        hash: ROOT_HASH, signature: sig,
      }).start,
      start,
    );
  }

  const tampered = Buffer.from(signature, 'base64');
  tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0x01;
  const badVerifications: unknown[] = [
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, signature: tampered.toString('base64') },
    { name: ALICE, publicKey: BOB_PAIR.publicKey, ...request, signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, origin: 'log.example/other', signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, start: 4, end: 8, signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, hash: 'cd'.repeat(32), signature },
  ];
  for (const bad of badVerifications) {
    assert.throws(() => verifyTransparencyMldsaSubtreeCosignature(bad), isCode(FORGED), String(bad));
  }

  const badTreeRequests: unknown[] = [
    null, 'tree', [], {},
    { origin: LOG_ORIGIN, start: 8, end: 13 },
    { origin: LOG_ORIGIN, start: 8, end: 13, hash: ROOT_HASH, extra: true },
    { origin: 1, start: 8, end: 13, hash: ROOT_HASH },
    { origin: LOG_ORIGIN, start: -1, end: 13, hash: ROOT_HASH },
    { origin: LOG_ORIGIN, start: 1.5, end: 13, hash: ROOT_HASH },
    { origin: LOG_ORIGIN, start: 13, end: 8, hash: ROOT_HASH },
    { origin: LOG_ORIGIN, start: 1, end: 3, hash: ROOT_HASH },
    { origin: LOG_ORIGIN, start: 8, end: 13, hash: 'AB'.repeat(32) },
    { origin: LOG_ORIGIN, start: 8, end: 13, hash: 1 },
  ];
  for (const badRequest of badTreeRequests) {
    assert.throws(() => alice.cosignSubtree(badRequest), isCode(MALFORMED), String(badRequest));
  }

  const malformedVerifications: unknown[] = [
    null, 'input', [], {},
    { publicKey: ALICE_PAIR.publicKey, ...request, signature },
    { name: ALICE, ...request, signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, signature, extra: true },
    { name: 1, publicKey: ALICE_PAIR.publicKey, ...request, signature },
    { name: ALICE, publicKey: 1, ...request, signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey.slice(0, -2), ...request, signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, origin: 'bad origin', signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, start: 1, end: 3, signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, start: -1, signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, end: 1.5, signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, hash: 'AB'.repeat(32), signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, hash: 1, signature },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, signature: 1 },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, signature: '' },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, signature: '***' },
    { name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request, signature: nonCanonicalBase64(signature) },
    {
      name: ALICE, publicKey: ALICE_PAIR.publicKey, ...request,
      signature: Buffer.alloc(2419).toString('base64'),
    },
  ];
  for (const badInput of malformedVerifications) {
    assert.throws(
      () => verifyTransparencyMldsaSubtreeCosignature(badInput), isCode(MALFORMED), String(badInput),
    );
  }
});
