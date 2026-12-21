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

import { API_SKILL_ERRORS, deepFreeze, inputError, isObject } from './internal.mjs';
import { BFCL_CATEGORIES, evaluateBfclResponse } from './bfcl.mjs';
import { TOOL_CHOICES } from './toolcall.mjs';

export const BFCL_RUN_SCHEMA = 'operon.apiskill.bfcl-run/v1';

const SCORELESS_CATEGORIES = new Set(['irrelevance', 'live_relevance', 'live_irrelevance']);

function validateItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw inputError('runBfclArm needs a non-empty items array');
  }
  const seen = new Set();
  return items.map((item) => {
    if (!isObject(item)) throw inputError('BFCL item must be an object');
    if (typeof item.id !== 'string' || item.id === '') throw inputError('BFCL item needs a non-empty id');
    if (seen.has(item.id)) throw inputError(`duplicate BFCL item id ${item.id}`);
    seen.add(item.id);
    if (!BFCL_CATEGORIES.includes(item.category)) {
      throw inputError(`unknown BFCL category ${String(item.category)}`);
    }
    if (!Array.isArray(item.messages) || item.messages.length === 0
      || !item.messages.every((message) => isObject(message)
        && typeof message.role === 'string' && message.role !== ''
        && typeof message.content === 'string')) {
      throw inputError('BFCL item messages must be non-empty { role, content } strings');
    }
    const scoreless = SCORELESS_CATEGORIES.has(item.category);
    if (!Array.isArray(item.functions) || (!scoreless && item.functions.length === 0)) {
      throw inputError('BFCL item needs a functions array');
    }
    if (!scoreless && !(Array.isArray(item.groundTruth) && item.groundTruth.length > 0)) {
      throw inputError('BFCL item needs a non-empty groundTruth array');
    }
    return item;
  });
}

function validateOptions(options) {
  if (!isObject(options)) throw inputError('runBfclArm needs an options object');
  if (!isObject(options.client) || typeof options.client.call !== 'function'
    || typeof options.client.stats !== 'function') {
    throw inputError('runBfclArm needs a tool-call client with call and stats');
  }
  const categories = options.categories === undefined ? null : options.categories;
  if (categories !== null) {
    if (!Array.isArray(categories) || categories.length === 0) {
      throw inputError('categories must be a non-empty array');
    }
    for (const category of categories) {
      if (!BFCL_CATEGORIES.includes(category)) {
        throw inputError(`unknown BFCL category ${String(category)}`);
      }
    }
  }
  const limitPerCategory = options.limitPerCategory === undefined ? null : options.limitPerCategory;
  if (limitPerCategory !== null && (!Number.isInteger(limitPerCategory) || limitPerCategory < 1)) {
    throw inputError('limitPerCategory must be a positive integer');
  }
  const systemPrompt = options.systemPrompt === undefined ? null : options.systemPrompt;
  if (systemPrompt !== null && (typeof systemPrompt !== 'string' || systemPrompt === '')) {
    throw inputError('systemPrompt must be a non-empty string');
  }
  const maxTokens = options.maxTokens === undefined ? null : options.maxTokens;
  if (maxTokens !== null && (!Number.isInteger(maxTokens) || maxTokens < 1)) {
    throw inputError('maxTokens must be a positive integer');
  }
  const temperature = options.temperature === undefined ? null : options.temperature;
  if (temperature !== null && (typeof temperature !== 'number' || !Number.isFinite(temperature)
    || temperature < 0 || temperature > 2)) {
    throw inputError('temperature must be a number in [0, 2]');
  }
  const toolChoice = options.toolChoice === undefined ? null : options.toolChoice;
  if (toolChoice !== null && !TOOL_CHOICES.includes(toolChoice)) {
    throw inputError(`toolChoice must be one of ${TOOL_CHOICES.join(', ')}`);
  }
  const convertDots = options.convertDots === undefined ? true : options.convertDots;
  if (typeof convertDots !== 'boolean') throw inputError('convertDots must be a boolean');
  return {
    client: options.client,
    categories,
    limitPerCategory,
    systemPrompt,
    maxTokens,
    temperature,
    toolChoice,
    convertDots,
  };
}

function selectItems(items, categories, limitPerCategory) {
  const counts = new Map();
  const selected = [];
  for (const item of items) {
    if (categories !== null && !categories.includes(item.category)) continue;
    const count = counts.get(item.category) ?? 0;
    if (limitPerCategory !== null && count >= limitPerCategory) continue;
    counts.set(item.category, count + 1);
    selected.push(item);
  }
  return selected;
}

function failureResult(error) {
  return {
    valid: false,
    errorType: error instanceof Error && typeof error.code === 'string'
      ? error.code : 'tool_call:request_error',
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
 * coverage, categories, failures, budgetError, client }`, where `status` is
 * `completed` or `budget-exhausted` and `client` is the client's final stats
 * snapshot.
 */
export async function runBfclArm(options) {
  const config = validateOptions(options);
  const items = validateItems(options.items);
  const selected = selectItems(items, config.categories, config.limitPerCategory);
  if (selected.length === 0) throw inputError('no BFCL items match the selected categories');

  const categories = BFCL_CATEGORIES.filter((category) => selected.some((item) => item.category === category));
  const stats = {};
  for (const category of categories) {
    stats[category] = {
      total: 0, attempted: 0, passed: 0, failed: 0, notRun: 0, accuracy: null, errorsByType: {},
    };
  }
  for (const item of selected) stats[item.category].total += 1;

  const requestBase = {};
  if (config.maxTokens !== null) requestBase.maxTokens = config.maxTokens;
  if (config.temperature !== null) requestBase.temperature = config.temperature;
  if (config.toolChoice !== null) requestBase.toolChoice = config.toolChoice;

  let status = 'completed';
  let budgetError = null;
  let aborted = false;
  let attempted = 0;
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  const failures = [];

  for (const item of selected) {
    const entry = stats[item.category];
    if (aborted) {
      notRun += 1;
      entry.notRun += 1;
      continue;
    }
    const messages = config.systemPrompt === null
      ? item.messages
      : [{ role: 'system', content: config.systemPrompt }, ...item.messages];
    let result;
    try {
      const response = await config.client.call({ ...requestBase, messages, tools: item.functions });
      const calls = isObject(response) && Array.isArray(response.calls) ? response.calls : [];
      result = evaluateBfclResponse({
        category: item.category,
        functions: item.functions,
        calls,
        answers: item.groundTruth,
        options: { convertDots: config.convertDots },
      });
    } catch (error) {
      if (error instanceof Error && error.code === API_SKILL_ERRORS.BUDGET) {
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
      entry.errorsByType[result.errorType] = (entry.errorsByType[result.errorType] ?? 0) + 1;
      failures.push({ id: item.id, category: item.category, errorType: result.errorType, errors: result.errors });
    }
  }

  for (const category of categories) {
    const entry = stats[category];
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
    client: config.client.stats(),
  });
}
