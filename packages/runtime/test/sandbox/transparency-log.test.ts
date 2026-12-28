import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  TRANSPARENCY_LOG_DEFAULTS,
  TRANSPARENCY_LOG_ERRORS,
  createTransparencyLog,
  createTransparencySigner,
  createTransparencyVerifier,
  transparencyCheckpointInput,
  transparencyLeafHash,
  verifyTransparencyConsistency,
  verifyTransparencyInclusion,
} from '../../dist/sandbox/index.js';
import type {
  ConsensusDecisionLog, SignedTransparencyCheckpoint, TransparencyLogEntry,
  TransparencyLogOptions, TransparencySigner,
} from '../../dist/sandbox/index.js';

const MALFORMED = TRANSPARENCY_LOG_ERRORS.MALFORMED;
const FORGED = TRANSPARENCY_LOG_ERRORS.FORGED;
const MISMATCH = TRANSPARENCY_LOG_ERRORS.MISMATCH;
const FULL = TRANSPARENCY_LOG_ERRORS.FULL;
const CONTENDED = TRANSPARENCY_LOG_ERRORS.CONTENDED;

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;
const isCode = (code: string) => (error: unknown): boolean => codeOf(error) === code;
const KEY = 'test.transparency.log';
const LOG_ID = 'operon.test.transparency';
const KEY_ID = 'tlog-key-1';

const pair = generateKeyPairSync('ed25519');
const otherPair = generateKeyPairSync('ed25519');
const ecPair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PRIVATE_KEY = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PUBLIC_KEY = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const otherPublicKey = otherPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const ecPrivateKey = ecPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const ecPublicKey = ecPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const SIGNER = createTransparencySigner({ logId: LOG_ID, keyId: KEY_ID, privateKey: PRIVATE_KEY });
const VERIFIER = createTransparencyVerifier({ logId: LOG_ID, trustedKeys: { [KEY_ID]: PUBLIC_KEY } });
const ZERO_HASH = '0'.repeat(64);
const EMPTY_ROOT = createHash('sha256').update('').digest('hex');
const VALID_RECORDED_AT = '2023-11-14T22:13:20.000Z';

type ScriptedCompare<T> = (
  key: string, expect: T | undefined, next: T, store: Map<string, unknown>,
) => { applied: boolean; value: T | undefined; attempts: number };

interface MemoryLog {
  readonly log: ConsensusDecisionLog;
  readonly store: Map<string, unknown>;
  readonly plan: Array<ScriptedCompare<unknown>>;
}

function memoryLog(initial?: unknown, key = KEY): MemoryLog {
  const store = new Map<string, unknown>();
  if (initial !== undefined) store.set(key, initial);
  const plan: Array<ScriptedCompare<unknown>> = [];
  const log: ConsensusDecisionLog = {
    async read<T>(name: string): Promise<T | undefined> {
      return store.has(name) ? store.get(name) as T : undefined;
    },
    async compareAndSet<T>(
      name: string, expect: T | undefined, next: T,
    ): Promise<{ applied: boolean; value: T | undefined; attempts: number }> {
      const scripted = plan.shift() as ScriptedCompare<T> | undefined;
      if (scripted !== undefined) return scripted(name, expect, next, store);
      if (store.has(name) ? store.get(name) !== expect : expect !== undefined) {
        return { applied: false, value: undefined, attempts: 1 };
      }
      store.set(name, next);
      return { applied: true, value: next, attempts: 1 };
    },
  };
  return { log, store, plan };
}

function tickingClock(start = 1_700_000_000_000, step = 1000): { now: () => number } {
  let current = start;
  return {
    now: () => {
      const value = current;
      current += step;
      return value;
    },
  };
}

function makeLog(log: MemoryLog, options: Partial<TransparencyLogOptions> = {}) {
  return createTransparencyLog({
    log: log.log,
    signer: SIGNER,
    key: KEY,
    ...options,
  });
}

function entry(index: number, kind = 'permit.issued', recordedAt = VALID_RECORDED_AT): TransparencyLogEntry {
  return { kind, payload: { index }, recordedAt };
}

function nodeHash(left: string, right: string): string {
  return createHash('sha256')
    .update(Buffer.from([0x01]))
    .update(Buffer.from(left, 'hex'))
    .update(Buffer.from(right, 'hex'))
    .digest('hex');
}

// An independent RFC 9162 section 2.1.2 stack computation of the root.
function stackRoot(leafHashes: readonly string[]): string {
  if (leafHashes.length === 0) return EMPTY_ROOT;
  const stack: string[] = [];
  for (let index = 0; index < leafHashes.length; index += 1) {
    stack.push(leafHashes[index]!);
    let trailing = 0;
    let value = index;
    while (value % 2 === 1) {
      trailing += 1;
      value = Math.floor(value / 2);
    }
    for (let merge = 0; merge < trailing; merge += 1) {
      const right = stack.pop()!;
      const left = stack.pop()!;
      stack.push(nodeHash(left, right));
    }
  }
  while (stack.length > 1) {
    const right = stack.pop()!;
    const left = stack.pop()!;
    stack.push(nodeHash(left, right));
  }
  return stack[0]!;
}

function mutate<T extends object>(value: T, patch: Record<string, unknown>): Record<string, unknown> {
  return { ...value, ...patch };
}

test('transparency log trees match an independent stack root and verify every inclusion and consistency proof', async () => {
  const store = memoryLog();
  const clock = tickingClock();
  const log = makeLog(store, { now: clock.now });

  const emptyHead = await log.checkpoint();
  assert.equal(emptyHead.treeSize, 0);
  assert.equal(emptyHead.rootHash, EMPTY_ROOT);
  assert.deepEqual(VERIFIER.verify(emptyHead), {
    logId: LOG_ID, treeSize: 0, rootHash: EMPTY_ROOT, issuedAt: emptyHead.issuedAt,
  });
  assert.equal(await log.leaf(0), null);
  assert.rejects(log.inclusionProof(0), isCode(MALFORMED));

  const hashes: string[] = [];
  const appends: Array<SignedTransparencyCheckpoint & { leafHash: string }> = [];
  for (let index = 0; index < 17; index += 1) {
    const result = await log.append({ kind: 'permit.issued', payload: { index, nested: [index, { ok: true }] } });
    assert.equal(result.index, index);
    assert.equal(result.treeSize, index + 1);
    assert.equal(result.leafHash, transparencyLeafHash({
      kind: 'permit.issued', payload: { index, nested: [index, { ok: true }] }, recordedAt: result.checkpoint.issuedAt,
    }));
    assert.equal(result.rootHash, stackRoot([...hashes, result.leafHash]));
    assert.equal(result.checkpoint.treeSize, index + 1);
    assert.equal(result.checkpoint.rootHash, result.rootHash);
    assert.equal(VERIFIER.verify(result.checkpoint).treeSize, index + 1);
    hashes.push(result.leafHash);
    appends.push({ ...result.checkpoint, leafHash: result.leafHash });

    for (let leaf = 0; leaf <= index; leaf += 1) {
      const proof = await log.inclusionProof(leaf);
      assert.equal(proof.index, leaf);
      assert.equal(proof.treeSize, index + 1);
      assert.equal(proof.leafHash, hashes[leaf]);
      assert.equal(proof.rootHash, result.rootHash);
      assert.doesNotThrow(() => verifyTransparencyInclusion(proof));
    }
    const historical = await log.inclusionProof(0, 1);
    assert.equal(historical.treeSize, 1);
    assert.equal(historical.rootHash, appends[0]!.rootHash);
    assert.doesNotThrow(() => verifyTransparencyInclusion(historical));

    for (let first = 1; first <= index + 1; first += 1) {
      for (let second = first; second <= index + 1; second += 1) {
        const proof = await log.consistencyProof(first, second);
        assert.equal(proof.first, first);
        assert.equal(proof.second, second);
        assert.equal(proof.firstRootHash, stackRoot(hashes.slice(0, first)));
        assert.equal(proof.secondRootHash, stackRoot(hashes.slice(0, second)));
        if (first === second) assert.deepEqual(proof.path, []);
        assert.doesNotThrow(() => verifyTransparencyConsistency(proof));
      }
    }
  }

  // RFC 6962 section 2.1.5: audit paths for a 7-leaf tree have these shapes.
  const leaves = hashes.slice(0, 7).map((hash) => Buffer.from(hash, 'hex'));
  const leafNode = (start: number, count: number): Buffer => {
    if (count === 1) return leaves[start]!;
    let power = 1;
    while (power * 2 < count) power *= 2;
    const left = leafNode(start, power);
    const right = leafNode(start + power, count - power);
    return createHash('sha256').update(Buffer.from([0x01])).update(left).update(right).digest();
  };
  const seven = log;
  assert.equal((await seven.inclusionProof(0, 7)).path.length, 3);
  assert.equal((await seven.inclusionProof(3, 7)).path.length, 3);
  assert.equal((await seven.inclusionProof(4, 7)).path.length, 3);
  assert.deepEqual((await seven.inclusionProof(6, 7)).path, [
    leafNode(4, 2).toString('hex'), leafNode(0, 4).toString('hex'),
  ]);
  assert.deepEqual((await seven.consistencyProof(3, 7)).path.length, 4);
  assert.deepEqual((await seven.consistencyProof(4, 7)).path, [leafNode(4, 3).toString('hex')]);
  assert.deepEqual((await seven.consistencyProof(6, 7)).path.length, 3);
  assert.equal(await seven.leaf(0).then((leaf) => leaf!.leafHash), hashes[0]);
  assert.equal(await seven.leaf(99).then((leaf) => leaf), null);
  assert.match(await seven.digest(), /^[0-9a-f]{64}$/);
});

test('inclusion proof verification rejects malformed and mismatched proofs with named codes', async () => {
  const memory = memoryLog();
  const log = makeLog(memory, { now: tickingClock().now });
  for (let index = 0; index < 7; index += 1) {
    await log.append({ kind: 'audit.event', payload: { index } });
  }
  const proof = await log.inclusionProof(3);
  assert.equal(proof.path.length, 3);
  const validHash = proof.path[0]!;

  const malformed: unknown[] = [
    null, [], 'proof', 7,
    { ...proof, extra: 1 },
    mutate(proof, { unknown: 1 }),
    { index: proof.index, treeSize: proof.treeSize, leafHash: proof.leafHash, rootHash: proof.rootHash },
    mutate(proof, { index: -1 }),
    mutate(proof, { index: '3' }),
    mutate(proof, { index: 3.5 }),
    mutate(proof, { index: 8 }),
    mutate(proof, { treeSize: 0 }),
    mutate(proof, { treeSize: 3 }),
    mutate(proof, { treeSize: Number.MAX_SAFE_INTEGER + 1 }),
    mutate(proof, { leafHash: 'A'.repeat(64) }),
    mutate(proof, { leafHash: 7 }),
    mutate(proof, { rootHash: 'not-a-hash' }),
    mutate(proof, { path: 'nope' }),
    mutate(proof, { path: Array.from({ length: 65 }, () => validHash) }),
    mutate(proof, { path: [...proof.path, 9] }),
  ];
  for (const candidate of malformed) {
    assert.throws(() => verifyTransparencyInclusion(candidate), isCode(MALFORMED), JSON.stringify(candidate));
  }

  const mismatched: unknown[] = [
    mutate(proof, { rootHash: ZERO_HASH }),
    mutate(proof, { leafHash: ZERO_HASH }),
    mutate(proof, { path: [ZERO_HASH, ...proof.path.slice(1)] }),
    mutate(proof, { path: proof.path.slice(0, -1) }),
    mutate(proof, { path: [...proof.path, ZERO_HASH] }),
    mutate(proof, { index: 0 }),
  ];
  for (const candidate of mismatched) {
    assert.throws(() => verifyTransparencyInclusion(candidate), isCode(MISMATCH), JSON.stringify(candidate));
  }

  // The single-leaf tree has an empty path; any extra node is refused.
  const single = await log.inclusionProof(0, 1);
  assert.deepEqual(single.path, []);
  assert.doesNotThrow(() => verifyTransparencyInclusion(single));
  assert.throws(
    () => verifyTransparencyInclusion({ ...single, path: [ZERO_HASH] }), isCode(MISMATCH),
  );
});

test('consistency proof verification rejects malformed and mismatched proofs with named codes', async () => {
  const memory = memoryLog();
  const log = makeLog(memory, { now: tickingClock().now });
  for (let index = 0; index < 9; index += 1) {
    await log.append({ kind: 'audit.event', payload: { index } });
  }
  const proof = await log.consistencyProof(3, 9);
  const hash = proof.path[0]!;

  const malformed: unknown[] = [
    null, [], 'proof', 5,
    { ...proof, extra: 1 },
    mutate(proof, { other: 1 }),
    { first: 3, second: 9, firstRootHash: proof.firstRootHash, secondRootHash: proof.secondRootHash },
    mutate(proof, { first: 0 }),
    mutate(proof, { first: '3' }),
    mutate(proof, { first: 1.5 }),
    mutate(proof, { first: 10 }),
    mutate(proof, { second: 0 }),
    mutate(proof, { second: 1.5 }),
    mutate(proof, { second: Number.MAX_SAFE_INTEGER + 1 }),
    mutate(proof, { firstRootHash: 'x' }),
    mutate(proof, { secondRootHash: 7 }),
    mutate(proof, { path: 'nope' }),
    mutate(proof, { path: Array.from({ length: 65 }, () => hash) }),
    mutate(proof, { path: [...proof.path, 'bad'] }),
  ];
  for (const candidate of malformed) {
    assert.throws(
      () => verifyTransparencyConsistency(candidate), isCode(MALFORMED), JSON.stringify(candidate),
    );
  }

  const equal = await log.consistencyProof(4, 4);
  assert.deepEqual(equal.path, []);
  assert.doesNotThrow(() => verifyTransparencyConsistency(equal));
  const mismatched: unknown[] = [
    mutate(proof, { firstRootHash: ZERO_HASH }),
    mutate(proof, { secondRootHash: ZERO_HASH }),
    mutate(proof, { path: [ZERO_HASH, ...proof.path.slice(1)] }),
    mutate(proof, { path: proof.path.slice(0, -1) }),
    mutate(proof, { path: [...proof.path, ZERO_HASH] }),
    mutate(proof, { path: Array.from({ length: 10 }, () => ZERO_HASH) }),
    mutate(equal, { path: [ZERO_HASH] }),
    mutate(equal, { secondRootHash: ZERO_HASH }),
    mutate(proof, { path: [] }),
  ];
  for (const candidate of mismatched) {
    assert.throws(
      () => verifyTransparencyConsistency(candidate), isCode(MISMATCH), JSON.stringify(candidate),
    );
  }

  // A power-of-two prefix proof prepends the first root; altering the prefix
  // size without changing the nodes must not verify.
  const power = await log.consistencyProof(4, 9);
  assert.doesNotThrow(() => verifyTransparencyConsistency(power));
  assert.throws(
    () => verifyTransparencyConsistency({ ...power, first: 5, path: power.path }),
    isCode(MISMATCH),
  );
  // Paths that run out of nodes before the tree size is consumed fail closed.
  assert.throws(
    () => verifyTransparencyConsistency({ ...proof, path: proof.path.slice(0, 1) }),
    isCode(MISMATCH),
  );
});

test('transparency log options, entry shapes, payload rules and stores fail closed', async () => {
  const base = { log: memoryLog().log, signer: SIGNER };
  const badOptions: unknown[] = [
    null, [], 'x',
    {},
    { ...base, log: null },
    { ...base, log: [] },
    { ...base, log: {} },
    { ...base, log: { read: () => undefined } },
    { ...base, log: { compareAndSet: () => undefined } },
    { ...base, signer: null },
    { ...base, signer: {} },
    { ...base, signer: { logId: LOG_ID, keyId: KEY_ID } },
    { ...base, signer: { logId: 7, keyId: KEY_ID, sign: () => 'x'.repeat(20) } },
    { ...base, signer: { logId: 'bad id', keyId: KEY_ID, sign: () => 'x'.repeat(20) } },
    { ...base, signer: { logId: LOG_ID, keyId: 'bad id', sign: () => 'x'.repeat(20) } },
    { ...base, signer: { logId: LOG_ID, keyId: KEY_ID, sign: 'x' } },
    { ...base, signer: { ...SIGNER, extra: true } },
    { ...base, extra: true },
    { ...base, key: 5 },
    { ...base, key: '   ' },
    { ...base, key: 'k'.repeat(257) },
    { ...base, maxAttempts: '4' },
    { ...base, maxAttempts: 1.5 },
    { ...base, maxAttempts: 0 },
    { ...base, maxAttempts: 65 },
    { ...base, maxEntries: 0 },
    { ...base, maxEntries: 1_000_001 },
    { ...base, maxEntryBytes: 0 },
    { ...base, maxEntryBytes: 1_048_577 },
    { ...base, now: 5 },
  ];
  for (const options of badOptions) {
    assert.throws(
      () => createTransparencyLog(options as TransparencyLogOptions),
      isCode(MALFORMED), JSON.stringify(options),
    );
  }
  const log = makeLog(memoryLog(), { now: tickingClock().now });
  assert.equal(Object.isFrozen(log), true);

  const invalidInputs: unknown[] = [
    null, [], 'x', {},
    { kind: 'audit.event', payload: { ok: true }, extra: 1 },
    { kind: 5, payload: { ok: true } },
    { kind: 'Bad.Kind', payload: { ok: true } },
    { kind: 'audit.event' },
    { kind: 'audit.event', payload: undefined },
    { kind: 'audit.event', payload: Number.NaN },
    { kind: 'audit.event', payload: Number.POSITIVE_INFINITY },
    { kind: 'audit.event', payload: () => 1 },
    { kind: 'audit.event', payload: 1n },
    { kind: 'audit.event', payload: new Date(0) },
    { kind: 'audit.event', payload: [undefined] },
    { kind: 'audit.event', payload: Object.create({ inherited: true }) },
  ];
  for (const input of invalidInputs) {
    await assert.rejects(
      log.append(input as never), isCode(MALFORMED), String(input),
    );
  }
  const deep = { value: 1 };
  let nested: unknown = deep;
  for (let depth = 0; depth < 66; depth += 1) nested = [nested];
  await assert.rejects(log.append({ kind: 'audit.event', payload: nested }), isCode(MALFORMED));

  // Object.create(null) and every JSON scalar are accepted and canonicalised.
  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { b: 2, a: 1 });
  const accepted = [
    null, true, false, 0, -0, 1.5, 'text', [1, { a: 2 }], nullProto,
  ];
  for (let index = 0; index < accepted.length; index += 1) {
    const result = await log.append({ kind: 'audit.event', payload: accepted[index] });
    assert.equal(result.index, index);
  }

  // Entry shape validation on the public hash helper covers each field rule.
  const leafCases: unknown[] = [
    null, [],
    { kind: 'audit.event', payload: 1 },
    { kind: 'audit.event', payload: 1, recordedAt: VALID_RECORDED_AT, extra: 1 },
    { kind: 'audit.event', payload: 1, other: VALID_RECORDED_AT },
    { kind: 1, payload: 1, recordedAt: VALID_RECORDED_AT },
    { kind: 'Bad', payload: 1, recordedAt: VALID_RECORDED_AT },
    { kind: 'audit.event', payload: 1, recordedAt: 1 },
    { kind: 'audit.event', payload: 1, recordedAt: '2023-11-14T22:13:20Z' },
    { kind: 'audit.event', payload: 1, recordedAt: '9999-99-99T99:99:99.999Z' },
    { kind: 'audit.event', payload: 1, recordedAt: '2023-02-29T00:00:00.000Z' },
    { kind: 'audit.event', payload: undefined, recordedAt: VALID_RECORDED_AT },
  ];
  for (const candidate of leafCases) {
    assert.throws(() => transparencyLeafHash(candidate), isCode(MALFORMED), JSON.stringify(candidate));
  }
  assert.match(transparencyLeafHash(entry(1)), /^[0-9a-f]{64}$/);

  const small = makeLog(memoryLog(), { now: tickingClock().now, maxEntries: 2 });
  await small.append({ kind: 'audit.event', payload: { n: 1 } });
  await small.append({ kind: 'audit.event', payload: { n: 2 } });
  await assert.rejects(small.append({ kind: 'audit.event', payload: { n: 3 } }), isCode(FULL));
  await assert.rejects(
    makeLog(memoryLog(), { now: tickingClock().now, maxEntryBytes: 80 })
      .append({ kind: 'audit.event', payload: { n: 'x'.repeat(100) } }),
    isCode(MALFORMED),
  );

  for (const badNow of [-1, Number.NaN, 1.5, 8_640_000_000_000_001, 'now']) {
    const broken = makeLog(memoryLog(), { now: () => badNow as unknown as number });
    await assert.rejects(broken.append({ kind: 'audit.event', payload: 1 }), isCode(MALFORMED));
    await assert.rejects(broken.checkpoint(), isCode(MALFORMED));
  }

  const storedCases: unknown[] = [
    null, [],
    { schemaVersion: 1 },
    { schemaVersion: 1, entries: [], extra: 1 },
    { schemaVersion: 2, entries: [] },
    { schemaVersion: 1, entries: {} },
    { schemaVersion: 1, entries: [null] },
    { schemaVersion: 1, entries: [{ kind: 'audit.event', payload: 1 }] },
    { schemaVersion: 1, entries: [{ kind: 'Bad', payload: 1, recordedAt: VALID_RECORDED_AT }] },
    { schemaVersion: 1, entries: [{ kind: 'audit.event', payload: 1, recordedAt: 'nope' }] },
    {
      schemaVersion: 1,
      entries: [
        { kind: 'audit.event', payload: 1, recordedAt: VALID_RECORDED_AT },
        { kind: 'audit.event', payload: 1, recordedAt: VALID_RECORDED_AT },
        { kind: 'audit.event', payload: 1, recordedAt: VALID_RECORDED_AT },
      ],
    },
  ];
  for (const stored of storedCases) {
    const broken = makeLog(memoryLog(stored), { maxEntries: 2, now: tickingClock().now });
    await assert.rejects(broken.checkpoint(), isCode(MALFORMED), JSON.stringify(stored));
  }
  const oversizedStored = makeLog(memoryLog({
    schemaVersion: 1,
    entries: [{ kind: 'audit.event', payload: 'x'.repeat(100), recordedAt: VALID_RECORDED_AT }],
  }), { maxEntryBytes: 32, now: tickingClock().now });
  await assert.rejects(oversizedStored.checkpoint(), isCode(MALFORMED));
});

test('transparency log orders concurrent appends, replays losing compares and refuses exhaustion', async () => {
  const memory = memoryLog();
  const log = makeLog(memory, { now: tickingClock().now, maxAttempts: 2 });

  // A competing writer installs a winner after this append's read and before
  // its compare; the retry must observe the winner and append after it.
  let winnerState: unknown;
  memory.plan.push((key, _expect, next, store) => {
    winnerState = next;
    const winnerEntry = {
      kind: 'audit.concurrent', payload: { winner: true }, recordedAt: '2023-11-14T22:13:21.000Z',
    };
    const winner = {
      schemaVersion: 1,
      entries: [{ kind: 'audit.event', payload: { n: 1 }, recordedAt: VALID_RECORDED_AT }],
    };
    void winnerEntry;
    store.set(key, winner);
    return { applied: false, value: undefined, attempts: 1 };
  });
  void winnerState;
  const result = await log.append({ kind: 'audit.event', payload: { n: 2 } });
  assert.equal(result.index, 1);
  assert.equal(result.treeSize, 2);
  const state = memory.store.get(KEY) as { entries: TransparencyLogEntry[] };
  assert.equal(state.entries.length, 2);
  assert.deepEqual(state.entries[0], {
    kind: 'audit.event', payload: { n: 1 }, recordedAt: VALID_RECORDED_AT,
  });
  assert.equal(state.entries[1]!.recordedAt, result.checkpoint.issuedAt);

  // A compare that keeps losing exhausts the bounded attempt budget.
  const contendedLog = makeLog(memory, { now: tickingClock().now, maxAttempts: 2 });
  memory.plan.push(
    () => ({ applied: false, value: undefined, attempts: 1 }),
    () => ({ applied: false, value: undefined, attempts: 1 }),
  );
  await assert.rejects(
    contendedLog.append({ kind: 'audit.event', payload: { n: 3 } }),
    (error: unknown) => isCode(CONTENDED)(error)
      && (error as { details?: { maxAttempts?: unknown } }).details?.maxAttempts === 2,
  );

  // A default compare against stale state also refuses rather than overwrites.
  const staleMemory = memoryLog();
  const staleLog = makeLog(staleMemory, { now: tickingClock().now, maxAttempts: 1 });
  staleMemory.plan.push((key, _expect, _next, store) => {
    store.set(key, { schemaVersion: 1, entries: [] });
    return { applied: false, value: undefined, attempts: 1 };
  });
  await assert.rejects(staleLog.append({ kind: 'audit.event', payload: { n: 1 } }), isCode(CONTENDED));
});

test('payloads and read views are detached from caller mutation', async () => {
  const memory = memoryLog();
  const log = makeLog(memory, { now: tickingClock().now });
  const payload = { nested: { value: 1 } };
  const result = await log.append({ kind: 'audit.event', payload });
  payload.nested.value = 2;
  const leaf = await log.leaf(0);
  assert.deepEqual(leaf!.entry.payload, { nested: { value: 1 } });
  assert.equal(leaf!.leafHash, result.leafHash);
  (leaf!.entry.payload as { nested: { value: number } }).nested.value = 99;
  assert.deepEqual((await log.leaf(0))!.entry.payload, { nested: { value: 1 } });
  assert.equal((await log.leaf(0))!.leafHash, result.leafHash);

  const inserted = await log.append({ kind: 'audit.event', payload: { n: 2 } });
  assert.equal(inserted.treeSize, 2);
  await assert.rejects(log.leaf(-1), isCode(MALFORMED));
  await assert.rejects(log.leaf(1.5), isCode(MALFORMED));
  await assert.rejects(log.leaf('0' as never), isCode(MALFORMED));
  await assert.rejects(log.leaf(Number.MAX_SAFE_INTEGER + 1), isCode(MALFORMED));
  await assert.rejects(log.inclusionProof(-1), isCode(MALFORMED));
  await assert.rejects(log.inclusionProof(0, 0), isCode(MALFORMED));
  await assert.rejects(log.inclusionProof(0, 3), isCode(MALFORMED));
  await assert.rejects(log.inclusionProof(2), isCode(MALFORMED));
  await assert.rejects(log.consistencyProof(0, 2), isCode(MALFORMED));
  await assert.rejects(log.consistencyProof(1, 0), isCode(MALFORMED));
  await assert.rejects(log.consistencyProof(2, 1), isCode(MALFORMED));
  await assert.rejects(log.consistencyProof(1, 3), isCode(MALFORMED));
  await assert.rejects(log.consistencyProof(1.5, 2), isCode(MALFORMED));
});

test('checkpoint signers and verifiers enforce keys, formats and signatures', () => {
  const signerCases: unknown[] = [
    null, [], {},
    { logId: LOG_ID, keyId: KEY_ID, privateKey: PRIVATE_KEY, extra: true },
    { logId: 1, keyId: KEY_ID, privateKey: PRIVATE_KEY },
    { logId: 'bad id', keyId: KEY_ID, privateKey: PRIVATE_KEY },
    { logId: LOG_ID, keyId: 'bad id', privateKey: PRIVATE_KEY },
    { logId: LOG_ID, keyId: KEY_ID, privateKey: 7 },
    { logId: LOG_ID, keyId: KEY_ID, privateKey: '' },
    { logId: LOG_ID, keyId: KEY_ID, privateKey: 'not-a-key' },
    { logId: LOG_ID, keyId: KEY_ID, privateKey: ecPrivateKey },
  ];
  for (const options of signerCases) {
    assert.throws(() => createTransparencySigner(options as never), isCode(MALFORMED));
  }
  const signer = createTransparencySigner({
    logId: LOG_ID, keyId: KEY_ID, privateKey: PRIVATE_KEY,
  });
  assert.equal(Object.isFrozen(signer), true);
  assert.equal(signer.logId, LOG_ID);
  assert.equal(signer.keyId, KEY_ID);
  assert.match(signer.sign('input'), /^[A-Za-z0-9_-]{16,512}$/);
  assert.throws(() => signer.sign(''), isCode(MALFORMED));
  assert.throws(() => signer.sign(5 as never), isCode(MALFORMED));

  const verifierCases: unknown[] = [
    null, [], {},
    { logId: LOG_ID, trustedKeys: {}, extra: true },
    { logId: 7, trustedKeys: {} },
    { logId: 'bad id', trustedKeys: {} },
    { logId: LOG_ID, trustedKeys: [] },
    { logId: LOG_ID, trustedKeys: { 'bad id': PUBLIC_KEY } },
    { logId: LOG_ID, trustedKeys: { [KEY_ID]: 7 } },
    { logId: LOG_ID, trustedKeys: { [KEY_ID]: '' } },
    { logId: LOG_ID, trustedKeys: { [KEY_ID]: 'not-a-key' } },
    { logId: LOG_ID, trustedKeys: { [KEY_ID]: ecPublicKey } },
  ];
  for (const options of verifierCases) {
    assert.throws(() => createTransparencyVerifier(options as never), isCode(MALFORMED));
  }
  const verifier = createTransparencyVerifier({
    logId: LOG_ID, trustedKeys: { [KEY_ID]: PUBLIC_KEY, spare: otherPublicKey },
  });
  assert.equal(Object.isFrozen(verifier), true);
  const unsigned = {
    logId: LOG_ID, treeSize: 3, rootHash: EMPTY_ROOT, issuedAt: VALID_RECORDED_AT,
  };
  const signature = signer.sign(transparencyCheckpointInput(unsigned));
  const signed = { ...unsigned, keyId: KEY_ID, signature };
  assert.deepEqual(verifier.verify(signed), unsigned);

  const malformedSigned: unknown[] = [
    null, [], 'signed', {},
    { ...signed, extra: 1 },
    mutate(signed, { bad: 1 }),
    mutate(signed, { logId: 7 }),
    mutate(signed, { logId: 'bad id' }),
    mutate(signed, { treeSize: -1 }),
    mutate(signed, { treeSize: '3' }),
    mutate(signed, { rootHash: 'x' }),
    mutate(signed, { issuedAt: 'nope' }),
    mutate(signed, { keyId: 7 }),
    mutate(signed, { keyId: 'bad id' }),
    mutate(signed, { signature: 7 }),
    mutate(signed, { signature: 'short' }),
    mutate(signed, { signature: '!'.repeat(20) }),
  ];
  for (const candidate of malformedSigned) {
    assert.throws(() => verifier.verify(candidate), isCode(MALFORMED), JSON.stringify(candidate));
  }
  assert.throws(() => verifier.verify(mutate(signed, { logId: 'other.log' })), isCode(FORGED));
  assert.throws(() => verifier.verify(mutate(signed, { keyId: 'unknown' })), isCode(FORGED));
  assert.throws(
    () => verifier.verify(mutate(signed, { signature: 'A'.repeat(86) })), isCode(FORGED),
  );
  assert.throws(
    () => verifier.verify(mutate(signed, { treeSize: 4 })), isCode(FORGED),
  );
  assert.throws(
    () => verifier.verify(mutate(signed, { issuedAt: '2023-11-14T22:13:21.000Z' })), isCode(FORGED),
  );
  assert.throws(
    () => verifier.verify(mutate(signed, { logId: LOG_ID, rootHash: ZERO_HASH })), isCode(FORGED),
  );

  const input = transparencyCheckpointInput(unsigned);
  assert.match(input, /^operon\.transparency\.checkpoint\/v1\n\{/);
  assert.equal(input, transparencyCheckpointInput({ ...unsigned }));
  const badCheckpoints: unknown[] = [
    null, [], {},
    { logId: LOG_ID, treeSize: 3, rootHash: EMPTY_ROOT, issuedAt: VALID_RECORDED_AT, extra: 1 },
    { logId: LOG_ID, treeSize: 3, rootHash: EMPTY_ROOT },
    { logId: 7, treeSize: 3, rootHash: EMPTY_ROOT, issuedAt: VALID_RECORDED_AT },
    { logId: 'bad id', treeSize: 3, rootHash: EMPTY_ROOT, issuedAt: VALID_RECORDED_AT },
    { logId: LOG_ID, treeSize: -1, rootHash: EMPTY_ROOT, issuedAt: VALID_RECORDED_AT },
    { logId: LOG_ID, treeSize: 1.5, rootHash: EMPTY_ROOT, issuedAt: VALID_RECORDED_AT },
    { logId: LOG_ID, treeSize: '3', rootHash: EMPTY_ROOT, issuedAt: VALID_RECORDED_AT },
    { logId: LOG_ID, treeSize: 3, rootHash: 'bad', issuedAt: VALID_RECORDED_AT },
    { logId: LOG_ID, treeSize: 3, rootHash: EMPTY_ROOT, issuedAt: 5 },
    { logId: LOG_ID, treeSize: 3, rootHash: EMPTY_ROOT, issuedAt: 'bad' },
    { logId: LOG_ID, treeSize: 3, rootHash: EMPTY_ROOT, issuedAt: '2023-02-29T00:00:00.000Z' },
  ];
  for (const checkpoint of badCheckpoints) {
    assert.throws(() => transparencyCheckpointInput(checkpoint), isCode(MALFORMED));
  }
});

test('log checkpoint signing rejects a malformed signer response and uses the default clock', async () => {
  const signer = (sign: (input: string) => unknown): TransparencySigner => ({
    logId: LOG_ID, keyId: KEY_ID, sign: sign as (input: string) => string,
  });
  for (const signature of [7, 'short', '!'.repeat(20)]) {
    const log = createTransparencyLog({
      log: memoryLog().log, signer: signer(() => signature),
    });
    await assert.rejects(log.checkpoint(), isCode(MALFORMED));
  }
  const defaultClock = createTransparencyLog({
    log: memoryLog().log, signer: SIGNER, key: 'custom.key',
  });
  const head = await defaultClock.checkpoint();
  assert.equal(head.treeSize, 0);
  assert.equal(head.rootHash, EMPTY_ROOT);
  assert.equal(VERIFIER.verify(head).rootHash, EMPTY_ROOT);
  assert.equal(TRANSPARENCY_LOG_DEFAULTS.key, 'operon.sandbox.transparency-log/v1');
});
