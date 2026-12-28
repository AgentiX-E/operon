import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVerdict, DecisionGuard, VERDICT_ERRORS } from '../../dist/agent/verdict.js';

const errorOf = (result: unknown): unknown => (result as Record<string, unknown>).error;

test('parseVerdict accepts only a bare object with status, score, reason', () => {
  const good = parseVerdict('{"status":"pass","score":0.9,"reason":"ok"}');
  assert.equal(good.ok, true);
  assert.deepEqual(good.verdict, { status: 'pass', score: 0.9, reason: 'ok' });
  assert.equal(Object.isFrozen(good.verdict), true);
  assert.equal(errorOf(parseVerdict(42)), VERDICT_ERRORS.NOT_JSON);
  assert.equal(errorOf(parseVerdict('not json')), VERDICT_ERRORS.NOT_JSON);
  assert.equal(errorOf(parseVerdict('[]')), VERDICT_ERRORS.NOT_JSON);
  assert.equal(errorOf(parseVerdict('null')), VERDICT_ERRORS.NOT_JSON);
  assert.equal(errorOf(parseVerdict('{"status":"pass","score":0.5,"reason":"ok","extra":1}')), VERDICT_ERRORS.UNKNOWN_FIELD);
  assert.equal(errorOf(parseVerdict('{"status":"pass","score":0.5}')), VERDICT_ERRORS.MISSING_FIELD);
  assert.equal(errorOf(parseVerdict('{"status":"maybe","score":0.5,"reason":"x"}')), VERDICT_ERRORS.BAD_STATUS);
  assert.equal(errorOf(parseVerdict('{"status":"pass","score":2,"reason":"x"}')), VERDICT_ERRORS.BAD_SCORE);
  assert.equal(errorOf(parseVerdict('{"status":"pass","score":"1","reason":"x"}')), VERDICT_ERRORS.BAD_SCORE);
  assert.equal(errorOf(parseVerdict('{"status":"pass","score":0.5,"reason":""}')), VERDICT_ERRORS.BAD_REASON);
});

test('DecisionGuard maps verdicts to accept/reject/escalate with reasons', () => {
  assert.throws(() => new DecisionGuard({ minScore: 2 }), TypeError);
  const guard = new DecisionGuard({ minScore: 0.8 });
  assert.deepEqual(guard.decide({ status: 'pass', score: 0.9, reason: 'x' }), { decision: 'accept', reason: 'verdict-pass' });
  assert.deepEqual(guard.decide({ status: 'fail', score: 0.0, reason: 'x' }), { decision: 'reject', reason: 'verdict-fail' });
  assert.deepEqual(guard.decide({ status: 'needs_human', score: 1, reason: 'x' }), { decision: 'escalate', reason: 'verdict-needs-human' });
  assert.deepEqual(guard.decide({ status: 'pass', score: 0.5, reason: 'x' }), { decision: 'escalate', reason: 'below-min-score' });
  assert.deepEqual(guard.decide({ status: 'pass', score: 0.9, reason: 'x' }, { irreversible: true, requireExplicitForIrreversible: true }),
    { decision: 'escalate', reason: 'irreversible-requires-explicit' });
  assert.equal(guard.decide({ status: 'pass', score: 0.9, reason: 'x' }, { irreversible: true }).decision, 'accept');
  assert.deepEqual(guard.decide(null), { decision: 'escalate', reason: 'invalid-verdict' });
  assert.deepEqual(guard.decide({ status: 'weird' }), { decision: 'escalate', reason: 'invalid-verdict' });

  const permissive = new DecisionGuard({ minScore: 0, acceptStatuses: ['pass', 'needs_human'] });
  assert.equal(permissive.decide({ status: 'needs_human', score: 0.1, reason: 'x' }).decision, 'accept');
  assert.equal(permissive.decide({ status: 'fail', score: 0.1, reason: 'x' }).decision, 'reject');
});

test('DecisionGuard refuses non-finite thresholds and malformed status lists at construction', () => {
  for (const minScore of [NaN, Infinity, -Infinity, -0.1, '0.5', null, {}]) {
    assert.throws(() => new DecisionGuard({ minScore } as unknown as ConstructorParameters<typeof DecisionGuard>[0]), TypeError);
  }
  for (const acceptStatuses of ['pass', null, {}, [], ['pass', 'maybe'], [1]]) {
    assert.throws(() => new DecisionGuard({ acceptStatuses } as unknown as ConstructorParameters<typeof DecisionGuard>[0]), TypeError);
  }
  assert.equal(new DecisionGuard().minScore, 0.8);
  assert.deepEqual(new DecisionGuard().acceptStatuses, ['pass']);
  assert.deepEqual(new DecisionGuard({ minScore: 0 }).decide({ status: 'pass', score: 0, reason: 'x' }),
    { decision: 'accept', reason: 'verdict-pass' });
  assert.equal(new DecisionGuard({ minScore: 1 }).decide({ status: 'pass', score: 1, reason: 'x' }).decision, 'accept');
});

test('DecisionGuard treats malformed or extended verdicts as invalid and never accepts on a missing or non-finite score', () => {
  const guard = new DecisionGuard({ minScore: 0.8 });
  const invalid = (verdict: unknown) => assert.deepEqual(guard.decide(verdict), { decision: 'escalate', reason: 'invalid-verdict' });
  invalid(undefined);
  invalid('pass');
  invalid([]);
  invalid({ status: 'pass' });
  invalid({ status: 'pass', score: NaN, reason: 'x' });
  invalid({ status: 'pass', score: Infinity, reason: 'x' });
  invalid({ status: 'pass', score: -0.01, reason: 'x' });
  invalid({ status: 'pass', score: 1.01, reason: 'x' });
  invalid({ status: 'pass', score: '0.9', reason: 'x' });
  invalid({ status: 'pass', score: 0.9 });
  invalid({ status: 'pass', score: 0.9, reason: '' });
  invalid({ status: 'pass', score: 0.9, reason: 7 });
  invalid({ status: 'pass', score: 0.9, reason: 'x', extra: true });
  invalid({ status: 'weird', score: 0.9, reason: 'x' });
  assert.equal(guard.decide({ status: 'pass', score: 0.9, reason: 'x' }).decision, 'accept');
});
