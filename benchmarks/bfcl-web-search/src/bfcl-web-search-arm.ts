// BFCL v4 agentic `web_search` arm runner (benchmark side only).
//
// A faithful port of the pinned upstream inference/scoring path
// (`bfcl_eval` at commit 6ea5797): each entry carries the two `WebSearchAPI`
// tool documents, the agentic response-format system message is inserted at
// the head of the first turn, the model runs a native tool-call loop for at
// most `MAXIMUM_STEP_LIMIT = 20` executed steps, and the final non-tool-call
// assistant message is scored by `agentic_checker` (normalize both sides by
// lowercasing, dropping `,./-_*^()` and mapping `'` to `"`, then require a
// word-boundary match of any ground-truth answer).
//
// The tool executor is injected, so this module never talks to a search
// engine itself; the provider lives in `bfcl-web-search.ts` and is wired by
// the benchmark script. Nothing here is exported from any product package.

import { API_SKILL_ERRORS, decodeBfclModelStep, resultString, toolCallArgumentText } from '@agentix-e/operon-skills';

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export const BFCL_WEB_SEARCH_ARM_SCHEMA = 'operon.benchmark.bfcl-web-search-arm/v1';
export const BFCL_WEB_SEARCH_MAX_STEPS = 20;
export const BFCL_WEB_SEARCH_CATEGORIES = ['web_search_base', 'web_search_no_snippet'] as const;
export type BfclWebSearchCategory = typeof BFCL_WEB_SEARCH_CATEGORIES[number];

/** Upstream `ADDITIONAL_SYSTEM_PROMPT_FOR_AGENTIC_RESPONSE_FORMAT` verbatim. */
export const BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT = 'For your final answer to the user, you must respond in this format: '
  + "{'answer': A short and precise answer to the question, 'context': A brief explanation of how you arrived "
  + "at this answer or why it is correct}. If you do not know the answer, respond with {'answer': 'I do not know', "
  + "'context': 'I do not know'}. If you think the question cannot be properly answered, response with "
  + "{'answer': 'I cannot answer this question', 'context': A short reason explaining why this question cannot be answered}.\n";

export interface BfclWebSearchMessage {
  role: string;
  content: string;
  reasoning_content?: string;
  tool_calls?: Array<Record<string, unknown>>;
  tool_call_id?: string;
}

export interface BfclWebSearchItem {
  id: string;
  showSnippet: boolean;
  question: BfclWebSearchMessage[];
  functions: Array<Record<string, unknown>>;
  groundTruth: string[];
}

export interface BfclWebSearchClient {
  call(request: { messages: BfclWebSearchMessage[]; tools: Array<Record<string, unknown>> }): Promise<unknown>;
  stats(): Record<string, unknown>;
}

export interface BfclWebSearchToolExecutor {
  handle(callString: string): Promise<string | null>;
}

export interface BfclWebSearchFailureEntry {
  id: string;
  errorType: string;
  errors: string[];
}

export interface BfclWebSearchArmReport {
  schema: string;
  status: 'completed' | 'budget-exhausted';
  showSnippet: boolean;
  selected: number;
  attempted: number;
  passed: number;
  failed: number;
  notRun: number;
  accuracy: number | null;
  coverage: number;
  steps: number;
  toolCalls: number;
  failures: BfclWebSearchFailureEntry[];
  budgetError: string | null;
  client: Record<string, unknown>;
}

export interface BfclWebSearchAnswerCheck {
  valid: boolean;
  errorType: string | null;
}

/**
 * Upstream `standardize_string`: drop `,./-_*^()`, lowercase, unify quotes.
 */
export function standardizeAgenticAnswer(input: string): string {
  return input.replace(/[.,\/\-_*^()]/g, '').toLowerCase().replace(/'/g, '"');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Upstream `agentic_checker`: a response is valid when any possible answer is
 * found as a word in the standardized response.
 */
export function checkAgenticAnswer(modelResponse: unknown, possibleAnswers: readonly string[]): BfclWebSearchAnswerCheck {
  const raw = Array.isArray(modelResponse) ? modelResponse[0] : modelResponse;
  const text = typeof raw === 'string' ? raw : String(raw);
  const standardized = standardizeAgenticAnswer(text);
  for (const answer of possibleAnswers) {
    const expected = standardizeAgenticAnswer(answer);
    if (new RegExp(`\\b${escapeRegExp(expected)}\\b`).test(standardized)) {
      return { valid: true, errorType: null };
    }
  }
  return { valid: false, errorType: 'agentic:answer_not_found' };
}

function message(value: unknown, where: string): BfclWebSearchMessage {
  if (!isObject(value) || typeof value.role !== 'string' || typeof value.content !== 'string') {
    throw new TypeError(`${where} must be a message with string role and content`);
  }
  return { role: value.role, content: value.content };
}

/**
 * Build arm items from the pinned official rows, answer rows and tool docs.
 * Mirrors `process_web_search_test_case`, `process_agentic_test_case` and
 * `populate_initial_settings_for_web_search_test_cases`.
 */
export function buildBfclWebSearchItems(options: unknown): BfclWebSearchItem[] {
  if (!isObject(options)) throw new TypeError('buildBfclWebSearchItems needs an options object');
  const { rows, answers, functions, category } = options;
  if (typeof category !== 'string'
    || !BFCL_WEB_SEARCH_CATEGORIES.includes(category as BfclWebSearchCategory)) {
    throw new TypeError(`category must be one of ${BFCL_WEB_SEARCH_CATEGORIES.join(', ')}`);
  }
  if (!Array.isArray(rows) || !Array.isArray(answers)) {
    throw new TypeError('rows and answers must be arrays');
  }
  if (!Array.isArray(functions) || functions.length === 0
    || !functions.every((doc) => isObject(doc) && typeof doc.name === 'string')) {
    throw new TypeError('functions must be a non-empty array of tool documents');
  }
  const groundTruth = new Map<string, string[]>();
  for (const entry of answers) {
    if (!isObject(entry) || typeof entry.id !== 'string' || !Array.isArray(entry.ground_truth)
      || entry.ground_truth.length === 0 || !entry.ground_truth.every((value) => typeof value === 'string')) {
      throw new TypeError('each answer row needs a string id and a non-empty string ground_truth list');
    }
    groundTruth.set(entry.id, [...entry.ground_truth] as string[]);
  }
  const showSnippet = category !== 'web_search_no_snippet';
  const items: BfclWebSearchItem[] = [];
  for (const row of rows) {
    if (!isObject(row) || typeof row.id !== 'string' || !row.id.startsWith('web_search')) {
      throw new TypeError('each question row needs an id starting with web_search');
    }
    const turns = row.question;
    if (!Array.isArray(turns) || turns.length === 0 || !Array.isArray(turns[0])) {
      throw new TypeError(`${row.id}: question needs a turn list`);
    }
    const turn = (turns[0] as unknown[]).map((value, index) => message(value, `${row.id} message ${index}`));
    const itemId = row.id.split('web_search').join(category);
    const expected = groundTruth.get(row.id);
    if (expected === undefined) throw new TypeError(`${row.id}: no ground truth answer`);
    items.push({
      id: itemId,
      showSnippet,
      question: [{ role: 'system', content: BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT }, ...turn],
      functions: functions.map((doc) => ({ ...(doc as Record<string, unknown>) })),
      groundTruth: expected,
    });
  }
  return items;
}

interface NormalizedResponse {
  calls: unknown[];
  content: string | null;
  reasoningContent: string | null;
}

function normalizeResponse(response: unknown): NormalizedResponse {
  const calls = isObject(response) && Array.isArray(response.calls) ? response.calls : [];
  const content = isObject(response) && typeof response.content === 'string' ? response.content : null;
  let reasoningContent: string | null = null;
  if (isObject(response)) {
    if (typeof response.reasoningContent === 'string') reasoningContent = response.reasoningContent;
    else if (typeof response.reasoning_content === 'string') reasoningContent = response.reasoning_content;
  }
  return { calls, content, reasoningContent };
}

function callId(call: unknown, index: number): string {
  return isObject(call) && typeof call.id === 'string' && call.id !== ''
    ? call.id : `call_${index + 1}`;
}

function callName(call: unknown): string {
  return isObject(call) && typeof call.name === 'string' ? call.name : '';
}

function assistantMessage(
  calls: readonly unknown[],
  content: string | null,
  reasoningContent: string | null,
): BfclWebSearchMessage {
  const out: BfclWebSearchMessage = calls.length === 0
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

function decodeCalls(calls: readonly unknown[]): string[] {
  return decodeBfclModelStep(calls.map((call) => ({ [callName(call)]: toolCallArgumentText(call) ?? '{}' })));
}

function validateClient(value: unknown): BfclWebSearchClient {
  if (!isObject(value) || typeof value.call !== 'function' || typeof value.stats !== 'function') {
    throw new TypeError('runBfclWebSearchArm needs a client with call and stats');
  }
  return value as unknown as BfclWebSearchClient;
}

function validateExecutor(value: unknown): BfclWebSearchToolExecutor {
  if (!isObject(value) || typeof value.handle !== 'function') {
    throw new TypeError('runBfclWebSearchArm needs a tool executor with handle');
  }
  return value as unknown as BfclWebSearchToolExecutor;
}

function validateItems(value: unknown): BfclWebSearchItem[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError('runBfclWebSearchArm needs a non-empty items array');
  }
  const items: BfclWebSearchItem[] = [];
  for (const entry of value) {
    if (!isObject(entry) || typeof entry.id !== 'string' || entry.id === ''
      || typeof entry.showSnippet !== 'boolean' || !Array.isArray(entry.question)
      || !Array.isArray(entry.functions) || !Array.isArray(entry.groundTruth)
      || entry.groundTruth.length === 0) {
      throw new TypeError('each item needs id, showSnippet, question, functions and groundTruth');
    }
    items.push(entry as unknown as BfclWebSearchItem);
  }
  const showSnippet = items[0]!.showSnippet;
  if (!items.every((item) => item.showSnippet === showSnippet)) {
    throw new TypeError('all items in one arm run must share showSnippet');
  }
  return items;
}

interface ItemOutcome {
  valid: boolean;
  errorType: string | null;
  errors: string[];
  steps: number;
  toolCalls: number;
}

async function runItem(
  item: BfclWebSearchItem,
  client: BfclWebSearchClient,
  executor: BfclWebSearchToolExecutor,
  maxSteps: number,
): Promise<ItemOutcome> {
  const messages: BfclWebSearchMessage[] = item.question.map((entry) => ({ ...entry }));
  let steps = 0;
  let toolCalls = 0;
  let executed = 0;
  for (;;) {
    const { calls, content, reasoningContent } = normalizeResponse(
      await client.call({ messages: messages.map((entry) => ({ ...entry })), tools: item.functions }),
    );
    steps += 1;
    messages.push(assistantMessage(calls, content, reasoningContent));
    if (calls.length === 0) {
      const check = checkAgenticAnswer(content ?? '', item.groundTruth);
      return {
        valid: check.valid,
        errorType: check.errorType,
        errors: check.valid ? [] : ['None of the expected answers were found in the model response.'],
        steps,
        toolCalls,
      };
    }
    toolCalls += calls.length;
    const callStrings = decodeCalls(calls);
    for (let at = 0; at < calls.length; at += 1) {
      const result = await executor.handle(callStrings[at]!);
      messages.push({
        role: 'tool',
        tool_call_id: callId(calls[at], at),
        content: result === null
          ? resultString({ error: `Tool ${callName(calls[at])} is not available` })
          : result,
      });
    }
    executed += 1;
    if (executed > maxSteps) {
      return {
        valid: false,
        errorType: 'agentic:step_limit',
        errors: [`model was forced to quit after ${maxSteps} steps`],
        steps,
        toolCalls,
      };
    }
  }
}

function budgetExhausted(error: unknown): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    && error.code === API_SKILL_ERRORS.BUDGET;
}

/**
 * Run one BFCL v4 agentic `web_search` arm over already-selected items.
 *
 * Budget exhaustion stops the arm and leaves the remaining items not-run;
 * per-item transport failures become failed items without aborting the run.
 */
export async function runBfclWebSearchArm(options: unknown): Promise<BfclWebSearchArmReport> {
  if (!isObject(options)) throw new TypeError('runBfclWebSearchArm needs an options object');
  const client = validateClient(options.client);
  const executor = validateExecutor(options.executor);
  const items = validateItems(options.items);
  let maxSteps = BFCL_WEB_SEARCH_MAX_STEPS;
  if (options.maxSteps !== undefined) {
    const value = options.maxSteps;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw new TypeError('maxSteps must be a positive integer');
    }
    maxSteps = value;
  }
  const showSnippet = items[0]!.showSnippet;

  let status: 'completed' | 'budget-exhausted' = 'completed';
  let budgetError: string | null = null;
  let aborted = false;
  let attempted = 0;
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  let steps = 0;
  let toolCalls = 0;
  const failures: BfclWebSearchFailureEntry[] = [];

  for (const item of items) {
    if (aborted) {
      notRun += 1;
      continue;
    }
    let outcome: ItemOutcome;
    try {
      outcome = await runItem(item, client, executor, maxSteps);
    } catch (error) {
      if (budgetExhausted(error)) {
        status = 'budget-exhausted';
        budgetError = (error as Error).message;
        aborted = true;
        notRun += 1;
        continue;
      }
      outcome = {
        valid: false,
        errorType: 'tool_call:request_error',
        errors: [error instanceof Error ? error.message : String(error)],
        steps: 0,
        toolCalls: 0,
      };
    }
    attempted += 1;
    steps += outcome.steps;
    toolCalls += outcome.toolCalls;
    if (outcome.valid) {
      passed += 1;
    } else {
      failed += 1;
      failures.push({ id: item.id, errorType: String(outcome.errorType), errors: outcome.errors });
    }
  }

  return {
    schema: BFCL_WEB_SEARCH_ARM_SCHEMA,
    status,
    showSnippet,
    selected: items.length,
    attempted,
    passed,
    failed,
    notRun,
    accuracy: attempted === 0 ? null : passed / attempted,
    coverage: attempted / items.length,
    steps,
    toolCalls,
    failures,
    budgetError,
    client: client.stats(),
  };
}
