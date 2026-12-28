import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  TRANSPARENCY_PROOF_ERRORS, TRANSPARENCY_PROOF_LIMITS, TRANSPARENCY_PROOF_SCHEMA,
  TRANSPARENCY_POLICY_ERRORS,
  encodeTransparencyVKey, parseTransparencyPolicy,
  createTransparencyLog, createTransparencySigner, createTransparencyNoteSigner,
  createTransparencyCosigner,
  encodeTransparencyProof, parseTransparencyProof, verifyTransparencyProof,
} from '../../dist/sandbox/index.js';
import type { ConsensusDecisionLog, TransparencyCosigner } from '../../dist/sandbox/index.js';

const MALFORMED = TRANSPARENCY_PROOF_ERRORS.MALFORMED;
const MISMATCH = TRANSPARENCY_PROOF_ERRORS.MISMATCH;
const FORGED = TRANSPARENCY_POLICY_ERRORS.FORGED;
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

const LOG_ORIGIN = 'operon.test.proof-log';
const LOG_KEY = keyPair();
const WITNESS_KEYS = { w1: keyPair(), w2: keyPair(), w3: keyPair() };
const WITNESS_NAMES = {
  w1: 'witness.example/p1', w2: 'witness.example/p2', w3: 'witness.example/p3',
};

const LOG_VKEY = encodeTransparencyVKey({
  role: 'log', name: LOG_ORIGIN, publicKey: LOG_KEY.publicPem,
});
const W_VKEYS = {
  w1: encodeTransparencyVKey({
    role: 'witness', name: WITNESS_NAMES.w1, publicKey: WITNESS_KEYS.w1.publicPem,
  }),
  w2: encodeTransparencyVKey({
    role: 'witness', name: WITNESS_NAMES.w2, publicKey: WITNESS_KEYS.w2.publicPem,
  }),
  w3: encodeTransparencyVKey({
    role: 'witness', name: WITNESS_NAMES.w3, publicKey: WITNESS_KEYS.w3.publicPem,
  }),
};
const POLICY = parseTransparencyPolicy([
  `log ${LOG_VKEY}`,
  `witness w1 ${W_VKEYS.w1}`,
  `witness w2 ${W_VKEYS.w2}`,
  `witness w3 ${W_VKEYS.w3}`,
  'group q 2 w1 w2 w3',
  'quorum q',
].join('\n'));

const NOTE_SIGNER = createTransparencyNoteSigner({
  origin: LOG_ORIGIN, privateKey: LOG_KEY.privatePem,
});
const JSON_SIGNER = createTransparencySigner({
  logId: LOG_ORIGIN, keyId: 'proof-key-1', privateKey: LOG_KEY.privatePem,
});
const BASE_SECONDS = 1_800_000_000;
const NOW = () => BASE_SECONDS * 1000;

function memoryState(): ConsensusDecisionLog {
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

async function logWith(count: number): Promise<ReturnType<typeof createTransparencyLog>> {
  const log = createTransparencyLog({ log: memoryState(), signer: JSON_SIGNER, key: 'proof.log' });
  for (let index = 0; index < count; index += 1) {
    await log.append({ kind: 'audit.proof', payload: { n: index } });
  }
  return log;
}

function cosignAt(key: KeyPair, name: string, seconds: number): TransparencyCosigner {
  return createTransparencyCosigner({
    name, privateKey: key.privatePem, now: () => seconds * 1000,
  });
}

function withCosignatures(note: string, ...cosigners: TransparencyCosigner[]): string {
  return note + cosigners.map((cosigner) => cosigner.cosign(note)).join('');
}

function tamperSignature(note: string, name: string): string {
  const lines = note.slice(0, -1).split('\n');
  const index = lines.findIndex((line) => line.startsWith(`\u2014 ${name} `));
  assert.notEqual(index, -1, `signature for ${name} exists`);
  const prefix = `\u2014 ${name} `;
  const payload = Buffer.from(lines[index]!.slice(prefix.length), 'base64');
  payload[payload.length - 1] = payload[payload.length - 1]! ^ 0x01;
  lines[index] = `${prefix}${payload.toString('base64')}`;
  return `${lines.join('\n')}\n`;
}

async function fixture(count = 3, index = 1): Promise<{
  readonly log: Awaited<ReturnType<typeof logWith>>;
  readonly note: string;
  readonly path: readonly string[];
  readonly leafHash: string;
  readonly rootHash: string;
  readonly treeSize: number;
}> {
  const log = await logWith(count);
  const checkpoint = await log.checkpoint();
  const baseNote = NOTE_SIGNER.signCheckpoint({
    treeSize: checkpoint.treeSize,
    rootHash: checkpoint.rootHash,
    extensions: ['operon.proof-fixture'],
  });
  const note = withCosignatures(
    baseNote,
    cosignAt(WITNESS_KEYS.w1, WITNESS_NAMES.w1, BASE_SECONDS),
    cosignAt(WITNESS_KEYS.w2, WITNESS_NAMES.w2, BASE_SECONDS + 1),
  );
  const proof = await log.inclusionProof(index);
  const leaf = await log.leaf(index);
  return {
    log, note, path: proof.path, leafHash: leaf!.leafHash,
    rootHash: checkpoint.rootHash, treeSize: checkpoint.treeSize,
  };
}

test('encodes, parses, and verifies C2SP tlog-proof documents offline', async () => {
  const { note, path, leafHash, rootHash, treeSize } = await fixture();
  const extraBytes = Uint8Array.from([0, 1, 2, 255]);
  const extraBase64 = Buffer.from(extraBytes).toString('base64');
  const encoded = encodeTransparencyProof({
    index: 1, path, note, extra: extraBytes,
  });
  const expected = [
    TRANSPARENCY_PROOF_SCHEMA,
    `extra ${extraBase64}`,
    'index 1',
    ...path.map((hash) => Buffer.from(hash, 'hex').toString('base64')),
    '',
    note,
  ].join('\n');
  assert.equal(encoded, expected);
  assert.ok(encoded.endsWith('\n'));

  const parsed = parseTransparencyProof(encoded);
  assert.equal(parsed.extra, extraBase64);
  assert.equal(parsed.index, 1);
  assert.deepEqual(parsed.inclusionPath, path);
  assert.equal(parsed.note, note);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed.inclusionPath), true);

  const verified = verifyTransparencyProof(encoded, {
    leafHash, policy: POLICY, now: NOW, maxFutureSkewSeconds: 300,
  });
  assert.equal(verified.extra, extraBase64);
  assert.equal(verified.index, 1);
  assert.equal(verified.leafHash, leafHash);
  assert.equal(verified.checkpoint.origin, LOG_ORIGIN);
  assert.equal(verified.checkpoint.treeSize, 3);
  assert.deepEqual(verified.checkpoint.extensions, ['operon.proof-fixture']);
  assert.equal(verified.logOrigin, LOG_ORIGIN);
  assert.equal(verified.logSignerKeyIds.length, 1);
  assert.deepEqual(
    verified.cosigners.map((entry) => [entry.name, entry.timestamp]),
    [['w1', BASE_SECONDS], ['w2', BASE_SECONDS + 1]],
  );
  assert.equal(verified.quorum, 'q');
  assert.equal(Object.isFrozen(verified), true);

  // String extra, then no extra.
  const stringExtra = encodeTransparencyProof({
    index: 1, path, note, extra: 'hello',
  });
  assert.equal(
    parseTransparencyProof(stringExtra).extra,
    Buffer.from('hello', 'utf8').toString('base64'),
  );
  const noExtra = encodeTransparencyProof({ index: 1, path, note });
  assert.equal(parseTransparencyProof(noExtra).extra, null);
  assert.equal(parseTransparencyProof(noExtra).note, note);

  // Single-entry tree: empty inclusion path.
  const single = await fixture(1, 0);
  const singleProof = encodeTransparencyProof({
    index: 0, path: single.path, note: single.note,
  });
  assert.deepEqual(single.path, []);
  const singleVerified = verifyTransparencyProof(singleProof, {
    leafHash: single.leafHash, policy: POLICY, now: NOW,
  });
  assert.equal(singleVerified.index, 0);
  assert.equal(singleVerified.checkpoint.treeSize, 1);

  // Default options path with real-time cosignatures.
  const realNote = withCosignatures(
    NOTE_SIGNER.signCheckpoint({ treeSize, rootHash }),
    createTransparencyCosigner({ name: WITNESS_NAMES.w1, privateKey: WITNESS_KEYS.w1.privatePem }),
    createTransparencyCosigner({ name: WITNESS_NAMES.w2, privateKey: WITNESS_KEYS.w2.privatePem }),
  );
  const realProof = encodeTransparencyProof({ index: 1, path, note: realNote });
  const realVerified = verifyTransparencyProof(realProof, { leafHash, policy: POLICY });
  assert.equal(realVerified.cosigners.length, 2);
});

test('strictly validates proof builders and parsers', async () => {
  const { note, path, leafHash } = await fixture();
  const header = TRANSPARENCY_PROOF_SCHEMA;
  const zeroHashBase64 = `${'A'.repeat(42)}B=`;
  const validHashBase64 = `${'A'.repeat(43)}=`;

  const encodeInvalid: Array<[string, unknown]> = [
    ['non-object', null],
    ['missing index', { path: [], note }],
    ['extra key', { index: 0, path: [], note, extra: 'x', bogus: 1 }],
    ['index negative', { index: -1, path: [], note }],
    ['index fractional', { index: 1.5, path: [], note }],
    ['index unsafe', { index: Number.MAX_SAFE_INTEGER + 1, path: [], note }],
    ['index string', { index: '0', path: [], note }],
    ['path non-array', { index: 0, path: 'hash', note }],
    ['path too long', {
      index: 0, path: Array.from({ length: TRANSPARENCY_PROOF_LIMITS.maxProofHashes + 1 }, () => 'ab'.repeat(32)), note,
    }],
    ['path uppercase', { index: 0, path: ['AB'.repeat(32)], note }],
    ['path short', { index: 0, path: ['ab'], note }],
    ['path non-string', { index: 0, path: [5], note }],
    ['note non-string', { index: 0, path: [], note: 5 }],
    ['note malformed', { index: 0, path: [], note: 'not a note\n' }],
    ['extra number', { index: 0, path: [], note, extra: 5 }],
    ['extra null', { index: 0, path: [], note, extra: null }],
    ['extra empty string', { index: 0, path: [], note, extra: '' }],
    ['extra empty bytes', { index: 0, path: [], note, extra: new Uint8Array(0) }],
    ['extra too large', {
      index: 0, path: [], note, extra: 'x'.repeat(TRANSPARENCY_PROOF_LIMITS.maxExtraBytes + 1),
    }],
  ];
  for (const [label, value] of encodeInvalid) {
    assert.throws(() => encodeTransparencyProof(value as never), isCode(MALFORMED), label);
  }

  const validProof = encodeTransparencyProof({ index: 1, path, note });
  assert.equal(parseTransparencyProof(validProof).index, 1);

  const parseInvalid: Array<[string, string]> = [
    ['non-string', null as never],
    ['empty', ''],
    ['oversize', `${header}\n${'x'.repeat(TRANSPARENCY_PROOF_LIMITS.maxProofBytes + 1)}`],
    ['control', `${header}\r\nindex 0\n\n${note}`],
    ['no trailing newline', header],
    ['wrong header', `c2sp.org/tlog-proof@v2\nindex 0\n\n${note}`],
    ['empty extra', `${header}\nextra \nindex 0\n\n${note}`],
    ['non-canonical extra', `${header}\nextra QR==\nindex 0\n\n${note}`],
    ['oversize extra', `${header}\nextra ${Buffer.alloc(TRANSPARENCY_PROOF_LIMITS.maxExtraBytes + 1).toString('base64')}\nindex 0\n\n${note}`],
    ['missing index', `${header}\n\n${note}`],
    ['index bare', `${header}\nindex\n\n${note}`],
    ['index leading zero', `${header}\nindex 01\n\n${note}`],
    ['index negative', `${header}\nindex -1\n\n${note}`],
    ['index trailing space', `${header}\nindex 1 \n\n${note}`],
    ['index decimal', `${header}\nindex 1.0\n\n${note}`],
    ['index unsafe', `${header}\nindex 9999999999999999\n\n${note}`],
    ['hash invalid base64', `${header}\nindex 0\n***\n\n${note}`],
    ['hash non-canonical', `${header}\nindex 0\n${zeroHashBase64}\n\n${note}`],
    ['hash wrong length', `${header}\nindex 0\n${Buffer.alloc(31).toString('base64')}\n\n${note}`],
    ['too many hashes', `${header}\nindex 0\n${`${validHashBase64}\n`.repeat(TRANSPARENCY_PROOF_LIMITS.maxProofHashes + 1)}\n${note}`],
    ['missing separator', `${header}\nindex 0\n${validHashBase64}\n`],
    ['missing checkpoint', `${header}\nindex 0\n\n`],
    ['malformed checkpoint', `${header}\nindex 0\n\nnot a note\n`],
  ];
  for (const [label, text] of parseInvalid) {
    assert.throws(() => parseTransparencyProof(text), isCode(MALFORMED), label);
  }

  // Buffer (a Uint8Array subclass) is accepted as extra.
  const bufferProof = encodeTransparencyProof({
    index: 1, path, note, extra: Buffer.from([9, 8, 7]),
  });
  assert.equal(parseTransparencyProof(bufferProof).extra, Buffer.from([9, 8, 7]).toString('base64'));
  assert.equal(leafHash.length, 64);
});

test('rejects invalid proofs, signatures, quorum, options, and bindings', async () => {
  const { note, path, leafHash, rootHash, treeSize } = await fixture();
  const proof = encodeTransparencyProof({ index: 1, path, note });

  assert.throws(
    () => verifyTransparencyProof(proof, { leafHash: '00'.repeat(32), policy: POLICY, now: NOW }),
    isCode(MISMATCH),
  );
  const wrongPath = [...path];
  wrongPath[0] = 'ff'.repeat(32);
  const wrongPathProof = encodeTransparencyProof({ index: 1, path: wrongPath, note });
  assert.throws(
    () => verifyTransparencyProof(wrongPathProof, { leafHash, policy: POLICY, now: NOW }),
    isCode(MISMATCH),
  );
  const wrongIndexProof = encodeTransparencyProof({ index: 0, path, note });
  assert.throws(
    () => verifyTransparencyProof(wrongIndexProof, { leafHash, policy: POLICY, now: NOW }),
    isCode(MISMATCH),
  );
  const outOfRange = encodeTransparencyProof({ index: 5, path: [], note });
  assert.throws(
    () => verifyTransparencyProof(outOfRange, { leafHash, policy: POLICY, now: NOW }),
    isCode(MALFORMED),
  );
  const tamperedNoteProof = encodeTransparencyProof({
    index: 1, path, note: tamperSignature(note, LOG_ORIGIN),
  });
  assert.throws(
    () => verifyTransparencyProof(tamperedNoteProof, { leafHash, policy: POLICY, now: NOW }),
    isCode(FORGED),
  );

  const weakNote = withCosignatures(
    NOTE_SIGNER.signCheckpoint({ treeSize, rootHash }),
    cosignAt(WITNESS_KEYS.w1, WITNESS_NAMES.w1, BASE_SECONDS),
  );
  const weakProof = encodeTransparencyProof({ index: 1, path, note: weakNote });
  assert.throws(
    () => verifyTransparencyProof(weakProof, { leafHash, policy: POLICY, now: NOW }),
    isCode(QUORUM),
  );

  const futureNote = withCosignatures(
    NOTE_SIGNER.signCheckpoint({ treeSize, rootHash }),
    cosignAt(WITNESS_KEYS.w1, WITNESS_NAMES.w1, BASE_SECONDS + 400),
    cosignAt(WITNESS_KEYS.w2, WITNESS_NAMES.w2, BASE_SECONDS),
  );
  const futureProof = encodeTransparencyProof({ index: 1, path, note: futureNote });
  assert.throws(
    () => verifyTransparencyProof(futureProof, { leafHash, policy: POLICY, now: NOW }),
    isCode(FORGED),
  );
  assert.equal(verifyTransparencyProof(futureProof, {
    leafHash, policy: POLICY, now: NOW, maxFutureSkewSeconds: 500,
  }).cosigners.length, 2);

  const optionErrors: Array<[string, unknown]> = [
    ['null', null],
    ['string', 'options'],
    ['array', []],
    ['extra key', { leafHash, policy: POLICY, bogus: 1 }],
    ['missing leafHash', { policy: POLICY }],
    ['missing policy', { leafHash }],
    ['short leafHash', { leafHash: 'ab', policy: POLICY }],
    ['uppercase leafHash', { leafHash: 'AB'.repeat(32), policy: POLICY }],
    ['leafHash non-string', { leafHash: 5, policy: POLICY }],
    ['now non-function', { leafHash, policy: POLICY, now: 5 }],
    ['skew negative', { leafHash, policy: POLICY, maxFutureSkewSeconds: -1 }],
    ['skew fractional', { leafHash, policy: POLICY, maxFutureSkewSeconds: 1.5 }],
    ['skew too large', { leafHash, policy: POLICY, maxFutureSkewSeconds: 86_401 }],
    ['invalid policy', { leafHash, policy: { schemaVersion: 1 }, now: NOW }],
  ];
  for (const [label, options] of optionErrors) {
    assert.throws(() => verifyTransparencyProof(proof, options as never), isCode(MALFORMED), label);
  }
});
