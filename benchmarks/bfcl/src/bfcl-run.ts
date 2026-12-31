// BFCL arm runner for provider-agnostic native tool-call clients.
//
// `runBfclArm` drives any client exposing `call({ messages, tools })` and
// `stats()` over a selected set of official BFCL single-turn items, scores each
// reply with `evaluateBfclResponse` and aggregates passed / attempted counts,
// error types and attempts. Selection is deterministic (dataset order, optional
// category filter, optional per-category limit) so a capped run stays
// reproducible. Client budget exhaustion stops the arm and leaves the remaining
// items as not-run instead of spending beyond the configured request/token
// ceilings; per-item transport or schema failures are recorded as failed items
// and never abort the remaining run.

import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, TOOL_CHOICES } = __skills;
type ChatMessage = __skills.ChatMessage;
type ChatStats = __skills.ChatStats;
type ToolCallMessage = __skills.ToolCallMessage;
type ToolCallStats = __skills.ToolCallStats;
import { deepFreeze, inputError, isObject } from './support.js';
import { createHash } from 'node:crypto';
import { BFCL_CATEGORIES, evaluateBfclResponse } from './bfcl.js';
import { checkBfclCallSchema } from './bfcl-call-schema.js';
import { applyBfclLiteralArgs, BFCL_LITERAL_ARGS_MODES } from './bfcl-literal-args.js';
import type { BfclLiteralArgsMode } from './bfcl-literal-args.js';

import type {
  BfclArmReport, BfclCategory, BfclCategoryRunStats, BfclPromptArmReport, BfclPromptModeCall,
  BfclRunItem,
} from './types.js';

export const BFCL_RUN_SCHEMA = 'operon.apiskill.bfcl-run/v1';
// Measured tool-discipline prompt: opt-in guidance for hosts and harnesses
// that need a conservative no-call policy on irrelevant requests. Pass it as
// `systemPrompt`; a null system prompt keeps the official no-message protocol.
export const BFCL_TOOL_DISCIPLINE_PROMPT = 'You are a precise function-calling assistant. Call a tool only when the user request requires it and an available tool can fulfil it. If no tool is needed or no available tool can satisfy the request, respond without calling any tool.';

// Value-fidelity prompt preset (`@value_fidelity` ablation arm): the measured
// tool-discipline rule plus one clause for live categories where the remaining
// failures are dominated by string argument values (paraphrased, shortened or
// padded with extra words) rather than by call shape. It is never a default.
export const BFCL_VALUE_FIDELITY_PROMPT = `${BFCL_TOOL_DISCIPLINE_PROMPT} Copy string argument values from the user's message verbatim: keep quoted or explicitly provided text exactly as written, including punctuation, casing and numeric details such as postal codes, and for names, labels, categories, colors and sizes use the user's own words without adding descriptors, quantities or courtesy text.`;

// Tool-commitment prompt preset (`@tool_commitment` ablation arm): the live
// single-turn failures are dominated by abstentions, where the model answers
// a lookup from memory instead of calling an available search/query function.
// This preset asks for a call whenever any available function can plausibly
// serve the request and keeps a single no-call exception for clearly unrelated
// requests. It is an ablation preset and never a default.
export const BFCL_TOOL_COMMITMENT_PROMPT = 'You are a precise function-calling assistant. Whenever one of the available functions can plausibly answer the user request or carry out the action the user asked for — including factual lookups, searches, memories, arithmetic and data operations — call the most appropriate function instead of answering from memory. Call every function the request needs in the same response. Respond without calling a tool only when the request is clearly unrelated to every available function.';

// Stricter tool-discipline prompt for multi-turn function calling. It keeps
// the conservative no-call rule and adds the three turn-level rules the
// official miss_param / miss_func protocols rely on: ask instead of guessing a
// missing required parameter, use tools that appear later in the conversation,
// and keep calling tools within a turn without repeating a finished call.
export const BFCL_TOOL_DISCIPLINE_STRICT_PROMPT = [
  'You are a precise function-calling assistant. Follow these rules on every turn:',
  '1. Call a tool only when the user request requires it and an available tool can fulfil it.',
  '2. Never guess a value for a required parameter that the user has not provided. If a required parameter is missing, ask the user for it without calling any tool.',
  '3. If no currently available tool can fulfil the request, say so without calling any tool. New tools can appear later in the conversation; when they do, use them to complete the pending request.',
  '4. Within a turn, keep calling tools until the request for that turn is fully carried out. Do not repeat a call that already succeeded. End the turn with a reply only when no further call is needed.',
].join(' ');

/**
 * Harness-side call-schema repair prompt (`schemaRepair` ablation): a
 * deterministic schema violation list is fed back once and the model re-issues
 * the call. It never contains ground truth or accepted answers.
 */
export const BFCL_SCHEMA_REPAIR_PROMPT = 'Your previous tool call did not match the available function definitions. '
  + 'Fix every problem listed below and call the tool again with corrected JSON arguments that use only the documented '
  + 'parameter names, types and allowed values. If no available function can satisfy the user request, respond without '
  + 'calling any tool. Respond with the corrected call only; do not repeat this instruction.';

/**
 * Abstention review turn (`abstentionReview` ablation): when a first response
 * carries no tool call, one follow-up user turn asks the model to check the
 * available functions again before it answers without a call. The model sees
 * the same tools and no ground truth; it either issues the call it withheld or
 * repeats its tool-free answer.
 */
export const BFCL_ABSTENTION_REVIEW_MESSAGE = 'Before you answer without a tool: check the available functions once more. If any function can answer this request or carry out the asked action, call it now with the correct arguments. If none of the available functions can serve the request, repeat your answer without calling any tool.';

/** Compose the repair user message from violations and the rejected calls. */
export function buildBfclSchemaRepairMessage(
  violations: readonly { readonly message: string }[],
  calls: unknown,
): string {
  const problems = violations.map((violation) => `- ${violation.message}`).join('\n');
  const previous = (Array.isArray(calls) ? calls : []).map((call) => (
    isObject(call) ? { name: call.name, arguments: call.arguments } : call
  ));
  const serialized = JSON.stringify(previous);
  const shown = serialized.length <= 1200 ? serialized : `${serialized.slice(0, 1200)}…`;
  return `${BFCL_SCHEMA_REPAIR_PROMPT}\n\nProblems:\n${problems}\n\nPrevious calls:\n${shown}`;
}

const SCORELESS_CATEGORIES = new Set(['irrelevance', 'live_relevance', 'live_irrelevance']);

type ToolChoice = 'auto' | 'none' | 'required';

interface BfclRunClient {
  call(request: BfclCallRequest): Promise<unknown>;
  stats(): ToolCallStats;
}

interface BfclCallRequest {
  messages: ToolCallMessage[];
  tools: Array<Record<string, unknown>>;
  maxTokens?: number;
  temperature?: number;
  toolChoice?: ToolChoice;
}

interface BfclRunConfig {
  client: BfclRunClient;
  categories: BfclCategory[] | null;
  limitPerCategory: number | null;
  systemPrompt: string | null;
  maxTokens: number | null;
  temperature: number | null;
  toolChoice: ToolChoice | null;
  convertDots: boolean;
  schemaRepair: boolean;
  abstentionReview: boolean;
  literalArgs: BfclLiteralArgsMode;
}

interface BfclItemResult {
  valid: boolean;
  errorType: string | null;
  errors: readonly string[];
}

function isBfclCategory(value: string): value is BfclCategory {
  return BFCL_CATEGORIES.some((category) => category === value);
}

function isToolChoice(value: string): value is ToolChoice {
  return TOOL_CHOICES.some((choice) => choice === value);
}

function isToolCallClient(value: unknown): value is BfclRunClient {
  return isObject(value)
    && typeof value.call === 'function'
    && typeof value.stats === 'function';
}

function validateItems(items: unknown): BfclRunItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw inputError('runBfclArm needs a non-empty items array');
  }
  const seen = new Set<string>();
  const entries: unknown[] = items;
  return entries.map((item) => {
    if (!isObject(item)) throw inputError('BFCL item must be an object');
    const id = item.id;
    if (typeof id !== 'string' || id === '') throw inputError('BFCL item needs a non-empty id');
    if (seen.has(id)) throw inputError(`duplicate BFCL item id ${id}`);
    seen.add(id);
    const rawCategory = item.category;
    if (typeof rawCategory !== 'string' || !isBfclCategory(rawCategory)) {
      throw inputError(`unknown BFCL category ${String(item.category)}`);
    }
    const category = rawCategory;
    const rawMessages = item.messages;
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
      throw inputError('BFCL item messages must be non-empty { role, content } strings');
    }
    const messages: unknown[] = rawMessages;
    if (!messages.every((message: unknown) => isObject(message)
      && typeof message.role === 'string' && message.role !== ''
      && typeof message.content === 'string')) {
      throw inputError('BFCL item messages must be non-empty { role, content } strings');
    }
    const scoreless = SCORELESS_CATEGORIES.has(category);
    if (!Array.isArray(item.functions) || (!scoreless && item.functions.length === 0)) {
      throw inputError('BFCL item needs a functions array');
    }
    if (!scoreless && !(Array.isArray(item.groundTruth) && item.groundTruth.length > 0)) {
      throw inputError('BFCL item needs a non-empty groundTruth array');
    }
    return item as unknown as BfclRunItem;
  });
}

function validateCategories(raw: unknown): BfclCategory[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw inputError('categories must be a non-empty array');
  }
  const entries: unknown[] = raw;
  const categories: BfclCategory[] = [];
  for (const category of entries) {
    if (typeof category !== 'string' || !isBfclCategory(category)) {
      throw inputError(`unknown BFCL category ${String(category)}`);
    }
    categories.push(category);
  }
  return categories;
}

function validateLimitPerCategory(raw: unknown): number | null {
  if (raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw inputError('limitPerCategory must be a positive integer');
  }
  return raw;
}

function validateSystemPrompt(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || raw === '') {
    throw inputError('systemPrompt must be a non-empty string');
  }
  return raw;
}

function validateMaxTokens(raw: unknown): number | null {
  if (raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw inputError('maxTokens must be a positive integer');
  }
  return raw;
}

function validateTemperature(raw: unknown): number | null {
  if (raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 2) {
    throw inputError('temperature must be a number in [0, 2]');
  }
  return raw;
}

function validateConvertDots(raw: unknown): boolean {
  const value = raw === undefined ? true : raw;
  if (typeof value !== 'boolean') throw inputError('convertDots must be a boolean');
  return value;
}

function validateSelection(options: Record<string, unknown>): {
  categories: BfclCategory[] | null;
  limitPerCategory: number | null;
  systemPrompt: string | null;
  maxTokens: number | null;
  temperature: number | null;
  convertDots: boolean;
} {
  const rawCategories = options.categories === undefined ? null : options.categories;
  return {
    categories: rawCategories === null ? null : validateCategories(rawCategories),
    limitPerCategory: validateLimitPerCategory(options.limitPerCategory),
    systemPrompt: validateSystemPrompt(options.systemPrompt),
    maxTokens: validateMaxTokens(options.maxTokens),
    temperature: validateTemperature(options.temperature),
    convertDots: validateConvertDots(options.convertDots),
  };
}

function validateOptions(options: Record<string, unknown>): BfclRunConfig {
  const rawClient = options.client;
  if (!isToolCallClient(rawClient)) {
    throw inputError('runBfclArm needs a tool-call client with call and stats');
  }
  const rawToolChoice = options.toolChoice === undefined ? null : options.toolChoice;
  let toolChoice: ToolChoice | null = null;
  if (rawToolChoice !== null) {
    if (typeof rawToolChoice !== 'string' || !isToolChoice(rawToolChoice)) {
      throw inputError(`toolChoice must be one of ${TOOL_CHOICES.join(', ')}`);
    }
    toolChoice = rawToolChoice;
  }
  const rawRepair = options.schemaRepair === undefined ? false : options.schemaRepair;
  if (typeof rawRepair !== 'boolean') {
    throw inputError('schemaRepair must be a boolean');
  }
  const rawReview = options.abstentionReview === undefined ? false : options.abstentionReview;
  if (typeof rawReview !== 'boolean') {
    throw inputError('abstentionReview must be a boolean');
  }
  const rawLiteralArgs = options.literalArgs === undefined ? 'off' : options.literalArgs;
  if (typeof rawLiteralArgs !== 'string' || !BFCL_LITERAL_ARGS_MODES.some((mode) => mode === rawLiteralArgs)) {
    throw inputError(`literalArgs must be one of ${BFCL_LITERAL_ARGS_MODES.join(', ')}`);
  }
  const literalArgs = rawLiteralArgs as BfclLiteralArgsMode;
  return {
    client: rawClient, toolChoice, schemaRepair: rawRepair, abstentionReview: rawReview, literalArgs,
    ...validateSelection(options),
  };
}

function selectItems(
  items: BfclRunItem[],
  categories: readonly BfclCategory[] | null,
  limitPerCategory: number | null,
): BfclRunItem[] {
  const counts = new Map<BfclCategory, number>();
  const selected: BfclRunItem[] = [];
  for (const item of items) {
    if (categories !== null && !categories.includes(item.category)) continue;
    const count = counts.get(item.category) ?? 0;
    if (limitPerCategory !== null && count >= limitPerCategory) continue;
    counts.set(item.category, count + 1);
    selected.push(item);
  }
  return selected;
}

function failureResult(error: unknown): BfclItemResult {
  const errorType = error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code : 'tool_call:request_error';
  return {
    valid: false,
    errorType,
    errors: [error instanceof Error ? error.message : String(error)],
  };
}

/**
 * Run one provider-agnostic BFCL arm.
 *
 * `options.client` must expose `call(request)` and `stats()`. `options.items`
 * are `{ id, category, messages, functions, groundTruth? }` entries.
 * `categories` filters by BFCL category, `limitPerCategory` takes the first N
 * items per category in input order. Returns a frozen report:
 * `{ schema, status, selected, attempted, passed, failed, notRun, accuracy,
 * coverage, categories, failures, budgetError, systemPromptHash, toolChoice,
 * client }`, where `status` is `completed` or `budget-exhausted`,
 * `systemPromptHash` is the SHA-256 of the prepended system prompt (or null
 * when none was sent), `toolChoice` is the per-request override (or null when
 * the client default applied) and `client` is the final stats snapshot.
 */
export async function runBfclArm(options: unknown): Promise<BfclArmReport> {
  if (!isObject(options)) throw inputError('runBfclArm needs an options object');
  const config = validateOptions(options);
  const items = validateItems(options.items);
  const selected = selectItems(items, config.categories, config.limitPerCategory);
  if (selected.length === 0) throw inputError('no BFCL items match the selected categories');

  const categories = BFCL_CATEGORIES.filter((category) => selected.some((item) => item.category === category));
  const stats: Record<string, BfclCategoryRunStats> = {};
  for (const category of categories) {
    stats[category] = {
      total: 0, attempted: 0, passed: 0, failed: 0, notRun: 0, accuracy: null, errorsByType: {},
    };
  }
  for (const item of selected) stats[item.category]!.total += 1;

  const requestBase: { maxTokens?: number; temperature?: number; toolChoice?: ToolChoice } = {};
  if (config.maxTokens !== null) requestBase.maxTokens = config.maxTokens;
  if (config.temperature !== null) requestBase.temperature = config.temperature;
  if (config.toolChoice !== null) requestBase.toolChoice = config.toolChoice;

  let status: 'completed' | 'budget-exhausted' = 'completed';
  let budgetError: string | null = null;
  let aborted = false;
  let attempted = 0;
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  let repaired = 0;
  let reviewed = 0;
  const failures: BfclArmReport['failures'] = [];

  for (const item of selected) {
    const entry = stats[item.category]!;
    if (aborted) {
      notRun += 1;
      entry.notRun += 1;
      continue;
    }
    const messages: ToolCallMessage[] = config.systemPrompt === null
      ? item.messages
      : [{ role: 'system', content: config.systemPrompt }, ...item.messages];
    let result: BfclItemResult;
    try {
      const tools = applyBfclLiteralArgs(item.functions, item.category, config.literalArgs) as Array<Record<string, unknown>>;
      const response: unknown = await config.client.call({ ...requestBase, messages, tools });
      let calls: unknown[] = isObject(response) && Array.isArray(response.calls) ? response.calls : [];
      if (config.abstentionReview && calls.length === 0) {
        reviewed += 1;
        const reviewResponse: unknown = await config.client.call({
          ...requestBase,
          messages: [...messages, { role: 'user', content: BFCL_ABSTENTION_REVIEW_MESSAGE }],
          tools,
        });
        calls = isObject(reviewResponse) && Array.isArray(reviewResponse.calls) ? reviewResponse.calls : [];
      }
      if (config.schemaRepair) {
        const violations = checkBfclCallSchema(calls, item.functions, { convertDots: config.convertDots });
        if (violations.length > 0) {
          repaired += 1;
          const repairMessages: ToolCallMessage[] = [
            ...messages,
            { role: 'user', content: buildBfclSchemaRepairMessage(violations, calls) },
          ];
          const repairedResponse: unknown = await config.client.call({
            ...requestBase, messages: repairMessages, tools,
          });
          calls = isObject(repairedResponse) && Array.isArray(repairedResponse.calls)
            ? repairedResponse.calls : [];
        }
      }
      result = evaluateBfclResponse({
        category: item.category,
        functions: item.functions,
        calls,
        answers: item.groundTruth,
        options: { convertDots: config.convertDots },
      });
    } catch (error) {
      if (error instanceof Error && 'code' in error && typeof error.code === 'string'
        && error.code === API_SKILL_ERRORS.BUDGET) {
        status = 'budget-exhausted';
        budgetError = error.message;
        aborted = true;
        notRun += 1;
        entry.notRun += 1;
        continue;
      }
      result = failureResult(error);
    }
    attempted += 1;
    entry.attempted += 1;
    if (result.valid) {
      passed += 1;
      entry.passed += 1;
    } else {
      failed += 1;
      entry.failed += 1;
      const errorType = result.errorType!;
      entry.errorsByType[errorType] = (entry.errorsByType[errorType] ?? 0) + 1;
      failures.push({ id: item.id, category: item.category, errorType, errors: result.errors });
    }
  }

  for (const category of categories) {
    const entry = stats[category]!;
    entry.accuracy = entry.attempted === 0 ? null : entry.passed / entry.attempted;
  }

  return deepFreeze({
    schema: BFCL_RUN_SCHEMA,
    status,
    selected: selected.length,
    attempted,
    passed,
    failed,
    notRun,
    accuracy: attempted === 0 ? null : passed / attempted,
    coverage: attempted / selected.length,
    categories: stats,
    failures,
    budgetError,
    systemPromptHash: config.systemPrompt === null
      ? null : createHash('sha256').update(config.systemPrompt, 'utf8').digest('hex'),
    toolChoice: config.toolChoice,
    schemaRepair: config.schemaRepair,
    repaired,
    abstentionReview: config.abstentionReview,
    reviewed,
    literalArgs: config.literalArgs,
    client: config.client.stats(),
  });
}

/** Schema for the prompt-mode (JSON text protocol) BFCL single-turn arm. */
export const BFCL_PROMPT_MODE_SCHEMA = 'operon.apiskill.bfcl-prompt-mode/v1';

// Protocol rendered in front of every prompt-mode request: function
// definitions travel as JSON in the system message and the model answers with
// one JSON array of calls, so any chat model without native tool calling can
// be evaluated with the same parity evaluator as the tool-call arm.
export const BFCL_PROMPT_MODE_PROTOCOL = 'Reply with one JSON array of call objects and nothing else. '
  + 'Each object is {"name": "<function name>", "arguments": {"<parameter>": <value>}}. '
  + 'Use function and parameter names from the definitions verbatim, omit parameters you were not given, '
  + 'and reply with [] when no call is appropriate.';

/** Render the prompt-mode system message: protocol, then the function definitions. */
export function renderBfclPromptModeSystem(functions: unknown, systemPrompt: unknown = null): string {
  if (!Array.isArray(functions)) throw inputError('renderBfclPromptModeSystem needs a functions array');
  if (systemPrompt !== null && typeof systemPrompt !== 'string') {
    throw inputError('renderBfclPromptModeSystem needs a string systemPrompt or null');
  }
  const body = `${BFCL_PROMPT_MODE_PROTOCOL}\n\nAvailable functions:\n${JSON.stringify(functions)}`;
  return systemPrompt === null ? body : `${systemPrompt}\n\n${body}`;
}

function malformedPromptCall(error: string): BfclPromptModeCall {
  return { name: '', arguments: {}, valid: false, error };
}

function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  const firstBreak = trimmed.indexOf('\n');
  if (firstBreak === -1) return trimmed;
  const body = trimmed.slice(firstBreak + 1);
  const closing = body.lastIndexOf('```');
  return closing === -1 ? body.trim() : body.slice(0, closing).trim();
}

/**
 * Parse a prompt-mode reply into the call records `evaluateBfclResponse`
 * accepts. A fenced JSON block, a reply wrapped in prose or a bare JSON array
 * all decode; anything else becomes one malformed record so the evaluator
 * reports its standard decoder error instead of throwing.
 */
export function parseBfclPromptModeCalls(raw: unknown): BfclPromptModeCall[] {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return [malformedPromptCall('Model reply is empty.')];
  }
  const text = stripJsonFence(raw);
  const start = text.indexOf('[');
  if (start === -1) return [malformedPromptCall('Model reply has no JSON call array.')];
  let parsed: unknown[];
  try {
    parsed = JSON.parse(text.slice(start)) as unknown[];
  } catch {
    const end = text.lastIndexOf(']');
    if (end <= start) return [malformedPromptCall('Model reply has no JSON call array.')];
    try {
      parsed = JSON.parse(text.slice(start, end + 1)) as unknown[];
    } catch {
      return [malformedPromptCall('Model reply is not valid JSON.')];
    }
  }
  const calls: BfclPromptModeCall[] = [];
  for (const entry of parsed) {
    if (isObject(entry) && typeof entry.name === 'string' && entry.name.trim() !== ''
      && isObject(entry.arguments)) {
      calls.push({ name: entry.name.trim(), arguments: entry.arguments, valid: true, error: null });
    } else {
      calls.push(malformedPromptCall('Each call needs a non-empty string name and an object arguments payload.'));
    }
  }
  return calls;
}

interface BfclChatClient {
  chat(messages: ChatMessage[], options?: { maxTokens?: number; temperature?: number }): Promise<unknown>;
  stats(): ChatStats;
}

function isBfclChatClient(value: unknown): value is BfclChatClient {
  return isObject(value) && typeof value.chat === 'function' && typeof value.stats === 'function';
}

/**
 * Run one BFCL single-turn arm through a chat client without native tool
 * calling. The system message is `renderBfclPromptModeSystem(functions,
 * systemPrompt)` and the model reply is parsed with `parseBfclPromptModeCalls`
 * before `evaluateBfclResponse`; budget exhaustion stops the arm exactly like
 * `runBfclArm`.
 */
export async function runBfclPromptArm(options: unknown): Promise<BfclPromptArmReport> {
  if (!isObject(options)) throw inputError('runBfclPromptArm needs an options object');
  const client = options.client;
  if (!isBfclChatClient(client)) {
    throw inputError('runBfclPromptArm needs a chat client with chat and stats');
  }
  const items = validateItems(options.items);
  const config = validateSelection(options);
  const selected = selectItems(items, config.categories, config.limitPerCategory);
  if (selected.length === 0) throw inputError('no BFCL items match the selected categories');

  const categories = BFCL_CATEGORIES.filter((category) => selected.some((item) => item.category === category));
  const stats: Record<string, BfclCategoryRunStats> = {};
  for (const category of categories) {
    stats[category] = {
      total: 0, attempted: 0, passed: 0, failed: 0, notRun: 0, accuracy: null, errorsByType: {},
    };
  }
  for (const item of selected) stats[item.category]!.total += 1;

  const requestBase: { maxTokens?: number; temperature?: number } = {};
  if (config.maxTokens !== null) requestBase.maxTokens = config.maxTokens;
  if (config.temperature !== null) requestBase.temperature = config.temperature;

  let status: 'completed' | 'budget-exhausted' = 'completed';
  let budgetError: string | null = null;
  let aborted = false;
  let attempted = 0;
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  const failures: BfclPromptArmReport['failures'] = [];

  for (const item of selected) {
    const entry = stats[item.category]!;
    if (aborted) {
      notRun += 1;
      entry.notRun += 1;
      continue;
    }
    const system = renderBfclPromptModeSystem(item.functions, config.systemPrompt);
    const messages: ChatMessage[] = [{ role: 'system', content: system }, ...item.messages];
    let result: BfclItemResult;
    try {
      const reply: unknown = await client.chat(messages, requestBase);
      const content = isObject(reply) ? reply.content : undefined;
      // Prompt-mode replies copy the declared dotted function names verbatim,
      // while the evaluator compares against the underscore form; normalize
      // the decoded names exactly like upstream `convert_dots`.
      const calls = parseBfclPromptModeCalls(content).map((call) => (
        config.convertDots && call.valid
          ? { ...call, name: call.name.replaceAll('.', '_') }
          : call));
      result = evaluateBfclResponse({
        category: item.category,
        functions: item.functions,
        calls,
        answers: item.groundTruth,
        options: { convertDots: config.convertDots },
      });
    } catch (error) {
      if (error instanceof Error && 'code' in error && typeof error.code === 'string'
        && error.code === API_SKILL_ERRORS.BUDGET) {
        status = 'budget-exhausted';
        budgetError = error.message;
        aborted = true;
        notRun += 1;
        entry.notRun += 1;
        continue;
      }
      result = failureResult(error);
    }
    attempted += 1;
    entry.attempted += 1;
    if (result.valid) {
      passed += 1;
      entry.passed += 1;
    } else {
      failed += 1;
      entry.failed += 1;
      const errorType = result.errorType!;
      entry.errorsByType[errorType] = (entry.errorsByType[errorType] ?? 0) + 1;
      failures.push({ id: item.id, category: item.category, errorType, errors: result.errors });
    }
  }

  for (const category of categories) {
    const entry = stats[category]!;
    entry.accuracy = entry.attempted === 0 ? null : entry.passed / entry.attempted;
  }

  return deepFreeze({
    schema: BFCL_PROMPT_MODE_SCHEMA,
    status,
    selected: selected.length,
    attempted,
    passed,
    failed,
    notRun,
    accuracy: attempted === 0 ? null : passed / attempted,
    coverage: attempted / selected.length,
    categories: stats,
    failures,
    budgetError,
    systemPromptHash: config.systemPrompt === null
      ? null : createHash('sha256').update(config.systemPrompt, 'utf8').digest('hex'),
    protocolHash: createHash('sha256').update(BFCL_PROMPT_MODE_PROTOCOL, 'utf8').digest('hex'),
    client: client.stats(),
  });
}
