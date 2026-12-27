// Staff Proxy observability: a host-side port that projects the proxy's real
// metrics, credential audit trail and egress audit log into the closed
// `operon.playground.observability/v1` snapshot a gateway route serves.
//
// The proxy keeps raw tokens out of every record; this adapter keeps the same
// rule for the wire and additionally refuses text shaped like a credential.
// Snapshots are versioned per session: unchanged content returns the identical
// versioned snapshot, and changed content increments the version by one, so a
// browser client never sees two different snapshots under one version.

import {
  OBSERVABILITY_SCHEMA, OBSERVABILITY_LIMIT, OBSERVABILITY_STATUSES, OBSERVABILITY_METRIC_KEYS,
} from '@agentix-e/operon-specs';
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
}

export interface StaffProxyObservabilityPort {
  snapshot(sessionId: string): Readonly<Record<string, unknown>>;
}

// Mirrors the closed snapshot validator in Playground. Both copies are
// checked against each other by packages/skills/test/apiskill-observability.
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

function isObservabilitySource(value: unknown): value is StaffProxyObservabilitySource {
  return isObject(value)
    && typeof value.metrics === 'function'
    && typeof value.credentialAudit === 'function'
    && typeof value.audit === 'function';
}

/**
 * Create the `snapshot(sessionId)` port a gateway's `observability` option
 * expects, backed by one live Staff Proxy. `maxRecords` bounds each table in
 * one snapshot (`1..200`, default 200); audit rows keep their monotonic
 * session sequence numbers when older rows are trimmed.
 */
export function createStaffProxyObservabilityPort(options: unknown): StaffProxyObservabilityPort {
  if (!isObject(options)) throw inputError('observability port needs an options object');
  const proxy = options.proxy;
  if (!isObservabilitySource(proxy)) {
    throw inputError('observability port needs metrics, credentialAudit and audit');
  }
  const { maxRecords = OBSERVABILITY_LIMIT } = options;
  if (typeof maxRecords !== 'number' || !Number.isInteger(maxRecords)
    || maxRecords < 1 || maxRecords > OBSERVABILITY_LIMIT) {
    throw inputError(`maxRecords must be an integer in [1, ${OBSERVABILITY_LIMIT}]`);
  }
  const states = new Map<string, {
    version: number;
    digest: string;
    snapshot: Readonly<Record<string, unknown>>;
  }>();
  const port: StaffProxyObservabilityPort = {
    snapshot: (sessionId: unknown): Readonly<Record<string, unknown>> => {
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw inputError('observability snapshot needs a non-empty session id');
      }
      const metrics = readMetrics(proxy);
      const credentials = buildCredentials(
        recordsOf(proxy.credentialAudit(), 'credentialAudit'), sessionId, maxRecords,
      );
      const audit = buildAudit(recordsOf(proxy.audit(), 'audit'), sessionId, maxRecords);
      const digest = hash({ metrics, credentials, audit });
      const previous = states.get(sessionId);
      if (previous !== undefined && previous.digest === digest) return previous.snapshot;
      const version = previous === undefined ? 1 : previous.version + 1;
      const snapshot = deepFreeze({
        schema: OBSERVABILITY_SCHEMA,
        version,
        metrics,
        credentials,
        audit,
      });
      states.set(sessionId, { version, digest, snapshot });
      return snapshot;
    },
  };
  return Object.freeze(port);
}
