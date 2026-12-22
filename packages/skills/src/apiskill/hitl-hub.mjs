// Human-in-the-loop task hub for API-skill release and ask tasks.
//
// One durable task object backs three views: the REST routes of
// `hitl-server.mjs`, the SSE event stream, and the in-process calls a release
// or evaluation flow makes. The rules that make an answer safe to act on are
// enforced here, once:
//
//   - a revision mismatch is a conflict, never "act on the latest";
//   - an answerId makes a retry idempotent and a changed payload a conflict;
//   - a closed, cancelled or expired task moves no further;
//   - the event stream is dense and replays after a cursor.
//
// Nothing here reads a clock or opens a socket: the caller injects `now`, so
// every acceptance run is reproducible.

import { ASK_ANSWER_FIELDS } from '@agentix-e/operon-specs';
import { hash } from '../hash.mjs';
import { API_SKILL_ERRORS, deepFreeze, inputError, isObject } from './internal.mjs';
import { assertAccessDisclosure, validateDisclosureAnnotations } from './access-disclosure.mjs';

export const HITL_TASK_KINDS = Object.freeze(['release', 'ask', 'authorization']);
export const HITL_TASK_STATUSES = Object.freeze(['open', 'answered', 'cancelled', 'expired']);
export const HITL_HUB_DEFAULTS = Object.freeze({ maxTasks: 512 });
export const HITL_DECISION_RULES = Object.freeze({
  release: Object.freeze({
    allowed: Object.freeze(['approve', 'reject']),
    reasonRequiredFor: Object.freeze(['reject']),
  }),
  ask: Object.freeze({
    allowed: Object.freeze(['answer', 'reject']),
    reasonRequiredFor: Object.freeze(['answer', 'reject']),
  }),
  authorization: Object.freeze({
    allowed: Object.freeze(['approve', 'reject']),
    reasonRequiredFor: Object.freeze(['reject']),
  }),
});

const isText = (value) => typeof value === 'string' && value.trim() !== '';

function snapshot(task) {
  return deepFreeze({
    id: task.id,
    kind: task.kind,
    title: task.title,
    status: task.status,
    revision: task.revision,
    subjectDigest: task.subjectDigest,
    decisionSchema: {
      allowed: [...task.decisionSchema.allowed],
      reasonRequiredFor: [...task.decisionSchema.reasonRequiredFor],
    },
    prompt: structuredClone(task.prompt),
    binding: structuredClone(task.binding),
    requestedBy: task.requestedBy,
    createdAt: task.createdAt,
    expiresAt: task.expiresAt,
    answer: task.answer === null ? null : structuredClone(task.answer),
    cancelReason: task.cancelReason === null ? null : structuredClone(task.cancelReason),
  });
}

const refuse = (code, message, details) => (
  details === undefined ? { ok: false, code, message } : { ok: false, code, message, details }
);

function decisionSchemaOf(kind, schema) {
  if (schema === undefined) return HITL_DECISION_RULES[kind];
  if (!isObject(schema)) throw inputError('decisionSchema must be an object');
  if (Object.keys(schema).some((key) => key !== 'allowed' && key !== 'reasonRequiredFor')) {
    throw inputError('decisionSchema has unknown fields');
  }
  if (!Array.isArray(schema.allowed) || schema.allowed.length === 0
    || schema.allowed.some((verdict) => typeof verdict !== 'string' || verdict === '')) {
    throw inputError('decisionSchema.allowed must be a non-empty array of strings');
  }
  if (!Array.isArray(schema.reasonRequiredFor)
    || schema.reasonRequiredFor.some((verdict) => typeof verdict !== 'string' || !schema.allowed.includes(verdict))) {
    throw inputError('decisionSchema.reasonRequiredFor must list allowed verdicts');
  }
  return schema;
}

/**
 * Create an in-memory HITL task hub for `release` and `ask` tasks.
 *
 * Options: `now?` (injected clock, default `Date.now`), `maxTasks?` (bound on
 * open tasks, default 512), `onDecision?` (hook called after the hub's own
 * checks; it may return `{ ok: true, answer? }` or refuse with
 * `{ ok: false, askCode, message, details? }`). Every mutating or reading call
 * returns a frozen snapshot or a typed outcome; a refusal never changes the
 * task.
 */
export function createHitlHub(options = {}) {
  if (!isObject(options)) throw inputError('createHitlHub needs an options object');
  const now = options.now === undefined ? () => Date.now() : options.now;
  if (typeof now !== 'function') throw inputError('now must be a function');
  const maxTasks = options.maxTasks === undefined ? HITL_HUB_DEFAULTS.maxTasks : options.maxTasks;
  if (!Number.isInteger(maxTasks) || maxTasks < 1) throw inputError('maxTasks must be a positive integer');
  const onDecision = options.onDecision;
  if (onDecision !== undefined && typeof onDecision !== 'function') {
    throw inputError('onDecision must be a function');
  }

  const tasks = new Map();
  const bySubject = new Map();
  const replays = new Map();
  const eventsByTask = new Map();
  const subscribers = new Map();
  let sequence = 0;

  function emit(taskId, type, data) {
    sequence += 1;
    const event = deepFreeze({
      id: sequence, type, taskId, at: now(), data: structuredClone(data),
    });
    eventsByTask.get(taskId).push(event);
    for (const listener of subscribers.get(taskId) ?? []) {
      try {
        listener(event);
      } catch {
        // A subscriber that throws is a broken observer, not a broken task.
      }
    }
    return event;
  }

  function open(task) {
    if (!isObject(task)) throw inputError('HITL task must be an object');
    if (!HITL_TASK_KINDS.includes(task.kind)) {
      throw inputError('unknown HITL task kind', { kind: task.kind === undefined ? null : task.kind });
    }
    if (!isText(task.subjectDigest)) throw inputError('HITL task needs a subjectDigest');
    if (task.prompt !== undefined && !isObject(task.prompt)) throw inputError('HITL prompt must be an object');
    if (task.binding !== undefined && !isObject(task.binding)) throw inputError('HITL binding must be an object');
    if (isObject(task.prompt) && task.prompt.disclosure !== undefined) {
      assertAccessDisclosure(task.prompt.disclosure);
    }
    const title = task.title === undefined ? task.kind : task.title;
    if (!isText(title)) throw inputError('HITL title must be a non-empty string');
    const requestedBy = task.requestedBy === undefined ? null : task.requestedBy;
    if (requestedBy !== null && !isText(requestedBy)) {
      throw inputError('requestedBy must be a non-empty string or null');
    }
    const expiresAt = task.expiresAt === undefined ? null : task.expiresAt;
    if (expiresAt !== null && (!Number.isInteger(expiresAt) || expiresAt < 0)) {
      throw inputError('expiresAt must be a non-negative integer or null');
    }
    const revision = task.revision === undefined ? 1 : task.revision;
    if (!Number.isInteger(revision) || revision < 1) {
      throw inputError('revision must be a positive integer');
    }
    const decisionSchema = decisionSchemaOf(task.kind, task.decisionSchema);

    const subjectKey = `${task.kind}\u0000${task.subjectDigest}`;
    const existing = bySubject.get(subjectKey);
    if (existing !== undefined) return snapshot(tasks.get(existing));
    if (tasks.size >= maxTasks) throw inputError('HITL hub is full', { maxTasks });

    const id = `hitl_${hash({ kind: task.kind, subjectDigest: task.subjectDigest }).slice(0, 12)}`;
    const stored = {
      id,
      kind: task.kind,
      title,
      status: 'open',
      revision,
      subjectDigest: task.subjectDigest,
      decisionSchema: {
        allowed: [...decisionSchema.allowed],
        reasonRequiredFor: [...decisionSchema.reasonRequiredFor],
      },
      prompt: task.prompt === undefined ? {} : structuredClone(task.prompt),
      binding: task.binding === undefined ? {} : structuredClone(task.binding),
      requestedBy,
      createdAt: now(),
      expiresAt,
      answer: null,
      cancelReason: null,
    };
    tasks.set(id, stored);
    bySubject.set(subjectKey, id);
    eventsByTask.set(id, []);
    const opened = snapshot(stored);
    emit(id, 'RUN_STARTED', { revision, kind: stored.kind });
    emit(id, 'STATE_SNAPSHOT', { snapshot: opened });
    emit(id, 'CUSTOM', { name: 'on_interrupt', task: opened });
    return opened;
  }

  function get(taskId) {
    const task = typeof taskId === 'string' ? tasks.get(taskId) : undefined;
    return task === undefined ? null : snapshot(task);
  }

  function list(query = {}) {
    if (!isObject(query)) throw inputError('HITL list query must be an object');
    if (query.status !== undefined && !HITL_TASK_STATUSES.includes(query.status)) {
      throw inputError('unknown HITL status filter', { status: query.status });
    }
    if (query.kind !== undefined && !HITL_TASK_KINDS.includes(query.kind)) {
      throw inputError('unknown HITL kind filter', { kind: query.kind });
    }
    const matched = [];
    for (const task of tasks.values()) {
      if (query.status !== undefined && task.status !== query.status) continue;
      if (query.kind !== undefined && task.kind !== query.kind) continue;
      matched.push(snapshot(task));
    }
    return deepFreeze(matched);
  }

  function answer(taskId, input) {
    const task = typeof taskId === 'string' ? tasks.get(taskId) : undefined;
    if (task === undefined) {
      return refuse(API_SKILL_ERRORS.HITL_TASK_UNKNOWN, `no HITL task ${String(taskId)}`);
    }
    if (!isObject(input)) return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, 'HITL answer must be an object');
    if (!isText(input.answerId)) {
      return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, 'answerId must be a non-empty string');
    }

    const normalized = {
      revision: input.revision,
      verdict: typeof input.verdict === 'string' ? input.verdict : '',
      by: typeof input.by === 'string' ? input.by : '',
      reason: typeof input.reason === 'string' ? input.reason : null,
    };
    const askPayload = {};
    for (const field of ASK_ANSWER_FIELDS) {
      if (field !== 'answerId' && input[field] !== undefined) askPayload[field] = input[field];
    }
    const replayKey = `${task.id}\u0000${input.answerId}`;
    const digest = hash({ ...normalized, ask: askPayload, annotations: input.annotations ?? null });
    const prior = replays.get(replayKey);
    if (prior !== undefined) {
      if (prior !== digest) {
        return refuse(API_SKILL_ERRORS.HITL_ANSWER_CONFLICT,
          'answerId was already used with a different payload');
      }
      return { ok: true, duplicate: true, task: snapshot(task) };
    }
    if (task.status !== 'open') {
      return refuse(API_SKILL_ERRORS.HITL_CLOSED, `task is ${task.status}`);
    }
    const at = now();
    if (task.expiresAt !== null && at > task.expiresAt) {
      task.status = 'expired';
      emit(task.id, 'STATE_DELTA', { patch: [{ op: 'replace', path: '/status', value: 'expired' }] });
      emit(task.id, 'RUN_FINISHED', { result: 'expired' });
      return refuse(API_SKILL_ERRORS.HITL_EXPIRED, `task expired at ${task.expiresAt}`);
    }
    if (normalized.revision !== task.revision) {
      return refuse(API_SKILL_ERRORS.HITL_REVISION_CONFLICT,
        `answer targets revision ${String(normalized.revision)}; task is at ${task.revision}`);
    }
    const rules = task.decisionSchema;
    if (!rules.allowed.includes(normalized.verdict)) {
      return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID,
        `verdict ${normalized.verdict} is not allowed`);
    }
    if (rules.reasonRequiredFor.includes(normalized.verdict)
      && (normalized.reason === null || normalized.reason.trim() === '')) {
      return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID,
        `verdict ${normalized.verdict} requires a reason`);
    }
    if (normalized.by.trim() === '') {
      return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, 'by is required');
    }

    let normalizedAnnotations = null;
    if (isObject(task.prompt) && task.prompt.disclosure !== undefined) {
      const validated = validateDisclosureAnnotations(task.prompt.disclosure,
        input.annotations === undefined ? [] : input.annotations);
      if (validated.ok !== true) return refuse(validated.code, validated.message);
      normalizedAnnotations = validated.annotations;
    }

    let extraAnswer = {};
    if (onDecision !== undefined) {
      const decision = onDecision(snapshot(task), input);
      if (decision !== undefined && decision !== null) {
        if (!isObject(decision)) throw inputError('onDecision must return an object or null');
        if (decision.ok === false) {
          return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, decision.message, {
            ...(decision.details === undefined ? {} : decision.details),
            askCode: decision.askCode,
          });
        }
        if (decision.ok !== true) throw inputError('onDecision outcome must carry ok');
        if (decision.answer !== undefined) extraAnswer = decision.answer;
      }
    }

    if (normalizedAnnotations !== null) extraAnswer = { ...extraAnswer, annotations: normalizedAnnotations };
    const recorded = {
      answerId: input.answerId,
      revision: normalized.revision,
      verdict: normalized.verdict,
      by: normalized.by,
      reason: normalized.reason,
      ...extraAnswer,
      at,
    };
    task.status = 'answered';
    task.answer = recorded;
    replays.set(replayKey, digest);
    emit(task.id, 'STATE_DELTA', {
      patch: [
        { op: 'replace', path: '/status', value: 'answered' },
        { op: 'replace', path: '/answer', value: recorded },
      ],
    });
    emit(task.id, 'CUSTOM', { name: 'on_answer', answer: recorded, task: snapshot(task) });
    emit(task.id, 'RUN_FINISHED', { result: recorded.verdict });
    return { ok: true, duplicate: false, task: snapshot(task) };
  }

  function cancel(taskId, body = {}) {
    const task = typeof taskId === 'string' ? tasks.get(taskId) : undefined;
    if (task === undefined) {
      return refuse(API_SKILL_ERRORS.HITL_TASK_UNKNOWN, `no HITL task ${String(taskId)}`);
    }
    if (!isObject(body)) return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, 'HITL cancel body must be an object');
    const by = body.by === undefined || body.by === null ? null : body.by;
    if (by !== null && !isText(by)) {
      return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, 'cancel by must be a non-empty string or null');
    }
    const reason = body.reason === undefined || body.reason === null ? null : body.reason;
    if (reason !== null && typeof reason !== 'string') {
      return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, 'cancel reason must be a string or null');
    }
    if (task.status !== 'open') {
      return refuse(API_SKILL_ERRORS.HITL_CLOSED, `task is ${task.status}`);
    }
    task.status = 'cancelled';
    task.cancelReason = { by, reason, at: now() };
    emit(task.id, 'STATE_DELTA', { patch: [{ op: 'replace', path: '/status', value: 'cancelled' }] });
    emit(task.id, 'RUN_FINISHED', { result: 'cancelled' });
    return { ok: true, task: snapshot(task) };
  }

  function events(taskId, options = {}) {
    if (!isObject(options)) throw inputError('HITL events options must be an object');
    const after = options.after === undefined ? 0 : options.after;
    if (!Number.isInteger(after) || after < 0) throw inputError('after must be a non-negative integer');
    const task = typeof taskId === 'string' ? tasks.get(taskId) : undefined;
    if (task === undefined) {
      return refuse(API_SKILL_ERRORS.HITL_TASK_UNKNOWN, `no HITL task ${String(taskId)}`);
    }
    const listOfEvents = eventsByTask.get(taskId).filter((event) => event.id > after);
    return { ok: true, task: snapshot(task), events: deepFreeze(listOfEvents) };
  }

  function subscribe(taskId, listener) {
    if (typeof listener !== 'function') throw inputError('HITL subscriber must be a function');
    if (typeof taskId !== 'string' || !tasks.has(taskId)) {
      throw inputError('HITL subscriber needs a known task', { taskId: String(taskId) });
    }
    const listeners = subscribers.get(taskId) ?? new Set();
    listeners.add(listener);
    subscribers.set(taskId, listeners);
    return () => {
      listeners.delete(listener);
    };
  }

  return Object.freeze({ open, get, list, answer, cancel, events, subscribe });
}
