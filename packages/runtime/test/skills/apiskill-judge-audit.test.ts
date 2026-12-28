import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { JUDGE_ERRORS } from '@agentix-e/operon-specs';
import {
  API_SKILL_SCHEMA, API_SKILL_ERRORS, ApiSkillError, ReleaseError,
  evaluateSkill, evaluationIsCurrent, buildReleaseChangeSet, releaseManifest, verifyChangeSetDigest, hash,
  JUDGE_PORT_DESCRIPTOR_SCHEMA, RELEASE_JUDGE_AUDIT_DEFAULTS, JUDGE_AUDIT_FAILURES,
  wilsonUpperBound, judgeDescriptorDigest, normalizeJudgeEvidence, normalizeIntervalEvidence, auditJudgeEvidence,
} from '../../dist/skills/index.js';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const inputError = (err: unknown) => err instanceof ApiSkillError && err.code === API_SKILL_ERRORS.INPUT;
const auditError = (failures: readonly string[]) => (err: unknown) => {
  if (!(err instanceof ReleaseError) || err.code !== JUDGE_ERRORS.E_JUDGE_AUDIT_FAILED) return false;
  const details = (err as { details?: { failures?: unknown } }).details;
  return Array.isArray(details?.failures) && details.failures.join(',') === failures.join(',');
};

const DESCRIPTOR = {
  schema: JUDGE_PORT_DESCRIPTOR_SCHEMA,
  id: 'calibrated.judge',
  promptVersion: '9',
  promptTemplateHash: sha256('judge prompt'),
  modes: ['path', 'answer'],
  outputs: ['correct', 'incorrect', 'unresolved'],
};
const JUDGE = {
  ...DESCRIPTOR,
  digest: hash(DESCRIPTOR),
  calibration: { kappa: 0.82, n: 40, falseAccepts: 0, positionFlipRate: 0.05, abstainRate: 0.03 },
};
const INTERVAL = { delta: 0.08, low: 0.02, high: 0.14, method: 'paired-bootstrap', resamples: 10000 };

const CATALOG = {
  operations: [{ operationId: 'ping', method: 'GET', pathTemplate: '/ping', summary: 'Ping' }],
  environments: {
    'non-prod': { baseUrl: 'http://127.0.0.1:8080/v1/' },
    prod: { baseUrl: 'https://api.example.com' },
  },
};
const SKILL = {
  schema: API_SKILL_SCHEMA,
  name: 'ping-flow',
  version: '1.0.0',
  task: 'ping the service',
  inputs: {},
  steps: [{
    stepId: 'ping',
    operationId: 'ping',
    method: 'GET',
    path: '/ping',
    inputs: { path: {}, query: {}, body: {} },
    extract: { outputs: {} },
    successCriteria: [],
    onSuccess: [],
    onFailure: [],
  }],
};
const okProxy = () => ({
  transport: 'staff-proxy',
  invoke: async () => ({ status: 200, body: {}, via: 'staff-proxy', exchangeId: 'ex_test' }),
});
const evaluate = (extra: Record<string, unknown> = {}) => evaluateSkill({
  skill: SKILL, catalog: CATALOG, inputs: {}, proxy: okProxy(), ...extra,
});
const baseRelease = (evaluation: unknown) => ({
  skill: SKILL, catalog: CATALOG, evaluation, requestedBy: 'alice', at: '2026-12-26T16:00:00Z',
});

test('wilsonUpperBound bounds the false-accept rate and rejects invalid counts', () => {
  assert.throws(() => wilsonUpperBound(1.5, 10), inputError);
  assert.throws(() => wilsonUpperBound(0, 0), inputError);
  assert.throws(() => wilsonUpperBound(5, 4), inputError);
  assert.throws(() => wilsonUpperBound(-1, 4), inputError);
  assert.equal(wilsonUpperBound(0, 40) < 0.1, true);
  assert.equal(wilsonUpperBound(5, 40) > 0.1, true);
  assert.equal(wilsonUpperBound(0, 40), wilsonUpperBound(0, 40, 1.96));
  assert.throws(() => wilsonUpperBound(0, 40, 0), inputError);
});

test('judgeDescriptorDigest hashes the canonical descriptor and rejects non-objects', () => {
  assert.deepEqual(JUDGE_AUDIT_FAILURES, [
    'judge-identity', 'judge-calibration', 'judge-position', 'judge-false-accept', 'judge-significance',
  ]);
  assert.equal(judgeDescriptorDigest({ b: 1, a: 2 }), hash({ a: 2, b: 1 }));
  assert.match(judgeDescriptorDigest(DESCRIPTOR), /^[0-9a-f]{64}$/);
  for (const bad of [null, undefined, 'x', 7, []]) {
    assert.throws(() => judgeDescriptorDigest(bad), inputError);
  }
});

test('normalizeJudgeEvidence accepts the descriptor with calibration and rejects every drift', () => {
  const normalized = normalizeJudgeEvidence(JUDGE);
  assert.deepEqual(normalized, JUDGE);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.calibration), true);
  const minimal = { ...JUDGE, calibration: { kappa: 0.7, n: 30, falseAccepts: 0, positionFlipRate: 0.1 } };
  assert.deepEqual(normalizeJudgeEvidence(minimal).calibration, minimal.calibration);

  const bads: unknown[] = [
    null, 'judge', [],
    { ...JUDGE, extra: 1 },
    { ...JUDGE, schema: 'other/1' },
    { ...JUDGE, id: '' }, { ...JUDGE, id: '  ' }, { ...JUDGE, id: 4 },
    { ...JUDGE, promptVersion: '' }, { ...JUDGE, promptVersion: 4 },
    { ...JUDGE, promptTemplateHash: 'zz' },
    { ...JUDGE, modes: 'path' }, { ...JUDGE, modes: [] }, { ...JUDGE, modes: ['path', 'path'] },
    { ...JUDGE, modes: ['other'] },
    { ...JUDGE, outputs: 'correct' }, { ...JUDGE, outputs: [] },
    { ...JUDGE, outputs: ['correct', 'correct'] }, { ...JUDGE, outputs: ['other'] },
    { ...JUDGE, digest: '0'.repeat(64) },
    { ...JUDGE, calibration: null }, { ...JUDGE, calibration: [] },
    { ...JUDGE, calibration: { ...JUDGE.calibration, extra: 1 } },
    { ...JUDGE, calibration: { ...JUDGE.calibration, kappa: Number.NaN } },
    { ...JUDGE, calibration: { ...JUDGE.calibration, kappa: 1.5 } },
    { ...JUDGE, calibration: { ...JUDGE.calibration, n: -1 } },
    { ...JUDGE, calibration: { ...JUDGE.calibration, n: 2.5 } },
    { ...JUDGE, calibration: { ...JUDGE.calibration, falseAccepts: -1 } },
    { ...JUDGE, calibration: { ...JUDGE.calibration, falseAccepts: 41 } },
    { ...JUDGE, calibration: { ...JUDGE.calibration, falseAccepts: 1.5 } },
    { ...JUDGE, calibration: { ...JUDGE.calibration, positionFlipRate: 1.5 } },
    { ...JUDGE, calibration: { ...JUDGE.calibration, positionFlipRate: Number.POSITIVE_INFINITY } },
    { ...JUDGE, calibration: { ...JUDGE.calibration, abstainRate: 2 } },
    { ...JUDGE, calibration: { ...JUDGE.calibration, abstainRate: 'x' } },
  ];
  for (const bad of bads) assert.throws(() => normalizeJudgeEvidence(bad), inputError);

  const distinct = { ...JUDGE, outputs: ['correct', 'incorrect'] };
  assert.throws(() => normalizeJudgeEvidence(distinct), inputError,
    'the digest must match the stored descriptor');
});

test('normalizeIntervalEvidence accepts a paired-bootstrap interval and rejects malformed bounds', () => {
  const normalized = normalizeIntervalEvidence(INTERVAL);
  assert.deepEqual(normalized, INTERVAL);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(normalizeIntervalEvidence({ delta: -0.02, low: -0.1, high: 0, method: 'paired-bootstrap', resamples: 2 }).low, -0.1);

  const bads: unknown[] = [
    null, 'interval', [],
    { ...INTERVAL, extra: 1 },
    { ...INTERVAL, method: 'analytic' },
    { ...INTERVAL, resamples: 0 }, { ...INTERVAL, resamples: 1.5 }, { ...INTERVAL, resamples: '10000' },
    { ...INTERVAL, delta: Number.NaN }, { ...INTERVAL, low: '0' }, { ...INTERVAL, high: Number.POSITIVE_INFINITY },
    { ...INTERVAL, low: 0.09 }, { ...INTERVAL, high: 0.07 },
    { ...INTERVAL, delta: 0.15, low: 0.2, high: 0.1 },
  ];
  for (const bad of bads) assert.throws(() => normalizeIntervalEvidence(bad), inputError);
});

test('auditJudgeEvidence passes a calibrated fixture and fails closed on each gate', () => {
  for (const bad of [null, 'x', [], { extra: 1 }]) {
    assert.throws(() => auditJudgeEvidence(null, bad), inputError);
  }
  for (const bad of [
    { minKappa: '0.7' }, { minKappa: 2 }, { minAuditN: -1 }, { minAuditN: 1.5 },
    { maxPositionFlipRate: -0.1 }, { maxFalseAcceptUpper: 2 }, { requireSignificance: 'yes' },
  ]) {
    assert.throws(() => auditJudgeEvidence(null, bad), inputError);
  }

  const pass = auditJudgeEvidence({ judge: JUDGE, interval: INTERVAL });
  assert.equal(pass.ok, true);
  assert.equal(pass.code, null);
  assert.deepEqual(pass.failures, []);
  assert.deepEqual(pass.checks, {
    identity: true, calibration: true, position: true, falseAccept: true, significance: true,
  });
  assert.deepEqual(pass.gate, RELEASE_JUDGE_AUDIT_DEFAULTS);
  assert.equal(Object.isFrozen(pass), true);

  assert.equal(auditJudgeEvidence({ judge: JUDGE, interval: INTERVAL },
    { minKappa: 0.9 }).failures.join(','), 'judge-calibration');
  assert.equal(auditJudgeEvidence({ judge: JUDGE, interval: INTERVAL },
    { minAuditN: 50 }).failures.join(','), 'judge-calibration,judge-false-accept');
  assert.equal(auditJudgeEvidence({ judge: JUDGE, interval: INTERVAL },
    { maxPositionFlipRate: 0.01 }).failures.join(','), 'judge-position');
  assert.equal(auditJudgeEvidence({ judge: JUDGE, interval: INTERVAL },
    { maxFalseAcceptUpper: 0.05 }).failures.join(','), 'judge-false-accept');
  assert.equal(auditJudgeEvidence({ judge: JUDGE, interval: { ...INTERVAL, low: 0 } }).failures.join(','),
    'judge-significance');
  assert.equal(auditJudgeEvidence({ judge: JUDGE, interval: { ...INTERVAL, low: 0 } },
    { requireSignificance: false }).ok, true);

  const empty = auditJudgeEvidence(null);
  assert.equal(empty.ok, false);
  assert.equal(empty.code, JUDGE_ERRORS.E_JUDGE_AUDIT_FAILED);
  assert.deepEqual(empty.failures, [...JUDGE_AUDIT_FAILURES]);
  assert.deepEqual(empty.checks, {
    identity: false, calibration: false, position: false, falseAccept: false, significance: false,
  });

  const cases: Array<[string, unknown]> = [
    ['judge-identity', { judge: { ...JUDGE, digest: '0'.repeat(64) }, interval: INTERVAL }],
    ['judge-identity', { judge: { ...JUDGE, schema: 'other/1' }, interval: INTERVAL }],
    ['judge-identity', { judge: { ...JUDGE, id: ' ' }, interval: INTERVAL }],
    ['judge-identity', { judge: { ...JUDGE, modes: 'path' }, interval: INTERVAL }],
    ['judge-calibration', { judge: { ...JUDGE, calibration: { ...JUDGE.calibration, kappa: 0.5 } }, interval: INTERVAL }],
    ['judge-position', { judge: { ...JUDGE, calibration: { ...JUDGE.calibration, positionFlipRate: 0.2 } }, interval: INTERVAL }],
    ['judge-false-accept', { judge: { ...JUDGE, calibration: { ...JUDGE.calibration, falseAccepts: 5 } }, interval: INTERVAL }],
    ['judge-significance', { judge: JUDGE, interval: null }],
  ];
  for (const [failure, evaluation] of cases) {
    const result = auditJudgeEvidence(evaluation);
    assert.equal(result.ok, false);
    assert.equal(result.code, JUDGE_ERRORS.E_JUDGE_AUDIT_FAILED);
    assert.deepEqual(result.failures, [failure]);
  }
  assert.deepEqual(auditJudgeEvidence({
    judge: { ...JUDGE, calibration: { ...JUDGE.calibration, n: 29, falseAccepts: 0 } }, interval: INTERVAL,
  }).failures, ['judge-calibration', 'judge-false-accept']);
});

test('evaluateSkill attaches judge evidence without moving a legacy digest', async () => {
  const legacy = await evaluate();
  assert.equal('judge' in legacy, false);
  assert.equal('interval' in legacy, false);
  const legacyDigest = hash({
    skillDigest: legacy.skillDigest,
    catalogDigest: legacy.catalogDigest,
    environment: legacy.environment,
    pass: legacy.pass,
    error: legacy.error,
    trace: legacy.trace,
    outputs: legacy.outputs,
  });
  assert.equal(legacy.digest, legacyDigest);

  const judged = await evaluate({ judge: JUDGE, interval: INTERVAL });
  assert.deepEqual(judged.judge, JUDGE);
  assert.deepEqual(judged.interval, INTERVAL);
  assert.notEqual(judged.digest, legacy.digest);
  assert.equal(evaluationIsCurrent(judged, SKILL, CATALOG), true);
  assert.equal(evaluationIsCurrent(legacy, SKILL, CATALOG), true);
  assert.equal(Object.isFrozen(judged.judge), true);
  assert.equal(Object.isFrozen(judged.interval), true);

  const tamperedJudge = { ...judged, judge: { ...JUDGE, calibration: { ...JUDGE.calibration, kappa: 0.1 } } };
  assert.equal(evaluationIsCurrent(tamperedJudge, SKILL, CATALOG), false);
  const tamperedInterval = { ...judged, interval: { ...INTERVAL, low: -1 } };
  assert.equal(evaluationIsCurrent(tamperedInterval, SKILL, CATALOG), false);
  const malformedJudge = { ...judged, judge: { id: 'only' } };
  assert.equal(evaluationIsCurrent(malformedJudge, SKILL, CATALOG), false);
  assert.equal(evaluationIsCurrent({ ...judged, interval: { low: 1 } }, SKILL, CATALOG), false);

  await assert.rejects(() => evaluate({ judge: null }), inputError);
  await assert.rejects(() => evaluate({ judge: { ...JUDGE, digest: '0'.repeat(64) } }), inputError);
  await assert.rejects(() => evaluate({ interval: { ...INTERVAL, resamples: 0 } }), inputError);
});

test('buildReleaseChangeSet gates the audited policy on judge evidence and keeps legacy bytes', async () => {
  const legacy = await evaluate();
  const plain = buildReleaseChangeSet(baseRelease(legacy));
  assert.equal('judgeDigest' in plain, false);
  assert.equal('judgeDigest' in releaseManifest(plain), false);
  assert.equal(verifyChangeSetDigest(plain), true);
  assert.equal(buildReleaseChangeSet({ ...baseRelease(legacy), policy: 'legacy' }).manifestDigest,
    plain.manifestDigest);

  for (const policy of ['strict', '', 7, null]) {
    assert.throws(() => buildReleaseChangeSet({ ...baseRelease(legacy), policy }), inputError);
  }

  const judged = await evaluate({ judge: JUDGE, interval: INTERVAL });
  const legacyPolicy = buildReleaseChangeSet(baseRelease(judged));
  assert.equal(legacyPolicy.judgeDigest, JUDGE.digest);
  const manifest = releaseManifest(legacyPolicy);
  assert.equal((manifest as { judgeDigest?: string }).judgeDigest, JUDGE.digest);
  assert.equal(verifyChangeSetDigest(legacyPolicy), true);
  assert.equal(legacyPolicy.manifestDigest === plain.manifestDigest, false);
  const tampered = { ...legacyPolicy, judgeDigest: 'f'.repeat(64) };
  assert.equal(verifyChangeSetDigest(tampered), false);
  const dropped = { ...legacyPolicy };
  delete (dropped as { judgeDigest?: string }).judgeDigest;
  assert.equal(verifyChangeSetDigest(dropped), false);
  const odd = { ...legacyPolicy, judgeDigest: 5 };
  assert.equal(verifyChangeSetDigest(odd), false);

  const audited = buildReleaseChangeSet({ ...baseRelease(judged), policy: 'audited' });
  assert.equal(audited.manifestDigest, legacyPolicy.manifestDigest,
    'the policy is a build-time gate and is not hashed into the manifest');
  assert.equal('policy' in audited, false);
  assert.throws(() => buildReleaseChangeSet({
    ...baseRelease(judged), policy: 'audited', judgeAudit: { minKappa: 0.9 },
  }), auditError(['judge-calibration']));
});

test('the audited policy refuses scorecards below every gate', async () => {
  const weakKappa = await evaluate({
    judge: { ...JUDGE, calibration: { ...JUDGE.calibration, kappa: 0.5 } }, interval: INTERVAL,
  });
  assert.throws(() => buildReleaseChangeSet({ ...baseRelease(weakKappa), policy: 'audited' }),
    auditError(['judge-calibration']));
  assert.equal(buildReleaseChangeSet({ ...baseRelease(weakKappa), policy: 'legacy' }).judgeDigest,
    JUDGE.digest);

  const noInterval = await evaluate({ judge: JUDGE });
  assert.throws(() => buildReleaseChangeSet({ ...baseRelease(noInterval), policy: 'audited' }),
    auditError(['judge-significance']));

  const unaudited = await evaluate();
  assert.throws(() => buildReleaseChangeSet({ ...baseRelease(unaudited), policy: 'audited' }),
    auditError([...JUDGE_AUDIT_FAILURES]));

  const overridden = buildReleaseChangeSet({
    ...baseRelease(weakKappa), policy: 'audited', judgeAudit: { minKappa: 0.5 },
  });
  assert.equal(overridden.judgeDigest, JUDGE.digest);
  assert.throws(() => buildReleaseChangeSet({
    ...baseRelease(weakKappa), policy: 'audited', judgeAudit: { minKappa: 'x' },
  }), inputError);
});
