import test from 'node:test';
import assert from 'node:assert/strict';
import { BehaviorLog, redact, redactionComplete } from '../../dist/agent/history.js';
import { BEHAVIOR_FORBIDDEN_FIELDS } from '@agentix-e/operon-specs';

const field = <T = unknown>(value: unknown, key: string): T =>
  (value as Record<string, unknown>)[key] as T;

test('BehaviorLog appends a hash chain and refuses non-records', () => {
  const log = new BehaviorLog();
  assert.deepEqual(log.head(), { lsn: 0, digest: 'GENESIS' });
  assert.equal(log.length, 0);
  assert.equal(log.verify().ok, true);

  const a = log.append({ runId: 'r1', kind: 'plan' });
  assert.equal(a.ok, true);
  assert.equal(a.lsn, 1);
  const rec = redact({ runId: 'r1', kind: 'tool', args_digest: { secret: 1 } });
  const b = log.append(rec);
  assert.equal(b.ok, true);
  assert.equal(log.length, 2);
  assert.equal(log.head().lsn, 2);
  assert.equal(field<number>(log.verify(), 'records'), 2);

  for (const bad of [null, [], 'x', 3]) {
    const r = log.append(bad);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'E_AGENT_OPTIMIZATION_FORBIDDEN');
  }
});

test('BehaviorLog refuses each of the seven forbidden fields and unknown fields', () => {
  const log = new BehaviorLog();
  for (const field of BEHAVIOR_FORBIDDEN_FIELDS) {
    const r = log.append({ runId: 'r', kind: 'x', [field]: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'E_AGENT_OPTIMIZATION_FORBIDDEN');
    assert.equal(r.field, field);
  }
  const unknown = log.append({ runId: 'r', kind: 'x', extra: 1 });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.field, 'extra');
  assert.ok(log.rejections.length >= 8);
  assert.equal(log.length, 0);
});

test('BehaviorLog reads projections, detects tampering, and has no mutating verb', () => {
  const log = new BehaviorLog();
  log.append({ runId: 'r', kind: 'a', verdict: { status: 'pass' } });
  log.append({ runId: 'r', kind: 'b' });
  log.append({ runId: 'r2', kind: 'a' });

  const all = log.read();
  assert.equal(all.length, 3);
  assert.equal(Object.isFrozen(all[0]), true);
  assert.equal(Object.isFrozen(all[0]!.verdict), true);
  assert.deepEqual(log.read({ afterLsn: 1 }).map((r) => r.lsn), [2, 3]);
  assert.deepEqual(log.read({ kind: 'a' }).map((r) => r.lsn), [1, 3]);
  assert.deepEqual(log.read({ afterLsn: 2, kind: 'a' }).map((r) => r.lsn), [3]);

  assert.deepEqual(log.attemptMutation('delete', 1), { ok: false, error: 'E_AGENT_HISTORY_FROZEN', verb: 'delete', lsn: 1 });
  assert.equal(log.attemptMutation('explode').error, 'E_UNKNOWN_VERB');
  assert.equal(log.optimizationConsumers(), 0);

  log._records[1]!.prev = 'TAMPERED';
  const broken = log.verify();
  assert.equal(broken.ok, false);
  assert.equal(broken.error, 'E_AGENT_HISTORY_CHAIN_BROKEN');
  assert.equal(broken.at, 2);

  const log2 = new BehaviorLog();
  log2.append({ runId: 'r', kind: 'a' });
  log2._records[0]!.kind = 'tampered';
  assert.equal(log2.verify().ok, false);
  assert.equal(field<number>(log2.verify(), 'at'), 1);
});

test('redaction hashes fields and reports completeness', () => {
  assert.equal(redactionComplete({ args_digest: 'plain' }), false);
  assert.equal(redactionComplete({}), true);
  assert.equal(redactionComplete({ args_digest: 'a'.repeat(64) }), true);
  const once = redact({ runId: 'r', args_digest: 'secret' });
  assert.match(once.args_digest as string, /^[0-9a-f]{64}$/);
  assert.equal(once.redacted, 1);
  assert.equal(redactionComplete(once), true);
  assert.equal(redact({ runId: 'r' }).redacted, undefined);
  const custom = redact({ a: 1, b: 2 }, { fields: ['a', 'b'] });
  assert.equal(custom.redacted, 2);
  assert.equal(redactionComplete(custom, { fields: ['a', 'b'] }), true);
  const log = new BehaviorLog();
  const refused = log.append({ runId: 'r', kind: 'tool', args_digest: 'plain-secret' });
  assert.deepEqual(refused, { ok: false, error: 'E_AGENT_REDACTION_INCOMPLETE', field: 'args_digest' });
  assert.equal(log.length, 0);
  assert.equal(log.append({ runId: 'r', kind: 'tool', args_digest: 'a'.repeat(64) }).ok, true);
});
