// In-process host ask port: the host side of a model question.
//
// A question the model raises has to become something a human can see and
// answer. This port is the reference implementation of that side: `ask`
// admits the envelope as an `AskSession`, records it as pending and returns a
// promise that resolves when the host answers. The model call therefore
// suspends on a question instead of guessing, and the answer the human gives
// is the tool result the model reads on its next round.
//
// The port owns no UI and no clock: `pending()` is what a host renders,
// `answer()` is what a host calls, and `cancel()` / `close()` refuse pending
// questions so a model call never waits on a question nobody will answer. The
// same durable question asked twice is one question: both callers join the
// pending entry instead of opening a second execution slot.

import { agent as __agent } from '@agentix-e/operon-runtime';
const { AskError, AskSession } = __agent;
import { ASK_ERROR_CODES } from '@agentix-e/operon-specs';
import { HOST_ERRORS, fail } from './errors.js';

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

/** Port options: the authenticated actor this host answers as. */
export interface HostAskPortOptions {
  /** Actor admitted by `answer()`; defaults to `session:owner`, the envelope's own default scope. */
  readonly actor?: string;
}

/** One question waiting for a human answer. */
export interface PendingQuestion {
  readonly questionId: string;
  readonly title: string;
  readonly envelope: Record<string, unknown>;
}

export interface HostAskAnswerOptions {
  readonly actor?: string;
  readonly nowTick?: number;
}

/** Result of admitting an answer, cancel or refusal, in the port's own shape. */
export interface HostAskOutcome {
  readonly ok: boolean;
  readonly code?: string;
  readonly values?: unknown;
}

export interface HostAskPort {
  /** Model side: present one question and resolve with the host answer. */
  ask(request: unknown): Promise<unknown>;
  /** Host side: questions still waiting, oldest first. */
  pending(): readonly PendingQuestion[];
  /** Host side: admit the human answer; resolves the waiting question on success. */
  answer(questionId: string, answer: unknown, options?: HostAskAnswerOptions): HostAskOutcome;
  /** Host side: withdraw a pending question; the waiting call is refused. */
  cancel(questionId: string): HostAskOutcome;
  /** Host side: refuse every pending question (shutdown) and report how many there were. */
  close(): number;
}

interface Waiter {
  readonly settle: (value: unknown) => void;
  readonly refuse: (error: unknown) => void;
}

interface PendingEntry {
  readonly session: InstanceType<typeof AskSession>;
  readonly title: string;
  readonly waiters: Waiter[];
}

/** A fresh promise and its two settlement functions, ready to be queued. */
function waiter(): { promise: Promise<unknown>; waiter: Waiter } {
  let settle!: (value: unknown) => void;
  let refuse!: (error: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => { settle = res; refuse = rej; });
  return { promise, waiter: { settle, refuse } };
}

export function createHostAskPort(options: HostAskPortOptions = {}): HostAskPort {
  if (options === null || typeof options !== 'object') {
    fail(HOST_ERRORS.INPUT, 'host ask port options must be an object');
  }
  const owner = typeof options.actor === 'string' ? options.actor : 'session:owner';
  const entries = new Map<string, PendingEntry>();

  const requireEntry = (questionId: string): PendingEntry => {
    if (typeof questionId !== 'string' || questionId.length === 0) {
      fail(HOST_ERRORS.INPUT, 'a pending question needs a non-empty questionId');
    }
    const entry = entries.get(questionId);
    if (entry === undefined) {
      fail(HOST_ERRORS.ASK_QUESTION, `no pending question ${questionId}`, { questionId });
    }
    return entry;
  };

  return Object.freeze({
    ask(request: unknown): Promise<unknown> {
      if (!isObject(request) || typeof request.title !== 'string' || !isObject(request.envelope)) {
        throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'ask port needs a { title, envelope } request');
      }
      const session = new AskSession(request.envelope);
      const { promise, waiter: next } = waiter();
      const questionId = session.envelope.questionId;
      const open = entries.get(questionId);
      if (open !== undefined) {
        open.waiters.push(next);
        return promise;
      }
      session.start();
      entries.set(questionId, { session, title: request.title, waiters: [next] });
      return promise;
    },

    pending(): readonly PendingQuestion[] {
      return Object.freeze([...entries.entries()].map(([questionId, entry]) => Object.freeze({
        questionId,
        title: entry.title,
        envelope: entry.session.envelope as unknown as Record<string, unknown>,
      })));
    },

    answer(questionId: string, answer: unknown, options: HostAskAnswerOptions = {}): HostAskOutcome {
      const entry = requireEntry(questionId);
      const actor: string = typeof options.actor === 'string' ? options.actor : owner;
      const result = entry.session.answer(answer, {
        actor,
        ...(options.nowTick === undefined ? {} : { nowTick: options.nowTick }),
      });
      if (result.ok) {
        entries.delete(questionId);
        const outcome = Object.freeze({ questionId, value: result.values, actor });
        for (const pending of entry.waiters) pending.settle(outcome);
        return { ok: true, values: result.values };
      }
      return { ok: false, code: result.code };
    },

    cancel(questionId: string): HostAskOutcome {
      const entry = requireEntry(questionId);
      const result = entry.session.cancel();
      if (!result.ok) return { ok: false, code: result.code };
      entries.delete(questionId);
      for (const pending of entry.waiters) {
        pending.refuse(new AskError(ASK_ERROR_CODES.CLOSED, 'the question was cancelled', { questionId }));
      }
      return { ok: true };
    },

    close(): number {
      const questionIds = [...entries.keys()];
      for (const questionId of questionIds) {
        const entry = entries.get(questionId)!;
        entry.session.cancel();
        for (const pending of entry.waiters) {
          pending.refuse(new AskError(ASK_ERROR_CODES.CLOSED, 'the host closed while the question was pending',
            { questionId }));
        }
      }
      entries.clear();
      return questionIds.length;
    },
  });
}
