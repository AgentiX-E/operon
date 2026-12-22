// Provider-agnostic OpenAI-compatible chat planner for API skills.
//
// The planner contract (`planSkill`) receives `{ provider, model, propose }`;
// this adapter builds that object for any endpoint that speaks the
// `/chat/completions` request shape (OpenAI, DeepSeek, Zhipu and compatible
// gateways) without importing a vendor SDK or logging the API key. The model
// output is returned raw to `planSkill`, which parses, validates and falls
// back to the deterministic composer when the proposal is not a valid skill.

import {
  API_SKILL_ERRORS, PlannerError, inputError, isObject, readBoundedText, cancelResponseBody,
} from './internal.js';
import type { ResponseLike } from './internal.js';
import {
  API_SKILL_PLANNER_PROMPT, buildEndpointUrl, normalizeHttpHeaders,
  normalizePlannerRepairInput, plannerUserContent, positiveIntOption,
} from './chat.js';
import type { HttpPlanner } from '../types.js';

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

interface FetchResponse extends ResponseLike {
  status: number;
}

type FetchLike = (url: string, init: RequestInit) => Promise<FetchResponse>;

interface OpenAICompatiblePlannerOptions {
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
  responseFormat?: unknown;
  fetchImpl?: unknown;
}

function isFetchLike(value: unknown): value is FetchLike {
  return typeof value === 'function';
}

function parseContent(content: unknown): Record<string, unknown> {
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
    return JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>;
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
export function createOpenAICompatiblePlanner(options: OpenAICompatiblePlannerOptions = {}): HttpPlanner {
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
  const url = buildEndpointUrl(baseUrl.trim(), path);
  const apiKey = options.apiKey;
  if (apiKey !== undefined && (typeof apiKey !== 'string' || apiKey.trim() === '')) {
    throw inputError('apiKey must be a non-empty string when provided');
  }
  const timeoutMs = positiveIntOption(
    options.timeoutMs === undefined ? HTTP_PLANNER_DEFAULTS.timeoutMs : options.timeoutMs, 'timeoutMs',
  );
  const maxResponseBytes = positiveIntOption(
    options.maxResponseBytes === undefined ? HTTP_PLANNER_DEFAULTS.maxResponseBytes : options.maxResponseBytes,
    'maxResponseBytes',
  );
  const maxTokens = positiveIntOption(
    options.maxTokens === undefined ? HTTP_PLANNER_DEFAULTS.maxTokens : options.maxTokens, 'maxTokens',
  );
  const rawTemperature = options.temperature === undefined ? HTTP_PLANNER_DEFAULTS.temperature : options.temperature;
  if (typeof rawTemperature !== 'number' || !Number.isFinite(rawTemperature) || rawTemperature < 0 || rawTemperature > 2) {
    throw inputError('temperature must be a number in [0, 2]');
  }
  const temperature = rawTemperature;
  const rawResponseFormat = options.responseFormat === undefined
    ? HTTP_PLANNER_DEFAULTS.responseFormat : options.responseFormat;
  if (typeof rawResponseFormat !== 'boolean') throw inputError('responseFormat must be a boolean');
  const responseFormat = rawResponseFormat;
  const rawFetchImpl = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (!isFetchLike(rawFetchImpl)) throw inputError('fetchImpl must be a function');
  const fetchImpl: FetchLike = rawFetchImpl;

  const requestHeaders: Record<string, string> = { ...normalizeHttpHeaders(options.headers), 'content-type': 'application/json' };
  if (apiKey !== undefined) requestHeaders.authorization = `Bearer ${apiKey.trim()}`;

  async function send(userContent: string): Promise<Record<string, unknown>> {
    const payload: {
      model: string;
      messages: Array<{ role: string; content: string }>;
      temperature: number;
      max_tokens: number;
      response_format?: { type: 'json_object' };
    } = {
      model: modelName,
      messages: [
        { role: 'system', content: API_SKILL_PLANNER_PROMPT },
        { role: 'user', content: userContent },
      ],
      temperature,
      max_tokens: maxTokens,
    };
    if (responseFormat) payload.response_format = { type: 'json_object' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let text: string;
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
          `planner endpoint returned HTTP ${response.status}`);
      }
      const bounded = await readBoundedText(response, maxResponseBytes);
      if (bounded.exceeded) {
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE,
          `planner response exceeds ${maxResponseBytes} bytes`);
      }
      text = bounded.text;
    } catch (error) {
      if (error instanceof PlannerError) throw error;
      const reason = controller.signal.aborted ? `timed out after ${timeoutMs}ms` : `failed: ${String(error)}`;
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_HTTP, `planner request ${reason}`);
    } finally {
      clearTimeout(timer);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'planner response is not JSON');
    }
    const root: Record<string, unknown> = isObject(data) ? data : {};
    const choice: unknown = Array.isArray(root.choices) ? root.choices[0] : null;
    const message = isObject(choice) && isObject(choice.message) ? choice.message : null;
    const finishReason = isObject(choice) && typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
    try {
      return parseContent(message === null ? null : message.content);
    } catch (error) {
      if (finishReason === 'length') {
        const detail = (error as Error).message;
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, `${detail} (finish_reason=length)`);
      }
      throw error;
    }
  }

  async function propose(request: unknown): Promise<Record<string, unknown>> {
    if (!isObject(request)) throw inputError('planner propose needs a request object');
    return send(plannerUserContent(request));
  }

  async function repair(input: unknown): Promise<Record<string, unknown>> {
    const { request, previous, errors } = normalizePlannerRepairInput(input);
    return send(plannerUserContent(request, { previous, errors }));
  }

  return Object.freeze({
    schema: API_SKILL_HTTP_PLANNER_SCHEMA, provider: providerName, model: modelName, propose, repair,
  });
}
