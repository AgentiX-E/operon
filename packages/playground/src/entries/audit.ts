// Entry 5: audit and replay.
//
// The client does not verify chains, re-hash entries or replay spans; the host
// answers with the product verifier's verdict and the product trace, and this
// entry refuses a reply that does not match the documented shape instead of
// guessing. A broken chain is a valid reply: it carries `verify.ok === false`
// with the sequence position and reason the verifier found, and the entries
// stay readable so the screen can show where the trail diverged.

import { PLAYGROUND_ERRORS, fail } from '../errors.js';
import { isPlainObject } from '../guards.js';
import type {
  AuditEntry, AuditEntryRecord, AuditTrace, AuditTraceSpan, AuditTrailState, AuditTrailSummary,
  AuditVerification, Transport,
} from '../types.js';
import { firstResult, requireArray, requireInteger, requireString } from './shared.js';

export const AUDIT_TRACE_STATUSES = Object.freeze([
  'unknown', 'running', 'completed', 'failed',
] as const);

const seg = (value: string): string => encodeURIComponent(value);

function verificationOf(raw: unknown, what: string): AuditVerification {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be an object`, { what });
  if (typeof raw.ok !== 'boolean') fail(PLAYGROUND_ERRORS.ENTRY, `${what}.ok must be a boolean`, { what });
  const seq = requireInteger(raw.seq, `${what}.seq`, { min: 0 });
  if (raw.ok) return Object.freeze({ ok: true, seq });
  if (typeof raw.reason !== 'string' || raw.reason.length === 0) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what}.reason must name why a broken chain is refused`, { what });
  }
  return Object.freeze({ ok: false, seq, reason: raw.reason });
}

function summaryOf(raw: unknown): AuditTrailSummary {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'a trail summary is an object');
  const runId = requireString(raw.runId, 'trail.runId');
  const entries = requireInteger(raw.entries, 'trail.entries', { min: 0 });
  const verify = verificationOf(raw.verify, 'trail.verify');
  const head = requireInteger(raw.head, 'trail.head', { min: 0 });
  const status = requireString(raw.status, 'trail.status');
  if (!AUDIT_TRACE_STATUSES.includes(status as (typeof AUDIT_TRACE_STATUSES)[number])) {
    fail(PLAYGROUND_ERRORS.ENTRY, `unknown audit trace status ${status}`, { status });
  }
  return Object.freeze({ runId, entries, verify, head, status });
}

function recordOf(raw: unknown): AuditEntryRecord {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'an audit entry is an object');
  const seq = requireInteger(raw.seq, 'entry.seq', { min: 1 });
  const runId = requireString(raw.runId, 'entry.runId');
  const type = requireString(raw.type, 'entry.type');
  if (!isPlainObject(raw.data)) fail(PLAYGROUND_ERRORS.ENTRY, 'entry.data must be an object');
  const prev = requireString(raw.prev, 'entry.prev');
  const digest = requireString(raw.digest, 'entry.digest');
  return Object.freeze({ seq, runId, type, data: Object.freeze({ ...raw.data }), prev, digest });
}

function optionalSeq(value: unknown, what: string): number | null {
  if (value === null) return null;
  return requireInteger(value, what, { min: 1 });
}

function spanOf(raw: unknown): AuditTraceSpan {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'a trace span is an object');
  const stepId = requireString(raw.stepId, 'span.stepId');
  const startedSeq = requireInteger(raw.startedSeq, 'span.startedSeq', { min: 1 });
  const endedSeq = optionalSeq(raw.endedSeq, 'span.endedSeq');
  const status = requireString(raw.status, 'span.status');
  const statusCode = raw.statusCode === null ? null : requireInteger(raw.statusCode, 'span.statusCode', { min: 0 });
  return Object.freeze({ stepId, startedSeq, endedSeq, status, statusCode });
}

function traceOf(raw: unknown): AuditTrace {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'trail.trace must be an object');
  const runId = requireString(raw.runId, 'trace.runId');
  const status = requireString(raw.status, 'trace.status');
  if (!AUDIT_TRACE_STATUSES.includes(status as (typeof AUDIT_TRACE_STATUSES)[number])) {
    fail(PLAYGROUND_ERRORS.ENTRY, `unknown audit trace status ${status}`, { status });
  }
  const startedSeq = optionalSeq(raw.startedSeq, 'trace.startedSeq');
  const endedSeq = optionalSeq(raw.endedSeq, 'trace.endedSeq');
  const spans = requireArray(raw.spans, 'trace.spans').map(spanOf);
  const retries = requireInteger(raw.retries, 'trace.retries', { min: 0 });
  return Object.freeze({ runId, status, startedSeq, endedSeq, spans: Object.freeze(spans), retries });
}

export function createAuditEntry(input: { transport: Transport }): AuditEntry {
  const raw: unknown = input;
  const options: Record<string, unknown> = isPlainObject(raw) ? raw : {};
  const transport = options.transport as Partial<Transport> | undefined;
  if (!transport || typeof transport.requestEnvelope !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the audit entry needs a transport');
  }
  const client = transport as Transport;

  let state: AuditTrailState | null = null;

  async function listTrails(): Promise<readonly AuditTrailSummary[]> {
    const envelope = await client.requestEnvelope({ method: 'GET', path: '/audit/trails' });
    const result = firstResult(envelope, 'trail list');
    const trails = requireArray(result.trails, 'trails').map(summaryOf);
    return Object.freeze(trails);
  }

  async function loadTrail(runId: string): Promise<AuditTrailState> {
    requireString(runId, 'runId');
    const envelope = await client.requestEnvelope({
      method: 'GET',
      path: `/audit/trails/${seg(runId)}`,
    });
    const result = firstResult(envelope, 'trail');
    const trailRunId = requireString(result.runId, 'trail.runId');
    if (trailRunId !== runId) {
      fail(PLAYGROUND_ERRORS.ENTRY, 'the trail reply names another run', { runId, trailRunId });
    }
    const entries = requireArray(result.entries, 'trail.entries').map(recordOf);
    const verify = verificationOf(result.verify, 'trail.verify');
    const trace = traceOf(result.trace);
    state = Object.freeze({
      runId: trailRunId,
      entries: Object.freeze(entries),
      verify,
      trace,
    });
    return state;
  }

  return {
    getState: () => state,
    listTrails,
    loadTrail,
  };
}
