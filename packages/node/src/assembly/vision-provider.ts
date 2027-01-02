// OpenAI-compatible vision provider: turns an image or frame sequence into
// `operon.vision.annotation/1` through a `/chat/completions` endpoint. The API
// key only enters the Authorization header; every error message is redacted so
// a key can never surface in a log, result or diagnostic.

import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import {
  VISION_ANNOTATION_SCHEMA, VISION_CAPABILITIES, VISION_PROVIDER_ERRORS, VISION_TEXT_CONTRACT,
  normalizeVisionAnnotation, normalizeVisionInput, normalizeVisionRequest,
} from '@agentix-e/operon-specs';
import type {
  VisionAnnotation, VisionCapability, VisionImageInput, VisionRequest,
} from '@agentix-e/operon-specs';
import {
  createVisionProviderRegistry,
} from '@agentix-e/operon-runtime';
import type {
  VisionProvider, VisionProviderRegistry, VisionRegistryOptions,
} from '@agentix-e/operon-runtime';

export class VisionAdapterError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'VisionAdapterError';
    this.code = code;
  }
}

export const VISION_ADAPTER_DEFAULTS = Object.freeze({
  id: 'openai-compatible-vision',
  path: '/chat/completions',
  timeoutMs: 30000,
  maxTokens: 512,
  maxResponseBytes: 1048576,
});

export interface OpenAICompatibleVisionProvider {
  readonly id: string;
  readonly contract: string;
  readonly modelId: string;
  readonly kind: 'remote';
  readonly capabilities: readonly VisionCapability[];
  annotate(input: unknown, request?: unknown): Promise<VisionAnnotation>;
}

interface FetchResponse {
  status: number;
  text(): Promise<string>;
}

type FetchLike = (url: string, init: Record<string, unknown>) => Promise<FetchResponse>;

const MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function adapterFail(message: string): VisionAdapterError {
  return new VisionAdapterError(VISION_PROVIDER_ERRORS.CONFIG, message);
}

function providerFail(message: string): VisionAdapterError {
  return new VisionAdapterError(VISION_PROVIDER_ERRORS.FAILED, message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function positiveInt(value: unknown, fallback: number, what: string, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) {
    throw adapterFail(`${what} must be an integer in [1, ${max}]`);
  }
  return value as number;
}

function redact(text: string, secret: string): string {
  if (secret.length === 0) return text;
  return text.split(secret).join('***');
}

async function resolveImageUrl(image: VisionImageInput): Promise<string> {
  const source = image.source;
  if (source.url !== undefined) return source.url;
  if (source.bytes !== undefined) {
    const media = image.mediaType ?? 'image/png';
    return `data:${media};base64,${Buffer.from(source.bytes).toString('base64')}`;
  }
  const path = source.path as string;
  const media = image.mediaType ?? MEDIA_TYPES[extname(path).toLowerCase()] ?? 'image/png';
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    throw providerFail(`vision image could not be read: ${errorMessage(error)}`);
  }
  return `data:${media};base64,${bytes.toString('base64')}`;
}

function extractJsonObject(content: string): Record<string, unknown> {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end < start) throw providerFail('vision response is not a JSON object');
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    throw providerFail('vision response is not valid JSON');
  }
  if (!isPlainObject(parsed)) throw providerFail('vision response is not a JSON object');
  return parsed;
}

/**
 * Build a vision provider over any OpenAI-compatible chat-completions
 * endpoint. Requirement: `baseUrl` and `model`. Optional: `id`, `apiKey`
 * (string or resolver), `path`, `timeoutMs`, `maxTokens`, `headers`,
 * `fetchImpl`.
 */
export function createOpenAICompatibleVisionProvider(
  options: unknown = {},
): OpenAICompatibleVisionProvider {
  if (!isPlainObject(options)) throw adapterFail('vision provider options must be an object');
  for (const key of Object.keys(options)) {
    if (!['id', 'model', 'baseUrl', 'apiKey', 'path', 'timeoutMs', 'maxTokens', 'headers', 'fetchImpl'].includes(key)) {
      throw adapterFail(`vision provider options carry unknown field ${key}`);
    }
  }
  const id = options.id === undefined ? VISION_ADAPTER_DEFAULTS.id : options.id;
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128) {
    throw adapterFail('vision provider id must be a non-empty string');
  }
  const model = options.model;
  if (typeof model !== 'string' || model.trim().length === 0) {
    throw adapterFail('vision provider model must be a non-empty string');
  }
  const baseUrl = options.baseUrl;
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) {
    throw adapterFail('vision provider baseUrl must be a non-empty string');
  }
  const path = options.path === undefined ? VISION_ADAPTER_DEFAULTS.path : options.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('#')) {
    throw adapterFail('vision provider path must start with / and contain no query or fragment');
  }
  let base = baseUrl.trim();
  while (base.endsWith('/')) base = base.slice(0, -1);
  const url = `${base}${path}`;
  let apiKeyOption: string | (() => unknown) | undefined;
  if (options.apiKey !== undefined) {
    if (typeof options.apiKey === 'string') {
      if (options.apiKey.trim().length === 0) throw adapterFail('vision provider apiKey must not be empty');
      apiKeyOption = options.apiKey;
    } else if (typeof options.apiKey === 'function') {
      apiKeyOption = options.apiKey as () => unknown;
    } else {
      throw adapterFail('vision provider apiKey must be a string or a resolver function');
    }
  }
  const timeoutMs = positiveInt(options.timeoutMs, VISION_ADAPTER_DEFAULTS.timeoutMs, 'timeoutMs', 600000);
  const maxTokens = positiveInt(options.maxTokens, VISION_ADAPTER_DEFAULTS.maxTokens, 'maxTokens', 4096);
  const rawFetch = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (typeof rawFetch !== 'function') throw adapterFail('vision provider fetchImpl must be a function');
  const fetchImpl = rawFetch as unknown as FetchLike;
  const headers: Record<string, string> = {};
  if (options.headers !== undefined) {
    if (!isPlainObject(options.headers)) throw adapterFail('vision provider headers must be an object');
    for (const [key, value] of Object.entries(options.headers)) {
      if (typeof value !== 'string') throw adapterFail(`vision provider header ${key} must be a string`);
      headers[key] = value;
    }
  }

  const resolveKey = (): string | undefined => {
    if (apiKeyOption === undefined) return undefined;
    const resolved = typeof apiKeyOption === 'function' ? apiKeyOption() : apiKeyOption;
    if (typeof resolved !== 'string' || resolved.trim().length === 0) {
      throw adapterFail('vision provider apiKey resolver returned no key');
    }
    return resolved;
  };

  const annotate = async (rawInput: unknown, rawRequest?: unknown): Promise<VisionAnnotation> => {
    let input: ReturnType<typeof normalizeVisionInput>;
    let request: VisionRequest;
    try {
      input = normalizeVisionInput(rawInput);
      request = normalizeVisionRequest(rawRequest);
    } catch (error) {
      throw adapterFail(`invalid vision input: ${errorMessage(error)}`);
    }
    const secret = resolveKey() ?? '';
    const images = input.kind === 'frames' ? input.frames : [input];
    const content: Array<Record<string, unknown>> = [{
      type: 'text',
      text: `Annotate the supplied image(s). Tasks: ${request.tasks.join(', ')}. Reply with one JSON object containing only the requested fields.`,
    }];
    for (const image of images) {
      let imageUrl: string;
      try {
        imageUrl = await resolveImageUrl(image);
      } catch (error) {
        throw providerFail(redact(errorMessage(error), secret));
      }
      content.push({ type: 'image_url', image_url: { url: imageUrl } });
    }
    const requestHeaders: Record<string, string> = {
      'content-type': 'application/json',
      ...headers,
    };
    if (secret.length > 0) requestHeaders.authorization = `Bearer ${secret}`;
    const body = {
      model,
      temperature: 0,
      max_tokens: maxTokens,
      messages: [
        {
          role: 'system',
          content: 'You are a vision annotator. Return strict JSON only, with no prose or code fences.',
        },
        { role: 'user', content },
      ],
    };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`vision request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    let response: FetchResponse;
    try {
      response = await Promise.race([
        fetchImpl(url, { method: 'POST', headers: requestHeaders, body: JSON.stringify(body), signal: controller.signal }),
        timeout,
      ]);
    } catch (error) {
      throw providerFail(`vision request failed: ${redact(errorMessage(error), secret)}`);
    } finally {
      clearTimeout(timer);
    }
    if (response.status < 200 || response.status >= 300) {
      throw providerFail(`vision provider returned HTTP ${response.status}`);
    }
    let envelope: unknown;
    try {
      const text = await response.text();
      if (text.length > VISION_ADAPTER_DEFAULTS.maxResponseBytes) {
        throw providerFail('vision response is too large');
      }
      envelope = JSON.parse(text) as unknown;
    } catch (error) {
      if (error instanceof VisionAdapterError) throw error;
      throw providerFail('vision provider returned invalid JSON');
    }
    if (!isPlainObject(envelope) || !Array.isArray(envelope.choices) || envelope.choices.length === 0) {
      throw providerFail('vision response has no choices');
    }
    const choice = envelope.choices[0];
    if (!isPlainObject(choice)) throw providerFail('vision response has no choices');
    if (choice.finish_reason === 'length') throw providerFail('vision response was truncated');
    const message = choice.message;
    if (!isPlainObject(message) || typeof message.content !== 'string') {
      throw providerFail('vision response has no text content');
    }
    const parsed = extractJsonObject(message.content);
    const payload = {
      ...parsed,
      schema: VISION_ANNOTATION_SCHEMA,
      providerId: id,
      capabilities: request.tasks,
    };
    try {
      return normalizeVisionAnnotation(payload);
    } catch (error) {
      throw providerFail(errorMessage(error));
    }
  };

  return Object.freeze({
    id,
    contract: VISION_TEXT_CONTRACT,
    modelId: model,
    kind: 'remote' as const,
    capabilities: VISION_CAPABILITIES,
    annotate,
  });
}

/** Create a node-host vision registry over custom providers. */
export function createNodeVisionRegistry(
  providers: unknown = [],
  options: unknown = {},
): VisionProviderRegistry {
  return createVisionProviderRegistry(providers, options);
}

export type { VisionProvider, VisionProviderRegistry, VisionRegistryOptions };
