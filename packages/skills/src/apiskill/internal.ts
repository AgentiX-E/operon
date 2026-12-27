// Shared helpers for the API-skill layer: stable schema identifiers, one typed
// error, and small value utilities. No network and no scheduler live here.

export const API_SKILL_CATALOG_SCHEMA = 'operon.apiskill.catalog/v1';
export const API_SKILL_SCHEMA = 'operon.apiskill.skill/v1';

export const API_SKILL_ERRORS = Object.freeze({
  INPUT: 'E_API_SKILL_INPUT',
  UNKNOWN_OPERATION: 'E_COMPOSE_UNKNOWN_OPERATION',
  UNRESOLVED_BINDING: 'E_COMPOSE_UNRESOLVED_BINDING',
  CYCLE: 'E_COMPOSE_CYCLE',
  INLINE_CODE: 'E_COMPOSE_INLINE_CODE',
  SECRET_LITERAL: 'E_COMPOSE_SECRET_LITERAL',
  NO_OPERATION: 'E_COMPOSE_NO_OPERATION',
  ENV_UNAVAILABLE: 'E_APISKILL_ENV_UNAVAILABLE',
  PATH_PARAM: 'E_APISKILL_PATH_PARAM',
  EVALUATION_UNAVAILABLE: 'E_APISKILL_EVALUATION_UNAVAILABLE',
  EVALUATION_NOT_PASSING: 'E_APISKILL_EVALUATION_NOT_PASSING',
  EVALUATION_STALE: 'E_APISKILL_EVALUATION_STALE',
  ENVIRONMENT_NOT_EVALUABLE: 'E_APISKILL_ENVIRONMENT_NOT_EVALUABLE',
  NOT_PROD: 'E_APISKILL_NOT_PROD',
  RELEASE_STALE: 'E_APISKILL_RELEASE_STALE',
  REVIEW_UNKNOWN: 'E_APISKILL_REVIEW_UNKNOWN',
  REVIEW_CONFLICT: 'E_APISKILL_REVIEW_CONFLICT',
  REVIEW_DECISION: 'E_APISKILL_REVIEW_DECISION',
  REVIEW_CLOSED: 'E_APISKILL_REVIEW_CLOSED',
  FACT_INVALID: 'E_API_SKILL_FACT_INVALID',
  FACT_CONFLICT: 'E_API_SKILL_FACT_CONFLICT',
  FACT_UNKNOWN_RELEASE: 'E_API_SKILL_FACT_UNKNOWN_RELEASE',
  FACT_MISMATCH: 'E_API_SKILL_FACT_MISMATCH',
  UNKNOWN_CHANGE_SET: 'E_APISKILL_UNKNOWN_CHANGE_SET',
  PROXY_NO_SESSION: 'E_PROXY_NO_SESSION',
  PROXY_CREDENTIAL: 'E_PROXY_CREDENTIAL',
  PROXY_CREDENTIAL_HITL: 'E_PROXY_CREDENTIAL_HITL',
  CREDENTIAL_EXHAUSTED: 'E_CREDENTIAL_EXHAUSTED',
  EGRESS_NOT_WHITELISTED: 'E_EGRESS_NOT_WHITELISTED',
  EGRESS_TIMEOUT: 'E_EGRESS_TIMEOUT',
  EGRESS_TRANSPORT: 'E_EGRESS_TRANSPORT',
  SECRET_MISSING: 'E_APISKILL_SECRET_MISSING',
  PLANNER_HTTP: 'E_APISKILL_PLANNER_HTTP',
  PLANNER_RESPONSE: 'E_APISKILL_PLANNER_RESPONSE',
  EMBEDDING_HTTP: 'E_APISKILL_EMBEDDING_HTTP',
  EMBEDDING_RATE_LIMIT: 'E_APISKILL_EMBEDDING_RATE_LIMIT',
  EMBEDDING_RESPONSE: 'E_APISKILL_EMBEDDING_RESPONSE',
  HITL_HTTP: 'E_APISKILL_HITL_HTTP',
  HITL_RESPONSE: 'E_APISKILL_HITL_RESPONSE',
  HITL_TASK_UNKNOWN: 'E_HITL_TASK_UNKNOWN',
  HITL_CLOSED: 'E_HITL_CLOSED',
  HITL_REVISION_CONFLICT: 'E_HITL_REVISION_CONFLICT',
  HITL_ANSWER_INVALID: 'E_HITL_ANSWER_INVALID',
  HITL_ANSWER_CONFLICT: 'E_HITL_ANSWER_CONFLICT',
  HITL_EXPIRED: 'E_HITL_EXPIRED',
  HITL_ROUTE_NOT_FOUND: 'E_HITL_ROUTE_NOT_FOUND',
  HITL_INTERNAL: 'E_HITL_INTERNAL',
  PROXY_CONNECT: 'E_APISKILL_PROXY_CONNECT',
  PROXY_AUTH: 'E_APISKILL_PROXY_AUTH',
  PROXY_RESPONSE: 'E_APISKILL_PROXY_RESPONSE',
  RPC_PROTOCOL: 'E_STAFF_PROXY_RPC_PROTOCOL',
  RPC_TRANSPORT: 'E_STAFF_PROXY_RPC_TRANSPORT',
  RPC_INTERNAL: 'E_STAFF_PROXY_RPC_INTERNAL',
  BUDGET: 'E_APISKILL_BUDGET',
  OBSERVABILITY: 'E_APISKILL_OBSERVABILITY',
});

export class ApiSkillError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiSkillError';
    this.code = code;
    this.details = details;
  }
}

/** Typed Staff Proxy failure (`E_PROXY_*`, `E_CREDENTIAL_*`, `E_EGRESS_*`). */
export class ProxyError extends ApiSkillError {
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details);
    this.name = 'ProxyError';
  }
}

/** Typed HTTP planner adapter failure (`E_APISKILL_PLANNER_*`). */
export class PlannerError extends ApiSkillError {
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details);
    this.name = 'PlannerError';
  }
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Typed HITL-over-HTTP failure (`E_APISKILL_HITL_*`). */
export class HitlHttpError extends ApiSkillError {
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details);
    this.name = 'HitlHttpError';
  }
}

export function inputError(message: string, details: Record<string, unknown> = {}): ApiSkillError {
  return new ApiSkillError(API_SKILL_ERRORS.INPUT, message, details);
}

/** Minimal response surface shared by Fetch `Response` and test doubles. */
export interface BodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<unknown>;
}

export interface ResponseBody {
  cancel?: () => Promise<unknown>;
  getReader?: () => BodyReader;
}

export interface ResponseLike {
  body?: ResponseBody | null;
  text?: () => Promise<string>;
  json?: () => Promise<unknown>;
  status?: number;
  ok?: boolean;
  headers?: { get(name: string): string | null };
}

/**
 * Release an unread response body. Fetch implementations hold keep-alive
 * connections and buffers until the body is read or cancelled, so every early
 * exit on a non-2xx status calls this before throwing or retrying.
 */
export async function cancelResponseBody(response: ResponseLike | null | undefined): Promise<void> {
  if (typeof response?.body?.cancel === 'function') {
    try {
      await response.body.cancel();
    } catch {
      // A locked or already-consumed stream has nothing left to release.
    }
  }
}

/**
 * Read a response body as UTF-8 text with a hard byte ceiling. A response that
 * exposes a stream is read incrementally and cancelled at the ceiling, so an
 * oversized body cannot be buffered in memory before the size check; simple
 * response doubles without a stream fall back to `text()`. The caller decides
 * which named response error an exceeded ceiling is.
 */
export async function readBoundedText(
  response: ResponseLike,
  maxBytes: number,
): Promise<{ text: string; exceeded: boolean }> {
  const reader = response.body?.getReader;
  if (!response || typeof reader !== 'function') {
    const text = await (response.text as () => Promise<string>)();
    return { text, exceeded: Buffer.byteLength(text, 'utf8') > maxBytes };
  }
  const stream = reader.call(response.body);
  const chunks: Buffer[] = [];
  let bytes = 0;
  let exceeded = false;
  for (;;) {
    const { done, value } = await stream.read();
    if (done) break;
    const chunk = Buffer.from(value!.buffer, value!.byteOffset, value!.byteLength);
    if (bytes + chunk.length > maxBytes) {
      chunks.push(chunk.subarray(0, maxBytes - bytes));
      exceeded = true;
      await stream.cancel();
      break;
    }
    chunks.push(chunk);
    bytes += chunk.length;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), exceeded };
}

/** Recursively freeze a catalog or skill so callers cannot mutate shared state. */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

/** Upper snake case for a header or scheme name (`X-API-Key` -> `X_API_KEY`). */
export function upperSnake(name: unknown): string {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

/** Replace `{name}` placeholders with a linear scanner (no backtracking regex). */
export function mapTemplateParams(template: string, mapper: (name: string) => string): string {
  let out = '';
  let at = 0;
  while (at < template.length) {
    const open = template.indexOf('{', at);
    if (open === -1) {
      out += template.slice(at);
      break;
    }
    const close = template.indexOf('}', open + 1);
    if (close === -1) {
      out += template.slice(at);
      break;
    }
    if (close === open + 1) {
      out += template.slice(at, close + 1);
    } else {
      out += template.slice(at, open) + mapper(template.slice(open + 1, close));
    }
    at = close + 1;
  }
  return out;
}
