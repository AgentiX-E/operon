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
// transport failure and never an executed call. HTTP 429 is a rate limit, not
// an exhausted account: the client honours Retry-After and backs off
// exponentially with jitter, counting every retry in its stats. The API key
// lives only in the Authorization header and is absent from errors and stats.

import { API_SKILL_ERRORS, PlannerError, inputError, isObject, deepFreeze, readBoundedText, cancelResponseBody } from './internal.js';
import type { ResponseLike } from './internal.js';
import { buildEndpointUrl, normalizeHttpHeaders, positiveIntOption } from './chat.js';
import { RETRY_DEFAULTS, nonNegativeIntOption, retryAfterMs, retryDelayMs } from './retry.js';
import type { RetryPolicy } from './retry.js';
import { resolveRateLimiter } from './rate-limit.js';
import { toMcpTools } from './export.js';
import type {
  OpenAIFunctionTool, ParsedToolCall, ToolCallClient, ToolCallResponse, ToolCallStats,
} from '../types.js';

export const API_SKILL_TOOL_CALL_SCHEMA = 'operon.apiskill.toolcall/v1';
export const TOOL_CALL_DEFAULTS = Object.freeze({
  provider: 'openai-compatible',
  path: '/chat/completions',
  timeoutMs: 30000,
  maxResponseBytes: 1048576,
  maxTokens: 1024,
  temperature: 0,
  toolChoice: 'auto',
  ...RETRY_DEFAULTS,
});
export const TOOL_CHOICES: ReadonlyArray<string> = Object.freeze(['auto', 'none', 'required']);

// Bounds for multimodal message content. The image data URL bound covers the
// product screenshot ceiling (262,144 bytes of PNG/JPEG base64 plus the
// `data:image/png;base64,` prefix), so a runtime-validated screenshot always
// fits while an unbounded blob cannot be pushed into a provider request.
export const TOOL_CALL_CONTENT_LIMITS = Object.freeze({
  maxParts: 16,
  maxTextChars: 200000,
  maxImageDataUrlChars: 360000,
});

const INLINE_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;

function unexpectedKey(object: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

/**
 * Validate one tool-call message content value: either a plain string or a
 * bounded array of `text` and inline `image_url` parts. Images are limited to
 * `image/png` or `image/jpeg` base64 data URLs inside the product screenshot
 * byte ceiling; remote `http(s)` URLs and foreign media types are rejected so
 * a host never relays an unbounded or externally fetched payload. Returns a
 * human-readable reason, or null when the content is acceptable.
 */
export function toolCallContentProblem(content: unknown): string | null {
  if (typeof content === 'string') return null;
  if (!Array.isArray(content)) return 'message content must be a string or an array of content parts';
  if (content.length === 0) return 'message content parts must not be empty';
  if (content.length > TOOL_CALL_CONTENT_LIMITS.maxParts) {
    return `message content exceeds ${TOOL_CALL_CONTENT_LIMITS.maxParts} parts`;
  }
  for (let at = 0; at < content.length; at += 1) {
    const part = content[at];
    if (!isObject(part)) return `content part ${at} must be an object`;
    if (part.type === 'text') {
      const extra = unexpectedKey(part, ['type', 'text']);
      if (extra !== null) return `text content part ${at} has unexpected field ${extra}`;
      if (typeof part.text !== 'string' || part.text === '') {
        return `text content part ${at} needs a non-empty text string`;
      }
      if (part.text.length > TOOL_CALL_CONTENT_LIMITS.maxTextChars) {
        return `text content part ${at} exceeds ${TOOL_CALL_CONTENT_LIMITS.maxTextChars} characters`;
      }
      continue;
    }
    if (part.type === 'image_url') {
      const extra = unexpectedKey(part, ['type', 'image_url']);
      if (extra !== null) return `image content part ${at} has unexpected field ${extra}`;
      const image = part.image_url;
      if (!isObject(image)) return `image content part ${at} needs an image_url object`;
      const extraImage = unexpectedKey(image, ['url']);
      if (extraImage !== null) return `image content part ${at} has unexpected field ${extraImage}`;
      if (typeof image.url !== 'string' || !INLINE_IMAGE_DATA_URL.test(image.url)) {
        return `image content part ${at} must be a base64 data URL of image/png or image/jpeg`;
      }
      if (image.url.length > TOOL_CALL_CONTENT_LIMITS.maxImageDataUrlChars) {
        return `image content part ${at} exceeds ${TOOL_CALL_CONTENT_LIMITS.maxImageDataUrlChars} characters`;
      }
      continue;
    }
    return `content part ${at} has unsupported type ${String(part.type)}`;
  }
  return null;
}

type ToolChoice = 'auto' | 'none' | 'required';

interface FetchResponse extends ResponseLike {
  status: number;
}

type FetchLike = (url: string, init: RequestInit) => Promise<FetchResponse>;

interface NormalizeOpenAIToolsOptions {
  environment?: unknown;
  coerceTypes?: unknown;
}

interface ToolCallClientOptions {
  provider?: unknown;
  model?: unknown;
  baseUrl?: unknown;
  path?: unknown;
  apiKey?: unknown;
  headers?: unknown;
  timeoutMs?: unknown;
  maxResponseBytes?: unknown;
  maxTokens?: unknown;
  temperature?: unknown;
  toolChoice?: unknown;
  fetchImpl?: unknown;
  maxRequests?: unknown;
  maxTotalTokens?: unknown;
  maxRetries?: unknown;
  baseDelayMs?: unknown;
  maxDelayMs?: unknown;
  sleep?: unknown;
  random?: unknown;
  rateLimiter?: unknown;
}

type SleepImpl = (ms: number) => unknown;
type RandomImpl = () => number;

// Foreign function schemas (BFCL and similar datasets) use Python-ish type
// names. Canonical JSON Schema names map to themselves; unknown names fall back
// to `string` exactly as the upstream BFCL tool converter does.
const OPENAPI_TYPES: Readonly<Record<string, string>> = Object.freeze({
  integer: 'integer', number: 'number', float: 'number', string: 'string', boolean: 'boolean',
  bool: 'boolean', array: 'array', list: 'array', dict: 'object', object: 'object',
  tuple: 'array', any: 'string', byte: 'integer', short: 'integer', long: 'integer',
  double: 'number', char: 'string', ArrayList: 'array', Array: 'array', HashMap: 'object',
  Hashtable: 'object', Queue: 'array', Stack: 'array', Any: 'string', String: 'string',
  Bigint: 'integer',
});

const hasOwn = (object: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(object, key);
const ALLOWED_NAME = /^[A-Za-z0-9_-]+$/;
const NAME_LIMIT = 64;

function isFetchLike(value: unknown): value is FetchLike {
  return typeof value === 'function';
}

function isToolChoice(value: unknown): value is ToolChoice {
  return typeof value === 'string' && TOOL_CHOICES.some((choice) => choice === value);
}

function sanitizeName(raw: string): string {
  let out = '';
  for (let at = 0; at < raw.length; at += 1) {
    const ch = raw.charAt(at);
    out += ALLOWED_NAME.test(ch) ? ch : '_';
  }
  return out.slice(0, NAME_LIMIT);
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = cloneValue(item);
    return out;
  }
  return value;
}

function coerceTypeName(value: string): string {
  if (!hasOwn(OPENAPI_TYPES, value)) return 'string';
  return OPENAPI_TYPES[value]!;
}

function mapTypeName(value: unknown, coerceTypes: boolean): unknown {
  if (!coerceTypes) return value;
  if (typeof value === 'string') return coerceTypeName(value);
  if (Array.isArray(value)) {
    const list: readonly unknown[] = value;
    return list.map((item) => (typeof item === 'string' ? coerceTypeName(item) : item));
  }
  return value;
}

function coerceSchema(schema: Record<string, unknown>, coerceTypes: boolean): Record<string, unknown>;
function coerceSchema(schema: unknown, coerceTypes: boolean): unknown;
function coerceSchema(schema: unknown, coerceTypes: boolean): unknown {
  if (!isObject(schema)) return cloneValue(schema);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type') out[key] = mapTypeName(value, coerceTypes);
    else if (key === 'properties' && isObject(value)) {
      const properties: Record<string, unknown> = {};
      for (const [name, property] of Object.entries(value)) properties[name] = coerceSchema(property, coerceTypes);
      out[key] = properties;
    } else if ((key === 'items' || key === 'additionalProperties') && isObject(value)) {
      out[key] = coerceSchema(value, coerceTypes);
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      const list: readonly unknown[] = value;
      out[key] = list.map((item) => coerceSchema(item, coerceTypes));
    } else out[key] = cloneValue(value);
  }
  return out;
}

function unwrapDescriptor(item: unknown): Record<string, unknown> {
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
export function normalizeOpenAITools(
  tools: unknown,
  options: NormalizeOpenAIToolsOptions = {},
): ReadonlyArray<OpenAIFunctionTool> {
  if (!isObject(options)) throw inputError('normalizeOpenAITools options must be an object');
  const environment = options.environment === undefined ? 'non-prod' : options.environment;
  if (environment !== 'non-prod' && environment !== 'prod') {
    throw inputError(`unknown environment ${environment}`);
  }
  const rawCoerceTypes = options.coerceTypes === undefined ? true : options.coerceTypes;
  if (typeof rawCoerceTypes !== 'boolean') throw inputError('coerceTypes must be a boolean');
  const coerceTypes = rawCoerceTypes;

  let list: readonly unknown[];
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

  const names = new Set<string>();
  const out = list.map((item: unknown): OpenAIFunctionTool => {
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

function validTemperature(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2;
}

// Raw argument JSON for calls created here, keyed by the frozen call object so
// the public `{ id, name, arguments, valid, error }` shape stays untouched.
// Evaluators that must mirror Python `json.loads` + `repr` (BFCL multi-turn
// `convert_to_function_call`) read the original text to keep float tags such as
// `1.0` intact.
const RAW_ARGUMENTS = new WeakMap<object, string>();

/**
 * Return the argument source of a normalized tool call: the raw JSON string
 * when it was received from a provider, a serialized object for third-party
 * clients that only expose parsed arguments, or `null` when there is none.
 */
export function toolCallArgumentText(call: unknown): string | null {
  if (!isObject(call)) return null;
  const raw = RAW_ARGUMENTS.get(call);
  if (raw !== undefined) return raw;
  if (isObject(call.arguments)) return JSON.stringify(call.arguments);
  return null;
}

function parseToolCall(raw: unknown, index: number): ParsedToolCall {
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
  let args: Record<string, unknown> | null = null;
  let error: string | null = null;
  if (typeof fn.arguments !== 'string') {
    error = 'function arguments must be a JSON string';
  } else {
    try {
      const parsed: unknown = JSON.parse(fn.arguments);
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
 * `maxTotalTokens`, `maxRetries`, `baseDelayMs`, `maxDelayMs`, `sleep`,
 * `random`. Request budget is charged before every attempt so a retried or
 * failed request cannot escape accounting.
 */
export function createToolCallClient(options: ToolCallClientOptions = {}): ToolCallClient {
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
  const rawTemperature = options.temperature === undefined ? TOOL_CALL_DEFAULTS.temperature : options.temperature;
  if (!validTemperature(rawTemperature)) throw inputError('temperature must be a number in [0, 2]');
  const temperature = rawTemperature;
  const rawToolChoice = options.toolChoice === undefined ? TOOL_CALL_DEFAULTS.toolChoice : options.toolChoice;
  if (!isToolChoice(rawToolChoice)) {
    throw inputError(`toolChoice must be one of ${TOOL_CHOICES.join(', ')}`);
  }
  const toolChoice = rawToolChoice;
  const rawFetchImpl = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (!isFetchLike(rawFetchImpl)) throw inputError('fetchImpl must be a function');
  const fetchImpl: FetchLike = rawFetchImpl;
  const rawMaxRequests = options.maxRequests === undefined ? null : options.maxRequests;
  const maxRequests = rawMaxRequests === null ? null : positiveIntOption(rawMaxRequests, 'maxRequests');
  const rawMaxTotalTokens = options.maxTotalTokens === undefined ? null : options.maxTotalTokens;
  const maxTotalTokens = rawMaxTotalTokens === null ? null : positiveIntOption(rawMaxTotalTokens, 'maxTotalTokens');
  const maxRetries = nonNegativeIntOption(
    options.maxRetries === undefined ? TOOL_CALL_DEFAULTS.maxRetries : options.maxRetries, 'maxRetries',
  );
  const baseDelayMs = nonNegativeIntOption(
    options.baseDelayMs === undefined ? TOOL_CALL_DEFAULTS.baseDelayMs : options.baseDelayMs, 'baseDelayMs',
  );
  const maxDelayMs = positiveIntOption(
    options.maxDelayMs === undefined ? TOOL_CALL_DEFAULTS.maxDelayMs : options.maxDelayMs, 'maxDelayMs',
  );
  const rawSleep = options.sleep === undefined
    ? (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); })
    : options.sleep;
  if (typeof rawSleep !== 'function') throw inputError('sleep must be a function');
  const sleep = rawSleep as SleepImpl;
  const rawRandom = options.random === undefined ? Math.random : options.random;
  if (typeof rawRandom !== 'function') throw inputError('random must be a function');
  const random = rawRandom as RandomImpl;
  const rateLimiter = resolveRateLimiter(options.rateLimiter);
  const policy: RetryPolicy = { maxRetries, baseDelayMs, maxDelayMs };

  const requestHeaders: Record<string, string> = { ...normalizeHttpHeaders(options.headers), 'content-type': 'application/json' };
  if (apiKey !== undefined) requestHeaders.authorization = `Bearer ${apiKey.trim()}`;

  let requests = 0;
  let retries = 0;
  let rateLimited = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let toolCalls = 0;

  const stats = (): ToolCallStats => Object.freeze({
    schema: API_SKILL_TOOL_CALL_SCHEMA,
    provider: providerName,
    model: modelName,
    requests,
    retries,
    rateLimited,
    promptTokens,
    completionTokens,
    totalTokens,
    toolCalls,
    maxRequests,
    maxTotalTokens,
    remainingRequests: maxRequests === null ? null : Math.max(0, maxRequests - requests),
    remainingTokens: maxTotalTokens === null ? null : Math.max(0, maxTotalTokens - totalTokens),
  });

  async function call(request: unknown = {}): Promise<ToolCallResponse> {
    if (!isObject(request)) throw inputError('tool call request must be an object');
    const messages = request.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      throw inputError('tool call needs a non-empty array of { role, content } messages');
    }
    const messageList: readonly unknown[] = messages;
    for (const message of messageList) {
      if (!isObject(message) || typeof message.role !== 'string' || message.role.trim() === '') {
        throw inputError('tool call needs a non-empty array of { role, content } messages');
      }
      if (message.role === 'tool') {
        if (typeof message.content !== 'string') {
          throw inputError('tool messages must have string content');
        }
        continue;
      }
      const problem = toolCallContentProblem(message.content);
      if (problem !== null) throw inputError(problem);
    }
    if (!Array.isArray(request.tools)) {
      throw inputError('tool call needs a tools array');
    }
    const rawTools: readonly unknown[] = request.tools;
    const emptyTools = rawTools.length === 0;
    const tools = emptyTools ? null : normalizeOpenAITools(rawTools);
    const callChoiceValue = request.toolChoice === undefined ? toolChoice : request.toolChoice;
    if (!isToolChoice(callChoiceValue)) {
      throw inputError(`toolChoice must be one of ${TOOL_CHOICES.join(', ')}`);
    }
    const callChoice = callChoiceValue;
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

    const payload: {
      model: string;
      messages: readonly unknown[];
      temperature: number;
      max_tokens: number;
      tools?: ReadonlyArray<OpenAIFunctionTool>;
      tool_choice?: ToolChoice;
    } = {
      model: modelName, messages: messageList,
      temperature: callTemperature, max_tokens: callMaxTokens,
    };
    if (tools !== null) {
      payload.tools = tools;
      payload.tool_choice = callChoice;
    }
    let text = '';
    for (let attempt = 0; ; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response: FetchResponse | null = null;
      let failure: { code: string; message: string } | null = null;
      try {
        requests += 1;
        const release = rateLimiter === null ? null : await rateLimiter.acquire();
        try {
          response = await fetchImpl(url, {
            method: 'POST',
            headers: requestHeaders,
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
        } finally {
          if (release !== null) release();
        }
        if (response.status >= 200 && response.status < 300) {
          const bounded = await readBoundedText(response, maxResponseBytes);
          if (bounded.exceeded) {
            throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE,
              `tool call response exceeds ${maxResponseBytes} bytes`);
          }
          text = bounded.text;
          break;
        }
        const status = response.status;
        await cancelResponseBody(response);
        if (status !== 429 && status < 500) {
          throw new PlannerError(API_SKILL_ERRORS.PLANNER_HTTP, `tool call endpoint returned HTTP ${status}`);
        }
        if (status === 429) {
          rateLimited += 1;
          if (rateLimiter !== null) rateLimiter.onRateLimit(retryAfterMs(response, maxDelayMs));
        }
        const suffix = attempt === 0 ? '' : ` after ${attempt + 1} attempts`;
        failure = status === 429
          ? {
            code: API_SKILL_ERRORS.PLANNER_HTTP,
            message: `tool call endpoint rate limited (HTTP 429)${suffix}`,
          }
          : {
            code: API_SKILL_ERRORS.PLANNER_HTTP,
            message: `tool call endpoint returned HTTP ${status}${suffix}`,
          };
      } catch (error) {
        if (error instanceof PlannerError) throw error;
        const reason = controller.signal.aborted ? `timed out after ${timeoutMs}ms` : `failed: ${String(error)}`;
        const suffix = attempt === 0 ? '' : ` (attempt ${attempt + 1})`;
        failure = { code: API_SKILL_ERRORS.PLANNER_HTTP, message: `tool call request ${reason}${suffix}` };
        response = null;
      } finally {
        clearTimeout(timer);
      }
      if (failure === null || attempt >= maxRetries) {
        throw new PlannerError(failure!.code, failure!.message);
      }
      if (maxRequests !== null && requests >= maxRequests) {
        throw new PlannerError(API_SKILL_ERRORS.BUDGET, `tool call request budget of ${maxRequests} is exhausted`);
      }
      retries += 1;
      await sleep(retryDelayMs(response, attempt, policy, random));
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'tool call response is not JSON');
    }
    const root: Record<string, unknown> = isObject(data) ? data : {};
    const choice: unknown = Array.isArray(root.choices) ? root.choices[0] : null;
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
    const rawCalls: readonly unknown[] = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const calls = Object.freeze(rawCalls.map((raw: unknown, index: number) => parseToolCall(raw, index)));
    toolCalls += calls.length;
    const usage = isObject(root.usage) ? root.usage : {};
    const prompt = typeof usage.prompt_tokens === 'number' && Number.isFinite(usage.prompt_tokens)
      ? usage.prompt_tokens : 0;
    const completion = typeof usage.completion_tokens === 'number' && Number.isFinite(usage.completion_tokens)
      ? usage.completion_tokens : 0;
    const total = typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)
      ? usage.total_tokens : prompt + completion;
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
      finishReason: isObject(choice) && typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
      usage: Object.freeze({ promptTokens: prompt, completionTokens: completion, totalTokens: total }),
    });
  }

  return Object.freeze({ schema: API_SKILL_TOOL_CALL_SCHEMA, provider: providerName, model: modelName, call, stats });
}
