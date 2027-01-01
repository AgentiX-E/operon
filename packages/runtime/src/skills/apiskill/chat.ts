// Provider-agnostic OpenAI-compatible chat client with a hard token budget.
//
// Any endpoint that speaks `/chat/completions` (DeepSeek, Zhipu, OpenAI or a
// compatible gateway) can drive the planner and the semantic judge through this
// one client. Every request and every token is counted before the next call is
// allowed, so a benchmark cannot run past its stated budget: exhausting either
// limit throws `E_APISKILL_BUDGET` before the network is touched. HTTP 429 is
// a rate limit, not an exhausted account: the client honours Retry-After and
// backs off exponentially with jitter, counting every retry in its stats. The
// API key only enters the request header and never appears in errors, stats or
// output.

import {
  API_SKILL_ERRORS, PlannerError, inputError, isObject, readBoundedText, cancelResponseBody,
} from './internal.js';
import type { ResponseLike } from './internal.js';
import {
  RETRY_DEFAULTS, nonNegativeIntOption, retryAfterMs, retryDelayMs,
} from './retry.js';
import type { RetryPolicy } from './retry.js';
import { resolveRateLimiter } from './rate-limit.js';
import {
  beginLlmCall, completeLlmCall, failLlmCall, normalizeLlmPurpose, rateLimitedLlmCall,
  refusalLlmCall, resolveLlmObservability, retryLlmCall,
} from './llm-telemetry.js';
import type { LlmRetryReason } from './llm-telemetry.js';
import type { Observability } from '../../observability/emit.js';
import type { ChatClient, ChatResult, ChatStats } from '../types.js';

export const API_SKILL_CHAT_SCHEMA = 'operon.apiskill.chat/v1';
export const CHAT_DEFAULTS = Object.freeze({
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

interface ChatClientOptions {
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
  maxRequests?: unknown;
  maxTotalTokens?: unknown;
  maxRetries?: unknown;
  baseDelayMs?: unknown;
  maxDelayMs?: unknown;
  sleep?: unknown;
  random?: unknown;
  rateLimiter?: unknown;
  purpose?: unknown;
  observability?: unknown;
}

type SleepImpl = (ms: number) => unknown;
type RandomImpl = () => number;

interface PlannerChatReply {
  content: unknown;
  finishReason?: unknown;
}

interface PlannerChatClient {
  provider?: unknown;
  model: string;
  chat(
    messages: ReadonlyArray<{ role: string; content: string }>,
    options?: { maxTokens?: number },
  ): Promise<PlannerChatReply>;
}

interface NormalizedPlannerRepairInput {
  request: Record<string, unknown>;
  previous: Record<string, unknown>;
  errors: Array<Record<string, unknown>>;
}

interface ChatPlannerResult {
  provider: string;
  model: string;
  propose(request: unknown): Promise<Record<string, unknown>>;
  repair(input: unknown): Promise<Record<string, unknown>>;
}

interface ChatPlannerOptions {
  provider?: unknown;
  systemPrompt?: unknown;
  maxTokens?: unknown;
}

function isFetchLike(value: unknown): value is FetchLike {
  return typeof value === 'function';
}

export function positiveIntOption(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw inputError(`${label} must be a positive integer`);
  }
  return value;
}

export function buildEndpointUrl(baseUrl: string, path: string): string {
  let parsed: URL;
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

export function normalizeHttpHeaders(raw: unknown): Record<string, string> {
  const normalized: Record<string, string> = {};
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
export function extractJsonObject(content: unknown): Record<string, unknown> {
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
    return JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'chat message content is not valid JSON');
  }
}

function validTemperature(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2;
}

/**
 * Build a chat client. Required: `model`, `baseUrl`. Optional: `provider`,
 * `path`, `apiKey`, `headers`, `timeoutMs`, `maxResponseBytes`, `maxTokens`,
 * `temperature`, `responseFormat`, `fetchImpl`, `maxRequests`, `maxTotalTokens`.
 */
export function createChatClient(options: ChatClientOptions = {}): ChatClient {
  if (!isObject(options)) throw inputError('createChatClient needs an options object');
  const provider = options.provider === undefined ? CHAT_DEFAULTS.provider : options.provider;
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw inputError('provider must be a non-empty string');
  }
  const providerName = provider.trim();
  const model = options.model;
  if (typeof model !== 'string' || model.trim() === '') throw inputError('model must be a non-empty string');
  const modelName = model.trim();
  const defaultPurpose = normalizeLlmPurpose(options.purpose, 'chat');
  const observability: Observability | null = resolveLlmObservability(options.observability);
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
  const rawTemperature = options.temperature === undefined ? CHAT_DEFAULTS.temperature : options.temperature;
  if (!validTemperature(rawTemperature)) throw inputError('temperature must be a number in [0, 2]');
  const temperature = rawTemperature;
  const rawResponseFormat = options.responseFormat === undefined
    ? CHAT_DEFAULTS.responseFormat : options.responseFormat;
  if (typeof rawResponseFormat !== 'boolean') throw inputError('responseFormat must be a boolean');
  const responseFormat = rawResponseFormat;
  const rawFetchImpl = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (!isFetchLike(rawFetchImpl)) throw inputError('fetchImpl must be a function');
  const fetchImpl: FetchLike = rawFetchImpl;
  const rawMaxRequests = options.maxRequests === undefined ? null : options.maxRequests;
  const maxRequests = rawMaxRequests === null ? null : positiveIntOption(rawMaxRequests, 'maxRequests');
  const rawMaxTotalTokens = options.maxTotalTokens === undefined ? null : options.maxTotalTokens;
  const maxTotalTokens = rawMaxTotalTokens === null ? null : positiveIntOption(rawMaxTotalTokens, 'maxTotalTokens');
  const maxRetries = nonNegativeIntOption(
    options.maxRetries === undefined ? CHAT_DEFAULTS.maxRetries : options.maxRetries, 'maxRetries',
  );
  const baseDelayMs = nonNegativeIntOption(
    options.baseDelayMs === undefined ? CHAT_DEFAULTS.baseDelayMs : options.baseDelayMs, 'baseDelayMs',
  );
  const maxDelayMs = positiveIntOption(
    options.maxDelayMs === undefined ? CHAT_DEFAULTS.maxDelayMs : options.maxDelayMs, 'maxDelayMs',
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

  const stats = (): ChatStats => Object.freeze({
    schema: API_SKILL_CHAT_SCHEMA,
    provider: providerName,
    model: modelName,
    requests,
    retries,
    rateLimited,
    promptTokens,
    completionTokens,
    totalTokens,
    maxRequests,
    maxTotalTokens,
    remainingRequests: maxRequests === null ? null : Math.max(0, maxRequests - requests),
    remainingTokens: maxTotalTokens === null ? null : Math.max(0, maxTotalTokens - totalTokens),
  });

  async function chat(messages: unknown, callOptions: unknown = {}): Promise<ChatResult> {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw inputError('chat needs a non-empty array of { role, content } messages');
    }
    const messageList: readonly unknown[] = messages;
    if (!messageList.every((message) => isObject(message) && typeof message.role === 'string'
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
    const purpose = normalizeLlmPurpose(callOptions.purpose, defaultPurpose);
    const { trace, verdict } = beginLlmCall(observability, {
      provider: providerName, model: modelName, purpose, maxTokens: callMaxTokens, temperature: callTemperature,
    });
    if (!verdict.allow) {
      refusalLlmCall(observability, trace, verdict.code);
      throw new PlannerError(verdict.code, 'chat call denied by pipeline hook');
    }
    let result: ChatResult;
    try {
      if (maxRequests !== null && requests >= maxRequests) {
        throw new PlannerError(API_SKILL_ERRORS.BUDGET, `chat request budget of ${maxRequests} is exhausted`);
      }
      if (maxTotalTokens !== null && totalTokens >= maxTotalTokens) {
        throw new PlannerError(API_SKILL_ERRORS.BUDGET, `chat token budget of ${maxTotalTokens} is exhausted`);
      }

    const payload: {
      model: string;
      messages: readonly unknown[];
      temperature: number;
      max_tokens: number;
      response_format?: { type: 'json_object' };
    } = {
      model: modelName, messages: messageList, temperature: callTemperature, max_tokens: callMaxTokens,
    };
    if (callResponseFormat) payload.response_format = { type: 'json_object' };

      let text = '';
      for (let attempt = 0; ; attempt += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let response: FetchResponse | null = null;
        let failure: { code: string; message: string } | null = null;
        let retryReason: LlmRetryReason | null = null;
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
            throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, `chat response exceeds ${maxResponseBytes} bytes`);
          }
          text = bounded.text;
          break;
        }
        const status = response.status;
        await cancelResponseBody(response);
        if (status !== 429 && status < 500) {
          throw new PlannerError(API_SKILL_ERRORS.PLANNER_HTTP, `chat endpoint returned HTTP ${status}`);
        }
        if (status === 429) {
          rateLimited += 1;
          retryReason = '429';
          rateLimitedLlmCall(observability, trace);
          if (rateLimiter !== null) rateLimiter.onRateLimit(retryAfterMs(response, maxDelayMs));
        } else if (status >= 500) {
          retryReason = '5xx';
        }
        const suffix = attempt === 0 ? '' : ` after ${attempt + 1} attempts`;
        failure = status === 429
          ? {
            code: API_SKILL_ERRORS.PLANNER_HTTP,
            message: `chat endpoint rate limited (HTTP 429)${suffix}`,
          }
          : {
            code: API_SKILL_ERRORS.PLANNER_HTTP,
            message: `chat endpoint returned HTTP ${status}${suffix}`,
          };
        } catch (error) {
          if (error instanceof PlannerError) throw error;
          if (controller.signal.aborted) retryReason = 'timeout';
          const reason = controller.signal.aborted ? `timed out after ${timeoutMs}ms` : `failed: ${String(error)}`;
          const suffix = attempt === 0 ? '' : ` (attempt ${attempt + 1})`;
          failure = { code: API_SKILL_ERRORS.PLANNER_HTTP, message: `chat request ${reason}${suffix}` };
          response = null;
        } finally {
          clearTimeout(timer);
        }
        if (failure === null || attempt >= maxRetries) {
          throw new PlannerError(failure!.code, failure!.message);
        }
        if (maxRequests !== null && requests >= maxRequests) {
          throw new PlannerError(API_SKILL_ERRORS.BUDGET, `chat request budget of ${maxRequests} is exhausted`);
        }
        retries += 1;
        if (retryReason !== null) retryLlmCall(observability, trace, retryReason);
        await sleep(retryDelayMs(response, attempt, policy, random));
      }
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'chat response is not JSON');
      }
      const root: Record<string, unknown> = isObject(data) ? data : {};
      const choice: unknown = Array.isArray(root.choices) ? root.choices[0] : null;
      const message = isObject(choice) && isObject(choice.message) ? choice.message : null;
      if (message === null) {
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'chat response has no message content');
      }
      const content = message.content;
      if (typeof content !== 'string' && !isObject(content)) {
        throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'chat response has no message content');
      }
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
      result = Object.freeze({
        schema: API_SKILL_CHAT_SCHEMA,
        provider: providerName,
        model: modelName,
        content,
        finishReason: isObject(choice) && typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
        usage: Object.freeze({ promptTokens: prompt, completionTokens: completion, totalTokens: total }),
      });
    } catch (error) {
      failLlmCall(observability, trace, error instanceof PlannerError ? error.code : API_SKILL_ERRORS.PLANNER_HTTP);
      throw error;
    }
    completeLlmCall(observability, trace, {
      finishReason: result.finishReason,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
    });
    return result;
  }

  return Object.freeze({ schema: API_SKILL_CHAT_SCHEMA, provider: providerName, model: modelName, chat, stats });
}

// The skill document shape is proprietary to this package, so the prompt must
// state it instead of saying "the requested skill schema": a model that has
// only the schema identifier guesses a different JSON shape and every proposal
// fails validation. This is the exact contract `validateSkill` enforces.
export const API_SKILL_PLANNER_REMINDER = 'Copy every step operationId verbatim from catalog.operations[].operationId, '
  + 'including any METHOD_ prefix; do not invent, shorten or rename ids. '
  + 'Plan every step the instruction requires; repeat an operation only with different arguments. '
  + 'For the single song played most recently use the currently playing endpoint, never the recently played history endpoint.';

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
  + '(for example the user\'s own playlists or a resource\'s credits). '
  + 'When the instruction asks for a specific sub-resource or relation of an entity (credits, release dates, images, '
  + 'videos, recommendations, reviews, seasons, episode credits, albums, top tracks), call the endpoint that returns '
  + 'that sub-resource directly instead of first fetching the entity\'s general details. '
  + 'Read identifiers and attributes from the response that already returns them: never add a lookup only to re-read '
  + 'a display name a search, list or credits result already provides, and never append a trailing detail call whose '
  + 'fields no later step consumes. Stop at the step that returns the value the instruction asks for; calls after it '
  + 'never help. '
  + 'Resolve before you act: when a step selects an entity from a search, a user list, a saved library or a pointer '
  + 'response (currently playing, recently played, queue) and a later step follows, unfollows, plays, modifies or '
  + 'clears that entity or a sub-resource of it, insert the entity\'s own details endpoint first even when the '
  + 'selection already shows its id. When the instruction selects one item from a list or library (for example a '
  + 'numbered saved track from the music library) and then plays, follows or otherwise operates on that item, '
  + 'resolve the item through its details endpoint before the operation. When the instruction refers to the song '
  + 'currently playing and asks for its album, artist or other attributes, resolve the track through the track '
  + 'details endpoint and read those attributes from that response instead of jumping to the album or artist '
  + 'endpoint. '
  + 'Order the plan by the sub-goals in the order the instruction states them and finish an action as soon as its '
  + 'inputs are known: do not hoist a lookup for a later clause above an earlier action. When the instruction asks '
  + 'to create a playlist by name and then add an item (for example "Create a new playlist named X and add a "'
  + 'song ..."), fetch the user profile and create the playlist first, then look up the item. When the playlist '
  + 'is described by the items it should contain ("a playlist containing ..."), look up those items before '
  + 'fetching the user profile and creating the playlist. When adding a looked-up item to one of the user\'s '
  + 'existing playlists, look the item up before listing or resolving the playlist. When the instruction selects '
  + 'the user\'s own playlist (for example "my first playlist" or a playlist the user owns by name), use the '
  + 'user\'s playlist list and then that playlist\'s details endpoint instead of a catalog search: fetch the '
  + 'details endpoint before changing the playlist\'s own attributes or clearing its items, while adding a track '
  + 'to that playlist only needs its id from the list. Clearing every item of a playlist reads both the playlist '
  + 'details endpoint and its tracks list before the delete call. '
  + 'Use the user-scoped endpoints (such as /me, /me/tracks, /me/playlists, /me/following) when the instruction '
  + 'refers to what the authenticated user saved, follows, played or owns, and call a playlist or album\'s details '
  + 'endpoint when the instruction names that collection itself, keeping its /tracks sub-resource for when '
  + 'individual track entries are needed. Treat now-playing, recently-played and queue responses as pointers to the '
  + 'referenced items rather than as those items\' records: after such a response fetch the referenced item\'s own '
  + 'details endpoint before any follow, unfollow or playback action that names it. When the instruction names the '
  + 'single song played most recently (for example the first song recently played), never call the recently played '
  + 'history endpoint: query the currently playing endpoint and treat its item as that song. Call a user-profile endpoint '
  + 'only where a later step needs the user\'s id (for example when creating the user\'s playlist), not at the '
  + 'start of the plan. '
  + 'When the instruction names the user\'s favourite, top or most-listened items, call the user\'s top-items '
  + 'endpoint for that item type instead of followed or saved lists. Prefer the search endpoint when the '
  + 'instruction describes items to find; use recommendation, queue, radio or similar-item endpoints only when the '
  + 'instruction asks for recommendations, suggestions or related items. Call the similar endpoint for "similar to" '
  + 'questions and the recommendations endpoint for "recommend" questions. When the instruction asks for songs or '
  + 'items that share an attribute of the song currently playing (for example its genre), fetch only the pointer '
  + 'and then call the search endpoint with that attribute; do not add track details or recommendation calls for '
  + 'that request. '
  + 'Compare or rank named titles by fetching each title\'s details endpoint, and when an instruction asks whether '
  + 'a named title belongs to a ranked list, search for the title before fetching that list. Use the dedicated '
  + 'popular and top-rated endpoints for "most popular" or "top-rated" questions and trending endpoints only when '
  + 'the instruction says trending. For cast, crew, guest stars or directors call the credits endpoint (episode '
  + 'credits for one episode, season credits for a season) rather than the plain details endpoint. Never call an '
  + 'artist\'s top-tracks endpoint for an instruction that asks for the artist or for one song of the artist; call '
  + 'the artist details endpoint instead. If the instruction asks for the artist\'s popular or top tracks, call the '
  + 'artist\'s top-tracks endpoint. When an instruction selects an artist from the user\'s top items and asks for '
  + 'that artist or one of that artist\'s songs without asking for top or popular tracks, call the artist details '
  + 'endpoint as the final step and never call the artist\'s top-tracks endpoint. A request to recommend tracks of '
  + 'the same genre as the song currently playing is a search request: call the currently playing pointer and then '
  + 'search with the genre; never call the recommendations endpoint for it. When the instruction '
  + 'asks whether the account or a named device is playing now, or asks to pause, resume or skip the current '
  + 'playback, call the current playback endpoint (/me/player) once: it reports the active device and the playback '
  + 'state together, so do not call the currently playing item endpoint for that check, and call the devices list '
  + 'only when a later step must target a device by name.';

// Validate and normalize a planner repair input shared by the chat and HTTP
// planners, so both expose the same reflection contract to `planSkill`.
export function normalizePlannerRepairInput(input: unknown): NormalizedPlannerRepairInput {
  if (!isObject(input) || !isObject(input.request) || !isObject(input.previous)
    || !Array.isArray(input.errors) || input.errors.length === 0) {
    throw inputError('planner repair needs { request, previous, errors }');
  }
  const rawErrors: readonly unknown[] = input.errors;
  const errors = rawErrors.map((entry: unknown): Record<string, unknown> => {
    if (!isObject(entry) || typeof entry.code !== 'string' || entry.code === ''
      || typeof entry.message !== 'string' || entry.message === '') {
      throw inputError('planner repair errors carry non-empty code and message strings');
    }
    return { ...entry };
  });
  return { request: input.request, previous: input.previous, errors };
}

// Build the user message content for an initial proposal or a repair round.
export function plannerUserContent(
  request: Record<string, unknown>,
  repair?: { previous: unknown; errors: unknown },
): string {
  const body: {
    task: unknown;
    skillSchema: unknown;
    catalog: unknown;
    reminder: string;
    repair?: { reminder: string; previous: unknown; errors: unknown };
  } = {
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

function plannerParseReply(response: PlannerChatReply): Record<string, unknown> {
  try {
    return extractJsonObject(response.content);
  } catch (error) {
    // A reasoning model that spends the whole per-call budget on analysis
    // returns truncated or empty content; name that cause explicitly so a
    // parse failure is not mistaken for a model that cannot follow JSON.
    if (response.finishReason === 'length') {
      const detail = (error as Error).message;
      throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, `${detail} (finish_reason=length)`);
    }
    throw error;
  }
}

function isPlannerChatClient(value: unknown): value is PlannerChatClient {
  return isObject(value) && typeof value.chat === 'function' && typeof value.model === 'string'
    && value.model !== '';
}

/**
 * Wrap a chat client as the `{ provider, model, propose(request), repair(input) }`
 * planner contract consumed by `planSkill`.
 */
export function createChatPlanner(client: unknown, options: ChatPlannerOptions = {}): ChatPlannerResult {
  if (!isPlannerChatClient(client)) {
    throw inputError('createChatPlanner needs a chat client');
  }
  const chatClient: PlannerChatClient = client;
  if (!isObject(options)) throw inputError('createChatPlanner options must be an object');
  const provider = options.provider === undefined ? chatClient.provider : options.provider;
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw inputError('provider must be a non-empty string');
  }
  const rawSystemPrompt = options.systemPrompt === undefined ? API_SKILL_PLANNER_PROMPT : options.systemPrompt;
  if (typeof rawSystemPrompt !== 'string' || rawSystemPrompt.trim() === '') {
    throw inputError('systemPrompt must be a non-empty string');
  }
  const systemPrompt: string = rawSystemPrompt;
  const maxTokens = options.maxTokens === undefined ? undefined : positiveIntOption(options.maxTokens, 'maxTokens');
  async function propose(request: unknown): Promise<Record<string, unknown>> {
    if (!isObject(request)) throw inputError('planner propose needs a request object');
    const callOptions: { maxTokens?: number; purpose: string } = { purpose: 'planner' };
    if (maxTokens !== undefined) callOptions.maxTokens = maxTokens;
    const response = await chatClient.chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: plannerUserContent(request) },
    ], callOptions);
    return plannerParseReply(response);
  }
  async function repair(input: unknown): Promise<Record<string, unknown>> {
    const { request, previous, errors } = normalizePlannerRepairInput(input);
    const callOptions: { maxTokens?: number; purpose: string } = { purpose: 'repair' };
    if (maxTokens !== undefined) callOptions.maxTokens = maxTokens;
    const response = await chatClient.chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: plannerUserContent(request, { previous, errors }) },
    ], callOptions);
    return plannerParseReply(response);
  }
  return Object.freeze({ provider: provider.trim(), model: chatClient.model, propose, repair });
}
