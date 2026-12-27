// Observability: the credential and audit panel a browser may read.
//
// A host's staff proxy already redacts headers and bodies, but a redaction
// performed on the server is still a server claim. The browser therefore
// accepts exactly one closed snapshot shape (no extra field, no free-form
// object) and refuses any text shaped like a credential before rendering.
// Snapshots are versioned: an older version arriving after a newer one is
// dropped instead of rewinding the panel, and two different digests under one
// version are a consistency failure, never last-write-wins.
//
// The panel is a data-only render tree in the closed tag/attribute vocabulary
// (section, heading, description list and tables), so a host mounts it with
// the same DOM walker as a view and label text can never become markup.

import {
  OBSERVABILITY_SCHEMA, OBSERVABILITY_LIMIT, OBSERVABILITY_STATUSES,
  OBSERVABILITY_DECISIONS, OBSERVABILITY_METRIC_KEYS,
  OBSERVABILITY_PAGE_SCHEMA, OBSERVABILITY_EXPORT_SCHEMA, OBSERVABILITY_EXPORT_FORMATS,
  OBSERVABILITY_QUERY_KEYS, OBSERVABILITY_PAGE_LIMIT_DEFAULT, OBSERVABILITY_PAGE_LIMIT_MAX,
  OBSERVABILITY_AUDIT_COLUMNS, normalizeObservabilityQuery,
  OBSERVABILITY_STREAM_SCHEMA, OBSERVABILITY_STREAM_EVENTS, OBSERVABILITY_STREAM_RESET_REASONS,
  OBSERVABILITY_STREAM_RETRY_MS, OBSERVABILITY_STREAM_HEARTBEAT_MS,
  OBSERVABILITY_STREAM_POLL_MS_DEFAULT, OBSERVABILITY_STREAM_POLL_MS_MAX,
} from '@agentix-e/operon-specs';
import type { ObservabilityQuery } from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from './errors.js';
import { isInteger, isNonEmptyString, isPlainObject, isUnknownArray } from './guards.js';
import type { Dict } from './guards.js';
import { digest } from './hash.js';
import { assertSessionHandle } from './http.js';
import { SseDecoder } from './sse.js';
import type {
  ObservabilityAudit, ObservabilityAuditExport, ObservabilityAuditPage, ObservabilityAuditReset,
  ObservabilityAuditStreamUpdate, ObservabilityAuditWalk, ObservabilityClient, ObservabilityClientOptions,
  ObservabilityCounts, ObservabilityCredential, ObservabilityCredentialStatus, ObservabilityDecision,
  ObservabilityExportFormat, ObservabilityExportRequest, ObservabilityMetrics, ObservabilityModel,
  ObservabilityPageRequest, ObservabilitySnapshot, ObservabilityStreamEnd,
  ObservabilityStreamResetReason, RenderElement, RenderNode, SseFrame, StreamRequest, Transport,
  TransportRequest,
} from './types.js';

export {
  OBSERVABILITY_SCHEMA, OBSERVABILITY_LIMIT, OBSERVABILITY_STATUSES,
  OBSERVABILITY_DECISIONS, OBSERVABILITY_METRIC_KEYS,
  OBSERVABILITY_PAGE_SCHEMA, OBSERVABILITY_EXPORT_SCHEMA, OBSERVABILITY_EXPORT_FORMATS,
  OBSERVABILITY_QUERY_KEYS, OBSERVABILITY_PAGE_LIMIT_DEFAULT, OBSERVABILITY_PAGE_LIMIT_MAX,
  OBSERVABILITY_AUDIT_COLUMNS, normalizeObservabilityQuery,
  OBSERVABILITY_STREAM_SCHEMA, OBSERVABILITY_STREAM_EVENTS, OBSERVABILITY_STREAM_RESET_REASONS,
  OBSERVABILITY_STREAM_RETRY_MS, OBSERVABILITY_STREAM_HEARTBEAT_MS,
  OBSERVABILITY_STREAM_POLL_MS_DEFAULT, OBSERVABILITY_STREAM_POLL_MS_MAX,
};
export const OBSERVABILITY_PATH = '/gateway/observability' as const;

const SNAPSHOT_KEYS = Object.freeze(['schema', 'version', 'metrics', 'credentials', 'audit']);
const CREDENTIAL_KEYS = Object.freeze([
  'credentialId', 'principal', 'fingerprint', 'status', 'attempts', 'updatedAt',
]);
const AUDIT_KEYS = Object.freeze([
  'seq', 'at', 'decision', 'method', 'host', 'path', 'status', 'attempts', 'retries', 'code',
]);
const CREDENTIAL_COLUMNS = Object.freeze([
  'credentialId', 'principal', 'fingerprint', 'status', 'attempts', 'updatedAt',
]);
const AUDIT_COLUMNS = Object.freeze([
  'seq', 'decision', 'method', 'host', 'path', 'status', 'attempts', 'retries', 'code',
]);
const AUDIT_PAGE_KEYS = Object.freeze([
  'schema', 'version', 'total', 'oldestSeq', 'newestSeq', 'nextCursor', 'audit',
]);
const AUDIT_EXPORT_KEYS = Object.freeze(['schema', 'version', 'format', 'rows', 'body']);
const AUDIT_RESET_KEYS = Object.freeze(['schema', 'reason', 'oldestSeq', 'newestSeq']);
const STREAM_END_KEYS = Object.freeze(['schema']);
const PAGE_REQUEST_KEYS = Object.freeze(['cursor', 'limit', 'decision', 'method', 'host', 'status']);
const EXPORT_REQUEST_KEYS = Object.freeze(['format', 'decision', 'method', 'host', 'status']);
const DECIMAL_CURSOR = /^(?:0|[1-9][0-9]*)$/;

// Anything that looks like a bearer credential is refused wherever it appears
// in a string field. A fingerprint is the only credential-derived value that
// travels, and it is constrained to 64 lowercase hex characters separately.
const SECRET_SHAPED = /(bearer\s|basic\s|github_pat_|ghp_|gho_|sk-|xox[bap]-|ey[A-Za-z0-9_-]{10,}\.)/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const HEX64 = /^[0-9a-f]{64}$/;
const METHOD = /^[A-Z]{2,10}$/;
const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?|\[[0-9a-fA-F:]+\])$/;
const SAFE_PATH = /^\/[^\s?#]*$/;
const GATEWAY_PATH = /^\/gateway\/[A-Za-z0-9._/-]+$/;

type MetricKey = (typeof OBSERVABILITY_METRIC_KEYS)[number];

function invalid(message: string, details: Record<string, unknown> = {}): never {
  return fail(PLAYGROUND_ERRORS.OBSERVABILITY, message, details);
}

function exactKeys(record: Dict, keys: readonly string[], label: string): void {
  const missing = keys.filter((key) => !Object.prototype.hasOwnProperty.call(record, key));
  const extra = Object.keys(record).filter((key) => !keys.includes(key));
  if (missing.length > 0 || extra.length > 0) {
    invalid(`${label} carries exactly ${keys.join(', ')}`, { label, missing, extra });
  }
}

function clearText(value: unknown, label: string, max: number): string {
  if (!isNonEmptyString(value) || value.length > max || value.trim() !== value || CONTROL_CHARS.test(value)) {
    invalid(`${label} is a non-empty single-line string of at most ${max} characters`, { label });
  }
  if (SECRET_SHAPED.test(value)) invalid(`${label} is credential-shaped and is refused`, { label });
  return value;
}

function nonNegative(value: unknown, label: string): number {
  if (!isInteger(value) || value < 0) invalid(`${label} is a non-negative integer`, { label });
  return value;
}

function nullableTime(value: unknown, label: string): number | null {
  return value === null ? null : nonNegative(value, label);
}

function parseMetrics(value: unknown): ObservabilityMetrics {
  if (!isPlainObject(value)) invalid('metrics is an object');
  exactKeys(value, OBSERVABILITY_METRIC_KEYS, 'metrics');
  const metric = (key: MetricKey): number => nonNegative(value[key], `metrics.${key}`);
  const metrics: ObservabilityMetrics = {
    calls: metric('calls'),
    denied: metric('denied'),
    attempts: metric('attempts'),
    retries: metric('retries'),
    rateLimited: metric('rateLimited'),
    serverErrors: metric('serverErrors'),
    timeouts: metric('timeouts'),
    budgetBlocked: metric('budgetBlocked'),
    recovered: metric('recovered'),
    exhausted: metric('exhausted'),
    writesNotRetried: metric('writesNotRetried'),
    transportErrors: metric('transportErrors'),
    backoffMs: metric('backoffMs'),
    retryTokens: metric('retryTokens'),
    retryBudgetCapacity: metric('retryBudgetCapacity'),
  };
  if (metrics.retryTokens > metrics.retryBudgetCapacity) {
    invalid('metrics.retryTokens cannot exceed retryBudgetCapacity');
  }
  return Object.freeze(metrics);
}

function parseCredential(value: unknown, index: number): ObservabilityCredential {
  if (!isPlainObject(value)) invalid('a credential row is an object', { index });
  exactKeys(value, CREDENTIAL_KEYS, 'credential');
  const credentialId = clearText(value.credentialId, 'credential.credentialId', 200);
  const principal = clearText(value.principal, 'credential.principal', 200);
  const fingerprint = value.fingerprint;
  if (typeof fingerprint !== 'string' || !HEX64.test(fingerprint)) {
    invalid('credential.fingerprint is 64 lowercase hex characters', { index });
  }
  const status = value.status;
  if (typeof status !== 'string' || !(OBSERVABILITY_STATUSES as readonly string[]).includes(status)) {
    invalid('credential.status is a known status', { status: status ?? null });
  }
  return Object.freeze({
    credentialId,
    principal,
    fingerprint,
    status: status as ObservabilityCredentialStatus,
    attempts: nonNegative(value.attempts, 'credential.attempts'),
    updatedAt: nonNegative(value.updatedAt, 'credential.updatedAt'),
  });
}

function parseAudit(value: unknown, index: number): ObservabilityAudit {
  if (!isPlainObject(value)) invalid('an audit row is an object', { index });
  exactKeys(value, AUDIT_KEYS, 'audit');
  const method = value.method;
  if (typeof method !== 'string' || !METHOD.test(method)) {
    invalid('audit.method is an uppercase HTTP method', { index });
  }
  const host = value.host;
  if (typeof host !== 'string' || !HOST.test(host)) {
    invalid('audit.host is a hostname or address without a scheme', { index });
  }
  const path = value.path;
  if (typeof path !== 'string' || path.length > 2048 || !SAFE_PATH.test(path)) {
    invalid('audit.path is a rooted path without a query or fragment', { index });
  }
  const decision = value.decision;
  if (typeof decision !== 'string' || !(OBSERVABILITY_DECISIONS as readonly string[]).includes(decision)) {
    invalid('audit.decision is allow or deny', { decision: decision ?? null });
  }
  const status = value.status;
  if (status !== null && (!isInteger(status) || status < 100 || status > 599)) {
    invalid('audit.status is an HTTP status code or null', { index });
  }
  const attempts = nonNegative(value.attempts, 'audit.attempts');
  const retries = nonNegative(value.retries, 'audit.retries');
  if (retries > attempts) invalid('audit.retries cannot exceed attempts', { index });
  const code = value.code === null ? null : clearText(value.code, 'audit.code', 80);
  const seq = nonNegative(value.seq, 'audit.seq');
  return Object.freeze({
    seq,
    at: nullableTime(value.at, 'audit.at'),
    decision: decision as ObservabilityDecision,
    method,
    host,
    path,
    status,
    attempts,
    retries,
    code,
  });
}

function parseSnapshot(payload: unknown, maxRecords: number): {
  schema: typeof OBSERVABILITY_SCHEMA;
  version: number;
  metrics: ObservabilityMetrics;
  credentials: readonly ObservabilityCredential[];
  audit: readonly ObservabilityAudit[];
} {
  if (!isPlainObject(payload)) invalid('an observability snapshot is an object');
  exactKeys(payload, SNAPSHOT_KEYS, 'snapshot');
  if (payload.schema !== OBSERVABILITY_SCHEMA) {
    invalid(`snapshot.schema must be ${OBSERVABILITY_SCHEMA}`, { schema: payload.schema ?? null });
  }
  const version = nonNegative(payload.version, 'snapshot.version');
  const metrics = parseMetrics(payload.metrics);
  const rawCredentials = payload.credentials;
  if (!isUnknownArray(rawCredentials) || rawCredentials.length > maxRecords) {
    invalid(`snapshot.credentials is an array of at most ${maxRecords} rows`);
  }
  const rawAudit = payload.audit;
  if (!isUnknownArray(rawAudit) || rawAudit.length > maxRecords) {
    invalid(`snapshot.audit is an array of at most ${maxRecords} rows`);
  }
  const credentialIds = new Set<string>();
  const credentials = rawCredentials.map((row, index) => {
    const parsed = parseCredential(row, index);
    if (credentialIds.has(parsed.credentialId)) {
      invalid('credential ids are unique', { credentialId: parsed.credentialId });
    }
    credentialIds.add(parsed.credentialId);
    return parsed;
  }).sort((a, b) => (a.credentialId < b.credentialId ? -1 : 1));
  const seqs = new Set<number>();
  const audit = rawAudit.map((row, index) => {
    const parsed = parseAudit(row, index);
    if (seqs.has(parsed.seq)) invalid('audit seqs are unique', { seq: parsed.seq });
    seqs.add(parsed.seq);
    return parsed;
  }).sort((a, b) => a.seq - b.seq);
  return {
    schema: OBSERVABILITY_SCHEMA,
    version,
    metrics,
    credentials: Object.freeze(credentials),
    audit: Object.freeze(audit),
  };
}

/**
 * Validate and normalise one observability snapshot. The returned snapshot is
 * deeply frozen, rows are ordered deterministically (credentials by id, audit
 * by sequence) and its digest covers the canonical content.
 */
export function normalizeObservability(
  payload: unknown,
  options: { maxRecords?: number } = {},
): ObservabilitySnapshot {
  const { maxRecords = OBSERVABILITY_LIMIT } = options;
  if (!isInteger(maxRecords) || maxRecords < 1) {
    invalid('the observability record limit is a positive integer');
  }
  const core = parseSnapshot(payload, maxRecords);
  const content = {
    schema: core.schema,
    version: core.version,
    metrics: core.metrics,
    credentials: core.credentials,
    audit: core.audit,
  };
  return Object.freeze({ ...content, digest: digest(content) });
}

/** Normalise a snapshot and derive the counts the panel header reports. */
export function buildObservabilityModel(
  payload: unknown,
  options: { maxRecords?: number } = {},
): ObservabilityModel {
  const snapshot = normalizeObservability(payload, options);
  const byStatus: Record<ObservabilityCredentialStatus, number> = {
    admitted: 0, retry: 0, hitl: 0, 'awaiting-human': 0, reset: 0,
  };
  for (const credential of snapshot.credentials) byStatus[credential.status] += 1;
  let allowed = 0;
  let denied = 0;
  for (const entry of snapshot.audit) {
    if (entry.decision === 'allow') allowed += 1;
    else denied += 1;
  }
  const counts: ObservabilityCounts = Object.freeze({
    credentials: snapshot.credentials.length,
    audit: snapshot.audit.length,
    allowed,
    denied,
    byStatus: Object.freeze(byStatus),
  });
  return Object.freeze({ snapshot, counts });
}

/**
 * Validate one cursor-addressed audit page: closed keys, strictly ascending
 * row sequence numbers inside the retained window declared by `oldestSeq` and
 * `newestSeq`, and a `nextCursor` that names the last row of a page that
 * leaves rows behind. The digest covers the canonical page content.
 */
export function normalizeObservabilityAuditPage(payload: unknown): ObservabilityAuditPage {
  if (!isPlainObject(payload)) invalid('an observability audit page is an object');
  exactKeys(payload, AUDIT_PAGE_KEYS, 'audit page');
  if (payload.schema !== OBSERVABILITY_PAGE_SCHEMA) {
    invalid(`audit page.schema must be ${OBSERVABILITY_PAGE_SCHEMA}`, { schema: payload.schema ?? null });
  }
  const version = nonNegative(payload.version, 'audit page.version');
  const total = nonNegative(payload.total, 'audit page.total');
  const oldestSeq = nonNegative(payload.oldestSeq, 'audit page.oldestSeq');
  const newestSeq = nonNegative(payload.newestSeq, 'audit page.newestSeq');
  if ((oldestSeq === 0) !== (newestSeq === 0) || oldestSeq > newestSeq) {
    invalid('audit page oldestSeq and newestSeq bound one retained window', { oldestSeq, newestSeq });
  }
  const rawAudit = payload.audit;
  if (!isUnknownArray(rawAudit) || rawAudit.length > OBSERVABILITY_LIMIT) {
    invalid(`audit page.audit is an array of at most ${OBSERVABILITY_LIMIT} rows`);
  }
  const rows: ObservabilityAudit[] = [];
  for (const [index, row] of rawAudit.entries()) {
    const parsed = parseAudit(row, index);
    const previous = rows[rows.length - 1];
    if (previous !== undefined && parsed.seq <= previous.seq) {
      invalid('audit page rows are ordered by strictly ascending seq', { index });
    }
    rows.push(parsed);
  }
  const earliest = rows[0];
  const latest = rows[rows.length - 1];
  if (rows.length > total) invalid('audit page.total cannot be smaller than the rows it carries');
  if (earliest !== undefined && (earliest.seq < oldestSeq || (latest as ObservabilityAudit).seq > newestSeq)) {
    invalid('audit page rows lie inside the retained window', { oldestSeq, newestSeq });
  }
  const nextCursor = payload.nextCursor;
  if (nextCursor !== null) {
    if (typeof nextCursor !== 'string' || !DECIMAL_CURSOR.test(nextCursor)) {
      invalid('audit page.nextCursor is a decimal cursor or null');
    }
    if (latest === undefined || nextCursor !== String(latest.seq) || total <= rows.length) {
      invalid('audit page.nextCursor names the last row of a page that leaves rows behind');
    }
  }
  const audit = Object.freeze(rows);
  const content = {
    schema: OBSERVABILITY_PAGE_SCHEMA,
    version,
    total,
    oldestSeq,
    newestSeq,
    nextCursor,
    audit,
  };
  return Object.freeze({ ...content, digest: digest(content) });
}

/**
 * Validate one audit export document: closed keys, a known format, and a
 * newline-terminated body whose record count and CSV header agree with
 * `rows` and the closed audit column order.
 */
export function normalizeObservabilityAuditExport(payload: unknown): ObservabilityAuditExport {
  if (!isPlainObject(payload)) invalid('an observability audit export is an object');
  exactKeys(payload, AUDIT_EXPORT_KEYS, 'audit export');
  if (payload.schema !== OBSERVABILITY_EXPORT_SCHEMA) {
    invalid(`audit export.schema must be ${OBSERVABILITY_EXPORT_SCHEMA}`, { schema: payload.schema ?? null });
  }
  const version = nonNegative(payload.version, 'audit export.version');
  const format = payload.format;
  if (typeof format !== 'string' || !(OBSERVABILITY_EXPORT_FORMATS as readonly string[]).includes(format)) {
    invalid('audit export.format is csv or ndjson', { format: format ?? null });
  }
  const rows = nonNegative(payload.rows, 'audit export.rows');
  const body = payload.body;
  if (typeof body !== 'string' || (body !== '' && !body.endsWith('\n'))) {
    invalid('audit export.body is a text document terminated by a newline');
  }
  const lines = body === '' ? [] : body.slice(0, -1).split('\n');
  if (lines.length !== (format === 'csv' ? rows + 1 : rows)) {
    invalid('audit export.body carries one record per exported row', { rows, lines: lines.length });
  }
  if (format === 'csv' && lines[0] !== OBSERVABILITY_AUDIT_COLUMNS.join(',')) {
    invalid('an audit CSV export starts with its column header', { header: lines[0] });
  }
  const exported: ObservabilityExportFormat = format as ObservabilityExportFormat;
  const content = { schema: OBSERVABILITY_EXPORT_SCHEMA, version, format: exported, rows, body };
  return Object.freeze({ ...content, digest: digest(content) });
}

/**
 * Validate one audit-stream reset frame: the retained window no longer
 * covers the client cursor, so the client restarts from `oldestSeq` instead
 * of pretending rows between cursor and window still exist.
 */
export function normalizeObservabilityAuditReset(payload: unknown): ObservabilityAuditReset {
  if (!isPlainObject(payload)) invalid('an audit stream reset is an object');
  exactKeys(payload, AUDIT_RESET_KEYS, 'audit stream reset');
  if (payload.schema !== OBSERVABILITY_STREAM_SCHEMA) {
    invalid(`audit stream reset.schema must be ${OBSERVABILITY_STREAM_SCHEMA}`, { schema: payload.schema ?? null });
  }
  const reason = payload.reason;
  if (typeof reason !== 'string'
    || !(OBSERVABILITY_STREAM_RESET_REASONS as readonly string[]).includes(reason)) {
    invalid('audit stream reset.reason is CURSOR_GAP', { reason: reason ?? null });
  }
  const oldestSeq = nonNegative(payload.oldestSeq, 'audit stream reset.oldestSeq');
  const newestSeq = nonNegative(payload.newestSeq, 'audit stream reset.newestSeq');
  if (oldestSeq === 0 || oldestSeq > newestSeq) {
    invalid('audit stream reset bounds a retained window', { oldestSeq, newestSeq });
  }
  const content = {
    schema: OBSERVABILITY_STREAM_SCHEMA,
    reason: reason as ObservabilityStreamResetReason,
    oldestSeq,
    newestSeq,
  };
  return Object.freeze({ ...content, digest: digest(content) });
}

/** Validate the audit stream's graceful end frame: exactly its schema. */
export function normalizeObservabilityStreamEnd(payload: unknown): ObservabilityStreamEnd {
  if (!isPlainObject(payload)) invalid('an audit stream end is an object');
  exactKeys(payload, STREAM_END_KEYS, 'audit stream end');
  if (payload.schema !== OBSERVABILITY_STREAM_SCHEMA) {
    invalid(`audit stream end.schema must be ${OBSERVABILITY_STREAM_SCHEMA}`, { schema: payload.schema ?? null });
  }
  const content = { schema: OBSERVABILITY_STREAM_SCHEMA };
  return Object.freeze({ ...content, digest: digest(content) });
}

function element(tag: string, attrs: Record<string, string>, children: readonly RenderNode[]): RenderElement {
  return Object.freeze({
    kind: 'element',
    tag,
    attrs: Object.freeze(attrs),
    children: Object.freeze(children),
  });
}

function text(value: string): RenderNode {
  return Object.freeze({ kind: 'text', text: value });
}

function labelOf(labels: Record<string, unknown>, key: string): string {
  if (!Object.prototype.hasOwnProperty.call(labels, key)) return key;
  const value = labels[key];
  if (!isNonEmptyString(value)) invalid(`label ${key} must be a non-empty string in the catalog`, { key });
  return value;
}

function cell(tag: 'th' | 'td', content: string, attrs: Record<string, string> = {}): RenderElement {
  return element(tag, attrs, [text(content)]);
}

function table(
  section: string,
  columns: readonly string[],
  labels: Record<string, unknown>,
  rows: readonly { readonly attrs: Record<string, string>; readonly cells: readonly string[] }[],
  emptyKey: string,
): RenderElement {
  const header = element('tr', {}, columns.map((column) => cell(
    'th', labelOf(labels, `observability.column.${column}`), { scope: 'col' },
  )));
  const bodyRows = rows.length === 0
    ? [element('tr', {}, [cell('td', labelOf(labels, emptyKey), { colspan: String(columns.length) })])]
    : rows.map((row) => element('tr', row.attrs, row.cells.map((value) => cell('td', value))));
  return element('table', {
    'data-observability-section': section,
    'aria-label': labelOf(labels, `observability.${section}`),
  }, [
    element('thead', {}, [header]),
    element('tbody', {}, bodyRows),
  ]);
}

/**
 * Build the data-only credential and audit observability panel. Every label
 * is looked up by a derived key in the catalog (a missing entry falls back to
 * the key, as the view renderer does) and every value is a text node.
 */
export function buildObservabilityPanel(
  model: ObservabilityModel,
  labels: Record<string, unknown> = {},
): RenderElement {
  if (!isPlainObject(model) || !isPlainObject(model.snapshot) || !isPlainObject(model.counts)) {
    invalid('an observability panel needs a model with a snapshot and counts');
  }
  if (!isPlainObject(labels)) invalid('a label catalog is an object');
  const { snapshot } = model;
  if (!isInteger(snapshot.version) || snapshot.version < 0 || !isUnknownArray(snapshot.credentials)
    || !isUnknownArray(snapshot.audit)
    || !isPlainObject(snapshot.metrics)) {
    invalid('the observability model carries a snapshot to render');
  }
  const title = labelOf(labels, 'observability.title');
  const overviewRows = OBSERVABILITY_METRIC_KEYS.flatMap((key) => [
    element('dt', {}, [text(labelOf(labels, `observability.metric.${key}`))]),
    element('dd', {}, [text(String(snapshot.metrics[key]))]),
  ]);
  const credentialRows = snapshot.credentials.map((credential) => ({
    attrs: { 'data-credential-id': credential.credentialId },
    cells: [
      credential.credentialId,
      credential.principal,
      credential.fingerprint,
      labelOf(labels, `observability.status.${credential.status}`),
      String(credential.attempts),
      String(credential.updatedAt),
    ],
  }));
  const auditRows = snapshot.audit.map((entry) => ({
    attrs: { 'data-audit-seq': String(entry.seq) },
    cells: [
      String(entry.seq),
      labelOf(labels, `observability.decision.${entry.decision}`),
      entry.method,
      entry.host,
      entry.path,
      entry.status === null ? labelOf(labels, 'observability.none') : String(entry.status),
      String(entry.attempts),
      String(entry.retries),
      entry.code === null ? labelOf(labels, 'observability.none') : entry.code,
    ],
  }));
  return element('section', {
    role: 'region',
    'aria-label': title,
    'data-observability-section': 'overview',
    'data-observability-version': String(snapshot.version),
  }, [
    element('h2', {}, [text(title)]),
    element('p', {}, [text(
      `${labelOf(labels, 'observability.version')}: ${snapshot.version}`
      + ` | ${labelOf(labels, 'observability.counts.credentials')}: ${model.counts.credentials}`
      + ` | ${labelOf(labels, 'observability.counts.audit')}: ${model.counts.audit}`,
    )]),
    element('dl', {}, overviewRows),
    element('h2', {}, [text(labelOf(labels, 'observability.credentials'))]),
    table('credentials', CREDENTIAL_COLUMNS, labels, credentialRows, 'observability.empty.credentials'),
    element('h2', {}, [text(labelOf(labels, 'observability.audit'))]),
    table('audit', AUDIT_COLUMNS, labels, auditRows, 'observability.empty.audit'),
  ]);
}

function queryRecordOf(input: unknown, kind: 'page' | 'export'): Record<string, string> {
  if (input === undefined) return {};
  if (!isPlainObject(input)) invalid(`an observability ${kind} request is an object`);
  const allowed: readonly string[] = kind === 'export' ? EXPORT_REQUEST_KEYS : PAGE_REQUEST_KEYS;
  const raw: Record<string, string> = {};
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) invalid(`an observability ${kind} request does not accept ${key}`);
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (key === 'limit' || key === 'status') {
      if (!isInteger(value)) invalid(`observability ${kind} ${key} is an integer`);
      raw[key] = String(value);
    } else if (typeof value === 'string') {
      raw[key] = value;
    } else {
      invalid(`observability ${kind} ${key} is a string`);
    }
  }
  return raw;
}

function queryStringOf(query: ObservabilityQuery): string {
  const pairs: string[] = [];
  if (query.cursor !== null) pairs.push(`cursor=${query.cursor}`);
  if (query.format === null && query.limit !== OBSERVABILITY_PAGE_LIMIT_DEFAULT) {
    pairs.push(`limit=${query.limit}`);
  }
  if (query.decision !== null) pairs.push(`decision=${query.decision}`);
  if (query.method !== null) pairs.push(`method=${query.method}`);
  if (query.host !== null) pairs.push(`host=${encodeURIComponent(query.host)}`);
  if (query.status !== null) pairs.push(`status=${query.status}`);
  if (query.format !== null) pairs.push(`format=${query.format}`);
  return pairs.length === 0 ? '' : `?${pairs.join('&')}`;
}

/**
 * The browser client for the gateway observability route. `refresh()` is
 * single-flight (concurrent callers share one request) and monotonic in
 * version: a stale response never rewinds the panel, and one version with two
 * digests is refused as a consistency failure.
 */
export function createObservabilityClient(options: ObservabilityClientOptions): ObservabilityClient {
  if (!isPlainObject(options)) invalid('the observability client needs an options object');
  const { transport, session = null, path = OBSERVABILITY_PATH, maxRecords = OBSERVABILITY_LIMIT } = options;
  if (!isPlainObject(transport) || typeof (transport as unknown as Transport).request !== 'function') {
    invalid('the observability client needs a transport');
  }
  if (session !== null) assertSessionHandle(session);
  if (typeof path !== 'string' || path.length > 400 || !GATEWAY_PATH.test(path)) {
    invalid('the observability path is a rooted gateway path', { path: path ?? null });
  }
  if (!isInteger(maxRecords) || maxRecords < 1) {
    invalid('the observability record limit is a positive integer');
  }
  const client = transport as unknown as Transport;
  let latest: ObservabilityModel | null = null;
  let inflight: Promise<ObservabilityModel> | null = null;

  async function load(): Promise<ObservabilityModel> {
    const request: TransportRequest = { method: 'GET', path: path as string };
    if (session !== null) request.session = session;
    const model = buildObservabilityModel(await client.request(request), { maxRecords });
    if (latest !== null) {
      const current = latest.snapshot;
      if (model.snapshot.version < current.version) return latest;
      if (model.snapshot.version === current.version) {
        if (model.snapshot.digest !== current.digest) {
          invalid('one snapshot version cannot carry two digests', { version: current.version });
        }
        return latest;
      }
    }
    latest = model;
    return model;
  }

  function refresh(): Promise<ObservabilityModel> {
    if (inflight !== null) return inflight;
    const pending = load().finally(() => { inflight = null; });
    inflight = pending;
    return pending;
  }

  async function page(input?: ObservabilityPageRequest): Promise<ObservabilityAuditPage> {
    const raw = queryRecordOf(input, 'page');
    const query = normalizeObservabilityQuery(raw);
    if (query === null) invalid('the observability page query is invalid');
    const request: TransportRequest = { method: 'GET', path: `${path as string}${queryStringOf(query)}` };
    if (session !== null) request.session = session;
    const loaded = normalizeObservabilityAuditPage(await client.request(request));
    const cursor = query.cursor;
    if (cursor !== null) {
      if (loaded.oldestSeq > 0 && cursor + 1 < loaded.oldestSeq) {
        invalid('the retained audit window no longer covers the cursor', {
          cursor, oldestSeq: loaded.oldestSeq,
        });
      }
      const first = loaded.audit[0];
      if (first !== undefined && first.seq <= cursor) {
        invalid('the audit page repeats rows at or before the cursor', { cursor, seq: first.seq });
      }
    }
    return loaded;
  }

  async function collectAudit(input: ObservabilityAuditWalk = {}): Promise<readonly ObservabilityAudit[]> {
    const request: unknown = input;
    if (!isPlainObject(request)) invalid('an audit walk request is an object');
    const { maxPages = 40, ...filters } = input;
    if (!isInteger(maxPages) || maxPages < 1 || maxPages > 200) {
      invalid('audit walk maxPages is an integer in [1, 200]');
    }
    const collected: ObservabilityAudit[] = [];
    let cursor: string | null = filters.cursor ?? null;
    for (let pages = 1; pages <= maxPages; pages += 1) {
      const loaded = await page({ ...filters, cursor });
      collected.push(...loaded.audit);
      if (loaded.nextCursor === null) return Object.freeze(collected);
      cursor = loaded.nextCursor;
    }
    return invalid(`the audit walk exceeded ${maxPages} pages`);
  }

  async function exportAudit(input: ObservabilityExportRequest): Promise<ObservabilityAuditExport> {
    const raw = queryRecordOf(input, 'export');
    const query = normalizeObservabilityQuery(raw);
    if (query === null) invalid('the observability export query is invalid');
    if (query.format === null) invalid('the observability export query carries a format');
    const request: TransportRequest = { method: 'GET', path: `${path as string}${queryStringOf(query)}` };
    if (session !== null) request.session = session;
    const document = normalizeObservabilityAuditExport(await client.request(request));
    if (document.format !== query.format) {
      invalid('the audit export format disagrees with the request', {
        requested: query.format, format: document.format,
      });
    }
    return document;
  }

  /**
   * Follow the live audit stream as an async sequence of validated updates.
   * The cursor is strictly monotonic across pages; a page that skips the
   * retained window without a reset, repeats rows at or before the cursor,
   * or names the wrong frame id is refused instead of patched around. A
   * `reset` frame moves the cursor to the oldest retained row, and an `end`
   * frame finishes the iteration.
   */
  async function* streamAudit(input?: ObservabilityPageRequest): AsyncGenerator<ObservabilityAuditStreamUpdate> {
    const raw = queryRecordOf(input, 'page');
    const query = normalizeObservabilityQuery(raw);
    if (query === null) invalid('the observability stream query is invalid');
    const request: StreamRequest = { path: `${path as string}/stream${queryStringOf(query)}` };
    if (session !== null) request.session = session;
    const response = await client.stream(request);
    const body = response.body;
    if (body === null) fail(PLAYGROUND_ERRORS.RESPONSE, 'the stream response has no body');
    const reader = body.getReader();
    const decoder = new SseDecoder();
    let cursor: number | null = query.cursor;
    let finished = false;

    const updateOf = (frame: SseFrame): ObservabilityAuditStreamUpdate => {
      let data: unknown;
      try {
        data = JSON.parse(frame.data) as unknown;
      } catch {
        return fail(PLAYGROUND_ERRORS.SSE, 'an audit stream frame carried non-JSON data', { event: frame.event });
      }
      if (frame.event === 'audit_page') {
        const page = normalizeObservabilityAuditPage(data);
        const first = page.audit[0];
        const last = page.audit[page.audit.length - 1];
        if (last !== undefined && frame.id !== String(last.seq)) {
          return fail(PLAYGROUND_ERRORS.SSE, 'an audit page frame id names its last row', {
            id: frame.id, seq: last.seq,
          });
        }
        if (cursor !== null) {
          if (page.oldestSeq > 0 && cursor + 1 < page.oldestSeq) {
            return invalid('the audit stream skipped the retained window without a reset', {
              cursor, oldestSeq: page.oldestSeq,
            });
          }
          if (first !== undefined && first.seq <= cursor) {
            return invalid('the audit stream repeated rows at or before the cursor', {
              cursor, seq: first.seq,
            });
          }
        }
        if (last !== undefined) cursor = last.seq;
        return Object.freeze({ event: 'audit_page' as const, page });
      }
      if (frame.event === 'reset') {
        const reset = normalizeObservabilityAuditReset(data);
        if (cursor === null || cursor + 1 >= reset.oldestSeq) {
          return invalid('an audit stream reset must name a gap after the cursor', {
            cursor, oldestSeq: reset.oldestSeq,
          });
        }
        cursor = reset.oldestSeq - 1;
        return Object.freeze({ event: 'reset' as const, reset });
      }
      if (frame.event === 'end') {
        return Object.freeze({ event: 'end' as const, end: normalizeObservabilityStreamEnd(data) });
      }
      return fail(PLAYGROUND_ERRORS.SSE, `unknown audit stream event ${frame.event}`, { event: frame.event });
    };

    try {
      for (;;) {
        const step = await reader.read();
        const frames = step.done ? decoder.end() : decoder.push(step.value);
        for (const frame of frames) {
          const update = updateOf(frame);
          yield update;
          if (update.event === 'end') return;
        }
        if (step.done) {
          finished = true;
          return;
        }
      }
    } finally {
      if (!finished) await reader.cancel();
    }
  }

  return Object.freeze({
    refresh,
    latest: (): ObservabilityModel | null => latest,
    page,
    collectAudit,
    exportAudit,
    streamAudit,
  });
}
