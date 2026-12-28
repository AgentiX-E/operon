// The observability routes: a session-addressed, read-only view of credential
// and audit state, plus a live audit stream over the same session edge.
//
// The gateway does not own the credential store or the audit log; it only
// carries the host's snapshot, cursor-addressed audit page, text export or
// live audit stream. The host port receives the resolved session handle, so
// the host can scope every answer to that session (or refuse one it does not
// know) without the browser ever naming a principal. A query the browser
// attaches is normalised against the closed query vocabulary before the port
// sees it; a port that only exposes `snapshot` refuses paged, exported or
// streamed reads explicitly instead of serving an unfiltered snapshot in
// place of what was asked for.

import { OBSERVABILITY_STREAM_EVENTS } from '@agentix-e/operon-specs';
import type { ObservabilityQuery } from '@agentix-e/operon-specs';

export const OBSERVABILITY_ROUTE = '/gateway/observability' as const;
export const OBSERVABILITY_STREAM_ROUTE = '/gateway/observability/stream' as const;

export const OBSERVABILITY_ERRORS = Object.freeze({
  UNWIRED: 'E_GATEWAY_OBSERVABILITY_UNWIRED',
  QUERY: 'E_GATEWAY_OBSERVABILITY_QUERY',
  QUERY_UNWIRED: 'E_GATEWAY_OBSERVABILITY_QUERY_UNWIRED',
  STREAM_UNWIRED: 'E_GATEWAY_OBSERVABILITY_STREAM_UNWIRED',
} as const);

/** One update a host port yields for the live audit stream. */
export interface ObservabilityStreamUpdate {
  readonly event: string;
  readonly data: unknown;
  readonly id?: string;
}

/**
 * The host's subscription to a session audit stream. `close()` ends the
 * iteration; a transport that can no longer write calls it and forgets the
 * subscription.
 */
export interface ObservabilityWatch extends AsyncIterable<ObservabilityStreamUpdate> {
  close(): void;
}

export interface ObservabilityPort {
  snapshot(sessionId: string): unknown;
  page?(sessionId: string, query: ObservabilityQuery): unknown;
  exportAudit?(sessionId: string, query: ObservabilityQuery): unknown;
  watch?(sessionId: string, query: ObservabilityQuery): ObservabilityWatch;
}

function optionalMethod(value: object, name: 'page' | 'exportAudit' | 'watch'): boolean {
  const method = (value as Record<string, unknown>)[name];
  return method === undefined || typeof method === 'function';
}

/** A port is wired only when it exposes `snapshot(sessionId)`. */
export function isObservabilityPort(value: unknown): value is ObservabilityPort {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as ObservabilityPort).snapshot === 'function'
    && optionalMethod(value, 'page') && optionalMethod(value, 'exportAudit')
    && optionalMethod(value, 'watch');
}

const STREAM_FRAME_ID = /^(?:0|[1-9][0-9]*)$/;

/**
 * Validate one update a host port yields for the stream: only the closed
 * port-level events (`audit_page`, `reset`) travel here — `end` is produced
 * by the transport, never by the host. A decimal `id` names the last row of
 * an `audit_page`.
 */
export function isObservabilityStreamUpdate(value: unknown): value is ObservabilityStreamUpdate {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const event = candidate.event;
  if (typeof event !== 'string' || event === 'end'
    || !(OBSERVABILITY_STREAM_EVENTS as readonly string[]).includes(event)) return false;
  if (!Object.prototype.hasOwnProperty.call(candidate, 'data') || candidate.data === undefined) return false;
  const id = candidate.id;
  return id === undefined || (typeof id === 'string' && STREAM_FRAME_ID.test(id));
}

/** A watch handle is an async iterable that can be closed by the transport. */
export function isObservabilityWatch(value: unknown): value is ObservabilityWatch {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as { [Symbol.asyncIterator]?: unknown; close?: unknown };
  return typeof candidate[Symbol.asyncIterator] === 'function' && typeof candidate.close === 'function';
}
