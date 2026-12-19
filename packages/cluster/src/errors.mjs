// Named refusals for the cluster routing layer and their RFC 9457 mapping.
//
// The cluster layer owns transport concerns only: parsing, authentication,
// authorization, idempotency, the expected-LSN format check and envelope
// translation. Every refusal it can produce has one stable code here.

export const CLUSTER_ERRORS = Object.freeze({
  JOB_INVALID: 'E_CLUSTER_JOB_INVALID',
  CONFIG: 'E_CLUSTER_CONFIG',
  REQUEST_INVALID: 'E_CLUSTER_REQUEST_INVALID',
  ROUTE_UNKNOWN: 'E_CLUSTER_ROUTE_UNKNOWN',
  METHOD_NOT_ALLOWED: 'E_CLUSTER_METHOD_NOT_ALLOWED',
  BODY_INVALID: 'E_CLUSTER_BODY_INVALID',
  ENVELOPE_INVALID: 'E_CLUSTER_ENVELOPE_INVALID',
  UNAUTHENTICATED: 'E_CLUSTER_UNAUTHENTICATED',
  AUTH_SCHEME: 'E_CLUSTER_AUTH_SCHEME',
  TOKEN_INVALID: 'E_CLUSTER_TOKEN_INVALID',
  NOT_WIRED: 'E_CLUSTER_NOT_WIRED',
  FORBIDDEN: 'E_CLUSTER_FORBIDDEN',
  TENANT_SCOPE: 'E_CLUSTER_TENANT_SCOPE',
  IDEMPOTENCY_REQUIRED: 'E_CLUSTER_IDEMPOTENCY_REQUIRED',
  IDEMPOTENCY_CONFLICT: 'E_CLUSTER_IDEMPOTENCY_CONFLICT',
  IDEMPOTENCY_INFLIGHT: 'E_CLUSTER_IDEMPOTENCY_INFLIGHT',
  CAS_FORMAT: 'E_CLUSTER_CAS_FORMAT',
  CURSOR_INVALID: 'E_CLUSTER_CURSOR_INVALID',
  STREAM_EVENTS: 'E_CLUSTER_STREAM_EVENTS',
  INTERNAL: 'E_CLUSTER_INTERNAL',
});

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

const CLUSTER_STATUS = Object.freeze({
  [CLUSTER_ERRORS.JOB_INVALID]: 400,
  [CLUSTER_ERRORS.CONFIG]: 500,
  [CLUSTER_ERRORS.REQUEST_INVALID]: 400,
  [CLUSTER_ERRORS.ROUTE_UNKNOWN]: 404,
  [CLUSTER_ERRORS.METHOD_NOT_ALLOWED]: 405,
  [CLUSTER_ERRORS.BODY_INVALID]: 400,
  [CLUSTER_ERRORS.ENVELOPE_INVALID]: 500,
  [CLUSTER_ERRORS.UNAUTHENTICATED]: 401,
  [CLUSTER_ERRORS.AUTH_SCHEME]: 401,
  [CLUSTER_ERRORS.TOKEN_INVALID]: 401,
  [CLUSTER_ERRORS.NOT_WIRED]: 500,
  [CLUSTER_ERRORS.FORBIDDEN]: 403,
  [CLUSTER_ERRORS.TENANT_SCOPE]: 403,
  [CLUSTER_ERRORS.IDEMPOTENCY_REQUIRED]: 400,
  [CLUSTER_ERRORS.IDEMPOTENCY_CONFLICT]: 422,
  [CLUSTER_ERRORS.IDEMPOTENCY_INFLIGHT]: 409,
  [CLUSTER_ERRORS.CAS_FORMAT]: 400,
  [CLUSTER_ERRORS.CURSOR_INVALID]: 400,
  [CLUSTER_ERRORS.STREAM_EVENTS]: 500,
  [CLUSTER_ERRORS.INTERNAL]: 500,
});

// Domain refusals the transport translates without knowing their meaning.
const DOMAIN_STATUS = Object.freeze({
  E_WORKFLOW_CAS_CONFLICT: 409,
  E_WORKFLOW_DUPLICATE_FIRE: 409,
  E_WORKFLOW_EPOCH_FENCED: 409,
  E_WORKFLOW_IDEMPOTENT_REPLAY: 409,
  E_NOT_LEADER: 409,
  E_TENANT_SCOPE: 403,
});

export const PROBLEM_STATUS = CLUSTER_STATUS;

export const RETRYABLE_CODES = Object.freeze(new Set([CLUSTER_ERRORS.IDEMPOTENCY_INFLIGHT]));

export class ClusterError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ClusterError';
    this.code = code;
    this.details = details;
  }
}

/** Translate any refusal into the six-key `application/problem+json` body. */
export function problemOf(input) {
  const raw = input !== null && typeof input === 'object' && typeof input.code === 'string' && input.code.length > 0
    ? input.code
    : CLUSTER_ERRORS.INTERNAL;
  const code = CLUSTER_STATUS[raw] !== undefined
    ? raw
    : (DOMAIN_STATUS[raw] !== undefined ? raw : CLUSTER_ERRORS.INTERNAL);
  const status = CLUSTER_STATUS[code] ?? DOMAIN_STATUS[code];
  return Object.freeze({
    type: 'about:blank',
    title: code,
    status,
    code,
    retryable: RETRYABLE_CODES.has(code),
    engineWriteDelta: 0,
  });
}
