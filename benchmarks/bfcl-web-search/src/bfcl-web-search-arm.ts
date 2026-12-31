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

import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, toolCallArgumentText } = __skills;
import { agent as __agent } from '@agentix-e/operon-runtime';
const { BehaviorLog, createAgent, createFinalizePolicy, FINALIZE_ANSWER_GUIDANCE } = __agent;
type LoopState = __agent.LoopState;

import { decodeBfclModelStep, evaluateBfclAgentic, resultString, standardizeAgenticText } from '../../bfcl/dist/index.js';
import { createBfclEvidenceLedger } from './bfcl-web-search-ledger.js';

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export const BFCL_WEB_SEARCH_ARM_SCHEMA = 'operon.benchmark.bfcl-web-search-arm/v2';
export const BFCL_WEB_SEARCH_MAX_STEPS = 20;
export const BFCL_WEB_SEARCH_CATEGORIES = ['web_search_base', 'web_search_no_snippet'] as const;
export type BfclWebSearchCategory = typeof BFCL_WEB_SEARCH_CATEGORIES[number];

/** Diagnostic buckets for tool errors as seen by the arm (benchmark side). */
export const BFCL_WEB_SEARCH_TOOL_ERROR_KINDS = [
  'unavailable_tool', 'invalid_arguments', 'http_status', 'fetch_error', 'other',
] as const;
export type BfclWebSearchToolErrorKind = typeof BFCL_WEB_SEARCH_TOOL_ERROR_KINDS[number];

const MAX_ANSWER_PREVIEW_CHARS = 200;
const MAX_TOOL_ERROR_PREVIEW_CHARS = 200;
const MAX_TRACE_ENTRIES = 64;
const MAX_TRACE_ARG_CHARS = 120;

/**
 * Harness-side guidance used by the `fetch_discipline` ablation. It is a
 * system message appended after the upstream response-format prompt and is
 * never enabled by default because the arm mirrors the upstream protocol
 * unless an ablation explicitly turns it on.
 */
/**
 * Harness-side budget nudge for the `finalizeNudge` ablation: with two tool
 * rounds left the model is reminded to answer, so a run that would otherwise
 * hit the upstream step limit still produces a scored final answer. Sent as a
 * user message because some providers only accept system messages at the head.
 */
export const BFCL_WEB_SEARCH_FINALIZE_NUDGE_PROMPT = 'You have 2 tool rounds left. Give your final answer in the required '
  + "format now using the evidence you already have ({'answer': ..., 'context': ...}); only call another tool if one lookup "
  + 'is essential.';

export const BFCL_WEB_SEARCH_FETCH_DISCIPLINE_PROMPT = 'Tool guidance: when fetch_url_content returns an error for a URL '
  + '(for example HTTP 403 or 429), that site is blocking automated reads; do not retry the same URL or other pages on the '
  + 'same site. Prefer sources that load successfully, do not repeat an identical search_engine_query, and answer as soon '
  + 'as you have enough evidence.';

/**
 * Harness-side grounded-finalization protocol (`grounded_finalize` ablation):
 * one tool-free request is asked to write the final answer from the evidence
 * ledger of everything the item already retrieved. It never sees ground truth.
 */
export const BFCL_WEB_SEARCH_GROUNDED_FINALIZE_PROMPT = 'Before you finalize, check your answer against the evidence '
  + 'ledger below, which holds the most relevant excerpts from the search results and pages you retrieved for this '
  + 'question. Write the final answer now in the required format and follow these rules for the answer field: give only '
  + 'the direct value or the full name exactly as the evidence spells it; keep aliases, translations and explanations in '
  + 'the context field instead of parentheses inside the answer field; trust the cited evidence over prior knowledge; '
  + 'and if the evidence supports a reasonable answer, give that answer instead of "I do not know".';

/** Compose the grounded-finalization user message from a ledger and a draft. */
export function buildBfclGroundedFinalizeMessage(ledgerText: string, draft: string | null): string {
  const evidence = ledgerText === '' ? '(no evidence was collected)' : ledgerText;
  const answer = draft !== null && draft.trim() !== '' ? draft.trim() : '(no draft answer yet)';
  return `${BFCL_WEB_SEARCH_GROUNDED_FINALIZE_PROMPT}\n\nEVIDENCE LEDGER\n${evidence}\n\nDRAFT ANSWER\n${answer}`;
}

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
  call(request: {
    messages: BfclWebSearchMessage[];
    tools: Array<Record<string, unknown>>;
    toolChoice?: 'required';
  }): Promise<unknown>;
  stats(): Record<string, unknown>;
}

export interface BfclWebSearchToolExecutor {
  handle(callString: string): Promise<string | null>;
  stats?: () => Record<string, unknown>;
}

/** One tool call in a failure trace, with arguments truncated. */
export interface BfclWebSearchTraceEntry {
  /** One-based chat step whose assistant turn issued the call. */
  step: number;
  tool: string;
  args: string;
}

export type BfclWebSearchEndReason =
  | 'answer'
  | 'budget_finalize'
  | 'finalize_refused'
  | 'step_limit'
  | 'request_error';

export interface BfclWebSearchFailureEntry {
  id: string;
  errorType: string;
  /** How the item ended: a model answer, a budget-finalized answer or a hard limit. */
  endedBy: BfclWebSearchEndReason;
  errors: string[];
  /** Chat requests issued for the item, including the final answer turn. */
  steps: number;
  toolCalls: number;
  toolErrors: number;
  toolErrorKinds: Record<BfclWebSearchToolErrorKind, number>;
  /** Tool calls that repeat an identical (name, arguments) pair already seen on the item. */
  repeatCalls: number;
  /** First 200 characters of the scored final answer; null when none was scored. */
  answerPreview: string | null;
  /** First 200 characters of the last tool error the model received. */
  lastToolError: string | null;
  /** Tool calls in order, capped at 64 entries; null unless traceFailures is on. */
  trace: BfclWebSearchTraceEntry[] | null;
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
  toolErrors: number;
  toolErrorKinds: Record<BfclWebSearchToolErrorKind, number>;
  /** Whether failed items carry tool-call traces (ablation/diagnostic switch). */
  traceFailures: boolean;
  /** Whether the budget nudge was enabled for this arm (ablation switch). */
  finalizeNudge: boolean;
  /** Whether exhausted items received one tool-free final-answer request. */
  budgetFinalize: boolean;
  /** Whether the first request forced a tool call (`tool_choice: required`). */
  firstStepRequired: boolean;
  /** Whether the evidence-ledger finalization protocol was enabled (ablation switch). */
  groundedFinalize: boolean;
  /** Items that received the grounded tool-free finalization request. */
  verified: number;
  /** Items whose final answer came from the budget-finalization request. */
  finalized: number;
  /** Budget-finalization requests that returned no content. */
  finalizeRefused: number;
  /** Product loop package that interprets every round and enforces the step budget. */
  loop: 'operon-agent';
  failures: BfclWebSearchFailureEntry[];
  budgetError: string | null;
  client: Record<string, unknown>;
  executor: Record<string, unknown> | null;
}

export interface BfclWebSearchAnswerCheck {
  valid: boolean;
  errorType: string | null;
}

/**
 * Upstream `standardize_string`: drop ``,./-_*^()`, lowercase, unify quotes.
 * Delegates to the benchmark-side BFCL fixture parity implementation so the
 * arm and the evaluator share one Unicode word-boundary checker.
 */
export function standardizeAgenticAnswer(input: string): string {
  return standardizeAgenticText(input);
}

/**
 * Upstream `agentic_checker`: a response is valid when any possible answer is
 * found as a word in the standardized response. The Unicode word-boundary
 * scan lives in `evaluateBfclAgentic` and is reused here verbatim.
 */
export function checkAgenticAnswer(modelResponse: unknown, possibleAnswers: readonly string[]): BfclWebSearchAnswerCheck {
  const evaluation = evaluateBfclAgentic({ modelResponse, possibleAnswers: [...possibleAnswers] });
  return { valid: evaluation.valid, errorType: evaluation.errorType };
}

function emptyToolErrorKinds(): Record<BfclWebSearchToolErrorKind, number> {
  return { unavailable_tool: 0, invalid_arguments: 0, http_status: 0, fetch_error: 0, other: 0 };
}

function preview(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

/**
 * Bucket one tool error message returned to the model. The executor also keeps
 * its own structured `errorKinds`; this arm-level bucketing works for any
 * injected executor because it relies only on the BFCL error text shapes.
 */
export function classifyToolError(message: string): BfclWebSearchToolErrorKind {
  if (message.startsWith('Tool ') && message.endsWith(' is not available')) return 'unavailable_tool';
  if (message === 'invalid search_engine_query arguments' || message.startsWith('Invalid URL or mode')) {
    return 'invalid_arguments';
  }
  if (message.startsWith('An error occurred while fetching ')) {
    return /: HTTP status \d+$/.test(message) ? 'http_status' : 'fetch_error';
  }
  return 'other';
}

/** Extract the error text of a BFCL tool result shaped `{"error": "..."}`. */
function toolErrorText(result: string): string | null {
  if (!result.startsWith('{')) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(result) as Record<string, unknown>;
  } catch {
    return null;
  }
  return typeof parsed.error === 'string' ? parsed.error : null;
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
  if (options.fetchDiscipline !== undefined && typeof options.fetchDiscipline !== 'boolean') {
    throw new TypeError('fetchDiscipline must be a boolean');
  }
  const fetchDiscipline = options.fetchDiscipline === true;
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
    const head: BfclWebSearchMessage[] = [{ role: 'system', content: BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT }];
    if (fetchDiscipline) head.push({ role: 'system', content: BFCL_WEB_SEARCH_FETCH_DISCIPLINE_PROMPT });
    items.push({
      id: itemId,
      showSnippet,
      question: [...head, ...turn],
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
  if (value.stats !== undefined && typeof value.stats !== 'function') {
    throw new TypeError('tool executor stats must be a function');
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
  toolErrors: number;
  toolErrorKinds: Record<BfclWebSearchToolErrorKind, number>;
  repeatCalls: number;
  answerPreview: string | null;
  lastToolError: string | null;
  trace: BfclWebSearchTraceEntry[] | null;
  endedBy: BfclWebSearchEndReason;
  /** Whether the item received the grounded tool-free finalization request. */
  verified: boolean;
}

interface RunItemOptions {
  maxSteps: number;
  traceFailures: boolean;
  finalizeNudge: boolean;
  budgetFinalize: boolean;
  firstStepRequired: boolean;
  groundedFinalize: boolean;
}

/**
 * The BFCL web_search protocol has no workflow engine and no shell commands:
 * tool calls are executed by the injected BFCL executor. These ports satisfy
 * the product agent's required-port contract without pretending that a
 * command ran. The sandbox port refuses explicitly so a protocol drift that
 * starts asking for command execution surfaces instead of silently passing.
 */
export function createBfclWebSearchPorts(runId: string) {
  const workflow = {
    start: async () => Object.freeze({ runId, position: 0, digest: 'GENESIS' }),
    inspect: async () => Object.freeze({ runId, state: 'running' }),
  };
  const sandbox = {
    run: async (): Promise<never> => {
      throw new Error('sandbox command execution is not part of the BFCL web_search protocol');
    },
  };
  return Object.freeze({ workflow, sandbox });
}

async function runItem(
  item: BfclWebSearchItem,
  client: BfclWebSearchClient,
  executor: BfclWebSearchToolExecutor,
  options: RunItemOptions,
): Promise<ItemOutcome> {
  const { maxSteps, traceFailures, finalizeNudge, budgetFinalize, firstStepRequired, groundedFinalize } = options;
  const messages: BfclWebSearchMessage[] = item.question.map((entry) => ({ ...entry }));
  const questionText = [...item.question].reverse().find((entry) => entry.role === 'user')?.content ?? '';
  const ledger = groundedFinalize ? createBfclEvidenceLedger({ question: questionText }) : null;
  let verified = false;
  let steps = 0;
  let toolCalls = 0;
  let executed = 0;
  let toolErrors = 0;
  const toolErrorKinds = emptyToolErrorKinds();
  let lastToolError: string | null = null;
  const seenCalls = new Set<string>();
  let repeatCalls = 0;
  const trace: BfclWebSearchTraceEntry[] = [];
  const recordToolError = (message: string): void => {
    toolErrors += 1;
    toolErrorKinds[classifyToolError(message)] += 1;
    lastToolError = preview(message, MAX_TOOL_ERROR_PREVIEW_CHARS);
  };
  // Every tool round is interpreted by the product agent loop and gated by
  // the product budget gate; the arm only owns the chat protocol and the
  // injected tool executor. The behaviour history is append-only evidence.
  const ports = createBfclWebSearchPorts(item.id);
  const history = new BehaviorLog();
  const agent = createAgent({ workflow: ports.workflow, sandbox: ports.sandbox, history });
  let loopState: LoopState = { pc: 0, values: {}, effects: [], steps: 0, toolCalls: 0, done: false };
  const finalizePolicy = budgetFinalize ? createFinalizePolicy({ maxSteps, reserveSteps: 0 }) : null;
  const nudgeAt = maxSteps - 2;
  let nudged = false;
  const finishWithAnswer = (
    content: string,
    endedBy: BfclWebSearchEndReason,
  ): ItemOutcome => {
    const finalStep = agent.interpretStep(
      loopState, { kind: 'emit', event: 'final_answer', args: { answer: content } }, null,
    );
    if (finalStep.fault === null) loopState = finalStep.state;
    history.append({
      runId: item.id, generation: 1, parentLsn: history.head().digest,
      kind: 'step', taskPath: item.id, outcome: 'final_answer', tick: steps, actor: 'bfcl-web-search-arm',
    });
    const check = checkAgenticAnswer(content, item.groundTruth);
    return {
      valid: check.valid,
      errorType: check.errorType,
      errors: check.valid ? [] : ['None of the expected answers were found in the model response.'],
      steps,
      toolCalls,
      toolErrors,
      toolErrorKinds,
      repeatCalls,
      answerPreview: preview(content, MAX_ANSWER_PREVIEW_CHARS),
      lastToolError,
      trace: traceFailures ? trace : null,
      endedBy,
      verified,
    };
  };
  const makeAssistant = (calls: readonly unknown[], content: string | null, reasoning: string | null) => (
    assistantMessage(calls, content, reasoning)
  );
  for (;;) {
    if (finalizePolicy !== null && finalizePolicy.shouldFinalize(executed)) {
      messages.push({
        role: 'user',
        content: ledger === null
          ? FINALIZE_ANSWER_GUIDANCE
          : buildBfclGroundedFinalizeMessage(ledger.render(), null),
      });
      if (ledger !== null) verified = true;
      const finalResponse = normalizeResponse(await client.call({
        messages: messages.map((entry) => ({ ...entry })), tools: [],
      }));
      steps += 1;
      messages.push(makeAssistant(finalResponse.calls, finalResponse.content, finalResponse.reasoningContent));
      const finalContent = finalResponse.content ?? '';
      if (finalContent.trim() === '') {
        return {
          valid: false,
          errorType: 'agentic:finalize_refused',
          errors: ['budget finalization returned no final answer'],
          steps,
          toolCalls,
          toolErrors,
          toolErrorKinds,
          repeatCalls,
          answerPreview: null,
          lastToolError,
          trace: traceFailures ? trace : null,
          endedBy: 'finalize_refused',
          verified,
        };
      }
      return finishWithAnswer(finalContent, 'budget_finalize');
    }
    if (finalizeNudge && !nudged && nudgeAt >= 1 && executed === nudgeAt) {
      nudged = true;
      messages.push({ role: 'user', content: BFCL_WEB_SEARCH_FINALIZE_NUDGE_PROMPT });
    }
    const request: { messages: BfclWebSearchMessage[]; tools: Array<Record<string, unknown>>; toolChoice?: 'required' } = {
      messages: messages.map((entry) => ({ ...entry })), tools: item.functions,
    };
    if (firstStepRequired && steps === 0) request.toolChoice = 'required';
    const { calls, content, reasoningContent } = normalizeResponse(await client.call(request));
    steps += 1;
    messages.push(assistantMessage(calls, content, reasoningContent));
    if (calls.length === 0) {
      let finalContent = content ?? '';
      if (ledger !== null) {
        verified = true;
        const verify = normalizeResponse(await client.call({
          messages: [
            ...messages,
            { role: 'user', content: buildBfclGroundedFinalizeMessage(ledger.render(), content) },
          ],
          tools: [],
        }));
        steps += 1;
        if (verify.content !== null && verify.content.trim() !== '') finalContent = verify.content;
      }
      return finishWithAnswer(finalContent, 'answer');
    }
    const roundTools = calls.map((call) => callName(call));
    const roundStep = {
      kind: 'do',
      steps: calls.map((call, at) => ({
        kind: 'call', tool: roundTools[at]!, args: { raw: toolCallArgumentText(call) ?? '{}' },
      })),
    };
    const interpreted = agent.interpretStep(loopState, roundStep, null);
    if (interpreted.fault === null) loopState = interpreted.state;
    toolCalls += calls.length;
    const callStrings = decodeCalls(calls);
    for (let at = 0; at < calls.length; at += 1) {
      const name = roundTools[at]!;
      const argText = toolCallArgumentText(calls[at]) ?? '{}';
      const callKey = `${name}\u0000${argText}`;
      if (seenCalls.has(callKey)) repeatCalls += 1;
      else seenCalls.add(callKey);
      if (traceFailures && trace.length < MAX_TRACE_ENTRIES) {
        trace.push({ step: steps, tool: name, args: preview(argText, MAX_TRACE_ARG_CHARS) });
      }
      const result = await executor.handle(callStrings[at]!);
      let contentText: string;
      if (result === null) {
        const missing = `Tool ${name} is not available`;
        recordToolError(missing);
        contentText = resultString({ error: missing });
      } else {
        const errorText = toolErrorText(result);
        if (errorText !== null) recordToolError(errorText);
        else ledger?.observe(name, argText, result);
        contentText = result;
      }
      messages.push({
        role: 'tool',
        tool_call_id: callId(calls[at], at),
        content: contentText,
      });
    }
    executed += 1;
    const gates = agent.runGates({ state: loopState, effect: interpreted.effect, limits: { maxSteps } });
    history.append({
      runId: item.id, generation: 1, parentLsn: history.head().digest,
      kind: 'step', taskPath: item.id, tool: roundTools.join(','),
      outcome: gates.ok ? 'tool_round' : String(gates.first?.code),
      tick: executed, actor: 'bfcl-web-search-arm',
    });
    if (!gates.ok) {
      return {
        valid: false,
        errorType: 'agentic:step_limit',
        errors: [`model was forced to quit after ${maxSteps} steps`],
        steps,
        toolCalls,
        toolErrors,
        toolErrorKinds,
        repeatCalls,
        answerPreview: null,
        lastToolError,
        trace: traceFailures ? trace : null,
        endedBy: 'step_limit',
        verified,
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
  if (options.traceFailures !== undefined && typeof options.traceFailures !== 'boolean') {
    throw new TypeError('traceFailures must be a boolean');
  }
  const traceFailures = options.traceFailures === true;
  if (options.finalizeNudge !== undefined && typeof options.finalizeNudge !== 'boolean') {
    throw new TypeError('finalizeNudge must be a boolean');
  }
  const finalizeNudge = options.finalizeNudge === true;
  if (options.budgetFinalize !== undefined && typeof options.budgetFinalize !== 'boolean') {
    throw new TypeError('budgetFinalize must be a boolean');
  }
  const budgetFinalize = options.budgetFinalize === true;
  if (options.firstStepRequired !== undefined && typeof options.firstStepRequired !== 'boolean') {
    throw new TypeError('firstStepRequired must be a boolean');
  }
  const firstStepRequired = options.firstStepRequired === true;
  if (options.groundedFinalize !== undefined && typeof options.groundedFinalize !== 'boolean') {
    throw new TypeError('groundedFinalize must be a boolean');
  }
  const groundedFinalize = options.groundedFinalize === true;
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
  let toolErrors = 0;
  const toolErrorKinds = emptyToolErrorKinds();
  const failures: BfclWebSearchFailureEntry[] = [];
  let finalized = 0;
  let finalizeRefused = 0;
  let verifiedCount = 0;

  for (const item of items) {
    if (aborted) {
      notRun += 1;
      continue;
    }
    let outcome: ItemOutcome;
    try {
      outcome = await runItem(item, client, executor, {
        maxSteps, traceFailures, finalizeNudge, budgetFinalize, firstStepRequired, groundedFinalize,
      });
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
        toolErrors: 0,
        toolErrorKinds: emptyToolErrorKinds(),
        repeatCalls: 0,
        answerPreview: null,
        lastToolError: null,
        trace: null,
        endedBy: 'request_error',
        verified: false,
      };
    }
    attempted += 1;
    steps += outcome.steps;
    toolCalls += outcome.toolCalls;
    toolErrors += outcome.toolErrors;
    for (const kind of BFCL_WEB_SEARCH_TOOL_ERROR_KINDS) {
      toolErrorKinds[kind] += outcome.toolErrorKinds[kind];
    }
    if (outcome.endedBy === 'budget_finalize') finalized += 1;
    if (outcome.endedBy === 'finalize_refused') finalizeRefused += 1;
    if (outcome.verified) verifiedCount += 1;
    if (outcome.valid) {
      passed += 1;
    } else {
      failed += 1;
      failures.push({
        id: item.id,
        errorType: String(outcome.errorType),
        endedBy: outcome.endedBy,
        errors: outcome.errors,
        steps: outcome.steps,
        toolCalls: outcome.toolCalls,
        toolErrors: outcome.toolErrors,
        toolErrorKinds: outcome.toolErrorKinds,
        repeatCalls: outcome.repeatCalls,
        answerPreview: outcome.answerPreview,
        lastToolError: outcome.lastToolError,
        trace: outcome.trace,
      });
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
    toolErrors,
    toolErrorKinds,
    traceFailures,
    finalizeNudge,
    budgetFinalize,
    firstStepRequired,
    groundedFinalize,
    verified: verifiedCount,
    finalized,
    finalizeRefused,
    loop: 'operon-agent',
    failures,
    budgetError,
    client: client.stats(),
    executor: executor.stats === undefined ? null : executor.stats(),
  };
}
