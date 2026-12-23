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

import { API_SKILL_ERRORS, deepFreeze, inputError, isObject } from './internal.js';
import { createHash } from 'node:crypto';
import { BFCL_CATEGORIES, evaluateBfclResponse } from './bfcl.js';
import { TOOL_CHOICES } from './toolcall.js';
import type {
  BfclArmReport, BfclCategory, BfclCategoryRunStats, BfclRunItem, ToolCallMessage,
  ToolCallStats,
} from '../types.js';

export const BFCL_RUN_SCHEMA = 'operon.apiskill.bfcl-run/v1';
// Measured tool-discipline prompt: opt-in guidance for hosts and harnesses
// that need a conservative no-call policy on irrelevant requests. Pass it as
// `systemPrompt`; a null system prompt keeps the official no-message protocol.
export const BFCL_TOOL_DISCIPLINE_PROMPT = 'You are a precise function-calling assistant. Call a tool only when the user request requires it and an available tool can fulfil it. If no tool is needed or no available tool can satisfy the request, respond without calling any tool.';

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

function validateOptions(options: Record<string, unknown>): BfclRunConfig {
  const rawClient = options.client;
  if (!isToolCallClient(rawClient)) {
    throw inputError('runBfclArm needs a tool-call client with call and stats');
  }
  const rawCategories = options.categories === undefined ? null : options.categories;
  const categories = rawCategories === null ? null : validateCategories(rawCategories);
  const rawLimitPerCategory = options.limitPerCategory === undefined ? null : options.limitPerCategory;
  let limitPerCategory: number | null = null;
  if (rawLimitPerCategory !== null) {
    if (typeof rawLimitPerCategory !== 'number' || !Number.isInteger(rawLimitPerCategory)
      || rawLimitPerCategory < 1) {
      throw inputError('limitPerCategory must be a positive integer');
    }
    limitPerCategory = rawLimitPerCategory;
  }
  const rawSystemPrompt = options.systemPrompt === undefined ? null : options.systemPrompt;
  let systemPrompt: string | null = null;
  if (rawSystemPrompt !== null) {
    if (typeof rawSystemPrompt !== 'string' || rawSystemPrompt === '') {
      throw inputError('systemPrompt must be a non-empty string');
    }
    systemPrompt = rawSystemPrompt;
  }
  const rawMaxTokens = options.maxTokens === undefined ? null : options.maxTokens;
  let maxTokens: number | null = null;
  if (rawMaxTokens !== null) {
    if (typeof rawMaxTokens !== 'number' || !Number.isInteger(rawMaxTokens) || rawMaxTokens < 1) {
      throw inputError('maxTokens must be a positive integer');
    }
    maxTokens = rawMaxTokens;
  }
  const rawTemperature = options.temperature === undefined ? null : options.temperature;
  let temperature: number | null = null;
  if (rawTemperature !== null) {
    if (typeof rawTemperature !== 'number' || !Number.isFinite(rawTemperature)
      || rawTemperature < 0 || rawTemperature > 2) {
      throw inputError('temperature must be a number in [0, 2]');
    }
    temperature = rawTemperature;
  }
  const rawToolChoice = options.toolChoice === undefined ? null : options.toolChoice;
  let toolChoice: ToolChoice | null = null;
  if (rawToolChoice !== null) {
    if (typeof rawToolChoice !== 'string' || !isToolChoice(rawToolChoice)) {
      throw inputError(`toolChoice must be one of ${TOOL_CHOICES.join(', ')}`);
    }
    toolChoice = rawToolChoice;
  }
  const rawConvertDots = options.convertDots === undefined ? true : options.convertDots;
  if (typeof rawConvertDots !== 'boolean') throw inputError('convertDots must be a boolean');
  return {
    client: rawClient,
    categories,
    limitPerCategory,
    systemPrompt,
    maxTokens,
    temperature,
    toolChoice,
    convertDots: rawConvertDots,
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
      const response: unknown = await config.client.call({ ...requestBase, messages, tools: item.functions });
      const calls: unknown[] = isObject(response) && Array.isArray(response.calls) ? response.calls : [];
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
    client: config.client.stats(),
  });
}
