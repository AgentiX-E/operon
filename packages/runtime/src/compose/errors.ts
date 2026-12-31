// The composition layer's error family. Composition failures are configuration
// or projection refusals, never engine faults: they name the field or the step
// that could not be composed so a host can fix its environment instead of
// parsing a message.

export const COMPOSE_ERRORS = Object.freeze({
  E_COMPOSE_ENVIRONMENT_INVALID: 'E_COMPOSE_ENVIRONMENT_INVALID',
  E_COMPOSE_PLAN_UNSUPPORTED: 'E_COMPOSE_PLAN_UNSUPPORTED',
  E_COMPOSE_ISOLATED_FORM: 'E_COMPOSE_ISOLATED_FORM',
  E_COMPOSE_TOOL_LOOP_INPUT: 'E_COMPOSE_TOOL_LOOP_INPUT',
  E_COMPOSE_AGENT_RUN_INPUT: 'E_COMPOSE_AGENT_RUN_INPUT',
  E_COMPOSE_AGENT_TOOL_UNKNOWN: 'E_COMPOSE_AGENT_TOOL_UNKNOWN',
} as const);

export class ComposeError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ComposeError';
    this.code = code;
    this.details = details;
  }
}
