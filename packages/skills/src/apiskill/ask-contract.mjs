// Bridge between AskUser v1.1 envelopes and HITL `ask` tasks.
//
// An ask task opened from a twelve-field envelope stores the envelope verbatim,
// its derived presentation rows with a digest, and the binding an answer must
// match. The hub keeps its own refusal order (fold, closed, expiry, revision,
// verdict, reason, by) and then calls `onDecision`; this validator returns a
// refusal carrying one of the eight AskUser codes as `askCode`. Legacy ask
// tasks without an envelope stay accepted.

import {
  ASK_ANSWER_FIELDS,
  ASK_FIELDS,
  ASK_FREE_TEXT,
  ASK_POLICIES,
  OTHER_VALUE,
  freeTextProblem,
  presentationDigest,
  presentationRows,
} from '@agentix-e/operon-specs';
import { hash } from '../hash.mjs';
import { deepFreeze, inputError, isObject } from './internal.mjs';

export const ASK_DECISION_SCHEMA = Object.freeze({
  allowed: Object.freeze(['answer', 'reject']),
  reasonRequiredFor: Object.freeze(['reject']),
});

const TASK_INPUT_FIELDS = Object.freeze(['envelope', 'title', 'subjectDigest', 'requestedBy', 'expiresAt', 'revision']);
const DECISION_FIELDS = Object.freeze(['revision', 'verdict', 'by', 'reason']);
const ANSWER_FIELDS = Object.freeze([...ASK_ANSWER_FIELDS, ...DECISION_FIELDS]);

const isText = (value) => typeof value === 'string' && value.length > 0;

function optionProblem(option, index) {
  if (!isObject(option)) return `option ${index} must be an object`;
  if (!isText(option.label) || !isText(option.value)) return `option ${index} needs label and value`;
  if (option.value === OTHER_VALUE) return `option ${index} uses the reserved Other value`;
  if (option.description !== undefined && typeof option.description !== 'string') {
    return `option ${index} description must be a string`;
  }
  if (option.recommended !== undefined && typeof option.recommended !== 'boolean') {
    return `option ${index} recommended must be a boolean`;
  }
  if (option.header !== undefined && (!isText(option.header) || option.header.length > 12)) {
    return `option ${index} header exceeds 12 characters`;
  }
  return null;
}

function envelopeProblem(envelope) {
  if (!isObject(envelope)) return 'envelope must be an object';
  for (const key of Object.keys(envelope)) {
    if (!ASK_FIELDS.includes(key)) return `unknown envelope field ${key}`;
  }
  for (const field of ASK_FIELDS) {
    if (envelope[field] === undefined) return `missing envelope field ${field}`;
  }
  if (!isText(envelope.questionId)) return 'questionId must be a non-empty string';
  if (!Array.isArray(envelope.slots) || envelope.slots.length < 1 || envelope.slots.length > 4
    || envelope.slots.some((slot) => !isText(slot))) {
    return 'slots must contain 1..4 non-empty names';
  }
  if (!Array.isArray(envelope.options) || envelope.options.length < 2 || envelope.options.length > 4) {
    return 'options must contain 2..4 entries';
  }
  for (const [index, option] of envelope.options.entries()) {
    const problem = optionProblem(option, index);
    if (problem !== null) return problem;
  }
  if (!ASK_POLICIES.includes(envelope.defaultPolicy)) return 'defaultPolicy is not in the closed enum';
  if (envelope.blocking !== false) return 'blocking must be false';
  if (!Number.isInteger(envelope.timeoutTicks) || envelope.timeoutTicks < 1) {
    return 'timeoutTicks must be a positive integer';
  }
  if (!isText(envelope.dedupeKey)) return 'dedupeKey must be a non-empty string';
  if (!Number.isInteger(envelope.generation) || envelope.generation < 0) {
    return 'generation must be a non-negative integer';
  }
  if (typeof envelope.irreversible !== 'boolean') return 'irreversible must be a boolean';
  if (!Array.isArray(envelope.actorScope) || envelope.actorScope.some((actor) => !isText(actor))) {
    return 'actorScope must be an array of non-empty strings';
  }
  if (typeof envelope.source !== 'string' || !envelope.source.includes('://')) {
    return 'source must be a URI';
  }
  if (envelope.questionHash !== hash({
    questionId: envelope.questionId,
    slots: [...envelope.slots],
    options: envelope.options.map((option) => ({ ...option })),
    generation: envelope.generation,
  })) {
    return 'questionHash does not bind questionId, slots, options, generation';
  }
  return null;
}

/** Build the HITL task object for an ask task from a closed envelope. */
export function buildAskTask(input) {
  if (!isObject(input)) throw inputError('buildAskTask needs an input object');
  for (const key of Object.keys(input)) {
    if (!TASK_INPUT_FIELDS.includes(key)) throw inputError('unknown ask task input field', { field: key });
  }
  const problem = envelopeProblem(input.envelope);
  if (problem !== null) throw inputError('ask envelope is invalid', { problem });
  const { envelope } = input;
  return {
    kind: 'ask',
    subjectDigest: input.subjectDigest === undefined ? envelope.questionHash : input.subjectDigest,
    title: input.title === undefined ? envelope.questionId : input.title,
    prompt: {
      envelope,
      rows: presentationRows(envelope),
      rowsDigest: presentationDigest(envelope, hash),
    },
    binding: {
      questionId: envelope.questionId,
      questionHash: envelope.questionHash,
      generation: envelope.generation,
      slots: [...envelope.slots],
      dedupeKey: envelope.dedupeKey,
      source: envelope.source,
    },
    decisionSchema: ASK_DECISION_SCHEMA,
    requestedBy: input.requestedBy,
    expiresAt: input.expiresAt,
    revision: input.revision,
  };
}

/** Open a HITL `ask` task from an envelope; the same envelope folds onto one task. */
export function openAskTask(hub, input) {
  if (!isObject(hub) || typeof hub.open !== 'function') throw inputError('openAskTask needs a HITL hub');
  return hub.open(buildAskTask(input));
}

const askRefusal = (askCode, message, details) => ({ ok: false, askCode, message, details });

/**
 * Shared AskUser answer validator for the hub's `onDecision` hook.
 * Other kinds, other verdicts and legacy ask tasks without an envelope pass.
 */
export function askDecisionValidator(task, answer) {
  if (!isObject(task) || task.kind !== 'ask') return { ok: true };
  if (!isObject(answer) || answer.verdict !== 'answer') return { ok: true };
  const envelope = isObject(task.prompt) ? task.prompt.envelope : undefined;
  if (!isObject(envelope)) return { ok: true };

  const actor = typeof answer.by === 'string' ? answer.by : '';
  if (answer.generation !== undefined && answer.generation !== envelope.generation) {
    return askRefusal('E_ASK_GENERATION_MISMATCH', 'answer generation does not match the question', { expected: envelope.generation });
  }
  if (answer.questionHash !== undefined && answer.questionHash !== envelope.questionHash) {
    return askRefusal('E_ASK_GENERATION_MISMATCH', 'answer questionHash does not match the question', { expected: envelope.questionHash });
  }
  if (answer.actor !== undefined && answer.actor !== actor) {
    return askRefusal('E_ASK_UNAUTHORIZED_ACTOR', 'answer actor does not match the answering human', { actor });
  }
  if (envelope.actorScope.length > 0 && !envelope.actorScope.includes(actor)) {
    return askRefusal('E_ASK_UNAUTHORIZED_ACTOR', 'actor is not in actorScope', { actor });
  }
  const unknown = Object.keys(answer).filter((key) => !ANSWER_FIELDS.includes(key));
  if (unknown.length > 0) {
    return askRefusal('E_ASK_UNKNOWN_FIELD', 'answer has unknown fields', { unknown });
  }
  if (answer.optionValue !== undefined
    && !envelope.options.some((option) => option.value === answer.optionValue)) {
    return askRefusal('E_ASK_MISSING_REQUIRED', 'optionValue is not one of the question options', { field: 'optionValue' });
  }
  if (answer.optionValue === undefined && answer.value === undefined && answer.freeText === undefined) {
    return askRefusal('E_ASK_MISSING_REQUIRED', 'an answer needs optionValue, value or freeText', { field: 'optionValue' });
  }
  if (answer.freeText !== undefined) {
    const problem = freeTextProblem(answer.freeText, ASK_FREE_TEXT.maxChars);
    if (problem !== null) {
      return askRefusal('E_ASK_FREE_TEXT_INVALID', 'freeText is not a valid stand-alone answer', { reason: problem });
    }
    if (answer.optionValue !== undefined || answer.value !== undefined) {
      return askRefusal('E_ASK_FREE_TEXT_INVALID', 'freeText must stand alone', { reason: 'stand-alone' });
    }
  }
  const values = answer.freeText !== undefined
    ? { [envelope.slots[0]]: answer.freeText }
    : answer.value !== undefined ? answer.value : { [envelope.slots[0]]: answer.optionValue };
  return {
    ok: true,
    answer: {
      questionHash: envelope.questionHash,
      generation: envelope.generation,
      values,
      ...(answer.optionValue === undefined ? {} : { optionValue: answer.optionValue }),
      ...(answer.value === undefined ? {} : { value: answer.value }),
      ...(answer.freeText === undefined ? {} : { freeText: answer.freeText }),
    },
  };
}

/** Recompute the presentation rows of an ask task and report whether the cache matches. */
export function askTaskView(task) {
  if (!isObject(task) || task.kind !== 'ask' || !isObject(task.prompt) || !isObject(task.prompt.envelope)) {
    return null;
  }
  const rows = presentationRows(task.prompt.envelope);
  const rowsDigest = hash(rows);
  const verified = task.prompt.rowsDigest === rowsDigest
    && Array.isArray(task.prompt.rows) && hash(task.prompt.rows) === rowsDigest;
  return deepFreeze({
    id: task.id,
    questionId: task.prompt.envelope.questionId,
    envelope: structuredClone(task.prompt.envelope),
    rows,
    rowsDigest,
    verified,
  });
}
