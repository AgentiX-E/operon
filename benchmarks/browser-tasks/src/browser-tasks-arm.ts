// Browser-task arm runner (benchmark side only).
//
// Drives the provider-agnostic native tool-call client through a closed-tool
// loop: the model sees two tools (`browser_observe`, `browser_act`), the
// executor maps them to the product runtime, and each task is judged on the
// final page observation (URL and rendered text) plus runtime counters, not on
// the model's own claim. The executor and client are injected, so this module
// holds no browser, no network and no credentials.

import { API_SKILL_ERRORS, toolCallArgumentText } from '@agentix-e/operon-skills';
import type { BrowserObservation } from '@agentix-e/operon-specs';
import {
  BROWSER_TASKS,
  judgeBrowserTask,
  type BrowserTask,
} from './browser-tasks.js';

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export const BROWSER_TASK_ARM_SCHEMA = 'operon.benchmark.browser-tasks-arm/v2';
export const BROWSER_TASK_TOOL_OBSERVE = 'browser_observe';
export const BROWSER_TASK_TOOL_ACT = 'browser_act';

export const BROWSER_TASK_SYSTEM_PROMPT = 'You operate a headless web browser through exactly two tools. '
  + 'browser_observe returns the current page as JSON {url, title, nodes, text, truncated}; each node has a stable '
  + 'reference e1..eN with role, name and optional value. browser_act performs one closed action: navigate (url), '
  + 'click (ref), type (ref plus text or a secret name), press (key: Enter, Tab, Escape, Backspace, ArrowDown, '
  + 'ArrowUp, ArrowLeft or ArrowRight), scroll (direction up or down with optional amount), back or tab (op open '
  + 'with a url to open that url in a new tab, or op switch or close with a zero-based index; tabs are numbered '
  + 'from 0 in the order they were opened, the initial page is tab 0 and at most 8 tabs may be open). URLs are '
  + 'absolute http(s) URLs from the observation. References are '
  + 'valid only for the most recent observation; if a call fails, observe again before retrying. Secrets are typed '
  + 'by name: pass "secret":"<name>" instead of a value when a task names a secret. When the task is complete, '
  + 'reply with a short final message and no tool call.';

export const BROWSER_TASK_TOOLS: readonly Record<string, unknown>[] = Object.freeze([
  Object.freeze({
    type: 'function',
    function: {
      name: BROWSER_TASK_TOOL_OBSERVE,
      description: 'Return the current page observation {url, title, nodes, text, truncated}.',
      parameters: Object.freeze({ type: 'object', properties: Object.freeze({}) }),
    },
  }),
  Object.freeze({
    type: 'function',
    function: {
      name: BROWSER_TASK_TOOL_ACT,
      description: 'Perform exactly one browser action and return the resulting page observation.',
      parameters: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          kind: Object.freeze({
            type: 'string',
            enum: Object.freeze(['navigate', 'click', 'type', 'press', 'scroll', 'back', 'tab']),
          }),
          op: Object.freeze({ type: 'string', enum: Object.freeze(['open', 'switch', 'close']) }),
          url: Object.freeze({ type: 'string' }),
          index: Object.freeze({ type: 'integer', minimum: 0, maximum: 7 }),
          ref: Object.freeze({ type: 'string' }),
          text: Object.freeze({ type: 'string' }),
          secret: Object.freeze({ type: 'string' }),
          key: Object.freeze({
            type: 'string',
            enum: Object.freeze([
              'Enter', 'Tab', 'Escape', 'Backspace', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight',
            ]),
          }),
          direction: Object.freeze({ type: 'string', enum: Object.freeze(['up', 'down']) }),
          amount: Object.freeze({ type: 'integer' }),
        }),
        required: Object.freeze(['kind']),
      }),
    },
  }),
]);

export interface BrowserTaskMessages {
  role: string;
  content: string;
  reasoning_content?: string;
  tool_calls?: Array<Record<string, unknown>>;
  tool_call_id?: string;
}

export interface BrowserTaskClientCall {
  messages: BrowserTaskMessages[];
  tools: readonly Record<string, unknown>[];
}

export interface BrowserTaskClient {
  call(request: BrowserTaskClientCall): Promise<unknown>;
  stats(): Record<string, unknown>;
}

export interface BrowserTaskExecutorSnapshot {
  readonly observation: BrowserObservation | null;
  readonly stats: {
    readonly actions: number;
    readonly observations: number;
    readonly failures: number;
    readonly secretsTyped: number;
    readonly healed: number;
  };
}

export interface BrowserTaskExecutor {
  handle(toolName: string, argsText: string): Promise<string>;
  snapshot(): BrowserTaskExecutorSnapshot;
  close?(): Promise<void>;
}

export interface BrowserTaskResultEntry {
  readonly id: string;
  readonly passed: boolean;
  readonly errorType: string | null;
  readonly failures: readonly string[];
  readonly steps: number;
  readonly toolCalls: number;
  readonly toolErrors: number;
  readonly actions: number;
  readonly observations: number;
  readonly healed: number;
  readonly secretsTyped: number;
}

export interface BrowserTasksArmReport {
  readonly schema: string;
  readonly status: 'completed' | 'budget-exhausted';
  readonly selected: number;
  readonly attempted: number;
  readonly passed: number;
  readonly failed: number;
  readonly notRun: number;
  readonly accuracy: number | null;
  readonly coverage: number;
  readonly steps: number;
  readonly toolCalls: number;
  readonly toolErrors: number;
  readonly results: readonly BrowserTaskResultEntry[];
  readonly failures: readonly BrowserTaskResultEntry[];
  readonly budgetError: string | null;
  readonly client: Record<string, unknown>;
}

function toolErrorText(content: string): string | null {
  if (!content.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  return isObject(parsed) && typeof parsed.error === 'string' ? parsed.error : null;
}

function callName(call: unknown): string {
  return isObject(call) && typeof call.name === 'string' ? call.name : '';
}

function callId(call: unknown, index: number): string {
  return isObject(call) && typeof call.id === 'string' && call.id !== ''
    ? call.id : `call_${index + 1}`;
}

function assistantMessage(
  calls: readonly unknown[],
  content: string | null,
  reasoningContent: string | null,
): BrowserTaskMessages {
  const out: BrowserTaskMessages = calls.length === 0
    ? { role: 'assistant', content: content ?? '' }
    : {
      role: 'assistant',
      content: content ?? '',
      tool_calls: calls.map((call, index) => ({
        id: callId(call, index),
        type: 'function',
        function: { name: callName(call), arguments: toolCallArgumentText(call) ?? '{}' },
      })),
    };
  if (reasoningContent !== null) out.reasoning_content = reasoningContent;
  return out;
}

function normalizeResponse(response: unknown): {
  calls: unknown[];
  content: string | null;
  reasoningContent: string | null;
} {
  const calls = isObject(response) && Array.isArray(response.calls) ? response.calls : [];
  const content = isObject(response) && typeof response.content === 'string' ? response.content : null;
  let reasoningContent: string | null = null;
  if (isObject(response)) {
    if (typeof response.reasoningContent === 'string') reasoningContent = response.reasoningContent;
    else if (typeof response.reasoning_content === 'string') reasoningContent = response.reasoning_content;
  }
  return { calls, content, reasoningContent };
}

function validateClient(value: unknown): BrowserTaskClient {
  if (!isObject(value) || typeof value.call !== 'function' || typeof value.stats !== 'function') {
    throw new TypeError('runBrowserTasksArm needs a client with call and stats');
  }
  return value as unknown as BrowserTaskClient;
}

function validateTasks(value: unknown): BrowserTask[] {
  if (value === undefined) return [...BROWSER_TASKS];
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError('runBrowserTasksArm tasks must be a non-empty array');
  }
  const tasks: BrowserTask[] = [];
  for (const entry of value) {
    if (!isObject(entry) || typeof entry.id !== 'string' || entry.id === ''
      || typeof entry.instruction !== 'string' || entry.instruction === ''
      || typeof entry.maxSteps !== 'number' || !Number.isInteger(entry.maxSteps) || entry.maxSteps < 1
      || !isObject(entry.check)) {
      throw new TypeError('each task needs id, instruction, maxSteps and check');
    }
    tasks.push(entry as unknown as BrowserTask);
  }
  return tasks;
}

function validateExecutorFactory(value: unknown): (task: BrowserTask) => Promise<BrowserTaskExecutor> {
  if (typeof value !== 'function') {
    throw new TypeError('runBrowserTasksArm needs a createExecutor function');
  }
  return value as (task: BrowserTask) => Promise<BrowserTaskExecutor>;
}

type TaskOutcome = BrowserTaskResultEntry;

async function runTask(
  task: BrowserTask,
  client: BrowserTaskClient,
  createExecutor: (task: BrowserTask) => Promise<BrowserTaskExecutor>,
): Promise<TaskOutcome> {
  const executor = await createExecutor(task);
  if (!isObject(executor) || typeof executor.handle !== 'function' || typeof executor.snapshot !== 'function') {
    throw new TypeError('createExecutor must resolve an executor with handle and snapshot');
  }
  const messages: BrowserTaskMessages[] = [
    { role: 'system', content: BROWSER_TASK_SYSTEM_PROMPT },
    { role: 'user', content: task.instruction },
  ];
  let steps = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let executed = 0;
  const settled = (passed: boolean, errorType: string | null, failures: string[]): TaskOutcome => {
    const snapshot = executor.snapshot();
    return {
      id: task.id,
      passed,
      errorType,
      failures: passed ? [] : failures,
      steps,
      toolCalls,
      toolErrors,
      actions: snapshot.stats.actions,
      observations: snapshot.stats.observations,
      healed: snapshot.stats.healed,
      secretsTyped: snapshot.stats.secretsTyped,
    };
  };
  try {
    for (;;) {
      const { calls, content, reasoningContent } = normalizeResponse(
        await client.call({ messages: messages.map((entry) => ({ ...entry })), tools: BROWSER_TASK_TOOLS }),
      );
      steps += 1;
      messages.push(assistantMessage(calls, content, reasoningContent));
      if (calls.length === 0) {
        const snapshot = executor.snapshot();
        const judged = judgeBrowserTask(task, {
          observation: snapshot.observation,
          secretsTyped: snapshot.stats.secretsTyped,
        });
        return settled(judged.passed, judged.passed ? null : 'task:check_failed', judged.failures);
      }
      toolCalls += calls.length;
      for (let at = 0; at < calls.length; at += 1) {
        const name = callName(calls[at]);
        const argsText = toolCallArgumentText(calls[at]) ?? '{}';
        const result = await executor.handle(name, argsText);
        const errorText = toolErrorText(result);
        if (errorText !== null) toolErrors += 1;
        messages.push({ role: 'tool', tool_call_id: callId(calls[at], at), content: result });
      }
      executed += 1;
      if (executed > task.maxSteps) {
        return settled(false, 'agentic:step_limit', [`model was forced to quit after ${task.maxSteps} steps`]);
      }
    }
  } finally {
    if (typeof executor.close === 'function') await executor.close();
  }
}

function budgetExhausted(error: unknown): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    && error.code === API_SKILL_ERRORS.BUDGET;
}

/**
 * Run the closed browser-task set through an injected client and executor
 * factory. Budget exhaustion stops the arm and leaves the remaining tasks
 * not-run; other per-task errors become failed results without aborting.
 */
export async function runBrowserTasksArm(options: unknown): Promise<BrowserTasksArmReport> {
  if (!isObject(options)) throw new TypeError('runBrowserTasksArm needs an options object');
  const client = validateClient(options.client);
  const createExecutor = validateExecutorFactory(options.createExecutor);
  const tasks = validateTasks(options.tasks);
  let maxStepsCap = Number.POSITIVE_INFINITY;
  if (options.maxSteps !== undefined) {
    const value = options.maxSteps;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw new TypeError('maxSteps must be a positive integer');
    }
    maxStepsCap = value;
  }
  const planned = tasks.map((task) => ({
    ...task,
    maxSteps: Math.min(task.maxSteps, maxStepsCap),
  }));

  let status: 'completed' | 'budget-exhausted' = 'completed';
  let budgetError: string | null = null;
  let aborted = false;
  let attempted = 0;
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  let steps = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  const results: BrowserTaskResultEntry[] = [];
  const failures: BrowserTaskResultEntry[] = [];

  for (const task of planned) {
    if (aborted) {
      notRun += 1;
      continue;
    }
    let outcome: TaskOutcome;
    try {
      outcome = await runTask(task, client, createExecutor);
    } catch (error) {
      if (budgetExhausted(error)) {
        status = 'budget-exhausted';
        budgetError = (error as Error).message;
        aborted = true;
        notRun += 1;
        continue;
      }
      outcome = {
        id: task.id,
        passed: false,
        errorType: 'browser_task:request_error',
        failures: [error instanceof Error ? error.message : String(error)],
        steps: 0,
        toolCalls: 0,
        toolErrors: 0,
        actions: 0,
        observations: 0,
        healed: 0,
        secretsTyped: 0,
      };
    }
    attempted += 1;
    steps += outcome.steps;
    toolCalls += outcome.toolCalls;
    toolErrors += outcome.toolErrors;
    const entry: BrowserTaskResultEntry = {
      id: outcome.id,
      passed: outcome.passed,
      errorType: outcome.errorType,
      failures: outcome.failures,
      steps: outcome.steps,
      toolCalls: outcome.toolCalls,
      toolErrors: outcome.toolErrors,
      actions: outcome.actions,
      observations: outcome.observations,
      healed: outcome.healed,
      secretsTyped: outcome.secretsTyped,
    };
    results.push(entry);
    if (outcome.passed) passed += 1;
    else {
      failed += 1;
      failures.push(entry);
    }
  }

  return {
    schema: BROWSER_TASK_ARM_SCHEMA,
    status,
    selected: planned.length,
    attempted,
    passed,
    failed,
    notRun,
    accuracy: attempted === 0 ? null : passed / attempted,
    coverage: attempted / planned.length,
    steps,
    toolCalls,
    toolErrors,
    results,
    failures,
    budgetError,
    client: client.stats(),
  };
}

/** JSON payload returned to the model for one observation. */
export function browserObservationPayload(observation: BrowserObservation): string {
  return JSON.stringify({
    url: observation.url,
    title: observation.title,
    nodes: observation.nodes,
    text: observation.text,
    truncated: observation.truncated,
  });
}
