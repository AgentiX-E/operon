// OpenAI-compatible distill provider: turns resource evidence into a
// `operon.skill.distill/1` candidate through a `/chat/completions` endpoint.
// The API key only enters the Authorization header; every error message is
// redacted so a key can never surface in a log, result or diagnostic. The
// provider returns the parsed candidate JSON unchanged so the runtime's
// normalization stays the single validation point for model output.

import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import {
  RESOURCE2SKILL_ERRORS, SKILL_DISTILL_SCHEMA,
} from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';

export class DistillAdapterError extends __skills.Resource2SkillError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'DistillAdapterError';
  }
}

export const DISTILL_ADAPTER_DEFAULTS = Object.freeze({
  id: 'openai-compatible-distill',
  path: '/chat/completions',
  timeoutMs: 30000,
  maxTokens: 4096,
  maxResponseBytes: 1048576,
});

export interface OpenAICompatibleDistillProvider {
  readonly id: string;
  readonly contract: typeof SKILL_DISTILL_SCHEMA;
  readonly modelId: string;
  readonly kind: 'remote';
  readonly capabilities: readonly ('text' | 'image')[];
  distill(request: unknown): Promise<unknown>;
}

export interface OpenAICompatibleDistillProviderOptions {
  readonly id?: string;
  readonly baseUrl: string;
  readonly apiKey?: string | (() => unknown);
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

interface DistillImage {
  readonly locator?: string;
  readonly annotation?: string;
  readonly path?: string;
  readonly url?: string;
  readonly mediaType?: string;
}

const MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
});

const DISTILL_SYSTEM_PROMPT = [
  `Distill the supplied resource evidence into one JSON object matching ${SKILL_DISTILL_SCHEMA}.`,
  'Fields: schema, name (lowercase slug), description, whenToUse, kind ("executable" or "reference"),',
  'optional tags, domainPath, steps (each with description and evidence locators), optional codeBlocks',
  '(language, source, evidence), optional visual flag, optional operations.',
  'Every step and code block must cite locators that exist in the evidence. Reply with JSON only.',
].join(' ');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function providerFail(message: string): DistillAdapterError {
  return new DistillAdapterError(RESOURCE2SKILL_ERRORS.PROVIDER, message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function positiveInt(value: unknown, fallback: number, what: string, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) {
    throw providerFail(`${what} must be an integer in [1, ${max}]`);
  }
  return value as number;
}

function redact(text: string, secret: string): string {
  if (secret.length === 0) return text;
  return text.split(secret).join('***');
}

function extractJsonObject(content: string): Record<string, unknown> {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end < start) throw providerFail('distill response is not a JSON object');
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    throw providerFail('distill response is not valid JSON');
  }
  // The slice starts with "{" and ends with "}", so valid JSON can only be
  // an object here; any non-object parse is rejected by JSON.parse above.
  return parsed as Record<string, unknown>;
}

function parseImages(request: Record<string, unknown>): readonly DistillImage[] {
  const raw = request.images;
  if (raw === undefined) return Object.freeze([]);
  if (!Array.isArray(raw)) throw providerFail('distill request images must be an array');
  const images: DistillImage[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) throw providerFail('distill request image entry must be an object');
    images.push(Object.freeze({
      ...(typeof entry.locator === 'string' ? { locator: entry.locator } : {}),
      ...(typeof entry.annotation === 'string' ? { annotation: entry.annotation } : {}),
      ...(typeof entry.path === 'string' ? { path: entry.path } : {}),
      ...(typeof entry.url === 'string' ? { url: entry.url } : {}),
      ...(typeof entry.mediaType === 'string' ? { mediaType: entry.mediaType } : {}),
    }));
  }
  return Object.freeze(images);
}

async function imageUrlOf(image: DistillImage): Promise<string | null> {
  if (image.url !== undefined) {
    if (image.url.length === 0) throw providerFail('distill image url must not be empty');
    return image.url;
  }
  if (image.path === undefined) return null;
  if (image.path.length === 0) throw providerFail('distill image path must not be empty');
  const media = image.mediaType ?? MEDIA_TYPES[extname(image.path).toLowerCase()] ?? 'image/png';
  let bytes: Buffer;
  try {
    bytes = await readFile(image.path);
  } catch (error) {
    throw providerFail(`distill image could not be read: ${errorMessage(error)}`);
  }
  return `data:${media};base64,${bytes.toString('base64')}`;
}

/**
 * Build a distill provider over any OpenAI-compatible chat-completions
 * endpoint. Requirement: `baseUrl` and `model`. Optional: `id`, `apiKey`
 * (string or resolver), `path`, `timeoutMs`, `maxTokens`, `fetchImpl`.
 */
export function createOpenAICompatibleDistillProvider(
  options: unknown = {},
): OpenAICompatibleDistillProvider {
  if (!isRecord(options)) throw providerFail('distill provider options must be an object');
  for (const key of Object.keys(options)) {
    if (!['id', 'baseUrl', 'apiKey', 'model', 'path', 'timeoutMs', 'maxTokens', 'fetchImpl'].includes(key)) {
      throw providerFail(`distill provider options carry unknown field ${key}`);
    }
  }
  const id = options.id === undefined ? DISTILL_ADAPTER_DEFAULTS.id : options.id;
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128) {
    throw providerFail('distill provider id must be a non-empty string');
  }
  const model = options.model;
  if (typeof model !== 'string' || model.trim().length === 0) {
    throw providerFail('distill provider model must be a non-empty string');
  }
  const baseUrl = options.baseUrl;
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) {
    throw providerFail('distill provider baseUrl must be a non-empty string');
  }
  const path = options.path === undefined ? DISTILL_ADAPTER_DEFAULTS.path : options.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('#')) {
    throw providerFail('distill provider path must start with / and contain no query or fragment');
  }
  let base = baseUrl.trim();
  while (base.endsWith('/')) base = base.slice(0, -1);
  const url = `${base}${path}`;
  let apiKeyOption: string | (() => unknown) | undefined;
  if (options.apiKey !== undefined) {
    if (typeof options.apiKey === 'string') {
      if (options.apiKey.trim().length === 0) throw providerFail('distill provider apiKey must not be empty');
      apiKeyOption = options.apiKey;
    } else if (typeof options.apiKey === 'function') {
      apiKeyOption = options.apiKey as () => unknown;
    } else {
      throw providerFail('distill provider apiKey must be a string or a resolver function');
    }
  }
  const timeoutMs = positiveInt(options.timeoutMs, DISTILL_ADAPTER_DEFAULTS.timeoutMs, 'timeoutMs', 600000);
  const maxTokens = positiveInt(options.maxTokens, DISTILL_ADAPTER_DEFAULTS.maxTokens, 'maxTokens', 32768);
  const rawFetch = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (typeof rawFetch !== 'function') throw providerFail('distill provider fetchImpl must be a function');
  const fetchImpl = rawFetch as unknown as FetchLike;

  const resolveKey = (): string | undefined => {
    if (apiKeyOption === undefined) return undefined;
    const resolved = typeof apiKeyOption === 'function' ? apiKeyOption() : apiKeyOption;
    if (typeof resolved !== 'string' || resolved.trim().length === 0) {
      throw providerFail('distill provider apiKey resolver returned no key');
    }
    return resolved;
  };

  const distill = async (rawRequest: unknown): Promise<unknown> => {
    if (!isRecord(rawRequest)) throw providerFail('distill request must be an object');
    const evidence = rawRequest.evidence;
    if (!isRecord(evidence) || !Array.isArray(evidence.segments)) {
      throw providerFail('distill request needs evidence segments');
    }
    const images = parseImages(rawRequest);
    const secret = resolveKey() ?? '';
    const imageParts: Array<Record<string, unknown>> = [];
    for (let index = 0; index < images.length; index += 1) {
      let imageUrl: string | null;
      try {
        imageUrl = await imageUrlOf(images[index] as DistillImage);
      } catch (error) {
        throw providerFail(redact(errorMessage(error), secret));
      }
      if (imageUrl === null) continue;
      imageParts.push({ type: 'image_url', image_url: { url: imageUrl } });
    }
    const payload = {
      resourceKind: typeof rawRequest.resourceKind === 'string'
        ? rawRequest.resourceKind
        : evidence.kind ?? null,
      ...(rawRequest.domainTree === undefined ? {} : { domainTree: rawRequest.domainTree }),
      ...(rawRequest.constraints === undefined ? {} : { constraints: rawRequest.constraints }),
      evidence,
      images: images.map((image) => ({
        ...(image.locator === undefined ? {} : { locator: image.locator }),
        ...(image.annotation === undefined ? {} : { annotation: image.annotation }),
      })),
    };
    const text = JSON.stringify(payload);
    const content: unknown = imageParts.length === 0 ? text : [{ type: 'text', text }, ...imageParts];
    const requestHeaders: Record<string, string> = { 'content-type': 'application/json' };
    if (secret.length > 0) requestHeaders.authorization = `Bearer ${secret}`;
    const body = {
      model,
      temperature: 0,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: DISTILL_SYSTEM_PROMPT },
        { role: 'user', content },
      ],
    };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new DistillAdapterError(RESOURCE2SKILL_ERRORS.TIMEOUT,
          `distill request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    let response: FetchResponse;
    try {
      response = await Promise.race([
        fetchImpl(url, {
          method: 'POST', headers: requestHeaders, body: JSON.stringify(body), signal: controller.signal,
        }),
        timeout,
      ]);
    } catch (error) {
      if (error instanceof DistillAdapterError) throw error;
      throw providerFail(`distill request failed: ${redact(errorMessage(error), secret)}`);
    } finally {
      clearTimeout(timer);
    }
    if (response.status < 200 || response.status >= 300) {
      throw providerFail(`distill provider returned HTTP ${response.status}`);
    }
    let envelope: unknown;
    try {
      const responseText = await response.text();
      if (responseText.length > DISTILL_ADAPTER_DEFAULTS.maxResponseBytes) {
        throw providerFail('distill response is too large');
      }
      envelope = JSON.parse(responseText) as unknown;
    } catch (error) {
      if (error instanceof DistillAdapterError) throw error;
      throw providerFail('distill provider returned invalid JSON');
    }
    if (!isRecord(envelope) || !Array.isArray(envelope.choices) || envelope.choices.length === 0) {
      throw providerFail('distill response has no choices');
    }
    const choice = envelope.choices[0];
    if (!isRecord(choice)) throw providerFail('distill response has no choices');
    if (choice.finish_reason === 'length') throw providerFail('distill response was truncated');
    const message = choice.message;
    if (!isRecord(message) || typeof message.content !== 'string') {
      throw providerFail('distill response has no text content');
    }
    return extractJsonObject(message.content);
  };

  return Object.freeze({
    id,
    contract: SKILL_DISTILL_SCHEMA,
    modelId: model,
    kind: 'remote' as const,
    capabilities: Object.freeze(['text', 'image'] as const),
    distill,
  });
}
