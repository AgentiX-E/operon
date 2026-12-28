import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEgressPolicy, createFilePermitLedgerStore, createMemoryWhitelistStore,
  createPermitLedger, createPermitSigner, createPermitVerifier, generatePermitKeyPair,
  FILE_PERMIT_LEDGER_DEFAULTS, PERMIT_ERRORS, SandboxError,
} from '../../dist/sandbox/index.js';
import type { PermitReceipt, VerifiedPermit } from '../../dist/sandbox/index.js';

const isCode = (code: string) => (err: unknown): boolean => err instanceof SandboxError && err.code === code;
const MALFORMED = PERMIT_ERRORS.MALFORMED;
const LOCKED = 'E_SANDBOX_LOCKED';
const T0 = Date.parse('2026-12-27T00:00:00.000Z');
const T_EXP = '2099-01-01T00:00:00.000Z';
const DIGEST = `sha256:${'c'.repeat(64)}`;
const DIST_INDEX = new URL('../../dist/sandbox/index.js', import.meta.url).href;

const keys = generatePermitKeyPair();
const signer = createPermitSigner({ keyId: 'issuer-a', privateKey: keys.privateKey, now: () => T0 });
const verifier = createPermitVerifier({ trustedKeys: { 'issuer-a': keys.publicKey }, now: () => T0 });
const demand = { host: 'api.example', port: 443, method: 'GET', argumentDigest: DIGEST };

function permit(maxUses: number, id: string): PermitReceipt {
  return signer.issue({
    id, holder: 'holder-a', host: 'api.example', port: 443, methods: ['GET'],
    argumentDigest: DIGEST, epoch: 'epoch-1', expiresAt: T_EXP, maxUses,
  });
}

function verifiedOf(receipt: PermitReceipt): VerifiedPermit {
  return verifier.verify(receipt, demand, 'epoch-1');
}

function withTemp(prefix: string, run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function spawnNode(script: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.on('close', (code) => { resolve({ code, out: out.trim(), err }); });
  });
}

function waitForFile(path: string): void {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (existsSync(path)) return;
    Atomics.wait(wait, 0, 0, 5);
  }
  throw new Error(`file did not appear: ${path}`);
}

test('FILE LEDGER persists consumption across store instances and powers egress', async () => {
  await withTemp('operon-file-ledger-', (dir) => {
    const path = join(dir, 'nested', 'ledger.json');
    const store = createFilePermitLedgerStore({ path });
    assert.deepEqual(store.read(), { schemaVersion: 1, uses: {}, tombstones: {} });
    const receipt = permit(2, 'pr_durable');
    const verified = verifiedOf(receipt);
    const first = createPermitLedger({ store, now: () => T0 }).consume(verified);
    assert.equal(first.remaining, 1);
    const onDisk = JSON.parse(readFileSync(path, 'utf8')) as { uses: Record<string, number>; tombstones: Record<string, string> };
    assert.equal(onDisk.uses.pr_durable, 1);
    assert.deepEqual(onDisk.tombstones, {});
    const reopened = createFilePermitLedgerStore({ path });
    const second = createPermitLedger({ store: reopened, now: () => T0 }).consume(verified);
    assert.equal(second.remaining, 0);
    assert.deepEqual(second.tombstonedIds, ['pr_durable']);
    assert.equal(reopened.read().tombstones.pr_durable, T_EXP);
    assert.deepEqual(reopened.read().uses, {});
    assert.throws(() => createPermitLedger({ store: reopened, now: () => T0 }).consume(verified),
      isCode(PERMIT_ERRORS.REPLAY));
    assert.equal(createPermitLedger({ store: reopened, now: () => T0 }).isTombstoned('pr_durable'), true);

    // Two egress policies over the same file-backed ledger share the replay domain.
    const egressReceipt = permit(1, 'pr_egress');
    const policy = createEgressPolicy({
      store: createMemoryWhitelistStore(), now: () => T0, epoch: 'epoch-1',
      permits: { trustedKeys: { 'issuer-a': keys.publicKey }, ledger: createPermitLedger({ store: reopened, now: () => T0 }) },
    });
    const allowed = policy.authorize({
      runId: 'r1', url: 'https://api.example/v1', method: 'GET', argumentDigest: DIGEST, permit: egressReceipt,
    });
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.via, 'permit');
    const secondPolicy = createEgressPolicy({
      store: createMemoryWhitelistStore(), now: () => T0, epoch: 'epoch-1',
      permits: { trustedKeys: { 'issuer-a': keys.publicKey }, ledger: createPermitLedger({ store, now: () => T0 }) },
    });
    assert.throws(() => secondPolicy.authorize({
      runId: 'r2', url: 'https://api.example/v1', method: 'GET', argumentDigest: DIGEST, permit: egressReceipt,
    }), isCode(PERMIT_ERRORS.REPLAY));
    assert.deepEqual(readdirSync(join(dir, 'nested')).sort(), ['ledger.json']);
  });
});

test('FILE LEDGER validates options, paths and stored state', async () => {
  assert.equal(FILE_PERMIT_LEDGER_DEFAULTS.lockStaleMs, 30_000);
  assert.equal(FILE_PERMIT_LEDGER_DEFAULTS.lockTimeoutMs, 2_000);
  for (const invalid of [null, [], 'x', 5]) {
    assert.throws(() => createFilePermitLedgerStore(invalid as never), isCode(MALFORMED));
  }
  assert.throws(() => createFilePermitLedgerStore({} as never), isCode(MALFORMED));
  assert.throws(() => createFilePermitLedgerStore({ path: '' }), isCode(MALFORMED));
  assert.throws(() => createFilePermitLedgerStore({ path: 5 as never }), isCode(MALFORMED));
  assert.throws(() => createFilePermitLedgerStore({ path: 'x', lockFile: '' }), isCode(MALFORMED));
  assert.throws(() => createFilePermitLedgerStore({ path: 'x', lockFile: 7 as never }), isCode(MALFORMED));
  for (const value of [0, -1, 1.5, '30']) {
    assert.throws(() => createFilePermitLedgerStore({ path: 'x', lockStaleMs: value as never }), isCode(MALFORMED));
  }
  for (const value of [-1, 1.5, '20']) {
    assert.throws(() => createFilePermitLedgerStore({ path: 'x', lockTimeoutMs: value as never }), isCode(MALFORMED));
  }
  assert.throws(() => createFilePermitLedgerStore({ path: 'x', now: 9 as never }), isCode(MALFORMED));

  await withTemp('operon-file-ledger-bad-', (dir) => {
    const badClock = createFilePermitLedgerStore({ path: join(dir, 'a.json'), now: () => Number.NaN });
    assert.throws(() => badClock.update((state) => state), isCode(MALFORMED));
    const textClock = createFilePermitLedgerStore({ path: join(dir, 'b.json'), now: () => 'now' as never });
    assert.throws(() => textClock.update((state) => state), isCode(MALFORMED));

    // Reading a directory is a failed read, not empty state.
    const asDir = join(dir, 'dir-state');
    mkdirSync(asDir);
    assert.throws(() => createFilePermitLedgerStore({ path: asDir }).read(), isCode(MALFORMED));

    const brokenJson = join(dir, 'broken.json');
    writeFileSync(brokenJson, '{not-json');
    assert.throws(() => createFilePermitLedgerStore({ path: brokenJson }).read(), isCode(MALFORMED));

    const wrongState = join(dir, 'wrong.json');
    writeFileSync(wrongState, JSON.stringify({ schemaVersion: 99, uses: {}, tombstones: {} }));
    assert.throws(() => createFilePermitLedgerStore({ path: wrongState }).read(), isCode(MALFORMED));

    // A custom lock file and default-clock store both persist.
    const customLock = join(dir, 'custom.lock');
    const store = createFilePermitLedgerStore({ path: join(dir, 'custom.json'), lockFile: customLock, lockTimeoutMs: 0 });
    const receipt = permit(1, 'pr_custom');
    const ledger = createPermitLedger({ store, now: () => T0 });
    ledger.consume(verifiedOf(receipt));
    assert.equal(existsSync(customLock), false);
    assert.equal(existsSync(`${join(dir, 'custom.json')}.lock`), false);

    // A lock path in a missing directory surfaces the underlying open error.
    const missing = createFilePermitLedgerStore({
      path: join(dir, 'ok.json'), lockFile: join(dir, 'missing', 'nested.lock'), lockTimeoutMs: 0,
    });
    assert.throws(() => missing.update((state) => state), (error: unknown) => (
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ));
  });
});

test('FILE LEDGER bounds lock wait, reclaims stale locks and preserves owner fencing', async () => {
  await withTemp('operon-file-ledger-lock-', async (dir) => {
    const path = join(dir, 'state.json');
    const lock = join(dir, 'state.json.lock');
    const fixed = () => Date.now();

    // Active lock: bounded wait, fail closed, leave the foreign lock alone.
    writeFileSync(lock, JSON.stringify({ pid: 999999, token: 'other', acquiredAt: new Date().toISOString() }));
    const waiting = createFilePermitLedgerStore({ path, lockStaleMs: 5_000, lockTimeoutMs: 15, now: fixed });
    const started = Date.now();
    assert.throws(() => waiting.update((state) => state), isCode(LOCKED));
    assert.ok(Date.now() - started >= 10);
    assert.equal(existsSync(lock), true);
    rmSync(lock, { force: true });

    // A live owner that releases shortly lets the waiter through after retry.
    const holder = spawn(process.execPath, ['-e', [
      "const fs=require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(lock)}, '{"token":"holder"}');`,
      `setTimeout(() => fs.rmSync(${JSON.stringify(lock)}, { force: true }), 40);`,
    ].join('')], { stdio: 'ignore' });
    waitForFile(lock);
    const retrying = createFilePermitLedgerStore({ path, lockStaleMs: 5_000, lockTimeoutMs: 1_000, now: fixed });
    retrying.update((state) => state);
    await new Promise<void>((resolve) => { holder.on('close', () => resolve()); });
    assert.equal(existsSync(lock), false);

    // A dangling symlink at the lock path makes open fail with EEXIST while
    // stat reports ENOENT: the waiter retries until the timeout instead of
    // crashing with the transient ENOENT from the filesystem.
    const dangling = `${lock}.dangling`;
    symlinkSync(join(dir, 'never-created.lock'), dangling);
    const danglingStore = createFilePermitLedgerStore({
      path, lockFile: dangling, lockStaleMs: 5_000, lockTimeoutMs: 15, now: fixed,
    });
    assert.throws(() => danglingStore.update((state) => state), isCode(LOCKED));
    rmSync(dangling, { force: true });

    // A stale lock is reclaimed after aging out.
    writeFileSync(lock, JSON.stringify({ pid: 999999, token: 'stale', acquiredAt: '2000-01-01T00:00:00.000Z' }));
    const old = new Date(Date.now() - 10_000);
    utimesSync(lock, old, old);
    const reclaim = createFilePermitLedgerStore({ path, lockStaleMs: 1_000, lockTimeoutMs: 0, now: fixed });
    reclaim.update((state) => ({ ...state, uses: { pr_stale: 1 } }));
    assert.deepEqual(reclaim.read().uses, { pr_stale: 1 });
    assert.equal(existsSync(lock), false);

    // Only the owning token may release the lock.
    const fenced = createFilePermitLedgerStore({ path, lockTimeoutMs: 0 });
    fenced.update((state) => {
      writeFileSync(lock, JSON.stringify({ token: 'replaced' }));
      return state;
    });
    assert.equal(existsSync(lock), true);
    rmSync(lock, { force: true });
    fenced.update((state) => {
      writeFileSync(lock, '{broken');
      return state;
    });
    assert.equal(existsSync(lock), true);
    rmSync(lock, { force: true });
    fenced.update((state) => {
      rmSync(lock, { force: true });
      return state;
    });
    assert.equal(existsSync(lock), false);
  });
});

test('FILE LEDGER releases the lock and preserves prior state on failed updates', async () => {
  await withTemp('operon-file-ledger-fail-', (dir) => {
    const path = join(dir, 'state.json');
    const lock = `${path}.lock`;
    const store = createFilePermitLedgerStore({ path, lockTimeoutMs: 0 });
    store.update((state) => ({ ...state, uses: { pr_keep: 2 } }));

    assert.throws(() => store.update(() => { throw new Error('mutator exploded'); }), /mutator exploded/);
    assert.equal(existsSync(lock), false);
    assert.deepEqual(store.read().uses, { pr_keep: 2 });

    assert.throws(() => store.update(() => ({ schemaVersion: 99 }) as never), isCode(MALFORMED));
    assert.equal(existsSync(lock), false);
    assert.deepEqual(store.read().uses, { pr_keep: 2 });

    // A directory at the target path makes the atomic rename fail after the
    // temp file was written; cleanup removes the temp file and releases.
    const blocked = join(dir, 'blocked.json');
    rmSync(blocked, { recursive: true, force: true });
    const blockedStore = createFilePermitLedgerStore({ path: blocked, lockTimeoutMs: 0 });
    assert.throws(() => blockedStore.update((state) => {
      mkdirSync(blocked);
      return state;
    }), (error: unknown) => ['EISDIR', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''));
    assert.equal(existsSync(`${blocked}.lock`), false);
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp')), []);
  });
});

test('FILE LEDGER enforces a single replay domain across independent processes', async () => {
  await withTemp('operon-file-ledger-proc-', async (dir) => {
    const path = join(dir, 'shared.json');
    const verifiedPath = join(dir, 'verified.json');
    const scriptPath = join(dir, 'consume.mjs');
    const verified = verifiedOf(permit(2, 'pr_shared'));
    writeFileSync(verifiedPath, JSON.stringify(verified));
    writeFileSync(scriptPath, [
      "import { readFileSync } from 'node:fs';",
      `import { createFilePermitLedgerStore, createPermitLedger } from ${JSON.stringify(DIST_INDEX)};`,
      "const [ledgerPath, receiptPath] = process.argv.slice(2);",
      "const input = JSON.parse(readFileSync(receiptPath, 'utf8'));",
      "const store = createFilePermitLedgerStore({ path: ledgerPath, lockTimeoutMs: 5000 });",
      "try {",
      "  const result = createPermitLedger({ store }).consume(input);",
      "  console.log(JSON.stringify({ ok: true, remaining: result.remaining }));",
      "} catch (error) {",
      "  console.log(JSON.stringify({ ok: false, code: error && error.code ? error.code : String(error) }));",
      "}",
    ].join('\n'));
    const results = await Promise.all([
      spawnNode(scriptPath, [path, verifiedPath]),
      spawnNode(scriptPath, [path, verifiedPath]),
      spawnNode(scriptPath, [path, verifiedPath]),
      spawnNode(scriptPath, [path, verifiedPath]),
      spawnNode(scriptPath, [path, verifiedPath]),
    ]);
    for (const result of results) {
      assert.equal(result.code, 0, `${result.out} ${result.err}`);
    }
    const parsed = results.map((result) => JSON.parse(result.out) as {
      ok: boolean; remaining?: number; code?: string;
    }).sort((left, right) => Number(right.ok) - Number(left.ok));
    assert.deepEqual(parsed.slice(0, 2).map((entry) => entry.ok), [true, true]);
    assert.deepEqual(parsed.slice(0, 2).map((entry) => entry.remaining).sort(), [0, 1]);
    assert.deepEqual(parsed.slice(2).map((entry) => entry.code), [
      PERMIT_ERRORS.REPLAY, PERMIT_ERRORS.REPLAY, PERMIT_ERRORS.REPLAY,
    ]);
    const state = createFilePermitLedgerStore({ path }).read();
    assert.deepEqual(state.uses, {});
    assert.equal(state.tombstones.pr_shared, T_EXP);
    assert.deepEqual(readdirSync(dir).sort(), ['consume.mjs', 'shared.json', 'verified.json']);

    // A fresh process after the workers still sees the replay tombstone.
    const replayScript = join(dir, 'replay.mjs');
    writeFileSync(replayScript, [
      "import { readFileSync } from 'node:fs';",
      `import { createFilePermitLedgerStore, createPermitLedger } from ${JSON.stringify(DIST_INDEX)};`,
      "const [ledgerPath, receiptPath] = process.argv.slice(2);",
      "const input = JSON.parse(readFileSync(receiptPath, 'utf8'));",
      "const store = createFilePermitLedgerStore({ path: ledgerPath, lockTimeoutMs: 5000 });",
      "console.log(JSON.stringify(createPermitLedger({ store }).isTombstoned(input.leaf.id)));",
    ].join('\n'));
    const tombstoned = await spawnNode(replayScript, [path, verifiedPath]);
    assert.equal(tombstoned.code, 0, tombstoned.err);
    assert.equal(tombstoned.out, 'true');
  });
});
