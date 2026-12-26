// @agentix-e/operon-federation -- error vocabulary.
//
// Every refusal carries one closed code: the home/mirror role split, the epoch
// fence that outlives a promotion, reference integrity, replication ordering
// and the cross-DC decision parity check.

export const FEDERATION_ERRORS = Object.freeze({
  REFERENCE_INVALID: 'E_FEDERATION_REFERENCE_INVALID',
  NOT_HOME: 'E_FEDERATION_NOT_HOME',
  NOT_MIRROR: 'E_FEDERATION_NOT_MIRROR',
  EPOCH_FENCED: 'E_FEDERATION_EPOCH_FENCED',
  PROMOTION: 'E_FEDERATION_PROMOTION',
  REPLICATION_CONFLICT: 'E_FEDERATION_REPLICATION_CONFLICT',
  SEQUENCE: 'E_FEDERATION_SEQUENCE',
  PARITY: 'E_FEDERATION_PARITY',
  SCHEMA: 'E_FEDERATION_SCHEMA',
  JOB_INVALID: 'E_FEDERATION_JOB_INVALID',
  CONFIG: 'E_FEDERATION_CONFIG',
  REQUEST_INVALID: 'E_FEDERATION_REQUEST_INVALID',
  DELEGATE_UNWIRED: 'E_FEDERATION_DELEGATE_UNWIRED',
  DELEGATE_INPUT: 'E_FEDERATION_DELEGATE_INPUT',
  DELEGATE_FAILED: 'E_FEDERATION_DELEGATE_FAILED',
  DELEGATE_RESULT: 'E_FEDERATION_DELEGATE_RESULT',
  DELEGATE_RECORD: 'E_FEDERATION_DELEGATE_RECORD',
  MEMORY_INPUT: 'E_FEDERATION_MEMORY_INPUT',
  MEMORY_FAILED: 'E_FEDERATION_MEMORY_FAILED',
  MEMORY_BACKEND: 'E_FEDERATION_MEMORY_BACKEND',
  MEMORY_ERASE_UNSUPPORTED: 'E_FEDERATION_MEMORY_ERASE_UNSUPPORTED',
  ROUTE_UNKNOWN: 'E_FEDERATION_ROUTE_UNKNOWN',
  METHOD_NOT_ALLOWED: 'E_FEDERATION_METHOD_NOT_ALLOWED',
  INTERNAL: 'E_FEDERATION_INTERNAL',
} as const);

export class FederationError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'FederationError';
    this.code = code;
    this.details = details;
  }
}
