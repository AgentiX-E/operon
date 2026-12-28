import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  TRANSPARENCY_POLICY_ERRORS, TRANSPARENCY_POLICY_LIMITS,
  encodeTransparencyVKey, parseTransparencyVKey,
  parseTransparencyPolicy, formatTransparencyPolicy,
  verifyTransparencyPolicyCheckpoint,
  transparencyNoteKeyId, createTransparencyNoteSigner, createTransparencyCosigner,
  createTransparencyMldsaKeyPair, encodeTransparencyMldsaVKey,
  createTransparencyMldsaCosigner, transparencyMldsaKeyId,
} from '../../dist/sandbox/index.js';
import type { TransparencyCosigner } from '../../dist/sandbox/index.js';

const MALFORMED = TRANSPARENCY_POLICY_ERRORS.MALFORMED;
const FORGED = TRANSPARENCY_POLICY_ERRORS.FORGED;
const UNKNOWN_LOG = TRANSPARENCY_POLICY_ERRORS.UNKNOWN_LOG;
const QUORUM = TRANSPARENCY_POLICY_ERRORS.QUORUM;

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const isCode = (code: string) => (error: unknown): boolean => codeOf(error) === code;

interface KeyPair {
  readonly privatePem: string;
  readonly publicPem: string;
}

function keyPair(): KeyPair {
  const pair = generateKeyPairSync('ed25519');
  return {
    privatePem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

const LOG_ORIGIN = 'operon.test.policy-log';
const OTHER_LOG = 'other.example/policy-log';
const W1 = 'witness-one';
const W2 = 'witness-two';
const W3 = 'witness-three';
const W4 = 'witness-four';
const LOG_KEY = keyPair();
const LOG_KEY_ROTATED = keyPair();
const LOG_OTHER = keyPair();
const WITNESS_KEY = { w1: keyPair(), w2: keyPair(), w3: keyPair(), w4: keyPair(), stranger: keyPair() };

const LOG_VKEY = encodeTransparencyVKey({ role: 'log', name: LOG_ORIGIN, publicKey: LOG_KEY.publicPem });
const LOG_ROTATED_VKEY = encodeTransparencyVKey({
  role: 'log', name: LOG_ORIGIN, publicKey: LOG_KEY_ROTATED.publicPem,
});
const LOG_OTHER_VKEY = encodeTransparencyVKey({
  role: 'log', name: OTHER_LOG, publicKey: LOG_OTHER.publicPem,
});
const W_VKEY = {
  w1: encodeTransparencyVKey({ role: 'witness', name: 'witness.example/w1', publicKey: WITNESS_KEY.w1.publicPem }),
  w2: encodeTransparencyVKey({ role: 'witness', name: 'witness.example/w2', publicKey: WITNESS_KEY.w2.publicPem }),
  w3: encodeTransparencyVKey({ role: 'witness', name: 'witness.example/w3', publicKey: WITNESS_KEY.w3.publicPem }),
  w4: encodeTransparencyVKey({ role: 'witness', name: 'witness.example/w4', publicKey: WITNESS_KEY.w4.publicPem }),
};

const NOTE_SIGNER = createTransparencyNoteSigner({
  origin: LOG_ORIGIN, privateKey: LOG_KEY.privatePem,
});

const PQ_PAIR = createTransparencyMldsaKeyPair(new Uint8Array(32).fill(0x5a));
const PQ_WITNESS = 'witness.example/pq';
const PQ_VKEY = encodeTransparencyMldsaVKey({ name: PQ_WITNESS, publicKey: PQ_PAIR.publicKey });

function signedNote(treeSize = 3, rootHash = 'ab'.repeat(32)): string {
  return NOTE_SIGNER.signCheckpoint({ treeSize, rootHash });
}

function cosignAt(
  witnessKey: KeyPair, name: string, seconds: number,
): TransparencyCosigner {
  return createTransparencyCosigner({
    name, privateKey: witnessKey.privatePem, now: () => seconds * 1000,
  });
}

function withCosignatures(
  note: string, ...cosigners: Array<{ cosign(note: string): string }>
): string {
  return note + cosigners.map((cosigner) => cosigner.cosign(note)).join('');
}

function tamperSignature(note: string, name: string): string {
  const lines = note.slice(0, -1).split('\n');
  const index = lines.findIndex((line) => line.startsWith(`\u2014 ${name} `));
  assert.notEqual(index, -1, `signature for ${name} exists`);
  const line = lines[index]!;
  const prefix = `\u2014 ${name} `;
  const payload = Buffer.from(line.slice(prefix.length), 'base64');
  payload[payload.length - 1] = payload[payload.length - 1]! ^ 0x01;
  lines[index] = `${prefix}${payload.toString('base64')}`;
  return `${lines.join('\n')}\n`;
}

const MAIN_POLICY_TEXT = [
  '# operon policy fixture',
  `log ${LOG_VKEY} https://log.example/`,
  `\tlog ${LOG_OTHER_VKEY}`,
  '',
  `witness ${W1} ${W_VKEY.w1}`,
  `witness ${W2} ${W_VKEY.w2} https://w2.example/`,
  `witness ${W3} ${W_VKEY.w3}`,
  `witness ${W4} ${W_VKEY.w4}`,
  `group X 2 ${W1} ${W2} ${W3}`,
  `group Y any ${W3} ${W4}`,
  `group XY all X Y`,
  `group both all XY X`,
  `quorum both`,
  '',
].join('\n');

test('encodes and parses C2SP Ed25519 verifier keys strictly', () => {
  const encoded = LOG_VKEY;
  const firstPlus = encoded.indexOf('+');
  const secondPlus = encoded.indexOf('+', firstPlus + 1);
  const namePart = encoded.slice(0, firstPlus);
  const keyIdPart = encoded.slice(firstPlus + 1, secondPlus);
  const materialPart = encoded.slice(secondPlus + 1);
  assert.equal(namePart, LOG_ORIGIN);
  assert.equal(keyIdPart, transparencyNoteKeyId('log', LOG_ORIGIN, LOG_KEY.publicPem));
  assert.equal(Buffer.from(materialPart, 'base64').length, 33);
  assert.equal(Buffer.from(materialPart, 'base64')[0], 0x01);

  const parsedLog = parseTransparencyVKey(encoded);
  assert.equal(parsedLog.role, 'log');
  assert.equal(parsedLog.name, LOG_ORIGIN);
  assert.equal(parsedLog.keyId, keyIdPart);
  assert.equal(parsedLog.text, encoded);
  assert.match(parsedLog.publicKey, /BEGIN PUBLIC KEY/);
  assert.equal(parsedLog.rawPublicKey.length, 64);
  assert.deepEqual(parseTransparencyVKey(encoded, 'log'), parsedLog);

  const parsedWitness = parseTransparencyVKey(W_VKEY.w1, 'witness');
  assert.equal(parsedWitness.role, 'witness');
  assert.equal(parsedWitness.keyId, transparencyNoteKeyId('cosigner', 'witness.example/w1', WITNESS_KEY.w1.publicPem));
  const wFirst = W_VKEY.w1.indexOf('+');
  const wSecond = W_VKEY.w1.indexOf('+', wFirst + 1);
  assert.equal(Buffer.from(W_VKEY.w1.slice(wSecond + 1), 'base64')[0], 0x04);

  assert.throws(() => parseTransparencyVKey(W_VKEY.w1, 'log'), isCode(MALFORMED));
  assert.throws(() => parseTransparencyVKey(LOG_VKEY, 'witness'), isCode(MALFORMED));
  assert.throws(() => parseTransparencyVKey(LOG_VKEY, 'other' as never), isCode(MALFORMED));

  const rawKey = Buffer.from(parseTransparencyVKey(LOG_VKEY).rawPublicKey, 'hex');
  const badType = (type: number): string => {
    const materialBytes = Buffer.concat([Buffer.from([type]), rawKey]);
    return `x.example+00000000+${materialBytes.toString('base64')}`;
  };

  for (const invalid of [null, '', 'no-separators', 'only+one', `+${keyIdPart}+${materialPart}`,
    `bad name+${keyIdPart}+${materialPart}`, `${LOG_ORIGIN}+ABCDEF12+${materialPart}`,
    `${LOG_ORIGIN}+123+${materialPart}`, `${LOG_ORIGIN}+${keyIdPart}+***`,
    `${LOG_ORIGIN}+${keyIdPart}+`, `${LOG_ORIGIN}+${keyIdPart}+AAAA`,
    badType(0x02), badType(0x00), badType(0xff),
    `${LOG_ORIGIN}+00000000+${materialPart}`,
    `${LOG_ORIGIN}+${keyIdPart}+AA==`]) {
    assert.throws(() => parseTransparencyVKey(invalid), isCode(MALFORMED), String(invalid));
  }

  assert.throws(() => encodeTransparencyVKey(null as never), isCode(MALFORMED));
  assert.throws(() => encodeTransparencyVKey({ role: 'log', name: LOG_ORIGIN } as never), isCode(MALFORMED));
  assert.throws(() => encodeTransparencyVKey({
    role: 'log', name: LOG_ORIGIN, publicKey: LOG_KEY.publicPem, extra: 1,
  } as never), isCode(MALFORMED));
  assert.throws(() => encodeTransparencyVKey({
    role: 'server' as never, name: LOG_ORIGIN, publicKey: LOG_KEY.publicPem,
  }), isCode(MALFORMED));
  assert.throws(() => encodeTransparencyVKey({
    role: 'log', name: 'bad name', publicKey: LOG_KEY.publicPem,
  }), isCode(MALFORMED));
  assert.throws(() => encodeTransparencyVKey({
    role: 'log', name: LOG_ORIGIN, publicKey: 'not a key',
  }), isCode(MALFORMED));
  const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  assert.throws(() => encodeTransparencyVKey({
    role: 'log', name: LOG_ORIGIN,
    publicKey: ec.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }), isCode(MALFORMED));
  assert.throws(() => encodeTransparencyVKey({
    role: 'log', name: LOG_ORIGIN, publicKey: '',
  }), isCode(MALFORMED));
  assert.throws(() => encodeTransparencyVKey({
    role: 'log', name: '', publicKey: LOG_KEY.publicPem,
  }), isCode(MALFORMED));
  assert.throws(() => encodeTransparencyVKey({
    role: 'log', name: 5 as never, publicKey: LOG_KEY.publicPem,
  }), isCode(MALFORMED));
  assert.throws(() => encodeTransparencyVKey({
    role: 'log', name: 'n'.repeat(256), publicKey: LOG_KEY.publicPem,
  }), isCode(MALFORMED));
});

test('parses C2SP tlog-policy files with comments, URLs, groups and quorum', () => {
  const policy = parseTransparencyPolicy(MAIN_POLICY_TEXT);
  assert.equal(policy.schemaVersion, 1);
  assert.equal(Object.isFrozen(policy), true);
  assert.equal(Object.isFrozen(policy.logs), true);
  assert.equal(Object.isFrozen(policy.witnesses), true);
  assert.equal(Object.isFrozen(policy.groups), true);
  assert.equal(policy.logs.length, 2);
  assert.equal(policy.logs[0]!.url, 'https://log.example/');
  assert.equal(policy.logs[1]!.url, null);
  assert.equal(policy.witnesses.length, 4);
  assert.equal(policy.witnesses[1]!.url, 'https://w2.example/');
  assert.equal(policy.groups.length, 4);
  assert.deepEqual(policy.groups.map((group) => group.mode), ['threshold', 'any', 'all', 'all']);
  assert.deepEqual(policy.groups.map((group) => group.threshold), [2, 1, 2, 2]);
  assert.equal(policy.quorum, 'both');

  const formatted = formatTransparencyPolicy(policy);
  assert.deepEqual(parseTransparencyPolicy(formatted), policy);

  const unicode = parseTransparencyPolicy([
    '# 中文注释 allows high-bit octets',
    `witness w-\u00e9 ${W_VKEY.w1}`,
    'group g any w-\u00e9',
    'quorum g',
    '',
  ].join('\n'));
  assert.equal(unicode.witnesses[0]!.name, 'w-\u00e9');
  assert.equal(unicode.quorum, 'g');

  const none = parseTransparencyPolicy('  # comment\n\t\nquorum  none \t\n');
  assert.equal(none.quorum, 'none');
  assert.equal(none.logs.length, 0);
  assert.equal(formatTransparencyPolicy(none), 'quorum none\n');

  const afterQuorum = parseTransparencyPolicy([
    `log ${LOG_VKEY}`, 'quorum none', `witness ${W1} ${W_VKEY.w1}`,
  ].join('\n'));
  assert.equal(afterQuorum.witnesses.length, 1);
});

test('formats policies canonically and rejects invalid policy documents', () => {
  const policy = parseTransparencyPolicy(MAIN_POLICY_TEXT);
  const formatted = formatTransparencyPolicy(policy);
  assert.ok(formatted.endsWith('quorum both\n'));
  assert.ok(formatted.indexOf('witness') < formatted.indexOf('group'));

  assert.throws(() => formatTransparencyPolicy(null), isCode(MALFORMED));
  assert.throws(() => formatTransparencyPolicy({ ...policy, schemaVersion: 2 }), isCode(MALFORMED));
  assert.throws(() => formatTransparencyPolicy({ schemaVersion: 1 }), isCode(MALFORMED));
  assert.throws(() => formatTransparencyPolicy({
    schemaVersion: 1, logs: [], witnesses: [], groups: [], quorum: 1,
  }), isCode(MALFORMED));
  assert.throws(() => formatTransparencyPolicy({
    schemaVersion: 1, logs: 'nope', witnesses: [], groups: [], quorum: 'none',
  }), isCode(MALFORMED));
});

test('rejects malformed policy files', () => {
  assert.throws(() => parseTransparencyPolicy(null), isCode(MALFORMED));
  assert.throws(() => parseTransparencyPolicy(''), isCode(MALFORMED));
  assert.throws(() => parseTransparencyPolicy(' '.repeat(10)), isCode(MALFORMED));
  assert.throws(() => parseTransparencyPolicy('#'.repeat(TRANSPARENCY_POLICY_LIMITS.maxBytes + 1)), isCode(MALFORMED));
  assert.throws(() => parseTransparencyPolicy(`# ok\r\nquorum none`), isCode(MALFORMED));
  assert.throws(() => parseTransparencyPolicy('# a\u0000b\nquorum none'), isCode(MALFORMED));
  assert.throws(() => parseTransparencyPolicy('# a\u007fb\nquorum none'), isCode(MALFORMED));
  assert.throws(() => parseTransparencyPolicy('# \ud800\nquorum none'), isCode(MALFORMED));
  assert.throws(() => parseTransparencyPolicy('# \udc00\nquorum none'), isCode(MALFORMED));
  assert.throws(() => parseTransparencyPolicy(`# ${'x'.repeat(9_000)}\nquorum none`), isCode(MALFORMED));

  const invalid: Array<[string, string]> = [
    ['unknown directive', 'frobnicate yes'],
    ['log arity low', 'log'],
    ['log arity high', `log ${LOG_VKEY} https://log.example/ extra`],
    ['witness arity low', 'witness w1'],
    ['witness arity high', `witness w1 ${W_VKEY.w1} https://w.example/ extra`],
    ['group arity low', `witness w1 ${W_VKEY.w1}\ngroup g all`],
    ['quorum arity low', 'quorum'],
    ['quorum arity high', 'quorum none extra'],
    ['missing quorum', `log ${LOG_VKEY}`],
    ['duplicate quorum', 'quorum none\nquorum none'],
    ['unknown quorum', 'quorum w1'],
    ['future quorum', `quorum w1\nwitness w1 ${W_VKEY.w1}`],
    ['duplicate log key', `log ${LOG_VKEY}\nlog ${vkeyWithName('log', 'other.example/log', LOG_KEY)}\nquorum none`],
    ['duplicate witness key', `witness a ${W_VKEY.w1}\nwitness b ${vkeyWithName('witness', 'witness.example/other', WITNESS_KEY.w1)}\nquorum none`],
    ['witness named none', `witness none ${W_VKEY.w1}\nquorum none`],
    ['group named none', `witness w1 ${W_VKEY.w1}\ngroup none any w1\nquorum none`],
    ['witness using log vkey', `witness w1 ${LOG_VKEY}\nquorum none`],
    ['log using witness vkey', `log ${W_VKEY.w1}\nquorum none`],
    ['duplicate witness name', `witness w1 ${W_VKEY.w1}\nwitness w1 ${W_VKEY.w2}\nquorum none`],
    ['group collides with witness', `witness w1 ${W_VKEY.w1}\ngroup w1 any w1\nquorum none`],
    ['witness collides with group', `witness w1 ${W_VKEY.w1}\ngroup g any w1\nwitness g ${W_VKEY.w2}\nquorum none`],
    ['group member undefined', `witness w1 ${W_VKEY.w1}\ngroup g any w1 w2\nquorum none`],
    ['group member none', `witness w1 ${W_VKEY.w1}\ngroup g any w1 none\nquorum none`],
    ['group duplicate member', `witness w1 ${W_VKEY.w1}\ngroup g any w1 w1\nquorum none`],
    ['group forward member', `witness w1 ${W_VKEY.w1}\ngroup g any w1 w2\nwitness w2 ${W_VKEY.w2}\nquorum none`],
    ['group unknown rule', `witness w1 ${W_VKEY.w1}\ngroup g some w1\nquorum none`],
    ['group zero threshold', `witness w1 ${W_VKEY.w1}\ngroup g 0 w1\nquorum none`],
    ['group leading zero', `witness w1 ${W_VKEY.w1}\ngroup g 01 w1\nquorum none`],
    ['group threshold above members', `witness w1 ${W_VKEY.w1}\ngroup g 2 w1\nquorum none`],
    ['group threshold overflow', `witness w1 ${W_VKEY.w1}\ngroup g 99999999999999999999 w1\nquorum none`],
  ];
  for (const [label, text] of invalid) {
    assert.throws(() => parseTransparencyPolicy(text), isCode(MALFORMED), label);
  }

  const validNumeric = parseTransparencyPolicy([
    `witness w1 ${W_VKEY.w1}`,
    `witness w2 ${W_VKEY.w2}`,
    'group g 2 w1 w2',
    'quorum g',
  ].join('\n'));
  assert.equal(validNumeric.groups[0]!.mode, 'threshold');
  assert.equal(validNumeric.groups[0]!.threshold, 2);
});

function vkeyWithName(role: 'log' | 'witness', name: string, key: KeyPair): string {
  return encodeTransparencyVKey({ role, name, publicKey: key.publicPem });
}

const MANY_KEYS: readonly KeyPair[] = Array.from(
  { length: TRANSPARENCY_POLICY_LIMITS.maxLogs + 1 }, () => keyPair(),
);

test('enforces policy complexity limits', () => {
  const logLines = MANY_KEYS.map((key, index) =>
    `log ${vkeyWithName('log', `log-${index}.example`, key)}`).join('\n');
  assert.throws(() => parseTransparencyPolicy(`${logLines}\nquorum none`), isCode(MALFORMED));

  const witnessKey = MANY_KEYS[0]!;
  const witnessLines = MANY_KEYS.map((key, index) =>
    `witness w${index} ${vkeyWithName('witness', `w-${index}.example`, key)}`).join('\n');
  assert.throws(() => parseTransparencyPolicy(`${witnessLines}\nquorum none`), isCode(MALFORMED));

  const firstWitness = `witness w0 ${vkeyWithName('witness', 'w-0.example', witnessKey)}`;
  const groups = Array.from(
    { length: TRANSPARENCY_POLICY_LIMITS.maxGroups + 1 },
    (_, index) => `group g${index} any w0`,
  ).join('\n');
  assert.throws(
    () => parseTransparencyPolicy(`${firstWitness}\n${groups}\nquorum none`),
    isCode(MALFORMED),
  );

  const maxWitnesses = TRANSPARENCY_POLICY_LIMITS.maxWitnesses;
  const witnessNames = Array.from({ length: maxWitnesses }, (_, index) => `w${index}`);
  const cappedWitnesses = witnessNames.map((name, index) =>
    `witness ${name} ${vkeyWithName('witness', `wc-${index}.example`, MANY_KEYS[index]!)}`).join('\n');
  const maxMembers = TRANSPARENCY_POLICY_LIMITS.maxGroupMembers;
  const tooManyMembers = [
    ...witnessNames,
    ...Array.from({ length: maxMembers - maxWitnesses + 1 }, (_, index) => `g${index}`),
  ].join(' ');
  assert.throws(() => parseTransparencyPolicy([
    cappedWitnesses,
    'group g0 any w0',
    ...Array.from({ length: maxMembers - maxWitnesses }, (_, index) => `group g${index + 1} any w0`),
    `group overflow all ${tooManyMembers}`,
    'quorum none',
  ].join('\n')), isCode(MALFORMED));
});

test('verifies log signatures and quorum expressions over real Ed25519 checkpoints', () => {
  const policy = parseTransparencyPolicy(MAIN_POLICY_TEXT);
  const baseSeconds = 1_800_000_000;
  const now = () => baseSeconds * 1000;
  const note = signedNote();
  const c1 = cosignAt(WITNESS_KEY.w1, 'witness.example/w1', baseSeconds);
  const c2 = cosignAt(WITNESS_KEY.w2, 'witness.example/w2', baseSeconds + 1);
  const c4 = cosignAt(WITNESS_KEY.w4, 'witness.example/w4', baseSeconds + 2);
  const stranger = cosignAt(WITNESS_KEY.stranger, 'stranger.example/w9', baseSeconds);
  const cosigned = withCosignatures(note, c1, c2, c4, stranger);

  const verified = verifyTransparencyPolicyCheckpoint(cosigned, policy, { now });
  assert.equal(verified.checkpoint.origin, LOG_ORIGIN);
  assert.equal(verified.checkpoint.treeSize, 3);
  assert.equal(verified.logOrigin, LOG_ORIGIN);
  assert.equal(verified.logSignerKeyIds.length, 1);
  assert.equal(verified.quorum, 'both');
  assert.deepEqual(
    verified.cosigners.map((entry) => [entry.name, entry.keyName, entry.timestamp]),
    [
      [W1, 'witness.example/w1', baseSeconds],
      [W2, 'witness.example/w2', baseSeconds + 1],
      [W4, 'witness.example/w4', baseSeconds + 2],
    ],
  );
  assert.equal(Object.isFrozen(verified), true);
  assert.equal(Object.isFrozen(verified.cosigners), true);

  const xOnly = withCosignatures(note, c1, c2);
  assert.throws(() => verifyTransparencyPolicyCheckpoint(xOnly, policy, { now }), isCode(QUORUM));

  const w1W4 = withCosignatures(note, c1, c4);
  assert.throws(() => verifyTransparencyPolicyCheckpoint(w1W4, policy, { now }), isCode(QUORUM));

  const w3 = cosignAt(WITNESS_KEY.w3, 'witness.example/w3', baseSeconds);
  const withW3 = withCosignatures(note, c1, c2, w3);
  assert.equal(verifyTransparencyPolicyCheckpoint(withW3, policy, { now }).cosigners.length, 3);

  // quorum none accepts no cosignatures and unknown cosignatures.
  const nonePolicy = parseTransparencyPolicy(`log ${LOG_VKEY}\nwitness ${W1} ${W_VKEY.w1}\nquorum none`);
  assert.equal(verifyTransparencyPolicyCheckpoint(note, nonePolicy, { now }).cosigners.length, 0);
  assert.equal(
    verifyTransparencyPolicyCheckpoint(withCosignatures(note, stranger), nonePolicy, { now }).cosigners.length,
    0,
  );

  // Direct witness quorum.
  const directPolicy = parseTransparencyPolicy([
    `log ${LOG_VKEY}`, `witness ${W1} ${W_VKEY.w1}`, `witness ${W2} ${W_VKEY.w2}`, `quorum ${W2}`,
  ].join('\n'));
  assert.equal(verifyTransparencyPolicyCheckpoint(withCosignatures(note, c2), directPolicy, { now }).cosigners.length, 1);
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(withCosignatures(note, c1), directPolicy, { now }),
    isCode(QUORUM),
  );

  // Multiple keys for one origin (rotation): the note signed by the second key verifies.
  const rotatedSigner = createTransparencyNoteSigner({
    origin: LOG_ORIGIN, privateKey: LOG_KEY_ROTATED.privatePem,
  });
  const rotatedPolicy = parseTransparencyPolicy([
    `log ${LOG_VKEY}`, `log ${LOG_ROTATED_VKEY}`, `witness ${W1} ${W_VKEY.w1}`, `quorum ${W1}`,
  ].join('\n'));
  const rotatedNote = withCosignatures(
    rotatedSigner.signCheckpoint({ treeSize: 1, rootHash: 'cd'.repeat(32) }),
    c1,
  );
  const rotated = verifyTransparencyPolicyCheckpoint(rotatedNote, rotatedPolicy, { now });
  assert.deepEqual(rotated.logSignerKeyIds, [
    transparencyNoteKeyId('log', LOG_ORIGIN, LOG_KEY_ROTATED.publicPem),
  ]);

  // Defaults (no options) exercise Date.now and the default future-skew bound.
  const realtimeCosigner = createTransparencyCosigner({
    name: 'witness.example/w2', privateKey: WITNESS_KEY.w2.privatePem,
  });
  const realtimeNote = withCosignatures(note, realtimeCosigner);
  assert.equal(verifyTransparencyPolicyCheckpoint(realtimeNote, directPolicy).cosigners.length, 1);
});

test('rejects unknown logs, forged signatures, invalid cosignatures, and bad options', () => {
  const policy = parseTransparencyPolicy(MAIN_POLICY_TEXT);
  const baseSeconds = 1_800_000_000;
  const now = () => baseSeconds * 1000;
  const note = signedNote();

  const otherSigner = createTransparencyNoteSigner({
    origin: 'unknown.example/policy-log', privateKey: LOG_OTHER.privatePem,
  });
  const otherNote = otherSigner.signCheckpoint({ treeSize: 1, rootHash: 'ef'.repeat(32) });
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(withCosignatures(otherNote, cosignAt(WITNESS_KEY.w1, 'witness.example/w1', baseSeconds)), policy, { now }),
    isCode(UNKNOWN_LOG),
  );

  const wrongKeySigner = createTransparencyNoteSigner({
    origin: LOG_ORIGIN, privateKey: LOG_OTHER.privatePem,
  });
  const wrongKeyNote = wrongKeySigner.signCheckpoint({ treeSize: 1, rootHash: 'ef'.repeat(32) });
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(withCosignatures(wrongKeyNote, cosignAt(WITNESS_KEY.w1, 'witness.example/w1', baseSeconds)), policy, { now }),
    isCode(FORGED),
  );

  const logCosigned = withCosignatures(
    note,
    cosignAt(WITNESS_KEY.w1, 'witness.example/w1', baseSeconds),
    cosignAt(WITNESS_KEY.w2, 'witness.example/w2', baseSeconds),
    cosignAt(WITNESS_KEY.w4, 'witness.example/w4', baseSeconds),
  );
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(tamperSignature(logCosigned, LOG_ORIGIN), policy, { now }),
    isCode(FORGED),
  );
  const tamperedWitness = tamperSignature(logCosigned, 'witness.example/w1');
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(tamperedWitness, policy, { now }),
    isCode(FORGED),
  );

  const futureNote = withCosignatures(
    note,
    cosignAt(WITNESS_KEY.w1, 'witness.example/w1', baseSeconds + 301),
    cosignAt(WITNESS_KEY.w2, 'witness.example/w2', baseSeconds),
    cosignAt(WITNESS_KEY.w4, 'witness.example/w4', baseSeconds),
  );
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(futureNote, policy, { now }),
    isCode(FORGED),
  );
  assert.equal(
    verifyTransparencyPolicyCheckpoint(futureNote, policy, {
      now, maxFutureSkewSeconds: 400,
    }).cosigners.length,
    3,
  );

  const directPolicy = parseTransparencyPolicy([
    `log ${LOG_VKEY}`, `witness ${W1} ${W_VKEY.w1}`, `quorum ${W1}`,
  ].join('\n'));
  const validNote = withCosignatures(note, cosignAt(WITNESS_KEY.w1, 'witness.example/w1', baseSeconds));

  assert.throws(() => verifyTransparencyPolicyCheckpoint(validNote, policy, null as never), isCode(MALFORMED));
  assert.throws(() => verifyTransparencyPolicyCheckpoint(validNote, policy, 'x' as never), isCode(MALFORMED));
  assert.throws(() => verifyTransparencyPolicyCheckpoint(validNote, policy, {
    now, extra: true,
  } as never), isCode(MALFORMED));
  assert.throws(() => verifyTransparencyPolicyCheckpoint(validNote, policy, {
    now: 5 as never,
  }), isCode(MALFORMED));
  for (const badSkew of [-1, 1.5, '300', 86_401]) {
    assert.throws(() => verifyTransparencyPolicyCheckpoint(validNote, policy, {
      now, maxFutureSkewSeconds: badSkew as never,
    }), isCode(MALFORMED), String(badSkew));
  }
  assert.throws(() => verifyTransparencyPolicyCheckpoint(validNote, null, { now }), isCode(MALFORMED));
  assert.throws(() => verifyTransparencyPolicyCheckpoint(validNote, { schemaVersion: 1 }, { now }), isCode(MALFORMED));
  assert.throws(() => verifyTransparencyPolicyCheckpoint('not a note', directPolicy, { now }), isCode('E_EGRESS_BAD_REQUEST'));

  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(validNote, directPolicy, { now: () => Number.NaN }),
    isCode(MALFORMED),
  );
});


test('accepts C2SP ML-DSA-44 witness and log keys in policies and verifies their signatures', () => {
  const policyText = [
    `log ${LOG_VKEY}`,
    `witness ${W1} ${W_VKEY.w1}`,
    `witness pq ${PQ_VKEY}`,
    `group both2 all ${W1} pq`,
    'quorum both2',
    '',
  ].join('\n');
  const policy = parseTransparencyPolicy(policyText);
  const pq = policy.witnesses.find((entry) => entry.name === 'pq')!;
  assert.equal(pq.key.keyType, 'ml-dsa-44');
  assert.equal(pq.key.role, 'witness');
  assert.equal(pq.key.name, PQ_WITNESS);
  assert.equal(pq.key.keyId, transparencyMldsaKeyId(PQ_WITNESS, PQ_PAIR.publicKey));
  assert.equal(pq.key.rawPublicKey, PQ_PAIR.publicKey);
  assert.equal(pq.key.publicKey, PQ_PAIR.publicKey);
  assert.equal(pq.key.text, PQ_VKEY);
  const formatted = formatTransparencyPolicy(policy);
  assert.equal(formatted, policyText);
  assert.deepEqual(parseTransparencyPolicy(formatted), policy);

  const parsedVkey = parseTransparencyVKey(PQ_VKEY);
  assert.equal(parsedVkey.keyType, 'ml-dsa-44');
  assert.equal(parsedVkey.role, 'witness');
  assert.equal(parsedVkey.keyId, pq.key.keyId);
  const parsedLogVkey = parseTransparencyVKey(PQ_VKEY, 'log');
  assert.equal(parsedLogVkey.keyType, 'ml-dsa-44');
  assert.equal(parsedLogVkey.role, 'log');
  assert.equal(parsedLogVkey.keyId, pq.key.keyId);
  assert.equal(parsedLogVkey.publicKey, PQ_PAIR.publicKey);
  assert.equal(parseTransparencyVKey(PQ_VKEY, 'witness').role, 'witness');
  const logPolicy = parseTransparencyPolicy(`log ${PQ_VKEY}\nquorum none\n`);
  assert.equal(logPolicy.logs.length, 1);
  assert.equal(logPolicy.logs[0]!.key.role, 'log');
  assert.equal(logPolicy.logs[0]!.key.keyType, 'ml-dsa-44');
  assert.equal(logPolicy.logs[0]!.key.keyId, pq.key.keyId);
  const shortEd25519 = `x.example+00000000+${Buffer.concat([Buffer.from([0x01]), Buffer.alloc(31)]).toString('base64')}`;
  const shortPq = `x.example+00000000+${Buffer.concat([Buffer.from([0x06]), Buffer.alloc(1311)]).toString('base64')}`;
  assert.throws(() => parseTransparencyVKey(shortEd25519), isCode(MALFORMED));
  assert.throws(() => parseTransparencyVKey(shortPq), isCode(MALFORMED));

  const now = 1_700_000_000;
  const pqCosigner = createTransparencyMldsaCosigner({
    name: PQ_WITNESS, secretKey: PQ_PAIR.secretKey, now: () => now * 1000,
  });
  const w1Cosigner = cosignAt(WITNESS_KEY.w1, 'witness.example/w1', now);
  const note = signedNote(9, 'cd'.repeat(32));
  const options = { now: () => now * 1000 };

  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(
      withCosignatures(note, pqCosigner), policy, options,
    ),
    isCode(QUORUM),
  );
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(
      withCosignatures(note, w1Cosigner), policy, options,
    ),
    isCode(QUORUM),
  );
  const verified = verifyTransparencyPolicyCheckpoint(
    withCosignatures(note, w1Cosigner, pqCosigner), policy, options,
  );
  assert.equal(verified.logOrigin, LOG_ORIGIN);
  assert.deepEqual(verified.cosigners, [
    { name: W1, keyName: 'witness.example/w1', keyId: W_VKEY.w1.split('+')[1], timestamp: now },
    { name: 'pq', keyName: PQ_WITNESS, keyId: pq.key.keyId, timestamp: now },
  ]);
  assert.equal(verified.quorum, 'both2');
  assert.deepEqual(
    verifyTransparencyPolicyCheckpoint(
      withCosignatures(note, pqCosigner),
      parseTransparencyPolicy(`log ${LOG_VKEY}\nwitness pq ${PQ_VKEY}\nquorum pq\n`),
      options,
    ).cosigners,
    [{ name: 'pq', keyName: PQ_WITNESS, keyId: pq.key.keyId, timestamp: now }],
  );
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(
      tamperSignature(withCosignatures(note, w1Cosigner, pqCosigner), PQ_WITNESS),
      policy, options,
    ),
    isCode(FORGED),
  );
  const futurePq = createTransparencyMldsaCosigner({
    name: PQ_WITNESS, secretKey: PQ_PAIR.secretKey, now: () => (now + 1000) * 1000,
  });
  assert.throws(
    () => verifyTransparencyPolicyCheckpoint(
      withCosignatures(note, w1Cosigner, futurePq), policy, options,
    ),
    isCode(FORGED),
  );
});
