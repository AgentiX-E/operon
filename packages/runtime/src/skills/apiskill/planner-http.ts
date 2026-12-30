// Provider-agnostic OpenAI-compatible chat planner for API skills.
//
// The planner contract (`planSkill`) receives `{ provider, model, propose }`;
// this adapter builds that object for any endpoint that speaks the
// `/chat/completions` request shape (OpenAI, DeepSeek, Zhipu and compatible
// gateways) without importing a vendor SDK or logging the API key. HTTP 429
// and 5xx responses honour Retry-After and back off exponentially with jitter
// before failing. The model output is returned raw to `planSkill`, which
// parses, validates and falls back to the deterministic composer when the
// proposal is not a valid skill.

import {
  API_SKILL_ERRORS, PlannerError, inputError, isObject, readBoundedText, cancelResponseBody,
} from './internal.js';
import type { ResponseLike } from './internal.js';
import {
  API_SKILL_PLANNER_PROMPT, buildEndpointUrl, normalizeHttpHeaders,
  normalizePlannerRepairInput, plannerUserContent, positiveIntOption,
} from './chat.js';
import { RETRY_DEFAULTS, nonNegativeIntOption, retryDelayMs } from './retry.js';
import type { RetryPolicy } from './retry.js';
import {
  beginLlmCall, completeLlmCall, failLlmCall, normalizeLlmPurpose, rateLimitedLlmCall,
  refusalLlmCall, resolveLlmObservability, retryLlmCall,
} from './llm-telemetry.js';
import type { LlmCallTrace, LlmPurpose, LlmRetryReason } from './llm-telemetry.js';
import type { Observability } from '../../observability/emit.js';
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
  ...RETRY_DEFAULTS,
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
  maxRetries?: unknown;
  baseDelayMs?: unknown;
  maxDelayMs?: unknown;
  sleep?: unknown;
  random?: unknown;
  purpose?: unknown;
  observability?: unknown;
}

type SleepImpl = (ms: number) => unknown;
type RandomImpl = () => number;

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
 * `responseFormat`, `fetchImpl`, `maxRetries`, `baseDelayMs`, `maxDelayMs`,
 * `sleep`, `random`.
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
  const defaultPurpose = normalizeLlmPurpose(options.purpose, 'planner');
  const observability: Observability | null = resolveLlmObservability(options.observability);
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
  const maxRetries = nonNegativeIntOption(
    options.maxRetries === undefined ? HTTP_PLANNER_DEFAULTS.maxRetries : options.maxRetries, 'maxRetries',
  );
  const baseDelayMs = nonNegativeIntOption(
    options.baseDelayMs === undefined ? HTTP_PLANNER_DEFAULTS.baseDelayMs : options.baseDelayMs, 'baseDelayMs',
  );
  const maxDelayMs = positiveIntOption(
    options.maxDelayMs === undefined ? HTTP_PLANNER_DEFAULTS.maxDelayMs : options.maxDelayMs, 'maxDelayMs',
  );
  const rawSleep = options.sleep === undefined
    ? (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); })
    : options.sleep;
  if (typeof rawSleep !== 'function') throw inputError('sleep must be a function');
  const sleep = rawSleep as SleepImpl;
  const rawRandom = options.random === undefined ? Math.random : options.random;
  if (typeof rawRandom !== 'function') throw inputError('random must be a function');
  const random = rawRandom as RandomImpl;
  const policy: RetryPolicy = { maxRetries, baseDelayMs, maxDelayMs };

  const requestHeaders: Record<string, string> = { ...normalizeHttpHeaders(options.headers), 'content-type': 'application/json' };
  if (apiKey !== undefined) requestHeaders.authorization = `Bearer ${apiKey.trim()}`;

  async function send(userContent: string, purpose: LlmPurpose): Promise<Record<string, unknown>> {
    const { trace, verdict } = beginLlmCall(observability, {
      provider: providerName, model: modelName, purpose, maxTokens, temperature,
    });
    if (!verdict.allow) {
      refusalLlmCall(observability, trace, verdict.code);
      throw new PlannerError(verdict.code, 'planner call denied by pipeline hook');
    }
    let result: PlannerAttempt;
    try {
      result = await sendAttempts(userContent, trace);
    } catch (error) {
      failLlmCall(observability, trace, error instanceof PlannerError ? error.code : API_SKILL_ERRORS.PLANNER_HTTP);
      throw error;
    }
    completeLlmCall(observability, trace, {
      finishReason: result.finishReason,
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
    });
    return result.parsed;
  }

  interface PlannerAttempt {
    readonly parsed: Record<string, unknown>;
    readonly finishReason: string | null;
    readonly promptTokens: number;
    readonly completionTokens: number;
  }

  async function sendAttempts(userContent: string, trace: LlmCallTrace): Promise<PlannerAttempt> {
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

    let text = '';
    for (let attempt = 0; ; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response: FetchResponse | null = null;
      let failure: string | null = null;
      let retryReason: LlmRetryReason | null = null;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (response.status >= 200 && response.status < 300) {
          const bounded = await readBoundedText(response, maxResponseBytes);
          if (bounded.exceeded) {
            throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE,
              `planner response exceeds ${maxResponseBytes} bytes`);
          }
          text = bounded.text;
          break;
        }
        const status = response.status;
        await cancelResponseBody(response);
        if (status !== 429 && status < 500) {
          throw new PlannerError(API_SKILL_ERRORS.PLANNER_HTTP,
            `planner endpoint returned HTTP ${status}`);
        }
        if (status === 429) {
          retryReason = '429';
          rateLimitedLlmCall(observability, trace);
        } else {
          retryReason = '5xx';
        }
        const suffix = attempt === 0 ? '' : ` after ${attempt + 1} attempts`;
        failure = status === 429
          ? `planner endpoint rate limited (HTTP 429)${suffix}`
          : `planner endpoint returned HTTP ${status}${suffix}`;
      } catch (error) {
        if (error instanceof PlannerError) throw error;
        if (controller.signal.aborted) retryReason = 'timeout';
        const reason = controller.signal.aborted ? `timed out after ${timeoutMs}ms` : `failed: ${String(error)}`;
        const suffix = attempt === 0 ? '' : ` (attempt ${attempt + 1})`;
        failure = `planner request ${reason}${suffix}`;
        response = null;
      } finally {
        clearTimeout(timer);
      }
      if (failure === null || attempt >= maxRetries) {
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_HTTP, failure!);
      }
      if (retryReason !== null) retryLlmCall(observability, trace, retryReason);
      await sleep(retryDelayMs(response, attempt, policy, random));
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
    let parsed: Record<string, unknown>;
    try {
      parsed = parseContent(message === null ? null : message.content);
    } catch (error) {
      if (finishReason === 'length') {
        const detail = (error as Error).message;
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, `${detail} (finish_reason=length)`);
      }
      throw error;
    }
    const usage = isObject(root.usage) ? root.usage : {};
    const promptTokens = typeof usage.prompt_tokens === 'number' && Number.isFinite(usage.prompt_tokens)
      ? usage.prompt_tokens : 0;
    const completionTokens = typeof usage.completion_tokens === 'number' && Number.isFinite(usage.completion_tokens)
      ? usage.completion_tokens : 0;
    return { parsed, finishReason, promptTokens, completionTokens };
  }

  async function propose(request: unknown): Promise<Record<string, unknown>> {
    if (!isObject(request)) throw inputError('planner propose needs a request object');
    return send(plannerUserContent(request), defaultPurpose);
  }

  async function repair(input: unknown): Promise<Record<string, unknown>> {
    const { request, previous, errors } = normalizePlannerRepairInput(input);
    return send(plannerUserContent(request, { previous, errors }), 'repair');
  }

  return Object.freeze({
    schema: API_SKILL_HTTP_PLANNER_SCHEMA, provider: providerName, model: modelName, propose, repair,
  });
}
