// Provider-agnostic OpenAI-compatible chat client with a hard token budget.
//
// Any endpoint that speaks `/chat/completions` (DeepSeek, Zhipu, OpenAI or a
// compatible gateway) can drive the planner and the semantic judge through this
// one client. Every request and every token is counted before the next call is
// allowed, so a benchmark cannot run past its stated budget: exhausting either
// limit throws `E_APISKILL_BUDGET` before the network is touched. The API key
// only enters the request header and never appears in errors, stats or output.

import {
  API_SKILL_ERRORS, PlannerError, inputError, isObject, readBoundedText, cancelResponseBody,
} from './internal.mjs';

export const API_SKILL_CHAT_SCHEMA = 'operon.apiskill.chat/v1';
export const CHAT_DEFAULTS = Object.freeze({
  provider: 'openai-compatible',
  path: '/chat/completions',
  timeoutMs: 30000,
  maxResponseBytes: 1048576,
  maxTokens: 4096,
  temperature: 0,
  responseFormat: true,
});

export function positiveIntOption(value, label) {
  if (!Number.isInteger(value) || value < 1) throw inputError(`${label} must be a positive integer`);
  return value;
}

export function buildEndpointUrl(baseUrl, path) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw inputError('baseUrl must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw inputError('baseUrl must use http or https');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw inputError('baseUrl must not embed credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw inputError('baseUrl must not include a query or fragment');
  }
  let trimmed = baseUrl;
  while (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
  return `${trimmed}${path}`;
}

export function normalizeHttpHeaders(raw) {
  const normalized = {};
  if (raw === undefined) return normalized;
  if (!isObject(raw)) throw inputError('headers must be an object');
  for (const [name, value] of Object.entries(raw)) {
    if (name.trim() === '' || typeof value !== 'string' || value.trim() === ''
      || /[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      throw inputError('headers must map non-empty names to single-line non-empty strings');
    }
    Object.defineProperty(normalized, name.toLowerCase(), {
      value, enumerable: true, writable: true, configurable: true,
    });
  }
  return normalized;
}

/** Parse a JSON object out of chat content (object or text around one object). */
export function extractJsonObject(content) {
  if (isObject(content)) return content;
  if (typeof content !== 'string') {
    throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'chat response has no message content');
  }
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end < start) {
    throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'chat message content is not a JSON object');
  }
  try {
    return JSON.parse(content.slice(start, end + 1));
  } catch {
    throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'chat message content is not valid JSON');
  }
}

function validTemperature(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2;
}

/**
 * Build a chat client. Required: `model`, `baseUrl`. Optional: `provider`,
 * `path`, `apiKey`, `headers`, `timeoutMs`, `maxResponseBytes`, `maxTokens`,
 * `temperature`, `responseFormat`, `fetchImpl`, `maxRequests`, `maxTotalTokens`.
 */
export function createChatClient(options = {}) {
  if (!isObject(options)) throw inputError('createChatClient needs an options object');
  const provider = options.provider === undefined ? CHAT_DEFAULTS.provider : options.provider;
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
  const path = options.path === undefined ? CHAT_DEFAULTS.path : options.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('#')) {
    throw inputError('path must start with / and contain no query or fragment');
  }
  const url = buildEndpointUrl(baseUrl.trim(), path);
  const apiKey = options.apiKey;
  if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.trim() === '')) {
    throw inputError('apiKey must be a non-empty string when provided');
  }
  const timeoutMs = positiveIntOption(
    options.timeoutMs === undefined ? CHAT_DEFAULTS.timeoutMs : options.timeoutMs, 'timeoutMs',
  );
  const maxResponseBytes = positiveIntOption(
    options.maxResponseBytes === undefined ? CHAT_DEFAULTS.maxResponseBytes : options.maxResponseBytes,
    'maxResponseBytes',
  );
  const maxTokens = positiveIntOption(
    options.maxTokens === undefined ? CHAT_DEFAULTS.maxTokens : options.maxTokens, 'maxTokens',
  );
  const temperature = options.temperature === undefined ? CHAT_DEFAULTS.temperature : options.temperature;
  if (!validTemperature(temperature)) throw inputError('temperature must be a number in [0, 2]');
  const responseFormat = options.responseFormat === undefined
    ? CHAT_DEFAULTS.responseFormat : options.responseFormat;
  if (typeof responseFormat !== 'boolean') throw inputError('responseFormat must be a boolean');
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

  const stats = () => Object.freeze({
    schema: API_SKILL_CHAT_SCHEMA,
    provider: providerName,
    model: modelName,
    requests,
    promptTokens,
    completionTokens,
    totalTokens,
    maxRequests,
    maxTotalTokens,
    remainingRequests: maxRequests === null ? null : Math.max(0, maxRequests - requests),
    remainingTokens: maxTotalTokens === null ? null : Math.max(0, maxTotalTokens - totalTokens),
  });

  async function chat(messages, callOptions = {}) {
    if (!Array.isArray(messages) || messages.length === 0
      || !messages.every((message) => isObject(message) && typeof message.role === 'string'
        && message.role !== '' && typeof message.content === 'string')) {
      throw inputError('chat needs a non-empty array of { role, content } messages');
    }
    if (!isObject(callOptions)) throw inputError('chat options must be an object');
    const callMaxTokens = callOptions.maxTokens === undefined
      ? maxTokens : positiveIntOption(callOptions.maxTokens, 'maxTokens');
    const callTemperature = callOptions.temperature === undefined ? temperature : callOptions.temperature;
    if (!validTemperature(callTemperature)) throw inputError('temperature must be a number in [0, 2]');
    const callResponseFormat = callOptions.responseFormat === undefined
      ? responseFormat : callOptions.responseFormat;
    if (typeof callResponseFormat !== 'boolean') throw inputError('responseFormat must be a boolean');
    if (maxRequests !== null && requests >= maxRequests) {
      throw new PlannerError(API_SKILL_ERRORS.BUDGET, `chat request budget of ${maxRequests} is exhausted`);
    }
    if (maxTotalTokens !== null && totalTokens >= maxTotalTokens) {
      throw new PlannerError(API_SKILL_ERRORS.BUDGET, `chat token budget of ${maxTotalTokens} is exhausted`);
    }

    const payload = {
      model: modelName, messages, temperature: callTemperature, max_tokens: callMaxTokens,
    };
    if (callResponseFormat) payload.response_format = { type: 'json_object' };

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
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_HTTP, `chat endpoint returned HTTP ${response.status}`);
      }
      const bounded = await readBoundedText(response, maxResponseBytes);
      if (bounded.exceeded) {
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, `chat response exceeds ${maxResponseBytes} bytes`);
      }
      text = bounded.text;
    } catch (error) {
      if (error instanceof PlannerError) throw error;
      const reason = controller.signal.aborted ? `timed out after ${timeoutMs}ms` : `failed: ${String(error)}`;
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_HTTP, `chat request ${reason}`);
    } finally {
      clearTimeout(timer);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'chat response is not JSON');
    }
    const choice = isObject(data) && Array.isArray(data.choices) ? data.choices[0] : null;
    const message = isObject(choice) && isObject(choice.message) ? choice.message : null;
    if (message === null || (typeof message.content !== 'string' && !isObject(message.content))) {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'chat response has no message content');
    }
    const usage = isObject(data.usage) ? data.usage : {};
    const prompt = Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : 0;
    const completion = Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : 0;
    const total = Number.isFinite(usage.total_tokens) ? usage.total_tokens : prompt + completion;
    requests += 1;
    promptTokens += prompt;
    completionTokens += completion;
    totalTokens += total;
    return Object.freeze({
      schema: API_SKILL_CHAT_SCHEMA,
      provider: providerName,
      model: modelName,
      content: message.content,
      finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
      usage: Object.freeze({ promptTokens: prompt, completionTokens: completion, totalTokens: total }),
    });
  }

  return Object.freeze({ schema: API_SKILL_CHAT_SCHEMA, provider: providerName, model: modelName, chat, stats });
}

// The skill document shape is proprietary to this package, so the prompt must
// state it instead of saying "the requested skill schema": a model that has
// only the schema identifier guesses a different JSON shape and every proposal
// fails validation. This is the exact contract `validateSkill` enforces.
export const API_SKILL_PLANNER_REMINDER = 'Copy every step operationId verbatim from catalog.operations[].operationId, '
  + 'including any METHOD_ prefix; do not invent, shorten or rename ids. '
  + 'Plan every step the instruction requires; repeat an operation only with different arguments.';

export const API_SKILL_PLANNER_REPAIR_REMINDER = 'The previous proposal failed validation. Return the complete '
  + 'corrected skill document as one JSON object only, fixing every listed error and changing nothing else that was valid.';

export const API_SKILL_PLANNER_PROMPT = 'You are an API skill planner. Reply with one JSON object only, '
  + 'a skill document with exactly this shape: {"schema":"operon.apiskill.skill/v1","name":"<short-slug>",'
  + '"version":"0.1.0","task":"<the task text>","environmentParameter":"ENVIRONMENT",'
  + '"inputs":{"<inputName>":{"type":"string"}},"steps":[{"stepId":"<unique-slug>",'
  + '"operationId":"<catalog operationId>","method":"<catalog method>","path":"<catalog pathTemplate>",'
  + '"safety":"read","inputs":{"path":{"<param>":"{{input.<name>}}"},"query":{},"body":{}},'
  + '"extract":{"outputs":{"id":"body.id"}}}]}. '
  + 'Rules: every step names an operation from catalog.operations with its exact operationId copied verbatim including any METHOD_ prefix (for example GET_search-collection), method and pathTemplate '
  + '(never invent an id or path); every {param} in pathTemplate is a key of that step inputs.path with value '
  + '"{{input.<name>}}" or "{{steps.<earlierStepId>.outputs.<outputName>}}"; required query parameters and bodyFields '
  + 'are bound the same way; every "{{input.<name>}}" appears in skill.inputs; a "{{steps....}}" reference only names '
  + 'an output declared by an earlier step extract.outputs; steps run in array order; safety is "read" for GET/HEAD '
  + 'and "write" otherwise; extract.outputs maps output names to response body paths such as "body.id" or '
  + '"body.results.0.id"; never include inline code, scripts, credentials or literal secrets. '
  + 'Plan the fewest steps that achieve the instruction and nothing else. A step is required when the instruction '
  + 'asks for its effect, when it identifies the resource or value a later step operates on, or when a later step '
  + 'consumes a value only that step returns; never skip such a step to shorten the plan. Omit only calls whose '
  + 'result is unused and whose side effect the instruction does not ask for; never repeat the same operation with '
  + 'the same arguments. Choose the operation whose path, summary and parameters match the requested resource; a '
  + 'generic search or discover endpoint does not replace an endpoint scoped to the resource the instruction names '
  + '(for example the user\'s own playlists or a resource\'s credits).';

// Validate and normalize a planner repair input shared by the chat and HTTP
// planners, so both expose the same reflection contract to `planSkill`.
export function normalizePlannerRepairInput(input) {
  if (!isObject(input) || !isObject(input.request) || !isObject(input.previous)
    || !Array.isArray(input.errors) || input.errors.length === 0) {
    throw inputError('planner repair needs { request, previous, errors }');
  }
  const errors = input.errors.map((entry) => {
    if (!isObject(entry) || typeof entry.code !== 'string' || entry.code === ''
      || typeof entry.message !== 'string' || entry.message === '') {
      throw inputError('planner repair errors carry non-empty code and message strings');
    }
    return { ...entry };
  });
  return { request: input.request, previous: input.previous, errors };
}

// Build the user message content for an initial proposal or a repair round.
export function plannerUserContent(request, repair) {
  const body = {
    task: request.task,
    skillSchema: request.skillSchema,
    catalog: request.catalog,
    reminder: API_SKILL_PLANNER_REMINDER,
  };
  if (repair !== undefined) {
    body.repair = {
      reminder: API_SKILL_PLANNER_REPAIR_REMINDER,
      previous: repair.previous,
      errors: repair.errors,
    };
  }
  return JSON.stringify(body);
}

function plannerParseReply(response) {
  try {
    return extractJsonObject(response.content);
  } catch (error) {
    // A reasoning model that spends the whole per-call budget on analysis
    // returns truncated or empty content; name that cause explicitly so a
    // parse failure is not mistaken for a model that cannot follow JSON.
    if (response.finishReason === 'length') {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, `${error.message} (finish_reason=length)`);
    }
    throw error;
  }
}

/**
 * Wrap a chat client as the `{ provider, model, propose(request), repair(input) }`
 * planner contract consumed by `planSkill`.
 */
export function createChatPlanner(client, options = {}) {
  if (!isObject(client) || typeof client.chat !== 'function' || typeof client.model !== 'string'
    || client.model === '') {
    throw inputError('createChatPlanner needs a chat client');
  }
  if (!isObject(options)) throw inputError('createChatPlanner options must be an object');
  const provider = options.provider === undefined ? client.provider : options.provider;
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw inputError('provider must be a non-empty string');
  }
  const systemPrompt = options.systemPrompt === undefined ? API_SKILL_PLANNER_PROMPT : options.systemPrompt;
  if (typeof systemPrompt !== 'string' || systemPrompt.trim() === '') {
    throw inputError('systemPrompt must be a non-empty string');
  }
  const maxTokens = options.maxTokens === undefined ? undefined : positiveIntOption(options.maxTokens, 'maxTokens');
  async function propose(request) {
    if (!isObject(request)) throw inputError('planner propose needs a request object');
    const callOptions = {};
    if (maxTokens !== undefined) callOptions.maxTokens = maxTokens;
    const response = await client.chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: plannerUserContent(request) },
    ], callOptions);
    return plannerParseReply(response);
  }
  async function repair(input) {
    const { request, previous, errors } = normalizePlannerRepairInput(input);
    const callOptions = {};
    if (maxTokens !== undefined) callOptions.maxTokens = maxTokens;
    const response = await client.chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: plannerUserContent(request, { previous, errors }) },
    ], callOptions);
    return plannerParseReply(response);
  }
  return Object.freeze({ provider: provider.trim(), model: client.model, propose, repair });
}
