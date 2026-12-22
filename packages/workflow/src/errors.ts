// @agentix-e/operon-workflow -- error vocabulary.
//
// One named code per refusal or fault. Callers branch on the code, never on
// the message; the message is for the operator reading a log.

export const WORKFLOW_ERRORS = Object.freeze({
  POSITION_FOREIGN: 'E_WORKFLOW_POSITION_FOREIGN',
  POSITION_REGRESSION: 'E_WORKFLOW_POSITION_REGRESSION',
  CAS_CONFLICT: 'E_WORKFLOW_CAS_CONFLICT',
  EPOCH_FENCED: 'E_WORKFLOW_EPOCH_FENCED',
  DEFINITION_INVALID: 'E_WORKFLOW_DEFINITION_INVALID',
  UNKNOWN_TASK: 'E_WORKFLOW_UNKNOWN_TASK',
  UNSUPPORTED_TASK: 'E_UNSUPPORTED_TASK',
  EXPRESSION_FAILED: 'E_WORKFLOW_EXPRESSION_FAILED',
  EXPRESSION_INVALID: 'E_WORKFLOW_EXPRESSION_INVALID',
  ASYNC_UNSUPPORTED: 'E_WORKFLOW_ASYNC_UNSUPPORTED',
  FUNCTION_DESCRIPTOR_INVALID: 'E_FUNCTION_DESCRIPTOR_INVALID',
  RAISED: 'E_WORKFLOW_RAISED',
  RUNTIME_UNDECLARED: 'E_WORKFLOW_RUNTIME_UNDECLARED',
  TOOL_UNRESOLVED: 'E_TOOL_UNRESOLVED',
  LEASE_EXPIRED: 'E_WORKFLOW_LEASE_EXPIRED',
  NOT_FOUND: 'E_WORKFLOW_NOT_FOUND',
  SIGNAL_REJECTED: 'E_WORKFLOW_SIGNAL_REJECTED',
  TRIGGER_INVALID: 'E_WORKFLOW_TRIGGER_INVALID',
  STEP_LIMIT: 'E_STEP_LIMIT',
  IDEMPOTENT_CONFLICT: 'E_WORKFLOW_IDEMPOTENT_CONFLICT',
  CHILD_FAILED: 'E_CHILD_FAILED',
  CHILD_CANCELLED: 'E_CHILD_CANCELLED',
  CHILD_TIMEOUT: 'E_CHILD_TIMEOUT',
  SANDBOX_DISABLED: 'SB_DISABLED',
  JOURNAL_CORRUPT: 'E_WORKFLOW_JOURNAL_CORRUPT',
  RUNTIME: 'E_RUNTIME',
} as const);

export class WorkflowError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  type?: string | undefined;
  status?: number | null | undefined;
  retryable?: boolean | undefined;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'WorkflowError';
    this.code = code;
    this.details = details;
  }
}
