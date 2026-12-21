// AskUser: a durable question is a task, not a blocking phase.
//
// The envelope is a closed twelve-field object. Answers pass eight refusals in
// one fixed order -- fold, closed, generation, deadline, actor scope, unknown
// field, missing required, free-text validity -- because the order is the
// difference between an idempotent retry and a misclassified late answer. While
// a question is suspended it releases the execution slot: eight suspended runs
// occupy zero slots, not one.

import {
  ASK_ANSWER_FIELDS,
  ASK_ERRORS,
  ASK_FIELDS,
  ASK_FREE_TEXT,
  ASK_POLICIES,
  OTHER_VALUE,
  freeTextProblem,
} from '@agentix-e/operon-specs';
import { hash } from './hash.mjs';

export class AskError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AskError';
    this.code = code;
    this.details = details;
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const normalizeOptions = (options) => {
  if (!Array.isArray(options) || options.length < 2 || options.length > 4) {
    throw new AskError('E_ASK_MISSING_REQUIRED', 'options must contain 2..4 entries');
  }
  const normalized = options.map((option, index) => {
    if (!isPlainObject(option)) {
      throw new AskError('E_ASK_MISSING_REQUIRED', `option ${index} must be an object`);
    }
    const allowed = ['label', 'value', 'description', 'recommended', 'header'];
    const unknown = Object.keys(option).filter((k) => !allowed.includes(k));
    if (unknown.length > 0) throw new AskError('E_ASK_UNKNOWN_FIELD', `option has unknown fields: ${unknown.join(', ')}`);
    if (typeof option.label !== 'string' || option.label.length === 0
      || typeof option.value !== 'string' || option.value.length === 0) {
      throw new AskError('E_ASK_MISSING_REQUIRED', `option ${index} needs string label and value`);
    }
    if (option.value === OTHER_VALUE) {
      throw new AskError('E_ASK_MISSING_REQUIRED', `option ${index} uses the reserved Other value`);
    }
    if (option.header !== undefined && (typeof option.header !== 'string' || option.header.length > 12)) {
      throw new AskError('E_ASK_MISSING_REQUIRED', `option ${index} header exceeds 12 characters`);
    }
    return {
      label: option.label,
      value: option.value,
      ...(option.description ? { description: option.description } : {}),
      ...(option.recommended ? { recommended: true } : {}),
      ...(option.header ? { header: option.header } : {}),
    };
  });
  const recommendedAt = normalized.findIndex((o) => o.recommended);
  if (recommendedAt > 0) normalized.unshift(...normalized.splice(recommendedAt, 1));
  return normalized;
};

/**
 * Build a closed twelve-field AskUser envelope. `blocking` is always false:
 * suspension is implemented by a durable listen, never by a flag a caller can
 * set to true and forget.
 */
export function createAskEnvelope(input) {
  if (!isPlainObject(input)) throw new AskError('E_ASK_MISSING_REQUIRED', 'ask input must be an object');
  const inputKeys = ['questionId', 'slots', 'options', 'generation', 'irreversible', 'actorScope', 'source', 'timeoutTicks', 'defaultPolicy', 'recommended'];
  const unknown = Object.keys(input).filter((k) => !inputKeys.includes(k));
  if (unknown.length > 0) throw new AskError('E_ASK_UNKNOWN_FIELD', `unknown input fields: ${unknown.join(', ')}`);

  if (!Array.isArray(input.slots) || input.slots.length < 1 || input.slots.length > 4
    || input.slots.some((s) => typeof s !== 'string' || s.length === 0)) {
    throw new AskError('E_ASK_MISSING_REQUIRED', 'slots must contain 1..4 non-empty names');
  }
  const options = normalizeOptions(input.options);
  const generation = input.generation ?? 0;
  if (!Number.isInteger(generation) || generation < 0) {
    throw new AskError('E_ASK_MISSING_REQUIRED', 'generation must be a non-negative integer');
  }
  const irreversible = Boolean(input.irreversible);
  const defaultPolicy = input.defaultPolicy
    ?? (irreversible ? 'suspend-for-human' : 'safe-guess-with-assumption');
  if (!ASK_POLICIES.includes(defaultPolicy)) {
    throw new AskError('E_ASK_MISSING_REQUIRED', `defaultPolicy must be one of ${ASK_POLICIES.join(', ')}`);
  }
  const timeoutTicks = input.timeoutTicks ?? 12;
  if (!Number.isInteger(timeoutTicks) || timeoutTicks < 1) {
    throw new AskError('E_ASK_MISSING_REQUIRED', 'timeoutTicks must be a positive integer');
  }
  const actorScope = input.actorScope ?? ['session:owner'];
  if (!Array.isArray(actorScope) || actorScope.some((a) => typeof a !== 'string' || a.length === 0)) {
    throw new AskError('E_ASK_MISSING_REQUIRED', 'actorScope must be an array of non-empty strings');
  }
  const slots = [...input.slots];
  const questionId = input.questionId ?? `q-${hash({ slots, options, generation, irreversible }).slice(0, 12)}`;
  if (typeof questionId !== 'string' || questionId.length === 0) {
    throw new AskError('E_ASK_MISSING_REQUIRED', 'questionId must be a non-empty string');
  }
  const source = input.source ?? 'operon://agent';
  if (typeof source !== 'string' || !source.includes('://')) {
    throw new AskError('E_ASK_MISSING_REQUIRED', 'source must be a URI');
  }
  const questionHash = hash({ questionId, slots, options, generation });
  const dedupeKey = `${questionId}:${hash(slots).slice(0, 12)}:${generation}`;
  return Object.freeze({
    questionId,
    questionHash,
    slots: Object.freeze(slots),
    options: Object.freeze(options.map((o) => Object.freeze(o))),
    defaultPolicy,
    blocking: false,
    timeoutTicks,
    dedupeKey,
    generation,
    irreversible,
    actorScope: Object.freeze([...actorScope]),
    source,
  });
}

/** Schema validation for an envelope; returns every path violation, never throws. */
export function validateAskEnvelope(envelope) {
  const errors = [];
  if (!isPlainObject(envelope)) {
    return { ok: false, errors: [{ path: '$', message: 'envelope must be an object' }] };
  }
  for (const key of Object.keys(envelope)) {
    if (!ASK_FIELDS.includes(key)) errors.push({ path: key, message: 'unknown field (unevaluatedProperties)' });
  }
  for (const field of ASK_FIELDS) {
    if (envelope[field] === undefined) errors.push({ path: field, message: 'required field is missing' });
  }
  if (Object.keys(envelope).length === ASK_FIELDS.length
    && envelope.questionHash !== hash({
      questionId: envelope.questionId,
      slots: [...envelope.slots],
      options: envelope.options.map((o) => ({ ...o })),
      generation: envelope.generation,
    })) {
    errors.push({ path: 'questionHash', message: 'questionHash does not bind questionId, slots, options, generation' });
  }
  if (envelope.defaultPolicy !== undefined && !ASK_POLICIES.includes(envelope.defaultPolicy)) {
    errors.push({ path: 'defaultPolicy', message: 'not in the closed enum' });
  }
  if (envelope.blocking !== undefined && envelope.blocking !== false) {
    errors.push({ path: 'blocking', message: 'must be false; suspension is a listen, not a flag' });
  }
  if (envelope.options !== undefined) {
    if (!Array.isArray(envelope.options) || envelope.options.length < 2 || envelope.options.length > 4) {
      errors.push({ path: 'options', message: 'must contain 2..4 entries' });
    } else if (envelope.options.some((o) => !isPlainObject(o) || typeof o.label !== 'string' || typeof o.value !== 'string')) {
      errors.push({ path: 'options', message: 'each option needs string label and value' });
    }
  }
  if (envelope.slots !== undefined
    && (!Array.isArray(envelope.slots) || envelope.slots.length < 1 || envelope.slots.length > 4)) {
    errors.push({ path: 'slots', message: 'must contain 1..4 entries' });
  }
  return { ok: errors.length === 0, errors };
}

const answerDigest = (envelope, answer) => hash({
  questionId: envelope.questionId,
  answerId: answer.answerId,
  optionValue: answer?.optionValue ?? null,
  value: answer?.value === undefined ? null : answer.value,
  freeText: answer?.freeText === undefined ? null : answer.freeText,
  generation: envelope.generation,
});

/**
 * Admit one answer. The eight checks run in this order and never swap:
 *   1 duplicate / fold   2 closed   3 generation   4 deadline
 *   5 actor scope        6 unknown field          7 missing required
 *   8 free-text validity (only reachable with a `freeText` answer)
 * A retry with the same answerId and payload folds to { duplicate: true };
 * the same answerId with a different payload is a duplicate conflict.
 */
export function answerAsk(envelope, answer, ctx = {}) {
  const {
    nowTick = 0, generation, actor = '', seen = new Map(), status = 'suspended',
    maxFreeTextChars = ASK_FREE_TEXT.maxChars,
  } = ctx;
  if (!Number.isInteger(maxFreeTextChars) || maxFreeTextChars < 1) {
    throw new AskError('E_ASK_MISSING_REQUIRED', 'maxFreeTextChars must be a positive integer');
  }
  const envelopeErrors = validateAskEnvelope(envelope);
  if (!envelopeErrors.ok) {
    const first = envelopeErrors.errors[0];
    return {
      ok: false,
      code: first.path === '$' || first.message === 'required field is missing' || first.message.includes('closed enum')
        ? 'E_ASK_MISSING_REQUIRED'
        : 'E_ASK_UNKNOWN_FIELD',
      path: first.path,
      message: first.message,
    };
  }

  // 1. Fold first: a retry whose ACK was lost must be a no-op, never "late".
  if (isPlainObject(answer) && typeof answer.answerId === 'string' && answer.answerId.length > 0) {
    const prior = seen.get(answer.answerId);
    if (prior !== undefined) {
      if (prior === answerDigest(envelope, answer)) {
        return { ok: true, duplicate: true, folded: true, values: null };
      }
      return { ok: false, code: 'E_ASK_DUPLICATE_ANSWER', details: { answerId: answer.answerId } };
    }
  }

  // 2. Closed before reading the payload: a closed question must not parse it.
  if (status === 'resolved' || status === 'cancelled' || status === 'timeout') {
    return { ok: false, code: 'E_ASK_CLOSED', details: { status } };
  }

  // 3. Generation fence: a stale answer answers a different question.
  if ((generation !== undefined && generation !== envelope.generation)
    || (isPlainObject(answer) && answer.generation !== undefined && answer.generation !== envelope.generation)
    || (isPlainObject(answer) && answer.questionHash !== undefined && answer.questionHash !== envelope.questionHash)) {
    return { ok: false, code: 'E_ASK_GENERATION_MISMATCH', details: { expected: envelope.generation } };
  }

  // 4. Deadline before actor scope: nobody changes the outcome after expiry.
  if (nowTick > envelope.timeoutTicks) {
    return { ok: false, code: 'E_ASK_EXPIRED', details: { nowTick, timeoutTicks: envelope.timeoutTicks } };
  }

  // 5. Actor scope before field validation: an unauthorised actor must not
  //    learn that its field names were wrong.
  if (envelope.actorScope.length > 0 && !envelope.actorScope.includes(actor)) {
    return { ok: false, code: 'E_ASK_UNAUTHORIZED_ACTOR', details: { actor } };
  }

  if (!isPlainObject(answer)) {
    return { ok: false, code: 'E_ASK_MISSING_REQUIRED', details: { field: 'answer' } };
  }

  // 6. Closed field set.
  const unknown = Object.keys(answer).filter((k) => !ASK_ANSWER_FIELDS.includes(k));
  if (unknown.length > 0) {
    return { ok: false, code: 'E_ASK_UNKNOWN_FIELD', details: { unknown } };
  }

  // 7. Required values. A free-text answer is admitted to check 8 rather than
  //    rejected here, so its own code can name the exact problem.
  if (answer.optionValue !== undefined
    && !envelope.options.some((o) => o.value === answer.optionValue)) {
    return { ok: false, code: 'E_ASK_MISSING_REQUIRED', details: { field: 'optionValue' } };
  }
  if (answer.optionValue === undefined && answer.value === undefined && answer.freeText === undefined) {
    return { ok: false, code: 'E_ASK_MISSING_REQUIRED', details: { field: 'optionValue' } };
  }

  // 8. Free text is bounded, standalone and validated only after checks 1..7.
  if (answer.freeText !== undefined) {
    const problem = freeTextProblem(answer.freeText, maxFreeTextChars);
    if (problem !== null) {
      return { ok: false, code: 'E_ASK_FREE_TEXT_INVALID', details: { reason: problem } };
    }
    if (answer.optionValue !== undefined || answer.value !== undefined) {
      return { ok: false, code: 'E_ASK_FREE_TEXT_INVALID', details: { reason: 'stand-alone' } };
    }
  }

  if (typeof answer.answerId === 'string' && answer.answerId.length > 0) {
    seen.set(answer.answerId, answerDigest(envelope, answer));
  }
  const values = answer.freeText !== undefined
    ? { [envelope.slots[0]]: answer.freeText }
    : answer.value !== undefined ? answer.value : { [envelope.slots[0]]: answer.optionValue };
  return {
    ok: true,
    duplicate: false,
    values,
    releasedSlots: [...envelope.slots],
    status: 'resolved',
  };
}

/**
 * Durable state machine for one question.
 *   idle --start--> suspended --answer--> resolved
 *                        |--timeout(reversible)--> timeout
 *                        |--timeout(irreversible)--> suspended (awaits a human)
 *                        |--cancel--> cancelled
 * While suspended, the machine holds zero execution slots.
 */
export class AskSession {
  constructor(envelope) {
    const check = validateAskEnvelope(envelope);
    if (!check.ok) throw new AskError('E_ASK_MISSING_REQUIRED', check.errors[0].message, check.errors[0]);
    this.envelope = envelope;
    this.status = 'idle';
    this.seen = new Map();
    this.resolution = null;
    this.assumption = null;
  }

  get executionSlotsUsed() {
    return this.status === 'idle' ? 1 : 0;
  }

  start() {
    if (this.status !== 'idle') {
      return { ok: false, code: 'E_ASK_CLOSED', details: { status: this.status } };
    }
    this.status = 'suspended';
    return { ok: true, status: 'suspended', executionSlotsUsed: 0 };
  }

  answer(answer, { nowTick = 0, generation, actor = '' } = {}) {
    const result = answerAsk(this.envelope, answer, {
      nowTick,
      generation,
      actor,
      seen: this.seen,
      status: this.status,
    });
    if (result.ok && !result.duplicate) {
      this.status = 'resolved';
      this.resolution = { values: result.values, releasedSlots: result.releasedSlots };
    }
    return result;
  }

  timeout(nowTick) {
    if (this.status !== 'suspended') {
      return { ok: false, code: 'E_ASK_CLOSED', details: { status: this.status } };
    }
    if (nowTick <= this.envelope.timeoutTicks) {
      return { ok: true, transitioned: false, status: 'suspended' };
    }
    if (this.envelope.defaultPolicy === 'suspend-for-human' || this.envelope.irreversible) {
      // An irreversible question does not get a guessed answer: it stays
      // suspended and waits for a human.
      return { ok: true, transitioned: false, status: 'suspended', policy: 'suspend-for-human' };
    }
    this.status = 'timeout';
    this.assumption = { slot: this.envelope.slots[0], value: this.envelope.options[0].value };
    return { ok: true, transitioned: true, status: 'timeout', assumption: this.assumption };
  }

  cancel() {
    if (this.status === 'resolved' || this.status === 'cancelled' || this.status === 'timeout') {
      return { ok: false, code: 'E_ASK_CLOSED', details: { status: this.status } };
    }
    this.status = 'cancelled';
    return { ok: true, status: 'cancelled' };
  }

  view() {
    return Object.freeze({
      questionId: this.envelope.questionId,
      questionHash: this.envelope.questionHash,
      generation: this.envelope.generation,
      status: this.status,
      slots: this.envelope.slots,
      executionSlotsUsed: this.executionSlotsUsed,
    });
  }
}
