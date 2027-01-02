// Named refusals for the example host wiring around the gateway.
//
// These are host-adapter codes, not gateway or domain codes: a deployment that
// keeps its sessions and decisions elsewhere never sees them.

export const HOST_ERRORS = Object.freeze({
  INPUT: 'E_HOST_INPUT',
  SESSION_STORE: 'E_HOST_SESSION_STORE',
  PDP_POLICY: 'E_HOST_PDP_POLICY',
  DECISION_STORE: 'E_HOST_DECISION_STORE',
  REVIEW: 'E_HOST_REVIEW',
  DRAFT_STORE: 'E_HOST_DRAFT_STORE',
  STORAGE: 'E_HOST_STORAGE',
  EFFECT_INPUT: 'E_HOST_EFFECT_INPUT',
  EFFECT_UNSUPPORTED: 'E_HOST_EFFECT_UNSUPPORTED',
  EFFECT_FAILED: 'E_HOST_EFFECT_FAILED',
  TOOL_UNKNOWN: 'E_HOST_TOOL_UNKNOWN',
  ASK_QUESTION: 'E_HOST_ASK_QUESTION',
  MICROGLIA_LEARNING: 'E_HOST_MICROGLIA_LEARNING',
  MICROGLIA_EVALUATOR: 'E_HOST_MICROGLIA_EVALUATOR',
  LEARNING_SCENARIO: 'E_HOST_LEARNING_SCENARIO',
  SESSION_UNWIRED: 'E_HOST_SESSION_UNWIRED',
  SESSION_FAILED: 'E_HOST_SESSION_FAILED',
} as const);

export class HostError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'HostError';
    this.code = code;
    this.details = details;
  }
}

export function fail(code: string, message: string, details: Record<string, unknown> = {}): never {
  throw new HostError(code, message, details);
}

/** A route field from an untyped request; anything but a string reads as absent. */
export function requestPath(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
