// API-skill runtime transport over the host `api_call` sandbox tool.
//
// `executeSkill` and the skill delegate executor run composed skills against
// an injected transport (`{ invoke(request) }`). This adapter maps one resolved
// step request onto the sandbox `api_call` tool so API-chain skills execute
// through the host egress fetcher, credential resolver and response bounds
// instead of opening a second network path. The skill never chooses a
// credential: the host fixes the credential id and any static headers when it
// builds the transport. A tool refusal becomes a status-0 response carrying the
// refusal code, so the skill's own onFailure/retry transitions decide the next
// step instead of the transport inventing one.

import {
  ApiSkillError, deepFreeze, isObject,
} from './internal.js';

export const API_SKILL_TOOL_TRANSPORT_DEFAULTS = Object.freeze({
  tool: 'api_call',
  maxPathChars: 2048,
});

export const API_SKILL_TOOL_TRANSPORT_ERRORS = Object.freeze({
  CONFIG: 'E_APISKILL_TRANSPORT_CONFIG',
  INPUT: 'E_APISKILL_TRANSPORT_INPUT',
  RESULT: 'E_APISKILL_TRANSPORT_RESULT',
} as const);

export interface ApiSkillToolInvoker {
  execute(tool: string, input: unknown): unknown | Promise<unknown>;
}

export interface ApiSkillToolTransportError {
  readonly code: string;
  readonly message: string;
}

export type ApiSkillToolTransportResponse =
  | { readonly status: number; readonly body: unknown }
  | { readonly status: 0; readonly body: null; readonly error: ApiSkillToolTransportError };

export interface ApiSkillToolTransport {
  readonly tool: string;
  invoke(request: unknown): Promise<ApiSkillToolTransportResponse>;
}

export interface ApiSkillToolTransportOptions {
  readonly tool?: string;
  readonly credentialId?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly maxPathChars?: number;
}

const OPTION_KEYS = ['tool', 'credentialId', 'headers', 'maxPathChars'] as const;
const REQUEST_KEYS = ['stepId', 'operationId', 'method', 'path', 'parameters', 'body'] as const;
const PARAMETER_KEYS = ['path', 'query'] as const;
const TOOL_NAME = /^[A-Za-z0-9._:-]{1,64}$/;
const METHOD_NAME = /^[A-Za-z]{1,16}$/;
const CREDENTIAL_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PATH_UNSAFE = /[\u0000-\u0020\u007f]/;
const MAX_HEADERS = 32;

const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

const configError = (message: string, details: Record<string, unknown> = {}): ApiSkillError =>
  new ApiSkillError(API_SKILL_TOOL_TRANSPORT_ERRORS.CONFIG, message, details);

const transportInputError = (message: string, details: Record<string, unknown> = {}): ApiSkillError =>
  new ApiSkillError(API_SKILL_TOOL_TRANSPORT_ERRORS.INPUT, message, details);

const resultError = (message: string, details: Record<string, unknown> = {}): ApiSkillError =>
  new ApiSkillError(API_SKILL_TOOL_TRANSPORT_ERRORS.RESULT, message, details);

function normalizeHeaders(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return Object.freeze({});
  if (!isObject(value)) throw configError('api skill transport headers must be an object');
  const keys = Object.keys(value);
  if (keys.length > MAX_HEADERS) {
    throw configError(`api skill transport accepts at most ${MAX_HEADERS} headers`);
  }
  const out: Record<string, string> = {};
  for (const key of keys) {
    if (!HEADER_NAME.test(key)) throw configError('api skill transport has an invalid header name');
    const headerValue = value[key];
    if (typeof headerValue !== 'string' || headerValue.length === 0 || headerValue.length > 1024
      || /[\r\n]/.test(headerValue)) {
      throw configError(`api skill transport header ${key} must be a single-line non-empty string`);
    }
    out[key.toLowerCase()] = headerValue;
  }
  return Object.freeze(out);
}

function pathParamText(name: string, value: unknown): string {
  if (typeof value === 'string') {
    if (value.length === 0) throw transportInputError(`path parameter ${name} must not be empty`);
    return encodeURIComponent(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw transportInputError(`path parameter ${name} must be a finite number`);
    return encodeURIComponent(String(value));
  }
  if (typeof value === 'boolean') return String(value);
  throw transportInputError(`path parameter ${name} must be a string, finite number or boolean`);
}

function resolvePath(template: unknown, pathParams: Record<string, unknown>, maxPathChars: number): string {
  if (typeof template !== 'string' || template.length === 0 || template.length > maxPathChars
    || !template.startsWith('/') || template.includes('?') || template.includes('#')
    || template.includes('\\') || PATH_UNSAFE.test(template)) {
    throw transportInputError(`request path must be a relative template of at most ${maxPathChars} characters`);
  }
  const used = new Set<string>();
  let cursor = 0;
  let out = '';
  while (cursor < template.length) {
    const open = template.indexOf('{', cursor);
    if (open === -1) break;
    const close = template.indexOf('}', open + 1);
    if (close === -1) throw transportInputError('request path template has an unclosed parameter');
    const name = template.slice(open + 1, close);
    if (!PARAM_NAME.test(name)) throw transportInputError('request path template has an invalid parameter name');
    if (!hasOwn(pathParams, name)) throw transportInputError(`request path parameter ${name} is not bound`);
    out += template.slice(cursor, open) + pathParamText(name, pathParams[name]);
    used.add(name);
    cursor = close + 1;
  }
  out += template.slice(cursor);
  if (out.includes('{') || out.includes('}')) {
    throw transportInputError('request path template has unbalanced braces');
  }
  for (const name of Object.keys(pathParams)) {
    if (!used.has(name)) throw transportInputError(`path parameter ${name} is not used by the path template`);
  }
  if (out.includes('//')) throw transportInputError('request path must not contain empty segments');
  for (const segment of out.split('/')) {
    if (segment === '.' || segment === '..') throw transportInputError('request path must not contain dot segments');
  }
  return out;
}

function failedResponse(envelope: Record<string, unknown>): ApiSkillToolTransportResponse {
  const error = isObject(envelope.error) ? envelope.error : {};
  const code = typeof error.code === 'string' && error.code.length > 0
    ? error.code.slice(0, 128) : 'E_TOOL_CALL_FAILED';
  const message = typeof error.message === 'string' && error.message.length > 0
    ? error.message.slice(0, 512) : 'tool call failed';
  return deepFreeze({ status: 0 as const, body: null, error: { code, message } });
}

function parseResponseBody(text: string, headers: unknown): unknown {
  const contentType = isObject(headers) && typeof headers['content-type'] === 'string'
    ? headers['content-type'].toLowerCase()
    : '';
  if (!contentType.includes('json')) return text;
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function createApiCallTransport(invoker: unknown, rawOptions: unknown = {}): ApiSkillToolTransport {
  if (!isObject(invoker) || typeof invoker.execute !== 'function') {
    throw configError('api skill transport needs an invoker with execute(tool, input)');
  }
  if (!isObject(rawOptions)) throw configError('api skill transport options must be an object');
  for (const key of Object.keys(rawOptions)) {
    if (!(OPTION_KEYS as readonly string[]).includes(key)) {
      throw configError(`api skill transport has unknown option ${key}`);
    }
  }
  const tool = rawOptions.tool === undefined ? API_SKILL_TOOL_TRANSPORT_DEFAULTS.tool : rawOptions.tool;
  if (typeof tool !== 'string' || !TOOL_NAME.test(tool)) {
    throw configError('api skill transport tool must be a 1..64 character tool name');
  }
  let credentialId: string | null = null;
  if (rawOptions.credentialId !== undefined) {
    if (typeof rawOptions.credentialId !== 'string' || !CREDENTIAL_ID.test(rawOptions.credentialId)) {
      throw configError('api skill transport credentialId must be a safe credential id');
    }
    credentialId = rawOptions.credentialId;
  }
  const extraHeaders = normalizeHeaders(rawOptions.headers);
  const maxPathChars = rawOptions.maxPathChars === undefined
    ? API_SKILL_TOOL_TRANSPORT_DEFAULTS.maxPathChars : rawOptions.maxPathChars;
  if (typeof maxPathChars !== 'number' || !Number.isInteger(maxPathChars)
    || maxPathChars < 16 || maxPathChars > 8192) {
    throw configError('api skill transport maxPathChars must be an integer between 16 and 8192');
  }
  const hostInvoker = invoker as unknown as ApiSkillToolInvoker;

  const invoke = async (rawRequest: unknown): Promise<ApiSkillToolTransportResponse> => {
    if (!isObject(rawRequest)) throw transportInputError('api skill transport request must be an object');
    for (const key of Object.keys(rawRequest)) {
      if (!(REQUEST_KEYS as readonly string[]).includes(key)) {
        throw transportInputError(`api skill transport request has unknown field ${key}`);
      }
    }
    const rawMethod = rawRequest.method;
    if (typeof rawMethod !== 'string' || !METHOD_NAME.test(rawMethod)) {
      throw transportInputError('api skill transport request method must be an HTTP method name');
    }
    const method = rawMethod.toUpperCase();
    const rawParameters = rawRequest.parameters;
    let pathParams: Record<string, unknown> = {};
    let query: Record<string, unknown> = {};
    if (rawParameters !== undefined) {
      if (!isObject(rawParameters)) {
        throw transportInputError('api skill transport request parameters must be an object');
      }
      for (const key of Object.keys(rawParameters)) {
        if (!(PARAMETER_KEYS as readonly string[]).includes(key)) {
          throw transportInputError(`api skill transport request parameters have unknown field ${key}`);
        }
      }
      if (rawParameters.path !== undefined) {
        if (!isObject(rawParameters.path)) {
          throw transportInputError('api skill transport request parameters.path must be an object');
        }
        pathParams = rawParameters.path;
      }
      if (rawParameters.query !== undefined) {
        if (!isObject(rawParameters.query)) {
          throw transportInputError('api skill transport request parameters.query must be an object');
        }
        query = rawParameters.query;
      }
    }
    const rawBody = rawRequest.body;
    if (rawBody !== undefined && !isObject(rawBody)) {
      throw transportInputError('api skill transport request body must be an object');
    }
    const resolvedPath = resolvePath(rawRequest.path, pathParams, maxPathChars);
    const input: Record<string, unknown> = { method, path: resolvedPath };
    if (Object.keys(query).length > 0) input.query = query;
    if (rawBody !== undefined && Object.keys(rawBody).length > 0) input.body = rawBody;
    if (Object.keys(extraHeaders).length > 0) input.headers = extraHeaders;
    if (credentialId !== null) input.credentialId = credentialId;
    let envelope: unknown;
    try {
      envelope = await hostInvoker.execute(tool, input);
    } catch {
      throw resultError(`api skill transport tool ${tool} threw instead of returning an envelope`);
    }
    if (!isObject(envelope) || typeof envelope.ok !== 'boolean') {
      throw resultError(`api skill transport tool ${tool} returned a malformed envelope`);
    }
    if (!envelope.ok) return failedResponse(envelope);
    const output = envelope.output;
    if (!isObject(output)) throw resultError(`api skill transport tool ${tool} returned no output object`);
    const status = output.status;
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
      throw resultError(`api skill transport tool ${tool} returned an invalid status`);
    }
    const bodyText = output.body;
    if (typeof bodyText !== 'string') {
      throw resultError(`api skill transport tool ${tool} returned a non-text body`);
    }
    return deepFreeze({ status, body: parseResponseBody(bodyText, output.headers) });
  };

  return Object.freeze({ tool, invoke });
}
