// Built-in `api_call` tool for Operon sandbox hosts.
//
// The tool is the host-neutral HTTP step used by API-chain skills and agent
// API-call steps. It keeps every hop inside the host-supplied EgressFetcher,
// injects credentials only through a host resolver keyed by an opaque
// credential id, rejects model-supplied credential headers, never echoes
// request headers or response cookies, and returns bounded response data with
// named transport failures. Retries are restricted to idempotent methods by
// default and honor Retry-After with a bounded delay.

import { SandboxError } from './errors.js';
import {
  assertInputObject, assertOptionsObject, deepFreeze, isPlainRecord,
  positiveIntegerOption, retryDelayMs, toolConfigError, toolInputError,
} from './tool-types.js';
import type { SandboxTool, SandboxToolContext, ToolServices } from './tool-types.js';
import type { EgressFetcher } from './egress-fetch.js';

export const API_CLIENT_TOOL_NAME = 'api_call';

export const API_CLIENT_ERRORS = Object.freeze({
  TRANSPORT: 'E_API_CALL_TRANSPORT',
  CREDENTIAL: 'E_API_CALL_CREDENTIAL',
} as const);

export const API_CLIENT_METHODS = Object.freeze([
  'GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS',
] as const);
export type ApiCallMethod = (typeof API_CLIENT_METHODS)[number];

export const API_CLIENT_DEFAULTS = Object.freeze({
  maxResponseChars: 32768,
  maxBodyChars: 65536,
  maxUrlChars: 4096,
  retry: Object.freeze({
    maxAttempts: 2,
    baseDelayMs: 250,
    maxDelayMs: 2000,
    retryStatuses: Object.freeze([429, 502, 503, 504]),
    retryMethods: Object.freeze(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'] as const),
  }),
});

export const API_CALL_FORBIDDEN_REQUEST_HEADERS = Object.freeze([
  'authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'api-key', 'dpop',
  'host', 'content-length', 'transfer-encoding', 'connection',
]);

const SAFE_RESPONSE_HEADERS = new Set([
  'cache-control', 'content-encoding', 'content-length', 'content-type', 'date', 'etag',
  'last-modified', 'location', 'retry-after', 'server', 'vary', 'www-authenticate',
  'x-request-id', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset',
]);

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const CREDENTIAL_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface ApiCredentialRequest {
  readonly credentialId: string;
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export type ApiCredentialResolver = (
  request: ApiCredentialRequest,
) => Promise<Readonly<Record<string, string>> | null | undefined>
  | Readonly<Record<string, string>> | null | undefined;

export interface ApiClientRetryOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly retryStatuses?: readonly number[];
  readonly retryMethods?: readonly string[];
}

export interface ApiClientToolOptions {
  readonly enabled?: boolean;
  readonly baseUrl?: string;
  readonly allowedMethods?: readonly string[];
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly credentials?: ApiCredentialResolver;
  readonly allowedCredentialIds?: readonly string[];
  readonly maxResponseChars?: number;
  readonly maxBodyChars?: number;
  readonly maxUrlChars?: number;
  readonly retry?: boolean | ApiClientRetryOptions;
}

interface ResolvedApiConfig {
  readonly baseUrl: URL | null;
  readonly allowedMethods: ReadonlySet<string>;
  readonly defaultHeaders: Readonly<Record<string, string>>;
  readonly credentials: ApiCredentialResolver | null;
  readonly allowedCredentialIds: ReadonlySet<string> | null;
  readonly maxResponseChars: number;
  readonly maxBodyChars: number;
  readonly maxUrlChars: number;
  readonly retry: {
    maxAttempts: number; baseDelayMs: number; maxDelayMs: number;
    retryStatuses: ReadonlySet<number>; retryMethods: ReadonlySet<string>;
  } | null;
  readonly fetch: EgressFetcher;
}

interface ParsedApiInput {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | null;
  readonly credentialId: string | null;
}

function normalizeHeaders(
  value: unknown,
  label: string,
  mode: { rejectForbidden: boolean; config?: boolean },
): Readonly<Record<string, string>> {
  const fail = mode.config === true ? toolConfigError : toolInputError;
  if (value === undefined) return Object.freeze({});
  if (!isPlainRecord(value)) throw fail(`${label} must be an object`);
  const keys = Object.keys(value);
  if (keys.length > 32) throw fail(`${label} accepts at most 32 headers`);
  const out: Record<string, string> = {};
  for (const key of keys) {
    if (!HEADER_NAME.test(key)) throw fail(`${label} has invalid header name`);
    const name = key.toLowerCase();
    if (mode.rejectForbidden && API_CALL_FORBIDDEN_REQUEST_HEADERS.includes(name)) {
      throw toolInputError(`api_call cannot set forbidden header ${name}`, { header: name });
    }
    const raw = value[key];
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024 || /[\r\n]/.test(raw)) {
      throw fail(`${label}.${key} must be a single-line non-empty string`);
    }
    out[name] = raw;
  }
  return Object.freeze(out);
}

function normalizeBaseUrl(value: unknown): URL | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    throw toolConfigError('apiClient.baseUrl must be a non-empty URL string');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw toolConfigError('apiClient.baseUrl must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw toolConfigError('apiClient.baseUrl must use http or https');
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw toolConfigError('apiClient.baseUrl must not contain credentials, query or fragment');
  }
  return parsed;
}

function normalizeRetry(value: unknown): ResolvedApiConfig['retry'] {
  if (value === false) return null;
  const source = value === undefined || value === true
    ? {}
    : assertOptionsObject(value, ['maxAttempts', 'baseDelayMs', 'maxDelayMs', 'retryStatuses', 'retryMethods'], 'apiClient.retry');
  const maxAttempts = source.maxAttempts === undefined
    ? API_CLIENT_DEFAULTS.retry.maxAttempts
    : positiveIntegerOption(source.maxAttempts, 'apiClient.retry.maxAttempts', 1, 5);
  const baseDelayMs = source.baseDelayMs === undefined
    ? API_CLIENT_DEFAULTS.retry.baseDelayMs
    : positiveIntegerOption(source.baseDelayMs, 'apiClient.retry.baseDelayMs', 0, 10000);
  const maxDelayMs = source.maxDelayMs === undefined
    ? API_CLIENT_DEFAULTS.retry.maxDelayMs
    : positiveIntegerOption(source.maxDelayMs, 'apiClient.retry.maxDelayMs', 0, 60000);
  if (baseDelayMs > maxDelayMs) throw toolConfigError('apiClient.retry.baseDelayMs must not exceed maxDelayMs');
  let retryStatuses: ReadonlySet<number>;
  if (source.retryStatuses === undefined) {
    retryStatuses = new Set(API_CLIENT_DEFAULTS.retry.retryStatuses);
  } else {
    if (!Array.isArray(source.retryStatuses) || source.retryStatuses.length === 0 || source.retryStatuses.length > 8) {
      throw toolConfigError('apiClient.retry.retryStatuses must be a non-empty array of at most 8 statuses');
    }
    const statuses: number[] = [];
    for (const status of source.retryStatuses) {
      if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) {
        throw toolConfigError('apiClient.retry.retryStatuses entries must be HTTP error statuses');
      }
      if (!statuses.includes(status)) statuses.push(status);
    }
    retryStatuses = new Set(statuses);
  }
  let retryMethods: ReadonlySet<string>;
  if (source.retryMethods === undefined) {
    retryMethods = new Set(API_CLIENT_DEFAULTS.retry.retryMethods);
  } else {
    if (!Array.isArray(source.retryMethods) || source.retryMethods.length === 0 || source.retryMethods.length > 7) {
      throw toolConfigError('apiClient.retry.retryMethods must be a non-empty array of HTTP methods');
    }
    const methods = new Set<string>();
    for (const method of source.retryMethods) {
      if (typeof method !== 'string' || !(API_CLIENT_METHODS as readonly string[]).includes(method)) {
        throw toolConfigError(`apiClient.retry.retryMethods entry ${String(method)} is not an HTTP method`);
      }
      methods.add(method);
    }
    retryMethods = methods;
  }
  return { maxAttempts, baseDelayMs, maxDelayMs, retryStatuses, retryMethods };
}

function resolveConfig(raw: unknown, services: ToolServices): ResolvedApiConfig {
  const options = assertOptionsObject(raw, [
    'enabled', 'baseUrl', 'allowedMethods', 'defaultHeaders', 'credentials', 'allowedCredentialIds',
    'maxResponseChars', 'maxBodyChars', 'maxUrlChars', 'retry',
  ], 'apiClient');
  if (options.enabled !== undefined && typeof options.enabled !== 'boolean') {
    throw toolConfigError('apiClient.enabled must be a boolean');
  }
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  let allowedMethods: ReadonlySet<string>;
  if (options.allowedMethods === undefined) {
    allowedMethods = new Set(API_CLIENT_METHODS);
  } else {
    if (!Array.isArray(options.allowedMethods) || options.allowedMethods.length === 0) {
      throw toolConfigError('apiClient.allowedMethods must be a non-empty array');
    }
    const set = new Set<string>();
    for (const method of options.allowedMethods) {
      if (typeof method !== 'string' || !(API_CLIENT_METHODS as readonly string[]).includes(method)) {
        throw toolConfigError(`apiClient.allowedMethods entry ${String(method)} is not an HTTP method`);
      }
      set.add(method);
    }
    allowedMethods = set;
  }
  if (options.defaultHeaders !== undefined && !isPlainRecord(options.defaultHeaders)) {
    throw toolConfigError('apiClient.defaultHeaders must be an object');
  }
  const defaultHeaders = options.defaultHeaders === undefined
    ? Object.freeze({})
    : normalizeHeaders(options.defaultHeaders, 'apiClient.defaultHeaders', { rejectForbidden: false, config: true });
  if (options.credentials !== undefined && typeof options.credentials !== 'function') {
    throw toolConfigError('apiClient.credentials must be a function');
  }
  const credentials = (options.credentials as ApiCredentialResolver | undefined) ?? null;
  let allowedCredentialIds: ReadonlySet<string> | null = null;
  if (options.allowedCredentialIds !== undefined) {
    if (!Array.isArray(options.allowedCredentialIds) || options.allowedCredentialIds.length === 0
      || options.allowedCredentialIds.length > 64) {
      throw toolConfigError('apiClient.allowedCredentialIds must be a non-empty array of at most 64 ids');
    }
    const set = new Set<string>();
    for (const id of options.allowedCredentialIds) {
      if (typeof id !== 'string' || !CREDENTIAL_ID.test(id)) {
        throw toolConfigError('apiClient.allowedCredentialIds entries must be safe credential ids');
      }
      set.add(id);
    }
    allowedCredentialIds = set;
  }
  const maxResponseChars = options.maxResponseChars === undefined
    ? API_CLIENT_DEFAULTS.maxResponseChars
    : positiveIntegerOption(options.maxResponseChars, 'apiClient.maxResponseChars', 64, 1048576);
  const maxBodyChars = options.maxBodyChars === undefined
    ? API_CLIENT_DEFAULTS.maxBodyChars
    : positiveIntegerOption(options.maxBodyChars, 'apiClient.maxBodyChars', 16, 1048576);
  const maxUrlChars = options.maxUrlChars === undefined
    ? API_CLIENT_DEFAULTS.maxUrlChars
    : positiveIntegerOption(options.maxUrlChars, 'apiClient.maxUrlChars', 64, 8192);
  const retry = normalizeRetry(options.retry);
  if (services.fetch === undefined) throw toolConfigError('api_call requires a fetch implementation');
  return {
    baseUrl, allowedMethods, defaultHeaders, credentials, allowedCredentialIds,
    maxResponseChars, maxBodyChars, maxUrlChars, retry, fetch: services.fetch,
  };
}

function serializeBody(value: unknown, maxChars: number): { body: Uint8Array | null; json: boolean } {
  if (value === undefined || value === null) return { body: null, json: false };
  if (typeof value === 'string') {
    if (value.length === 0 || value.length > maxChars) {
      throw toolInputError(`api_call body string must be 1..${maxChars} characters`);
    }
    return { body: new TextEncoder().encode(value), json: false };
  }
  if (!isPlainRecord(value) && !Array.isArray(value)) {
    throw toolInputError('api_call body must be a string, object or array');
  }
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    throw toolInputError('api_call body is not JSON serializable');
  }
  if (json.length === 0 || json.length > maxChars) {
    throw toolInputError(`api_call JSON body must be 1..${maxChars} characters`);
  }
  return { body: new TextEncoder().encode(json), json: true };
}

function parseQueryValue(key: string, value: unknown, params: URLSearchParams): void {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) parseQueryScalar(key, item, params);
    return;
  }
  parseQueryScalar(key, value, params);
}

function parseQueryScalar(key: string, value: unknown, params: URLSearchParams): void {
  if (typeof value === 'string' || typeof value === 'boolean') {
    params.append(key, String(value));
    return;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    params.append(key, String(value));
    return;
  }
  throw toolInputError(`api_call query parameter ${key} must be a string, finite number, boolean or array`);
}

function resolveRequestUrl(
  urlValue: unknown,
  pathValue: unknown,
  queryValue: unknown,
  config: ResolvedApiConfig,
): URL {
  if (urlValue !== undefined && pathValue !== undefined) {
    throw toolInputError('api_call accepts either url or path, not both');
  }
  if (urlValue === undefined && pathValue === undefined) {
    throw toolInputError('api_call requires url or path');
  }
  let parsed: URL;
  if (urlValue !== undefined) {
    if (typeof urlValue !== 'string' || urlValue.length === 0 || urlValue.length > config.maxUrlChars
      || /[\u0000-\u001f\u007f]/.test(urlValue)) {
      throw toolInputError(`api_call url must be a 1..${config.maxUrlChars} character URL without controls`);
    }
    try {
      parsed = new URL(urlValue);
    } catch {
      throw toolInputError('api_call url must be a valid URL');
    }
  } else {
    if (config.baseUrl === null) throw toolInputError('api_call path requires apiClient.baseUrl');
    if (typeof pathValue !== 'string' || pathValue.length === 0 || pathValue.length > config.maxUrlChars
      || /[\u0000-\u001f\u007f ]/.test(pathValue) || pathValue.includes('?') || pathValue.includes('#')
      || pathValue.startsWith('//') || pathValue.includes('\\')) {
      throw toolInputError('api_call path must be a relative path without query, fragment, spaces or backslashes');
    }
    const baseText = config.baseUrl.href.endsWith('/') ? config.baseUrl.href : `${config.baseUrl.href}/`;
    parsed = new URL(pathValue.replace(/^\/+/, ''), baseText);
    if (parsed.origin !== config.baseUrl.origin) throw toolInputError('api_call path must stay on the configured baseUrl origin');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw toolInputError('api_call url must use http or https');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw toolInputError('api_call url must not contain credentials');
  }
  if (isPlainRecord(queryValue)) {
    for (const key of Object.keys(queryValue).sort()) {
      if (key.length === 0 || /[\u0000-\u001f\u007f]/.test(key)) {
        throw toolInputError('api_call query keys must be non-empty printable strings');
      }
      parseQueryValue(key, queryValue[key], parsed.searchParams);
    }
  } else if (queryValue !== undefined) {
    throw toolInputError('api_call query must be an object');
  }
  if (parsed.href.length > config.maxUrlChars) {
    throw toolInputError(`api_call resolved URL exceeds ${config.maxUrlChars} characters`);
  }
  return parsed;
}

function parseApiInput(raw: unknown, config: ResolvedApiConfig): ParsedApiInput {
  const input = assertInputObject(raw, ['method', 'url', 'path', 'query', 'headers', 'body', 'credentialId'], 'api_call input');
  let method = 'GET';
  if (input.method !== undefined) {
    if (typeof input.method !== 'string') throw toolInputError('api_call method must be a string');
    method = input.method.trim().toUpperCase();
  }
  if (!config.allowedMethods.has(method)) throw toolInputError(`api_call method ${method} is not allowed`);
  if (method === 'GET' || method === 'HEAD') {
    if (input.body !== undefined && input.body !== null) {
      throw toolInputError(`api_call body is not allowed for ${method}`);
    }
  }
  const url = resolveRequestUrl(input.url, input.path, input.query, config);
  const inputHeaders = normalizeHeaders(input.headers, 'api_call headers', { rejectForbidden: true });
  const { body, json } = serializeBody(input.body, config.maxBodyChars);
  const headers: Record<string, string> = { ...config.defaultHeaders, ...inputHeaders };
  if (json && headers['content-type'] === undefined) headers['content-type'] = 'application/json';
  let credentialId: string | null = null;
  if (input.credentialId !== undefined) {
    if (typeof input.credentialId !== 'string' || !CREDENTIAL_ID.test(input.credentialId)) {
      throw toolInputError('api_call credentialId must be 1..128 safe characters');
    }
    credentialId = input.credentialId;
    if (config.allowedCredentialIds !== null && !config.allowedCredentialIds.has(credentialId)) {
      throw new SandboxError(API_CLIENT_ERRORS.CREDENTIAL, `api_call credential ${credentialId} is not allowed`);
    }
  }
  return {
    method, url: url.href, headers: Object.freeze(headers), body, credentialId,
  };
}

function resolveCredentialHeaders(
  resolver: ApiCredentialResolver | null,
  input: ParsedApiInput,
  baseHeaders: Readonly<Record<string, string>>,
): Promise<Readonly<Record<string, string>>> | Readonly<Record<string, string>> {
  const credentialId = input.credentialId;
  if (credentialId === null) return {};
  if (resolver === null) {
    throw new SandboxError(API_CLIENT_ERRORS.CREDENTIAL, 'api_call credential resolver is not configured');
  }
  return Promise.resolve()
    .then(() => resolver({
      credentialId, method: input.method, url: input.url, headers: baseHeaders,
    }))
    .then((resolved) => {
      if (resolved === null || resolved === undefined) {
        throw new SandboxError(API_CLIENT_ERRORS.CREDENTIAL, 'api_call credential was not resolved');
      }
      if (!isPlainRecord(resolved)) {
        throw new SandboxError(API_CLIENT_ERRORS.CREDENTIAL, 'api_call credential resolver returned malformed headers');
      }
      const out: Record<string, string> = {};
      for (const [name, value] of Object.entries(resolved)) {
        if (!HEADER_NAME.test(name) || typeof value !== 'string'
          || value.length === 0 || value.length > 4096 || /[\r\n]/.test(value)) {
          throw new SandboxError(API_CLIENT_ERRORS.CREDENTIAL, 'api_call credential resolver returned malformed headers');
        }
        out[name.toLowerCase()] = value;
      }
      return Object.freeze(out);
    })
    .catch((error: unknown) => {
      if (error instanceof SandboxError) throw error;
      throw new SandboxError(API_CLIENT_ERRORS.CREDENTIAL, 'api_call credential resolver failed');
    });
}

function safeHeaders(headers: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (SAFE_RESPONSE_HEADERS.has(lower)) out[lower] = value;
  }
  return Object.freeze(out);
}

export function createApiClientTool(rawOptions: unknown, services: ToolServices): SandboxTool {
  const config = resolveConfig(rawOptions, services);

  const inputSchema = deepFreeze({
    type: 'object',
    additionalProperties: false,
    properties: {
      method: {
        type: 'string', enum: [...config.allowedMethods].sort(), default: 'GET',
        description: 'HTTP method.',
      },
      url: {
        type: 'string', minLength: 1, maxLength: config.maxUrlChars,
        description: 'Absolute http or https URL. Mutually exclusive with path.',
      },
      path: {
        type: 'string', minLength: 1, maxLength: config.maxUrlChars,
        description: 'Path relative to the configured baseUrl. Mutually exclusive with url.',
      },
      query: {
        type: 'object',
        description: 'Query parameters; values may be strings, finite numbers, booleans or arrays of those.',
        additionalProperties: true,
      },
      headers: {
        type: 'object', additionalProperties: { type: 'string' },
        description: 'Non-credential request headers. Credential headers are rejected; use credentialId.',
      },
      body: {
        type: ['string', 'object', 'array'],
        description: 'Request body for methods other than GET and HEAD.',
      },
      credentialId: {
        type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$',
        description: 'Opaque credential reference resolved by the host; secrets never enter tool output.',
      },
    },
  });

  return Object.freeze({
    name: API_CLIENT_TOOL_NAME,
    description: 'Call an HTTP API through the host egress fetcher with bounded output and host-resolved credentials.',
    inputSchema,
    async execute(rawInput: unknown, context: SandboxToolContext): Promise<Readonly<Record<string, unknown>>> {
      const input = parseApiInput(rawInput, config);
      const runId = context.runId ?? 'sandbox-tools';
      const tenant = context.tenant === undefined ? null : context.tenant;
      let attempt = 0;
      let finalResponse = null as Awaited<ReturnType<EgressFetcher['fetch']>> | null;
      for (;;) {
        attempt += 1;
        const credentialHeaders = await resolveCredentialHeaders(config.credentials, input, input.headers);
        const headers: Record<string, string> = { ...input.headers, ...credentialHeaders };
        try {
          finalResponse = await config.fetch.fetch({
            runId, url: input.url, method: input.method, headers, body: input.body,
            ...(tenant === null ? {} : { tenant }),
          });
        } catch (error) {
          if (error instanceof SandboxError) throw error;
          throw new SandboxError(API_CLIENT_ERRORS.TRANSPORT, `api_call transport failed: ${(error as Error).message}`);
        }
        if (config.retry !== null && attempt < config.retry.maxAttempts
          && config.retry.retryMethods.has(input.method)
          && config.retry.retryStatuses.has(finalResponse.status)) {
          const delay = retryDelayMs(
            lowerResponseHeaders(finalResponse.headers)['retry-after'],
            attempt, config.retry.baseDelayMs, config.retry.maxDelayMs, services.now(),
          );
          if (delay > 0) await services.sleep(delay);
          continue;
        }
        break;
      }
      const responseHeaders = lowerResponseHeaders(finalResponse.headers);
      const decoded = new TextDecoder().decode(finalResponse.body);
      const truncated = finalResponse.truncated || decoded.length > config.maxResponseChars;
      const bodyText = decoded.length > config.maxResponseChars
        ? decoded.slice(0, config.maxResponseChars)
        : decoded;
      return Object.freeze({
        method: input.method,
        url: input.url,
        status: finalResponse.status,
        headers: safeHeaders(responseHeaders),
        body: bodyText,
        truncated,
        bytes: finalResponse.retained,
        attempts: attempt,
        retried: attempt > 1,
      });
    },
  });
}

function lowerResponseHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) out[name.toLowerCase()] = value;
  return out;
}
