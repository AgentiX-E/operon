import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  TRANSPARENCY_MIRROR_DEFAULTS,
  TRANSPARENCY_MIRROR_LIMITS,
  TRANSPARENCY_MIRROR_ERRORS,
  TRANSPARENCY_MIRROR_STATUS,
  createTransparencyMirror,
  startTransparencyMirrorServer,
  createTransparencyNoteSigner,
  createTransparencyCosigner,
  createTransparencyMldsaKeyPair,
  createTransparencyMldsaCosigner,
  parseTransparencySignedNote,
  transparencyOriginHash,
  verifyTransparencyCosignedCheckpoint,
  verifyTransparencyMldsaCosignatures,
  verifyTransparencyMldsaSubtreeCosignature,
} from '../../dist/sandbox/index.js';
import type { TransparencyMirror } from '../../dist/sandbox/index.js';

const MALFORMED = TRANSPARENCY_MIRROR_ERRORS.MALFORMED;
const CONTENDED = TRANSPARENCY_MIRROR_ERRORS.CONTENDED;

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

const LOG_ORIGIN = 'operon.test.mirror-log';
const LOG_KEY = keyPair();
const OTHER_KEY = keyPair();
const MIRROR_NAME = 'mirror.example/m1';
const MIRROR_KEY = keyPair();
const NOW_MS = 1_700_000_000_000;
const LEAF_COUNT = 600;
const LEAVES = Array.from({ length: LEAF_COUNT }, (_, index) =>
  Buffer.from(`operon.mirror.entry/${index}`, 'utf8'));
const TILE_WIDTH = TRANSPARENCY_MIRROR_LIMITS.tileWidth;
const MIRROR_COSIGNER = createTransparencyCosigner({
  name: MIRROR_NAME, privateKey: MIRROR_KEY.privatePem, now: () => NOW_MS,
});

function sha256(parts: readonly Buffer[]): Buffer {
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part);
  return digest.digest();
}

const LEAF_HASHES = LEAVES.map((data) => sha256([Buffer.from([0x00]), data]));

function nodeHash(left: Buffer, right: Buffer): Buffer {
  return sha256([Buffer.from([0x01]), left, right]);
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

const ROOTS = new Map<number, Buffer>();
function rootBuffer(size: number): Buffer {
  const cached = ROOTS.get(size);
  if (cached !== undefined) return cached;
  const root = size === 0 ? sha256([]) : mthRange(LEAF_HASHES.slice(0, size), 0, size);
  ROOTS.set(size, root);
  return root;
}

const rootHex = (size: number): string => rootBuffer(size).toString('hex');

function signerFor(origin: string, key: KeyPair = LOG_KEY) {
  return createTransparencyNoteSigner({ origin, privateKey: key.privatePem });
}

const NOTE_SIGNER = signerFor(LOG_ORIGIN);

function noteAt(size: number): string {
  return NOTE_SIGNER.signCheckpoint({ treeSize: size, rootHash: rootHex(size) });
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

function subtreeProof(leaves: readonly Buffer[], start: number, end: number): Buffer[] {
  return start === end ? [] : subtreeSubproof(leaves, start, end, true);
}

function consistencyPath(first: number, second: number): Buffer[] {
  if (first === 0) return [];
  const leaves = LEAF_HASHES.slice(0, second);
  const subproof = (m: number, start: number, count: number, complete: boolean): Buffer[] => {
    if (m === count) return complete ? [] : [mthRange(leaves, start, start + count)];
    const k = largestPowerOfTwoBelow(count);
    if (m <= k) {
      return [...subproof(m, start, k, complete), mthRange(leaves, start + k, start + count)];
    }
    return [...subproof(m - k, start + k, count - k, false), mthRange(leaves, start, start + k)];
  };
  return subproof(first, 0, second, true);
}

function proofBase64(first: number, second: number): string[] {
  return consistencyPath(first, second).map((node) => node.toString('base64'));
}

function addCheckpointBody(oldSize: number, proof: readonly string[], note: string): string {
  return [`old ${oldSize}`, ...proof, '', note].join('\n');
}

function signSubtreeBody(
  start: number, end: number, hashHex: string, proof: readonly Buffer[], checkpoint: string,
): string {
  return [
    `subtree ${start} ${end}`,
    Buffer.from(hashHex, 'hex').toString('base64'),
    ...proof.map((node) => node.toString('base64')),
    '',
    checkpoint,
  ].join('\n');
}

function entriesPayload(start: number, end: number): Buffer {
  const parts: Buffer[] = [];
  for (let index = start; index < end; index += 1) {
    const data = LEAVES[index]!;
    const length = Buffer.alloc(2);
    length.writeUInt16BE(data.length);
    parts.push(length, data);
  }
  return Buffer.concat(parts);
}

function packageBytes(uploadStart: number, uploadEnd: number, packageIndex: number): Buffer {
  const roundedStart = Math.floor(uploadStart / TILE_WIDTH) * TILE_WIDTH;
  const subtreeStart = roundedStart + packageIndex * TILE_WIDTH;
  const packageStart = Math.max(uploadStart, subtreeStart);
  const packageEnd = Math.min(uploadEnd, subtreeStart + TILE_WIDTH);
  const proof = subtreeProof(LEAF_HASHES.slice(0, uploadEnd), subtreeStart, packageEnd);
  return Buffer.concat([
    entriesPayload(packageStart, packageEnd),
    Buffer.from([proof.length]),
    ...proof,
  ]);
}

function payloadOf(uploadStart: number, uploadEnd: number, packages?: number): Buffer {
  if (uploadStart === uploadEnd) return Buffer.alloc(0);
  const roundedStart = Math.floor(uploadStart / TILE_WIDTH) * TILE_WIDTH;
  const roundedEnd = Math.ceil(uploadEnd / TILE_WIDTH) * TILE_WIDTH;
  const total = (roundedEnd - roundedStart) / TILE_WIDTH;
  const count = packages === undefined ? total : Math.min(packages, total);
  const parts: Buffer[] = [];
  for (let index = 0; index < count; index += 1) {
    parts.push(packageBytes(uploadStart, uploadEnd, index));
  }
  return Buffer.concat(parts);
}

function uploadBody(
  uploadStart: number, uploadEnd: number, payload: Buffer,
  options: { origin?: string; ticket?: Buffer } = {},
): Buffer {
  const originBytes = Buffer.from(options.origin ?? LOG_ORIGIN, 'utf8');
  const header = Buffer.alloc(1 + originBytes.length + 8 + 8 + 2);
  header[0] = originBytes.length;
  originBytes.copy(header, 1);
  let offset = 1 + originBytes.length;
  header.writeBigUInt64BE(BigInt(uploadStart), offset);
  offset += 8;
  header.writeBigUInt64BE(BigInt(uploadEnd), offset);
  offset += 8;
  const ticket = options.ticket ?? Buffer.alloc(0);
  header.writeUInt16BE(ticket.length, offset);
  return Buffer.concat([header, ticket, payload]);
}

interface ParsedInfo {
  readonly treeSize: number;
  readonly nextEntry: number;
  readonly ticket: string;
  readonly ticketBytes: Buffer;
}

function parseInfo(body: string): ParsedInfo {
  assert.ok(body.endsWith('\n'));
  const lines = body.slice(0, -1).split('\n');
  assert.equal(lines.length, 3, body);
  const ticket = lines[2]!;
  return {
    treeSize: Number(lines[0]),
    nextEntry: Number(lines[1]),
    ticket,
    ticketBytes: Buffer.from(ticket, 'base64'),
  };
}

interface MemoryState {
  readonly state: {
    read<T>(key: string): Promise<T | undefined>;
    compareAndSet<T>(
      key: string, expect: T | undefined, next: T,
    ): Promise<{ applied: boolean; value: T | undefined; attempts: number }>;
  };
  readonly store: Map<string, unknown>;
  readonly plan: Array<() => { applied: boolean; value: unknown; attempts: number }>;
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
          return scripted() as { applied: boolean; value: T | undefined; attempts: number };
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

function createMirror(
  mem: MemoryState, options: Record<string, unknown> = {},
): TransparencyMirror {
  return createTransparencyMirror({
    state: mem.state,
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem },
    cosigner: MIRROR_COSIGNER,
    ...options,
  });
}

async function pendingMirror(
  size: number, options: Record<string, unknown> = {},
): Promise<{ readonly mem: MemoryState; readonly mirror: TransparencyMirror }> {
  const mem = memoryState();
  const mirror = createMirror(mem, options);
  const added = await mirror.addCheckpoint(addCheckpointBody(0, [], noteAt(size)));
  assert.equal(added.status, 200);
  return { mem, mirror };
}

test('C2SP mirror accepts checkpoints, authenticates entry packages, and serves cosigned checkpoints', async () => {
  const mem = memoryState();
  const mirror = createMirror(mem);
  assert.equal(await mirror.checkpoint(LOG_ORIGIN), null);
  assert.equal(await mirror.nextEntry(LOG_ORIGIN), null);

  const initialNote = noteAt(300);
  const first = await mirror.addCheckpoint(addCheckpointBody(0, [], initialNote));
  assert.equal(first.status, 200);
  assert.equal(first.body, '');
  assert.deepEqual(first.headers, { 'content-type': 'text/plain; charset=utf-8' });
  assert.equal(await mirror.nextEntry(LOG_ORIGIN), 0);
  assert.equal(await mirror.checkpoint(LOG_ORIGIN), null);

  const stale = await mirror.addCheckpoint(addCheckpointBody(0, [], initialNote));
  assert.equal(stale.status, 409);
  assert.equal(stale.headers['content-type'], 'text/x.tlog.size');
  assert.equal(stale.body, '300\n');

  const partial = await mirror.addEntries(uploadBody(0, 300, payloadOf(0, 300, 1)));
  assert.equal(partial.status, 202);
  assert.equal(partial.headers['content-type'], 'text/x.tlog.mirror-info');
  const info = parseInfo(partial.body);
  assert.equal(info.treeSize, 300);
  assert.equal(info.nextEntry, 256);
  assert.ok(info.ticket.length > 0);
  assert.equal(await mirror.nextEntry(LOG_ORIGIN), 256);

  const resumed = await mirror.addEntries(
    uploadBody(256, 300, packageBytes(256, 300, 0), { ticket: info.ticketBytes }),
  );
  assert.equal(resumed.status, 200);
  assert.match(resumed.body, /^\u2014 mirror\.example\/m1 [A-Za-z0-9+/]+=*\n$/);

  const checkpoint = await mirror.checkpoint(LOG_ORIGIN);
  assert.ok(checkpoint);
  assert.equal(Object.isFrozen(checkpoint), true);
  assert.equal(checkpoint.treeSize, 300);
  assert.equal(checkpoint.rootHash, rootHex(300));
  const checked = verifyTransparencyCosignedCheckpoint(checkpoint.note, {
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem },
    witnesses: { [MIRROR_NAME]: MIRROR_KEY.publicPem },
    now: () => NOW_MS,
  });
  assert.equal(checked.checkpoint.treeSize, 300);
  assert.deepEqual(checked.cosigners.map((entry) => entry.name), [MIRROR_NAME]);
  assert.equal(await mirror.nextEntry(LOG_ORIGIN), 300);

  const advanced = await mirror.addCheckpoint(
    addCheckpointBody(300, proofBase64(300, 520), noteAt(520)),
  );
  assert.equal(advanced.status, 200);

  const unaligned = await mirror.addEntries(uploadBody(300, 520, payloadOf(300, 520)));
  assert.equal(unaligned.status, 200);
  assert.equal((await mirror.checkpoint(LOG_ORIGIN))!.treeSize, 520);
  assert.equal(await mirror.nextEntry(LOG_ORIGIN), 520);

  const duplicate = await mirror.addEntries(uploadBody(0, 520, payloadOf(0, 520)));
  assert.equal(duplicate.status, 200);
  assert.equal(await mirror.nextEntry(LOG_ORIGIN), 520);

  const empty = await mirror.addEntries(uploadBody(520, 520, Buffer.alloc(0)));
  assert.equal(empty.status, 200);
  assert.match(empty.body, /^\u2014 mirror\.example\/m1 /);

  const stale520 = await mirror.addCheckpoint(
    addCheckpointBody(300, proofBase64(300, 520), noteAt(520)),
  );
  assert.equal(stale520.status, 409);
  assert.equal(stale520.body, '520\n');
});

test('C2SP mirror rejects malformed checkpoints, invalid upload requests, and bad tickets', async () => {
  const mem = memoryState();
  const mirror = createMirror(mem);

  const malformed = await mirror.addCheckpoint('old nope\n\n');
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body, 'malformed add-checkpoint request\n');

  const unknownNote = signerFor('unknown.example/log').signCheckpoint({
    treeSize: 1, rootHash: rootHex(1),
  });
  const unknown = await mirror.addCheckpoint(addCheckpointBody(0, [], unknownNote));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body, 'unknown log origin\n');

  const forgedNote = signerFor(LOG_ORIGIN, OTHER_KEY).signCheckpoint({
    treeSize: 1, rootHash: rootHex(1),
  });
  const forged = await mirror.addCheckpoint(addCheckpointBody(0, [], forgedNote));
  assert.equal(forged.status, 403);
  assert.equal(forged.body, 'checkpoint carries no valid signature from a trusted log key\n');

  const oldTooLarge = await mirror.addCheckpoint(addCheckpointBody(6, [], noteAt(5)));
  assert.equal(oldTooLarge.status, 400);
  assert.equal(oldTooLarge.body, 'old size exceeds the checkpoint tree size\n');

  const zeroWrongRoot = await mirror.addCheckpoint(addCheckpointBody(
    0, [], NOTE_SIGNER.signCheckpoint({ treeSize: 0, rootHash: rootHex(1) }),
  ));
  assert.equal(zeroWrongRoot.status, 422);
  assert.equal(zeroWrongRoot.body, 'zero-size checkpoint must carry the empty tree root\n');

  const nonEmptyProof = await mirror.addCheckpoint(addCheckpointBody(
    0, [Buffer.alloc(32).toString('base64')], noteAt(5),
  ));
  assert.equal(nonEmptyProof.status, 422);
  assert.equal(nonEmptyProof.body, 'consistency proof for an empty tree must be empty\n');

  assert.equal((await mirror.addCheckpoint(addCheckpointBody(0, [], noteAt(5)))).status, 200);
  const inconsistent = await mirror.addCheckpoint(addCheckpointBody(5, [], noteAt(6)));
  assert.equal(inconsistent.status, 422);
  assert.equal(
    inconsistent.body, 'checkpoint is not consistent with the latest pending checkpoint\n',
  );
  assert.equal(
    (await mirror.addCheckpoint(addCheckpointBody(5, proofBase64(5, 6), noteAt(6)))).status, 200,
  );
  const stale = await mirror.addCheckpoint(addCheckpointBody(5, proofBase64(5, 6), noteAt(6)));
  assert.equal(stale.status, 409);
  assert.equal(stale.headers['content-type'], 'text/x.tlog.size');
  assert.equal(stale.body, '6\n');

  const notBytes = await mirror.addEntries('not bytes');
  assert.equal(notBytes.status, 400);
  assert.equal(notBytes.body, 'malformed add-entries request\n');
  assert.equal((await mirror.addEntries(Buffer.alloc(0), 'br')).status, 400);
  assert.equal((await mirror.addEntries(Buffer.alloc(0), 5)).status, 400);
  assert.equal((await mirror.addEntries(Buffer.from('not gzip'), 'gzip')).status, 400);

  const headerVariants: Buffer[] = [
    Buffer.alloc(19),
    Buffer.alloc(20),
    (() => { const value = Buffer.alloc(22); value[0] = 5; return value; })(),
    (() => { const value = Buffer.alloc(20); value[0] = 1; value[1] = 0xff; return value; })(),
    (() => {
      const value = Buffer.alloc(20);
      value[0] = 1; value[1] = 0x61;
      value.writeBigUInt64BE(5n, 2);
      value.writeBigUInt64BE(4n, 10);
      return value;
    })(),
    (() => {
      const value = Buffer.alloc(20);
      value[0] = 1; value[1] = 0x61;
      value.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 2);
      return value;
    })(),
    (() => {
      const value = Buffer.alloc(20);
      value[0] = 1; value[1] = 0x61;
      value.writeBigUInt64BE(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 10);
      return value;
    })(),
    (() => {
      const value = Buffer.alloc(20);
      value[0] = 1; value[1] = 0x61;
      value.writeUInt16BE(5, 18);
      return value;
    })(),
    (() => { const value = Buffer.alloc(20); value[0] = 2; value[1] = 0x61; value[2] = 0x62; return value; })(),
  ];
  for (const [index, value] of headerVariants.entries()) {
    assert.equal((await mirror.addEntries(value)).status, 400, `header variant ${index}`);
  }

  const freshMem = memoryState();
  const fresh = createMirror(freshMem);
  const noPending = await fresh.addEntries(uploadBody(0, 0, Buffer.alloc(0)));
  assert.equal(noPending.status, 422);
  assert.equal(noPending.body, 'mirror has no pending checkpoint for this log\n');
  const unknownUpload = await fresh.addEntries(
    uploadBody(0, 0, Buffer.alloc(0), { origin: 'unknown.example/log' }),
  );
  assert.equal(unknownUpload.status, 404);
  assert.equal(unknownUpload.body, 'unknown log origin\n');

  const pending300 = await pendingMirror(300);
  const unknownEnd = await pending300.mirror.addEntries(uploadBody(0, 299, Buffer.alloc(0)));
  assert.equal(unknownEnd.status, 409);
  assert.equal(unknownEnd.headers['content-type'], 'text/x.tlog.mirror-info');
  const unknownInfo = parseInfo(unknownEnd.body);
  assert.equal(unknownInfo.treeSize, 300);
  assert.equal(unknownInfo.nextEntry, 0);
  const overStart = await pending300.mirror.addEntries(uploadBody(5, 300, Buffer.alloc(0)));
  assert.equal(overStart.status, 409);
  const overInfo = parseInfo(overStart.body);
  assert.equal(overInfo.treeSize, 300);
  assert.equal(overInfo.nextEntry, 0);

  // Historical checkpoints are selected from history, and a checkpoint below
  // the committed mirror checkpoint conflicts with the current pending size.
  const historyMem = memoryState();
  const historyMirror = createMirror(historyMem);
  assert.equal((await historyMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(300)))).status, 200);
  assert.equal(
    (await historyMirror.addCheckpoint(addCheckpointBody(300, proofBase64(300, 400), noteAt(400)))).status,
    200,
  );
  assert.equal(
    (await historyMirror.addCheckpoint(addCheckpointBody(400, proofBase64(400, 520), noteAt(520)))).status,
    200,
  );
  assert.equal(
    (await historyMirror.addEntries(uploadBody(0, 300, payloadOf(0, 300)))).status, 200,
  );
  assert.equal((await historyMirror.checkpoint(LOG_ORIGIN))!.treeSize, 300);
  assert.equal(
    (await historyMirror.addEntries(uploadBody(300, 400, payloadOf(300, 400)))).status, 200,
  );
  assert.equal((await historyMirror.checkpoint(LOG_ORIGIN))!.treeSize, 400);
  assert.equal(
    (await historyMirror.addEntries(uploadBody(400, 520, payloadOf(400, 520)))).status, 200,
  );
  assert.equal((await historyMirror.checkpoint(LOG_ORIGIN))!.treeSize, 520);
  assert.equal(
    (await historyMirror.addCheckpoint(addCheckpointBody(520, proofBase64(520, 521), noteAt(521)))).status,
    200,
  );
  const below = await historyMirror.addEntries(uploadBody(0, 300, Buffer.alloc(0)));
  assert.equal(below.status, 409);
  const belowInfo = parseInfo(below.body);
  assert.equal(belowInfo.treeSize, 521);
  assert.equal(belowInfo.nextEntry, 520);
  const mirrorSelect = await historyMirror.addEntries(uploadBody(520, 520, Buffer.alloc(0)));
  assert.equal(mirrorSelect.status, 200);
  assert.match(mirrorSelect.body, /^\u2014 mirror\.example\/m1 /);

  // Minimum index pruning, entry limits, and package limits.
  const minMem = memoryState();
  const minMirror = createMirror(minMem, {
    minimumIndex: 256, ticketSecret: 'mirror-ticket-secret',
  });
  assert.equal((await minMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(520)))).status, 200);
  const belowMin = await minMirror.addEntries(uploadBody(0, 520, Buffer.alloc(0)));
  assert.equal(belowMin.status, 409);
  const belowMinInfo = parseInfo(belowMin.body);
  assert.equal(belowMinInfo.treeSize, 520);
  assert.equal(belowMinInfo.nextEntry, 256);
  assert.equal((await minMirror.addEntries(uploadBody(256, 520, payloadOf(256, 520)))).status, 200);
  assert.equal(await minMirror.nextEntry(LOG_ORIGIN), 520);
  const mismatchMirror = createMirror(minMem);
  await assert.rejects(mismatchMirror.nextEntry(LOG_ORIGIN), isCode(MALFORMED));

  const entriesMirror = await pendingMirror(520, { maxEntries: 512 });
  const tooManyEntries = await entriesMirror.mirror.addEntries(uploadBody(0, 520, Buffer.alloc(0)));
  assert.equal(tooManyEntries.status, 409);
  assert.equal(parseInfo(tooManyEntries.body).treeSize, 520);

  const packageMirror = await pendingMirror(520, { maxPackages: 1 });
  const tooManyPackages = await packageMirror.mirror.addEntries(uploadBody(0, 520, Buffer.alloc(0)));
  assert.equal(tooManyPackages.status, 409);
  assert.equal(parseInfo(tooManyPackages.body).treeSize, 520);

  const excessMirror = createMirror(memoryState(), { maxPackages: 1 });
  let previous = 0;
  for (const size of [256, 512, 513, 520]) {
    assert.equal(
      (await excessMirror.addCheckpoint(addCheckpointBody(previous, proofBase64(previous, size), noteAt(size)))).status,
      200,
    );
    if (size === 256) {
      assert.equal((await excessMirror.addEntries(uploadBody(0, 256, payloadOf(0, 256)))).status, 200);
    }
    if (size === 512) {
      assert.equal((await excessMirror.addEntries(uploadBody(256, 512, payloadOf(256, 512)))).status, 200);
    }
    if (size === 513) {
      assert.equal((await excessMirror.addEntries(uploadBody(512, 513, payloadOf(512, 513)))).status, 200);
    }
    previous = size;
  }
  const excess = await excessMirror.addEntries(uploadBody(0, 520, Buffer.alloc(0)));
  assert.equal(excess.status, 409);
  const excessInfo = parseInfo(excess.body);
  assert.equal(excessInfo.treeSize, 520);
  assert.equal(excessInfo.nextEntry, 513);

  // Tickets: crafted tokens, mismatched sizes, valid retry, and eviction.
  const ticketMem = memoryState();
  const ticketMirror = createMirror(ticketMem);
  assert.equal((await ticketMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(20)))).status, 200);
  const ticketConflict = await ticketMirror.addEntries(uploadBody(1, 20, Buffer.alloc(0)));
  assert.equal(ticketConflict.status, 409);
  const ticketInfo = parseInfo(ticketConflict.body);
  assert.equal(ticketInfo.treeSize, 20);
  assert.equal(ticketInfo.nextEntry, 0);
  const hash = transparencyOriginHash(LOG_ORIGIN);
  const craftedTickets: Buffer[] = [
    Buffer.from('not-a-ticket'),
    Buffer.from(`mirror-ticket/v1|${hash}|20|zz`),
    Buffer.from(`mirror-ticket/v2|${hash}|20|${'0'.repeat(64)}`),
    Buffer.from(`mirror-ticket/v1|${'0'.repeat(64)}|20|${'0'.repeat(64)}`),
    Buffer.from(`mirror-ticket/v1|${hash}|x|${'0'.repeat(64)}`),
    Buffer.from(`mirror-ticket/v1|${hash}|9007199254740993|${'0'.repeat(64)}`),
    Buffer.from(`mirror-ticket/v1|${hash}|20|${'0'.repeat(64)}`),
    Buffer.from([0xff, 0xfe]),
  ];
  for (const [index, ticket] of craftedTickets.entries()) {
    const reply = await ticketMirror.addEntries(
      uploadBody(0, 20, Buffer.alloc(0), { ticket }),
    );
    assert.equal(reply.status, 409, `ticket variant ${index}`);
    assert.equal(parseInfo(reply.body).treeSize, 20);
  }
  const wrongEnd = await ticketMirror.addEntries(
    uploadBody(0, 19, Buffer.alloc(0), { ticket: ticketInfo.ticketBytes }),
  );
  assert.equal(wrongEnd.status, 409);
  assert.equal(parseInfo(wrongEnd.body).treeSize, 20);
  const validTicketUpload = await ticketMirror.addEntries(
    uploadBody(0, 20, payloadOf(0, 20), { ticket: ticketInfo.ticketBytes }),
  );
  assert.equal(validTicketUpload.status, 200);

  const evictMem = memoryState();
  const evictMirror = createMirror(evictMem);
  assert.equal((await evictMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(1)))).status, 200);
  const bound = await evictMirror.addEntries(uploadBody(1, 1, Buffer.alloc(0)));
  assert.equal(bound.status, 409);
  const boundInfo = parseInfo(bound.body);
  assert.equal(boundInfo.treeSize, 1);
  let size = 1;
  for (let next = 2; next <= 20; next += 1) {
    assert.equal(
      (await evictMirror.addCheckpoint(addCheckpointBody(size, proofBase64(size, next), noteAt(next)))).status,
      200,
    );
    size = next;
  }
  const evicted = await evictMirror.addEntries(
    uploadBody(0, 1, Buffer.alloc(0), { ticket: boundInfo.ticketBytes }),
  );
  assert.equal(evicted.status, 409);
  const evictedInfo = parseInfo(evicted.body);
  assert.equal(evictedInfo.treeSize, 20);
  assert.equal(evictedInfo.nextEntry, 0);
});

test('C2SP mirror validates package structure, persists verified prefixes, and resumes', async () => {
  const fullPkg0 = packageBytes(0, 300, 0);
  const fullPkg1 = packageBytes(0, 300, 1);
  const secondEntries = entriesPayload(256, 300);
  const malformedSecond: Buffer[] = [
    Buffer.concat([fullPkg0, Buffer.from([0x00, 0x05, 0x61, 0x62])]),
    Buffer.concat([fullPkg0, secondEntries]),
    Buffer.concat([fullPkg0, secondEntries, Buffer.from([64])]),
    Buffer.concat([fullPkg0, secondEntries, Buffer.from([1]), Buffer.alloc(16)]),
  ];
  for (const [index, payload] of malformedSecond.entries()) {
    const mem = memoryState();
    const mirror = createMirror(mem);
    await mirror.addCheckpoint(addCheckpointBody(0, [], noteAt(300)));
    const reply = await mirror.addEntries(uploadBody(0, 300, payload));
    assert.equal(reply.status, 202, `truncated package ${index}`);
    const info = parseInfo(reply.body);
    assert.equal(info.treeSize, 300);
    assert.equal(info.nextEntry, 256);
    assert.equal(await mirror.nextEntry(LOG_ORIGIN), 256);
    assert.equal(await mirror.checkpoint(LOG_ORIGIN), null);
  }

  const firstBadMem = memoryState();
  const firstBadMirror = createMirror(firstBadMem);
  await firstBadMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(300)));
  const truncatedFirst = await firstBadMirror.addEntries(uploadBody(0, 300, Buffer.from([0x00])));
  assert.equal(truncatedFirst.status, 400);
  assert.equal(truncatedFirst.body, 'add-entries request carries no verifiable package\n');
  assert.equal(await firstBadMirror.nextEntry(LOG_ORIGIN), 0);

  const tamper = (bytes: Buffer): Buffer => {
    const copy = Buffer.from(bytes);
    copy[copy.length - 1] = copy[copy.length - 1]! ^ 0x01;
    return copy;
  };
  const failMem = memoryState();
  const failMirror = createMirror(failMem);
  await failMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(300)));
  const firstFail = await failMirror.addEntries(uploadBody(0, 300, tamper(fullPkg0)));
  assert.equal(firstFail.status, 422);
  assert.equal(firstFail.body, 'package subtree consistency proof does not verify\n');
  assert.equal(await failMirror.nextEntry(LOG_ORIGIN), 0);
  assert.equal(await failMirror.checkpoint(LOG_ORIGIN), null);

  const secondFail = await failMirror.addEntries(
    uploadBody(0, 300, Buffer.concat([fullPkg0, tamper(fullPkg1)])),
  );
  assert.equal(secondFail.status, 422);
  assert.equal(secondFail.body, 'package subtree consistency proof does not verify\n');
  assert.equal(await failMirror.nextEntry(LOG_ORIGIN), 256);
  assert.equal(await failMirror.checkpoint(LOG_ORIGIN), null);
  const resumed = await failMirror.addEntries(uploadBody(256, 300, packageBytes(256, 300, 0)));
  assert.equal(resumed.status, 200);
  assert.equal((await failMirror.checkpoint(LOG_ORIGIN))!.treeSize, 300);

  const trailMem = memoryState();
  const trailMirror = createMirror(trailMem);
  await trailMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(300)));
  const trailing = await trailMirror.addEntries(
    uploadBody(0, 300, Buffer.concat([payloadOf(0, 300), Buffer.from([0x00])])),
  );
  assert.equal(trailing.status, 400);
  assert.equal(trailing.body, 'add-entries request carries trailing bytes\n');
  assert.equal(await trailMirror.nextEntry(LOG_ORIGIN), 0);
  assert.equal((await trailMirror.addEntries(uploadBody(0, 300, payloadOf(0, 300)))).status, 200);
  const emptyTrailing = await trailMirror.addEntries(uploadBody(300, 300, Buffer.from([0x00])));
  assert.equal(emptyTrailing.status, 400);
  assert.equal(emptyTrailing.body, 'add-entries request carries trailing bytes\n');
  assert.equal((await trailMirror.addEntries(uploadBody(300, 300, Buffer.alloc(0)))).status, 200);

  const gapMem = memoryState();
  const gapMirror = createMirror(gapMem, { key: 'test.mirror' });
  await gapMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(300)));
  assert.equal((await gapMirror.addEntries(uploadBody(0, 300, payloadOf(0, 300)))).status, 200);
  await gapMirror.addCheckpoint(addCheckpointBody(300, proofBase64(300, 520), noteAt(520)));
  const stateKey = `test.mirror:${transparencyOriginHash(LOG_ORIGIN)}`;
  const stored = structuredClone(gapMem.store.get(stateKey)) as {
    entries: Array<{ index: number; data: string }>;
  };
  stored.entries = stored.entries.filter((entry) => entry.index < 256);
  gapMem.store.set(stateKey, stored);
  const missing = await gapMirror.addEntries(uploadBody(300, 520, payloadOf(300, 520)));
  assert.equal(missing.status, 422);
  assert.equal(missing.body, 'mirror cannot reconstruct the subtree for this package\n');
});

test('mirror options, handle routing, ML-DSA-44 cosigning, and stored-state validation', async () => {
  const baseState = memoryState();
  const baseOptions = {
    state: baseState.state,
    logs: { [LOG_ORIGIN]: LOG_KEY.publicPem },
    cosigner: MIRROR_COSIGNER,
  };
  const invalidOptions: unknown[] = [
    null, [], {}, { ...baseOptions, extra: 1 },
    { ...baseOptions, state: null },
    { ...baseOptions, state: { read: () => undefined } },
    { ...baseOptions, state: { read: () => undefined, compareAndSet: 5 } },
    { ...baseOptions, logs: null },
    { ...baseOptions, logs: {} },
    { ...baseOptions, logs: [] },
    { ...baseOptions, cosigner: null },
    { ...baseOptions, cosigner: {} },
    { ...baseOptions, key: '' },
    { ...baseOptions, key: '   ' },
    { ...baseOptions, key: 'x'.repeat(257) },
    { ...baseOptions, key: 5 },
    { ...baseOptions, maxAttempts: 0 },
    { ...baseOptions, maxAttempts: 65 },
    { ...baseOptions, maxAttempts: 1.5 },
    { ...baseOptions, maxNoteBytes: 255 },
    { ...baseOptions, maxNoteBytes: 65_537 },
    { ...baseOptions, maxPackages: 0 },
    { ...baseOptions, maxPackages: 33 },
    { ...baseOptions, maxEntries: 0 },
    { ...baseOptions, maxEntries: 65_537 },
    { ...baseOptions, minimumIndex: -1 },
    { ...baseOptions, minimumIndex: 1 },
    { ...baseOptions, minimumIndex: 1.5 },
    { ...baseOptions, ticketSecret: '' },
    { ...baseOptions, ticketSecret: 'x'.repeat(1025) },
    { ...baseOptions, ticketSecret: 5 },
  ];
  for (const value of invalidOptions) {
    assert.throws(() => createTransparencyMirror(value as never), isCode(MALFORMED), JSON.stringify(value));
  }
  const configured = createMirror(memoryState(), {
    key: 'test.mirror',
    maxAttempts: 4,
    maxNoteBytes: 1024,
    maxPackages: 2,
    maxEntries: 64,
    ticketSecret: 'secret',
  });
  assert.equal(typeof configured.handle, 'function');
  assert.equal(typeof configured.addCheckpoint, 'function');
  assert.equal(TRANSPARENCY_MIRROR_DEFAULTS.maxPackages, 32);
  assert.equal(TRANSPARENCY_MIRROR_STATUS.FORBIDDEN, 403);

  const pq = createTransparencyMldsaKeyPair(new Uint8Array(32).fill(0x33));
  const pqName = 'mirror.example/pq';
  const pqCosigner = createTransparencyMldsaCosigner({
    name: pqName, secretKey: pq.secretKey, now: () => NOW_MS,
  });
  const pqMem = memoryState();
  const pqMirror = createMirror(pqMem, { cosigner: pqCosigner });
  assert.equal((await pqMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(3)))).status, 200);
  const pqCommitted = await pqMirror.addEntries(uploadBody(0, 3, payloadOf(0, 3)));
  assert.equal(pqCommitted.status, 200);
  assert.match(pqCommitted.body, /^\u2014 mirror\.example\/pq /);
  const pqCheckpoint = await pqMirror.checkpoint(LOG_ORIGIN);
  assert.ok(pqCheckpoint);
  const pqParsed = parseTransparencySignedNote(pqCheckpoint.note);
  const pqCosigners = verifyTransparencyMldsaCosignatures(
    pqParsed, { [pqName]: pq.publicKey }, { now: () => NOW_MS },
  );
  assert.deepEqual(pqCosigners.map((entry) => entry.name), [pqName]);

  const routeMem = memoryState();
  const routeMirror = createMirror(routeMem);
  for (const bad of [
    null, [], { method: 1, path: '/x' }, { method: 'GET' }, { path: '/x' },
  ]) {
    await assert.rejects(routeMirror.handle(bad as never), isCode(MALFORMED));
  }
  const getAddCheckpoint = await routeMirror.handle({
    method: 'GET', path: '/add-checkpoint',
  });
  assert.equal(getAddCheckpoint.status, 405);
  assert.equal(getAddCheckpoint.headers['allow'], 'POST');
  assert.equal(getAddCheckpoint.body, 'method not allowed\n');
  const getAddEntries = await routeMirror.handle({ method: 'GET', path: '/add-entries' });
  assert.equal(getAddEntries.status, 405);
  assert.equal(getAddEntries.headers['allow'], 'POST');
  const unknownPath = await routeMirror.handle({ method: 'POST', path: '/unknown' });
  assert.equal(unknownPath.status, 404);
  assert.equal(unknownPath.body, 'not found\n');
  const signSubtree = await routeMirror.handle({ method: 'POST', path: '/sign-subtree' });
  assert.equal(signSubtree.status, 404);
  const originHash = transparencyOriginHash(LOG_ORIGIN);
  const unknownCheckpoint = await routeMirror.handle({
    method: 'GET', path: `/${originHash}/checkpoint`,
  });
  assert.equal(unknownCheckpoint.status, 404);
  assert.equal(unknownCheckpoint.body, 'unknown log\n');
  const viaHandle = await routeMirror.handle({
    method: 'POST', path: '/add-checkpoint',
    body: Buffer.from(addCheckpointBody(0, [], noteAt(3))),
  });
  assert.equal(viaHandle.status, 200);
  const noMirror = await routeMirror.handle({
    method: 'GET', path: `/${originHash}/checkpoint`,
  });
  assert.equal(noMirror.status, 404);
  assert.equal(noMirror.body, 'no mirror checkpoint\n');
  const wrongCheckpointMethod = await routeMirror.handle({
    method: 'POST', path: `/${originHash}/checkpoint`,
  });
  assert.equal(wrongCheckpointMethod.status, 405);
  assert.equal(wrongCheckpointMethod.headers['allow'], 'GET');
  await assert.rejects(routeMirror.handle({
    method: 'POST', path: '/add-entries', headers: 'x', body: Buffer.alloc(0),
  }), isCode(MALFORMED));
  await assert.rejects(routeMirror.handle({
    method: 'POST', path: '/add-entries',
    headers: { 'content-encoding': 5 }, body: Buffer.alloc(0),
  }), isCode(MALFORMED));
  const plainEntries = await routeMirror.handle({
    method: 'POST', path: '/add-entries', body: uploadBody(0, 3, payloadOf(0, 3)),
  });
  assert.equal(plainEntries.status, 200);
  assert.match(plainEntries.body, /^\u2014 mirror\.example\/m1 /);
  const gzipEntries = await routeMirror.handle({
    method: 'POST', path: '/add-entries',
    headers: { 'Content-Encoding': 'gzip' },
    body: gzipSync(uploadBody(0, 3, payloadOf(0, 3))),
  });
  assert.equal(gzipEntries.status, 200);
  const otherHeader = await routeMirror.handle({
    method: 'POST', path: '/add-entries',
    headers: { 'x-other': '1' },
    body: uploadBody(0, 3, payloadOf(0, 3)),
  });
  assert.equal(otherHeader.status, 200);
  const badCheckpointHandle = await routeMirror.handle({
    method: 'POST', path: '/add-checkpoint', body: 5,
  });
  assert.equal(badCheckpointHandle.status, 400);
  const checkpointRoute = await routeMirror.handle({
    method: 'GET', path: `/${originHash}/checkpoint`,
  });
  assert.equal(checkpointRoute.status, 200);
  assert.ok(checkpointRoute.body.startsWith('operon.test.mirror-log\n'));
  assert.match(checkpointRoute.body, /\n\u2014 operon\.test\.mirror-log /);
  assert.match(checkpointRoute.body, /\n\u2014 mirror\.example\/m1 /);
  assert.ok(checkpointRoute.body.endsWith('\n'));

  // Stored-state validation matrix over a committed mirror checkpoint.
  const stateMem = memoryState();
  const stateMirror = createMirror(stateMem, { key: 'test.mirror' });
  await stateMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(3)));
  await stateMirror.addEntries(uploadBody(0, 3, payloadOf(0, 3)));
  assert.ok(await stateMirror.checkpoint(LOG_ORIGIN));
  const stateKey = `test.mirror:${originHash}`;
  const baseRaw = stateMem.store.get(stateKey) as Record<string, unknown>;
  const cloneBase = (): Record<string, unknown> => structuredClone(baseRaw);
  const mirrorOf = (state: Record<string, unknown>): Record<string, unknown> =>
    state.mirror as Record<string, unknown>;
  const entriesOf = (state: Record<string, unknown>): Array<Record<string, unknown>> =>
    state.entries as Array<Record<string, unknown>>;
  const historyRecord = { treeSize: 2, rootHash: rootHex(2), logNote: noteAt(2) };
  const variants: Array<[string, (state: Record<string, unknown>) => void]> = [
    ['extra state key', (state) => { state.extra = 1; }],
    ['missing schemaVersion', (state) => { delete state.schemaVersion; }],
    ['wrong schemaVersion', (state) => { state.schemaVersion = 2; }],
    ['non-string origin', (state) => { state.origin = 5; }],
    ['forbidden origin name', (state) => { state.origin = 'bad name'; }],
    ['origin hash mismatch', (state) => { state.origin = 'other.example/log'; }],
    ['minimumIndex mismatch', (state) => { state.minimumIndex = 256; }],
    ['mirror null with cosignature', (state) => { state.mirror = null; }],
    ['mirror record not object', (state) => { state.mirror = 5; }],
    ['mirror cosignature not string', (state) => { state.mirrorCosignature = 5; }],
    ['mirror treeSize negative', (state) => { mirrorOf(state).treeSize = -1; }],
    ['mirror root not hex', (state) => { mirrorOf(state).rootHash = 'zz'; }],
    ['mirror logNote not string', (state) => { mirrorOf(state).logNote = 5; }],
    ['mirror logNote malformed', (state) => { mirrorOf(state).logNote = 'garbage\n'; }],
    ['mirror logNote wrong origin', (state) => {
      mirrorOf(state).logNote = signerFor('other.example/log').signCheckpoint({
        treeSize: 3, rootHash: rootHex(3),
      });
    }],
    ['mirror logNote wrong treeSize', (state) => { mirrorOf(state).logNote = noteAt(2); }],
    ['mirror root disagrees with logNote', (state) => { mirrorOf(state).rootHash = rootHex(2); }],
    ['mirror cosignature malformed', (state) => { state.mirrorCosignature = 'garbage\n'; }],
    ['pending null', (state) => { state.pending = null; }],
    ['history not array', (state) => { state.history = 'x'; }],
    ['history too long', (state) => {
      state.history = Array.from({ length: 17 }, () => ({ ...historyRecord }));
    }],
    ['history item invalid', (state) => { state.history = [5]; }],
    ['entries not array', (state) => { state.entries = 'x'; }],
    ['entry not object', (state) => { entriesOf(state)[0] = null as never; }],
    ['entry extra key', (state) => { entriesOf(state)[0]!.extra = 1; }],
    ['entry missing data', (state) => { delete entriesOf(state)[0]!.data; }],
    ['entry index negative', (state) => { entriesOf(state)[0]!.index = -1; }],
    ['entry index at tree size', (state) => { entriesOf(state)[0]!.index = 3; }],
    ['duplicate entry index', (state) => { entriesOf(state)[1]!.index = 0; }],
    ['entry data not base64', (state) => { entriesOf(state)[0]!.data = '!!'; }],
    ['entry data non-canonical base64', (state) => { entriesOf(state)[0]!.data = 'AB=='; }],
    ['entry data not string', (state) => { entriesOf(state)[0]!.data = 5; }],
  ];
  for (const [label, mutate] of variants) {
    const next = cloneBase();
    mutate(next);
    stateMem.store.set(stateKey, next);
    await assert.rejects(stateMirror.checkpoint(LOG_ORIGIN), isCode(MALFORMED), label);
  }
  stateMem.store.set(stateKey, null);
  await assert.rejects(stateMirror.checkpoint(LOG_ORIGIN), isCode(MALFORMED), 'null state');
  stateMem.store.set(stateKey, []);
  await assert.rejects(stateMirror.checkpoint(LOG_ORIGIN), isCode(MALFORMED), 'array state');
  stateMem.store.set(stateKey, cloneBase());
  assert.equal((await stateMirror.checkpoint(LOG_ORIGIN))!.treeSize, 3);
});

test('mirror CAS retries preserve progress and contention exhausts with a coded error', async () => {
  const retryMem = memoryState();
  const retryMirror = createMirror(retryMem, { maxAttempts: 2 });
  retryMem.plan.push(() => ({ applied: false, value: undefined, attempts: 1 }));
  assert.equal(
    (await retryMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(300)))).status, 200,
  );
  retryMem.plan.push(() => ({ applied: false, value: undefined, attempts: 1 }));
  const partialRetry = await retryMirror.addEntries(uploadBody(0, 300, payloadOf(0, 300, 1)));
  assert.equal(partialRetry.status, 202);
  assert.equal(parseInfo(partialRetry.body).nextEntry, 256);

  const tamper = (bytes: Buffer): Buffer => {
    const copy = Buffer.from(bytes);
    copy[copy.length - 1] = copy[copy.length - 1]! ^ 0x01;
    return copy;
  };
  retryMem.plan.push(() => ({ applied: false, value: undefined, attempts: 1 }));
  const failureRetry = await retryMirror.addEntries(uploadBody(
    0, 300,
    Buffer.concat([packageBytes(0, 300, 0), tamper(packageBytes(0, 300, 1))]),
  ));
  assert.equal(failureRetry.status, 422);
  assert.equal(failureRetry.body, 'package subtree consistency proof does not verify\n');
  assert.equal(await retryMirror.nextEntry(LOG_ORIGIN), 256);

  retryMem.plan.push(() => ({ applied: false, value: undefined, attempts: 1 }));
  const commitRetry = await retryMirror.addEntries(uploadBody(256, 300, packageBytes(256, 300, 0)));
  assert.equal(commitRetry.status, 200);
  assert.equal((await retryMirror.checkpoint(LOG_ORIGIN))!.treeSize, 300);

  retryMem.plan.push(() => ({ applied: false, value: undefined, attempts: 1 }));
  retryMem.plan.push(() => ({ applied: false, value: undefined, attempts: 1 }));
  await assert.rejects(
    retryMirror.addEntries(uploadBody(300, 300, Buffer.alloc(0))),
    isCode(CONTENDED),
  );

  const contendMem = memoryState();
  const contendMirror = createMirror(contendMem, { maxAttempts: 2 });
  contendMem.plan.push(() => ({ applied: false, value: undefined, attempts: 1 }));
  contendMem.plan.push(() => ({ applied: false, value: undefined, attempts: 1 }));
  await assert.rejects(
    contendMirror.addCheckpoint(addCheckpointBody(0, [], noteAt(3))),
    isCode(CONTENDED),
  );
});

function requestBuffer(
  url: string, method: string, body: Buffer | string, headers: Record<string, string> = {},
): Promise<{
  status: number;
  body: Buffer;
  headers: Record<string, string | string[] | undefined>;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks),
        headers: res.headers,
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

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

function selfSignedTls(): { readonly key: string; readonly cert: string } {
  const pair = generateKeyPairSync('ed25519');
  const secret = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicInfo = pair.publicKey.export({ type: 'spki', format: 'der' });
  const algorithm = derSequence(derOid(0x2b, 0x65, 0x70));
  const name = derSequence(derSet(derSequence(derOid(0x55, 0x04, 0x03), derUtf8('mirror.test'))));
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

function requestHttpsBuffer(
  url: string, method: string, body: Buffer | string, ca: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { method, ca, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      res.on('end', () => resolve({
        status: res.statusCode ?? 0, body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('mirror HTTP server serves checkpoints, binary gzip entries, and TLS', async () => {
  const mem = memoryState();
  const mirror = createMirror(mem);
  const server = await startTransparencyMirrorServer({ mirror, maxBodyBytes: 2048 });
  try {
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const added = await requestBuffer(
      `${server.url}/add-checkpoint`, 'POST', addCheckpointBody(0, [], noteAt(3)),
      { 'content-type': 'text/plain' },
    );
    assert.equal(added.status, 200);
    assert.equal(added.body.length, 0);
    assert.equal(added.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(added.headers['content-length'], '0');
    const hash = transparencyOriginHash(LOG_ORIGIN);
    const before = await requestBuffer(`${server.url}/${hash}/checkpoint`, 'GET', Buffer.alloc(0));
    assert.equal(before.status, 404);
    assert.equal(before.body.toString('utf8'), 'no mirror checkpoint\n');
    const upload = gzipSync(uploadBody(0, 3, payloadOf(0, 3)));
    const entries = await requestBuffer(`${server.url}/add-entries`, 'POST', upload, {
      'content-type': 'application/octet-stream',
      'content-encoding': 'gzip',
    });
    assert.equal(entries.status, 200);
    assert.match(entries.body.toString('utf8'), /^\u2014 mirror\.example\/m1 /);
    const served = await requestBuffer(`${server.url}/${hash}/checkpoint`, 'GET', Buffer.alloc(0));
    assert.equal(served.status, 200);
    assert.equal(served.body.toString('utf8'), (await mirror.checkpoint(LOG_ORIGIN))!.note);
    const getCheckpoint = await requestBuffer(`${server.url}/add-checkpoint`, 'GET', Buffer.alloc(0));
    assert.equal(getCheckpoint.status, 405);
    assert.equal(getCheckpoint.headers.allow, 'POST');
    const getEntries = await requestBuffer(`${server.url}/add-entries`, 'GET', Buffer.alloc(0));
    assert.equal(getEntries.status, 405);
    assert.equal(getEntries.headers.allow, 'POST');
    const postCheckpoint = await requestBuffer(
      `${server.url}/${hash}/checkpoint`, 'POST', Buffer.alloc(0),
    );
    assert.equal(postCheckpoint.status, 405);
    assert.equal(postCheckpoint.headers.allow, 'GET');
    const missing = await requestBuffer(`${server.url}/nope`, 'GET', Buffer.alloc(0));
    assert.equal(missing.status, 404);
    assert.equal(missing.body.toString('utf8'), 'not found\n');
    const tooLarge = await requestBuffer(
      `${server.url}/add-checkpoint`, 'POST', 'x'.repeat(3000),
    );
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.body.toString('utf8'), 'request body too large\n');
  } finally {
    await server.close();
  }

  const baseServer = { mirror };
  const invalidServers: unknown[] = [
    null, [], {}, { mirror: {} }, { mirror: null }, { ...baseServer, extra: 1 },
    { ...baseServer, host: '' },
    { ...baseServer, host: 5 },
    { ...baseServer, port: -1 },
    { ...baseServer, port: 65_536 },
    { ...baseServer, maxBodyBytes: 0 },
    { ...baseServer, maxBodyBytes: 67_108_865 },
    { ...baseServer, tls: 'yes' },
    { ...baseServer, tls: { key: '', cert: 'x' } },
    { ...baseServer, tls: { key: 'x', cert: '' } },
    { ...baseServer, tls: { key: 'x', cert: 'y', ca: '   ' } },
    { ...baseServer, tls: { key: 'x', cert: 'y', ca: 5 } },
    { ...baseServer, tls: { key: 'x', cert: 'y', extra: 1 } },
  ];
  for (const value of invalidServers) {
    await assert.rejects(
      startTransparencyMirrorServer(value as never), isCode(MALFORMED), JSON.stringify(value),
    );
  }

  const broken = await startTransparencyMirrorServer({
    mirror: {
      handle: () => { throw new Error('secret detail'); },
    } as never,
  });
  try {
    const reply = await requestBuffer(`${broken.url}/anything`, 'GET', Buffer.alloc(0));
    assert.equal(reply.status, 500);
    assert.equal(reply.body.toString('utf8'), 'mirror internal error\n');
  } finally {
    await broken.close();
  }

  const material = selfSignedTls();
  const tlsMem = memoryState();
  const tlsMirror = createMirror(tlsMem);
  const secure = await startTransparencyMirrorServer({
    mirror: tlsMirror, tls: { key: material.key, cert: material.cert },
  });
  try {
    assert.match(secure.url, /^https:\/\/127\.0\.0\.1:\d+$/);
    const added = await requestHttpsBuffer(
      `${secure.url}/add-checkpoint`, 'POST', addCheckpointBody(0, [], noteAt(3)),
      material.cert, { 'content-type': 'text/plain' },
    );
    assert.equal(added.status, 200);
    const uploaded = await requestHttpsBuffer(
      `${secure.url}/add-entries`, 'POST', gzipSync(uploadBody(0, 3, payloadOf(0, 3))),
      material.cert, {
        'content-type': 'application/octet-stream', 'content-encoding': 'gzip',
      },
    );
    assert.equal(uploaded.status, 200);
    const served = await requestHttpsBuffer(
      `${secure.url}/${transparencyOriginHash(LOG_ORIGIN)}/checkpoint`, 'GET',
      Buffer.alloc(0), material.cert,
    );
    assert.equal(served.status, 200);
    assert.ok(served.body.toString('utf8').startsWith(noteAt(3)));
  } finally {
    await secure.close();
  }
  const plain = await startTransparencyMirrorServer({ mirror, tls: null });
  try {
    assert.match(plain.url, /^http:\/\//);
  } finally {
    await plain.close();
  }
  const mutual = await startTransparencyMirrorServer({
    mirror, tls: { key: material.key, cert: material.cert, ca: material.cert },
  });
  try {
    assert.match(mutual.url, /^https:\/\//);
  } finally {
    await mutual.close();
  }
});

test('mirror signs subtrees with its ML-DSA-44 key and rejects unsupported or invalid requests', async () => {
  const edMem = memoryState();
  const edMirror = createMirror(edMem);
  assert.equal((await edMirror.signSubtree('body')).status, 404);
  assert.equal((await edMirror.handle({
    method: 'POST', path: '/sign-subtree', body: 'body',
  })).status, 404);
  assert.equal((await edMirror.handle({
    method: 'GET', path: '/sign-subtree',
  })).status, 404);

  const pair = createTransparencyMldsaKeyPair(new Uint8Array(32).fill(0x51));
  const otherPair = createTransparencyMldsaKeyPair(new Uint8Array(32).fill(0x52));
  const cosigner = createTransparencyMldsaCosigner({
    name: MIRROR_NAME, secretKey: pair.secretKey, now: () => NOW_MS,
  });
  const mem = memoryState();
  const mirror = createMirror(mem, { cosigner });
  assert.equal((await mirror.addCheckpoint(addCheckpointBody(0, [], noteAt(8)))).status, 200);
  assert.equal((await mirror.addEntries(uploadBody(0, 8, payloadOf(0, 8)))).status, 200);
  const stored = (await mirror.checkpoint(LOG_ORIGIN))!.note;
  const parsedStored = parseTransparencySignedNote(stored);
  const mirrorLine = parsedStored.signatures.find((entry) => entry.name === MIRROR_NAME)!;
  const reference = `${parsedStored.body}\n\u2014 ${mirrorLine.name} ${mirrorLine.signature}\n`;
  const leaves = LEAF_HASHES.slice(0, 8);
  const hashHex = mthRange(leaves, 4, 8).toString('hex');
  const proof = subtreeProof(leaves, 4, 8);
  const body = signSubtreeBody(4, 8, hashHex, proof, reference);

  const signed = await mirror.signSubtree(body);
  assert.equal(signed.status, 200);
  assert.equal(signed.headers['content-type'], 'text/plain; charset=utf-8');
  assert.ok(signed.body.endsWith('\n'));
  const signature = signed.body.slice(0, -1);
  verifyTransparencyMldsaSubtreeCosignature({
    name: MIRROR_NAME, publicKey: pair.publicKey, origin: LOG_ORIGIN,
    start: 4, end: 8, hash: hashHex, signature,
  });
  const emptySubtree = await mirror.signSubtree(signSubtreeBody(
    0, 0, sha256([]).toString('hex'), [], reference,
  ));
  assert.equal(emptySubtree.status, 200);
  const routed = await mirror.handle({
    method: 'POST', path: '/sign-subtree', body: Buffer.from(body, 'utf8'),
  });
  assert.equal(routed.status, 200);
  verifyTransparencyMldsaSubtreeCosignature({
    name: MIRROR_NAME, publicKey: pair.publicKey, origin: LOG_ORIGIN,
    start: 4, end: 8, hash: hashHex, signature: routed.body.slice(0, -1),
  });
  const routedText = await mirror.handle({
    method: 'POST', path: '/sign-subtree', body,
  });
  assert.equal(routedText.status, 200);
  assert.equal(routedText.headers['content-type'], 'text/plain; charset=utf-8');
  const wrongMethod = await mirror.handle({ method: 'GET', path: '/sign-subtree' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, 'POST');
  assert.equal(wrongMethod.body, 'method not allowed\n');

  for (const bad of [null, 42, '', body.slice(0, -1)]) {
    const reply = await mirror.signSubtree(bad);
    assert.equal(reply.status, 400);
    assert.equal(reply.body, 'malformed sign-subtree request\n');
  }
  const otherLog = 'other.example/sign-subtree';
  const otherNote = signerFor(otherLog).signCheckpoint({ treeSize: 8, rootHash: rootHex(8) });
  const otherLine = cosigner.cosign(otherNote);
  const otherReference = `${parseTransparencySignedNote(otherNote).body}\n${otherLine}`;
  const unknownOrigin = await mirror.signSubtree(signSubtreeBody(
    0, 4, mthRange(leaves, 0, 4).toString('hex'), subtreeProof(leaves, 0, 4), otherReference,
  ));
  assert.equal(unknownOrigin.status, 404);
  assert.equal(unknownOrigin.body, 'unknown log origin\n');
  const beyond = await mirror.signSubtree(signSubtreeBody(
    8, 16, hashHex, [], reference,
  ));
  assert.equal(beyond.status, 400);
  assert.equal(beyond.body, 'subtree end exceeds the checkpoint tree size\n');
  const twoSignatures = await mirror.signSubtree(signSubtreeBody(4, 8, hashHex, proof, stored));
  assert.equal(twoSignatures.status, 400);
  assert.equal(twoSignatures.body, 'reference checkpoint must carry exactly one signature\n');
  const logOnly = await mirror.signSubtree(signSubtreeBody(4, 8, hashHex, proof, noteAt(8)));
  assert.equal(logOnly.status, 403);
  assert.equal(logOnly.body, 'reference checkpoint is not signed by this mirror\n');
  const otherKey = createTransparencyMldsaCosigner({
    name: MIRROR_NAME, secretKey: otherPair.secretKey, now: () => NOW_MS,
  });
  const otherKeyReference = `${parsedStored.body}\n${otherKey.cosign(noteAt(8))}`;
  const wrongKey = await mirror.signSubtree(signSubtreeBody(
    4, 8, hashHex, proof, otherKeyReference,
  ));
  assert.equal(wrongKey.status, 403);
  assert.equal(wrongKey.body, 'reference checkpoint is not signed by this mirror\n');

  const tamperedLines = reference.slice(0, -1).split('\n');
  const lineIndex = tamperedLines.findIndex((line) => line.startsWith(`\u2014 ${MIRROR_NAME} `));
  const payload = Buffer.from(tamperedLines[lineIndex]!.slice(`\u2014 ${MIRROR_NAME} `.length), 'base64');
  payload[payload.length - 1] = payload[payload.length - 1]! ^ 0x01;
  tamperedLines[lineIndex] = `\u2014 ${MIRROR_NAME} ${payload.toString('base64')}`;
  const tampered = await mirror.signSubtree(signSubtreeBody(
    4, 8, hashHex, proof, `${tamperedLines.join('\n')}\n`,
  ));
  assert.equal(tampered.status, 403);
  assert.equal(tampered.body, 'reference checkpoint signature is invalid\n');

  for (const invalid of [
    signSubtreeBody(4, 8, mthRange(leaves, 0, 4).toString('hex'), proof, reference),
    signSubtreeBody(4, 8, hashHex, proof.slice(0, -1), reference),
    signSubtreeBody(4, 8, hashHex, [...proof, Buffer.alloc(32, 0x99)], reference),
  ]) {
    const reply = await mirror.signSubtree(invalid);
    assert.equal(reply.status, 422);
    assert.equal(reply.body, 'subtree consistency proof does not verify\n');
  }

  const brokenMem = memoryState();
  const broken = createMirror(brokenMem, {
    cosigner: { ...cosigner, cosignSubtree: () => 42 },
  });
  assert.equal((await broken.addCheckpoint(addCheckpointBody(0, [], noteAt(8)))).status, 200);
  assert.equal((await broken.addEntries(uploadBody(0, 8, payloadOf(0, 8)))).status, 200);
  await assert.rejects(broken.signSubtree(body), isCode(MALFORMED));

  const server = await startTransparencyMirrorServer({ mirror });
  try {
    const reply = await requestBuffer(
      `${server.url}/sign-subtree`, 'POST', body, { 'content-type': 'text/plain' },
    );
    assert.equal(reply.status, 200);
    verifyTransparencyMldsaSubtreeCosignature({
      name: MIRROR_NAME, publicKey: pair.publicKey, origin: LOG_ORIGIN,
      start: 4, end: 8, hash: hashHex, signature: reply.body.toString('utf8').slice(0, -1),
    });
    const getReply = await requestBuffer(`${server.url}/sign-subtree`, 'GET', Buffer.alloc(0));
    assert.equal(getReply.status, 405);
    assert.equal(getReply.headers.allow, 'POST');
  } finally {
    await server.close();
  }
});
