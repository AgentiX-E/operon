// Bridge between AskUser v1.1 envelopes and HITL `ask` tasks.
//
// An ask task opened from a twelve-field envelope stores the envelope verbatim,
// its derived presentation rows with a digest, and the binding an answer must
// match. The hub keeps its own refusal order (fold, closed, expiry, revision,
// verdict, reason, by) and then calls `onDecision`; this validator returns a
// refusal carrying one of the eight AskUser codes as `askCode`. Legacy ask
// tasks without an envelope stay accepted.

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
  presentationDigest,
  presentationRows,
} from '@agentix-e/operon-specs';
import type { PresentationRow } from '@agentix-e/operon-specs';
import { hash } from '../hash.js';
import { deepFreeze, inputError, isObject } from './internal.js';

export const ASK_DECISION_SCHEMA = Object.freeze({
  allowed: Object.freeze(['answer', 'reject']),
  reasonRequiredFor: Object.freeze(['reject']),
});

const TASK_INPUT_FIELDS: readonly string[] = Object.freeze(['envelope', 'title', 'subjectDigest', 'requestedBy', 'expiresAt', 'revision']);
const DECISION_FIELDS: readonly string[] = Object.freeze(['revision', 'verdict', 'by', 'reason']);
const ANSWER_FIELDS: readonly string[] = Object.freeze([...ASK_ANSWER_FIELDS, ...DECISION_FIELDS]);
const ASK_FIELD_NAMES: readonly string[] = ASK_FIELDS;
const ASK_OPTIONAL_NAMES: readonly string[] = ASK_OPTIONAL_FIELDS;
const ASK_POLICY_VALUES: readonly string[] = ASK_POLICIES;

type AskOption = {
  label: string;
  value: string;
  description?: string | undefined;
  recommended?: boolean | undefined;
  header?: string | undefined;
  [key: string]: unknown;
};

type AskEnvelope = {
  questionId: string;
  questionHash: string;
  slots: string[];
  options: AskOption[];
  defaultPolicy: string;
  blocking: boolean;
  timeoutTicks: number;
  dedupeKey: string;
  generation: number;
  irreversible: boolean;
  actorScope: string[];
  source: string;
  [key: string]: unknown;
};

interface AskTaskPayload {
  kind: 'ask';
  subjectDigest: string;
  title: string;
  prompt: {
    envelope: AskEnvelope;
    rows: readonly PresentationRow[];
    rowsDigest: string;
  };
  binding: {
    questionId: string;
    questionHash: string;
    generation: number;
    slots: string[];
    dedupeKey: string;
    source: string;
  };
  decisionSchema: typeof ASK_DECISION_SCHEMA;
  requestedBy: string | null | undefined;
  expiresAt: number | null | undefined;
  revision: number | undefined;
}

type OpenedAskTask = Record<string, unknown> & {
  id: string;
  kind: 'ask';
  title: string;
  prompt: AskTaskPayload['prompt'] & Record<string, unknown>;
  binding: Record<string, unknown>;
  decisionSchema: Record<string, unknown>;
};

type AskHub = Record<string, unknown> & {
  open(task: AskTaskPayload): OpenedAskTask;
};

type AskRefusal = {
  ok: false;
  askCode: string;
  message: string;
  details: Record<string, unknown>;
};

type AskValidatorOutcome =
  | { ok: true; answer?: Record<string, unknown> }
  | AskRefusal;

interface AskTaskView {
  id: unknown;
  questionId: string;
  envelope: AskEnvelope;
  rows: readonly PresentationRow[];
  rowsDigest: string;
  verified: boolean;
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function optionProblem(option: unknown, index: number): string | null {
  if (!isObject(option)) return `option ${index} must be an object`;
  const label = option.label;
  const value = option.value;
  if (!isText(label) || !isText(value)) return `option ${index} needs label and value`;
  if (value === OTHER_VALUE) return `option ${index} uses the reserved Other value`;
  const description = option.description;
  if (description !== undefined && typeof description !== 'string') {
    return `option ${index} description must be a string`;
  }
  const recommended = option.recommended;
  if (recommended !== undefined && typeof recommended !== 'boolean') {
    return `option ${index} recommended must be a boolean`;
  }
  const header = option.header;
  if (header !== undefined && (!isText(header) || header.length > 12)) {
    return `option ${index} header exceeds 12 characters`;
  }
  return null;
}

function envelopeProblem(envelope: unknown): string | null {
  if (!isObject(envelope)) return 'envelope must be an object';
  for (const key of Object.keys(envelope)) {
    if (!ASK_FIELD_NAMES.includes(key) && !ASK_OPTIONAL_NAMES.includes(key)) return `unknown envelope field ${key}`;
  }
  for (const field of ASK_FIELDS) {
    if (envelope[field] === undefined) return `missing envelope field ${field}`;
  }
  const questionId = envelope.questionId;
  if (!isText(questionId)) return 'questionId must be a non-empty string';
  const slots = envelope.slots;
  if (!Array.isArray(slots)) return 'slots must contain 1..4 non-empty names';
  const slotValues: unknown[] = slots;
  if (slotValues.length < 1 || slotValues.length > 4 || slotValues.some((slot) => !isText(slot))) {
    return 'slots must contain 1..4 non-empty names';
  }
  const options = envelope.options;
  if (!Array.isArray(options)) return 'options must contain 2..4 entries';
  const optionValues: unknown[] = options;
  if (optionValues.length < 2 || optionValues.length > 4) {
    return 'options must contain 2..4 entries';
  }
  for (const [index, option] of optionValues.entries()) {
    const problem = optionProblem(option, index);
    if (problem !== null) return problem;
  }
  const defaultPolicy = envelope.defaultPolicy;
  if (typeof defaultPolicy !== 'string' || !ASK_POLICY_VALUES.includes(defaultPolicy)) {
    return 'defaultPolicy is not in the closed enum';
  }
  if (envelope.blocking !== false) return 'blocking must be false';
  const timeoutTicks = envelope.timeoutTicks;
  if (typeof timeoutTicks !== 'number' || !Number.isInteger(timeoutTicks) || timeoutTicks < 1) {
    return 'timeoutTicks must be a positive integer';
  }
  const dedupeKey = envelope.dedupeKey;
  if (!isText(dedupeKey)) return 'dedupeKey must be a non-empty string';
  const generation = envelope.generation;
  if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 0) {
    return 'generation must be a non-negative integer';
  }
  if (typeof envelope.irreversible !== 'boolean') return 'irreversible must be a boolean';
  const actorScope = envelope.actorScope;
  if (!Array.isArray(actorScope)) return 'actorScope must be an array of non-empty strings';
  const actorValues: unknown[] = actorScope;
  if (actorValues.some((actor) => !isText(actor))) {
    return 'actorScope must be an array of non-empty strings';
  }
  const source = envelope.source;
  if (typeof source !== 'string' || !source.includes('://')) {
    return 'source must be a URI';
  }
  const metadata = envelope.metadata;
  if (metadata !== undefined) {
    const problem = askMetadataProblem(metadata);
    if (problem !== null) return `metadata is not a valid carrier (${problem})`;
  }
  const optionsForHash = optionValues.map((option) => ({ ...(option as Record<string, unknown>) }));
  if (envelope.questionHash !== hash({
    questionId,
    slots: [...(slotValues as string[])],
    options: optionsForHash,
    generation,
  })) {
    return 'questionHash does not bind questionId, slots, options, generation';
  }
  return null;
}

/** Build the HITL task object for an ask task from a closed envelope. */
export function buildAskTask(input: unknown): AskTaskPayload {
  if (!isObject(input)) throw inputError('buildAskTask needs an input object');
  for (const key of Object.keys(input)) {
    if (!TASK_INPUT_FIELDS.includes(key)) throw inputError('unknown ask task input field', { field: key });
  }
  const problem = envelopeProblem(input.envelope);
  if (problem !== null) throw inputError('ask envelope is invalid', { problem });
  const envelope = input.envelope as AskEnvelope;
  return {
    kind: 'ask',
    subjectDigest: input.subjectDigest === undefined ? envelope.questionHash : (input.subjectDigest as string),
    title: input.title === undefined ? envelope.questionId : (input.title as string),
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
    requestedBy: input.requestedBy as string | null | undefined,
    expiresAt: input.expiresAt as number | null | undefined,
    revision: input.revision as number | undefined,
  };
}

/** Open a HITL `ask` task from an envelope; the same envelope folds onto one task. */
export function openAskTask(hub: unknown, input: unknown): OpenedAskTask {
  if (!isObject(hub) || typeof hub.open !== 'function') throw inputError('openAskTask needs a HITL hub');
  const askHub = hub as AskHub;
  return askHub.open(buildAskTask(input));
}

const askRefusal = (askCode: string, message: string, details: Record<string, unknown>): AskRefusal =>
  ({ ok: false, askCode, message, details });

/**
 * Shared AskUser answer validator for the hub's `onDecision` hook.
 * Other kinds, other verdicts and legacy ask tasks without an envelope pass.
 */
export function askDecisionValidator(task: unknown, answer: unknown): AskValidatorOutcome {
  if (!isObject(task) || task.kind !== 'ask') return { ok: true };
  if (!isObject(answer) || answer.verdict !== 'answer') return { ok: true };
  const prompt = task.prompt;
  const envelopeValue = isObject(prompt) ? prompt.envelope : undefined;
  if (!isObject(envelopeValue)) return { ok: true };
  const envelope = envelopeValue as AskEnvelope;
  const malformed = envelopeProblem(envelope);
  if (malformed !== null) {
    // A durable hub accepts any object prompt for kind "ask", so a stored
    // envelope can be partial or stale. Fail closed by name: an answer to an
    // unverifiable question must never be stored, and the outcome stays a
    // structured refusal rather than an untyped TypeError.
    return askRefusal(ASK_ERROR_CODES.MISSING_REQUIRED, 'stored ask envelope is invalid', {
      field: 'envelope',
      problem: malformed,
    });
  }

  const actor = typeof answer.by === 'string' ? answer.by : '';
  if (answer.generation !== undefined && answer.generation !== envelope.generation) {
    return askRefusal(ASK_ERROR_CODES.GENERATION_MISMATCH, 'answer generation does not match the question', { expected: envelope.generation });
  }
  if (answer.questionHash !== undefined && answer.questionHash !== envelope.questionHash) {
    return askRefusal(ASK_ERROR_CODES.GENERATION_MISMATCH, 'answer questionHash does not match the question', { expected: envelope.questionHash });
  }
  if (answer.actor !== undefined && answer.actor !== actor) {
    return askRefusal(ASK_ERROR_CODES.UNAUTHORIZED_ACTOR, 'answer actor does not match the answering human', { actor });
  }
  if (envelope.actorScope.length > 0 && !envelope.actorScope.includes(actor)) {
    return askRefusal(ASK_ERROR_CODES.UNAUTHORIZED_ACTOR, 'actor is not in actorScope', { actor });
  }
  const unknown = Object.keys(answer).filter((key) => !ANSWER_FIELDS.includes(key));
  if (unknown.length > 0) {
    return askRefusal(ASK_ERROR_CODES.UNKNOWN_FIELD, 'answer has unknown fields', { unknown });
  }
  if (answer.optionValue !== undefined
    && !envelope.options.some((option) => option.value === answer.optionValue)) {
    return askRefusal(ASK_ERROR_CODES.MISSING_REQUIRED, 'optionValue is not one of the question options', { field: 'optionValue' });
  }
  if (answer.optionValue === undefined && answer.value === undefined && answer.freeText === undefined) {
    return askRefusal(ASK_ERROR_CODES.MISSING_REQUIRED, 'an answer needs optionValue, value or freeText', { field: 'optionValue' });
  }
  if (answer.freeText !== undefined) {
    const problem = freeTextProblem(answer.freeText, ASK_FREE_TEXT.maxChars);
    if (problem !== null) {
      return askRefusal(ASK_ERROR_CODES.FREE_TEXT_INVALID, 'freeText is not a valid stand-alone answer', { reason: problem });
    }
    if (answer.optionValue !== undefined || answer.value !== undefined) {
      return askRefusal(ASK_ERROR_CODES.FREE_TEXT_INVALID, 'freeText must stand alone', { reason: 'stand-alone' });
    }
  }
  const slot = envelope.slots[0]!;
  const values = answer.freeText !== undefined
    ? { [slot]: answer.freeText }
    : answer.value !== undefined ? answer.value : { [slot]: answer.optionValue };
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
export function askTaskView(task: unknown): AskTaskView | null {
  if (!isObject(task) || task.kind !== 'ask') return null;
  const prompt = task.prompt;
  if (!isObject(prompt)) return null;
  const envelopeValue = prompt.envelope;
  if (!isObject(envelopeValue)) return null;
  const envelope = envelopeValue as AskEnvelope;
  if (envelopeProblem(envelope) !== null) return null;
  const rows = presentationRows(envelope);
  const rowsDigest = hash(rows);
  const verified = prompt.rowsDigest === rowsDigest
    && Array.isArray(prompt.rows) && hash(prompt.rows) === rowsDigest;
  return deepFreeze({
    id: task.id,
    questionId: envelope.questionId,
    envelope: structuredClone(envelope),
    rows,
    rowsDigest,
    verified,
  });
}
