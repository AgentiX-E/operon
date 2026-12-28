import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  TRANSPARENCY_LIST_SCHEMA, TRANSPARENCY_LIST_LIMITS, TRANSPARENCY_LIST_ERRORS,
  TRANSPARENCY_WITNESS_ERRORS,
  parseTransparencyList, formatTransparencyList, verifyTransparencyListCheckpoint,
  encodeTransparencyVKey, encodeTransparencyMldsaVKey,
  createTransparencyNoteSigner, createTransparencyMldsaKeyPair,
  createTransparencyMldsaNoteSigner,
} from '../../dist/sandbox/index.js';

const MALFORMED = TRANSPARENCY_LIST_ERRORS.MALFORMED;
const UNKNOWN_LOG = TRANSPARENCY_LIST_ERRORS.UNKNOWN_LOG;
const FORGED = TRANSPARENCY_WITNESS_ERRORS.FORGED;

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const isCode = (code: string) => (error: unknown): boolean => codeOf(error) === code;

interface KeyPair {
  readonly privatePem: string;
  readonly publicPem: string;
}

function ed25519(): KeyPair {
  const pair = generateKeyPairSync('ed25519');
  return {
    privatePem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

const ED = ed25519();
const OTHER_ED = ed25519();
const ED_NAME = 'log.example/list-ed';
const ED_VKEY = encodeTransparencyVKey({
  role: 'log', name: ED_NAME, publicKey: ED.publicPem,
});
const WITNESS_VKEY = encodeTransparencyVKey({
  role: 'witness', name: 'witness.example/list-w', publicKey: ED.publicPem,
});
const PQ = createTransparencyMldsaKeyPair(new Uint8Array(32).fill(0x21));
const PQ_NAME = 'log.example/list-pq';
const PQ_VKEY = encodeTransparencyMldsaVKey({ name: PQ_NAME, publicKey: PQ.publicKey });

const CANONICAL_TEXT = [
  '#',
  '# List:      demo',
  '# Revision:  7',
  '#',
  'logs/v0',
  '',
  '# first log',
  `vkey ${ED_VKEY}`,
  'qpd 86400',
  'contact https://log.example/contact',
  '',
  `vkey ${PQ_VKEY}`,
  'origin custom.example/list-origin',
  '\tqpd 24',
  '\tcontact sysadmin (at) log.example',
].join('\n') + '\n';

const CANONICAL_FORMATTED = [
  'logs/v0',
  `vkey ${ED_VKEY}`,
  'qpd 86400',
  'contact https://log.example/contact',
  `vkey ${PQ_VKEY}`,
  'origin custom.example/list-origin',
  'qpd 24',
  'contact sysadmin (at) log.example',
].join('\n') + '\n';

function logBlock(count: number): string {
  const entries: string[] = [];
  for (let index = 0; index < count; index += 1) {
    entries.push(`vkey ${ED_VKEY}\norigin e-${index}\nqpd 1\ncontact ops-${index}`);
  }
  return `logs/v0\n${entries.join('\n')}\n`;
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

function tamperTreeSize(note: string, treeSize: number): string {
  const lines = note.slice(0, -1).split('\n');
  lines[1] = String(treeSize);
  return `${lines.join('\n')}\n`;
}

test('parseTransparencyList parses logs/v0 records, comments, and whitespace', () => {
  const list = parseTransparencyList(CANONICAL_TEXT);
  assert.equal(list.schema, TRANSPARENCY_LIST_SCHEMA);
  assert.equal(list.logs.length, 2);
  assert.equal(Object.isFrozen(list), true);
  assert.equal(Object.isFrozen(list.logs), true);
  const first = list.logs[0]!;
  assert.equal(first.key.keyType, 'ed25519');
  assert.equal(first.key.role, 'log');
  assert.equal(first.key.name, ED_NAME);
  assert.equal(first.origin, ED_NAME);
  assert.equal(first.explicitOrigin, false);
  assert.equal(first.qpd, 86400);
  assert.equal(first.contact, 'https://log.example/contact');
  assert.equal(Object.isFrozen(first), true);
  const second = list.logs[1]!;
  assert.equal(second.key.keyType, 'ml-dsa-44');
  assert.equal(second.key.role, 'log');
  assert.equal(second.key.name, PQ_NAME);
  assert.equal(second.origin, 'custom.example/list-origin');
  assert.equal(second.explicitOrigin, true);
  assert.equal(second.qpd, 24);
  assert.equal(second.contact, 'sysadmin (at) log.example');

  assert.deepEqual(parseTransparencyList('logs/v0'), {
    schema: 'logs/v0',
    logs: [],
  });
  assert.deepEqual(parseTransparencyList('  # comment\n\t\nlogs/v0\n\n'), {
    schema: 'logs/v0',
    logs: [],
  });

  const unicode = parseTransparencyList(
    `logs/v0\nvkey ${ED_VKEY}\norigin 日志.example/测试\nqpd 1\ncontact 运营团队\n`,
  );
  assert.equal(unicode.logs[0]!.origin, '日志.example/测试');
  assert.equal(unicode.logs[0]!.qpd, 1);
  assert.equal(unicode.logs[0]!.contact, '运营团队');

  const trailing = parseTransparencyList(
    `logs/v0\nvkey ${ED_VKEY}\nqpd 2147483647\ncontact ops  team\tpager #2  \n`,
  );
  assert.equal(trailing.logs[0]!.qpd, 2147483647);
  assert.equal(trailing.logs[0]!.contact, 'ops  team\tpager #2');

  const explicitName = parseTransparencyList(
    `logs/v0\nvkey ${ED_VKEY}\norigin ${ED_NAME}\nqpd 2\ncontact ops\n`,
  );
  assert.equal(explicitName.logs[0]!.explicitOrigin, true);
  assert.equal(explicitName.logs[0]!.origin, ED_NAME);

  // An explicit origin overrides the vkey key name, so that name stays free
  // for a second log that uses it as its default origin.
  const reused = parseTransparencyList(
    `logs/v0\nvkey ${ED_VKEY}\norigin explicit.example/one\nqpd 1\ncontact a\n`
    + `vkey ${ED_VKEY}\nqpd 2\ncontact b\n`,
  );
  assert.equal(reused.logs.length, 2);
  assert.equal(reused.logs[0]!.origin, 'explicit.example/one');
  assert.equal(reused.logs[1]!.origin, ED_NAME);
  assert.equal(reused.logs[1]!.explicitOrigin, false);
});

test('parseTransparencyList rejects malformed documents fail-closed', () => {
  for (const value of [null, undefined, 0, false, {}, []]) {
    assert.throws(() => parseTransparencyList(value), isCode(MALFORMED));
  }
  assert.throws(
    () => parseTransparencyList(`logs/v0\n${'a'.repeat(TRANSPARENCY_LIST_LIMITS.maxBytes)}`),
    isCode(MALFORMED),
  );
  assert.throws(() => parseTransparencyList('logs/v0\r\n'), isCode(MALFORMED));
  assert.throws(() => parseTransparencyList('logs/v0\n\u0000\n'), isCode(MALFORMED));
  assert.throws(() => parseTransparencyList('logs/v0\n# \ud800\n'), isCode(MALFORMED));
  assert.throws(
    () => parseTransparencyList(`logs/v0\n#${'a'.repeat(TRANSPARENCY_LIST_LIMITS.maxLineBytes)}\n`),
    isCode(MALFORMED),
  );

  // Header and stage ordering.
  for (const text of [
    '',
    '# only a comment\n',
    'logs/v1\n',
    'logs/v0 extra\n',
    'logs/v0\nlogs/v0\n',
    'logs/v0\ncontact ops\n',
    `logs/v0\nvkey ${ED_VKEY}\n`,
    `logs/v0\nvkey ${ED_VKEY}\norigin o\n`,
    `logs/v0\nvkey ${ED_VKEY}\nqpd 1\n`,
    `logs/v0\nvkey ${WITNESS_VKEY}\nqpd 1\ncontact c\n`,
  ]) {
    assert.throws(() => parseTransparencyList(text), isCode(MALFORMED), JSON.stringify(text));
  }

  // vkey and origin line shape.
  for (const line of [
    'vkey',
    'vkey a b',
    'vkey not-a-vkey',
  ]) {
    assert.throws(
      () => parseTransparencyList(`logs/v0\n${line}\nqpd 1\ncontact c\n`),
      isCode(MALFORMED), line,
    );
  }
  for (const line of [
    'origin',
    'origin a b',
    'origin bad+origin',
    `origin ${'a'.repeat(256)}`,
  ]) {
    assert.throws(
      () => parseTransparencyList(`logs/v0\nvkey ${ED_VKEY}\n${line}\nqpd 1\ncontact c\n`),
      isCode(MALFORMED), line,
    );
  }

  // qpd grammar and range.
  for (const line of [
    'qpd',
    'qpd 0',
    'qpd 01',
    'qpd -1',
    'qpd 1.5',
    'qpd 2a',
    'qpd 1 2',
    'qpd 2147483648',
    'qpd 99999999999999999999',
  ]) {
    assert.throws(
      () => parseTransparencyList(`logs/v0\nvkey ${ED_VKEY}\n${line}\ncontact c\n`),
      isCode(MALFORMED), line,
    );
  }

  // Line order within a record and missing contact.
  for (const text of [
    `logs/v0\nvkey ${ED_VKEY}\norigin o\norigin p\nqpd 1\ncontact c\n`,
    `logs/v0\nvkey ${ED_VKEY}\ncontact c\n`,
    `logs/v0\nvkey ${ED_VKEY}\nqpd 1\norigin o\ncontact c\n`,
    `logs/v0\nvkey ${ED_VKEY}\nqpd 1\nqpd 2\ncontact c\n`,
    `logs/v0\nvkey ${ED_VKEY}\nqpd 1\ncontact\n`,
    `logs/v0\nvkey ${ED_VKEY}\nqpd 1\ncontact   \n`,
  ]) {
    assert.throws(() => parseTransparencyList(text), isCode(MALFORMED), JSON.stringify(text));
  }

  // Duplicate origins, whether defaulted or explicit.
  for (const text of [
    `logs/v0\nvkey ${ED_VKEY}\nqpd 1\ncontact a\nvkey ${ED_VKEY}\nqpd 2\ncontact b\n`,
    `logs/v0\nvkey ${ED_VKEY}\norigin dup.example/x\nqpd 1\ncontact a\n`
      + `vkey ${ED_VKEY}\norigin dup.example/x\nqpd 2\ncontact b\n`,
  ]) {
    assert.throws(() => parseTransparencyList(text), isCode(MALFORMED), JSON.stringify(text));
  }

  const max = parseTransparencyList(logBlock(TRANSPARENCY_LIST_LIMITS.maxLogs));
  assert.equal(max.logs.length, TRANSPARENCY_LIST_LIMITS.maxLogs);
  assert.equal(max.logs[max.logs.length - 1]!.origin, `e-${TRANSPARENCY_LIST_LIMITS.maxLogs - 1}`);
  assert.throws(
    () => parseTransparencyList(logBlock(TRANSPARENCY_LIST_LIMITS.maxLogs + 1)),
    isCode(MALFORMED),
  );
});

test('formatTransparencyList canonicalizes parsed lists and rejects broken models', () => {
  const parsed = parseTransparencyList(CANONICAL_TEXT);
  assert.equal(formatTransparencyList(parsed), CANONICAL_FORMATTED);
  assert.deepEqual(parseTransparencyList(formatTransparencyList(parsed)), parsed);
  assert.equal(formatTransparencyList(parseTransparencyList('logs/v0\n')), 'logs/v0\n');

  const explicit = parseTransparencyList(
    `logs/v0\nvkey ${ED_VKEY}\norigin ${ED_NAME}\nqpd 3\ncontact ops\tteam\n`,
  );
  assert.equal(
    formatTransparencyList(explicit),
    `logs/v0\nvkey ${ED_VKEY}\norigin ${ED_NAME}\nqpd 3\ncontact ops\tteam\n`,
  );
  assert.deepEqual(parseTransparencyList(formatTransparencyList(explicit)), explicit);

  // Hand-built minimal models are canonicalized through the vkey text.
  assert.equal(
    formatTransparencyList({
      schema: TRANSPARENCY_LIST_SCHEMA,
      logs: [{
        key: { text: ED_VKEY }, origin: ED_NAME, explicitOrigin: false, qpd: 5, contact: 'ops',
      }],
    }),
    `logs/v0\nvkey ${ED_VKEY}\nqpd 5\ncontact ops\n`,
  );

  const entry = (): Record<string, unknown> => ({
    key: { text: ED_VKEY }, origin: ED_NAME, explicitOrigin: false, qpd: 1, contact: 'ops',
  });
  const withEntries = (entries: unknown[]): unknown => ({
    schema: TRANSPARENCY_LIST_SCHEMA, logs: entries,
  });
  for (const broken of [
    null,
    [],
    { schema: 'logs/v1', logs: [] },
    { schema: TRANSPARENCY_LIST_SCHEMA, logs: {} },
    withEntries(new Array(TRANSPARENCY_LIST_LIMITS.maxLogs + 1).fill(entry())),
    withEntries([null]),
    withEntries([{ explicitOrigin: false, origin: ED_NAME, qpd: 1, contact: 'ops' }]),
    withEntries([{ key: {}, origin: ED_NAME, explicitOrigin: false, qpd: 1, contact: 'ops' }]),
    withEntries([{ key: { text: 5 }, origin: ED_NAME, explicitOrigin: false, qpd: 1, contact: 'ops' }]),
    withEntries([{ ...entry(), key: { text: WITNESS_VKEY } }]),
    withEntries([{ ...entry(), explicitOrigin: 'false' }]),
    withEntries([{ ...entry(), origin: 'other.example/x' }]),
    withEntries([{ ...entry(), explicitOrigin: true, origin: 5 }]),
    withEntries([{ ...entry(), explicitOrigin: true, origin: 'bad+origin' }]),
    withEntries([entry(), entry()]),
    withEntries([{ ...entry(), qpd: 0 }]),
    withEntries([{ ...entry(), qpd: 2147483648 }]),
    withEntries([{ ...entry(), qpd: 1.5 }]),
    withEntries([{ ...entry(), qpd: '5' }]),
    withEntries([{ ...entry(), contact: '' }]),
    withEntries([{ ...entry(), contact: 7 }]),
    withEntries([{ ...entry(), contact: ' leading' }]),
    withEntries([{ ...entry(), contact: 'trailing ' }]),
    withEntries([{ ...entry(), contact: 'line\nbreak' }]),
    withEntries([{ ...entry(), contact: 'ctrl\u0001char' }]),
    withEntries([{ ...entry(), contact: 'x'.repeat(TRANSPARENCY_LIST_LIMITS.maxLineBytes) }]),
  ]) {
    assert.throws(() => formatTransparencyList(broken), isCode(MALFORMED));
  }
});

test('verifyTransparencyListCheckpoint verifies listed Ed25519 and ML-DSA-44 logs', () => {
  const NOW_SECONDS = 1_700_000_000;
  const NOW_MS = NOW_SECONDS * 1000;
  const edSigner = createTransparencyNoteSigner({ origin: ED_NAME, privateKey: ED.privatePem });
  const edNote = edSigner.signCheckpoint({ treeSize: 7, rootHash: 'ab'.repeat(32) });
  const list = parseTransparencyList(
    `logs/v0\nvkey ${ED_VKEY}\nqpd 100\ncontact ops@example\n`
    + `vkey ${PQ_VKEY}\nqpd 10\ncontact pq@example\n`,
  );
  const ed = verifyTransparencyListCheckpoint(edNote, list);
  assert.equal(Object.isFrozen(ed), true);
  assert.equal(ed.checkpoint.treeSize, 7);
  assert.equal(ed.checkpoint.rootHash, 'ab'.repeat(32));
  assert.equal(ed.logOrigin, ED_NAME);
  assert.equal(ed.log.origin, ED_NAME);
  assert.equal(ed.log.qpd, 100);
  assert.deepEqual(ed.logSignerKeyIds, [edSigner.keyId]);

  const pqSigner = createTransparencyMldsaNoteSigner({
    origin: PQ_NAME, secretKey: PQ.secretKey, now: () => NOW_MS,
  });
  const pqNote = pqSigner.signCheckpoint({ treeSize: 5, rootHash: '12'.repeat(32) });
  const pq = verifyTransparencyListCheckpoint(pqNote, list, { now: () => NOW_MS });
  assert.equal(pq.checkpoint.treeSize, 5);
  assert.equal(pq.logOrigin, PQ_NAME);
  assert.equal(pq.log.key.keyType, 'ml-dsa-44');
  assert.deepEqual(pq.logSignerKeyIds, [pqSigner.keyId]);

  // An unrelated cosignature line is ignored while the listed log verifies.
  const cosigned = edNote + `\u2014 stranger.example/w1 ${Buffer.from([1, 2, 3, 4]).toString('base64')}\n`;
  assert.deepEqual(verifyTransparencyListCheckpoint(cosigned, list).logSignerKeyIds, [edSigner.keyId]);

  // An explicit origin may differ from the vkey key name.
  const alias = ed25519();
  const aliasOrigin = 'alias.example/list';
  const aliasVkey = encodeTransparencyVKey({
    role: 'log', name: 'keyname.example/list', publicKey: alias.publicPem,
  });
  const aliasSigner = createTransparencyNoteSigner({
    origin: aliasOrigin, privateKey: alias.privatePem,
  });
  const aliasNote = aliasSigner.signCheckpoint({ treeSize: 1, rootHash: 'cd'.repeat(32) });
  const aliasList = parseTransparencyList(
    `logs/v0\nvkey ${aliasVkey}\norigin ${aliasOrigin}\nqpd 1\ncontact c\n`,
  );
  const verified = verifyTransparencyListCheckpoint(aliasNote, aliasList);
  assert.equal(verified.logOrigin, aliasOrigin);
  assert.equal(verified.log.origin, aliasOrigin);
  assert.equal(verified.log.explicitOrigin, true);
  assert.deepEqual(verified.logSignerKeyIds, [aliasSigner.keyId]);
});

test('verifyTransparencyListCheckpoint rejects unlisted, forged, and malformed inputs', () => {
  const NOW_SECONDS = 1_700_000_000;
  const NOW_MS = NOW_SECONDS * 1000;
  const edSigner = createTransparencyNoteSigner({ origin: ED_NAME, privateKey: ED.privatePem });
  const note = edSigner.signCheckpoint({ treeSize: 3, rootHash: 'ef'.repeat(32) });
  const list = parseTransparencyList(`logs/v0\nvkey ${ED_VKEY}\nqpd 10\ncontact ops\n`);

  assert.throws(
    () => verifyTransparencyListCheckpoint(note, parseTransparencyList('logs/v0\n')),
    isCode(UNKNOWN_LOG),
  );
  const pqOnly = parseTransparencyList(`logs/v0\nvkey ${PQ_VKEY}\nqpd 10\ncontact pq\n`);
  assert.throws(() => verifyTransparencyListCheckpoint(note, pqOnly), isCode(UNKNOWN_LOG));

  assert.throws(() => verifyTransparencyListCheckpoint('not a note', list), isCode(MALFORMED));
  assert.throws(
    () => verifyTransparencyListCheckpoint(note, { schema: TRANSPARENCY_LIST_SCHEMA, logs: 'x' }),
    isCode(MALFORMED),
  );
  assert.throws(() => verifyTransparencyListCheckpoint(note, null), isCode(MALFORMED));

  // Tampered signature payload, tampered body, and wrong listed keys.
  assert.throws(() => verifyTransparencyListCheckpoint(tamperLastByte(note, ED_NAME), list), isCode(FORGED));
  assert.throws(() => verifyTransparencyListCheckpoint(tamperTreeSize(note, 4), list), isCode(FORGED));
  const wrongKey = parseTransparencyList(
    `logs/v0\nvkey ${encodeTransparencyVKey({ role: 'log', name: ED_NAME, publicKey: OTHER_ED.publicPem })}\n`
    + 'qpd 10\ncontact ops\n',
  );
  assert.throws(() => verifyTransparencyListCheckpoint(note, wrongKey), isCode(FORGED));
  const crossAlgorithmEd = parseTransparencyList(
    `logs/v0\nvkey ${encodeTransparencyMldsaVKey({ name: ED_NAME, publicKey: PQ.publicKey })}\n`
    + 'qpd 10\ncontact ops\n',
  );
  assert.throws(() => verifyTransparencyListCheckpoint(note, crossAlgorithmEd), isCode(FORGED));
  const crossAlgorithmPq = parseTransparencyList(
    `logs/v0\nvkey ${encodeTransparencyVKey({ role: 'log', name: PQ_NAME, publicKey: OTHER_ED.publicPem })}\n`
    + 'qpd 10\ncontact ops\n',
  );
  const pqSigner = createTransparencyMldsaNoteSigner({
    origin: PQ_NAME, secretKey: PQ.secretKey, now: () => NOW_MS,
  });
  const pqNote = pqSigner.signCheckpoint({ treeSize: 2, rootHash: '34'.repeat(32) });
  assert.throws(() => verifyTransparencyListCheckpoint(pqNote, crossAlgorithmPq, { now: () => NOW_MS }), isCode(FORGED));
  const pqList = parseTransparencyList(`logs/v0\nvkey ${PQ_VKEY}\nqpd 10\ncontact pq\n`);
  assert.throws(() => verifyTransparencyListCheckpoint(tamperLastByte(pqNote, PQ_NAME), pqList, { now: () => NOW_MS }), isCode(FORGED));
  assert.throws(() => verifyTransparencyListCheckpoint(tamperTreeSize(pqNote, 1), pqList, { now: () => NOW_MS }), isCode(FORGED));
  const otherPq = createTransparencyMldsaKeyPair(new Uint8Array(32).fill(0x22));
  const wrongPq = parseTransparencyList(
    `logs/v0\nvkey ${encodeTransparencyMldsaVKey({ name: PQ_NAME, publicKey: otherPq.publicKey })}\n`
    + 'qpd 10\ncontact pq\n',
  );
  assert.throws(() => verifyTransparencyListCheckpoint(pqNote, wrongPq, { now: () => NOW_MS }), isCode(FORGED));

  // ML-DSA future-skew handling with the shared verification options.
  const futureSigner = createTransparencyMldsaNoteSigner({
    origin: PQ_NAME, secretKey: PQ.secretKey, now: () => NOW_MS + 600_000,
  });
  const futureNote = futureSigner.signCheckpoint({ treeSize: 2, rootHash: '56'.repeat(32) });
  assert.throws(() => verifyTransparencyListCheckpoint(futureNote, pqList, { now: () => NOW_MS }), isCode(FORGED));
  assert.throws(
    () => verifyTransparencyListCheckpoint(futureNote, pqList, { now: () => NOW_MS, maxFutureSkewSeconds: 599 }),
    isCode(FORGED),
  );
  assert.deepEqual(
    verifyTransparencyListCheckpoint(futureNote, pqList, { now: () => NOW_MS, maxFutureSkewSeconds: 600 }).logSignerKeyIds,
    [futureSigner.keyId],
  );
  assert.deepEqual(
    verifyTransparencyListCheckpoint(futureNote, pqList, { now: () => NOW_MS + 600_000 }).logSignerKeyIds,
    [futureSigner.keyId],
  );

  // Verification option validation.
  for (const options of [
    [],
    'options',
    { future: true },
    { now: 5 },
    { maxFutureSkewSeconds: -1 },
    { maxFutureSkewSeconds: 1.5 },
    { maxFutureSkewSeconds: '60' },
    { maxFutureSkewSeconds: 86_401 },
  ]) {
    assert.throws(
      () => verifyTransparencyListCheckpoint(pqNote, pqList, options as never),
      isCode(MALFORMED),
    );
  }
  assert.throws(
    () => verifyTransparencyListCheckpoint(pqNote, pqList, { now: () => Number.NaN }),
    isCode(MALFORMED),
  );
  assert.deepEqual(
    verifyTransparencyListCheckpoint(pqNote, pqList, { now: () => NOW_MS, maxFutureSkewSeconds: 86_400 }).logSignerKeyIds,
    [pqSigner.keyId],
  );
});
