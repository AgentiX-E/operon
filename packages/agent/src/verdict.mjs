// Verdict parsing is a shape gate, and DecisionGuard is the deterministic
// decision that follows it. A language model may propose a verdict object in
// text; it never decides whether the run is accepted. The guard maps a parsed
// verdict and a policy to one of { accept, reject, escalate } with a named
// reason, and never lets an irreversible step be accepted on a guess.

import { VERDICT_STATUSES } from '@agentix-e/operon-specs';

export const VERDICT_ERRORS = Object.freeze({
  NOT_JSON: 'E_VERDICT_NOT_JSON',
  UNKNOWN_FIELD: 'E_VERDICT_UNKNOWN_FIELD',
  MISSING_FIELD: 'E_VERDICT_MISSING_FIELD',
  BAD_STATUS: 'E_VERDICT_BAD_STATUS',
  BAD_SCORE: 'E_VERDICT_BAD_SCORE',
  BAD_REASON: 'E_VERDICT_BAD_REASON',
});

const VERDICT_FIELDS = ['status', 'score', 'reason'];

// The same closed shape parseVerdict accepts, checked without a text round-trip:
// a direct caller must not be able to bypass the score gate with a missing,
// non-finite or out-of-range value.
const isVerdict = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every((key) => VERDICT_FIELDS.includes(key))
  && VERDICT_FIELDS.every((field) => value[field] !== undefined)
  && VERDICT_STATUSES.includes(value.status)
  && typeof value.score === 'number' && Number.isFinite(value.score) && value.score >= 0 && value.score <= 1
  && typeof value.reason === 'string' && value.reason.length > 0;

/**
 * Parse a verdict from model text. Accepts only a bare JSON object carrying
 * status, score and reason; fences, prose and extra keys are refused rather
 * than guessed at.
 */
export function parseVerdict(text) {
  if (typeof text !== 'string') return { ok: false, error: VERDICT_ERRORS.NOT_JSON };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: VERDICT_ERRORS.NOT_JSON };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: VERDICT_ERRORS.NOT_JSON };
  }
  for (const key of Object.keys(parsed)) {
    if (!VERDICT_FIELDS.includes(key)) return { ok: false, error: VERDICT_ERRORS.UNKNOWN_FIELD, field: key };
  }
  for (const field of VERDICT_FIELDS) {
    if (parsed[field] === undefined) return { ok: false, error: VERDICT_ERRORS.MISSING_FIELD, field };
  }
  if (!VERDICT_STATUSES.includes(parsed.status)) {
    return { ok: false, error: VERDICT_ERRORS.BAD_STATUS, status: parsed.status };
  }
  if (typeof parsed.score !== 'number' || !Number.isFinite(parsed.score) || parsed.score < 0 || parsed.score > 1) {
    return { ok: false, error: VERDICT_ERRORS.BAD_SCORE, score: parsed.score };
  }
  if (typeof parsed.reason !== 'string' || parsed.reason.length === 0) {
    return { ok: false, error: VERDICT_ERRORS.BAD_REASON };
  }
  return { ok: true, verdict: Object.freeze({ status: parsed.status, score: parsed.score, reason: parsed.reason }) };
}

/**
 * DecisionGuard: deterministic acceptance policy.
 *   - fail                       -> reject
 *   - needs_human                -> escalate
 *   - pass below minScore        -> escalate (the model is not confident)
 *   - pass on an irreversible run and requireExplicit is on -> escalate
 *   - pass otherwise             -> accept
 * Every decision carries a reason so the audit trail can tell why.
 */
export class DecisionGuard {
  constructor({ minScore = 0.8, acceptStatuses = ['pass'] } = {}) {
    if (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
      throw new TypeError('minScore must be a finite number in [0, 1]');
    }
    if (!Array.isArray(acceptStatuses) || acceptStatuses.length === 0
      || !acceptStatuses.every((status) => VERDICT_STATUSES.includes(status))) {
      throw new TypeError('acceptStatuses must be a non-empty array of verdict statuses');
    }
    this.minScore = minScore;
    this.acceptStatuses = Object.freeze([...acceptStatuses]);
  }

  decide(verdict, { irreversible = false, requireExplicitForIrreversible = false } = {}) {
    if (!isVerdict(verdict)) {
      return Object.freeze({ decision: 'escalate', reason: 'invalid-verdict' });
    }
    if (!this.acceptStatuses.includes(verdict.status)) {
      return Object.freeze({
        decision: verdict.status === 'fail' ? 'reject' : 'escalate',
        reason: verdict.status === 'fail' ? 'verdict-fail' : 'verdict-needs-human',
      });
    }
    if (verdict.score < this.minScore) {
      return Object.freeze({ decision: 'escalate', reason: 'below-min-score' });
    }
    if (irreversible && requireExplicitForIrreversible) {
      return Object.freeze({ decision: 'escalate', reason: 'irreversible-requires-explicit' });
    }
    return Object.freeze({ decision: 'accept', reason: 'verdict-pass' });
  }
}
