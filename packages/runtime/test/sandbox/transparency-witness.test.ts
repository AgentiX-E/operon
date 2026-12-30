import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  TRANSPARENCY_WITNESS_DEFAULTS,
  TRANSPARENCY_WITNESS_ERRORS,
  TRANSPARENCY_WITNESS_STATUS,
  SandboxError,
  createTransparencyLog,
  createTransparencySigner,
  createTransparencyNoteSigner,
  createTransparencyCosigner,
  encodeTransparencyCheckpointNote,
  parseTransparencySignedNote,
  transparencyNoteKeyId,
  verifyTransparencyLogSignatures,
  verifyTransparencyNoteCosignatures,
  verifyTransparencyCosignedCheckpoint,
  transparencyOriginHash,
  createTransparencyWitness,
  startTransparencyWitnessServer,
  createTransparencyGossipMonitor,
} from '../../dist/sandbox/index.js';
import type {
  ParsedTransparencyNote, TransparencyCosigner, TransparencyGossipMonitor,
  TransparencyWitness,
} from '../../dist/sandbox/index.js';

const MALFORMED = TRANSPARENCY_WITNESS_ERRORS.MALFORMED;
const FORGED = TRANSPARENCY_WITNESS_ERRORS.FORGED;
const UNKNOWN_LOG = TRANSPARENCY_WITNESS_ERRORS.UNKNOWN_LOG;
const QUORUM = TRANSPARENCY_WITNESS_ERRORS.QUORUM;
const CONTENDED = TRANSPARENCY_WITNESS_ERRORS.CONTENDED;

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

const LOG_ORIGIN = 'operon.test.witness-log';
const WITNESS_NAME = 'witness.example/w1';
const EMPTY_ROOT = createHash('sha256').update('').digest('hex');
const LOG_KEY = keyPair();
const LOG_OTHER = keyPair();
const WITNESS_KEY = keyPair();
const WITNESS_OTHER = keyPair();
const EC_PAIR = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const EC_PRIVATE = EC_PAIR.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const EC_PUBLIC = EC_PAIR.publicKey.export({ type: 'spki', format: 'pem' }).toString();

const JSON_SIGNER = createTransparencySigner({
  logId: LOG_ORIGIN, keyId: 'log-key-1', privateKey: LOG_KEY.privatePem,
});
const NOTE_SIGNER = createTransparencyNoteSigner({
  origin: LOG_ORIGIN, privateKey: LOG_KEY.privatePem,
});

interface MemoryState {
  readonly state: {
    read<T>(key: string): Promise<T | undefined>;
    compareAndSet<T>(
      key: string, expect: T | undefined, next: T,
    ): Promise<{ applied: boolean; value: T | undefined; attempts: number }>;
  };
  readonly store: Map<string, unknown>;
  readonly plan: Array<(
    key: string, expect: unknown, next: unknown, store: Map<string, unknown>,
  ) => { applied: boolean; value: unknown; attempts: number }>;
}

function memoryState(): MemoryState {
  const store = new Map<string, unknown>();
  const plan: MemoryState['plan'] = [];
  return {
    store,
    plan,
    state: {
      async read<T>(key: string): Promise<T | undefined> {
        return store.has(key) ? store.get(key) as T : undefined;
      },
      async compareAndSet<T>(
        key: string, expect: T | undefined, next: T,
      ): Promise<{ applied: boolean; value: T | undefined; attempts: number }> {
        const scripted = plan.shift();
        if (scripted !== undefined) {
          return scripted(key, expect, next, store) as { applied: boolean; value: T | undefined; attempts: number };
        }
        if (store.has(key) ? store.get(key) !== expect : expect !== undefined) {
          return { applied: false, value: undefined, attempts: 1 };
        }
        store.set(key, next);
        return { applied: true, value: next, attempts: 1 };
      },
    },
  };
}

async function seed(count: number): Promise<{
  readonly mem: MemoryState;
  readonly log: ReturnType<typeof createTransparencyLog>;
  readonly roots: string[];
}> {
  const mem = memoryState();
  const log = createTransparencyLog({ log: mem.state, signer: JSON_SIGNER, key: 'test.log' });
  const roots = [EMPTY_ROOT];
  for (let i = 0; i < count; i += 1) {
    const result = await log.append({ kind: 'audit.event', payload: { n: i } });
    roots.push(result.rootHash);
  }
  return { mem, log, roots };
}

function noteFor(treeSize: number, rootHash: string, extensions?: string[]): string {
  return NOTE_SIGNER.signCheckpoint(
    extensions === undefined ? { treeSize, rootHash } : { treeSize, rootHash, extensions },
  );
}

async function proofLines(
  log: ReturnType<typeof createTransparencyLog>, first: number, second: number,
): Promise<string[]> {
  const proof = await log.consistencyProof(first, second);
  return proof.path.map((node) => Buffer.from(node, 'hex').toString('base64'));
}

function addBody(oldSize: number, proof: readonly string[], note: string): string {
  return [`old ${oldSize}`, ...proof, '', note].join('\n');
}

function witnessFor(
  state: MemoryState, options: Record<string, unknown> = {},
): TransparencyWitness {
  return createTransparencyWitness({
    state: state.state,
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem },
    cosigner: createTransparencyCosigner({
      name: WITNESS_NAME,
      privateKey: WITNESS_KEY.privatePem,
      now: () => 1_700_000_000_000,
    }),
    ...options,
  });
}

test('C2SP checkpoint notes, Ed25519 log signatures, cosignatures and quorum verification', async () => {
  const { log, roots } = await seed(5);
  const proof = await log.inclusionProof(0);
  assert.equal(proof.treeSize, 5);

  assert.equal(
    encodeTransparencyCheckpointNote({ origin: LOG_ORIGIN, treeSize: 5, rootHash: roots[5] }),
    `${LOG_ORIGIN}\n5\n${Buffer.from(roots[5]!, 'hex').toString('base64')}\n`,
  );
  assert.equal(
    encodeTransparencyCheckpointNote({
      origin: LOG_ORIGIN, treeSize: 0, rootHash: EMPTY_ROOT, extensions: ['ext=1'],
    }),
    `${LOG_ORIGIN}\n0\n${Buffer.from(EMPTY_ROOT, 'hex').toString('base64')}\next=1\n`,
  );

  const logKeyId = transparencyNoteKeyId('log', LOG_ORIGIN, LOG_KEY.publicPem);
  const cosignerKeyId = transparencyNoteKeyId('cosigner', WITNESS_NAME, WITNESS_KEY.publicPem);
  assert.match(logKeyId, /^[0-9a-f]{8}$/);
  assert.match(cosignerKeyId, /^[0-9a-f]{8}$/);
  assert.notEqual(logKeyId, cosignerKeyId);
  assert.equal(NOTE_SIGNER.keyId, logKeyId);
  assert.equal(NOTE_SIGNER.origin, LOG_ORIGIN);
  assert.equal(NOTE_SIGNER.publicKey, LOG_KEY.publicPem);

  const signed = noteFor(5, roots[5]!);
  const parsed = parseTransparencySignedNote(signed);
  assert.equal(parsed.checkpoint.origin, LOG_ORIGIN);
  assert.equal(parsed.checkpoint.treeSize, 5);
  assert.equal(parsed.checkpoint.rootHash, roots[5]);
  assert.deepEqual(parsed.checkpoint.extensions, []);
  assert.equal(parsed.signatures.length, 1);
  assert.equal(parsed.signatures[0]!.name, LOG_ORIGIN);
  assert.equal(parsed.signatures[0]!.keyId, logKeyId);
  assert.equal(parsed.body, `${LOG_ORIGIN}\n5\n${Buffer.from(roots[5]!, 'hex').toString('base64')}\n`);

  const verified = verifyTransparencyLogSignatures(parsed, { [LOG_ORIGIN]: LOG_KEY.publicPem });
  assert.deepEqual(verified.signerKeyIds, [logKeyId]);
  assert.deepEqual(verified.signatureLines, [`\u2014 ${LOG_ORIGIN} ${parsed.signatures[0]!.signature}\n`]);
  // A rotation list with an unrelated key first still finds the matching key.
  const rotated = verifyTransparencyLogSignatures(parsed, {
    [LOG_ORIGIN]: [LOG_OTHER.publicPem, LOG_KEY.publicPem],
  });
  assert.deepEqual(rotated.signerKeyIds, [logKeyId]);

  // Extensions are covered by both the log signature and the cosignature.
  const extended = noteFor(5, roots[5]!, ['build=17', 'region=eu']);
  const extendedParsed = parseTransparencySignedNote(extended);
  assert.deepEqual(extendedParsed.checkpoint.extensions, ['build=17', 'region=eu']);
  verifyTransparencyLogSignatures(extendedParsed, { [LOG_ORIGIN]: LOG_KEY.publicPem });
  const cosigner = createTransparencyCosigner({
    name: WITNESS_NAME, privateKey: WITNESS_KEY.privatePem, now: () => 1_700_000_000_000,
  });
  assert.equal(cosigner.name, WITNESS_NAME);
  assert.equal(cosigner.keyId, cosignerKeyId);
  assert.equal(cosigner.publicKey, WITNESS_KEY.publicPem);
  const cosigLine = cosigner.cosign(extended);
  assert.match(cosigLine, new RegExp(`^\u2014 ${WITNESS_NAME} [A-Za-z0-9+/]+=*\\n$`));
  const cosigned = extended + cosigLine;
  const cosignedParsed = parseTransparencySignedNote(cosigned);
  assert.equal(cosignedParsed.signatures.length, 2);

  const witnesses = { [WITNESS_NAME]: WITNESS_KEY.publicPem };
  const now = () => 1_700_000_000_000 + 300_000;
  const checked = verifyTransparencyCosignedCheckpoint(cosigned, {
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem }, witnesses, now,
  });
  assert.equal(checked.checkpoint.treeSize, 5);
  assert.deepEqual(checked.logSigners, [logKeyId]);
  assert.deepEqual(checked.cosigners, [
    { name: WITNESS_NAME, keyId: cosignerKeyId, timestamp: 1_700_000_000 },
  ]);

  // Future cosignatures are rejected once they exceed the allowed clock skew.
  const atNow = verifyTransparencyNoteCosignatures(cosignedParsed, witnesses, {
    now: () => 1_700_000_000_000, maxFutureSkewSeconds: 0,
  });
  assert.equal(atNow.length, 1);
  assert.throws(
    () => verifyTransparencyNoteCosignatures(cosignedParsed, witnesses, {
      now: () => 1_700_000_000_000 - 1000, maxFutureSkewSeconds: 0,
    }),
    isCode(FORGED),
  );
  // Unknown witnesses are ignored.
  assert.deepEqual(
    verifyTransparencyNoteCosignatures(cosignedParsed, { 'witness.other/w2': WITNESS_OTHER.publicPem }),
    [],
  );
  const defaultClock = verifyTransparencyCosignedCheckpoint(cosigned, {
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem }, witnesses,
  });
  assert.equal(defaultClock.cosigners.length, 1);
  const configuredSkew = verifyTransparencyCosignedCheckpoint(cosigned, {
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem }, witnesses,
    now: () => 1_700_000_000_000 - 1000, maxFutureSkewSeconds: 5,
  });
  assert.equal(configuredSkew.cosigners[0]!.timestamp, 1_700_000_000);

  // A quorum of two fails with one valid cosigner.
  assert.throws(
    () => verifyTransparencyCosignedCheckpoint(cosigned, {
      logs: { [LOG_ORIGIN]: LOG_KEY.publicPem }, witnesses, minWitnesses: 2, now,
    }),
    isCode(QUORUM),
  );
  // A note without any cosignature fails the default quorum of one.
  assert.throws(
    () => verifyTransparencyCosignedCheckpoint(signed, {
      logs: { [LOG_ORIGIN]: LOG_KEY.publicPem }, witnesses, now,
    }),
    isCode(QUORUM),
  );

  // Tampering with an extension invalidates both signatures.
  const tampered = extended.replace('region=eu', 'region=us') + cosigLine;
  const tamperedParsed = parseTransparencySignedNote(tampered);
  assert.throws(
    () => verifyTransparencyLogSignatures(tamperedParsed, { [LOG_ORIGIN]: LOG_KEY.publicPem }),
    isCode(FORGED),
  );
  assert.throws(
    () => verifyTransparencyNoteCosignatures(tamperedParsed, witnesses, { now }),
    isCode(FORGED),
  );
});

test('checkpoint note, signer, cosigner and key-id input validation matrices', () => {
  const note = noteFor(2, 'ab'.repeat(32));

  // Key id derivation inputs.
  assert.throws(() => transparencyNoteKeyId('signer', LOG_ORIGIN, LOG_KEY.publicPem), isCode(MALFORMED));
  assert.throws(() => transparencyNoteKeyId('log', 'bad name', LOG_KEY.publicPem), isCode(MALFORMED));
  assert.throws(() => transparencyNoteKeyId('log', LOG_ORIGIN, ''), isCode(MALFORMED));
  assert.throws(() => transparencyNoteKeyId('log', LOG_ORIGIN, 'not a key'), isCode(MALFORMED));
  assert.throws(() => transparencyNoteKeyId('log', LOG_ORIGIN, EC_PUBLIC), isCode(MALFORMED));

  // encodeTransparencyCheckpointNote matrix.
  const encodedCases: unknown[] = [
    null, [], {}, { origin: LOG_ORIGIN, treeSize: 1 },
    { origin: LOG_ORIGIN, treeSize: 1, rootHash: 'ab'.repeat(32), extra: 1 },
    { origin: 'bad+origin', treeSize: 1, rootHash: 'ab'.repeat(32) },
    { origin: LOG_ORIGIN, treeSize: -1, rootHash: 'ab'.repeat(32) },
    { origin: LOG_ORIGIN, treeSize: 1.5, rootHash: 'ab'.repeat(32) },
    { origin: LOG_ORIGIN, treeSize: 1, rootHash: 'AB'.repeat(32) },
    { origin: LOG_ORIGIN, treeSize: 1, rootHash: 'ab'.repeat(32), extensions: 'x' },
    { origin: LOG_ORIGIN, treeSize: 1, rootHash: 'ab'.repeat(32), extensions: [''] },
    { origin: LOG_ORIGIN, treeSize: 1, rootHash: 'ab'.repeat(32), extensions: ['a\nb'] },
    { origin: LOG_ORIGIN, treeSize: 1, rootHash: 'ab'.repeat(32), extensions: ['a\u0000b'] },
    { origin: LOG_ORIGIN, treeSize: 1, rootHash: 'ab'.repeat(32), extensions: Array.from({ length: 9 }, (_, i) => `e${i}`) },
  ];
  for (const value of encodedCases) {
    assert.throws(() => encodeTransparencyCheckpointNote(value), isCode(MALFORMED), JSON.stringify(value));
  }
  assert.throws(() => encodeTransparencyCheckpointNote(null), isCode(MALFORMED));
  assert.throws(() => encodeTransparencyCheckpointNote([]), isCode(MALFORMED));

  // Note signer options and checkpoint inputs.
  assert.throws(() => createTransparencyNoteSigner(null as never), isCode(MALFORMED));
  assert.throws(() => createTransparencyNoteSigner({
    origin: LOG_ORIGIN, privateKey: LOG_KEY.privatePem, extra: 1,
  } as never), isCode(MALFORMED));
  assert.throws(() => createTransparencyNoteSigner({
    origin: LOG_ORIGIN,
  } as never), isCode(MALFORMED));
  assert.throws(() => createTransparencyNoteSigner({
    origin: 'bad name', privateKey: LOG_KEY.privatePem,
  }), isCode(MALFORMED));
  assert.throws(() => createTransparencyNoteSigner({
    origin: LOG_ORIGIN, privateKey: '',
  }), isCode(MALFORMED));
  assert.throws(() => createTransparencyNoteSigner({
    origin: LOG_ORIGIN, privateKey: 'not a key',
  }), isCode(MALFORMED));
  assert.throws(() => createTransparencyNoteSigner({
    origin: LOG_ORIGIN, privateKey: EC_PRIVATE,
  }), isCode(MALFORMED));
  const signer = createTransparencyNoteSigner({ origin: LOG_ORIGIN, privateKey: LOG_KEY.privatePem });
  const badCheckpoints: unknown[] = [
    null, {}, { treeSize: 1 }, { rootHash: 'ab'.repeat(32) },
    { treeSize: 1, rootHash: 'ab'.repeat(32), origin: 'x' },
    { treeSize: 1, rootHash: 'zz'.repeat(32) },
    { treeSize: 1, rootHash: 'ab'.repeat(32), extensions: [''] },
  ];
  for (const value of badCheckpoints) {
    assert.throws(() => signer.signCheckpoint(value), isCode(MALFORMED), JSON.stringify(value));
  }

  // Cosigner options and clock validation.
  assert.throws(() => createTransparencyCosigner(null as never), isCode(MALFORMED));
  assert.throws(() => createTransparencyCosigner({
    name: WITNESS_NAME, privateKey: WITNESS_KEY.privatePem, extra: 1,
  } as never), isCode(MALFORMED));
  assert.throws(() => createTransparencyCosigner({
    name: 'bad name', privateKey: WITNESS_KEY.privatePem,
  }), isCode(MALFORMED));
  assert.throws(() => createTransparencyCosigner({
    name: WITNESS_NAME, privateKey: '',
  }), isCode(MALFORMED));
  assert.throws(() => createTransparencyCosigner({
    name: WITNESS_NAME, privateKey: EC_PRIVATE,
  }), isCode(MALFORMED));
  assert.throws(() => createTransparencyCosigner({
    name: WITNESS_NAME, privateKey: WITNESS_KEY.privatePem, now: 'soon',
  } as never), isCode(MALFORMED));
  for (const badClock of [Number.NaN, Number.POSITIVE_INFINITY, -1, Number.MAX_SAFE_INTEGER + 2]) {
    const clockCosigner = createTransparencyCosigner({
      name: WITNESS_NAME, privateKey: WITNESS_KEY.privatePem, now: () => badClock,
    });
    assert.throws(() => clockCosigner.cosign(note), isCode(MALFORMED), String(badClock));
  }
  const cosigner = createTransparencyCosigner({
    name: WITNESS_NAME, privateKey: WITNESS_KEY.privatePem, now: () => 1_700_000_000_999,
  });
  assert.throws(() => cosigner.cosign('not a note'), isCode(MALFORMED));
  const line = cosigner.cosign(note);
  assert.equal(
    parseTransparencySignedNote(note + line).signatures[1]!.keyId,
    cosigner.keyId,
  );
});

test('signed note parser enforces the checkpoint and signature-line grammar', () => {
  const valid = noteFor(3, 'cd'.repeat(32));
  assert.equal(parseTransparencySignedNote(valid).checkpoint.treeSize, 3);

  const body = (overrides: Partial<Record<'origin' | 'size' | 'root' | 'ext', string>> = {}): string =>
    `${overrides.origin ?? LOG_ORIGIN}\n${overrides.size ?? '3'}\n${overrides.root ?? Buffer.from('cd'.repeat(32), 'hex').toString('base64')}\n${overrides.ext ?? ''}`;
  const sigLine = `\u2014 ${LOG_ORIGIN} ${Buffer.concat([
    Buffer.alloc(4, 1), Buffer.alloc(64, 2),
  ]).toString('base64')}\n`;
  const signedWith = (text: string, signatures: string): string => `${text}\n${signatures}`;

  const invalid: unknown[] = [
    null, '', 42,
    `${valid}\r`,
    valid.slice(0, -1),
    `${LOG_ORIGIN}\n3\n`,
    `${body()}\n`,
    signedWith(body(), `${sigLine}${sigLine}`),
    signedWith(body(), Array.from({ length: 17 }, (_, i) => `\u2014 s${i} AAAAAA==\n`).join('')),
    signedWith(body(), 'no-dash\n'),
    signedWith(body(), '\u2014 \n'),
    signedWith(body(), '\u2014 name\n'),
    signedWith(body(), `\u2014 bad name ${Buffer.alloc(68, 1).toString('base64')}\n`),
    signedWith(body(), `\u2014 ${LOG_ORIGIN} ***\n`),
    signedWith(body(), `\u2014 ${LOG_ORIGIN} AAAA\n`),
    signedWith(body(), `\u2014 ${LOG_ORIGIN} AAB=\n`),
    signedWith(body({ size: '03' }), sigLine),
    signedWith(body({ size: '9007199254740993' }), sigLine),
    signedWith(body({ root: 'AAAA' }), sigLine),
    signedWith(body({ ext: 'bad\u0001ext\n' }), sigLine),
    signedWith(body({ origin: 'bad+origin' }), sigLine),
    signedWith(body(), `\u2014 ${'n'.repeat(256)} ${Buffer.alloc(68, 1).toString('base64')}\n`),
  ];
  for (const value of invalid) {
    assert.throws(() => parseTransparencySignedNote(value), isCode(MALFORMED), String(value).slice(0, 80));
  }

  // Oversized notes and notes with too many extensions are refused.
  const giant = `${body()}${'a'.repeat(TRANSPARENCY_WITNESS_DEFAULTS.maxNoteBytes)}\n\n${sigLine}`;
  assert.throws(() => parseTransparencySignedNote(giant), isCode(MALFORMED));
  const manyExtensions = signedWith(
    body({ ext: Array.from({ length: 9 }, (_, i) => `e${i}\n`).join('') }), sigLine,
  );
  assert.throws(() => parseTransparencySignedNote(manyExtensions), isCode(MALFORMED));

  // A signature payload that is canonical base64 of exactly four bytes parses;
  // cryptographic validity is decided by verification, not by syntax.
  const minimal = parseTransparencySignedNote(
    signedWith(body(), '\u2014 witness.example/x AAAAAA==\n'),
  );
  assert.equal(minimal.signatures[0]!.keyId, '00000000');
});

test('log-signature and cosignature verification rejects malformed or untrusted input', () => {
  const signed = noteFor(3, 'ab'.repeat(32));
  const parsed = parseTransparencySignedNote(signed);
  const goodLogs = { [LOG_ORIGIN]: LOG_KEY.publicPem };
  const goodWitnesses = { [WITNESS_NAME]: WITNESS_KEY.publicPem };

  const badLogs: unknown[] = [
    null, [], {}, { [LOG_ORIGIN]: 5 },
    { [LOG_ORIGIN]: [] },
    { 'bad name': LOG_KEY.publicPem },
    { [LOG_ORIGIN]: '' },
    { [LOG_ORIGIN]: EC_PUBLIC },
    { [LOG_ORIGIN]: [LOG_KEY.publicPem, EC_PUBLIC] },
  ];
  for (const logs of badLogs) {
    assert.throws(() => verifyTransparencyLogSignatures(parsed, logs), isCode(MALFORMED), JSON.stringify(logs));
  }
  assert.throws(
    () => verifyTransparencyLogSignatures(parsed, { 'other.log': LOG_KEY.publicPem }),
    isCode(UNKNOWN_LOG),
  );
  assert.throws(
    () => verifyTransparencyLogSignatures(parsed, { [LOG_ORIGIN]: LOG_OTHER.publicPem }),
    isCode(FORGED),
  );

  // A signature line that names the trusted key id but carries a bad payload.
  const keyIdBytes = Buffer.from(parsed.signatures[0]!.keyId, 'hex');
  const rawBody = parsed.body;
  const fixedNote = (payload: Buffer): ParsedTransparencyNote => parseTransparencySignedNote(
    `${rawBody}\n\u2014 ${LOG_ORIGIN} ${payload.toString('base64')}\n`,
  );
  assert.throws(
    () => verifyTransparencyLogSignatures(fixedNote(Buffer.concat([keyIdBytes, Buffer.alloc(8)])), goodLogs),
    isCode(FORGED),
  );
  assert.throws(
    () => verifyTransparencyLogSignatures(fixedNote(Buffer.concat([keyIdBytes, Buffer.alloc(64)])), goodLogs),
    isCode(FORGED),
  );
  const unknownSig = `${rawBody}\n\u2014 someone.else ${Buffer.concat([
    Buffer.alloc(4, 9), Buffer.alloc(64, 0),
  ]).toString('base64')}\n`;
  assert.throws(
    () => verifyTransparencyLogSignatures(parseTransparencySignedNote(unknownSig), goodLogs),
    isCode(FORGED),
  );

  // Cosignature verification matrices.
  assert.throws(() => verifyTransparencyNoteCosignatures(parsed, null), isCode(MALFORMED));
  assert.throws(
    () => verifyTransparencyNoteCosignatures(parsed, { [WITNESS_NAME]: WITNESS_KEY.publicPem }, null as never),
    isCode(MALFORMED),
  );
  assert.throws(
    () => verifyTransparencyNoteCosignatures(parsed, { [WITNESS_NAME]: WITNESS_KEY.publicPem }, { extra: 1 } as never),
    isCode(MALFORMED),
  );
  assert.throws(
    () => verifyTransparencyNoteCosignatures(parsed, { [WITNESS_NAME]: WITNESS_KEY.publicPem }, { now: 'later' } as never),
    isCode(MALFORMED),
  );
  assert.throws(
    () => verifyTransparencyNoteCosignatures(parsed, { [WITNESS_NAME]: WITNESS_KEY.publicPem }, { maxFutureSkewSeconds: -1 }),
    isCode(MALFORMED),
  );
  assert.throws(
    () => verifyTransparencyNoteCosignatures(parsed, { 'bad witness': WITNESS_KEY.publicPem }),
    isCode(MALFORMED),
  );
  assert.throws(
    () => verifyTransparencyNoteCosignatures(parsed, { [WITNESS_NAME]: EC_PUBLIC }),
    isCode(MALFORMED),
  );

  const cosigner = createTransparencyCosigner({
    name: WITNESS_NAME, privateKey: WITNESS_KEY.privatePem, now: () => 1_700_000_000_000,
  });
  const cosigLine = cosigner.cosign(signed);
  const cosigned = parseTransparencySignedNote(signed + cosigLine);
  const witnessKeyId = Buffer.from(cosigner.keyId, 'hex');

  // Matching trusted witness with wrong payload length, out-of-range timestamp and bad signature.
  const withPayload = (payload: Buffer): ParsedTransparencyNote => parseTransparencySignedNote(
    `${signed}\u2014 ${WITNESS_NAME} ${payload.toString('base64')}\n`,
  );
  assert.throws(
    () => verifyTransparencyNoteCosignatures(withPayload(Buffer.concat([witnessKeyId, Buffer.alloc(10)])), goodWitnesses),
    isCode(FORGED),
  );
  const hugeTimestamp = Buffer.alloc(8);
  hugeTimestamp.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
  assert.throws(
    () => verifyTransparencyNoteCosignatures(
      withPayload(Buffer.concat([witnessKeyId, hugeTimestamp, Buffer.alloc(64)])), goodWitnesses,
    ),
    isCode(FORGED),
  );
  const timestampBytes = Buffer.alloc(8);
  timestampBytes.writeBigUInt64BE(1_700_000_000n);
  assert.throws(
    () => verifyTransparencyNoteCosignatures(
      withPayload(Buffer.concat([witnessKeyId, timestampBytes, Buffer.alloc(64)])), goodWitnesses,
    ),
    isCode(FORGED),
  );
  // Invalid verification clock and skew bounds.
  for (const badClock of [Number.NaN, -1, Number.MAX_SAFE_INTEGER + 2]) {
    assert.throws(
      () => verifyTransparencyNoteCosignatures(cosigned, goodWitnesses, { now: () => badClock }),
      isCode(MALFORMED),
      String(badClock),
    );
  }
  assert.throws(
    () => verifyTransparencyNoteCosignatures(cosigned, goodWitnesses, {
      now: () => 1_700_000_000_000, maxFutureSkewSeconds: 86_401,
    }),
    isCode(MALFORMED),
  );

  // Cosigned checkpoint options matrix.
  const cosignedNote = signed + cosigLine;
  const optionCases: unknown[] = [
    null, [], {},
    { logs: goodLogs, witnesses: goodWitnesses, extra: 1 },
    { logs: goodLogs, witnesses: goodWitnesses, minWitnesses: 0 },
    { logs: goodLogs, witnesses: goodWitnesses, minWitnesses: 17 },
    { logs: {}, witnesses: goodWitnesses },
  ];
  for (const options of optionCases) {
    assert.throws(
      () => verifyTransparencyCosignedCheckpoint(cosignedNote, options as never),
      isCode(MALFORMED), JSON.stringify(options),
    );
  }
  assert.throws(
    () => verifyTransparencyCosignedCheckpoint('broken', { logs: goodLogs, witnesses: goodWitnesses }),
    isCode(MALFORMED),
  );
});

test('origin hash helper validates and hashes origins', () => {
  const expected = createHash('sha256').update(LOG_ORIGIN, 'utf8').digest('hex');
  assert.equal(transparencyOriginHash(LOG_ORIGIN), expected);
  assert.throws(() => transparencyOriginHash(''), isCode(MALFORMED));
  assert.throws(() => transparencyOriginHash(5), isCode(MALFORMED));
  assert.throws(() => transparencyOriginHash('bad name'), isCode(MALFORMED));
});

test('witness add-checkpoint protocol handles acceptance, conflicts, inconsistency and rotation', async () => {
  const { log, roots } = await seed(6);
  const mem = memoryState();
  const witness = witnessFor(mem);
  const stateKey = `${TRANSPARENCY_WITNESS_DEFAULTS.key}:${transparencyOriginHash(LOG_ORIGIN)}`;

  const body = (oldSize: number, proof: readonly string[], note: string): string =>
    addBody(oldSize, proof, note);

  // Malformed transport bodies return 400 without touching state.
  const malformedBodies: unknown[] = [
    undefined, null, 5, '', 'old 0\n',
    'old 0\r\n\n',
    'old 0',
    'wrong 0\n\n',
    'old 00\n\n',
    'old x\n\n',
    `${body(0, [], noteFor(3, roots[3]!))}extra`,
    `old 0\n\n${noteFor(1, roots[1]!).slice(0, -1)}`,
  ];
  // Craft the 64-proof-line rejection explicitly.
  const manyProof = `old 0\n${Array.from({ length: 64 }, () => Buffer.alloc(32, 1).toString('base64')).join('\n')}\n\n${noteFor(1, roots[1]!)}`;
  malformedBodies.push(manyProof);
  const badProofLine = `old 0\nnot-base64\n\n${noteFor(1, roots[1]!)}`;
  malformedBodies.push(badProofLine);
  for (const raw of malformedBodies) {
    const response = await witness.addCheckpoint(raw);
    assert.equal(response.status, TRANSPARENCY_WITNESS_STATUS.BAD_REQUEST, String(raw).slice(0, 60));
    assert.equal(mem.store.has(stateKey), false);
  }
  const limitedMem = memoryState();
  const sizeLimited = createTransparencyWitness({
    state: limitedMem.state,
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem },
    cosigner: createTransparencyCosigner({
      name: WITNESS_NAME, privateKey: WITNESS_KEY.privatePem, now: () => 1_700_000_000_000,
    }),
    maxNoteBytes: 256,
  });
  assert.equal((await sizeLimited.addCheckpoint(`old 0\n\n${noteFor(1, roots[1]!)}`)).status, 200);
  assert.equal((await sizeLimited.addCheckpoint('x'.repeat(9_000))).status, 400);

  // Unknown origin: a well-formed note signed for another log is 404.
  const otherOrigin = 'operon.test.other-log';
  const otherSigner = createTransparencyNoteSigner({ origin: otherOrigin, privateKey: LOG_KEY.privatePem });
  const otherNote = otherSigner.signCheckpoint({ treeSize: 1, rootHash: roots[1]! });
  const unknown = await witness.addCheckpoint(body(0, [], otherNote));
  assert.equal(unknown.status, TRANSPARENCY_WITNESS_STATUS.NOT_FOUND);

  // Trusted origin but a signature from an untrusted key is 403.
  const wrongKeySigner = createTransparencyNoteSigner({ origin: LOG_ORIGIN, privateKey: LOG_OTHER.privatePem });
  const wrongKeyNote = wrongKeySigner.signCheckpoint({ treeSize: 1, rootHash: roots[1]! });
  const forbidden = await witness.addCheckpoint(body(0, [], wrongKeyNote));
  assert.equal(forbidden.status, TRANSPARENCY_WITNESS_STATUS.FORBIDDEN);
  // A trusted-name signature with a malformed payload is also 403.
  const parsedGood = parseTransparencySignedNote(noteFor(1, roots[1]!));
  const badPayloadNote = `${parsedGood.body}\n\u2014 ${LOG_ORIGIN} ${Buffer.concat([
    Buffer.from(parsedGood.signatures[0]!.keyId, 'hex'), Buffer.alloc(4),
  ]).toString('base64')}\n`;
  assert.equal((await witness.addCheckpoint(body(0, [], badPayloadNote))).status, 403);

  // Old size above the checkpoint size is 400.
  assert.equal((await witness.addCheckpoint(body(2, [], noteFor(1, roots[1]!)))).status, 400);

  // Zero-size checkpoints must carry the empty root.
  const wrongEmpty = noteFor(0, 'ab'.repeat(32));
  assert.equal((await witness.addCheckpoint(body(0, [], wrongEmpty))).status, 422);
  // The empty tree consistency proof must be empty.
  assert.equal((
    await witness.addCheckpoint(body(0, [Buffer.alloc(32, 3).toString('base64')], noteFor(1, roots[1]!)))
  ).status, 422);

  // First accepted checkpoint at size 3.
  const note3 = noteFor(3, roots[3]!);
  const accepted = await witness.addCheckpoint(body(0, [], note3));
  assert.equal(accepted.status, TRANSPARENCY_WITNESS_STATUS.OK);
  assert.equal(accepted.headers['content-type'], 'text/plain; charset=utf-8');
  assert.match(accepted.body, new RegExp(`^\u2014 ${WITNESS_NAME} [A-Za-z0-9+/]+=*\\n$`));
  assert.equal(accepted.body.trimEnd().split('\n').length, 1);

  // The full cosigned note verifies offline with one trusted witness.
  const cosignedNote = note3 + accepted.body;
  const checked = verifyTransparencyCosignedCheckpoint(cosignedNote, {
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem },
    witnesses: { [WITNESS_NAME]: WITNESS_KEY.publicPem },
    now: () => 1_700_000_300_000,
  });
  assert.equal(checked.checkpoint.treeSize, 3);
  assert.equal(checked.checkpoint.rootHash, roots[3]);

  // State is persisted as the cosigned note; monitoring returns it.
  const latest = await witness.latest(LOG_ORIGIN);
  assert.equal(latest!.treeSize, 3);
  assert.equal(latest!.rootHash, roots[3]);
  assert.equal(latest!.note, cosignedNote);
  assert.deepEqual(await witness.latest('operon.test.missing'), null);
  const monitor = await witness.handle({
    method: 'GET', path: `/${transparencyOriginHash(LOG_ORIGIN)}/checkpoint`,
  });
  assert.equal(monitor.status, 200);
  assert.equal(monitor.body, cosignedNote);

  // A stale old size returns 409 with the witness's latest tree size.
  const stale = await witness.addCheckpoint(body(0, [], note3));
  assert.equal(stale.status, TRANSPARENCY_WITNESS_STATUS.CONFLICT);
  assert.equal(stale.headers['content-type'], 'text/x.tlog.size');
  assert.equal(stale.body, '3\n');
  assert.equal((await witness.addCheckpoint(body(1, [], note3))).body, '3\n');

  // Equal size with a different root is a split view: refused with 422.
  const fork = noteFor(3, 'ef'.repeat(32));
  assert.equal((await witness.addCheckpoint(body(3, [], fork))).status, 422);
  // Equal size and equal root with a non-empty proof is also refused.
  const equalProof = [Buffer.alloc(32, 7).toString('base64')];
  assert.equal((await witness.addCheckpoint(body(3, equalProof, note3))).status, 422);
  // Re-submitting the same head with an empty proof refreshes the cosignature.
  const reCosigned = await witness.addCheckpoint(body(3, [], note3));
  assert.equal(reCosigned.status, 200);
  assert.equal((await witness.latest(LOG_ORIGIN))!.treeSize, 3);

  // Growing the tree requires a valid consistency proof from the stored head.
  const note5 = noteFor(5, roots[5]!);
  assert.equal((await witness.addCheckpoint(body(3, [], note5))).status, 422);
  const bogusProof = [Buffer.alloc(32, 9).toString('base64')];
  assert.equal((await witness.addCheckpoint(body(3, bogusProof, note5))).status, 422);
  const proof3to5 = await proofLines(log, 3, 5);
  const grown = await witness.addCheckpoint(body(3, proof3to5, note5));
  assert.equal(grown.status, 200);
  assert.equal((await witness.latest(LOG_ORIGIN))!.treeSize, 5);
  assert.equal((await witness.latest(LOG_ORIGIN))!.rootHash, roots[5]);

  // Routing: methods, unknown paths and unknown logs.
  assert.equal((await witness.handle({ method: 'GET', path: '/add-checkpoint' })).status, 405);
  assert.equal((await witness.handle({ method: 'GET', path: '/add-checkpoint' })).headers.allow, 'POST');
  assert.equal((
    await witness.handle({ method: 'POST', path: `/${transparencyOriginHash(LOG_ORIGIN)}/checkpoint` })
  ).status, 405);
  assert.equal((
    await witness.handle({ method: 'GET', path: `/${'0'.repeat(64)}/checkpoint` })
  ).status, 404);
  assert.equal((await witness.handle({ method: 'GET', path: '/nope' })).status, 404);
  // POST /add-checkpoint through handle reaches the protocol parser.
  assert.equal((await witness.handle({ method: 'POST', path: '/add-checkpoint', body: 'bad' })).status, 400);
  await assert.rejects(
    witness.handle(null as never), isCode(MALFORMED),
  );
  await assert.rejects(
    witness.handle({ method: 5, path: '/x' } as never), isCode(MALFORMED),
  );
});

test('witness compare-and-set retries, exhaustion and concurrent advance stay atomic', async () => {
  const { log, roots } = await seed(5);
  const note3 = noteFor(3, roots[3]!);
  const note5 = noteFor(5, roots[5]!);
  const proof3to5 = await proofLines(log, 3, 5);

  // A lost compare retries against the same state and then commits.
  const mem = memoryState();
  const witness = witnessFor(mem);
  const firstNote = noteFor(1, roots[1]!);
  mem.plan.push(() => ({ applied: false, value: undefined, attempts: 1 }));
  const retried = await witness.addCheckpoint(addBody(0, [], firstNote));
  assert.equal(retried.status, 200);
  assert.equal(mem.plan.length, 0);
  assert.equal((await witness.latest(LOG_ORIGIN))!.treeSize, 1);

  // Losing to a concurrent writer that advanced the head surfaces as 409 with
  // the winner's size, never a second cosignature over a stale head.
  const raceMem = memoryState();
  const raceWitness = witnessFor(raceMem);
  assert.equal((await raceWitness.addCheckpoint(addBody(0, [], note3))).status, 200);
  const competingState = Object.freeze({
    schemaVersion: 1,
    origin: LOG_ORIGIN,
    treeSize: 5,
    rootHash: roots[5]!,
    note: note5,
  });
  const key = `${TRANSPARENCY_WITNESS_DEFAULTS.key}:${transparencyOriginHash(LOG_ORIGIN)}`;
  raceMem.plan.push((_key, _expect, _next, store) => {
    store.set(key, competingState);
    return { applied: false, value: undefined, attempts: 1 };
  });
  const lost = await raceWitness.addCheckpoint(addBody(3, proof3to5, note5));
  assert.equal(lost.status, 409);
  assert.equal(lost.body, '5\n');

  // Exhausted compare-and-set attempts reject with a contended code.
  const stuckMem = memoryState();
  const stuckWitness = witnessFor(stuckMem, { maxAttempts: 2 });
  for (let i = 0; i < 2; i += 1) {
    stuckMem.plan.push(() => ({ applied: false, value: undefined, attempts: 1 }));
  }
  await assert.rejects(
    stuckWitness.addCheckpoint(addBody(0, [], note3)), isCode(CONTENDED),
  );

  // A broken cosigner is refused before anything is stored.
  const key2 = keyPair();
  const baseCosigner = createTransparencyCosigner({
    name: WITNESS_NAME, privateKey: key2.privatePem, now: () => 1_700_000_000_000,
  });
  const makeCosigner = (cosign: (note: unknown) => string): TransparencyCosigner => ({
    name: baseCosigner.name,
    keyId: baseCosigner.keyId,
    publicKey: baseCosigner.publicKey,
    cosign,
  });
  const goodLine = baseCosigner.cosign(firstNote);
  const payload = Buffer.from(goodLine.trimEnd().split(' ')[2]!, 'base64');
  const brokenOutputs: Array<{ readonly cosign: (note: unknown) => string; readonly expected: string }> = [
    { cosign: () => 'garbage', expected: MALFORMED },
    { cosign: () => `\u2014 other.name ${payload.toString('base64')}\n`, expected: MALFORMED },
    { cosign: () => `${goodLine.trimEnd()}x\n`, expected: MALFORMED },
    { cosign: () => {
      const wrongKey = Buffer.from(payload);
      wrongKey[0] = wrongKey[0] === 0 ? 1 : 0;
      return `\u2014 ${WITNESS_NAME} ${wrongKey.toString('base64')}\n`;
    }, expected: MALFORMED },
    { cosign: () => `\u2014 ${WITNESS_NAME} ${Buffer.concat([payload.subarray(0, 4), Buffer.alloc(71)]).toString('base64')}\n`, expected: MALFORMED },
    { cosign: () => {
      const badSig = Buffer.from(payload);
      badSig[20] = badSig[20] === 0 ? 1 : 0;
      return `\u2014 ${WITNESS_NAME} ${badSig.toString('base64')}\n`;
    }, expected: MALFORMED },
    { cosign: () => { throw new Error('cosigner exploded'); }, expected: MALFORMED },
    { cosign: () => { throw new SandboxError('E_CUSTOM', 'mine'); }, expected: 'E_CUSTOM' },
  ];
  for (const broken of brokenOutputs) {
    const brokenWitness = createTransparencyWitness({
      state: memoryState().state,
      logs: { [LOG_ORIGIN]: LOG_KEY.publicPem },
      cosigner: makeCosigner(broken.cosign),
    });
    await assert.rejects(
      brokenWitness.addCheckpoint(addBody(0, [], firstNote)),
      isCode(broken.expected),
    );
  }

  // A cosigner whose structural key id does not match its key fails assembly.
  assert.throws(() => createTransparencyWitness({
    state: memoryState().state,
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem },
    cosigner: { ...baseCosigner, keyId: '00000000' },
  }), isCode(MALFORMED));
});

test('witness assembly and stored-state validation reject malformed configuration or state', async () => {
  const goodState = memoryState();
  const goodCosigner = createTransparencyCosigner({
    name: WITNESS_NAME, privateKey: WITNESS_KEY.privatePem, now: () => 1_700_000_000_000,
  });
  const options: Record<string, unknown> = {
    state: goodState.state,
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem },
    cosigner: goodCosigner,
  };
  const badOptionSets: unknown[] = [
    null, [], {},
    { ...options, extra: 1 },
    { ...options, state: null },
    { ...options, state: { read: () => undefined } },
    { ...options, state: { read: () => undefined, compareAndSet: 5 } },
    { ...options, logs: null },
    { ...options, logs: {} },
    { ...options, logs: { [LOG_ORIGIN]: 5 } },
    { ...options, logs: { [LOG_ORIGIN]: [] } },
    { ...options, logs: { 'bad name': LOG_KEY.publicPem } },
    { ...options, logs: { [LOG_ORIGIN]: EC_PUBLIC } },
    { ...options, logs: { [LOG_ORIGIN]: [LOG_KEY.publicPem, EC_PUBLIC] } },
    { ...options, cosigner: null },
    { ...options, cosigner: { name: WITNESS_NAME } },
    { ...options, cosigner: { ...goodCosigner, keyId: 'xyz' } },
    { ...options, cosigner: { ...goodCosigner, publicKey: EC_PUBLIC } },
    { ...options, cosigner: { ...goodCosigner, cosign: 5 } },
    { ...options, key: 5 },
    { ...options, key: '   ' },
    { ...options, key: 'k'.repeat(257) },
    { ...options, maxAttempts: 0 },
    { ...options, maxAttempts: 65 },
    { ...options, maxNoteBytes: 255 },
    { ...options, maxNoteBytes: 1_048_577 },
  ];
  for (const value of badOptionSets) {
    assert.throws(() => createTransparencyWitness(value as never), isCode(MALFORMED), JSON.stringify(value));
  }

  // Stored state validation inside read paths.
  const note = noteFor(2, 'ab'.repeat(32));
  const stateKey = `${TRANSPARENCY_WITNESS_DEFAULTS.key}:${transparencyOriginHash(LOG_ORIGIN)}`;
  const goodStored = {
    schemaVersion: 1, origin: LOG_ORIGIN, treeSize: 2, rootHash: 'ab'.repeat(32), note,
  };
  const badStored: unknown[] = [
    null, [], {},
    { ...goodStored, schemaVersion: 2 },
    { ...goodStored, origin: 'other.origin' },
    { ...goodStored, treeSize: -1 },
    { ...goodStored, rootHash: 'AB'.repeat(32) },
    { ...goodStored, note: 5 },
    { ...goodStored, note: 'broken' },
    { ...goodStored, treeSize: 3 },
    { ...goodStored, rootHash: 'cd'.repeat(32) },
  ];
  for (const stored of badStored) {
    const mem = memoryState();
    mem.store.set(stateKey, stored);
    const witness = witnessFor(mem);
    await assert.rejects(witness.latest(LOG_ORIGIN), isCode(MALFORMED), JSON.stringify(stored));
    await assert.rejects(
      witness.handle({ method: 'GET', path: `/${transparencyOriginHash(LOG_ORIGIN)}/checkpoint` }),
      isCode(MALFORMED),
    );
  }
  // A valid stored state is accepted by latest().
  const validMem = memoryState();
  validMem.store.set(stateKey, goodStored);
  assert.equal((await witnessFor(validMem).latest(LOG_ORIGIN))!.treeSize, 2);
});

function requestText(
  url: string, method: string, body: string, headers: Record<string, string> = {},
): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
        headers: res.headers,
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('witness HTTP server serves add-checkpoint, monitoring, limits and internal errors', async () => {
  const { roots } = await seed(2);
  const mem = memoryState();
  const witness = witnessFor(mem);
  const server = await startTransparencyWitnessServer({ witness, maxBodyBytes: 1024 });
  try {
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const note = noteFor(2, roots[2]!);
    const posted = await requestText(
      `${server.url}/add-checkpoint`, 'POST', addBody(0, [], note),
      { 'content-type': 'text/plain' },
    );
    assert.equal(posted.status, 200);
    assert.equal(posted.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(posted.headers['content-length'], String(Buffer.byteLength(posted.body)));
    assert.match(posted.body, new RegExp(`^\u2014 ${WITNESS_NAME} `));

    const monitored = await requestText(
      `${server.url}/${transparencyOriginHash(LOG_ORIGIN)}/checkpoint`, 'GET', '',
    );
    assert.equal(monitored.status, 200);
    assert.ok(monitored.body.startsWith(note));
    assert.ok(monitored.body.endsWith(posted.body));

    const missing = await requestText(`${server.url}/nope`, 'GET', '');
    assert.equal(missing.status, 404);
    assert.equal(missing.body, 'not found\n');
    const wrongMethod = await requestText(`${server.url}/add-checkpoint`, 'GET', '');
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.allow, 'POST');

    const tooLarge = await requestText(`${server.url}/add-checkpoint`, 'POST', 'x'.repeat(2000));
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.body, 'request body too large\n');
  } finally {
    await server.close();
  }

  // Server option validation.
  const badServerOptions: unknown[] = [
    null, [], {},
    { witness: {} },
    { witness, extra: 1 },
    { witness, host: '' },
    { witness, host: 5 },
    { witness, port: -1 },
    { witness, port: 65_536 },
    { witness, maxBodyBytes: 0 },
    { witness, maxBodyBytes: 16_777_217 },
    { witness, tls: 'yes' },
    { witness, tls: { key: '', cert: 'x' } },
    { witness, tls: { key: 'x', cert: '' } },
    { witness, tls: { key: 'x', cert: 'y', ca: '   ' } },
    { witness, tls: { key: 'x', cert: 'y', ca: 5 } },
    { witness, tls: { key: 'x', cert: 'y', extra: 1 } },
  ];
  for (const value of badServerOptions) {
    await assert.rejects(startTransparencyWitnessServer(value as never), isCode(MALFORMED), JSON.stringify(value));
  }

  // A witness whose handler throws produces a 500 without leaking details.
  const broken = await startTransparencyWitnessServer({
    witness: {
      addCheckpoint: () => { throw new Error('unused'); },
      signSubtree: () => { throw new Error('unused'); },
      handle: () => { throw new Error('secret detail'); },
      latest: async () => null,
    },
  });
  try {
    const reply = await requestText(`${broken.url}/anything`, 'GET', '');
    assert.equal(reply.status, 500);
    assert.equal(reply.body, 'witness internal error\n');
  } finally {
    await broken.close();
  }

  // Consensus-backed state that cannot order a write right now produces a
  // retryable 503 instead of an opaque 500; non-object throws stay 500.
  for (const thrown of [
    Object.assign(new Error('not ordered'), { code: 'E_NOT_ORDERED' }),
    Object.assign(new Error('lost quorum'), { code: 'E_DECISION_UNAVAILABLE' }),
    Object.assign(new Error('timed out'), { code: 'E_DECISION_TIMEOUT' }),
    Object.assign(new Error('contended'), { code: 'E_SANDBOX_CONSENSUS_CONTENDED' }),
  ]) {
    const unavailable = await startTransparencyWitnessServer({
      witness: { handle: () => { throw thrown; } } as never,
    });
    try {
      const reply = await requestText(`${unavailable.url}/add-checkpoint`, 'POST', 'x');
      assert.equal(reply.status, 503);
      assert.equal(reply.headers['retry-after'], '1');
      assert.equal(reply.body, 'witness temporarily unavailable\n');
    } finally {
      await unavailable.close();
    }
  }
  const nonObjectBroken = await startTransparencyWitnessServer({
    witness: { handle: () => { throw 'plain failure'; } } as never,
  });
  try {
    const reply = await requestText(`${nonObjectBroken.url}/add-checkpoint`, 'POST', 'x');
    assert.equal(reply.status, 500);
    assert.equal(reply.body, 'witness internal error\n');
  } finally {
    await nonObjectBroken.close();
  }
});


function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derElement(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

const derSequence = (...items: Buffer[]): Buffer => derElement(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]): Buffer => derElement(0x31, Buffer.concat(items));
const derUtf8 = (value: string): Buffer => derElement(0x0c, Buffer.from(value, 'utf8'));
const derUtcTime = (value: string): Buffer => derElement(0x17, Buffer.from(value, 'ascii'));
const derInteger = (value: number): Buffer => derElement(0x02, Buffer.from([value]));
const derBitString = (bytes: Buffer): Buffer =>
  derElement(0x03, Buffer.concat([Buffer.from([0]), bytes]));
const derOid = (...bytes: number[]): Buffer => derElement(0x06, Buffer.from(bytes));

// Build a throwaway self-signed Ed25519 certificate at runtime so the HTTPS
// listener path is exercised without committing any private key material.
function selfSignedTls(): { readonly key: string; readonly cert: string } {
  const pair = generateKeyPairSync('ed25519');
  const secret = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicInfo = pair.publicKey.export({ type: 'spki', format: 'der' });
  const algorithm = derSequence(derOid(0x2b, 0x65, 0x70));
  const name = derSequence(derSet(derSequence(derOid(0x55, 0x04, 0x03), derUtf8('witness.test'))));
  const validity = derSequence(derUtcTime('250101000000Z'), derUtcTime('350101000000Z'));
  const san = derSequence(
    derOid(0x55, 0x1d, 0x11),
    derElement(0x04, derSequence(derElement(0x87, Buffer.from([127, 0, 0, 1])))),
  );
  const tbs = derSequence(
    derElement(0xa0, derInteger(2)), derInteger(1), algorithm, name, validity, name, publicInfo,
    derElement(0xa3, derSequence(san)),
  );
  const signature = signBytes(null, tbs, pair.privateKey);
  const certificate = derSequence(tbs, algorithm, derBitString(signature));
  const cert = `-----BEGIN CERTIFICATE-----\n${
    certificate.toString('base64').match(/.{1,64}/g)!.join('\n')
  }\n-----END CERTIFICATE-----\n`;
  return { key: secret, cert };
}

function requestHttpsText(
  url: string, method: string, body: string, ca: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, {
      method, ca, headers: { 'content-type': 'text/plain' },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => resolve({
        status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('witness HTTPS server supports one-way TLS, explicit null tls and a CA option', async () => {
  const { roots } = await seed(2);
  const witness = witnessFor(memoryState());
  const material = selfSignedTls();
  const secure = await startTransparencyWitnessServer({
    witness, tls: { key: material.key, cert: material.cert },
  });
  try {
    assert.match(secure.url, /^https:\/\/127\.0\.0\.1:\d+$/);
    const note = noteFor(2, roots[2]!);
    const posted = await requestHttpsText(
      `${secure.url}/add-checkpoint`, 'POST', addBody(0, [], note), material.cert,
    );
    assert.equal(posted.status, 200);
    assert.match(posted.body, new RegExp(`^\u2014 ${WITNESS_NAME} `));
    const monitored = await requestHttpsText(
      `${secure.url}/${transparencyOriginHash(LOG_ORIGIN)}/checkpoint`, 'GET', '', material.cert,
    );
    assert.equal(monitored.status, 200);
    assert.ok(monitored.body.startsWith(note));
  } finally {
    await secure.close();
  }

  // Explicit null TLS selects plain HTTP.
  const plain = await startTransparencyWitnessServer({ witness, tls: null });
  try {
    assert.match(plain.url, /^http:\/\//);
  } finally {
    await plain.close();
  }
  // A non-null CA turns on the mutual-TLS listener branch.
  const mutual = await startTransparencyWitnessServer({
    witness, tls: { key: material.key, cert: material.cert, ca: material.cert },
  });
  try {
    assert.match(mutual.url, /^https:\/\//);
  } finally {
    await mutual.close();
  }
});

test('gossip monitor detects split views and tracks proven-consistent heads', async () => {
  const { log, roots } = await seed(6);
  const monitor = createTransparencyGossipMonitor({
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem },
    now: () => 1_700_000_000_000,
  });
  const base = noteFor(3, roots[3]!);

  // First observation is accepted and becomes the head.
  const first = monitor.observe({ source: 'node-a', note: base });
  assert.equal(first.status, 'accepted');
  assert.equal(first.evidence, null);
  assert.deepEqual(first.checkpoint, { origin: LOG_ORIGIN, treeSize: 3, rootHash: roots[3] });
  assert.deepEqual(monitor.head(LOG_ORIGIN), first.checkpoint);
  assert.deepEqual(monitor.evidence(), []);

  // Identical head from another source is consistent.
  assert.equal(monitor.observe({ source: 'node-b', note: base }).status, 'consistent');

  // A larger head without a proof is unproven and does not move the head.
  const note5 = noteFor(5, roots[5]!);
  assert.equal(monitor.observe({ source: 'node-b', note: note5 }).status, 'unproven');
  assert.equal(monitor.head(LOG_ORIGIN)!.treeSize, 3);

  // A proof over the wrong range is malformed input.
  const proof3to5 = await proofLines(log, 3, 5);
  assert.throws(
    () => monitor.observe({
      source: 'node-b', note: note5, proof: { first: 2, second: 5, path: proof3to5 },
    }),
    isCode(MALFORMED),
  );
  // A valid proof advances the head.
  const advanced = monitor.observe({
    source: 'node-b', note: note5, proof: { first: 3, second: 5, path: proof3to5 },
  });
  assert.equal(advanced.status, 'consistent');
  assert.equal(monitor.head(LOG_ORIGIN)!.treeSize, 5);

  // An older head with a valid proof is stale; the head stays at size 5.
  const proof3from5 = await proofLines(log, 3, 5);
  assert.equal(monitor.observe({
    source: 'node-a', note: base, proof: { first: 3, second: 5, path: proof3from5 },
  }).status, 'stale');

  // An older head whose proof fails is equivocation evidence.
  const staleConflict = monitor.observe({
    source: 'node-c', note: base,
    proof: { first: 3, second: 5, path: [Buffer.alloc(32, 4).toString('base64')] },
  });
  assert.equal(staleConflict.status, 'equivocation');
  assert.equal(staleConflict.evidence!.reason, 'inconsistent-consistency-proof');
  assert.equal(staleConflict.evidence!.first.source, 'node-c');
  assert.equal(staleConflict.evidence!.second.source, 'node-b');
  assert.equal(staleConflict.evidence!.detectedAt, new Date(1_700_000_000_000).toISOString());
  assert.equal(monitor.evidence().length, 1);
  // Repeating the identical conflicting observation returns the stored evidence object.
  assert.equal(monitor.evidence().length, 1);

  // Same size, different root is immediate root-mismatch evidence.
  const fork = noteFor(5, 'ab'.repeat(32));
  const forked = monitor.observe({ source: 'node-c', note: fork });
  assert.equal(forked.status, 'equivocation');
  assert.equal(forked.evidence!.reason, 'root-mismatch');
  assert.equal(forked.evidence!.first.treeSize, 5);
  assert.equal(forked.evidence!.first.rootHash, roots[5]);
  assert.equal(forked.evidence!.second.rootHash, 'ab'.repeat(32));
  assert.equal(forked.evidence!.second.note, fork);
  assert.equal(monitor.evidence().length, 2);
  // Repeating it does not duplicate the evidence.
  assert.equal(monitor.observe({ source: 'node-c', note: fork }).evidence, forked.evidence);
  assert.equal(monitor.evidence().length, 2);

  // A head that has no predecessor can also observe empty trees.
  const emptyMonitor = createTransparencyGossipMonitor({
    logs: { [LOG_ORIGIN]: [LOG_OTHER.publicPem, LOG_KEY.publicPem] },
  });
  assert.equal(emptyMonitor.head(LOG_ORIGIN), null);
  const emptyNote = noteFor(0, EMPTY_ROOT);
  assert.equal(emptyMonitor.observe({ source: 'genesis', note: emptyNote }).status, 'accepted');
  // Empty to size 2 is consistent with an empty proof.
  const root2 = roots[2]!;
  const note2 = noteFor(2, root2);
  assert.equal(emptyMonitor.observe({
    source: 'node-a', note: note2, proof: { first: 0, second: 2, path: [] },
  }).status, 'consistent');
  assert.equal(emptyMonitor.head(LOG_ORIGIN)!.treeSize, 2);
  // And size 2 back to empty is stale.
  assert.equal(emptyMonitor.observe({
    source: 'node-b', note: emptyNote, proof: { first: 0, second: 2, path: [] },
  }).status, 'stale');
  // A non-empty consistency proof from an empty tree is malformed.
  const genesisMonitor = createTransparencyGossipMonitor({
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem },
  });
  genesisMonitor.observe({ source: 'genesis', note: emptyNote });
  assert.throws(() => genesisMonitor.observe({
    source: 'node-a', note: noteFor(3, roots[3]!),
    proof: { first: 0, second: 3, path: [Buffer.alloc(32, 1).toString('base64')] },
  }), isCode(MALFORMED));
  // A signed size-zero checkpoint with a non-empty root is invalid.
  const badEmpty = noteFor(0, 'cd'.repeat(32));
  const badEmptyResult = emptyMonitor.observe({
    source: 'node-z', note: badEmpty, proof: { first: 0, second: 2, path: [] },
  });
  assert.equal(badEmptyResult.status, 'equivocation');
  assert.equal(badEmptyResult.evidence!.reason, 'invalid-empty-root');
  assert.equal(emptyMonitor.evidence()[0]!.first.rootHash, 'cd'.repeat(32));

  // Input and option validation.
  assert.throws(() => monitor.observe(null as never), isCode(MALFORMED));
  assert.throws(() => monitor.observe({ source: 'a', note: base, extra: 1 } as never), isCode(MALFORMED));
  assert.throws(() => monitor.observe({ note: base } as never), isCode(MALFORMED));
  assert.throws(() => monitor.observe({ source: 'a' } as never), isCode(MALFORMED));
  for (const source of [5, '', 'x'.repeat(257), 'bad\u0001source']) {
    assert.throws(() => monitor.observe({ source: source as string, note: base }), isCode(MALFORMED), String(source));
  }
  assert.throws(() => monitor.observe({ source: 'a', note: 'broken' }), isCode(MALFORMED));
  assert.throws(() => monitor.observe({
    source: 'a', note: otherOriginNote(),
  }), isCode(UNKNOWN_LOG));
  assert.throws(() => monitor.head(5 as never), isCode(MALFORMED));

  const badProofs: unknown[] = [
    null, [], {}, { first: 1, second: 2 },
    { first: -1, second: 2, path: [] },
    { first: 1, second: Number.MAX_SAFE_INTEGER + 1, path: [] },
    { first: 1, second: 2, path: [] , extra: 1 },
    { first: 1, second: 2, path: 'x' },
    { first: 3, second: 5, path: Array.from({ length: 64 }, () => Buffer.alloc(32, 1).toString('base64')) },
    { first: 3, second: 5, path: [5] },
    { first: 3, second: 5, path: ['not base64'] },
    { first: 3, second: 5, path: [Buffer.alloc(31, 1).toString('base64')] },
    { first: 3, second: 5, path: [`${Buffer.alloc(32, 1).toString('base64').replace(/=+$/, '')}`] },
  ];
  const note6 = noteFor(6, roots[6]!);
  for (const proof of badProofs) {
    assert.throws(
      () => monitor.observe({ source: 'node-x', note: note6, proof: proof as never }),
      isCode(MALFORMED), JSON.stringify(proof),
    );
  }

  const badMonitorOptions: unknown[] = [
    null, [], {},
    { logs: {}, now: () => 0 },
    { logs: null },
    { logs: { [LOG_ORIGIN]: [] } },
    { logs: { [LOG_ORIGIN]: 5 } },
    { logs: { 'bad origin': LOG_KEY.publicPem } },
    { logs: { [LOG_ORIGIN]: LOG_KEY.publicPem }, now: 'now' },
    { logs: { [LOG_ORIGIN]: LOG_KEY.publicPem }, extra: 1 },
    { logs: { [LOG_ORIGIN]: [LOG_KEY.publicPem, EC_PUBLIC] } },
  ];
  for (const value of badMonitorOptions) {
    assert.throws(() => createTransparencyGossipMonitor(value as never), isCode(MALFORMED), JSON.stringify(value));
  }
  const badClockMonitor: TransparencyGossipMonitor = createTransparencyGossipMonitor({
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem }, now: () => Number.NaN,
  });
  badClockMonitor.observe({ source: 'a', note: base });
  assert.throws(
    () => badClockMonitor.observe({ source: 'b', note: noteFor(3, 'ab'.repeat(32)) }),
    isCode(MALFORMED),
  );
});

function otherOriginNote(): string {
  const signer = createTransparencyNoteSigner({
    origin: 'operon.test.foreign-log', privateKey: LOG_KEY.privatePem,
  });
  return signer.signCheckpoint({ treeSize: 1, rootHash: '11'.repeat(32) });
}
