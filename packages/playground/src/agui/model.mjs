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
import { PLAYGROUND_ERRORS, fail } from '../errors.mjs';
import { digest } from '../hash.mjs';
import { applyPatch } from './patch.mjs';

export const AGUI_MODEL_KEYS = Object.freeze(['hasSnapshot', 'state', 'messages', 'interrupts', 'answered', 'needsSnapshot']);
export const MESSAGE_ROLES_CLIENT_ONLY = Object.freeze(['activity', 'reasoning']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

export function createAguiModel() {
  return Object.freeze({
    hasSnapshot: false,
    state: null,
    messages: Object.freeze([]),
    interrupts: Object.freeze({}),
    answered: Object.freeze({}),
    needsSnapshot: null,
  });
}

function assertMessage(message) {
  if (!isPlainObject(message) || !nonEmpty(message.id) || !nonEmpty(message.role)) {
    fail(PLAYGROUND_ERRORS.EVENT, 'a message carries a non-empty id and role', { message: message ?? null });
  }
  return clone(message);
}

function assertInterrupt(value) {
  if (!isPlainObject(value) || !nonEmpty(value.questionId)) {
    fail(PLAYGROUND_ERRORS.EVENT, 'an on_interrupt carries a question object with a questionId');
  }
  if (value.interruptId !== undefined && !nonEmpty(value.interruptId)) {
    fail(PLAYGROUND_ERRORS.EVENT, 'interruptId, when present, is a non-empty string');
  }
  return { interruptId: value.interruptId ?? value.questionId, question: clone(value) };
}

function mergeMessages(local, snapshotMessages) {
  const snapshotIds = new Set(snapshotMessages.map((m) => m.id));
  const declared = (role) => snapshotMessages.some((m) => m.role === role);
  const kept = local.filter((m) => snapshotIds.has(m.id)
    || (MESSAGE_ROLES_CLIENT_ONLY.includes(m.role) && !declared(m.role)));
  const merged = kept.map((m) => clone(m));
  for (const message of snapshotMessages) {
    const at = merged.findIndex((m) => m.id === message.id);
    if (at >= 0) merged[at] = clone(message);
    else merged.push(clone(message));
  }
  return merged;
}

function withModel(model, patch) {
  return Object.freeze({ ...model, ...patch });
}

/**
 * Apply one AG-UI client event. Returns `{ model, status, reason? }` where
 * status is `applied`, `resync` (a new snapshot is required) or `ignored`
 * (a duplicate or an unknown CUSTOM name), and never mutates the input model.
 */
export function applyAguiEvent(model, event) {
  if (!isPlainObject(event) || !AGUI_CLIENT_EVENTS.includes(event.type)) {
    fail(PLAYGROUND_ERRORS.EVENT, 'unknown AG-UI event type', { type: isPlainObject(event) ? event.type : null });
  }
  switch (event.type) {
    case 'STATE_SNAPSHOT': {
      if (!('snapshot' in event) || event.snapshot === undefined) {
        fail(PLAYGROUND_ERRORS.EVENT, 'STATE_SNAPSHOT needs a snapshot');
      }
      return {
        model: withModel(model, { hasSnapshot: true, state: clone(event.snapshot), needsSnapshot: null }),
        status: 'applied',
      };
    }
    case 'STATE_DELTA': {
      if (!Array.isArray(event.delta)) fail(PLAYGROUND_ERRORS.EVENT, 'STATE_DELTA carries a JSON Patch array');
      if (!model.hasSnapshot) {
        return {
          model: withModel(model, { needsSnapshot: PLAYGROUND_ERRORS.NO_SNAPSHOT }),
          status: 'resync',
          reason: PLAYGROUND_ERRORS.NO_SNAPSHOT,
        };
      }
      try {
        const next = applyPatch(model.state, event.delta);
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
      if (!Array.isArray(event.messages)) fail(PLAYGROUND_ERRORS.EVENT, 'MESSAGES_SNAPSHOT carries an array');
      const messages = event.messages.map(assertMessage);
      return { model: withModel(model, { messages: Object.freeze(mergeMessages(model.messages, messages)) }), status: 'applied' };
    }
    case 'MESSAGES_DELTA': {
      const message = assertMessage(event.message);
      const at = model.messages.findIndex((m) => m.id === message.id);
      const messages = [...model.messages];
      if (at >= 0) messages[at] = message;
      else messages.push(message);
      return { model: withModel(model, { messages: Object.freeze(messages) }), status: 'applied' };
    }
    default: {
      if (event.name === undefined) fail(PLAYGROUND_ERRORS.EVENT, 'CUSTOM carries a name');
      if (!AGUI_CUSTOM_NAMES.includes(event.name)) return { model, status: 'ignored' };
      if (!isPlainObject(event.value)) fail(PLAYGROUND_ERRORS.EVENT, 'CUSTOM carries an object value');
      if (event.name === 'on_interrupt') {
        const { interruptId, question } = assertInterrupt(event.value);
        if (interruptId in model.answered) return { model, status: 'ignored' };
        return {
          model: withModel(model, { interrupts: Object.freeze({ ...model.interrupts, [interruptId]: question }) }),
          status: 'applied',
        };
      }
      const { interruptId, answerId } = event.value;
      if (!nonEmpty(interruptId) || !nonEmpty(answerId)) {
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
      const interrupts = { ...model.interrupts };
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
export function openInterrupts(model) {
  return Object.entries(model.interrupts).map(([interruptId, question]) => ({ interruptId, question }));
}

/**
 * Build the on_answer event for an open interrupt. `answerId` is derived from
 * content, so a retry after a lost acknowledgement re-sends the same id and is
 * folded by the server; a retry with different content is refused here.
 */
export function createAnswer(model, { interruptId, optionValue, value, freeText } = {}) {
  if (!nonEmpty(interruptId)) fail(PLAYGROUND_ERRORS.ANSWER, 'an answer names its interruptId');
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
  const digestInput = { interruptId, optionValue: optionValue ?? null, value: value ?? null };
  if (freeText !== undefined) digestInput.freeText = freeText;
  const answerId = `ans-${digest(digestInput)}`;
  const prior = model.answered[interruptId];
  if (prior !== undefined) {
    if (prior === answerId) return { folded: true, answerId, body: null, event: null };
    fail(PLAYGROUND_ERRORS.ANSWER, 'the interrupt is already answered with different content', { interruptId, prior });
  }
  const question = model.interrupts[interruptId];
  if (question === undefined) fail(PLAYGROUND_ERRORS.ANSWER, 'no open interrupt has that id', { interruptId });
  if (optionValue !== undefined && Array.isArray(question.options)) {
    const allowed = question.options.map((option) => option?.value);
    if (!allowed.includes(optionValue)) {
      fail(PLAYGROUND_ERRORS.ANSWER, 'optionValue is not one of the question options', { interruptId, optionValue });
    }
  }
  const body = {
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
