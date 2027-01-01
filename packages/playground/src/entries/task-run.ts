// Entry 6: task runs.
//
// The client does not run the task, plan the steps or decide the outcome; the
// host answers with the run it recorded for the task and this entry refuses a
// reply that does not match the documented shape instead of guessing. The
// outcome rule is closed: a completed run carries a successful outcome, a
// failed run carries an error outcome, and a running or cancelled run carries
// none, so the screen can show the answer or the refusal without inventing
// either.

import { PLAYGROUND_ERRORS, fail } from '../errors.js';
import { isPlainObject } from '../guards.js';
import { digest } from '../hash.js';
import type {
  TaskRunDetail, TaskRunEntry, TaskRunOutcome, TaskRunReceipt, TaskRunStep, TaskRunSummary,
  TaskRunUsage, Transport,
} from '../types.js';
import { firstResult, optionalString, requireArray, requireInteger, requireString } from './shared.js';

export const TASK_RUN_STATUSES = Object.freeze(['running', 'completed', 'failed', 'cancelled'] as const);

const seg = (value: string): string => encodeURIComponent(value);

function statusOf(raw: unknown, what: string): string {
  const status = requireString(raw, what);
  if (!(TASK_RUN_STATUSES as readonly string[]).includes(status)) {
    fail(PLAYGROUND_ERRORS.ENTRY, `unknown task run status ${status}`, { status });
  }
  return status;
}

function usageOf(raw: unknown, what: string): TaskRunUsage {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be an object`, { what });
  return Object.freeze({
    requests: requireInteger(raw.requests, `${what}.requests`),
    toolCalls: requireInteger(raw.toolCalls, `${what}.toolCalls`),
    tokens: requireInteger(raw.tokens, `${what}.tokens`),
  });
}

function stepOf(raw: unknown): TaskRunStep {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'a task step is an object');
  const index = requireInteger(raw.index, 'step.index', { min: 1 });
  const kind = requireString(raw.kind, 'step.kind');
  const name = requireString(raw.name, 'step.name');
  if (typeof raw.ok !== 'boolean') fail(PLAYGROUND_ERRORS.ENTRY, 'step.ok must be a boolean');
  const detail = optionalString(raw.detail, 'step.detail');
  return detail === null
    ? Object.freeze({ index, kind, name, ok: raw.ok })
    : Object.freeze({ index, kind, name, ok: raw.ok, detail });
}

function outcomeOf(raw: unknown, status: string): TaskRunOutcome | null {
  let outcome: TaskRunOutcome | null = null;
  if (raw !== null) {
    if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'task.result must be an object or null');
    if (typeof raw.ok !== 'boolean') fail(PLAYGROUND_ERRORS.ENTRY, 'task.result.ok must be a boolean');
    outcome = Object.freeze({ ok: raw.ok, text: requireString(raw.text, 'task.result.text') });
  }
  if (status === 'completed' && (outcome === null || !outcome.ok)) {
    fail(PLAYGROUND_ERRORS.ENTRY, 'a completed run carries a successful outcome');
  }
  if (status === 'failed' && (outcome === null || outcome.ok)) {
    fail(PLAYGROUND_ERRORS.ENTRY, 'a failed run carries an error outcome');
  }
  if ((status === 'running' || status === 'cancelled') && outcome !== null) {
    fail(PLAYGROUND_ERRORS.ENTRY, `a ${status} run carries no outcome`);
  }
  return outcome;
}

function summaryOf(raw: unknown): TaskRunSummary {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'a task run summary is an object');
  const runId = requireString(raw.runId, 'run.runId');
  const task = requireString(raw.task, 'run.task');
  const status = statusOf(raw.status, 'run.status');
  const steps = requireInteger(raw.steps, 'run.steps');
  const usage = usageOf(raw.usage, 'run.usage');
  return Object.freeze({ runId, task, status, steps, usage });
}

function receiptOf(raw: Record<string, unknown>): TaskRunReceipt {
  const runId = requireString(raw.runId, 'receipt.runId');
  const status = statusOf(raw.status, 'receipt.status');
  const steps = requireInteger(raw.steps, 'receipt.steps');
  return Object.freeze({ runId, status, steps });
}

function detailOf(raw: Record<string, unknown>, runId: string): TaskRunDetail {
  const replyRunId = requireString(raw.runId, 'run.runId');
  if (replyRunId !== runId) {
    fail(PLAYGROUND_ERRORS.ENTRY, 'the task-run reply names another run', { runId, replyRunId });
  }
  const task = requireString(raw.task, 'run.task');
  const status = statusOf(raw.status, 'run.status');
  let previous = 0;
  const steps = requireArray(raw.steps, 'run.steps').map((rawStep) => {
    const step = stepOf(rawStep);
    if (step.index <= previous) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'task step indexes must increase', { index: step.index });
    }
    previous = step.index;
    return step;
  });
  const result = outcomeOf(raw.result, status);
  return Object.freeze({
    runId: replyRunId,
    task,
    status,
    steps: Object.freeze(steps),
    result,
    usage: usageOf(raw.usage, 'run.usage'),
  });
}

export function createTaskRunEntry(input: { transport: Transport }): TaskRunEntry {
  const raw: unknown = input;
  const options: Record<string, unknown> = isPlainObject(raw) ? raw : {};
  const transport = options.transport as Partial<Transport> | undefined;
  if (!transport || typeof transport.requestEnvelope !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the task-run entry needs a transport');
  }
  const client = transport as Transport;

  let state: TaskRunDetail | null = null;

  async function listRuns(): Promise<readonly TaskRunSummary[]> {
    const envelope = await client.requestEnvelope({ method: 'GET', path: '/task-runs' });
    const result = firstResult(envelope, 'task run list');
    const runs = requireArray(result.runs, 'runs').map(summaryOf);
    return Object.freeze(runs);
  }

  async function submitTask(task: string): Promise<TaskRunReceipt> {
    requireString(task, 'task');
    const envelope = await client.requestEnvelope({
      method: 'POST',
      path: '/task-runs',
      body: { task },
      idempotencyKey: `task:${digest({ task })}`,
    });
    return receiptOf(firstResult(envelope, 'task run submit'));
  }

  async function loadRun(runId: string): Promise<TaskRunDetail> {
    requireString(runId, 'runId');
    const envelope = await client.requestEnvelope({
      method: 'GET',
      path: `/task-runs/${seg(runId)}`,
    });
    state = detailOf(firstResult(envelope, 'task run'), runId);
    return state;
  }

  return {
    getState: () => state,
    listRuns,
    submitTask,
    loadRun,
  };
}
