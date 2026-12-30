// W3C trace context parsing and formatting (zero dependency).
//
// Only version 00 is accepted: the header is `00-<32 hex>-<16 hex>-<2 hex>`.
// All-zero identifiers are invalid, uppercase is invalid and any extra
// segment or whitespace rejects the whole header. `tracestate` is neither
// parsed nor propagated.

import { TELEMETRY_ERRORS } from '@agentix-e/operon-specs';

export interface ParsedTraceparent {
  readonly traceId: string;
  readonly parentSpanId: string;
  readonly traceFlags: number;
}

export type TraceparentResult =
  | ({ readonly ok: true } & ParsedTraceparent)
  | { readonly ok: false; readonly code: typeof TELEMETRY_ERRORS.TRACEPARENT; readonly reason: string };

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

export function parseTraceparent(header: unknown): TraceparentResult {
  if (typeof header !== 'string') {
    return { ok: false, code: TELEMETRY_ERRORS.TRACEPARENT, reason: 'not-string' };
  }
  const match = TRACEPARENT.exec(header);
  if (match === null) {
    return { ok: false, code: TELEMETRY_ERRORS.TRACEPARENT, reason: 'malformed' };
  }
  const traceId = match[1] as string;
  const parentSpanId = match[2] as string;
  const flags = match[3] as string;
  if (traceId === ZERO_TRACE_ID) {
    return { ok: false, code: TELEMETRY_ERRORS.TRACEPARENT, reason: 'zero-trace-id' };
  }
  if (parentSpanId === ZERO_SPAN_ID) {
    return { ok: false, code: TELEMETRY_ERRORS.TRACEPARENT, reason: 'zero-parent-id' };
  }
  return { ok: true, traceId, parentSpanId, traceFlags: Number.parseInt(flags, 16) };
}

export interface TraceparentIds {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags?: number;
}

export function formatTraceparent(ids: TraceparentIds): string {
  if (ids === null || typeof ids !== 'object') {
    throw new TypeError('E_TELEMETRY_TRACEPARENT: traceparent ids must be an object');
  }
  if (!TRACE_ID.test(ids.traceId) || ids.traceId === ZERO_TRACE_ID) {
    throw new TypeError('E_TELEMETRY_TRACEPARENT: traceId must be 32 lowercase hex characters and not all zero');
  }
  if (!SPAN_ID.test(ids.spanId) || ids.spanId === ZERO_SPAN_ID) {
    throw new TypeError('E_TELEMETRY_TRACEPARENT: spanId must be 16 lowercase hex characters and not all zero');
  }
  const flags = ids.traceFlags ?? 1;
  if (!Number.isSafeInteger(flags) || flags < 0 || flags > 255) {
    throw new TypeError('E_TELEMETRY_TRACEPARENT: traceFlags must be an integer in [0, 255]');
  }
  return `00-${ids.traceId}-${ids.spanId}-${flags.toString(16).padStart(2, '0')}`;
}
