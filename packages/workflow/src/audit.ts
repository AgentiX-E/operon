// Digest-chained workflow audit trail with redaction and trace projection.
//
// Every entry links to the previous digest, so removing, reordering or editing
// an entry is reported by `verify()` at the named sequence number. Payloads are
// redacted before they enter the trail: keys that conventionally carry
// credentials are replaced, control characters are stripped and long strings
// are capped. The trail stores no clock readings; the sequence number is the
// logical tick a trace projection measures spans in, which keeps replay
// deterministic across hosts.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import { hash } from './hash.js';
import { setOwn } from './own.js';

const GENESIS = 'GENESIS';
const EVENT_TYPE = /^[a-z][a-z0-9._-]{0,63}$/;
const RUN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const CONTROL = /[\u0000-\u001f\u007f]+/g;
const EVENT_KEYS = new Set(['type', 'runId', 'data']);

export const AUDIT_SCHEMA = 'operon.workflow.audit/v1';
export const AUDIT_DEFAULTS = Object.freeze({ maxEntries: 4096, maxStringChars: 256 });
export const AUDIT_REDACTED = '[REDACTED]';
export const AUDIT_SENSITIVE_KEYS = Object.freeze([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'api-key', 'x-api-key',
  'password', 'secret', 'token', 'access-token', 'refresh-token', 'client-secret',
]);

export interface AuditEvent {
  readonly type: string;
  readonly runId: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface AuditEntry {
  readonly seq: number;
  readonly runId: string;
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly prev: string;
  readonly digest: string;
}

export interface AuditVerification {
  readonly ok: boolean;
  readonly seq: number;
  readonly reason?: string;
}

export interface AuditSpan {
  readonly stepId: string;
  readonly startedSeq: number;
  readonly endedSeq: number | null;
  readonly status: 'open' | 'completed' | 'failed';
  readonly statusCode: number | null;
}

export interface AuditTrace {
  readonly runId: string;
  readonly status: 'unknown' | 'running' | 'completed' | 'failed';
  readonly startedSeq: number | null;
  readonly endedSeq: number | null;
  readonly spans: readonly AuditSpan[];
  readonly retries: number;
}

export interface WorkflowAudit {
  append(event: AuditEvent): AuditEntry;
  all(): readonly AuditEntry[];
  head(): { seq: number; digest: string };
  verify(): AuditVerification;
  trace(runId: string): AuditTrace;
}

export interface WorkflowAuditOptions {
  readonly maxEntries?: number | undefined;
  readonly maxStringChars?: number | undefined;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(message: string): WorkflowError {
  return new WorkflowError(WORKFLOW_ERRORS.AUDIT_INVALID, message);
}

function isRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID.test(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

// Recursively replace credential-shaped keys, strip control characters and cap
// long strings. Non-JSON leaves are stringified rather than dropped, so an
// unexpected value is visible in the trail without breaking canonical hashing.
export function redactAuditValue(
  value: unknown,
  maxStringChars: number = AUDIT_DEFAULTS.maxStringChars,
  depth: number = 8,
): unknown {
  if (typeof value === 'string') {
    const clean = value.replace(CONTROL, ' ');
    return clean.length > maxStringChars ? clean.slice(0, maxStringChars) : clean;
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth <= 0) return '[DEPTH]';
  if (Array.isArray(value)) return value.map((item) => redactAuditValue(item, maxStringChars, depth - 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      setOwn(out, key, AUDIT_SENSITIVE_KEYS.includes(key.toLowerCase())
        ? AUDIT_REDACTED
        : redactAuditValue(item, maxStringChars, depth - 1));
    }
    return out;
  }
  return String(value);
}

function buildEntry(seq: number, runId: string, type: string, data: Readonly<Record<string, unknown>>, prev: string): AuditEntry {
  const digest = hash({ seq, runId, type, data, prev });
  return Object.freeze({ seq, runId, type, data, prev, digest });
}

function traceOf(entries: readonly AuditEntry[], runId: string): AuditTrace {
  let status: AuditTrace['status'] = 'unknown';
  let startedSeq: number | null = null;
  let endedSeq: number | null = null;
  let retries = 0;
  const spans: AuditSpan[] = [];
  for (const entry of entries) {
    if (entry.runId !== runId) continue;
    const domain = entry.type.slice(0, entry.type.indexOf('.'));
    if (domain !== 'arazzo' && domain !== 'workflow') continue;
    const kind = entry.type.slice(domain.length + 1);
    const data = entry.data;
    if (kind === 'run.started') {
      status = 'running';
      startedSeq = entry.seq;
      continue;
    }
    if (kind === 'run.completed') {
      status = 'completed';
      endedSeq = entry.seq;
      continue;
    }
    if (kind === 'run.failed') {
      status = 'failed';
      endedSeq = entry.seq;
      continue;
    }
    if (kind === 'step.started') {
      const stepId = String(data.stepId ?? data.step);
      spans.push(Object.freeze({
        stepId, startedSeq: entry.seq, endedSeq: null, status: 'open', statusCode: null,
      }) as AuditSpan);
      continue;
    }
    if (kind === 'step.completed' || kind === 'step.failed') {
      const stepId = String(data.stepId ?? data.step);
      let index = -1;
      for (let i = spans.length - 1; i >= 0; i -= 1) {
        const span = spans[i]!;
        if (span.status === 'open' && span.stepId === stepId) {
          index = i;
          break;
        }
      }
      if (index !== -1) {
        const span = spans[index]!;
        spans[index] = Object.freeze({
          ...span,
          endedSeq: entry.seq,
          status: kind === 'step.completed' ? 'completed' : 'failed',
          statusCode: numberOrNull(data.statusCode),
        });
      }
      continue;
    }
    if (kind === 'step.retry') retries += 1;
  }
  return Object.freeze({
    runId, status, startedSeq, endedSeq, spans: Object.freeze(spans), retries,
  });
}

interface AuditStore extends WorkflowAudit {
  restore(entries: AuditEntry[]): void;
}

function createStore(
  entries: AuditEntry[],
  maxEntries: number,
  maxStringChars: number,
): AuditStore {
  return {
    append(event) {
      if (entries.length >= maxEntries) {
        throw new WorkflowError(WORKFLOW_ERRORS.AUDIT_LIMIT, `audit trail limit of ${maxEntries} entries reached`, { maxEntries });
      }
      if (!isPlain(event)) throw invalid('audit event must be an object');
      for (const key of Object.keys(event)) {
        if (!EVENT_KEYS.has(key)) throw invalid(`unknown audit event field ${key}`);
      }
      const type = event.type;
      if (typeof type !== 'string' || !EVENT_TYPE.test(type)) {
        throw invalid('audit event type must be a lower-case dotted token');
      }
      const runId = event.runId;
      if (!isRunId(runId)) throw invalid('audit event runId must be 1..128 safe characters');
      const rawData = event.data;
      if (rawData !== undefined && !isPlain(rawData)) throw invalid('audit event data must be an object');
      const data = Object.freeze(redactAuditValue(rawData ?? {}, maxStringChars) as Record<string, unknown>);
      const seq = entries.length + 1;
      const prev = entries.length === 0 ? GENESIS : entries[entries.length - 1]!.digest;
      const entry = buildEntry(seq, runId, type, data, prev);
      entries.push(entry);
      return entry;
    },
    all() {
      return Object.freeze([...entries]);
    },
    head() {
      const last = entries[entries.length - 1];
      return Object.freeze({ seq: entries.length, digest: last === undefined ? GENESIS : last.digest });
    },
    verify() {
      let prev = GENESIS;
      for (const [index, entry] of entries.entries()) {
        if (entry.seq !== index + 1) return { ok: false, seq: entry.seq, reason: 'seq' };
        if (entry.prev !== prev) return { ok: false, seq: entry.seq, reason: 'prev' };
        if (hash({ seq: entry.seq, runId: entry.runId, type: entry.type, data: entry.data, prev: entry.prev }) !== entry.digest) {
          return { ok: false, seq: entry.seq, reason: 'digest' };
        }
        prev = entry.digest;
      }
      return { ok: true, seq: entries.length };
    },
    trace(runId) {
      if (!isRunId(runId)) throw invalid('trace runId must be 1..128 safe characters');
      return traceOf(entries, runId);
    },
    restore(next) {
      entries.splice(0, entries.length, ...next);
    },
  };
}

export function createWorkflowAudit(options: WorkflowAuditOptions = {}): WorkflowAudit {
  const maxEntries = options.maxEntries === undefined ? AUDIT_DEFAULTS.maxEntries : options.maxEntries;
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 100000) {
    throw invalid('maxEntries must be an integer between 1 and 100000');
  }
  const maxStringChars = options.maxStringChars === undefined ? AUDIT_DEFAULTS.maxStringChars : options.maxStringChars;
  if (!Number.isInteger(maxStringChars) || maxStringChars < 16 || maxStringChars > 4096) {
    throw invalid('maxStringChars must be an integer between 16 and 4096');
  }
  return createStore([], maxEntries, maxStringChars);
}

// The audit trail is meant to leave the process (log shipping, evidence
// bundles, cross-host inspection), so export and import are part of the
// contract rather than a test hook. `importWorkflowAudit` validates shape only;
// `verify()` is what detects tampering.
export function exportWorkflowAudit(audit: WorkflowAudit): string {
  return JSON.stringify({ schema: AUDIT_SCHEMA, entries: audit.all() });
}

function parseEntries(raw: unknown): AuditEntry[] {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw invalid('audit export is not valid JSON');
    }
  }
  if (!isPlain(parsed) || parsed.schema !== AUDIT_SCHEMA || !Array.isArray(parsed.entries)) {
    throw invalid(`audit export must carry schema ${AUDIT_SCHEMA} and an entries array`);
  }
  const entries: AuditEntry[] = [];
  for (const item of parsed.entries) {
    if (!isPlain(item)) throw invalid('audit entry must be an object');
    const { seq, runId, type, data, prev, digest } = item;
    if (!Number.isInteger(seq) || (seq as number) < 1) throw invalid('audit entry seq must be a positive integer');
    if (!isRunId(runId)) throw invalid('audit entry runId must be 1..128 safe characters');
    if (typeof type !== 'string' || !EVENT_TYPE.test(type)) throw invalid('audit entry type must be a lower-case dotted token');
    if (!isPlain(data)) throw invalid('audit entry data must be an object');
    if (typeof prev !== 'string' || typeof digest !== 'string') throw invalid('audit entry prev and digest must be strings');
    entries.push(Object.freeze({ seq: seq as number, runId, type, data: Object.freeze({ ...data }), prev, digest }));
  }
  return entries;
}

export function importWorkflowAudit(raw: string | unknown, options: WorkflowAuditOptions = {}): WorkflowAudit {
  const entries = parseEntries(raw);
  const maxEntries = options.maxEntries === undefined ? Math.max(AUDIT_DEFAULTS.maxEntries, entries.length) : options.maxEntries;
  const maxStringChars = options.maxStringChars === undefined ? AUDIT_DEFAULTS.maxStringChars : options.maxStringChars;
  const store = createWorkflowAudit({ maxEntries, maxStringChars }) as AuditStore;
  store.restore(entries);
  return store;
}
