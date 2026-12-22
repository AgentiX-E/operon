import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'operon-node');

interface BinJson {
  ok: boolean;
  code: string;
  count: number;
  echo: Record<string, boolean>;
  processes: unknown[];
  capabilities: Record<string, boolean>;
  clock: string;
  sandboxTier: string;
  storage: { position: number; committedPosition: number; appliedPosition: number; epoch: number };
  closed: boolean;
  receipt: { position: number; replayed: boolean };
}

const parseJson = (text: string): BinJson => JSON.parse(text) as unknown as BinJson;

const runBin = (input: unknown) => {
  const res = spawnSync(process.execPath, [BIN], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
  });
  return {
    status: res.status,
    json: res.stdout.trim() ? parseJson(res.stdout) : null as BinJson | null,
    stderr: res.stderr,
  };
};

test('operon-node resolves capabilities for a profile', () => {
  const res = runBin({ op: 'capabilities', input: 'memory' });
  assert.equal(res.status, 0);
  assert.equal(res.json!.ok, true);
  assert.equal(res.json!.count, 4);
  assert.deepEqual(res.json!.echo, { agent: true, gateway: false, sandbox: true, skills: true });
  assert.equal(res.json!.processes.length, 4);
});

test('operon-node assembles a single-host deployment and reports storage position', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'operon-node-bin-')), 'nested', 'log.json');
  const res = runBin({ op: 'assemble', capabilities: { agent: true }, file, clock: 'injected', sandboxTier: 'S1' });
  assert.equal(res.status, 0);
  assert.deepEqual(res.json!.capabilities, { agent: true, gateway: false, sandbox: false, skills: false });
  assert.equal(res.json!.count, 2);
  assert.equal(res.json!.clock, 'injected');
  assert.equal(res.json!.sandboxTier, 'S1');
  assert.deepEqual(res.json!.storage, { position: 0, committedPosition: 0, appliedPosition: 0, epoch: 0 });
  assert.equal(res.json!.closed, true);
});

test('operon-node appends across separate processes through the journal file', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'operon-node-bin-')), 'log.json');
  const first = runBin({ op: 'append', file, body: { n: 1 } });
  assert.equal(first.status, 0);
  assert.equal(first.json!.receipt.position, 1);
  const second = runBin({
    op: 'append',
    file,
    body: { n: 2 },
    idempotency: { key: 'k', scope: 'content' },
  });
  assert.equal(second.status, 0);
  assert.equal(second.json!.receipt.position, 2);
  const replay = runBin({
    op: 'append',
    file,
    body: { n: 2 },
    idempotency: { key: 'k', scope: 'content' },
  });
  assert.equal(replay.status, 0);
  assert.equal(replay.json!.receipt.replayed, true);
  assert.equal(replay.json!.receipt.position, 2);
  const pos = runBin({ op: 'position', file });
  assert.equal(pos.status, 0);
  assert.deepEqual(pos.json!.storage, { position: 2, committedPosition: 2, appliedPosition: 2, epoch: 0 });
});

test('operon-node exits 1 with the stable code on a refusal and 2 on a malformed job', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'operon-node-bin-')), 'log.json');
  assert.equal(runBin({ op: 'append', file, body: { n: 1 } }).status, 0);
  const conflict = runBin({ op: 'append', file, body: { n: 2 }, expectedPosition: 7 });
  assert.equal(conflict.status, 1);
  assert.equal(conflict.json!.ok, false);
  assert.equal(conflict.json!.code, 'E_STORAGE_POSITION_CONFLICT');
  const schema = runBin({ op: 'append', file });
  assert.equal(schema.status, 1);
  assert.equal(schema.json!.code, 'E_STORAGE_SCHEMA');
  const profile = runBin({ op: 'assemble', capabilities: 'turbo' });
  assert.equal(profile.status, 1);
  assert.equal(profile.json!.code, 'E_CAPABILITY_PROFILE_UNKNOWN');

  const notJson = runBin('{oops');
  assert.equal(notJson.status, 2);
  assert.equal(notJson.json!.code, 'E_NODE_JOB_INVALID');
  const array = runBin([]);
  assert.equal(array.status, 2);
  assert.equal(array.json!.code, 'E_NODE_JOB_INVALID');
  const unknown = runBin({ op: 'explode' });
  assert.equal(unknown.status, 2);
  assert.equal(unknown.json!.code, 'E_NODE_JOB_INVALID');
});
