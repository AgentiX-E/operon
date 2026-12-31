// Staff Proxy observability: a host-side port that projects the proxy's real
// metrics, credential audit trail and egress audit log into the closed
// `operon.playground.observability/v1` snapshot a gateway route serves, plus
// the cursor-addressed audit page and the text export of the same trail.
//
// The proxy keeps raw tokens out of every record; this adapter keeps the same
// rule for the wire and additionally refuses text shaped like a credential.
// Snapshots are versioned per session: unchanged content returns the identical
// versioned snapshot, and changed content increments the version by one, so a
// browser client never sees two different snapshots under one version. Pages
// and exports read the same current state (and therefore the same version)
// without advancing it.

import {
  OBSERVABILITY_SCHEMA, OBSERVABILITY_LIMIT, OBSERVABILITY_STATUSES, OBSERVABILITY_METRIC_KEYS,
  OBSERVABILITY_DECISIONS, OBSERVABILITY_PAGE_SCHEMA, OBSERVABILITY_EXPORT_SCHEMA,
  OBSERVABILITY_EXPORT_FORMATS, OBSERVABILITY_QUERY_KEYS, OBSERVABILITY_PAGE_LIMIT_DEFAULT,
  OBSERVABILITY_PAGE_LIMIT_MAX, OBSERVABILITY_AUDIT_COLUMNS, OBSERVABILITY_STREAM_SCHEMA,
  OBSERVABILITY_STREAM_POLL_MS_DEFAULT, OBSERVABILITY_STREAM_POLL_MS_MAX,
} from '@agentix-e/operon-specs';
import type { ObservabilityQuery, ObservabilityStreamResetReason } from '@agentix-e/operon-specs';
import { hash } from '../hash.js';
import {
  API_SKILL_ERRORS, ApiSkillError, deepFreeze, inputError, isObject,
} from './internal.js';

export interface StaffProxyObservabilitySource {
  metrics(): unknown;
  credentialAudit(): readonly unknown[];
  audit(): readonly unknown[];
}

export interface StaffProxyObservabilityOptions {
  proxy: unknown;
  maxRecords?: number;
  pollMs?: number;
}

/** One update the live audit stream yields to the gateway transport. */
export interface ObservabilityStreamUpdate {
  readonly event: 'audit_page' | 'reset';
  readonly data: Readonly<Record<string, unknown>>;
  readonly id?: string;
}

export interface StaffProxyObservabilityWatch extends AsyncIterable<ObservabilityStreamUpdate> {
  close(): void;
}

export interface StaffProxyObservabilityPort {
  snapshot(sessionId: string): Readonly<Record<string, unknown>>;
  page(sessionId: string, query: ObservabilityQuery): Readonly<Record<string, unknown>>;
  exportAudit(sessionId: string, query: ObservabilityQuery): Readonly<Record<string, unknown>>;
  watch(sessionId: string, query: ObservabilityQuery): StaffProxyObservabilityWatch;
}

// Mirrors the closed snapshot validator in Playground. Both copies are
// checked against each other by packages/runtime/test/apiskill-observability.
const SECRET_SHAPED = /(bearer\s|basic\s|github_pat_|ghp_|gho_|sk-|xox[bap]-|ey[A-Za-z0-9_-]{10,}\.)/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const HEX64 = /^[0-9a-f]{64}$/;
const METHOD = /^[A-Z]{2,10}$/;
const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?|\[[0-9a-fA-F:]+\])$/;
const SAFE_PATH = /^\/[^\s?#]*$/;
// An unadmitted credential has no fingerprint yet; the wire contract requires
// 64 lowercase hex characters, so the zero digest is the explicit sentinel.
const NO_FINGERPRINT = '0'.repeat(64);

type MetricKey = (typeof OBSERVABILITY_METRIC_KEYS)[number];
type Metrics = Readonly<Record<MetricKey, number>>;

interface MutableCredential {
  credentialId: string;
  principal: string;
  fingerprint: string;
  status: string;
  attempts: number;
  updatedAt: number;
}

interface AuditRow {
  seq: number;
  at: number;
  decision: string;
  method: string;
  host: string;
  path: string;
  status: number | null;
  attempts: number;
  retries: number;
  code: string | null;
}

function observabilityError(message: string): never {
  throw new ApiSkillError(API_SKILL_ERRORS.OBSERVABILITY, message, {});
}

function recordsOf(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) observabilityError(`${label} is an array`);
  return value;
}

function clearText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value === '' || value.length > max
    || value.trim() !== value || CONTROL_CHARS.test(value)) {
    observabilityError(`${label} is a non-empty single-line string of at most ${max} characters`);
  }
  if (SECRET_SHAPED.test(value)) observabilityError(`${label} is credential-shaped`);
  return value;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    observabilityError(`${label} is a non-negative integer`);
  }
  return value;
}

function auditStatus(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 100 || value > 599) {
    observabilityError('audit.status is an HTTP status code or null');
  }
  return value;
}

function auditCount(value: unknown, label: string): number {
  return value === undefined ? 0 : nonNegativeInteger(value, label);
}

function readMetrics(proxy: StaffProxyObservabilitySource): Metrics {
  const raw = proxy.metrics();
  if (!isObject(raw)) observabilityError('staff proxy metrics is an object');
  const metrics: Metrics = Object.freeze({
    calls: nonNegativeInteger(raw.calls, 'metrics.calls'),
    denied: nonNegativeInteger(raw.denied, 'metrics.denied'),
    attempts: nonNegativeInteger(raw.attempts, 'metrics.attempts'),
    retries: nonNegativeInteger(raw.retries, 'metrics.retries'),
    rateLimited: nonNegativeInteger(raw.rateLimited, 'metrics.rateLimited'),
    serverErrors: nonNegativeInteger(raw.serverErrors, 'metrics.serverErrors'),
    timeouts: nonNegativeInteger(raw.timeouts, 'metrics.timeouts'),
    budgetBlocked: nonNegativeInteger(raw.budgetBlocked, 'metrics.budgetBlocked'),
    recovered: nonNegativeInteger(raw.recovered, 'metrics.recovered'),
    exhausted: nonNegativeInteger(raw.exhausted, 'metrics.exhausted'),
    writesNotRetried: nonNegativeInteger(raw.writesNotRetried, 'metrics.writesNotRetried'),
    transportErrors: nonNegativeInteger(raw.transportErrors, 'metrics.transportErrors'),
    backoffMs: nonNegativeInteger(raw.backoffMs, 'metrics.backoffMs'),
    retryTokens: nonNegativeInteger(raw.retryTokens, 'metrics.retryTokens'),
    retryBudgetCapacity: nonNegativeInteger(raw.retryBudgetCapacity, 'metrics.retryBudgetCapacity'),
  });
  if (metrics.retryTokens > metrics.retryBudgetCapacity) {
    observabilityError('metrics.retryTokens cannot exceed retryBudgetCapacity');
  }
  return metrics;
}

function buildCredentials(
  records: readonly unknown[],
  sessionId: string,
  maxRecords: number,
): ReadonlyArray<Readonly<MutableCredential>> {
  const rows = new Map<string, MutableCredential>();
  for (const raw of records) {
    if (!isObject(raw)) observabilityError('credential audit entries are objects');
    if (raw.sessionId !== sessionId) continue;
    const principal = clearText(raw.principal, 'credential.principal', 200);
    const at = nonNegativeInteger(raw.at, 'credential.at');
    const verdict = raw.verdict;
    if (typeof verdict !== 'string' || !(OBSERVABILITY_STATUSES as readonly string[]).includes(verdict)) {
      observabilityError('credential audit verdict is a known status');
    }
    let row = rows.get(principal);
    if (row === undefined) {
      row = {
        credentialId: `cred_${hash({ v: 1, sessionId, principal }).slice(0, 24)}`,
        principal,
        fingerprint: NO_FINGERPRINT,
        status: verdict,
        attempts: 0,
        updatedAt: at,
      };
      rows.set(principal, row);
    }
    row.status = verdict;
    row.updatedAt = at;
    if (verdict !== 'reset') row.attempts += 1;
    if (raw.fingerprint !== null) {
      if (typeof raw.fingerprint !== 'string' || !HEX64.test(raw.fingerprint)) {
        observabilityError('credential fingerprint is 64 lowercase hex characters');
      }
      row.fingerprint = raw.fingerprint;
    }
  }
  return Object.freeze([...rows.values()]
    .sort((left, right) => left.credentialId.localeCompare(right.credentialId))
    .slice(0, maxRecords)
    .map((row) => Object.freeze(row)));
}

function auditEntry(raw: Record<string, unknown>, seq: number): Readonly<AuditRow> {
  const decision = raw.decision;
  if (decision !== 'allow' && decision !== 'deny') observabilityError('audit.decision is allow or deny');
  const method = raw.method;
  if (typeof method !== 'string' || !METHOD.test(method)) {
    observabilityError('audit.method is an uppercase HTTP method');
  }
  const rawHost = raw.host;
  const rawUrl = raw.url;
  if (typeof rawHost !== 'string') observabilityError('audit.host is a string');
  if (typeof rawUrl !== 'string') observabilityError('audit.url is a string');
  let host: string;
  let path: string;
  if (rawHost === '' && rawUrl === '') {
    // The proxy audits malformed URLs with an empty target so the refusal is
    // visible; the closed wire contract keeps that row under a reserved name.
    host = 'invalid';
    path = '/';
  } else {
    if (!HOST.test(rawHost)) observabilityError('audit.host is a hostname or address without a scheme');
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      observabilityError('audit.url is an absolute URL');
    }
    path = parsed.pathname.slice(0, 2048);
    if (!SAFE_PATH.test(path)) observabilityError('audit.path is a rooted path without a query or fragment');
    host = rawHost;
  }
  const attempts = auditCount(raw.attempts, 'audit.attempts');
  const retries = auditCount(raw.retries, 'audit.retries');
  if (retries > attempts) observabilityError('audit.retries cannot exceed attempts');
  const code = raw.code === null ? null : clearText(raw.code, 'audit.code', 80);
  return Object.freeze({
    seq,
    at: nonNegativeInteger(raw.at, 'audit.at'),
    decision,
    method,
    host,
    path,
    status: auditStatus(raw.status),
    attempts,
    retries,
    code,
  });
}

function buildAudit(
  records: readonly unknown[],
  sessionId: string,
  maxRecords: number,
): ReadonlyArray<Readonly<AuditRow>> {
  const rows: Readonly<AuditRow>[] = [];
  let seq = 0;
  for (const raw of records) {
    if (!isObject(raw)) observabilityError('audit entries are objects');
    if (raw.sessionId !== sessionId) continue;
    seq += 1;
    rows.push(auditEntry(raw, seq));
  }
  return Object.freeze(rows.slice(-maxRecords));
}

function queryObjectOf(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw inputError('observability query must be an object');
  const keys = Object.keys(value);
  const closed = OBSERVABILITY_QUERY_KEYS as readonly string[];
  if (keys.length !== closed.length || closed.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) {
    throw inputError('observability query carries exactly its closed fields');
  }
  return value;
}

/**
 * Validate the closed query a page or export request carries. The gateway
 * normalises the URL query first; this guard keeps the port safe when called
 * directly and refuses a query whose shape disagrees with the operation.
 */
function observabilityQueryOf(value: unknown, options: { exportAudit: boolean }): ObservabilityQuery {
  const raw = queryObjectOf(value);
  const cursor = raw.cursor;
  if (cursor !== null && (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0)) {
    throw inputError('observability query cursor is null or a non-negative safe integer');
  }
  const limit = raw.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit)
    || limit < 1 || limit > OBSERVABILITY_PAGE_LIMIT_MAX) {
    throw inputError(`observability query limit is an integer in [1, ${OBSERVABILITY_PAGE_LIMIT_MAX}]`);
  }
  const decision = raw.decision;
  if (decision !== null && !(OBSERVABILITY_DECISIONS as readonly unknown[]).includes(decision)) {
    throw inputError('observability query decision is allow, deny or null');
  }
  const method = raw.method;
  if (method !== null && (typeof method !== 'string' || !METHOD.test(method))) {
    throw inputError('observability query method is an uppercase HTTP method or null');
  }
  const host = raw.host;
  if (host !== null && (typeof host !== 'string' || !HOST.test(host))) {
    throw inputError('observability query host is a hostname or address or null');
  }
  const status = raw.status;
  if (status !== null && (typeof status !== 'number' || !Number.isInteger(status)
    || status < 100 || status > 599)) {
    throw inputError('observability query status is an HTTP status code or null');
  }
  const format = raw.format;
  if (format !== null && !(OBSERVABILITY_EXPORT_FORMATS as readonly unknown[]).includes(format)) {
    throw inputError('observability query format is csv, ndjson or null');
  }
  if (options.exportAudit) {
    if (format === null || cursor !== null || limit !== OBSERVABILITY_PAGE_LIMIT_DEFAULT) {
      throw inputError('an observability export query carries a format, no cursor and the default limit');
    }
  } else if (format !== null) {
    throw inputError('an observability page query carries no format');
  }
  return value as ObservabilityQuery;
}

function filterAudit(
  audit: readonly Readonly<AuditRow>[],
  query: ObservabilityQuery,
): ReadonlyArray<Readonly<AuditRow>> {
  return audit.filter((row) => (query.decision === null || row.decision === query.decision)
    && (query.method === null || row.method === query.method)
    && (query.host === null || row.host === query.host)
    && (query.status === null || row.status === query.status));
}

function csvField(value: unknown): string {
  if (value === null) return '';
  const text = String(value);
  // A spreadsheet that opens the export must not evaluate a cell as a
  // formula; a leading quote neutralises it before RFC 4180 quoting.
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function auditCsv(rows: readonly Readonly<AuditRow>[]): string {
  const lines = [OBSERVABILITY_AUDIT_COLUMNS.join(',')];
  for (const row of rows) {
    lines.push(OBSERVABILITY_AUDIT_COLUMNS.map((column) => csvField(row[column])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function auditNdjson(rows: readonly Readonly<AuditRow>[]): string {
  let body = '';
  for (const row of rows) body += `${JSON.stringify(row)}\n`;
  return body;
}

function isObservabilitySource(value: unknown): value is StaffProxyObservabilitySource {
  return isObject(value)
    && typeof value.metrics === 'function'
    && typeof value.credentialAudit === 'function'
    && typeof value.audit === 'function';
}

interface SessionObservability {
  readonly version: number;
  readonly digest: string;
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly audit: readonly Readonly<AuditRow>[];
}

/**
 * Create the observability port a gateway's `observability` option expects,
 * backed by one live Staff Proxy: `snapshot(sessionId)` returns the closed
 * snapshot, `page(sessionId, query)` a cursor-addressed audit page and
 * `exportAudit(sessionId, query)` the filtered trail serialised as CSV or
 * NDJSON. `maxRecords` bounds the retained window in one snapshot (`1..200`,
 * default 200); audit rows keep their monotonic session sequence numbers when
 * older rows are trimmed, so a cursor resuming before the retained window is
 * visible to the client as `oldestSeq`.
 */
export function createStaffProxyObservabilityPort(options: unknown): StaffProxyObservabilityPort {
  if (!isObject(options)) throw inputError('observability port needs an options object');
  const proxy = options.proxy;
  if (!isObservabilitySource(proxy)) {
    throw inputError('observability port needs metrics, credentialAudit and audit');
  }
  const source: StaffProxyObservabilitySource = proxy;
  const configured = options.maxRecords === undefined ? OBSERVABILITY_LIMIT : options.maxRecords;
  if (typeof configured !== 'number' || !Number.isInteger(configured)
    || configured < 1 || configured > OBSERVABILITY_LIMIT) {
    throw inputError(`maxRecords must be an integer in [1, ${OBSERVABILITY_LIMIT}]`);
  }
  const maxRecords: number = configured;
  const configuredPoll = options.pollMs === undefined ? OBSERVABILITY_STREAM_POLL_MS_DEFAULT : options.pollMs;
  if (typeof configuredPoll !== 'number' || !Number.isInteger(configuredPoll)
    || configuredPoll < 10 || configuredPoll > OBSERVABILITY_STREAM_POLL_MS_MAX) {
    throw inputError(`pollMs must be an integer in [10, ${OBSERVABILITY_STREAM_POLL_MS_MAX}]`);
  }
  const pollMs: number = configuredPoll;
  const states = new Map<string, SessionObservability>();

  function current(sessionId: unknown): SessionObservability {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw inputError('observability snapshot needs a non-empty session id');
    }
    const metrics = readMetrics(source);
    const credentials = buildCredentials(
      recordsOf(source.credentialAudit(), 'credentialAudit'), sessionId, maxRecords,
    );
    const audit = buildAudit(recordsOf(source.audit(), 'audit'), sessionId, maxRecords);
    const digest = hash({ metrics, credentials, audit });
    const previous = states.get(sessionId);
    if (previous !== undefined && previous.digest === digest) return previous;
    const version = previous === undefined ? 1 : previous.version + 1;
    const snapshot = deepFreeze({
      schema: OBSERVABILITY_SCHEMA,
      version,
      metrics,
      credentials,
      audit,
    });
    const state: SessionObservability = { version, digest, snapshot, audit };
    states.set(sessionId, state);
    return state;
  }

  interface PageCut {
    readonly page: Readonly<Record<string, unknown>>;
    readonly lastSeq: number | null;
  }

  function pageAt(state: SessionObservability, parsed: ObservabilityQuery, cursor: number | null): PageCut {
    const matching = filterAudit(state.audit, parsed);
    const after = cursor === null ? matching : matching.filter((row) => row.seq > cursor);
    const rows = after.slice(0, parsed.limit);
    const last = rows[rows.length - 1];
    const oldest = state.audit[0];
    const newest = state.audit[state.audit.length - 1];
    const page = deepFreeze({
      schema: OBSERVABILITY_PAGE_SCHEMA,
      version: state.version,
      total: matching.length,
      oldestSeq: oldest === undefined ? 0 : oldest.seq,
      newestSeq: newest === undefined ? 0 : newest.seq,
      nextCursor: after.length > rows.length ? String(last!.seq) : null,
      audit: rows,
    });
    return { page, lastSeq: last === undefined ? null : last.seq };
  }

  const port: StaffProxyObservabilityPort = {
    snapshot: (sessionId: string): Readonly<Record<string, unknown>> => current(sessionId).snapshot,
    page: (sessionId: string, query: ObservabilityQuery): Readonly<Record<string, unknown>> => {
      const parsed = observabilityQueryOf(query, { exportAudit: false });
      return pageAt(current(sessionId), parsed, parsed.cursor).page;
    },
    exportAudit: (sessionId: string, query: ObservabilityQuery): Readonly<Record<string, unknown>> => {
      const parsed = observabilityQueryOf(query, { exportAudit: true });
      const state = current(sessionId);
      const rows = filterAudit(state.audit, parsed);
      const format = parsed.format as 'csv' | 'ndjson';
      return deepFreeze({
        schema: OBSERVABILITY_EXPORT_SCHEMA,
        version: state.version,
        format,
        rows: rows.length,
        body: format === 'csv' ? auditCsv(rows) : auditNdjson(rows),
      });
    },
    watch: (sessionId: string, query: ObservabilityQuery): StaffProxyObservabilityWatch => {
      const parsed = observabilityQueryOf(query, { exportAudit: false });
      let closed = false;
      let wake: (() => void) | null = null;
      const waitForPoll = (): Promise<void> => new Promise((resolve) => {
        const timer = setTimeout(() => { wake = null; resolve(); }, pollMs);
        wake = () => { clearTimeout(timer); wake = null; resolve(); };
      });
      const iterate = async function* (): AsyncGenerator<ObservabilityStreamUpdate> {
        let cursor: number | null = parsed.cursor;
        let first = true;
        while (!closed) {
          const state = current(sessionId);
          const oldest = state.audit[0];
          const newest = state.audit[state.audit.length - 1];
          const oldestSeq = oldest === undefined ? 0 : oldest.seq;
          const newestSeq = newest === undefined ? 0 : newest.seq;
          // The retained window moved past the cursor: say so, then continue
          // from the oldest row still retained instead of skipping silently.
          if (cursor !== null && oldestSeq > 0 && cursor + 1 < oldestSeq) {
            const reason: ObservabilityStreamResetReason = 'CURSOR_GAP';
            yield Object.freeze({
              event: 'reset',
              data: deepFreeze({
                schema: OBSERVABILITY_STREAM_SCHEMA, reason, oldestSeq, newestSeq,
              }),
            });
            cursor = oldestSeq - 1;
          }
          const cut = pageAt(state, parsed, cursor);
          if (cut.lastSeq !== null || first) {
            first = false;
            if (cut.lastSeq !== null) cursor = cut.lastSeq;
            yield Object.freeze(cut.lastSeq === null
              ? { event: 'audit_page' as const, data: cut.page }
              : { event: 'audit_page' as const, id: String(cut.lastSeq), data: cut.page });
            continue;
          }
          await waitForPoll();
        }
      };
      const watch: StaffProxyObservabilityWatch = {
        [Symbol.asyncIterator]: () => iterate(),
        close: (): void => {
          closed = true;
          if (wake !== null) wake();
        },
      };
      return Object.freeze(watch);
    },
  };
  return Object.freeze(port);
}
