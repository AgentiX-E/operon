// Example host wiring for the Playground task-run surface.
//
// The host owns the task runs it exposes: for each task a user submitted to a
// session it recorded the steps the agent loop took (model requests, tool
// calls and asks), the outcome and the usage counters. The surface projects
// that state over the five-key envelope; it never runs, plans or cancels a
// task, so a host with a real agent loop keeps its own run store and answers
// with the same fields. Every option is validated once at construction so a
// misconfigured host fails before serving a request, and a malformed request
// is refused with E_HOST_INPUT.

import { HOST_ERRORS, fail, requestPath } from './errors.js';

/** The closed status vocabulary of a task run. */
export const TASK_RUN_STATUSES = Object.freeze(['running', 'completed', 'failed', 'cancelled'] as const);

export type TaskRunStatus = (typeof TASK_RUN_STATUSES)[number];

export interface TaskRunStepRecord {
  /** One-based position in the run; strictly increasing within a run. */
  readonly index: number;
  /** Step kind token, for example `model`, `tool` or `ask`. */
  readonly kind: string;
  /** Name of the step: the tool name, the ask topic or the model label. */
  readonly name: string;
  /** Whether the step succeeded; a failed tool call stays listed. */
  readonly ok: boolean;
  readonly detail?: string;
}

export interface TaskRunOutcomeRecord {
  /** `true` for a completed run's answer, `false` for a failed run's error. */
  readonly ok: boolean;
  /** The answer text or the refusal message. */
  readonly text: string;
}

export interface TaskRunUsageRecord {
  readonly requests: number;
  readonly toolCalls: number;
  readonly tokens: number;
}

export interface TaskRunInput {
  readonly runId: string;
  readonly task: string;
  readonly status: TaskRunStatus;
  readonly steps: readonly TaskRunStepRecord[];
  readonly result?: TaskRunOutcomeRecord | null;
  readonly usage?: Partial<TaskRunUsageRecord>;
}

export interface TaskRunSurfaceHostOptions {
  readonly runs: readonly TaskRunInput[];
}

export interface TaskRunSurfaceRequest {
  readonly method?: string | undefined;
  readonly path?: string | undefined;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
}

export interface TaskRunSurfaceReply {
  readonly status: number;
  readonly body: unknown;
}

export interface TaskRunSurfaceHost {
  handle(request: TaskRunSurfaceRequest): TaskRunSurfaceReply;
}

interface StoredRun {
  readonly runId: string;
  readonly task: string;
  readonly status: TaskRunStatus;
  readonly steps: readonly TaskRunStepRecord[];
  readonly result: TaskRunOutcomeRecord | null;
  readonly usage: TaskRunUsageRecord;
}

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const envelope = (result: unknown): TaskRunSurfaceReply => Object.freeze({
  status: 200,
  body: Object.freeze({
    results: Object.freeze([result]),
    applied: 1,
    degraded: false,
    checks: Object.freeze({ ok: true }),
    explain: Object.freeze({}),
  }),
});

const refusal = (status: number, code: string, message: string): TaskRunSurfaceReply => Object.freeze({
  status,
  body: Object.freeze({ code, message, retryable: false }),
});

const parsePath = (raw: string): string => {
  const at = raw.indexOf('?');
  return at === -1 ? raw : raw.slice(0, at);
};

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value.length === 0) {
    fail(HOST_ERRORS.INPUT, `${what} must be a non-empty string`, { what });
  }
  return value;
};

const count = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail(HOST_ERRORS.INPUT, `${what} must be a non-negative integer`, { what });
  }
  return value;
};

function parseOutcome(raw: unknown, what: string): TaskRunOutcomeRecord | null {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) fail(HOST_ERRORS.INPUT, `${what} must be an object or null`);
  if (typeof raw.ok !== 'boolean') fail(HOST_ERRORS.INPUT, `${what}.ok must be a boolean`);
  return Object.freeze({ ok: raw.ok, text: text(raw.text, `${what}.text`) });
}

function parseUsage(raw: unknown, what: string): TaskRunUsageRecord {
  if (raw === undefined) return Object.freeze({ requests: 0, toolCalls: 0, tokens: 0 });
  if (!isObject(raw)) fail(HOST_ERRORS.INPUT, `${what} must be an object`);
  return Object.freeze({
    requests: raw.requests === undefined ? 0 : count(raw.requests, `${what}.requests`),
    toolCalls: raw.toolCalls === undefined ? 0 : count(raw.toolCalls, `${what}.toolCalls`),
    tokens: raw.tokens === undefined ? 0 : count(raw.tokens, `${what}.tokens`),
  });
}

function parseStep(raw: unknown, what: string, previous: number): TaskRunStepRecord {
  if (!isObject(raw)) fail(HOST_ERRORS.INPUT, `${what} must be an object`);
  const index = count(raw.index, `${what}.index`);
  if (index <= previous) fail(HOST_ERRORS.INPUT, 'step indexes must increase and start at 1', { what });
  const kind = text(raw.kind, `${what}.kind`);
  const name = text(raw.name, `${what}.name`);
  if (typeof raw.ok !== 'boolean') fail(HOST_ERRORS.INPUT, `${what}.ok must be a boolean`);
  if (raw.detail === undefined) return Object.freeze({ index, kind, name, ok: raw.ok });
  return Object.freeze({ index, kind, name, ok: raw.ok, detail: text(raw.detail, `${what}.detail`) });
}

function parseRun(raw: unknown, index: number, seen: Set<string>): StoredRun {
  if (!isObject(raw)) fail(HOST_ERRORS.INPUT, `runs[${index}] must be an object`);
  const runId = text(raw.runId, `runs[${index}].runId`);
  if (seen.has(runId)) fail(HOST_ERRORS.INPUT, 'task run ids must be unique', { runId });
  seen.add(runId);
  const task = text(raw.task, `runs[${index}].task`);
  const status = text(raw.status, `runs[${index}].status`);
  if (!(TASK_RUN_STATUSES as readonly string[]).includes(status)) {
    fail(HOST_ERRORS.INPUT, `runs[${index}].status is not a task run status`, { runId, status });
  }
  if (!Array.isArray(raw.steps)) fail(HOST_ERRORS.INPUT, `runs[${index}].steps must be an array`);
  let previous = 0;
  const steps = raw.steps.map((step, at) => {
    const parsed = parseStep(step, `runs[${index}].steps[${at}]`, previous);
    previous = parsed.index;
    return parsed;
  });
  const result = parseOutcome(raw.result, `runs[${index}].result`);
  if (status === 'completed' && (result === null || !result.ok)) {
    fail(HOST_ERRORS.INPUT, 'a completed run carries a successful result', { runId });
  }
  if (status === 'failed' && (result === null || result.ok)) {
    fail(HOST_ERRORS.INPUT, 'a failed run carries an error result', { runId });
  }
  if ((status === 'running' || status === 'cancelled') && result !== null) {
    fail(HOST_ERRORS.INPUT, `a ${status} run carries no result`, { runId });
  }
  const usage = parseUsage(raw.usage, `runs[${index}].usage`);
  return Object.freeze({
    runId,
    task,
    status: status as TaskRunStatus,
    steps: Object.freeze(steps),
    result,
    usage,
  });
}

function summaryOf(run: StoredRun): Readonly<Record<string, unknown>> {
  return Object.freeze({
    runId: run.runId,
    task: run.task,
    status: run.status,
    steps: run.steps.length,
    usage: run.usage,
  });
}

function detailOf(run: StoredRun): Readonly<Record<string, unknown>> {
  return Object.freeze({
    runId: run.runId,
    task: run.task,
    status: run.status,
    steps: run.steps,
    result: run.result,
    usage: run.usage,
  });
}

/**
 * Build the task-run surface of the example host. Every option is validated
 * once at construction so a misconfigured host fails before serving a request.
 */
export function createTaskRunSurfaceHost(options: TaskRunSurfaceHostOptions): TaskRunSurfaceHost {
  if (!isObject(options)) fail(HOST_ERRORS.INPUT, 'task run surface host options must be an object');
  if (!Array.isArray(options.runs) || options.runs.length === 0) {
    fail(HOST_ERRORS.INPUT, 'runs must be a non-empty array');
  }
  const seen = new Set<string>();
  const byId = new Map<string, StoredRun>();
  const byTask = new Map<string, StoredRun>();
  for (let index = 0; index < options.runs.length; index += 1) {
    const run = parseRun(options.runs[index], index, seen);
    if (byTask.has(run.task)) fail(HOST_ERRORS.INPUT, 'task runs are keyed by their task; tasks must be unique', { task: run.task });
    byId.set(run.runId, run);
    byTask.set(run.task, run);
  }

  function submit(body: unknown): Readonly<Record<string, unknown>> {
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'submit body must be an object');
    const task = text(body.task, 'task');
    const run = byTask.get(task);
    if (run === undefined) fail(HOST_ERRORS.INPUT, 'no run was recorded for that task', { task });
    return Object.freeze({ runId: run.runId, status: run.status, steps: run.steps.length });
  }

  return Object.freeze({
    handle(request: TaskRunSurfaceRequest): TaskRunSurfaceReply {
      const method = request?.method ?? 'GET';
      const path = parsePath(requestPath(request?.path));
      if (method === 'GET' && path === '/task-runs') {
        const runs = [...byId.values()].map((run) => summaryOf(run))
          .sort((left, right) => String(left.runId).localeCompare(String(right.runId)));
        return envelope(Object.freeze({ runs: Object.freeze(runs) }));
      }
      if (method === 'POST' && path === '/task-runs') return envelope(submit(request?.body));
      const detail = /^\/task-runs\/([^/]+)$/.exec(path);
      if (method === 'GET' && detail !== null) {
        const runId = decodeSegment(detail[1]!);
        const run = runId === null ? undefined : byId.get(runId);
        if (run === undefined) return refusal(404, HOST_ERRORS.INPUT, 'unknown task run');
        return envelope(detailOf(run));
      }
      return refusal(404, HOST_ERRORS.INPUT, 'unknown route');
    },
  });
}
