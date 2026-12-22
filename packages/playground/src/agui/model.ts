// The Playground's AG-UI client model.
//
// The protocol is the one in the plan's event table: snapshots replace state
// wholesale, deltas are RFC 6902 patches against the state the client actually
// holds, message snapshots merge by id, and human input arrives as CUSTOM
// on_interrupt questions and leaves as CUSTOM on_answer events carrying an
// answerId derived from content.
//
// A delta that cannot be applied does not get guessed around: the model is left
// untouched and the result says `status: 'resync'` with the reason, which is the
// client asking for a new snapshot without replaying anything.

import { AGUI_CLIENT_EVENTS, AGUI_CUSTOM_NAMES } from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from '../errors.js';
import { clone, isNonEmptyString, isPlainObject, isUnknownArray } from '../guards.js';
import type { Dict } from '../guards.js';
import { digest } from '../hash.js';
import type {
  AguiApplyResult, AguiEvent, AguiModel, AnswerBody, AnswerInput, AnswerResult, OpenInterrupt,
} from '../types.js';
import { applyPatch } from './patch.js';

export const AGUI_MODEL_KEYS = Object.freeze(['hasSnapshot', 'state', 'messages', 'interrupts', 'answered', 'needsSnapshot'] as const);
export const MESSAGE_ROLES_CLIENT_ONLY = Object.freeze(['activity', 'reasoning'] as const);

export function createAguiModel(): AguiModel {
  return Object.freeze({
    hasSnapshot: false,
    state: null,
    messages: Object.freeze([]),
    interrupts: Object.freeze({}),
    answered: Object.freeze({}),
    needsSnapshot: null,
  });
}

function assertMessage(message: unknown): Dict {
  if (!isPlainObject(message) || !isNonEmptyString(message.id) || !isNonEmptyString(message.role)) {
    fail(PLAYGROUND_ERRORS.EVENT, 'a message carries a non-empty id and role', { message: message ?? null });
  }
  return clone(message);
}

function assertInterrupt(value: unknown): { interruptId: string; question: Dict } {
  if (!isPlainObject(value) || !isNonEmptyString(value.questionId)) {
    fail(PLAYGROUND_ERRORS.EVENT, 'an on_interrupt carries a question object with a questionId');
  }
  const questionId = value.questionId;
  const rawId = value.interruptId;
  if (rawId !== undefined && !isNonEmptyString(rawId)) {
    fail(PLAYGROUND_ERRORS.EVENT, 'interruptId, when present, is a non-empty string');
  }
  return { interruptId: isNonEmptyString(rawId) ? rawId : questionId, question: clone(value) };
}

function mergeMessages(local: readonly Dict[], snapshotMessages: readonly Dict[]): Dict[] {
  const snapshotIds = new Set(snapshotMessages.map((m) => m.id));
  const declared = (role: unknown): boolean => snapshotMessages.some((m) => m.role === role);
  const kept = local.filter((m) => snapshotIds.has(m.id)
    || ((MESSAGE_ROLES_CLIENT_ONLY as readonly unknown[]).includes(m.role) && !declared(m.role)));
  const merged = kept.map((m) => clone(m));
  for (const message of snapshotMessages) {
    const at = merged.findIndex((m) => m.id === message.id);
    if (at >= 0) merged[at] = clone(message);
    else merged.push(clone(message));
  }
  return merged;
}

function withModel(model: AguiModel, patch: Partial<AguiModel>): AguiModel {
  return Object.freeze({ ...model, ...patch });
}

/**
 * Apply one AG-UI client event. Returns `{ model, status, reason? }` where
 * status is `applied`, `resync` (a new snapshot is required) or `ignored`
 * (a duplicate or an unknown CUSTOM name), and never mutates the input model.
 */
export function applyAguiEvent(model: AguiModel, event: AguiEvent): AguiApplyResult {
  const raw: unknown = event;
  if (!isPlainObject(raw) || typeof raw.type !== 'string'
    || !(AGUI_CLIENT_EVENTS as readonly string[]).includes(raw.type)) {
    fail(PLAYGROUND_ERRORS.EVENT, 'unknown AG-UI event type', { type: isPlainObject(raw) ? raw.type : null });
  }
  switch (raw.type) {
    case 'STATE_SNAPSHOT': {
      if (!('snapshot' in raw) || raw.snapshot === undefined) {
        fail(PLAYGROUND_ERRORS.EVENT, 'STATE_SNAPSHOT needs a snapshot');
      }
      return {
        model: withModel(model, { hasSnapshot: true, state: clone(raw.snapshot), needsSnapshot: null }),
        status: 'applied',
      };
    }
    case 'STATE_DELTA': {
      if (!isUnknownArray(raw.delta)) fail(PLAYGROUND_ERRORS.EVENT, 'STATE_DELTA carries a JSON Patch array');
      if (!model.hasSnapshot) {
        return {
          model: withModel(model, { needsSnapshot: PLAYGROUND_ERRORS.NO_SNAPSHOT }),
          status: 'resync',
          reason: PLAYGROUND_ERRORS.NO_SNAPSHOT,
        };
      }
      try {
        const next = applyPatch(model.state, raw.delta);
        return { model: withModel(model, { state: next, needsSnapshot: null }), status: 'applied' };
      } catch {
        // applyPatch is atomic and only refuses with E_PLAYGROUND_PATCH; the
        // state is left untouched and the client asks for a new snapshot.
        return {
          model: withModel(model, { needsSnapshot: PLAYGROUND_ERRORS.PATCH }),
          status: 'resync',
          reason: PLAYGROUND_ERRORS.PATCH,
        };
      }
    }
    case 'MESSAGES_SNAPSHOT': {
      if (!isUnknownArray(raw.messages)) fail(PLAYGROUND_ERRORS.EVENT, 'MESSAGES_SNAPSHOT carries an array');
      const messages = raw.messages.map(assertMessage);
      return {
        model: withModel(model, { messages: Object.freeze(mergeMessages(model.messages, messages)) }),
        status: 'applied',
      };
    }
    case 'MESSAGES_DELTA': {
      const message = assertMessage(raw.message);
      const at = model.messages.findIndex((m) => m.id === message.id);
      const messages = [...model.messages];
      if (at >= 0) messages[at] = message;
      else messages.push(message);
      return { model: withModel(model, { messages: Object.freeze(messages) }), status: 'applied' };
    }
    default: {
      if (raw.name === undefined) fail(PLAYGROUND_ERRORS.EVENT, 'CUSTOM carries a name');
      if (typeof raw.name !== 'string' || !(AGUI_CUSTOM_NAMES as readonly string[]).includes(raw.name)) {
        return { model, status: 'ignored' };
      }
      const value = raw.value;
      if (!isPlainObject(value)) fail(PLAYGROUND_ERRORS.EVENT, 'CUSTOM carries an object value');
      if (raw.name === 'on_interrupt') {
        const { interruptId, question } = assertInterrupt(value);
        if (interruptId in model.answered) return { model, status: 'ignored' };
        return {
          model: withModel(model, { interrupts: Object.freeze({ ...model.interrupts, [interruptId]: question }) }),
          status: 'applied',
        };
      }
      const { interruptId, answerId } = value;
      if (!isNonEmptyString(interruptId) || !isNonEmptyString(answerId)) {
        fail(PLAYGROUND_ERRORS.EVENT, 'on_answer carries interruptId and answerId');
      }
      const prior = model.answered[interruptId];
      if (prior !== undefined) {
        if (prior === answerId) return { model, status: 'ignored' };
        fail(PLAYGROUND_ERRORS.ANSWER, 'an interrupt is answered once; a different answerId is a conflict', {
          interruptId,
          prior,
          answerId,
        });
      }
      const interrupts: Record<string, Dict> = { ...model.interrupts };
      delete interrupts[interruptId];
      return {
        model: withModel(model, {
          interrupts: Object.freeze(interrupts),
          answered: Object.freeze({ ...model.answered, [interruptId]: answerId }),
        }),
        status: 'applied',
      };
    }
  }
}

/** The interrupts still waiting for a human, in arrival order. */
export function openInterrupts(model: AguiModel): OpenInterrupt[] {
  return Object.entries(model.interrupts).map(([interruptId, question]) => ({ interruptId, question }));
}

/**
 * Build the on_answer event for an open interrupt. `answerId` is derived from
 * content, so a retry after a lost acknowledgement re-sends the same id and is
 * folded by the server; a retry with different content is refused here.
 */
export function createAnswer(model: AguiModel, input: AnswerInput): AnswerResult {
  const { interruptId, optionValue, value, freeText } = input;
  if (!isNonEmptyString(interruptId)) fail(PLAYGROUND_ERRORS.ANSWER, 'an answer names its interruptId');
  if (optionValue === undefined && value === undefined && freeText === undefined) {
    fail(PLAYGROUND_ERRORS.ANSWER, 'an answer carries an optionValue, a value or freeText', { interruptId });
  }
  if (freeText !== undefined) {
    if (optionValue !== undefined || value !== undefined) {
      fail(PLAYGROUND_ERRORS.ANSWER, 'freeText is a stand-alone answer', { interruptId });
    }
    if (typeof freeText !== 'string' || freeText.trim() === '') {
      fail(PLAYGROUND_ERRORS.ANSWER, 'freeText must be a non-empty string', { interruptId });
    }
  }
  const digestInput: Record<string, unknown> = { interruptId, optionValue: optionValue ?? null, value: value ?? null };
  if (freeText !== undefined) digestInput.freeText = freeText;
  const answerId = `ans-${digest(digestInput)}`;
  const prior = model.answered[interruptId];
  if (prior !== undefined) {
    if (prior === answerId) return { folded: true, answerId, body: null, event: null };
    fail(PLAYGROUND_ERRORS.ANSWER, 'the interrupt is already answered with different content', { interruptId, prior });
  }
  const question = model.interrupts[interruptId];
  if (question === undefined) fail(PLAYGROUND_ERRORS.ANSWER, 'no open interrupt has that id', { interruptId });
  if (optionValue !== undefined && isUnknownArray(question.options)) {
    const allowed = question.options.map((option) => (isPlainObject(option) ? option.value : undefined));
    if (!allowed.includes(optionValue)) {
      fail(PLAYGROUND_ERRORS.ANSWER, 'optionValue is not one of the question options', { interruptId, optionValue });
    }
  }
  const body: AnswerBody = {
    answerId,
    questionId: question.questionId,
    questionHash: question.questionHash ?? null,
    generation: question.generation ?? 0,
    ...(optionValue === undefined ? {} : { optionValue }),
    ...(freeText === undefined ? {} : { freeText }),
    ...(value === undefined ? {} : { value }),
  };
  return {
    folded: false,
    answerId,
    body,
    event: { type: 'CUSTOM', name: 'on_answer', value: { interruptId, answerId, answer: body } },
  };
}
