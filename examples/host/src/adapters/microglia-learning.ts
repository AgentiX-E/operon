// Host-side adapter from `operon.learning.port/1` to an opened microglia
// instance.
//
// This module never imports `@agentix-e/microglia`: the host opens microglia
// itself and passes the instance through the structural shape declared below,
// so no product package depends on microglia and a host without it still
// boots. Recall maps the injected knowledge pack into contract items; record
// turns each feedback kind into one committed microglia run plus the matching
// feedback call; distill runs the store's own distiller and reports its
// counters. Every failure is raised as a `HostError` so the learning runtime
// degrades the operation instead of tearing down the pipeline.

import { LEARNING_PORT_CONTRACT } from '@agentix-e/operon-specs';
import type {
  LearningDistillInput, LearningPort, LearningRecallItem, LearningRecallQuery, LearningRecordInput,
  TelemetryAttributes,
} from '@agentix-e/operon-specs';
import { HOST_ERRORS, fail } from '../errors.js';

export const MICROGLIA_LEARNING_ADAPTER = 'operon.learning.microglia/1' as const;

/** Attribute keys that carry the fields microglia needs beyond the text and value slots. */
export const MICROGLIA_LEARNING_KEYS = Object.freeze({
  question: 'operon.learning.question',
  code: 'operon.learning.code',
  chosenRun: 'operon.learning.chosen_run',
  rejectedRun: 'operon.learning.rejected_run',
} as const);

/** Microglia refuses task names longer than 120 characters; the contract allows 128. */
export const MICROGLIA_LEARNING_MAX_TASK = 120;
export const MICROGLIA_LEARNING_DEFAULT_TASK = 'operon.learning';

export interface MicrogliaRecallQueryLike {
  readonly task: string;
  readonly text: string;
  readonly limit?: number;
}

export interface MicrogliaRunStartLike {
  readonly task: string;
  readonly taskId?: string;
  readonly input: Record<string, unknown>;
}

/** The slice of an opened microglia instance this adapter calls. */
export interface MicrogliaLike {
  recall(query: MicrogliaRecallQueryLike): unknown;
  begin(start: MicrogliaRunStartLike): unknown;
  distill(): unknown;
}

export interface MicrogliaLearningPortOptions {
  /** An opened microglia instance (structural, never imported here). */
  readonly microglia: unknown;
  /** Task type used when a query or record omits its task id; defaults to `operon.learning`. */
  readonly defaultTaskType?: unknown;
}

export interface MicrogliaLearningPort extends LearningPort {
  readonly adapter: typeof MICROGLIA_LEARNING_ADAPTER;
  readonly defaultTaskType: string;
  distill(input: LearningDistillInput): Promise<unknown>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertMicroglia(value: unknown): MicrogliaLike {
  if (!isObject(value)) {
    fail(HOST_ERRORS.MICROGLIA_LEARNING, 'microglia learning adapter needs an opened microglia instance');
  }
  for (const method of ['recall', 'begin', 'distill'] as const) {
    if (typeof value[method] !== 'function') {
      fail(HOST_ERRORS.MICROGLIA_LEARNING, `microglia learning adapter needs microglia.${method}()`);
    }
  }
  return value as unknown as MicrogliaLike;
}

function taskTypeOf(value: unknown): string {
  if (value === undefined) return MICROGLIA_LEARNING_DEFAULT_TASK;
  if (typeof value !== 'string') {
    fail(HOST_ERRORS.MICROGLIA_LEARNING, 'defaultTaskType must be a string when provided');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MICROGLIA_LEARNING_MAX_TASK) {
    fail(HOST_ERRORS.MICROGLIA_LEARNING,
      `defaultTaskType must be 1..${MICROGLIA_LEARNING_MAX_TASK} characters`);
  }
  return trimmed;
}

function assertTask(task: string, field: string): string {
  if (task.length > MICROGLIA_LEARNING_MAX_TASK) {
    fail(HOST_ERRORS.MICROGLIA_LEARNING,
      `${field} exceeds microglia's ${MICROGLIA_LEARNING_MAX_TASK}-character task limit`);
  }
  return task;
}

function attributeText(attributes: TelemetryAttributes, key: string): string | undefined {
  const value = attributes[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Call a named method on a run handle, failing closed when the handle lacks it. */
function callMethod(run: unknown, method: string, ...args: unknown[]): unknown {
  if (!isObject(run)) {
    fail(HOST_ERRORS.MICROGLIA_LEARNING, `microglia run handle must be an object with ${method}()`);
  }
  const fn = run[method];
  if (typeof fn !== 'function') {
    fail(HOST_ERRORS.MICROGLIA_LEARNING, `microglia run handle must expose ${method}()`);
  }
  return (fn as (this: unknown, ...rest: unknown[]) => unknown).call(run, ...args);
}

/**
 * Wrap an opened microglia instance as an `operon.learning.port/1` port. The
 * port is synchronous to construct; recall, record and distill return the
 * promises microglia produces.
 */
export function createMicrogliaLearningPort(options: MicrogliaLearningPortOptions): MicrogliaLearningPort {
  if (!isObject(options)) {
    fail(HOST_ERRORS.MICROGLIA_LEARNING, 'microglia learning adapter needs an options object');
  }
  const microglia = assertMicroglia(options.microglia);
  const defaultTaskType = taskTypeOf(options.defaultTaskType);

  async function recall(query: LearningRecallQuery): Promise<readonly LearningRecallItem[]> {
    // Microglia scopes knowledge by task type; the host fixes that scope once
    // through `defaultTaskType`, so every record and recall shares one scope.
    const pack = await Promise.resolve(microglia.recall({
      task: defaultTaskType,
      text: query.query,
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    }));
    const rawItems = isObject(pack) && Array.isArray(pack.items) ? pack.items : [];
    const items: LearningRecallItem[] = [];
    for (const raw of rawItems) {
      if (!isObject(raw)) continue;
      const { id, statement, kind, confidence } = raw;
      if (typeof id !== 'string' || id.length === 0 || typeof statement !== 'string') continue;
      const item: { id: string; text: string; score?: number; kind?: string } = { id, text: statement };
      if (typeof confidence === 'number' && Number.isFinite(confidence)) item.score = confidence;
      if (typeof kind === 'string' && kind.length > 0) item.kind = kind;
      items.push(Object.freeze(item));
    }
    return Object.freeze(items);
  }

  async function record(input: LearningRecordInput): Promise<void> {
    const attributes = input.attributes ?? {};
    const text = input.text;
    // Validate kind-specific inputs before opening the run so a malformed
    // record never leaves a dangling run in the store.
    const question = attributeText(attributes, MICROGLIA_LEARNING_KEYS.question) ?? 'clarification';
    const code = attributeText(attributes, MICROGLIA_LEARNING_KEYS.code);
    const chosenRunId = attributeText(attributes, MICROGLIA_LEARNING_KEYS.chosenRun);
    const rejectedRunId = attributeText(attributes, MICROGLIA_LEARNING_KEYS.rejectedRun);
    if (input.kind === 'clarify' && (text === undefined || text.trim().length === 0)) {
      fail(HOST_ERRORS.MICROGLIA_LEARNING, 'clarify feedback needs text as the answer');
    }
    if (input.kind === 'preference' && (chosenRunId === undefined || rejectedRunId === undefined)) {
      fail(HOST_ERRORS.MICROGLIA_LEARNING,
        `preference feedback needs ${MICROGLIA_LEARNING_KEYS.chosenRun} and ${MICROGLIA_LEARNING_KEYS.rejectedRun} attributes`);
    }
    if (input.kind === 'edit' && text === undefined && input.value === undefined) {
      fail(HOST_ERRORS.MICROGLIA_LEARNING, 'edit feedback needs text or value as the edited output');
    }
    // The contract requires a task id on every record: it becomes the
    // microglia task instance id, which is what distinct-task corroboration
    // counts, while the host-fixed task type stays the knowledge scope.
    const taskId = assertTask(input.taskId, 'record taskId');
    const runInput: Record<string, unknown> = { kind: input.kind };
    if (text !== undefined) runInput.text = text;
    if (input.value !== undefined) runInput.value = input.value;
    const run = microglia.begin({ task: defaultTaskType, taskId, input: runInput });
    // An edit must change the committed output, so the run holds the unknown
    // prior value (null text) and the edit event carries the corrected one.
    const output = input.kind === 'edit'
      ? { kind: 'edit', text: null, value: null }
      : { kind: input.kind, text: text ?? null, value: input.value ?? null };
    await callMethod(run, 'complete', output);
    switch (input.kind) {
      case 'rating': {
        const direction = input.value !== undefined && input.value < 0 ? 'down' : 'up';
        if (text === undefined) await callMethod(run, 'rate', direction);
        else await callMethod(run, 'rate', direction, undefined, { comment: text });
        return;
      }
      case 'edit':
        await callMethod(run, 'edit', { kind: 'edit', text: text ?? '', value: input.value ?? null });
        return;
      case 'outcome':
        await callMethod(run, 'outcome', input.value === undefined || input.value >= 0, code, text);
        return;
      case 'clarify':
        await callMethod(run, 'clarify', question, text as string);
        return;
      case 'abstain':
        await callMethod(run, 'abstain', text ?? 'unspecified');
        return;
      case 'preference':
        await callMethod(run, 'feedback', {
          type: 'preference',
          chosenRunId: chosenRunId as string,
          rejectedRunId: rejectedRunId as string,
          ...(text === undefined ? {} : { criterion: text }),
        });
        return;
    }
  }

  async function distill(input: LearningDistillInput): Promise<unknown> {
    const report: unknown = await Promise.resolve(microglia.distill());
    return Object.freeze({
      adapter: MICROGLIA_LEARNING_ADAPTER,
      taskId: input.taskId,
      examples: input.examples === undefined ? 0 : input.examples.length,
      report: report ?? null,
    });
  }

  return Object.freeze({
    contract: LEARNING_PORT_CONTRACT,
    adapter: MICROGLIA_LEARNING_ADAPTER,
    defaultTaskType,
    recall,
    record,
    distill,
  });
}
