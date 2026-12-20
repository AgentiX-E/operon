// Provider-agnostic OpenAI-compatible chat planner for API skills.
//
// The planner contract (`planSkill`) receives `{ provider, model, propose }`;
// this adapter builds that object for any endpoint that speaks the
// `/chat/completions` request shape (OpenAI, DeepSeek, Zhipu and compatible
// gateways) without importing a vendor SDK or logging the API key. The model
// output is returned raw to `planSkill`, which parses, validates and falls
// back to the deterministic composer when the proposal is not a valid skill.

import {
  API_SKILL_ERRORS, PlannerError, inputError, isObject,
} from './internal.mjs';

export const API_SKILL_HTTP_PLANNER_SCHEMA = 'operon.apiskill.planner-http/v1';
export const HTTP_PLANNER_DEFAULTS = Object.freeze({
  provider: 'openai-compatible',
  path: '/chat/completions',
  timeoutMs: 30000,
  maxResponseBytes: 1048576,
  maxTokens: 4096,
  temperature: 0,
  responseFormat: true,
});

const SYSTEM_PROMPT = 'You are an API skill planner. Return one JSON object matching the requested skill schema. '
  + 'Use only operationIds from the catalog, bind inputs and earlier step outputs with template expressions, '
  + 'and never write inline code, credentials or literal secrets.';

function positiveInt(value, label) {
  if (!Number.isInteger(value) || value < 1) throw inputError(`${label} must be a positive integer`);
}

function buildUrl(baseUrl, path) {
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

function normalizeHeaders(raw) {
  const normalized = {};
  if (raw === undefined) return normalized;
  if (!isObject(raw)) throw inputError('headers must be an object');
  for (const [name, value] of Object.entries(raw)) {
    if (name.trim() === '' || typeof value !== 'string' || value.trim() === ''
      || /[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      throw inputError('headers must map non-empty names to single-line non-empty strings');
    }
    normalized[name.toLowerCase()] = value;
  }
  return normalized;
}

function parseContent(content) {
  if (isObject(content)) return content;
  if (typeof content !== 'string') {
    throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'planner response has no message content');
  }
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end < start) {
    throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'planner message content is not a JSON object');
  }
  try {
    return JSON.parse(content.slice(start, end + 1));
  } catch {
    throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'planner message content is not valid JSON');
  }
}

/**
 * Build a planner from an OpenAI-compatible chat-completions endpoint.
 * Required: `model`, `baseUrl`. Optional: `provider`, `path`, `apiKey`,
 * `headers`, `timeoutMs`, `maxResponseBytes`, `maxTokens`, `temperature`,
 * `responseFormat`, `fetchImpl`.
 */
export function createOpenAICompatiblePlanner(options = {}) {
  if (!isObject(options)) throw inputError('createOpenAICompatiblePlanner needs an options object');
  const provider = options.provider === undefined ? HTTP_PLANNER_DEFAULTS.provider : options.provider;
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
  const path = options.path === undefined ? HTTP_PLANNER_DEFAULTS.path : options.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('#')) {
    throw inputError('path must start with / and contain no query or fragment');
  }
  const url = buildUrl(baseUrl.trim(), path);
  const apiKey = options.apiKey;
  if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.trim() === '')) {
    throw inputError('apiKey must be a non-empty string when provided');
  }
  const timeoutMs = options.timeoutMs === undefined ? HTTP_PLANNER_DEFAULTS.timeoutMs : options.timeoutMs;
  positiveInt(timeoutMs, 'timeoutMs');
  const maxResponseBytes = options.maxResponseBytes === undefined
    ? HTTP_PLANNER_DEFAULTS.maxResponseBytes : options.maxResponseBytes;
  positiveInt(maxResponseBytes, 'maxResponseBytes');
  const maxTokens = options.maxTokens === undefined ? HTTP_PLANNER_DEFAULTS.maxTokens : options.maxTokens;
  positiveInt(maxTokens, 'maxTokens');
  const temperature = options.temperature === undefined ? HTTP_PLANNER_DEFAULTS.temperature : options.temperature;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw inputError('temperature must be a number in [0, 2]');
  }
  const responseFormat = options.responseFormat === undefined
    ? HTTP_PLANNER_DEFAULTS.responseFormat : options.responseFormat;
  if (typeof responseFormat !== 'boolean') throw inputError('responseFormat must be a boolean');
  const fetchImpl = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (typeof fetchImpl !== 'function') throw inputError('fetchImpl must be a function');

  const requestHeaders = { ...normalizeHeaders(options.headers), 'content-type': 'application/json' };
  if (apiKey !== undefined) requestHeaders.authorization = `Bearer ${apiKey.trim()}`;

  async function propose(request) {
    if (!isObject(request)) throw inputError('planner propose needs a request object');
    const payload = {
      model: modelName,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: JSON.stringify({ task: request.task, skillSchema: request.skillSchema, catalog: request.catalog }),
        },
      ],
      temperature,
      max_tokens: maxTokens,
    };
    if (responseFormat) payload.response_format = { type: 'json_object' };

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
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_HTTP,
          `planner endpoint returned HTTP ${response.status}`);
      }
      text = await response.text();
    } catch (error) {
      if (error instanceof PlannerError) throw error;
      const reason = controller.signal.aborted ? `timed out after ${timeoutMs}ms` : `failed: ${String(error)}`;
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_HTTP, `planner request ${reason}`);
    } finally {
      clearTimeout(timer);
    }
    if (Buffer.byteLength(text, 'utf8') > maxResponseBytes) {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE,
        `planner response exceeds ${maxResponseBytes} bytes`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'planner response is not JSON');
    }
    const choice = isObject(data) && Array.isArray(data.choices) ? data.choices[0] : null;
    const message = isObject(choice) && isObject(choice.message) ? choice.message : null;
    return parseContent(message === null ? null : message.content);
  }

  return Object.freeze({ schema: API_SKILL_HTTP_PLANNER_SCHEMA, provider: providerName, model: modelName, propose });
}
