import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import {
  TRANSPARENCY_WITNESS_ERRORS,
  TRANSPARENCY_WITNESS_STATUS,
  TRANSPARENCY_MLDSA_ERRORS,
  createTransparencyLog,
  createTransparencySigner,
  createTransparencyNoteSigner,
  createTransparencyCosigner,
  createTransparencyMldsaKeyPair,
  createTransparencyMldsaCosigner,
  transparencyMldsaKeyId,
  parseTransparencySignedNote,
  verifyTransparencyLogSignatures,
  verifyTransparencyMldsaCosignatures,
  verifyTransparencyMldsaCosignatureLine,
  verifyTransparencyMldsaSubtreeCosignature,
  createTransparencyWitness,
  startTransparencyWitnessServer,
} from '../../dist/sandbox/index.js';

const MALFORMED = TRANSPARENCY_WITNESS_ERRORS.MALFORMED;
const FORGED = TRANSPARENCY_WITNESS_ERRORS.FORGED;
const MLDSA_MALFORMED = TRANSPARENCY_MLDSA_ERRORS.MALFORMED;
const MLDSA_FORGED = TRANSPARENCY_MLDSA_ERRORS.FORGED;
const STATUS = TRANSPARENCY_WITNESS_STATUS;

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const isCode = (code: string) => (error: unknown): boolean => codeOf(error) === code;

const EM_DASH = '\u2014';
const NODE_PREFIX = Buffer.from([0x01]);
const EMPTY_HASH = createHash('sha256').digest();
const LOG_ORIGIN = 'operon.test.sign-subtree-log';
const WITNESS_NAME = 'witness.example/pq1';
const NOW_SECONDS = 1_700_000_000;
const NOW_MS = NOW_SECONDS * 1000;

function keyPair(): { readonly privatePem: string; readonly publicPem: string } {
  const pair = generateKeyPairSync('ed25519');
  return {
    privatePem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

const LOG_KEY = keyPair();
const LOG_OTHER = keyPair();
const WITNESS_PAIR = createTransparencyMldsaKeyPair(new Uint8Array(32).fill(0x41));
const WITNESS_OTHER_PAIR = createTransparencyMldsaKeyPair(new Uint8Array(32).fill(0x42));
const LOGS = { [LOG_ORIGIN]: LOG_KEY.publicPem };

const JSON_SIGNER = createTransparencySigner({
  logId: LOG_ORIGIN, keyId: 'log-key-1', privateKey: LOG_KEY.privatePem,
});
const NOTE_SIGNER = createTransparencyNoteSigner({
  origin: LOG_ORIGIN, privateKey: LOG_KEY.privatePem,
});

function witnessCosigner(now = NOW_SECONDS) {
  return createTransparencyMldsaCosigner({
    name: WITNESS_NAME,
    secretKey: WITNESS_PAIR.secretKey,
    now: () => now * 1000,
  });
}

interface MemoryState {
  readonly state: {
    read<T>(key: string): Promise<T | undefined>;
    compareAndSet<T>(
      key: string, expect: T | undefined, next: T,
    ): Promise<{ applied: boolean; value: T | undefined; attempts: number }>;
  };
}

function memoryState(): MemoryState {
  const store = new Map<string, unknown>();
  return {
    state: {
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
    },
  };
}

interface Seeded {
  readonly mem: MemoryState;
  readonly log: ReturnType<typeof createTransparencyLog>;
  readonly roots: readonly string[];
  readonly leaves: readonly string[];
}

async function seed(count: number): Promise<Seeded> {
  const mem = memoryState();
  const log = createTransparencyLog({ log: mem.state, signer: JSON_SIGNER, key: 'test.log' });
  const roots: string[] = [EMPTY_HASH.toString('hex')];
  const leaves: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const result = await log.append({ kind: 'audit.event', payload: { n: index } });
    roots.push(result.rootHash);
    leaves.push(result.leafHash);
  }
  return { mem, log, roots, leaves };
}

function base64Hex(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64');
}

function addBody(oldSize: number, proof: readonly string[], note: string): string {
  return [`old ${oldSize}`, ...proof, '', note].join('\n');
}

function sha256(parts: readonly Buffer[]): Buffer {
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part);
  return digest.digest();
}

function nodeHash(left: Buffer, right: Buffer): Buffer {
  return sha256([NODE_PREFIX, left, right]);
}

function largestPowerOfTwoBelow(value: number): number {
  let power = 1;
  while (power * 2 < value) power *= 2;
  return power;
}

function mthRange(leaves: readonly Buffer[], start: number, end: number): Buffer {
  const count = end - start;
  if (count === 1) return leaves[start]!;
  const split = largestPowerOfTwoBelow(count);
  return nodeHash(
    mthRange(leaves, start, start + split),
    mthRange(leaves, start + split, end),
  );
}

function subtreeSubproof(
  leaves: readonly Buffer[], start: number, end: number, complete: boolean,
): Buffer[] {
  const n = leaves.length;
  if (start === 0 && end === n) return complete ? [] : [mthRange(leaves, 0, n)];
  if (start === end) return [];
  const k = largestPowerOfTwoBelow(n);
  if (end <= k) {
    return [
      ...subtreeSubproof(leaves.slice(0, k), start, end, complete),
      mthRange(leaves, k, n),
    ];
  }
  if (k <= start) {
    return [
      ...subtreeSubproof(leaves.slice(k), start - k, end - k, complete),
      mthRange(leaves, 0, k),
    ];
  }
  return [
    ...subtreeSubproof(leaves.slice(k), 0, end - k, false),
    mthRange(leaves, 0, k),
  ];
}

function subtreeProof(leaves: readonly Buffer[], start: number, end: number): string[] {
  if (start === end) return [];
  return subtreeSubproof(leaves, start, end, true).map((node) => node.toString('hex'));
}

function subtreeHashHex(leaves: readonly Buffer[], start: number, end: number): string {
  return start === end ? EMPTY_HASH.toString('hex') : mthRange(leaves, start, end).toString('hex');
}

function signSubtreeBody(
  start: number, end: number, hashHex: string, proof: readonly string[], checkpoint: string,
): string {
  return [
    `subtree ${start} ${end}`,
    base64Hex(hashHex),
    ...proof.map(base64Hex),
    '',
    checkpoint,
  ].join('\n');
}

function referenceCheckpoint(storedNote: string, name: string): string {
  const parsed = parseTransparencySignedNote(storedNote);
  const signature = parsed.signatures.find((entry) => entry.name === name)!;
  return `${parsed.body}\n${EM_DASH} ${signature.name} ${signature.signature}\n`;
}

function tamperWitnessLine(note: string, name: string): string {
  const prefix = `${EM_DASH} ${name} `;
  const lines = note.slice(0, -1).split('\n');
  const index = lines.findIndex((line) => line.startsWith(prefix));
  assert.notEqual(index, -1);
  const payload = Buffer.from(lines[index]!.slice(prefix.length), 'base64');
  payload[payload.length - 1] = payload[payload.length - 1]! ^ 0x01;
  lines[index] = `${prefix}${payload.toString('base64')}`;
  return `${lines.join('\n')}\n`;
}

function lineWithPayload(name: string, payload: Buffer): string {
  return `${EM_DASH} ${name} ${payload.toString('base64')}\n`;
}

function requestText(
  url: string, method: string, body?: string,
): Promise<{ readonly status: number; readonly headers: Record<string, string | string[] | undefined>; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'text/plain' },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('ML-DSA-44 witnesses cosign checkpoints and persist monitor state', async () => {
  const { mem, log, roots } = await seed(8);
  const cosigner = witnessCosigner();
  const witness = createTransparencyWitness({
    state: mem.state, logs: LOGS, cosigner, key: 'test.witness',
  });
  const note6 = NOTE_SIGNER.signCheckpoint({ treeSize: 6, rootHash: roots[6]! });
  const accepted = await witness.addCheckpoint(addBody(0, [], note6));
  assert.equal(accepted.status, STATUS.OK);
  assert.equal(accepted.headers['content-type'], 'text/plain; charset=utf-8');
  assert.match(accepted.body, /^\u2014 witness\.example\/pq1 [A-Za-z0-9+/]+=*\n$/);
  const cosigned = parseTransparencySignedNote(note6 + accepted.body);
  assert.deepEqual(
    verifyTransparencyMldsaCosignatures(cosigned, { [WITNESS_NAME]: WITNESS_PAIR.publicKey }, {
      now: () => NOW_MS,
    }),
    [{ name: WITNESS_NAME, keyId: cosigner.keyId, timestamp: NOW_SECONDS }],
  );
  assert.deepEqual(
    verifyTransparencyLogSignatures(cosigned, LOGS).signerKeyIds,
    [cosigned.signatures[0]!.keyId],
  );

  const stored = await witness.latest(LOG_ORIGIN);
  assert.notEqual(stored, null);
  assert.equal(stored!.treeSize, 6);
  assert.equal(stored!.rootHash, roots[6]);
  assert.equal(stored!.note, note6 + accepted.body);
  const parsedStored = parseTransparencySignedNote(stored!.note);
  assert.equal(parsedStored.signatures.length, 2);
  assert.equal(
    verifyTransparencyMldsaCosignatures(parsedStored, { [WITNESS_NAME]: WITNESS_PAIR.publicKey }, {
      now: () => NOW_MS,
    }).length,
    1,
  );

  const proof = (await log.consistencyProof(6, 8)).path.map(base64Hex);
  const note8 = NOTE_SIGNER.signCheckpoint({ treeSize: 8, rootHash: roots[8]! });
  const advanced = await witness.addCheckpoint(addBody(6, proof, note8));
  assert.equal(advanced.status, STATUS.OK);
  const latest = await witness.latest(LOG_ORIGIN);
  assert.equal(latest!.treeSize, 8);
  assert.equal(
    verifyTransparencyMldsaCosignatures(
      parseTransparencySignedNote(latest!.note), { [WITNESS_NAME]: WITNESS_PAIR.publicKey },
      { now: () => NOW_MS },
    ).length,
    1,
  );

  const stale = await witness.addCheckpoint(addBody(0, [], note6));
  assert.equal(stale.status, STATUS.CONFLICT);
  assert.equal(stale.headers['content-type'], 'text/x.tlog.size');
  assert.equal(stale.body, '8\n');
  const inconsistent = await witness.addCheckpoint(addBody(8, [base64Hex('55'.repeat(32))], note8));
  assert.equal(inconsistent.status, STATUS.UNPROCESSABLE);
  const unknown = await witness.addCheckpoint(addBody(0, [], createTransparencyNoteSigner({
    origin: 'other.example/log', privateKey: LOG_OTHER.privatePem,
  }).signCheckpoint({ treeSize: 8, rootHash: roots[8]! })));
  assert.equal(unknown.status, STATUS.NOT_FOUND);
  const forgedNote = createTransparencyNoteSigner({
    origin: LOG_ORIGIN, privateKey: LOG_OTHER.privatePem,
  }).signCheckpoint({ treeSize: 8, rootHash: roots[8]! });
  const forged = await witness.addCheckpoint(addBody(8, [], forgedNote));
  assert.equal(forged.status, STATUS.FORBIDDEN);
});

test('witness cosigner configuration validates ML-DSA-44 and Ed25519 shapes strictly', async () => {
  const { mem, roots } = await seed(4);
  const cosigner = witnessCosigner();
  const note = NOTE_SIGNER.signCheckpoint({ treeSize: 4, rootHash: roots[4]! });
  const fresh = () => createTransparencyWitness({
    state: mem.state, logs: LOGS, cosigner, key: `test.witness.${Math.random()}`,
  });

  const withoutSubtree = { ...cosigner };
  delete (withoutSubtree as { cosignSubtree?: unknown }).cosignSubtree;
  assert.throws(
    () => createTransparencyWitness({
      state: mem.state, logs: LOGS, cosigner: withoutSubtree,
    }),
    isCode(MALFORMED),
  );
  assert.throws(
    () => createTransparencyWitness({
      state: mem.state, logs: LOGS, cosigner: { ...cosigner, keyId: '00000000' },
    }),
    isCode(MALFORMED),
  );
  const ed25519 = createTransparencyCosigner({
    name: WITNESS_NAME, privateKey: keyPair().privatePem, now: () => NOW_MS,
  });
  assert.throws(
    () => createTransparencyWitness({
      state: mem.state, logs: LOGS, cosigner: { ...ed25519, cosignSubtree: () => 'x' },
    }),
    isCode(MALFORMED),
  );
  assert.throws(
    () => createTransparencyWitness({
      state: mem.state, logs: LOGS, cosigner: { ...cosigner, publicKey: 42 },
    }),
    isCode(MALFORMED),
  );
  assert.throws(
    () => createTransparencyWitness({
      state: mem.state, logs: LOGS, cosigner: { ...cosigner, publicKey: WITNESS_PAIR.publicKey.toUpperCase() },
    }),
    isCode(MALFORMED),
  );
  assert.throws(
    () => createTransparencyWitness({
      state: mem.state, logs: LOGS, cosigner: { ...cosigner, extra: true },
    }),
    isCode(MALFORMED),
  );
  assert.throws(
    () => createTransparencyWitness({
      state: mem.state, logs: LOGS, cosigner: { ...cosigner, cosign: 'sign' },
    }),
    isCode(MALFORMED),
  );

  // A cosigner that returns a malformed line is refused.
  const badLine = createTransparencyWitness({
    state: mem.state, logs: LOGS, key: 'test.bad-line',
    cosigner: { ...cosigner, cosign: () => 'garbage' },
  });
  await assert.rejects(badLine.addCheckpoint(addBody(0, [], note)), isCode(MALFORMED));
  const wrongPrefix = createTransparencyWitness({
    state: mem.state, logs: LOGS, key: 'test.wrong-prefix',
    cosigner: { ...cosigner, cosign: () => `${EM_DASH} other.example/w ${'A'.repeat(3228)}\n` },
  });
  await assert.rejects(wrongPrefix.addCheckpoint(addBody(0, [], note)), isCode(MALFORMED));
  const nonDsaLine = createTransparencyWitness({
    state: mem.state, logs: LOGS, key: 'test.non-canonical',
    cosigner: { ...cosigner, cosign: () => lineWithPayload(WITNESS_NAME, Buffer.alloc(12)) },
  });
  await assert.rejects(nonDsaLine.addCheckpoint(addBody(0, [], note)), isCode(MALFORMED));
  const throwing = createTransparencyWitness({
    state: mem.state, logs: LOGS, key: 'test.throwing',
    cosigner: { ...cosigner, cosign: () => { throw new Error('boom'); } },
  });
  await assert.rejects(throwing.addCheckpoint(addBody(0, [], note)), isCode(MALFORMED));

  // A valid cosigner with a broken subtree cosigner is refused at sign-subtree.
  const good = fresh();
  const accepted = await good.addCheckpoint(addBody(0, [], note));
  assert.equal(accepted.status, STATUS.OK);
  const reference = referenceCheckpoint(
    (await good.latest(LOG_ORIGIN))!.note, WITNESS_NAME,
  );
  const leaves = (await seed(4)).leaves.map((leaf) => Buffer.from(leaf, 'hex'));
  const body = signSubtreeBody(0, 4, roots[4]!, subtreeProof(leaves, 0, 4), reference);
  for (const cosignSubtree of [
    () => 42,
    () => 'AAAA',
    () => { throw new Error('boom'); },
  ]) {
    const witness = createTransparencyWitness({
      state: mem.state, logs: LOGS, key: `test.subtree.${Math.random()}`,
      cosigner: { ...cosigner, cosignSubtree },
    });
    await assert.rejects(witness.signSubtree(body), isCode(MALFORMED));
  }
  assert.equal((await good.signSubtree(body)).status, STATUS.OK);
});

test('sign-subtree signs every valid subtree and serves the C2SP HTTP surface', async () => {
  const { mem, roots, leaves: leafHexes } = await seed(14);
  const leaves = leafHexes.map((leaf) => Buffer.from(leaf, 'hex'));
  const cosigner = witnessCosigner();
  const witness = createTransparencyWitness({
    state: mem.state, logs: LOGS, cosigner, key: 'test.witness.http',
  });
  const note = NOTE_SIGNER.signCheckpoint({ treeSize: 14, rootHash: roots[14]! });
  const accepted = await witness.addCheckpoint(addBody(0, [], note));
  assert.equal(accepted.status, STATUS.OK);
  const reference = referenceCheckpoint((await witness.latest(LOG_ORIGIN))!.note, WITNESS_NAME);

  const validRanges: Array<readonly [number, number]> = [];
  for (let start = 0; start <= 14; start += 1) {
    for (let end = start; end <= 14; end += 1) {
      const size = end - start;
      let power = 1;
      while (power < size) power *= 2;
      if (start % power === 0) validRanges.push([start, end]);
    }
  }
  assert.ok(validRanges.length > 40);
  let lastBody = '';
  for (const [start, end] of validRanges) {
    const hashHex = subtreeHashHex(leaves, start, end);
    const body = signSubtreeBody(start, end, hashHex, subtreeProof(leaves, start, end), reference);
    const response = await witness.signSubtree(body);
    assert.equal(response.status, STATUS.OK, `[${start}, ${end})`);
    assert.equal(response.headers['content-type'], 'text/plain; charset=utf-8');
    assert.match(response.body, /^[A-Za-z0-9+/]+=*\n$/);
    const signature = response.body.slice(0, -1);
    assert.equal(Buffer.from(signature, 'base64').toString('base64'), signature);
    const verified = verifyTransparencyMldsaSubtreeCosignature({
      name: WITNESS_NAME,
      publicKey: WITNESS_PAIR.publicKey,
      origin: LOG_ORIGIN,
      start,
      end,
      hash: hashHex,
      signature,
    });
    assert.equal(verified.name, WITNESS_NAME);
    assert.equal(verified.start, start);
    assert.equal(verified.end, end);
    assert.equal(verified.hash, hashHex);
    assert.equal(verified.origin, LOG_ORIGIN);
    assert.equal(verified.keyId, cosigner.keyId);
    lastBody = response.body;
  }

  const body = signSubtreeBody(8, 13, subtreeHashHex(leaves, 8, 13), subtreeProof(leaves, 8, 13), reference);
  const direct = await witness.signSubtree(body);
  assert.equal(direct.status, STATUS.OK);
  const handled = await witness.handle({ method: 'POST', path: '/sign-subtree', body });
  assert.equal(handled.status, STATUS.OK);
  assert.equal(handled.body.split('\n').length, 2);
  assert.equal(lastBody.split('\n').length, 2);
  verifyTransparencyMldsaSubtreeCosignature({
    name: WITNESS_NAME,
    publicKey: WITNESS_PAIR.publicKey,
    origin: LOG_ORIGIN,
    start: 8,
    end: 13,
    hash: subtreeHashHex(leaves, 8, 13),
    signature: handled.body.slice(0, -1),
  });
  const wrongMethod = await witness.handle({ method: 'GET', path: '/sign-subtree' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, 'POST');
  assert.equal(wrongMethod.body, 'method not allowed\n');
  assert.equal((await witness.handle({ method: 'GET', path: '/nope' })).status, 404);

  const server = await startTransparencyWitnessServer({ witness, host: '127.0.0.1' });
  try {
    const response = await requestText(`${server.url}/sign-subtree`, 'POST', body);
    assert.equal(response.status, STATUS.OK);
    assert.equal(response.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(response.body.split('\n').length, 2);
    verifyTransparencyMldsaSubtreeCosignature({
      name: WITNESS_NAME,
      publicKey: WITNESS_PAIR.publicKey,
      origin: LOG_ORIGIN,
      start: 8,
      end: 13,
      hash: subtreeHashHex(leaves, 8, 13),
      signature: response.body.slice(0, -1),
    });
    const monitored = await requestText(
      `${server.url}/${createHash('sha256').update(LOG_ORIGIN).digest('hex')}/checkpoint`, 'GET',
    );
    assert.equal(monitored.status, STATUS.OK);
    assert.equal(verifyTransparencyLogSignatures(
      parseTransparencySignedNote(monitored.body), LOGS,
    ).origin, LOG_ORIGIN);
  } finally {
    await server.close();
  }
});

test('sign-subtree rejects malformed, unauthenticated, and inconsistent requests', async () => {
  const { mem, roots, leaves: leafHexes } = await seed(14);
  const leaves = leafHexes.map((leaf) => Buffer.from(leaf, 'hex'));
  const witness = createTransparencyWitness({
    state: mem.state, logs: LOGS, cosigner: witnessCosigner(), key: 'test.witness.reject',
  });
  const note = NOTE_SIGNER.signCheckpoint({ treeSize: 14, rootHash: roots[14]! });
  assert.equal((await witness.addCheckpoint(addBody(0, [], note))).status, STATUS.OK);
  const storedNote = (await witness.latest(LOG_ORIGIN))!.note;
  const reference = referenceCheckpoint(storedNote, WITNESS_NAME);
  const goodHash = subtreeHashHex(leaves, 8, 13);
  const goodProof = subtreeProof(leaves, 8, 13);
  const goodBody = signSubtreeBody(8, 13, goodHash, goodProof, reference);
  assert.equal((await witness.signSubtree(goodBody)).status, STATUS.OK);

  const hashLine = base64Hex('77'.repeat(32));
  const unsignedNote = `${parseTransparencySignedNote(reference).body}\n`;
  for (const body of [
    null, undefined, 42, [], '', 'subtree 8 13',
    goodBody.slice(0, -1),
    goodBody.replace(/\n/g, '\r\n'),
    `subtree 0 1\n${hashLine}`,
    `subtree 0 1\n\n${reference}`,
    `subtreex 0 1\n${hashLine}\n\n${reference}`,
    `subtree 0 1 2\n${hashLine}\n\n${reference}`,
    `subtree 0\n${hashLine}\n\n${reference}`,
    `subtree 00 1\n${hashLine}\n\n${reference}`,
    `subtree 0 01\n${hashLine}\n\n${reference}`,
    `subtree -1 0\n${hashLine}\n\n${reference}`,
    `subtree 0 99999999999999999\n${hashLine}\n\n${reference}`,
    `subtree 0 9007199254740992\n${hashLine}\n\n${reference}`,
    `subtree 1 4\n${hashLine}\n\n${reference}`,
    `subtree 0 1\nnot-base64\n\n${reference}`,
    `subtree 0 1\n${base64Hex('77'.repeat(31))}\n\n${reference}`,
    `subtree 0 1\n${hashLine}\n${Array(64).fill(hashLine).join('\n')}\n\n${reference}`,
    `subtree 0 1\n${hashLine}\nbad-node\n\n${reference}`,
    `subtree 0 1\n${hashLine}\n\n${reference}${EM_DASH} extra ${hashLine}\n`,
    `subtree 0 1\n${hashLine}\n\nnot a note\n`,
    `subtree 0 1\n${hashLine}\n\n${unsignedNote}`,
    `subtree 0 1\n${hashLine}\n\nx${'\\n'.repeat(70000)}`,
  ]) {
    const response = await witness.signSubtree(body);
    assert.equal(response.status, STATUS.BAD_REQUEST, String(body).slice(0, 80));
  }

  // A body above maxNoteBytes + request overhead is refused before parsing.
  const oversize = `subtree 0 1\n${hashLine}\n\n${'x'.repeat(65536 + 8192)}`;
  assert.equal((await witness.signSubtree(oversize)).status, STATUS.BAD_REQUEST);

  // Unknown log origins and ranges beyond the checkpoint are distinct errors.
  const otherOriginNote = createTransparencyNoteSigner({
    origin: 'other.example/log', privateKey: LOG_OTHER.privatePem,
  }).signCheckpoint({ treeSize: 14, rootHash: roots[14]! });
  const unknownOriginBody = signSubtreeBody(0, 1, goodHash, goodProof, otherOriginNote);
  assert.equal((await witness.signSubtree(unknownOriginBody)).status, STATUS.NOT_FOUND);
  const beyond = signSubtreeBody(14, 16, goodHash, goodProof, reference);
  assert.equal((await witness.signSubtree(beyond)).status, STATUS.BAD_REQUEST);

  // Reference checkpoints must carry exactly one signature, and it must be ours.
  const withAllSignatures = signSubtreeBody(8, 13, goodHash, goodProof, storedNote);
  assert.equal((await witness.signSubtree(withAllSignatures)).status, STATUS.BAD_REQUEST);

  const logOnly = signSubtreeBody(8, 13, goodHash, goodProof, note);
  assert.equal((await witness.signSubtree(logOnly)).status, STATUS.FORBIDDEN);

  const otherKey = createTransparencyMldsaCosigner({
    name: WITNESS_NAME,
    secretKey: WITNESS_OTHER_PAIR.secretKey,
    now: () => NOW_MS,
  });
  const otherLine = otherKey.cosign(note);
  const otherKeyNote = `${parseTransparencySignedNote(note).body}\n${otherLine}`;
  const foreignWitness = signSubtreeBody(8, 13, goodHash, goodProof, otherKeyNote);
  assert.equal((await witness.signSubtree(foreignWitness)).status, STATUS.FORBIDDEN);

  // Same name and key id with any modified payload byte fails verification.
  const tampered = signSubtreeBody(8, 13, goodHash, goodProof, tamperWitnessLine(reference, WITNESS_NAME));
  const tamperedResponse = await witness.signSubtree(tampered);
  assert.equal(tamperedResponse.status, STATUS.FORBIDDEN);

  // Consistency proof failures are 422 Unprocessable Entity.
  for (const body of [
    signSubtreeBody(8, 13, subtreeHashHex(leaves, 4, 8), goodProof, reference),
    signSubtreeBody(8, 13, goodHash, goodProof.slice(0, -1), reference),
    signSubtreeBody(8, 13, goodHash, [...goodProof, '99'.repeat(32)], reference),
    signSubtreeBody(8, 14, goodHash, goodProof, reference),
    signSubtreeBody(3, 3, goodHash, goodProof, reference),
    signSubtreeBody(3, 3, EMPTY_HASH.toString('hex'), ['99'.repeat(32)], reference),
    signSubtreeBody(0, 14, roots[14]!, [], reference).replace(
      '\n\n', `\n${base64Hex('99'.repeat(32))}\n\n`,
    ),
  ]) {
    const response = await witness.signSubtree(body);
    assert.equal(response.status, STATUS.UNPROCESSABLE, body.slice(0, 60));
  }
  assert.equal((await witness.signSubtree(
    signSubtreeBody(3, 3, EMPTY_HASH.toString('hex'), [], reference),
  )).status, STATUS.OK);

  // Ed25519 witnesses do not expose the optional sign-subtree endpoint.
  const ed25519Witness = createTransparencyWitness({
    state: mem.state,
    logs: LOGS,
    cosigner: createTransparencyCosigner({
      name: WITNESS_NAME, privateKey: LOG_KEY.privatePem, now: () => NOW_MS,
    }),
    key: 'test.witness.ed',
  });
  const edResponse = await ed25519Witness.handle({
    method: 'POST', path: '/sign-subtree', body: goodBody,
  });
  assert.equal(edResponse.status, STATUS.NOT_FOUND);
  const edDirect = await ed25519Witness.signSubtree(goodBody);
  assert.equal(edDirect.status, STATUS.NOT_FOUND);
});

test('single ML-DSA-44 cosignature line verification rejects malformed and forged lines', () => {
  const cosigner = witnessCosigner();
  const note = NOTE_SIGNER.signCheckpoint({ treeSize: 9, rootHash: 'cd'.repeat(32) });
  const line = cosigner.cosign(note);
  const verified = verifyTransparencyMldsaCosignatureLine({
    name: WITNESS_NAME, publicKey: WITNESS_PAIR.publicKey, note, line,
  });
  assert.ok(Object.isFrozen(verified));
  assert.deepEqual(verified, {
    name: WITNESS_NAME, keyId: cosigner.keyId, timestamp: NOW_SECONDS,
  });
  assert.equal(cosigner.keyId, transparencyMldsaKeyId(WITNESS_NAME, WITNESS_PAIR.publicKey));

  for (const input of [
    null, undefined, 1, [], {},
    { name: WITNESS_NAME, publicKey: WITNESS_PAIR.publicKey, note },
    { name: WITNESS_NAME, publicKey: WITNESS_PAIR.publicKey, note, line, extra: 1 },
    { name: '', publicKey: WITNESS_PAIR.publicKey, note, line },
    { name: 7, publicKey: WITNESS_PAIR.publicKey, note, line },
    { name: WITNESS_NAME, publicKey: 'ab'.repeat(64), note, line },
    { name: WITNESS_NAME, publicKey: WITNESS_PAIR.publicKey.toUpperCase(), note, line },
    { name: WITNESS_NAME, publicKey: 12, note, line },
    { name: WITNESS_NAME, publicKey: WITNESS_PAIR.publicKey, note: 'bad note', line },
  ]) {
    assert.throws(
      () => verifyTransparencyMldsaCosignatureLine(input), isCode(MLDSA_MALFORMED),
      String(input),
    );
  }

  const payload = Buffer.from(line.slice(`${EM_DASH} ${WITNESS_NAME} `.length, -1), 'base64');
  const forgedLines: unknown[] = [
    42, null, '', line.slice(0, -1), `${line}extra\n`,
    `${EM_DASH} other.example/w ${payload.toString('base64')}\n`,
    `${EM_DASH} ${WITNESS_NAME} \n`,
    `${EM_DASH} ${WITNESS_NAME} not*base64\n`,
    `${EM_DASH} ${WITNESS_NAME} AB==\n`,
    lineWithPayload(WITNESS_NAME, payload.subarray(0, payload.length - 1)),
    lineWithPayload(WITNESS_NAME, Buffer.concat([Buffer.from('00'.repeat(4), 'hex'), payload.subarray(4)])),
    lineWithPayload(WITNESS_NAME, Buffer.concat([
      payload.subarray(0, 4), Buffer.from('ffffffffffffffff', 'hex'), payload.subarray(12),
    ])),
    lineWithPayload(WITNESS_NAME, Buffer.concat([
      payload.subarray(0, 12), Buffer.alloc(2420, 0x5a),
    ])),
  ];
  for (const forgedLine of forgedLines) {
    assert.throws(
      () => verifyTransparencyMldsaCosignatureLine({
        name: WITNESS_NAME, publicKey: WITNESS_PAIR.publicKey, note, line: forgedLine,
      }),
      isCode(MLDSA_FORGED),
      String(forgedLine).slice(0, 60),
    );
  }
  assert.equal(FORGED, MLDSA_FORGED);
  const ed25519Line = createTransparencyCosigner({
    name: WITNESS_NAME, privateKey: LOG_KEY.privatePem, now: () => NOW_MS,
  }).cosign(note);
  assert.throws(
    () => verifyTransparencyMldsaCosignatureLine({
      name: WITNESS_NAME, publicKey: WITNESS_PAIR.publicKey, note, line: ed25519Line,
    }),
    isCode(MLDSA_FORGED),
  );
});
