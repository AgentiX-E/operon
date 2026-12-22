import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createReference } from '../dist/index.js';

const BIN = fileURLToPath(new URL('../bin/operon-federation', import.meta.url));

const runBin = (job: unknown) => {
  const result = spawnSync(process.execPath, [BIN], {
    input: typeof job === 'string' ? job : JSON.stringify(job),
    encoding: 'utf8',
  });
  return { status: result.status, json: result.stdout ? JSON.parse(result.stdout) : null };
};

test('the federation process verifies references and refuses malformed jobs', () => {
  const refused = runBin({ op: 'reference', reference: null });
  assert.equal(refused.status, 1);
  assert.equal(refused.json.code, 'E_FEDERATION_REFERENCE_INVALID');

  const ok = runBin({ op: 'reference', reference: createReference({ epoch: 2, lsn: 4, content: 'payload' }) });
  assert.equal(ok.status, 0);
  assert.equal(ok.json.reference.lsn, 4);
  assert.equal(ok.json.reference.epoch, 2);

  const malformed = runBin('{oops');
  assert.equal(malformed.status, 2);
  assert.equal(malformed.json.code, 'E_FEDERATION_JOB_INVALID');
  assert.equal(runBin([]).status, 2);
  assert.equal(runBin({ op: 'nope' }).status, 2);
});

test('the federation process replicates payloads and reports the mirror projection', () => {
  const replicated = runBin({ op: 'replicate', payloads: [{ step: 1 }, { step: 2 }] });
  assert.equal(replicated.status, 0);
  assert.equal(replicated.json.references.length, 2);
  assert.deepEqual(replicated.json.summary, { transferred: 2, blocked: false, watermark: 2, homeLsn: 2 });

  const empty = runBin({ op: 'replicate' });
  assert.equal(empty.status, 0);
  assert.deepEqual(empty.json.references, []);
  assert.equal(empty.json.summary.transferred, 0);

  const partitioned = runBin({ op: 'read', payloads: ['x'], partition: true });
  assert.equal(partitioned.status, 0);
  assert.equal(partitioned.json.read.degraded, true);
  assert.equal(partitioned.json.read.watermark, 1);

  const healthy = runBin({ op: 'read', payloads: ['x'] });
  assert.equal(healthy.json.read.degraded, false);
});

test('the federation process promotes a caught-up mirror and reports the fenced home', () => {
  const promoted = runBin({ op: 'promote', payloads: ['one', 'two'], to: 2 });
  assert.equal(promoted.status, 0);
  assert.deepEqual(promoted.json.promoted, { epoch: 2, lsn: 2 });
  assert.equal(promoted.json.fenced, 'E_FEDERATION_EPOCH_FENCED');
  assert.equal(promoted.json.read.epoch, 2);
  assert.equal(promoted.json.read.homeLsn, 2);

  const refused = runBin({ op: 'promote', payloads: ['one'], to: 1 });
  assert.equal(refused.status, 1);
  assert.equal(refused.json.code, 'E_FEDERATION_PROMOTION');
});

test('the federation process compares decision parity across data centers', () => {
  const agree = runBin({ op: 'parity', left: { a: 1, b: 2 }, right: { b: 2, a: 1 } });
  assert.equal(agree.status, 0);
  assert.equal(agree.json.agree, true);

  const diverge = runBin({ op: 'parity', left: { a: 1 }, right: { a: 2 } });
  assert.equal(diverge.status, 1);
  assert.equal(diverge.json.code, 'E_FEDERATION_PARITY');
});
