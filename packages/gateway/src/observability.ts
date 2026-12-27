// The observability route: a session-addressed, read-only snapshot of
// credential and audit state.
//
// The gateway does not own the credential store or the audit log; it only
// carries the host's snapshot over the same session edge as every other
// browser read. The host port receives the resolved session handle, so the
// host can scope the snapshot to that session (or refuse one it does not
// know) without the browser ever naming a principal.

export const OBSERVABILITY_ROUTE = '/gateway/observability' as const;

export const OBSERVABILITY_ERRORS = Object.freeze({
  UNWIRED: 'E_GATEWAY_OBSERVABILITY_UNWIRED',
} as const);

export interface ObservabilityPort {
  snapshot(sessionId: string): unknown;
}

/** A port is wired only when it exposes `snapshot(sessionId)`. */
export function isObservabilityPort(value: unknown): value is ObservabilityPort {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as ObservabilityPort).snapshot === 'function';
}
