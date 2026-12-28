// Judge evidence normalisation and the fail-closed release audit gate.
//
// A host may inject a calibrated evaluator into an API-skill evaluation, but
// the evaluator is never the release authority: it reports a digest-addressed
// descriptor and calibration sample, and this gate decides whether a change
// set may cite that judge under the `audited` policy. Missing evidence fails
// closed with an explicit list of failed checks; there is no bypass.

import { JUDGE_ERRORS } from '@agentix-e/operon-specs';
import { hash } from '../hash.js';
import { inputError, isObject, deepFreeze } from './internal.js';
import type {
  ApiSkillEvaluationInterval, ApiSkillJudgeCalibration, ApiSkillJudgeEvidence,
  JudgeAuditChecks, JudgeAuditFailure, JudgeAuditGate, JudgeAuditResult,
} from '../types.js';

export const JUDGE_PORT_DESCRIPTOR_SCHEMA = 'operon.apiskill.judge-port/1' as const;

/** Closed list of audit failures, reported in this fixed order. */
export const JUDGE_AUDIT_FAILURES: readonly JudgeAuditFailure[] = Object.freeze([
  'judge-identity', 'judge-calibration', 'judge-position', 'judge-false-accept', 'judge-significance',
] as const);

/** Default thresholds of the audited release policy. */
export const RELEASE_JUDGE_AUDIT_DEFAULTS: JudgeAuditGate = Object.freeze({
  minKappa: 0.7,
  minAuditN: 30,
  maxPositionFlipRate: 0.1,
  maxFalseAcceptUpper: 0.1,
  requireSignificance: true,
});

const JUDGE_MODES = Object.freeze(['path', 'answer'] as const);
const JUDGE_OUTPUTS = Object.freeze(['correct', 'incorrect', 'unresolved'] as const);
const HEX64 = /^[0-9a-f]{64}$/;
const EVIDENCE_FIELDS = Object.freeze([
  'schema', 'id', 'promptVersion', 'promptTemplateHash', 'modes', 'outputs', 'digest', 'calibration',
]);
const CALIBRATION_FIELDS = Object.freeze([
  'kappa', 'n', 'falseAccepts', 'positionFlipRate', 'abstainRate',
]);
const INTERVAL_FIELDS = Object.freeze(['delta', 'low', 'high', 'method', 'resamples']);

function closedFields(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw inputError(`${label} has an unknown field ${key}`);
  }
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw inputError(`${label} must be a non-empty string`);
  }
  return value;
}

function hex64(value: unknown, label: string): string {
  if (typeof value !== 'string' || !HEX64.test(value)) {
    throw inputError(`${label} must be 64 lowercase hex characters`);
  }
  return value;
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw inputError(`${label} must be a finite number`);
  }
  return value;
}

function rateOf(value: unknown, label: string, fallback?: number): number {
  const resolved = value === undefined && fallback !== undefined ? fallback : value;
  const rate = finiteNumber(resolved, label);
  if (rate < 0 || rate > 1) throw inputError(`${label} must be between 0 and 1`);
  return rate;
}

function uniqueChoices<T extends string>(value: unknown, allowed: readonly T[], label: string): T[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw inputError(`${label} must be a non-empty array`);
  }
  const seen = new Set<T>();
  for (const item of value) {
    if (typeof item !== 'string' || !(allowed as readonly string[]).includes(item)) {
      throw inputError(`${label} has an unknown value`);
    }
    const choice = item as T;
    if (seen.has(choice)) throw inputError(`${label} must not repeat`);
    seen.add(choice);
  }
  return [...seen];
}

/**
 * Upper edge of the 95% Wilson interval for a binomial proportion. Counts must
 * be integers with `0 <= successes <= total` and `z` a positive finite number.
 */
export function wilsonUpperBound(successes: number, total: number, z: number = 1.96): number {
  if (!Number.isInteger(successes) || !Number.isInteger(total) || total <= 0
    || successes < 0 || successes > total) {
    throw inputError('wilsonUpperBound needs integer counts 0 <= successes <= total');
  }
  if (typeof z !== 'number' || !Number.isFinite(z) || z <= 0) {
    throw inputError('wilsonUpperBound z must be a positive finite number');
  }
  const p = successes / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const centre = (p + z2 / (2 * total)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denominator;
  return centre + margin;
}

/** SHA-256 of the canonical judge-port descriptor. */
export function judgeDescriptorDigest(descriptor: unknown): string {
  if (!isObject(descriptor)) throw inputError('judge descriptor must be an object');
  return hash(descriptor);
}

function normalizeCalibration(value: unknown): ApiSkillJudgeCalibration {
  if (!isObject(value)) throw inputError('judge evidence calibration must be an object');
  closedFields(value, CALIBRATION_FIELDS, 'judge evidence calibration');
  const kappa = finiteNumber(value.kappa, 'calibration kappa');
  if (kappa < -1 || kappa > 1) throw inputError('calibration kappa must be between -1 and 1');
  const n = value.n;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
    throw inputError('calibration n must be a non-negative integer');
  }
  const falseAccepts = value.falseAccepts;
  if (typeof falseAccepts !== 'number' || !Number.isInteger(falseAccepts)
    || falseAccepts < 0 || falseAccepts > n) {
    throw inputError('calibration falseAccepts must be an integer between 0 and n');
  }
  const positionFlipRate = rateOf(value.positionFlipRate, 'calibration positionFlipRate');
  const calibration: ApiSkillJudgeCalibration = { kappa, n, falseAccepts, positionFlipRate };
  if (value.abstainRate !== undefined) {
    calibration.abstainRate = rateOf(value.abstainRate, 'calibration abstainRate');
  }
  return calibration;
}

/**
 * Validate host-supplied judge evidence: a closed descriptor matching the
 * judge-port schema, a digest that recomputes from that descriptor, and a
 * bounded calibration sample. Returns a frozen canonical copy.
 */
export function normalizeJudgeEvidence(value: unknown): ApiSkillJudgeEvidence {
  if (!isObject(value)) throw inputError('judge evidence must be an object');
  closedFields(value, EVIDENCE_FIELDS, 'judge evidence');
  if (value.schema !== JUDGE_PORT_DESCRIPTOR_SCHEMA) {
    throw inputError(`judge evidence schema must be ${JUDGE_PORT_DESCRIPTOR_SCHEMA}`);
  }
  const id = nonEmptyString(value.id, 'judge evidence id');
  const promptVersion = nonEmptyString(value.promptVersion, 'judge evidence promptVersion');
  const promptTemplateHash = hex64(value.promptTemplateHash, 'judge evidence promptTemplateHash');
  const modes = uniqueChoices(value.modes, JUDGE_MODES, 'judge evidence modes');
  const outputs = uniqueChoices(value.outputs, JUDGE_OUTPUTS, 'judge evidence outputs');
  const digest = hex64(value.digest, 'judge evidence digest');
  const expected = judgeDescriptorDigest({
    schema: JUDGE_PORT_DESCRIPTOR_SCHEMA, id, promptVersion, promptTemplateHash, modes, outputs,
  });
  if (expected !== digest) throw inputError('judge evidence digest does not match its descriptor');
  const calibration = normalizeCalibration(value.calibration);
  return deepFreeze({
    schema: JUDGE_PORT_DESCRIPTOR_SCHEMA,
    id,
    promptVersion,
    promptTemplateHash,
    modes,
    outputs,
    digest,
    calibration,
  });
}

/**
 * Validate a paired-bootstrap interval for an acceptance delta: finite bounds
 * with `low <= delta <= high` and an integer resample count of at least two.
 */
export function normalizeIntervalEvidence(value: unknown): ApiSkillEvaluationInterval {
  if (!isObject(value)) throw inputError('evaluation interval must be an object');
  closedFields(value, INTERVAL_FIELDS, 'evaluation interval');
  const delta = finiteNumber(value.delta, 'interval delta');
  const low = finiteNumber(value.low, 'interval low');
  const high = finiteNumber(value.high, 'interval high');
  if (low > high) throw inputError('interval low must not exceed high');
  if (delta < low || delta > high) throw inputError('interval delta must lie between low and high');
  if (value.method !== 'paired-bootstrap') {
    throw inputError('interval method must be paired-bootstrap');
  }
  const resamples = value.resamples;
  if (typeof resamples !== 'number' || !Number.isInteger(resamples) || resamples < 2) {
    throw inputError('interval resamples must be an integer of at least 2');
  }
  return deepFreeze({
    delta, low, high, method: 'paired-bootstrap' as const, resamples,
  });
}

function auditGateOf(options: unknown): JudgeAuditGate {
  if (!isObject(options)) throw inputError('auditJudgeEvidence options must be an object');
  closedFields(options, Object.keys(RELEASE_JUDGE_AUDIT_DEFAULTS), 'auditJudgeEvidence options');
  const rawKappa = options.minKappa === undefined ? RELEASE_JUDGE_AUDIT_DEFAULTS.minKappa : options.minKappa;
  const minKappa = finiteNumber(rawKappa, 'audit minKappa');
  if (minKappa < -1 || minKappa > 1) throw inputError('audit minKappa must be between -1 and 1');
  const rawN = options.minAuditN === undefined ? RELEASE_JUDGE_AUDIT_DEFAULTS.minAuditN : options.minAuditN;
  if (typeof rawN !== 'number' || !Number.isInteger(rawN) || rawN < 0) {
    throw inputError('audit minAuditN must be a non-negative integer');
  }
  const maxPositionFlipRate = rateOf(
    options.maxPositionFlipRate, 'audit maxPositionFlipRate', RELEASE_JUDGE_AUDIT_DEFAULTS.maxPositionFlipRate,
  );
  const maxFalseAcceptUpper = rateOf(
    options.maxFalseAcceptUpper, 'audit maxFalseAcceptUpper', RELEASE_JUDGE_AUDIT_DEFAULTS.maxFalseAcceptUpper,
  );
  const rawSignificance = options.requireSignificance === undefined
    ? RELEASE_JUDGE_AUDIT_DEFAULTS.requireSignificance : options.requireSignificance;
  if (typeof rawSignificance !== 'boolean') {
    throw inputError('audit requireSignificance must be a boolean');
  }
  return {
    minKappa,
    minAuditN: rawN,
    maxPositionFlipRate,
    maxFalseAcceptUpper,
    requireSignificance: rawSignificance,
  };
}

/**
 * Fail-closed judge audit gate over an evaluation record. It checks, in this
 * order: descriptor identity (schema, non-empty id and prompt version, and a
 * digest that recomputes from the stored descriptor), calibration agreement
 * and sample size, position-flip rate, false-accept Wilson upper bound, and a
 * positive lower confidence bound on the acceptance delta when required.
 * Missing evidence fails the corresponding check; every failed check is named.
 */
export function auditJudgeEvidence(evaluation: unknown, options: unknown = {}): JudgeAuditResult {
  const gate = auditGateOf(options);
  const source: Record<string, unknown> = isObject(evaluation) ? evaluation : {};
  const judge = isObject(source.judge) ? source.judge : null;
  const calibration = judge !== null && isObject(judge.calibration) ? judge.calibration : null;
  const failures: JudgeAuditFailure[] = [];

  let identity = false;
  if (judge !== null
    && judge.schema === JUDGE_PORT_DESCRIPTOR_SCHEMA
    && typeof judge.id === 'string' && judge.id.trim() !== ''
    && typeof judge.promptVersion === 'string' && judge.promptVersion.trim() !== ''
    && typeof judge.promptTemplateHash === 'string'
    && typeof judge.digest === 'string'
    && Array.isArray(judge.modes) && Array.isArray(judge.outputs)) {
    identity = judgeDescriptorDigest({
      schema: JUDGE_PORT_DESCRIPTOR_SCHEMA,
      id: judge.id,
      promptVersion: judge.promptVersion,
      promptTemplateHash: judge.promptTemplateHash,
      modes: judge.modes,
      outputs: judge.outputs,
    }) === judge.digest;
  }
  if (!identity) failures.push('judge-identity');

  const n = calibration === null ? null : calibration.n;
  const kappa = calibration === null ? null : calibration.kappa;
  const calibrated = typeof kappa === 'number' && Number.isFinite(kappa) && kappa >= gate.minKappa
    && typeof n === 'number' && Number.isInteger(n) && n >= gate.minAuditN;
  if (!calibrated) failures.push('judge-calibration');

  const positionFlipRate = calibration === null ? null : calibration.positionFlipRate;
  const position = typeof positionFlipRate === 'number' && Number.isFinite(positionFlipRate)
    && positionFlipRate >= 0 && positionFlipRate <= gate.maxPositionFlipRate;
  if (!position) failures.push('judge-position');

  const falseAccepts = calibration === null ? null : calibration.falseAccepts;
  const falseAccept = typeof n === 'number' && Number.isInteger(n) && n >= gate.minAuditN
    && typeof falseAccepts === 'number' && Number.isInteger(falseAccepts)
    && falseAccepts >= 0 && falseAccepts <= n
    && wilsonUpperBound(falseAccepts, n) < gate.maxFalseAcceptUpper;
  if (!falseAccept) failures.push('judge-false-accept');

  const interval = isObject(source.interval) ? source.interval : null;
  let significance = !gate.requireSignificance;
  if (!significance && interval !== null) {
    const low = interval.low;
    significance = typeof low === 'number' && Number.isFinite(low) && low > 0;
  }
  if (!significance) failures.push('judge-significance');

  const ok = failures.length === 0;
  const checks: JudgeAuditChecks = { identity, calibration: calibrated, position, falseAccept, significance };
  return deepFreeze({
    ok,
    code: ok ? null : JUDGE_ERRORS.E_JUDGE_AUDIT_FAILED,
    checks,
    failures,
    gate,
  });
}
