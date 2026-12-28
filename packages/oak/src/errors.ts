// Named refusals for the compiled kernel package.
//
// Every refusal carries a stable code and optional structured details. The
// codes are a closed table: metric labels and bundle diagnostics only ever use
// values from it, never free text.

export const OAK_ERRORS = Object.freeze({
  UNKNOWN_CLASS: 'E_OAK_UNKNOWN_CLASS',
  UNKNOWN_PROPERTY: 'E_OAK_UNKNOWN_PROPERTY',
  QUERY_INVALID: 'E_OAK_QUERY_INVALID',
  INCONSISTENT_ONTOLOGY: 'E_OAK_INCONSISTENT_ONTOLOGY',
  UNSATISFIABLE_CLASS: 'E_OAK_UNSATISFIABLE_CLASS',
  FUNCTION_UNTYPED: 'E_OAK_FUNCTION_UNTYPED',
  FUNCTION_UNKNOWN: 'E_OAK_FUNCTION_UNKNOWN',
  FUNCTION_DUPLICATE: 'E_OAK_FUNCTION_DUPLICATE',
  UNKNOWN_OPERATOR: 'E_OAK_UNKNOWN_OPERATOR',
  TRIAL_FAILED: 'E_OAK_TRIAL_FAILED',
  DSL_FORBIDDEN_NODE: 'E_OAK_DSL_FORBIDDEN_NODE',
  GRAPH_DANGLING: 'E_OAK_GRAPH_DANGLING',
  GRAPH_DISCONNECTED: 'E_OAK_GRAPH_DISCONNECTED',
  GRAPH_MISSING_FIELD: 'E_OAK_GRAPH_MISSING_FIELD',
  KERNEL_FROZEN: 'E_OAK_KERNEL_FROZEN',
  KERNEL_DIGEST_MISMATCH: 'E_OAK_KERNEL_DIGEST_MISMATCH',
  PATCH_NOT_SIGNED: 'E_OAK_PATCH_NOT_SIGNED',
  DENOMINATOR_DRIFT: 'E_OAK_DENOMINATOR_DRIFT',
  EVALUATOR_VERSION_MISMATCH: 'E_OAK_EVALUATOR_VERSION_MISMATCH',
  GENERATION_CAP: 'E_OAK_GENERATION_CAP',
  PROVIDER_CONTRACT: 'E_OAK_PROVIDER_CONTRACT',
  KERNEL_NOT_FOUND: 'E_OAK_KERNEL_NOT_FOUND',
  PATCH_NOT_FOUND: 'E_OAK_PATCH_NOT_FOUND',
  IDEMPOTENCY_CONFLICT: 'E_OAK_IDEMPOTENCY_CONFLICT',
  REQUEST_INVALID: 'E_OAK_REQUEST_INVALID',
  METHOD_NOT_ALLOWED: 'E_OAK_METHOD_NOT_ALLOWED',
  ROUTE_UNKNOWN: 'E_OAK_ROUTE_UNKNOWN',
  CONFIG: 'E_OAK_CONFIG',
});

export const OAK_CONTRACT_VERSION = 'oak-kernel/1';

export class OakError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(`${code}: ${message}`);
    this.name = 'OakError';
    this.code = code;
    this.details = details;
  }
}

export function fail(code: string, message: string, details: Record<string, unknown> = {}): never {
  throw new OakError(code, message, details);
}
