// Provider-agnostic native tool-calling client for OpenAI-compatible endpoints.
//
// Hosts expose Operon API-skill operations (or bring their own descriptors) as
// OpenAI `tools` through `normalizeOpenAITools`, which applies the same name
// rule as `toMcpTools` (`[A-Za-z0-9_-]{1,64}`, invalid characters to `_`) and
// coerces foreign type names (`dict` / `tuple` / `float` / `any`) to standard
// JSON Schema types. `createToolCallClient` sends one budgeted
// `/chat/completions` request with those tools and parses `message.tool_calls`
// defensively: an unparseable argument blob becomes an invalid call entry
// (`valid: false`) that an evaluator or host can reject, never a thrown
// transport failure and never an executed call. The API key lives only in the
// Authorization header and is absent from errors and stats.

import { API_SKILL_ERRORS, PlannerError, inputError, isObject, deepFreeze, readBoundedText, cancelResponseBody } from './internal.mjs';
import { buildEndpointUrl, normalizeHttpHeaders, positiveIntOption } from './chat.mjs';
import { toMcpTools } from './export.mjs';

export const API_SKILL_TOOL_CALL_SCHEMA = 'operon.apiskill.toolcall/v1';
export const TOOL_CALL_DEFAULTS = Object.freeze({
  provider: 'openai-compatible',
  path: '/chat/completions',
  timeoutMs: 30000,
  maxResponseBytes: 1048576,
  maxTokens: 1024,
  temperature: 0,
  toolChoice: 'auto',
});
export const TOOL_CHOICES = Object.freeze(['auto', 'none', 'required']);

// Foreign function schemas (BFCL and similar datasets) use Python-ish type
// names. Canonical JSON Schema names map to themselves; unknown names fall back
// to `string` exactly as the upstream BFCL tool converter does.
const OPENAPI_TYPES = Object.freeze({
  integer: 'integer', number: 'number', float: 'number', string: 'string', boolean: 'boolean',
  bool: 'boolean', array: 'array', list: 'array', dict: 'object', object: 'object',
  tuple: 'array', any: 'string', byte: 'integer', short: 'integer', long: 'integer',
  double: 'number', char: 'string', ArrayList: 'array', Array: 'array', HashMap: 'object',
  Hashtable: 'object', Queue: 'array', Stack: 'array', Any: 'string', String: 'string',
  Bigint: 'integer',
});

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const ALLOWED_NAME = /^[A-Za-z0-9_-]+$/;
const NAME_LIMIT = 64;

function sanitizeName(raw) {
  let out = '';
  for (let at = 0; at < raw.length; at += 1) {
    const ch = raw.charAt(at);
    out += ALLOWED_NAME.test(ch) ? ch : '_';
  }
  return out.slice(0, NAME_LIMIT);
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = cloneValue(item);
    return out;
  }
  return value;
}

function mapTypeName(value, coerceTypes) {
  if (!coerceTypes) return value;
  if (typeof value === 'string') return hasOwn(OPENAPI_TYPES, value) ? OPENAPI_TYPES[value] : 'string';
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string'
      ? (hasOwn(OPENAPI_TYPES, item) ? OPENAPI_TYPES[item] : 'string') : item));
  }
  return value;
}

function coerceSchema(schema, coerceTypes) {
  if (!isObject(schema)) return cloneValue(schema);
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type') out[key] = mapTypeName(value, coerceTypes);
    else if (key === 'properties' && isObject(value)) {
      const properties = {};
      for (const [name, property] of Object.entries(value)) properties[name] = coerceSchema(property, coerceTypes);
      out[key] = properties;
    } else if ((key === 'items' || key === 'additionalProperties') && isObject(value)) {
      out[key] = coerceSchema(value, coerceTypes);
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.map((item) => coerceSchema(item, coerceTypes));
    } else out[key] = cloneValue(value);
  }
  return out;
}

function unwrapDescriptor(item) {
  if (!isObject(item)) throw inputError('tool descriptor must be an object');
  if (item.type === 'function' && isObject(item.function)) return item.function;
  if (item.type !== undefined && item.type !== 'function') throw inputError('tool descriptor type must be function');
  return item;
}

/**
 * Normalize tool descriptors into OpenAI `tools`.
 *
 * Accepts a tool array (MCP `{name, description, inputSchema}`, plain
 * `{name, description, parameters}` or OpenAI `{type:'function', function}`
 * entries), a `{ tools: [...] }` bundle (such as `toMcpTools` output) or an
 * API-skill catalog (converted through `toMcpTools`). `options.environment`
 * selects the catalog environment; `options.coerceTypes` (default true) maps
 * foreign schema type names to JSON Schema types. Names collide-check after
 * normalization, so two different descriptors never arrive with one name.
 */
export function normalizeOpenAITools(tools, options = {}) {
  if (!isObject(options)) throw inputError('normalizeOpenAITools options must be an object');
  const environment = options.environment === undefined ? 'non-prod' : options.environment;
  if (environment !== 'non-prod' && environment !== 'prod') {
    throw inputError(`unknown environment ${environment}`);
  }
  const coerceTypes = options.coerceTypes === undefined ? true : options.coerceTypes;
  if (typeof coerceTypes !== 'boolean') throw inputError('coerceTypes must be a boolean');

  let list;
  if (isObject(tools) && Array.isArray(tools.operations)) {
    list = toMcpTools(tools, { environment }).tools;
  } else if (Array.isArray(tools)) {
    list = tools;
  } else if (isObject(tools) && Array.isArray(tools.tools)) {
    list = tools.tools;
  } else {
    throw inputError('normalizeOpenAITools needs tool descriptors or an API catalog');
  }
  if (list.length === 0) throw inputError('normalizeOpenAITools needs at least one tool');

  const names = new Set();
  const out = list.map((item) => {
    const fn = unwrapDescriptor(item);
    const rawName = fn.name;
    if (typeof rawName !== 'string' || rawName.trim() === '') {
      throw inputError('tool descriptor needs a non-empty name');
    }
    const name = sanitizeName(rawName.trim());
    if (names.has(name)) throw inputError(`tool names collide after normalization: ${name}`);
    names.add(name);
    const description = fn.description === undefined ? '' : fn.description;
    if (typeof description !== 'string') throw inputError('tool description must be a string');
    const rawSchema = fn.parameters !== undefined ? fn.parameters : fn.inputSchema;
    const schema = rawSchema === undefined ? { type: 'object', properties: {}, required: [] } : rawSchema;
    if (!isObject(schema)) throw inputError('tool parameters must be an object schema');
    return Object.freeze({
      type: 'function',
      function: deepFreeze({ name, description, parameters: coerceSchema(schema, coerceTypes) }),
    });
  });
  return Object.freeze(out);
}

function validTemperature(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2;
}

// Raw argument JSON for calls created here, keyed by the frozen call object so
// the public `{ id, name, arguments, valid, error }` shape stays untouched.
// Evaluators that must mirror Python `json.loads` + `repr` (BFCL multi-turn
// `convert_to_function_call`) read the original text to keep float tags such as
// `1.0` intact.
const RAW_ARGUMENTS = new WeakMap();

/**
 * Return the argument source of a normalized tool call: the raw JSON string
 * when it was received from a provider, a serialized object for third-party
 * clients that only expose parsed arguments, or `null` when there is none.
 */
export function toolCallArgumentText(call) {
  if (!isObject(call)) return null;
  const raw = RAW_ARGUMENTS.get(call);
  if (raw !== undefined) return raw;
  if (isObject(call.arguments)) return JSON.stringify(call.arguments);
  return null;
}

function parseToolCall(raw, index) {
  const id = isObject(raw) && typeof raw.id === 'string' && raw.id !== '' ? raw.id : `call_${index + 1}`;
  if (!isObject(raw)) {
    return Object.freeze({ id, name: '', arguments: null, valid: false, error: 'tool call is not an object' });
  }
  if (raw.type !== undefined && raw.type !== 'function') {
    return Object.freeze({ id, name: '', arguments: null, valid: false, error: 'tool call type must be function' });
  }
  const fn = raw.function;
  if (!isObject(fn) || typeof fn.name !== 'string' || fn.name.trim() === '') {
    return Object.freeze({ id, name: '', arguments: null, valid: false, error: 'tool call has no function name' });
  }
  let args = null;
  let error = null;
  if (typeof fn.arguments !== 'string') {
    error = 'function arguments must be a JSON string';
  } else {
    try {
      const parsed = JSON.parse(fn.arguments);
      if (isObject(parsed)) args = deepFreeze(parsed);
      else error = 'function arguments must be a JSON object';
    } catch {
      error = 'function arguments are not valid JSON';
    }
  }
  const call = Object.freeze({
    id, name: fn.name, arguments: args, valid: error === null, error,
  });
  if (typeof fn.arguments === 'string') RAW_ARGUMENTS.set(call, fn.arguments);
  return call;
}

/**
 * Build a native tool-calling client. Required: `model`, `baseUrl`. Optional:
 * `provider`, `path`, `apiKey`, `headers`, `timeoutMs`, `maxResponseBytes`,
 * `maxTokens`, `temperature`, `toolChoice`, `fetchImpl`, `maxRequests`,
 * `maxTotalTokens`. Request budget is charged before the network is touched so
 * a failed attempt cannot escape accounting.
 */
export function createToolCallClient(options = {}) {
  if (!isObject(options)) throw inputError('createToolCallClient needs an options object');
  const provider = options.provider === undefined ? TOOL_CALL_DEFAULTS.provider : options.provider;
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw inputError('provider must be a non-empty string');
  }
  const providerName = provider.trim();
  const model = options.model;
  if (typeof model !== 'string' || model.trim() === '') throw inputError('model must be a non-empty string');
  const modelName = model.trim();
  const baseUrl = options.baseUrl;
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw inputError('baseUrl must be a non-empty string');
  }
  const path = options.path === undefined ? TOOL_CALL_DEFAULTS.path : options.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('#')) {
    throw inputError('path must start with / and contain no query or fragment');
  }
  const url = buildEndpointUrl(baseUrl.trim(), path);
  const apiKey = options.apiKey;
  if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.trim() === '')) {
    throw inputError('apiKey must be a non-empty string when provided');
  }
  const timeoutMs = positiveIntOption(
    options.timeoutMs === undefined ? TOOL_CALL_DEFAULTS.timeoutMs : options.timeoutMs, 'timeoutMs',
  );
  const maxResponseBytes = positiveIntOption(
    options.maxResponseBytes === undefined ? TOOL_CALL_DEFAULTS.maxResponseBytes : options.maxResponseBytes,
    'maxResponseBytes',
  );
  const maxTokens = positiveIntOption(
    options.maxTokens === undefined ? TOOL_CALL_DEFAULTS.maxTokens : options.maxTokens, 'maxTokens',
  );
  const temperature = options.temperature === undefined ? TOOL_CALL_DEFAULTS.temperature : options.temperature;
  if (!validTemperature(temperature)) throw inputError('temperature must be a number in [0, 2]');
  const toolChoice = options.toolChoice === undefined ? TOOL_CALL_DEFAULTS.toolChoice : options.toolChoice;
  if (!TOOL_CHOICES.includes(toolChoice)) {
    throw inputError(`toolChoice must be one of ${TOOL_CHOICES.join(', ')}`);
  }
  const fetchImpl = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (typeof fetchImpl !== 'function') throw inputError('fetchImpl must be a function');
  const maxRequests = options.maxRequests === undefined ? null : options.maxRequests;
  if (maxRequests !== null) positiveIntOption(maxRequests, 'maxRequests');
  const maxTotalTokens = options.maxTotalTokens === undefined ? null : options.maxTotalTokens;
  if (maxTotalTokens !== null) positiveIntOption(maxTotalTokens, 'maxTotalTokens');

  const requestHeaders = { ...normalizeHttpHeaders(options.headers), 'content-type': 'application/json' };
  if (apiKey !== undefined) requestHeaders.authorization = `Bearer ${apiKey.trim()}`;

  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let toolCalls = 0;

  const stats = () => Object.freeze({
    schema: API_SKILL_TOOL_CALL_SCHEMA,
    provider: providerName,
    model: modelName,
    requests,
    promptTokens,
    completionTokens,
    totalTokens,
    toolCalls,
    maxRequests,
    maxTotalTokens,
    remainingRequests: maxRequests === null ? null : Math.max(0, maxRequests - requests),
    remainingTokens: maxTotalTokens === null ? null : Math.max(0, maxTotalTokens - totalTokens),
  });

  async function call(request = {}) {
    if (!isObject(request)) throw inputError('tool call request must be an object');
    const messages = request.messages;
    if (!Array.isArray(messages) || messages.length === 0
      || !messages.every((message) => isObject(message)
        && typeof message.role === 'string' && message.role.trim() !== ''
        && typeof message.content === 'string')) {
      throw inputError('tool call needs a non-empty array of { role, content } messages');
    }
    if (!Array.isArray(request.tools)) {
      throw inputError('tool call needs a tools array');
    }
    const emptyTools = request.tools.length === 0;
    const tools = emptyTools ? null : normalizeOpenAITools(request.tools);
    const callChoice = request.toolChoice === undefined ? toolChoice : request.toolChoice;
    if (!TOOL_CHOICES.includes(callChoice)) {
      throw inputError(`toolChoice must be one of ${TOOL_CHOICES.join(', ')}`);
    }
    const callMaxTokens = request.maxTokens === undefined
      ? maxTokens : positiveIntOption(request.maxTokens, 'maxTokens');
    const callTemperature = request.temperature === undefined ? temperature : request.temperature;
    if (!validTemperature(callTemperature)) throw inputError('temperature must be a number in [0, 2]');
    if (maxRequests !== null && requests >= maxRequests) {
      throw new PlannerError(API_SKILL_ERRORS.BUDGET, `tool call request budget of ${maxRequests} is exhausted`);
    }
    if (maxTotalTokens !== null && totalTokens >= maxTotalTokens) {
      throw new PlannerError(API_SKILL_ERRORS.BUDGET, `tool call token budget of ${maxTotalTokens} is exhausted`);
    }

    const payload = {
      model: modelName, messages,
      temperature: callTemperature, max_tokens: callMaxTokens,
    };
    if (!emptyTools) {
      payload.tools = tools;
      payload.tool_choice = callChoice;
    }
    requests += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let text;
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (response.status < 200 || response.status >= 300) {
        await cancelResponseBody(response);
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_HTTP,
          `tool call endpoint returned HTTP ${response.status}`);
      }
      const bounded = await readBoundedText(response, maxResponseBytes);
      if (bounded.exceeded) {
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE,
          `tool call response exceeds ${maxResponseBytes} bytes`);
      }
      text = bounded.text;
    } catch (error) {
      if (error instanceof PlannerError) throw error;
      const reason = controller.signal.aborted ? `timed out after ${timeoutMs}ms` : `failed: ${String(error)}`;
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_HTTP, `tool call request ${reason}`);
    } finally {
      clearTimeout(timer);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'tool call response is not JSON');
    }
    const choice = isObject(data) && Array.isArray(data.choices) ? data.choices[0] : null;
    const message = isObject(choice) && isObject(choice.message) ? choice.message : null;
    if (message === null) {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'tool call response has no message');
    }
    const content = message.content === undefined ? null : message.content;
    if (content !== null && typeof content !== 'string' && !isObject(content)) {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'tool call message content is invalid');
    }
    if (message.tool_calls !== undefined && message.tool_calls !== null && !Array.isArray(message.tool_calls)) {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'tool call message tool_calls must be an array');
    }
    // Thinking providers (DeepSeek V3.2) return `reasoning_content` alongside
    // tool calls. The multi-turn protocol must replay that reasoning verbatim
    // on later tool-enabled requests, so surface it without interpreting it.
    const reasoningContent = message.reasoning_content === undefined ? null : message.reasoning_content;
    if (reasoningContent !== null && typeof reasoningContent !== 'string') {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE,
        'tool call message reasoning_content must be a string');
    }
    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const calls = Object.freeze(rawCalls.map((raw, index) => parseToolCall(raw, index)));
    toolCalls += calls.length;
    const usage = isObject(data.usage) ? data.usage : {};
    const prompt = Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : 0;
    const completion = Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : 0;
    const total = Number.isFinite(usage.total_tokens) ? usage.total_tokens : prompt + completion;
    promptTokens += prompt;
    completionTokens += completion;
    totalTokens += total;
    return Object.freeze({
      schema: API_SKILL_TOOL_CALL_SCHEMA,
      provider: providerName,
      model: modelName,
      content,
      reasoningContent,
      calls,
      finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
      usage: Object.freeze({ promptTokens: prompt, completionTokens: completion, totalTokens: total }),
    });
  }

  return Object.freeze({ schema: API_SKILL_TOOL_CALL_SCHEMA, provider: providerName, model: modelName, call, stats });
}
