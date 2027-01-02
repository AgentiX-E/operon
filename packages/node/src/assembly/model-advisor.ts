// OpenAI-compatible model advisor and node selector wiring. The advisor picks
// a candidate inside the feasible set with `temperature: 0`; the selector owns
// hard filtering, validation and fallback, so any malformed, truncated or
// timed-out advisor reply degrades to the deterministic heuristic plan.

import { MODEL_ADVISOR_ERRORS, normalizeModelSelectionRequest } from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';

export class ModelAdvisorError extends Error {
  readonly code: string;

  constructor(message: string) {
    super(message);
    this.name = 'ModelAdvisorError';
    this.code = MODEL_ADVISOR_ERRORS.ADVISOR;
  }
}

export const MODEL_ADVISOR_DEFAULTS = Object.freeze({
  id: 'openai-compatible-advisor',
  path: '/chat/completions',
  timeoutMs: 30000,
  maxTokens: 300,
});

export interface OpenAICompatibleModelAdvisorOptions {
  readonly id?: string;
  readonly baseUrl: string;
  readonly apiKey: string | (() => unknown);
  readonly model: string;
  readonly path?: string;
  readonly timeoutMs?: number;
  readonly maxTokens?: number;
  readonly fetchImpl?: (url: string, init: Record<string, unknown>) => Promise<{ status: number; text(): Promise<string> }>;
}

interface FetchResponse {
  status: number;
  text(): Promise<string>;
}

type FetchLike = (url: string, init: Record<string, unknown>) => Promise<FetchResponse>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function advisorFail(message: string): ModelAdvisorError {
  return new ModelAdvisorError(message);
}

function positiveInt(value: unknown, fallback: number, what: string, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) {
    throw advisorFail(`${what} must be an integer in [1, ${max}]`);
  }
  return value as number;
}

function redact(text: string, secret: string): string {
  if (secret.length === 0) return text;
  return text.split(secret).join('***');
}

function parseAdvice(content: string): { chosenId: string; reason?: string } {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end < start) throw advisorFail('model advisor response is not a JSON object');
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    throw advisorFail('model advisor response is not valid JSON');
  }
  if (!isPlainObject(parsed)) throw advisorFail('model advisor response is not a JSON object');
  for (const key of Object.keys(parsed)) {
    if (key !== 'chosenId' && key !== 'reason') {
      throw advisorFail(`model advisor response carries unknown field ${key}`);
    }
  }
  const chosenId = parsed.chosenId;
  if (typeof chosenId !== 'string' || chosenId.trim().length === 0) {
    throw advisorFail('model advisor response needs a chosenId');
  }
  const reason = parsed.reason;
  if (reason !== undefined && (typeof reason !== 'string' || reason.trim().length === 0)) {
    throw advisorFail('model advisor reason must be a non-empty string');
  }
  return reason === undefined ? { chosenId } : { chosenId, reason };
}

/** Build a model advisor over an OpenAI-compatible chat-completions endpoint. */
export function createOpenAICompatibleModelAdvisor(options: unknown = {}): __skills.ModelAdvisor {
  if (!isPlainObject(options)) throw advisorFail('model advisor options must be an object');
  for (const key of Object.keys(options)) {
    if (!['id', 'baseUrl', 'apiKey', 'model', 'path', 'timeoutMs', 'maxTokens', 'fetchImpl'].includes(key)) {
      throw advisorFail(`model advisor options carry unknown field ${key}`);
    }
  }
  const id = options.id === undefined ? MODEL_ADVISOR_DEFAULTS.id : options.id;
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128) {
    throw advisorFail('model advisor id must be a non-empty string');
  }
  const baseUrl = options.baseUrl;
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) {
    throw advisorFail('model advisor baseUrl must be a non-empty string');
  }
  const model = options.model;
  if (typeof model !== 'string' || model.trim().length === 0) {
    throw advisorFail('model advisor model must be a non-empty string');
  }
  const apiKeyOption = options.apiKey;
  if (typeof apiKeyOption !== 'string' && typeof apiKeyOption !== 'function') {
    throw advisorFail('model advisor apiKey must be a string or a resolver function');
  }
  if (typeof apiKeyOption === 'string' && apiKeyOption.trim().length === 0) {
    throw advisorFail('model advisor apiKey must not be empty');
  }
  const path = options.path === undefined ? MODEL_ADVISOR_DEFAULTS.path : options.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('#')) {
    throw advisorFail('model advisor path must start with / and contain no query or fragment');
  }
  let base = baseUrl.trim();
  while (base.endsWith('/')) base = base.slice(0, -1);
  const url = `${base}${path}`;
  const timeoutMs = positiveInt(options.timeoutMs, MODEL_ADVISOR_DEFAULTS.timeoutMs, 'timeoutMs', 600000);
  const maxTokens = positiveInt(options.maxTokens, MODEL_ADVISOR_DEFAULTS.maxTokens, 'maxTokens', 4096);
  const rawFetch = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (typeof rawFetch !== 'function') throw advisorFail('model advisor fetchImpl must be a function');
  const fetchImpl = rawFetch as unknown as FetchLike;

  const resolveKey = (): string => {
    const resolved = typeof apiKeyOption === 'function' ? apiKeyOption() : apiKeyOption;
    if (typeof resolved !== 'string' || resolved.trim().length === 0) {
      throw advisorFail('model advisor apiKey resolver returned no key');
    }
    return resolved;
  };

  const advise = async (request: unknown): Promise<{ chosenId: string; reason?: string }> => {
    if (!isPlainObject(request)) throw advisorFail('model advisor request must be an object');
    let normalized: ReturnType<typeof normalizeModelSelectionRequest>;
    try {
      normalized = normalizeModelSelectionRequest({
        kind: request.kind,
        candidates: request.candidates,
        ...(request.constraints === undefined ? {} : { constraints: request.constraints }),
        ...(request.features === undefined ? {} : { features: request.features }),
      });
    } catch (error) {
      throw advisorFail(`invalid model advisor request: ${errorMessage(error)}`);
    }
    const secret = resolveKey();
    const body = {
      model,
      temperature: 0,
      max_tokens: maxTokens,
      messages: [
        {
          role: 'system',
          content: 'Choose one candidate id from the feasible list. Reply with one JSON object {"chosenId":"...","reason":"..."} and no prose.',
        },
        {
          role: 'user',
          content: JSON.stringify({
            kind: normalized.kind,
            candidates: normalized.candidates.map((candidate) => ({
              id: candidate.id,
              modelId: candidate.modelId,
              costTier: candidate.costTier,
              qualityTier: candidate.qualityTier,
              latencyMs: candidate.latencyMs,
              capabilities: candidate.capabilities,
              remote: candidate.remote,
            })),
            ...(normalized.constraints === undefined ? {} : { constraints: normalized.constraints }),
            ...(normalized.features === undefined ? {} : { features: normalized.features }),
          }),
        },
      ],
    };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`model advisor timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    let response: FetchResponse;
    try {
      response = await Promise.race([
        fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${secret}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        }),
        timeout,
      ]);
    } catch (error) {
      throw advisorFail(`model advisor request failed: ${redact(errorMessage(error), secret)}`);
    } finally {
      clearTimeout(timer);
    }
    if (response.status < 200 || response.status >= 300) {
      throw advisorFail(`model advisor returned HTTP ${response.status}`);
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(await response.text()) as unknown;
    } catch {
      throw advisorFail('model advisor returned invalid JSON');
    }
    if (!isPlainObject(envelope) || !Array.isArray(envelope.choices) || envelope.choices.length === 0) {
      throw advisorFail('model advisor response has no choices');
    }
    const choice = envelope.choices[0];
    if (!isPlainObject(choice)) throw advisorFail('model advisor response has no choices');
    if (choice.finish_reason === 'length') throw advisorFail('model advisor response was truncated');
    const message = choice.message;
    if (!isPlainObject(message) || typeof message.content !== 'string') {
      throw advisorFail('model advisor response has no text content');
    }
    const advice = parseAdvice(message.content);
    return Object.freeze(advice);
  };

  return Object.freeze({ id, advise });
}

/** Create the node selector with an optional OpenAI-compatible advisor. */
export function createNodeModelSelector(options: unknown = {}): __skills.ModelSelector {
  return __skills.createModelSelector(options);
}
