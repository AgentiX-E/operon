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
import { hash } from '../hash.js';
import { API_SKILL_ERRORS, deepFreeze, inputError, isObject } from './internal.js';
import { assertAccessDisclosure, validateDisclosureAnnotations } from './access-disclosure.js';
import type {
  HitlCancelReason, HitlDecisionSchema, HitlEvent, HitlEventsOutcome, HitlHub, HitlOutcome,
  HitlRecordedAnswer, HitlTask, HitlTaskKind,
} from '../types.js';

export const HITL_TASK_KINDS = Object.freeze(['release', 'ask', 'authorization', 'credential-reauth']);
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
  'credential-reauth': Object.freeze({
    allowed: Object.freeze(['acknowledge', 'reject']),
    reasonRequiredFor: Object.freeze(['reject']),
  }),
});


type HitlTaskStatus = 'open' | 'answered' | 'cancelled' | 'expired';

interface DecisionRuleSet {
  allowed: readonly string[];
  reasonRequiredFor: readonly string[];
}

interface StoredHitlTask {
  id: string;
  kind: HitlTaskKind;
  title: string;
  status: HitlTaskStatus;
  revision: number;
  subjectDigest: string;
  decisionSchema: HitlDecisionSchema;
  prompt: Record<string, unknown>;
  binding: Record<string, unknown>;
  requestedBy: string | null;
  createdAt: number;
  expiresAt: number | null;
  answer: (HitlRecordedAnswer & Record<string, unknown>) | null;
  cancelReason: HitlCancelReason | null;
}

type Refusal = { ok: false; code: string; message: string; details?: Record<string, unknown> };

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

function isTaskKind(value: unknown): value is HitlTaskKind {
  return typeof value === 'string' && HITL_TASK_KINDS.includes(value);
}

function isTaskStatus(value: unknown): value is HitlTaskStatus {
  return typeof value === 'string' && HITL_TASK_STATUSES.includes(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return isStringArray(value) && value.length > 0 && value.every((item) => item !== '');
}

function snapshot(task: StoredHitlTask): HitlTask {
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

const refuse = (code: string, message: string, details?: Record<string, unknown>): Refusal => (
  details === undefined ? { ok: false, code, message } : { ok: false, code, message, details }
);

function decisionSchemaOf(kind: HitlTaskKind, schema: unknown): DecisionRuleSet {
  if (schema === undefined) return HITL_DECISION_RULES[kind];
  if (!isObject(schema)) throw inputError('decisionSchema must be an object');
  if (Object.keys(schema).some((key) => key !== 'allowed' && key !== 'reasonRequiredFor')) {
    throw inputError('decisionSchema has unknown fields');
  }
  const allowed = schema.allowed;
  if (!isNonEmptyStringArray(allowed)) {
    throw inputError('decisionSchema.allowed must be a non-empty array of strings');
  }
  const reasonRequiredFor = schema.reasonRequiredFor;
  if (!isStringArray(reasonRequiredFor)
    || reasonRequiredFor.some((verdict) => !allowed.includes(verdict))) {
    throw inputError('decisionSchema.reasonRequiredFor must list allowed verdicts');
  }
  return { allowed, reasonRequiredFor };
}

/**
 * True only when a task exists, is in the `answered` state and its recorded
 * verdict is `acknowledge`. A missing, open, cancelled or rejected task is
 * never an acknowledgement.
 */
export function hitlTaskAcknowledged(task: HitlTask | null | undefined): boolean {
  if (task === null || task === undefined) return false;
  if (task.status !== 'answered' || task.answer === null) return false;
  return task.answer.verdict === 'acknowledge';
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
export function createHitlHub(options: unknown = {}): HitlHub {
  if (!isObject(options)) throw inputError('createHitlHub needs an options object');
  const rawNow = options.now === undefined ? () => Date.now() : options.now;
  if (typeof rawNow !== 'function') throw inputError('now must be a function');
  const now = rawNow as () => number;
  const rawMaxTasks = options.maxTasks === undefined ? HITL_HUB_DEFAULTS.maxTasks : options.maxTasks;
  if (typeof rawMaxTasks !== 'number' || !Number.isInteger(rawMaxTasks) || rawMaxTasks < 1) {
    throw inputError('maxTasks must be a positive integer');
  }
  const maxTasks = rawMaxTasks;
  const rawOnDecision = options.onDecision;
  if (rawOnDecision !== undefined && typeof rawOnDecision !== 'function') {
    throw inputError('onDecision must be a function');
  }
  const onDecision = rawOnDecision === undefined
    ? undefined : rawOnDecision as (task: HitlTask, input: Record<string, unknown>) => unknown;

  const tasks = new Map<string, StoredHitlTask>();
  const bySubject = new Map<string, string>();
  const replays = new Map<string, string>();
  const eventsByTask = new Map<string, HitlEvent[]>();
  const subscribers = new Map<string, Set<(event: HitlEvent) => void>>();
  let sequence = 0;

  function emit(taskId: string, type: HitlEvent['type'], data: Record<string, unknown>): HitlEvent {
    sequence += 1;
    const event: HitlEvent = deepFreeze({
      id: sequence, type, taskId, at: now(), data: structuredClone(data),
    });
    eventsByTask.get(taskId)!.push(event);
    for (const listener of subscribers.get(taskId) ?? []) {
      try {
        listener(event);
      } catch {
        // A subscriber that throws is a broken observer, not a broken task.
      }
    }
    return event;
  }

  function open(task: unknown): HitlTask {
    if (!isObject(task)) throw inputError('HITL task must be an object');
    const rawKind = task.kind;
    if (!isTaskKind(rawKind)) {
      throw inputError('unknown HITL task kind', { kind: rawKind === undefined ? null : rawKind });
    }
    const kind = rawKind;
    const subjectDigest = task.subjectDigest;
    if (!isText(subjectDigest)) throw inputError('HITL task needs a subjectDigest');
    const rawPrompt = task.prompt;
    if (rawPrompt !== undefined && !isObject(rawPrompt)) throw inputError('HITL prompt must be an object');
    const rawBinding = task.binding;
    if (rawBinding !== undefined && !isObject(rawBinding)) throw inputError('HITL binding must be an object');
    if (isObject(rawPrompt) && rawPrompt.disclosure !== undefined) {
      assertAccessDisclosure(rawPrompt.disclosure);
    }
    const rawTitle = task.title === undefined ? kind : task.title;
    if (!isText(rawTitle)) throw inputError('HITL title must be a non-empty string');
    const title = rawTitle;
    const rawRequestedBy = task.requestedBy === undefined ? null : task.requestedBy;
    if (rawRequestedBy !== null && !isText(rawRequestedBy)) {
      throw inputError('requestedBy must be a non-empty string or null');
    }
    const requestedBy: string | null = isText(rawRequestedBy) ? rawRequestedBy : null;
    const rawExpiresAt = task.expiresAt === undefined ? null : task.expiresAt;
    if (rawExpiresAt !== null
      && (typeof rawExpiresAt !== 'number' || !Number.isInteger(rawExpiresAt) || rawExpiresAt < 0)) {
      throw inputError('expiresAt must be a non-negative integer or null');
    }
    const expiresAt: number | null = typeof rawExpiresAt === 'number' ? rawExpiresAt : null;
    const rawRevision = task.revision === undefined ? 1 : task.revision;
    if (typeof rawRevision !== 'number' || !Number.isInteger(rawRevision) || rawRevision < 1) {
      throw inputError('revision must be a positive integer');
    }
    const revision = rawRevision;
    const decisionSchema = decisionSchemaOf(kind, task.decisionSchema);

    const subjectKey = `${kind}\u0000${subjectDigest}`;
    const existing = bySubject.get(subjectKey);
    if (existing !== undefined) return snapshot(tasks.get(existing)!);
    if (tasks.size >= maxTasks) throw inputError('HITL hub is full', { maxTasks });

    const id = `hitl_${hash({ kind, subjectDigest }).slice(0, 12)}`;
    const stored: StoredHitlTask = {
      id,
      kind,
      title,
      status: 'open',
      revision,
      subjectDigest,
      decisionSchema: {
        allowed: [...decisionSchema.allowed],
        reasonRequiredFor: [...decisionSchema.reasonRequiredFor],
      },
      prompt: isObject(rawPrompt) ? structuredClone(rawPrompt) : {},
      binding: isObject(rawBinding) ? structuredClone(rawBinding) : {},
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

  function get(taskId: unknown): HitlTask | null {
    const task = typeof taskId === 'string' ? tasks.get(taskId) : undefined;
    return task === undefined ? null : snapshot(task);
  }

  function list(query: unknown = {}): HitlTask[] {
    if (!isObject(query)) throw inputError('HITL list query must be an object');
    const statusFilter = query.status;
    if (statusFilter !== undefined && !isTaskStatus(statusFilter)) {
      throw inputError('unknown HITL status filter', { status: statusFilter });
    }
    const kindFilter = query.kind;
    if (kindFilter !== undefined && !isTaskKind(kindFilter)) {
      throw inputError('unknown HITL kind filter', { kind: kindFilter });
    }
    const matched: HitlTask[] = [];
    for (const task of tasks.values()) {
      if (statusFilter !== undefined && task.status !== statusFilter) continue;
      if (kindFilter !== undefined && task.kind !== kindFilter) continue;
      matched.push(snapshot(task));
    }
    return deepFreeze(matched);
  }

  function answer(taskId: unknown, input: unknown): HitlOutcome {
    const task = typeof taskId === 'string' ? tasks.get(taskId) : undefined;
    if (task === undefined) {
      return refuse(API_SKILL_ERRORS.HITL_TASK_UNKNOWN, `no HITL task ${String(taskId)}`);
    }
    if (!isObject(input)) return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, 'HITL answer must be an object');
    const answerId = input.answerId;
    if (!isText(answerId)) {
      return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, 'answerId must be a non-empty string');
    }

    const rawRevision = input.revision;
    const normalized = {
      revision: rawRevision,
      verdict: typeof input.verdict === 'string' ? input.verdict : '',
      by: typeof input.by === 'string' ? input.by : '',
      reason: typeof input.reason === 'string' ? input.reason : null,
    };
    const askPayload: Record<string, unknown> = {};
    for (const field of ASK_ANSWER_FIELDS) {
      if (field !== 'answerId' && input[field] !== undefined) askPayload[field] = input[field];
    }
    const replayKey = `${task.id}\u0000${answerId}`;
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
    if (typeof rawRevision !== 'number' || rawRevision !== task.revision) {
      return refuse(API_SKILL_ERRORS.HITL_REVISION_CONFLICT,
        `answer targets revision ${String(rawRevision)}; task is at ${task.revision}`);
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

    let normalizedAnnotations: unknown = null;
    if (isObject(task.prompt) && task.prompt.disclosure !== undefined) {
      const validated = validateDisclosureAnnotations(task.prompt.disclosure,
        input.annotations === undefined ? [] : input.annotations);
      if (!validated.ok) {
        return refuse(validated.code, validated.message);
      }
      normalizedAnnotations = validated.annotations;
    }

    let extraAnswer: Record<string, unknown> = {};
    if (onDecision !== undefined) {
      const decision = onDecision(snapshot(task), input);
      if (decision !== undefined && decision !== null) {
        if (!isObject(decision)) throw inputError('onDecision must return an object or null');
        if (decision.ok === false) {
          const rawDetails = decision.details;
          const details: Record<string, unknown> = {
            ...(rawDetails === undefined ? {} : rawDetails as Record<string, unknown>),
            askCode: decision.askCode,
          };
          return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, decision.message as string, details);
        }
        if (decision.ok !== true) throw inputError('onDecision outcome must carry ok');
        if (decision.answer !== undefined) extraAnswer = decision.answer as Record<string, unknown>;
      }
    }

    if (normalizedAnnotations !== null) extraAnswer = { ...extraAnswer, annotations: normalizedAnnotations };
    const recorded = {
      answerId,
      revision: rawRevision,
      verdict: normalized.verdict,
      by: normalized.by,
      reason: normalized.reason,
      ...extraAnswer,
      at,
    } as HitlRecordedAnswer & Record<string, unknown>;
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

  function cancel(taskId: unknown, body: unknown = {}): HitlOutcome {
    const task = typeof taskId === 'string' ? tasks.get(taskId) : undefined;
    if (task === undefined) {
      return refuse(API_SKILL_ERRORS.HITL_TASK_UNKNOWN, `no HITL task ${String(taskId)}`);
    }
    if (!isObject(body)) return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, 'HITL cancel body must be an object');
    const rawBy = body.by === undefined || body.by === null ? null : body.by;
    if (rawBy !== null && !isText(rawBy)) {
      return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, 'cancel by must be a non-empty string or null');
    }
    const by: string | null = isText(rawBy) ? rawBy : null;
    const rawReason = body.reason === undefined || body.reason === null ? null : body.reason;
    if (rawReason !== null && typeof rawReason !== 'string') {
      return refuse(API_SKILL_ERRORS.HITL_ANSWER_INVALID, 'cancel reason must be a string or null');
    }
    const reason: string | null = typeof rawReason === 'string' ? rawReason : null;
    if (task.status !== 'open') {
      return refuse(API_SKILL_ERRORS.HITL_CLOSED, `task is ${task.status}`);
    }
    task.status = 'cancelled';
    task.cancelReason = { by, reason, at: now() };
    emit(task.id, 'STATE_DELTA', { patch: [{ op: 'replace', path: '/status', value: 'cancelled' }] });
    emit(task.id, 'RUN_FINISHED', { result: 'cancelled' });
    return { ok: true, task: snapshot(task) };
  }

  function events(taskId: unknown, options: unknown = {}): HitlEventsOutcome {
    if (!isObject(options)) throw inputError('HITL events options must be an object');
    const rawAfter = options.after === undefined ? 0 : options.after;
    if (typeof rawAfter !== 'number' || !Number.isInteger(rawAfter) || rawAfter < 0) {
      throw inputError('after must be a non-negative integer');
    }
    const after = rawAfter;
    const task = typeof taskId === 'string' ? tasks.get(taskId) : undefined;
    if (task === undefined) {
      return refuse(API_SKILL_ERRORS.HITL_TASK_UNKNOWN, `no HITL task ${String(taskId)}`);
    }
    const listOfEvents = eventsByTask.get(task.id)!.filter((event) => event.id > after);
    return { ok: true, task: snapshot(task), events: deepFreeze(listOfEvents) };
  }

  function subscribe(taskId: unknown, listener: unknown): () => void {
    if (typeof listener !== 'function') throw inputError('HITL subscriber must be a function');
    if (typeof taskId !== 'string' || !tasks.has(taskId)) {
      throw inputError('HITL subscriber needs a known task', { taskId: String(taskId) });
    }
    const callback = listener as (event: HitlEvent) => void;
    const listeners = subscribers.get(taskId) ?? new Set<(event: HitlEvent) => void>();
    listeners.add(callback);
    subscribers.set(taskId, listeners);
    return () => {
      listeners.delete(callback);
    };
  }

  return Object.freeze({ open, get, list, answer, cancel, events, subscribe });
}
