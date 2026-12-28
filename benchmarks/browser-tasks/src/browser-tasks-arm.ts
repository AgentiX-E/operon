// Browser-task arm runner (benchmark side only).
//
// Drives the provider-agnostic native tool-call client through a closed-tool
// loop: the model sees two tools (`browser_observe`, `browser_act`), the
// executor maps them to the product runtime, and each task is judged on the
// final page observation (URL and rendered text) plus runtime counters, not on
// the model's own claim. The executor and client are injected, so this module
// holds no browser, no network and no credentials.

import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, toolCallArgumentText } = __skills;
import { browserScreenshotProblem } from '@agentix-e/operon-specs';
import type { BrowserObservation, BrowserScreenshot } from '@agentix-e/operon-specs';
import {
  BROWSER_TASKS,
  judgeBrowserTask,
  type BrowserTask,
} from './browser-tasks.js';

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export const BROWSER_TASK_ARM_SCHEMA = 'operon.benchmark.browser-tasks-arm/v3';
export const BROWSER_TASK_TOOL_OBSERVE = 'browser_observe';
export const BROWSER_TASK_TOOL_ACT = 'browser_act';

/**
 * How many screenshots stay as inline image parts in the chat history. The
 * provider request repeats the whole history on every call, so only the latest
 * screenshot is retained: older image parts are replaced by a short text
 * placeholder before each request. The value bounds image tokens per call to
 * one screenshot regardless of task length.
 */
export const BROWSER_TASK_MAX_RETAINED_IMAGES = 1;
export const BROWSER_TASK_OMITTED_IMAGE_TEXT = '[earlier screenshot omitted to bound context]';
export const BROWSER_TASK_SCREENSHOT_PROMPT_ADDENDUM = 'browser_act also accepts kind "screenshot" with no '
  + 'other fields to capture the current viewport; use it when the task needs information the text observation '
  + 'does not contain, such as a code drawn on a canvas; the image arrives in the next user message, only the '
  + 'most recent screenshot is kept in history and each screenshot costs one action.';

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

const BASE_ACT_KINDS: ReadonlyArray<string> = Object.freeze([
  'navigate', 'click', 'type', 'press', 'scroll', 'back', 'tab',
]);

export interface BrowserTaskSurfaceOptions {
  readonly screenshot?: boolean;
}

function surfaceScreenshot(options: unknown): boolean {
  if (options === undefined) return false;
  if (!isObject(options)) throw new TypeError('browser task surface options must be an object');
  const value = options.screenshot === undefined ? false : options.screenshot;
  if (typeof value !== 'boolean') throw new TypeError('screenshot must be a boolean');
  return value;
}

/** System prompt for a closed arm; `screenshot: true` adds the vision fallback. */
export function browserTaskPrompt(options?: BrowserTaskSurfaceOptions): string {
  return surfaceScreenshot(options)
    ? `${BROWSER_TASK_SYSTEM_PROMPT} ${BROWSER_TASK_SCREENSHOT_PROMPT_ADDENDUM}`
    : BROWSER_TASK_SYSTEM_PROMPT;
}

/**
 * Closed two-tool schema. `screenshot: true` adds the `screenshot` kind to
 * `browser_act`; the parameter set is otherwise identical, so the tools hash
 * pins exactly whether the vision fallback was exposed.
 */
export function browserTaskTools(options?: BrowserTaskSurfaceOptions): readonly Record<string, unknown>[] {
  const kinds = surfaceScreenshot(options) ? [...BASE_ACT_KINDS, 'screenshot'] : [...BASE_ACT_KINDS];
  return Object.freeze([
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
            kind: Object.freeze({ type: 'string', enum: Object.freeze(kinds) }),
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
}

export const BROWSER_TASK_TOOLS: readonly Record<string, unknown>[] = browserTaskTools();
export const BROWSER_TASK_SCREENSHOT_TOOLS: readonly Record<string, unknown>[] = browserTaskTools({ screenshot: true });
export const BROWSER_TASK_SCREENSHOT_PROMPT = browserTaskPrompt({ screenshot: true });

export interface BrowserTaskTextPart {
  readonly type: 'text';
  readonly text: string;
}

export interface BrowserTaskImagePart {
  readonly type: 'image_url';
  readonly image_url: { readonly url: string };
}

export type BrowserTaskContentPart = BrowserTaskTextPart | BrowserTaskImagePart;

export interface BrowserTaskMessages {
  role: string;
  content: string | readonly BrowserTaskContentPart[];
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

/**
 * Tool result returned to the model. `content` becomes the tool message text;
 * an optional validated product screenshot is attached in the next user
 * message so the image never enters the tool message or the trace text.
 */
export interface BrowserTaskToolOutput {
  readonly content: string;
  readonly image?: BrowserScreenshot | null;
}

export interface BrowserTaskExecutor {
  handle(toolName: string, argsText: string): Promise<string | BrowserTaskToolOutput>;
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
  readonly screenshots: number;
  readonly imagesSent: number;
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
  readonly screenshots: number;
  readonly imagesSent: number;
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

function normalizeToolOutput(raw: unknown, screenshot: boolean): { content: string; image: BrowserScreenshot | null } {
  if (typeof raw === 'string') return { content: raw, image: null };
  if (!isObject(raw) || typeof raw.content !== 'string') {
    throw new TypeError('executor result must be a string or an object with string content');
  }
  if (raw.image === undefined || raw.image === null) return { content: raw.content, image: null };
  if (!screenshot) {
    throw new TypeError('executor returned a screenshot image while screenshot mode is disabled');
  }
  const problem = browserScreenshotProblem(raw.image);
  if (problem !== null) throw new TypeError(`executor returned an invalid screenshot image: ${problem}`);
  return { content: raw.content, image: raw.image as unknown as BrowserScreenshot };
}

function countImages(messages: readonly BrowserTaskMessages[]): number {
  let count = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'image_url') count += 1;
    }
  }
  return count;
}

/**
 * Copy the history for one provider request. Only the most recent
 * `BROWSER_TASK_MAX_RETAINED_IMAGES` image parts are kept; any earlier image
 * part becomes a text placeholder, so repeated history replay cannot multiply
 * image tokens across calls.
 */
function prepareMessages(messages: readonly BrowserTaskMessages[]): BrowserTaskMessages[] {
  const total = countImages(messages);
  const keep = Math.max(0, total - BROWSER_TASK_MAX_RETAINED_IMAGES);
  let seen = 0;
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return { ...message };
    const content = message.content.map((part) => {
      if (part.type !== 'image_url') return { ...part };
      seen += 1;
      return seen <= keep
        ? { type: 'text' as const, text: BROWSER_TASK_OMITTED_IMAGE_TEXT }
        : { ...part, image_url: { ...part.image_url } };
    });
    return { ...message, content };
  });
}

function screenshotMessage(image: BrowserScreenshot): BrowserTaskMessages {
  return {
    role: 'user',
    content: [
      {
        type: 'text',
        text: `Screenshot of the current viewport (${image.mime}, ${image.width}x${image.height}, `
          + `${image.bytes} bytes). The previous tool result still describes the current page observation.`,
      },
      { type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.data}` } },
    ],
  };
}

async function runTask(
  task: BrowserTask,
  client: BrowserTaskClient,
  createExecutor: (task: BrowserTask) => Promise<BrowserTaskExecutor>,
  screenshot: boolean,
): Promise<TaskOutcome> {
  const executor = await createExecutor(task);
  if (!isObject(executor) || typeof executor.handle !== 'function' || typeof executor.snapshot !== 'function') {
    throw new TypeError('createExecutor must resolve an executor with handle and snapshot');
  }
  const prompt = browserTaskPrompt({ screenshot });
  const tools = screenshot ? BROWSER_TASK_SCREENSHOT_TOOLS : BROWSER_TASK_TOOLS;
  const messages: BrowserTaskMessages[] = [
    { role: 'system', content: prompt },
    { role: 'user', content: task.instruction },
  ];
  let steps = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let executed = 0;
  let screenshots = 0;
  let imagesSent = 0;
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
      screenshots,
      imagesSent,
    };
  };
  try {
    for (;;) {
      const outgoing = prepareMessages(messages);
      imagesSent += countImages(outgoing);
      const { calls, content, reasoningContent } = normalizeResponse(
        await client.call({ messages: outgoing, tools }),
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
        const output = normalizeToolOutput(await executor.handle(name, argsText), screenshot);
        const errorText = toolErrorText(output.content);
        if (errorText !== null) toolErrors += 1;
        messages.push({ role: 'tool', tool_call_id: callId(calls[at], at), content: output.content });
        if (output.image !== null) {
          screenshots += 1;
          messages.push(screenshotMessage(output.image));
        }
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
  const screenshot = options.screenshot === undefined ? false : options.screenshot;
  if (typeof screenshot !== 'boolean') throw new TypeError('screenshot must be a boolean');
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
  let screenshots = 0;
  let imagesSent = 0;
  const results: BrowserTaskResultEntry[] = [];
  const failures: BrowserTaskResultEntry[] = [];

  for (const task of planned) {
    if (aborted) {
      notRun += 1;
      continue;
    }
    let outcome: TaskOutcome;
    try {
      outcome = await runTask(task, client, createExecutor, screenshot);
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
        screenshots: 0,
        imagesSent: 0,
      };
    }
    attempted += 1;
    steps += outcome.steps;
    toolCalls += outcome.toolCalls;
    toolErrors += outcome.toolErrors;
    screenshots += outcome.screenshots;
    imagesSent += outcome.imagesSent;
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
      screenshots: outcome.screenshots,
      imagesSent: outcome.imagesSent,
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
    screenshots,
    imagesSent,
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
