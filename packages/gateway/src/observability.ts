// The observability route: a session-addressed, read-only view of credential
// and audit state.
//
// The gateway does not own the credential store or the audit log; it only
// carries the host's snapshot or a cursor-addressed audit page/export over the
// same session edge as every other browser read. The host port receives the
// resolved session handle, so the host can scope the answer to that session
// (or refuse one it does not know) without the browser ever naming a
// principal. A query the browser attaches is normalised against the closed
// query vocabulary before the port sees it; a port that only exposes
// `snapshot` refuses paged or exported reads explicitly instead of serving an
// unfiltered snapshot in place of a requested page.

import type { ObservabilityQuery } from '@agentix-e/operon-specs';

export const OBSERVABILITY_ROUTE = '/gateway/observability' as const;

export const OBSERVABILITY_ERRORS = Object.freeze({
  UNWIRED: 'E_GATEWAY_OBSERVABILITY_UNWIRED',
  QUERY: 'E_GATEWAY_OBSERVABILITY_QUERY',
  QUERY_UNWIRED: 'E_GATEWAY_OBSERVABILITY_QUERY_UNWIRED',
} as const);

export interface ObservabilityPort {
  snapshot(sessionId: string): unknown;
  page?(sessionId: string, query: ObservabilityQuery): unknown;
  exportAudit?(sessionId: string, query: ObservabilityQuery): unknown;
}

function optionalMethod(value: object, name: 'page' | 'exportAudit'): boolean {
  const method = (value as Record<string, unknown>)[name];
  return method === undefined || typeof method === 'function';
}

/** A port is wired only when it exposes `snapshot(sessionId)`. */
export function isObservabilityPort(value: unknown): value is ObservabilityPort {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as ObservabilityPort).snapshot === 'function'
    && optionalMethod(value, 'page') && optionalMethod(value, 'exportAudit');
}
