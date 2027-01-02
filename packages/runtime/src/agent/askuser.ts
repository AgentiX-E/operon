// AskUser: a durable question is a task, not a blocking phase.
//
// The envelope is a closed twelve-field object. Answers pass eight refusals in
// one fixed order -- fold, closed, generation, deadline, actor scope, unknown
// field, missing required, free-text validity -- because the order is the
// difference between an idempotent retry and a misclassified late answer. While
// a question is suspended it releases the execution slot: eight suspended runs
// occupy zero slots, not one.

import {
  ASK_ERROR_CODES,
  ASK_ANSWER_FIELDS,
  ASK_FIELDS,
  ASK_FREE_TEXT,
  ASK_OPTIONAL_FIELDS,
  ASK_POLICIES,
  OTHER_VALUE,
  askMetadataProblem,
  freeTextProblem,
} from '@agentix-e/operon-specs';
import { hash } from './hash.js';
import type { AskEnvelope } from './types.js';

type AskPolicy = 'safe-guess-with-assumption' | 'suspend-for-human';

type AskOption = {
  label: string;
  value: string;
  description?: string;
  recommended?: boolean;
  header?: string;
};

type AskValidationError = {
  path: string;
  message: string;
};

type AskValidationResult = {
  ok: boolean;
  errors: AskValidationError[];
};

type AskStatus = 'idle' | 'suspended' | 'resolved' | 'timeout' | 'cancelled';

type AskAnswerContext = {
  nowTick?: number | undefined;
  generation?: number | undefined;
  actor?: string | undefined;
  seen?: Map<string, string> | undefined;
  status?: string | undefined;
  maxFreeTextChars?: number | undefined;
};

type AskAnswerResult =
  | { ok: false; code: string; path: string; message: string; duplicate?: false }
  | { ok: false; code: string; details: Record<string, unknown>; duplicate?: false }
  | { ok: true; duplicate: true; folded: true; values: null }
  | { ok: true; duplicate: false; values: unknown; releasedSlots: string[]; status: 'resolved' };

type AskClosedResult = { ok: false; code: string; details: { status: string } };

type AskStartResult =
  | AskClosedResult
  | { ok: true; status: 'suspended'; executionSlotsUsed: 0 };

type AskTimeoutResult =
  | AskClosedResult
  | { ok: true; transitioned: false; status: 'suspended'; policy?: 'suspend-for-human' }
  | { ok: true; transitioned: true; status: 'timeout'; assumption: { slot: string; value: string } };

type AskCancelResult =
  | AskClosedResult
  | { ok: true; status: 'cancelled' };

type AskView = Readonly<{
  questionId: string;
  questionHash: string;
  generation: number;
  status: AskStatus;
  slots: readonly string[];
  executionSlotsUsed: number;
}>;

type AskSessionAnswerOptions = {
  nowTick?: number | undefined;
  generation?: number | undefined;
  actor?: string | undefined;
};

const ASK_FIELD_LIST: readonly string[] = ASK_FIELDS;
const ASK_OPTIONAL_FIELD_LIST: readonly string[] = ASK_OPTIONAL_FIELDS;
const ASK_ANSWER_FIELD_LIST: readonly string[] = ASK_ANSWER_FIELDS;
const ASK_POLICY_LIST: readonly string[] = ASK_POLICIES;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isUnknownArray = (value: unknown): value is unknown[] => Array.isArray(value);

// The envelope owns its metadata: copy it through JSON (the carrier is a
// bounded JSON object by contract) and freeze the copy, so a caller mutating
// the object it passed cannot change a live question.
function ownMetadata(metadata: Record<string, unknown>): Readonly<Record<string, unknown>> {
  const clone = JSON.parse(JSON.stringify(metadata)) as Record<string, unknown>;
  const freeze = (value: unknown): unknown => {
    if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
      Object.freeze(value);
    }
    return value;
  };
  return freeze(clone) as Readonly<Record<string, unknown>>;
}

const isAskPolicy = (value: string): value is AskPolicy => ASK_POLICY_LIST.includes(value);

export class AskError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AskError';
    this.code = code;
    this.details = details;
  }
}

const normalizeOptions = (options: unknown): AskOption[] => {
  if (!isUnknownArray(options) || options.length < 2 || options.length > 4) {
    throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'options must contain 2..4 entries');
  }
  const normalized = options.map((option, index): AskOption => {
    if (!isPlainObject(option)) {
      throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, `option ${index} must be an object`);
    }
    const allowed = ['label', 'value', 'description', 'recommended', 'header'];
    const unknown = Object.keys(option).filter((k) => !allowed.includes(k));
    if (unknown.length > 0) throw new AskError(ASK_ERROR_CODES.UNKNOWN_FIELD, `option has unknown fields: ${unknown.join(', ')}`);
    const { label, value, header } = option;
    if (typeof label !== 'string' || label.length === 0
      || typeof value !== 'string' || value.length === 0) {
      throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, `option ${index} needs string label and value`);
    }
    if (value === OTHER_VALUE) {
      throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, `option ${index} uses the reserved Other value`);
    }
    if (header !== undefined && (typeof header !== 'string' || header.length > 12)) {
      throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, `option ${index} header exceeds 12 characters`);
    }
    const description = option.description;
    if (description !== undefined && typeof description !== 'string') {
      throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, `option ${index} description must be a string`);
    }
    if (option.recommended !== undefined && typeof option.recommended !== 'boolean') {
      throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, `option ${index} recommended must be a boolean`);
    }
    return {
      label,
      value,
      ...(description ? { description } : {}),
      ...(option.recommended ? { recommended: true } : {}),
      ...(header ? { header } : {}),
    };
  });
  const recommendedAt = normalized.findIndex((o) => o.recommended);
  if (recommendedAt > 0) normalized.unshift(...normalized.splice(recommendedAt, 1));
  return normalized;
};

/**
 * Build a closed AskUser envelope: the twelve required fields, plus the
 * optional opaque `metadata` carrier when a caller supplies one.
 * `blocking` is always false: suspension is implemented by a durable listen,
 * never by a flag a caller can set to true and forget.
 */
export function createAskEnvelope(input: unknown): Readonly<AskEnvelope> {
  if (!isPlainObject(input)) throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'ask input must be an object');
  const inputKeys = ['questionId', 'slots', 'options', 'generation', 'irreversible', 'actorScope', 'source', 'timeoutTicks', 'defaultPolicy', 'recommended', 'metadata'];
  const unknown = Object.keys(input).filter((k) => !inputKeys.includes(k));
  if (unknown.length > 0) throw new AskError(ASK_ERROR_CODES.UNKNOWN_FIELD, `unknown input fields: ${unknown.join(', ')}`);

  const rawSlots = input.slots;
  if (!isUnknownArray(rawSlots) || rawSlots.length < 1 || rawSlots.length > 4) {
    throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'slots must contain 1..4 non-empty names');
  }
  const slots: string[] = [];
  for (const s of rawSlots) {
    if (typeof s !== 'string' || s.length === 0) {
      throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'slots must contain 1..4 non-empty names');
    }
    slots.push(s);
  }
  const options = normalizeOptions(input.options);
  const rawGeneration: unknown = input.generation ?? 0;
  if (typeof rawGeneration !== 'number' || !Number.isInteger(rawGeneration) || rawGeneration < 0) {
    throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'generation must be a non-negative integer');
  }
  const generation = rawGeneration;
  const irreversible = Boolean(input.irreversible);
  const rawDefaultPolicy: unknown = input.defaultPolicy
    ?? (irreversible ? 'suspend-for-human' : 'safe-guess-with-assumption');
  if (typeof rawDefaultPolicy !== 'string' || !isAskPolicy(rawDefaultPolicy)) {
    throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, `defaultPolicy must be one of ${ASK_POLICIES.join(', ')}`);
  }
  const defaultPolicy: AskPolicy = rawDefaultPolicy;
  const rawTimeoutTicks: unknown = input.timeoutTicks ?? 12;
  if (typeof rawTimeoutTicks !== 'number' || !Number.isInteger(rawTimeoutTicks) || rawTimeoutTicks < 1) {
    throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'timeoutTicks must be a positive integer');
  }
  const timeoutTicks = rawTimeoutTicks;
  const rawActorScope: unknown = input.actorScope ?? ['session:owner'];
  if (!isUnknownArray(rawActorScope)) {
    throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'actorScope must be an array of non-empty strings');
  }
  const actorScope: string[] = [];
  for (const a of rawActorScope) {
    if (typeof a !== 'string' || a.length === 0) {
      throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'actorScope must be an array of non-empty strings');
    }
    actorScope.push(a);
  }
  const questionIdValue: unknown = input.questionId
    ?? `q-${hash({ slots, options, generation, irreversible }).slice(0, 12)}`;
  if (typeof questionIdValue !== 'string' || questionIdValue.length === 0) {
    throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'questionId must be a non-empty string');
  }
  const questionId = questionIdValue;
  const sourceValue: unknown = input.source ?? 'operon://agent';
  if (typeof sourceValue !== 'string' || !sourceValue.includes('://')) {
    throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'source must be a URI');
  }
  const source = sourceValue;
  let metadata: Readonly<Record<string, unknown>> | undefined;
  if (input.metadata !== undefined) {
    const problem = askMetadataProblem(input.metadata);
    if (problem !== null) {
      throw new AskError(ASK_ERROR_CODES.METADATA_INVALID, `metadata is not a valid carrier (${problem})`);
    }
    metadata = ownMetadata(input.metadata as Record<string, unknown>);
  }
  const questionHash = hash({ questionId, slots, options, generation });
  const dedupeKey = `${questionId}:${hash(slots).slice(0, 12)}:${generation}`;
  return Object.freeze({
    questionId,
    questionHash,
    slots: Object.freeze(slots),
    options: Object.freeze(options.map((o) => Object.freeze(o))),
    defaultPolicy,
    blocking: false as const,
    timeoutTicks,
    dedupeKey,
    generation,
    irreversible,
    actorScope: Object.freeze([...actorScope]),
    source,
    ...(metadata === undefined ? {} : { metadata }),
  });
}

/** Schema validation for an envelope; returns every path violation, never throws. */
export function validateAskEnvelope(envelope: unknown): AskValidationResult {
  const errors: AskValidationError[] = [];
  if (!isPlainObject(envelope)) {
    return { ok: false, errors: [{ path: '$', message: 'envelope must be an object' }] };
  }
  for (const key of Object.keys(envelope)) {
    if (!ASK_FIELD_LIST.includes(key) && !ASK_OPTIONAL_FIELD_LIST.includes(key)) {
      errors.push({ path: key, message: 'unknown field (unevaluatedProperties)' });
    }
  }
  for (const field of ASK_FIELDS) {
    if (envelope[field] === undefined) errors.push({ path: field, message: 'required field is missing' });
  }
  if (envelope.metadata !== undefined) {
    const problem = askMetadataProblem(envelope.metadata);
    if (problem !== null) errors.push({ path: 'metadata', message: `metadata is not a valid carrier (${problem})` });
  } else if (Object.prototype.hasOwnProperty.call(envelope, 'metadata')) {
    errors.push({ path: 'metadata', message: 'metadata must be a JSON object when present' });
  }
  const rawSlots = envelope.slots;
  const rawOptions = envelope.options;
  const expectedFields = ASK_FIELDS.length + (envelope.metadata === undefined ? 0 : 1);
  if (Object.keys(envelope).length === expectedFields
    && isUnknownArray(rawSlots) && isUnknownArray(rawOptions)
    && envelope.questionHash !== hash({
      questionId: envelope.questionId,
      slots: [...rawSlots],
      options: rawOptions.map((o) => Object.assign({}, o)),
      generation: envelope.generation,
    })) {
    errors.push({ path: 'questionHash', message: 'questionHash does not bind questionId, slots, options, generation' });
  }
  if (envelope.defaultPolicy !== undefined
    && (typeof envelope.defaultPolicy !== 'string' || !ASK_POLICY_LIST.includes(envelope.defaultPolicy))) {
    errors.push({ path: 'defaultPolicy', message: 'not in the closed enum' });
  }
  if (envelope.blocking !== undefined && envelope.blocking !== false) {
    errors.push({ path: 'blocking', message: 'must be false; suspension is a listen, not a flag' });
  }
  const options = envelope.options;
  if (options !== undefined) {
    if (!isUnknownArray(options) || options.length < 2 || options.length > 4) {
      errors.push({ path: 'options', message: 'must contain 2..4 entries' });
    } else if (options.some((o) => !isPlainObject(o) || typeof o.label !== 'string' || typeof o.value !== 'string'
      || (o.description !== undefined && typeof o.description !== 'string')
      || (o.recommended !== undefined && typeof o.recommended !== 'boolean'))) {
      errors.push({
        path: 'options',
        message: 'each option needs a string label and value, a string description when present and a boolean recommended when present',
      });
    }
  }
  const slots = envelope.slots;
  if (slots !== undefined
    && (!isUnknownArray(slots) || slots.length < 1 || slots.length > 4)) {
    errors.push({ path: 'slots', message: 'must contain 1..4 entries' });
  }
  const actorScope = envelope.actorScope;
  if (actorScope !== undefined
    && (!isUnknownArray(actorScope) || actorScope.some((entry) => typeof entry !== 'string' || entry.length === 0))) {
    errors.push({ path: 'actorScope', message: 'must be an array of non-empty strings' });
  }
  return { ok: errors.length === 0, errors };
}

const answerDigest = (envelope: AskEnvelope, answer: Record<string, unknown>): string => hash({
  questionId: envelope.questionId,
  answerId: answer.answerId,
  optionValue: answer.optionValue ?? null,
  value: answer.value === undefined ? null : answer.value,
  freeText: answer.freeText === undefined ? null : answer.freeText,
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
export function answerAsk(envelope: unknown, answer: unknown, ctx: AskAnswerContext = {}): AskAnswerResult {
  const {
    nowTick = 0, generation, actor = '', seen = new Map<string, string>(), status = 'suspended',
    maxFreeTextChars = ASK_FREE_TEXT.maxChars,
  } = ctx;
  if (!Number.isInteger(maxFreeTextChars) || maxFreeTextChars < 1) {
    throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'maxFreeTextChars must be a positive integer');
  }
  const envelopeErrors = validateAskEnvelope(envelope);
  if (!envelopeErrors.ok) {
    const first = envelopeErrors.errors[0]!;
    return {
      ok: false,
      code: first.path === '$' || first.message === 'required field is missing' || first.message.includes('closed enum')
        ? ASK_ERROR_CODES.MISSING_REQUIRED
        : ASK_ERROR_CODES.UNKNOWN_FIELD,
      path: first.path,
      message: first.message,
    };
  }
  const env = envelope as AskEnvelope;

  // 1. Fold first: a retry whose ACK was lost must be a no-op, never "late".
  if (isPlainObject(answer) && typeof answer.answerId === 'string' && answer.answerId.length > 0) {
    const prior = seen.get(answer.answerId);
    if (prior !== undefined) {
      if (prior === answerDigest(env, answer)) {
        return { ok: true, duplicate: true, folded: true, values: null };
      }
      return { ok: false, code: ASK_ERROR_CODES.DUPLICATE_ANSWER, details: { answerId: answer.answerId } };
    }
  }

  // 2. Closed before reading the payload: a closed question must not parse it.
  if (status === 'resolved' || status === 'cancelled' || status === 'timeout') {
    return { ok: false, code: ASK_ERROR_CODES.CLOSED, details: { status } };
  }

  // 3. Generation fence: a stale answer answers a different question.
  if ((generation !== undefined && generation !== env.generation)
    || (isPlainObject(answer) && answer.generation !== undefined && answer.generation !== env.generation)
    || (isPlainObject(answer) && answer.questionHash !== undefined && answer.questionHash !== env.questionHash)) {
    return { ok: false, code: ASK_ERROR_CODES.GENERATION_MISMATCH, details: { expected: env.generation } };
  }

  // 4. Deadline before actor scope: nobody changes the outcome after expiry.
  if (nowTick > env.timeoutTicks) {
    return { ok: false, code: ASK_ERROR_CODES.EXPIRED, details: { nowTick, timeoutTicks: env.timeoutTicks } };
  }

  // 5. Actor scope before field validation: an unauthorised actor must not
  //    learn that its field names were wrong.
  if (env.actorScope.length > 0 && !env.actorScope.includes(actor)) {
    return { ok: false, code: ASK_ERROR_CODES.UNAUTHORIZED_ACTOR, details: { actor } };
  }

  if (!isPlainObject(answer)) {
    return { ok: false, code: ASK_ERROR_CODES.MISSING_REQUIRED, details: { field: 'answer' } };
  }

  // 6. Closed field set.
  const unknown = Object.keys(answer).filter((k) => !ASK_ANSWER_FIELD_LIST.includes(k));
  if (unknown.length > 0) {
    return { ok: false, code: ASK_ERROR_CODES.UNKNOWN_FIELD, details: { unknown } };
  }

  // 7. Required values. A free-text answer is admitted to check 8 rather than
  //    rejected here, so its own code can name the exact problem.
  if (answer.optionValue !== undefined
    && !env.options.some((o) => o.value === answer.optionValue)) {
    return { ok: false, code: ASK_ERROR_CODES.MISSING_REQUIRED, details: { field: 'optionValue' } };
  }
  if (answer.optionValue === undefined && answer.value === undefined && answer.freeText === undefined) {
    return { ok: false, code: ASK_ERROR_CODES.MISSING_REQUIRED, details: { field: 'optionValue' } };
  }

  // 8. Free text is bounded, standalone and validated only after checks 1..7.
  if (answer.freeText !== undefined) {
    const problem = freeTextProblem(answer.freeText, maxFreeTextChars);
    if (problem !== null) {
      return { ok: false, code: ASK_ERROR_CODES.FREE_TEXT_INVALID, details: { reason: problem } };
    }
    if (answer.optionValue !== undefined || answer.value !== undefined) {
      return { ok: false, code: ASK_ERROR_CODES.FREE_TEXT_INVALID, details: { reason: 'stand-alone' } };
    }
  }

  if (typeof answer.answerId === 'string' && answer.answerId.length > 0) {
    seen.set(answer.answerId, answerDigest(env, answer));
  }
  const slot = env.slots[0]!;
  const values: unknown = answer.freeText !== undefined
    ? { [slot]: answer.freeText }
    : answer.value !== undefined ? answer.value : { [slot]: answer.optionValue };
  return {
    ok: true,
    duplicate: false,
    values,
    releasedSlots: [...env.slots],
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
  envelope: AskEnvelope;
  status: AskStatus;
  seen: Map<string, string>;
  resolution: { values: unknown; releasedSlots: string[] } | null;
  assumption: { slot: string; value: string } | null;

  constructor(envelope: unknown) {
    const check = validateAskEnvelope(envelope);
    if (!check.ok) {
      const first = check.errors[0]!;
      throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, first.message, first);
    }
    this.envelope = envelope as AskEnvelope;
    this.status = 'idle';
    this.seen = new Map<string, string>();
    this.resolution = null;
    this.assumption = null;
  }

  get executionSlotsUsed(): number {
    return this.status === 'idle' ? 1 : 0;
  }

  start(): AskStartResult {
    if (this.status !== 'idle') {
      return { ok: false, code: ASK_ERROR_CODES.CLOSED, details: { status: this.status } };
    }
    this.status = 'suspended';
    return { ok: true, status: 'suspended', executionSlotsUsed: 0 };
  }

  answer(answer: unknown, { nowTick = 0, generation, actor = '' }: AskSessionAnswerOptions = {}): AskAnswerResult {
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

  timeout(nowTick: number): AskTimeoutResult {
    if (this.status !== 'suspended') {
      return { ok: false, code: ASK_ERROR_CODES.CLOSED, details: { status: this.status } };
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
    const slot = this.envelope.slots[0]!;
    const option = this.envelope.options[0]!;
    const assumption = { slot, value: option.value };
    this.assumption = assumption;
    return { ok: true, transitioned: true, status: 'timeout', assumption };
  }

  cancel(): AskCancelResult {
    if (this.status === 'resolved' || this.status === 'cancelled' || this.status === 'timeout') {
      return { ok: false, code: ASK_ERROR_CODES.CLOSED, details: { status: this.status } };
    }
    this.status = 'cancelled';
    return { ok: true, status: 'cancelled' };
  }

  view(): AskView {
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
