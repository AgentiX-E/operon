// BFCL v4 multi-turn arm runner for provider-agnostic native tool-call clients.
//
// `runBfclMultiTurnArm` drives any client exposing `call({ messages, tools })`
// and `stats()` through the official multi-turn protocol of the pinned
// upstream handler (`bfcl_eval/model_handler/base_handler.py` at commit
// 6ea5797): each turn appends its user messages, queries the model with the
// entry tools (holdout tools from `missedFunction` become available at their
// turn, together with the upstream replacement prompt when that turn carries
// no user message), executes the decoded calls on one persistent `BfclWorld`
// and feeds the execution results back as `role: 'tool'` messages until the
// model stops calling tools. Raw model steps are recorded per turn and scored
// by `evaluateBfclMultiTurn`, which decodes each step with
// `decodeBfclModelStep` exactly like upstream `convert_to_function_call`.
//
// Selection is deterministic (dataset order, optional category filter,
// optional per-category limit). Client budget exhaustion stops the arm and
// leaves remaining items as not-run; per-item transport failures become failed
// items without aborting the run.

import { API_SKILL_ERRORS, deepFreeze, inputError, isObject } from './internal.mjs';
import { BFCL_API_CLASSES, createBfclWorld } from './bfcl-exec.mjs';
import { BFCL_MULTI_TURN_CATEGORIES, evaluateBfclMultiTurn } from './bfcl-multi-turn.mjs';
import { parsePyJson, pyRepr } from './py-runtime.mjs';
import { TOOL_CHOICES, toolCallArgumentText } from './toolcall.mjs';

export const BFCL_MULTI_TURN_RUN_SCHEMA = 'operon.apiskill.bfcl-multi-turn-run/v1';
export const BFCL_MULTI_TURN_MAX_STEPS = 20;
export const BFCL_MULTI_TURN_MISSED_PROMPT = 'I have updated some more functions you can choose from. What about now?';

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * Upstream `convert_to_function_call` for one recorded model step.
 *
 * A step is either an array of `{ [name]: arguments }` entries, where
 * `arguments` is the raw JSON string from the provider or an already parsed
 * value, or an assistant text string (which upstream rejects, so this decoder
 * throws). Raw JSON is parsed with the Python value domain (`parsePyJson`) so
 * `1.0` stays a `PyFloat` and renders as `1.0` in the replayed call string,
 * matching Python `json.loads` followed by `repr`.
 */
export function decodeBfclModelStep(step) {
  if (!Array.isArray(step)) throw inputError('BFCL multi-turn model step must be an array of call entries');
  const callStrings = [];
  for (const entry of step) {
    if (!isObject(entry)) throw inputError('BFCL multi-turn model step entry must be an object');
    for (const [name, raw] of Object.entries(entry)) {
      const args = typeof raw === 'string' ? parsePyJson(raw) : raw;
      if (!isObject(args)) throw inputError('BFCL multi-turn call arguments must decode to an object');
      const pairs = Object.entries(args).map(([key, value]) => `${key}=${pyRepr(value)}`).join(',');
      callStrings.push(`${name}(${pairs})`);
    }
  }
  return callStrings;
}

function isFunctionDoc(value) {
  return isObject(value) && typeof value.name === 'string' && value.name !== '';
}

function validateMessages(turn, label) {
  if (!Array.isArray(turn)) throw inputError(`${label} must be an array of messages`);
  for (const message of turn) {
    if (!isObject(message) || typeof message.role !== 'string' || message.role.trim() === ''
      || typeof message.content !== 'string') {
      throw inputError(`${label} must contain { role, content } string messages`);
    }
  }
}

function parseTurnIndex(raw, turnCount) {
  if (raw === '' || [...raw].some((ch) => ch < '0' || ch > '9')) return null;
  const index = Number(raw);
  return Number.isSafeInteger(index) && index < turnCount ? index : null;
}

function validateItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw inputError('runBfclMultiTurnArm needs a non-empty items array');
  }
  const seen = new Set();
  return items.map((item) => {
    if (!isObject(item)) throw inputError('BFCL multi-turn item must be an object');
    if (typeof item.id !== 'string' || item.id === '') {
      throw inputError('BFCL multi-turn item needs a non-empty id');
    }
    if (seen.has(item.id)) throw inputError(`duplicate BFCL multi-turn item id ${item.id}`);
    seen.add(item.id);
    if (!BFCL_MULTI_TURN_CATEGORIES.includes(item.category)) {
      throw inputError(`unknown BFCL multi-turn category ${String(item.category)}`);
    }
    if (!Array.isArray(item.question) || item.question.length === 0) {
      throw inputError('BFCL multi-turn item needs a non-empty question array');
    }
    item.question.forEach((turn, index) => validateMessages(turn, `BFCL multi-turn question turn ${index}`));
    if (!Array.isArray(item.involvedClasses) || item.involvedClasses.length === 0) {
      throw inputError('BFCL multi-turn item needs a non-empty involvedClasses array');
    }
    for (const className of item.involvedClasses) {
      if (typeof className !== 'string' || !hasOwn(BFCL_API_CLASSES, className)) {
        throw inputError(`unknown BFCL API class ${String(className)}`);
      }
    }
    if (item.initialConfig !== undefined && !isObject(item.initialConfig)) {
      throw inputError('BFCL multi-turn initialConfig must be an object');
    }
    if (!Array.isArray(item.functions) || item.functions.length === 0
      || !item.functions.every(isFunctionDoc)) {
      throw inputError('BFCL multi-turn item needs a non-empty functions array of tool documents');
    }
    if (!Array.isArray(item.groundTruth) || item.groundTruth.length !== item.question.length) {
      throw inputError('BFCL multi-turn groundTruth must hold one call-string array per question turn');
    }
    for (const turn of item.groundTruth) {
      if (!Array.isArray(turn) || !turn.every((call) => typeof call === 'string')) {
        throw inputError('each BFCL multi-turn groundTruth turn must contain call strings');
      }
    }
    if (item.missedFunction !== undefined) {
      if (!isObject(item.missedFunction)) throw inputError('missedFunction must be an object');
      for (const [rawTurn, docs] of Object.entries(item.missedFunction)) {
        if (parseTurnIndex(rawTurn, item.question.length) === null) {
          throw inputError(`missedFunction turn ${rawTurn} is out of range`);
        }
        if (!Array.isArray(docs) || docs.length === 0 || !docs.every(isFunctionDoc)) {
          throw inputError(`missedFunction turn ${rawTurn} needs a non-empty function document array`);
        }
      }
    }
    return item;
  });
}

function validateOptions(options) {
  if (!isObject(options)) throw inputError('runBfclMultiTurnArm needs an options object');
  if (!isObject(options.client) || typeof options.client.call !== 'function'
    || typeof options.client.stats !== 'function') {
    throw inputError('runBfclMultiTurnArm needs a tool-call client with call and stats');
  }
  const categories = options.categories === undefined ? null : options.categories;
  if (categories !== null) {
    if (!Array.isArray(categories) || categories.length === 0) {
      throw inputError('categories must be a non-empty array');
    }
    for (const category of categories) {
      if (!BFCL_MULTI_TURN_CATEGORIES.includes(category)) {
        throw inputError(`unknown BFCL multi-turn category ${String(category)}`);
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
  const maxStepsPerTurn = options.maxStepsPerTurn === undefined
    ? BFCL_MULTI_TURN_MAX_STEPS : options.maxStepsPerTurn;
  if (!Number.isInteger(maxStepsPerTurn) || maxStepsPerTurn < 1) {
    throw inputError('maxStepsPerTurn must be a positive integer');
  }
  return {
    client: options.client,
    categories,
    limitPerCategory,
    systemPrompt,
    maxTokens,
    temperature,
    toolChoice,
    maxStepsPerTurn,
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

function normalizeResponse(response) {
  const calls = isObject(response) && Array.isArray(response.calls) ? response.calls : [];
  const content = isObject(response) && typeof response.content === 'string' ? response.content : null;
  // Thinking-mode tool callers (DeepSeek V3.2) require the assistant
  // `reasoning_content` to be replayed verbatim on later tool-enabled turns.
  // Accept the camelCase field from `createToolCallClient` and the raw wire
  // snake_case from third-party clients.
  let reasoningContent = null;
  if (isObject(response)) {
    if (typeof response.reasoningContent === 'string') reasoningContent = response.reasoningContent;
    else if (typeof response.reasoning_content === 'string') reasoningContent = response.reasoning_content;
  }
  return { calls, content, reasoningContent };
}

function callId(call, index) {
  return isObject(call) && typeof call.id === 'string' && call.id !== ''
    ? call.id : `call_${index + 1}`;
}

function recordedStep(calls, content) {
  if (calls.length === 0) return content ?? '';
  return calls.map((call) => {
    const name = isObject(call) && typeof call.name === 'string' ? call.name : '';
    return { [name]: toolCallArgumentText(call) };
  });
}

function assistantMessage(calls, content, reasoningContent) {
  const message = calls.length === 0
    ? { role: 'assistant', content: content ?? '' }
    : {
      role: 'assistant',
      content: content ?? '',
      tool_calls: calls.map((call, index) => ({
        id: callId(call, index),
        type: 'function',
        function: {
          name: isObject(call) && typeof call.name === 'string' ? call.name : '',
          arguments: toolCallArgumentText(call) ?? '{}',
        },
      })),
    };
  if (reasoningContent !== null) message.reasoning_content = reasoningContent;
  return message;
}

async function scoreItem(item, config) {
  const functions = [...item.functions];
  const world = createBfclWorld({
    involvedClasses: item.involvedClasses,
    initialConfig: item.initialConfig ?? {},
    longContext: item.category.includes('long_context'),
  });
  const messages = config.systemPrompt === null ? [] : [{ role: 'system', content: config.systemPrompt }];
  const requestBase = {};
  if (config.maxTokens !== null) requestBase.maxTokens = config.maxTokens;
  if (config.temperature !== null) requestBase.temperature = config.temperature;
  if (config.toolChoice !== null) requestBase.toolChoice = config.toolChoice;
  const modelTurns = [];
  let forceQuit = false;
  for (let turnIndex = 0; turnIndex < item.question.length; turnIndex += 1) {
    const holdout = item.missedFunction === undefined
      ? undefined : item.missedFunction[String(turnIndex)];
    if (holdout !== undefined) functions.push(...holdout);
    const turnMessages = item.question[turnIndex];
    if (turnMessages.length === 0) {
      messages.push({ role: 'user', content: BFCL_MULTI_TURN_MISSED_PROMPT });
    } else {
      messages.push(...turnMessages);
    }
    const steps = [];
    let count = 0;
    for (;;) {
      const { calls, content, reasoningContent } = normalizeResponse(
        await config.client.call({ ...requestBase, messages: [...messages], tools: functions }),
      );
      const step = recordedStep(calls, content);
      steps.push(step);
      messages.push(assistantMessage(calls, content, reasoningContent));
      let callStrings;
      try {
        callStrings = decodeBfclModelStep(step);
      } catch {
        // Upstream stops the turn when decoding fails. Drop the undecodable
        // tool calls from the history by answering them with an execution error
        // so the next turn's request still satisfies the tool-message rule.
        calls.forEach((call, index) => {
          messages.push({
            role: 'tool',
            tool_call_id: callId(call, index),
            content: 'Error during execution: invalid function call arguments',
          });
        });
        break;
      }
      const results = world.execute(callStrings);
      for (let at = 0; at < results.length; at += 1) {
        messages.push({ role: 'tool', tool_call_id: callId(calls[at], at), content: results[at] });
      }
      count += 1;
      if (count > config.maxStepsPerTurn) {
        forceQuit = true;
        break;
      }
    }
    modelTurns.push(steps);
    if (forceQuit) break;
  }
  return evaluateBfclMultiTurn({
    category: item.category,
    involvedClasses: item.involvedClasses,
    initialConfig: item.initialConfig ?? {},
    groundTruth: item.groundTruth,
    modelResults: modelTurns,
    decodeStep: decodeBfclModelStep,
  });
}

/**
 * Run one provider-agnostic BFCL v4 multi-turn arm.
 *
 * `options.client` exposes `call(request)` and `stats()`; `options.items` are
 * `{ id, category, question, involvedClasses, initialConfig?, functions,
 * groundTruth, missedFunction? }` entries in the shape of the pinned official
 * datasets with tool documents resolved through
 * `bfcl_eval/data/multi_turn_func_doc`. Returns a frozen report
 * `{ schema, status, selected, attempted, passed, failed, notRun, accuracy,
 * coverage, categories, failures, budgetError, client }`.
 */
export async function runBfclMultiTurnArm(options) {
  const config = validateOptions(options);
  const items = validateItems(options.items);
  const selected = selectItems(items, config.categories, config.limitPerCategory);
  if (selected.length === 0) throw inputError('no BFCL multi-turn items match the selected categories');

  const categories = BFCL_MULTI_TURN_CATEGORIES.filter(
    (category) => selected.some((item) => item.category === category),
  );
  const stats = {};
  for (const category of categories) {
    stats[category] = {
      total: 0, attempted: 0, passed: 0, failed: 0, notRun: 0, accuracy: null, errorsByType: {},
    };
  }
  for (const item of selected) stats[item.category].total += 1;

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
    let result;
    try {
      result = await scoreItem(item, config);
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
    schema: BFCL_MULTI_TURN_RUN_SCHEMA,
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
