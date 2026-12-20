// Staff Proxy: the only egress path for Non-Prod API-skill evaluation.
//
// The proxy owns three things the evaluator must not: credential checks, the
// egress decision, and the audit trail. Nothing here dials the network -- the
// HTTP transport is injected -- so the evaluator process never imports an HTTP
// client and cannot bypass the gate. Credentials arrive once during `open`,
// only their salted SHA-256 fingerprint is retained, and a session that
// exhausts attempts raises a `credential-reauth` HITL task; `submitCredential`
// replaces the stored fingerprint (never the raw token) and requires re-open.
// Every `call` produces exactly one audit record, whether allowed or denied,
// with query strings, headers and bodies left out.

import { createHash, timingSafeEqual } from 'node:crypto';
import { hash } from '../hash.mjs';
import {
  API_SKILL_ERRORS, ProxyError, inputError, isObject, deepFreeze,
} from './internal.mjs';

export const API_SKILL_STAFF_PROXY_SCHEMA = 'operon.apiskill.staff-proxy/v1';
export const API_SKILL_STAFF_PROXY_METRICS_SCHEMA = 'operon.apiskill.staff-proxy.metrics/v1';
export const CREDENTIAL_REAUTH_TASK_KIND = 'credential-reauth';
export const API_SKILL_PROXY_DEFAULTS = Object.freeze({
  maxAttempts: 3,
  maxResponseBytes: 65536,
  maxRedirects: 0,
  timeoutMs: 15000,
  allowedMethods: Object.freeze(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
  redactHeaders: Object.freeze(['set-cookie', 'authorization', 'x-api-key', 'cookie', 'proxy-authorization']),
});

// Retry policy for failed reads. Only safe methods are retried: a POST/PUT/PATCH/DELETE
// is never repeated automatically, because a timeout or a 5xx does not prove the server
// did not commit it (RFC 9110 section 9.2.2). Retryable responses is the 2026-11-10 AWS
// SDK transient/throttling default set (429 throttling costs 5 tokens, 5xx and timeouts
// cost 14 tokens out of a 500-token bucket that a non-retryable response replenishes by 1).
// A valid Retry-After header is honoured as the server-directed delay (clamped to
// maxDelayMs, without jitter); otherwise the delay is exponential with equal jitter
// from baseDelayMs for transient faults and throttleBaseDelayMs for HTTP 429.
export const STAFF_PROXY_RETRY_DEFAULTS = Object.freeze({
  maxRetries: 2,
  baseDelayMs: 200,
  throttleBaseDelayMs: 1000,
  maxDelayMs: 2000,
  jitterRatio: 0.5,
  readMethods: Object.freeze(['GET', 'HEAD', 'OPTIONS']),
  retryStatuses: Object.freeze([429, 500, 502, 503, 504]),
  retryOnTimeout: true,
  budgetCapacity: 500,
  throttleRetryCost: 5,
  transientRetryCost: 14,
  budgetReplenishPerCall: 1,
});

const wallClock = () => Date.now();
const wallSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Salted fingerprint of `(principal, token)`; the raw token never leaves this call. */
export function fingerprintCredential(principal, token) {
  if (typeof principal !== 'string' || principal === '') throw inputError('principal must be a non-empty string');
  if (typeof token !== 'string' || token === '') throw inputError('token must be a non-empty string');
  return createHash('sha256').update(`staff-proxy:${principal}:${token}`).digest('hex');
}

function sameFingerprint(left, right) {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function resolveRetry(raw) {
  if (raw !== undefined && raw !== false && raw !== true && !isObject(raw)) {
    throw inputError('retry must be a boolean or an object');
  }
  const retry = { ...STAFF_PROXY_RETRY_DEFAULTS, ...(isObject(raw) ? raw : {}) };
  if (!Number.isInteger(retry.maxRetries) || retry.maxRetries < 0 || retry.maxRetries > 10) {
    throw inputError('maxRetries must be an integer in [0, 10]');
  }
  if (!Number.isInteger(retry.baseDelayMs) || retry.baseDelayMs < 0) {
    throw inputError('baseDelayMs must be a non-negative integer');
  }
  if (!Number.isInteger(retry.throttleBaseDelayMs) || retry.throttleBaseDelayMs < 0) {
    throw inputError('throttleBaseDelayMs must be a non-negative integer');
  }
  if (!Number.isInteger(retry.maxDelayMs) || retry.maxDelayMs < 0) {
    throw inputError('maxDelayMs must be a non-negative integer');
  }
  if (typeof retry.jitterRatio !== 'number' || !Number.isFinite(retry.jitterRatio)
    || retry.jitterRatio < 0 || retry.jitterRatio > 1) {
    throw inputError('jitterRatio must be a number in [0, 1]');
  }
  if (!Array.isArray(retry.readMethods) || retry.readMethods.length === 0
    || retry.readMethods.some((method) => typeof method !== 'string' || method.trim() === '')) {
    throw inputError('readMethods must be a non-empty array of method names');
  }
  if (!Array.isArray(retry.retryStatuses) || retry.retryStatuses.length === 0
    || retry.retryStatuses.some((status) => !Number.isInteger(status) || status < 400 || status > 599)) {
    throw inputError('retryStatuses must be a non-empty array of HTTP status codes in [400, 599]');
  }
  if (typeof retry.retryOnTimeout !== 'boolean') throw inputError('retryOnTimeout must be a boolean');
  for (const key of ['budgetCapacity', 'throttleRetryCost', 'transientRetryCost', 'budgetReplenishPerCall']) {
    if (!Number.isInteger(retry[key]) || retry[key] < 0) throw inputError(`${key} must be a non-negative integer`);
  }
  return {
    enabled: raw !== false,
    maxRetries: retry.maxRetries,
    baseDelayMs: retry.baseDelayMs,
    throttleBaseDelayMs: retry.throttleBaseDelayMs,
    maxDelayMs: retry.maxDelayMs,
    jitterRatio: retry.jitterRatio,
    readMethods: new Set(retry.readMethods.map((method) => method.trim().toUpperCase())),
    retryStatuses: new Set(retry.retryStatuses),
    retryOnTimeout: retry.retryOnTimeout,
    budget: {
      capacity: retry.budgetCapacity,
      tokens: retry.budgetCapacity,
      throttleCost: retry.throttleRetryCost,
      transientCost: retry.transientRetryCost,
      replenish: retry.budgetReplenishPerCall,
    },
  };
}

function isTimeoutError(err) {
  return isObject(err) && (err.code === 'ETIMEDOUT' || err.code === 'E_EGRESS_TIMEOUT'
    || err.name === 'TimeoutError');
}

function retryAfterMs(raw, nowMs) {
  const headers = isObject(raw) && isObject(raw.headers) ? raw.headers : null;
  if (headers === null) return null;
  let value = null;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'retry-after') {
      value = headers[key];
      break;
    }
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - nowMs);
}

function resolveConfig(raw) {
  if (raw !== undefined && !isObject(raw)) throw inputError('config must be an object');
  const config = { ...API_SKILL_PROXY_DEFAULTS, ...(raw ?? {}) };
  if (!Number.isInteger(config.maxAttempts) || config.maxAttempts < 1) {
    throw inputError('maxAttempts must be a positive integer');
  }
  if (!Number.isInteger(config.maxResponseBytes) || config.maxResponseBytes < 1) {
    throw inputError('maxResponseBytes must be a positive integer');
  }
  if (!Number.isInteger(config.maxRedirects) || config.maxRedirects < 0) {
    throw inputError('maxRedirects must be a non-negative integer');
  }
  if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1) {
    throw inputError('timeoutMs must be a positive integer');
  }
  if (!Array.isArray(config.allowedMethods) || config.allowedMethods.length === 0) {
    throw inputError('allowedMethods must be a non-empty array');
  }
  if (!Array.isArray(config.redactHeaders)) throw inputError('redactHeaders must be an array');
  return config;
}

/**
 * Credential admission with a bounded failure budget. Three states per session:
 * `retry` while budget remains, `hitl` when the last attempt opens a
 * `credential-reauth` task, and `awaiting-human` for any further attempt until
 * `submitCredential` replaces the fingerprint.
 */
export function createCredentialGate(options = {}) {
  if (!isObject(options)) throw inputError('createCredentialGate needs an options object');
  const config = resolveConfig(options.config);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const initial = options.credentials === undefined ? {} : options.credentials;
  if (!isObject(initial)) throw inputError('credentials must be an object of principal fingerprints');
  const credentials = {};
  for (const principal of Object.keys(initial)) {
    if (typeof initial[principal] !== 'string' || initial[principal] === '') {
      throw inputError('credential fingerprint must be a non-empty string');
    }
    credentials[principal] = initial[principal];
  }
  const sessions = new Map();
  const auditLog = [];
  const record = (entry) => { auditLog.push(Object.freeze(entry)); };

  function attempt(input = {}) {
    if (!isObject(input)) throw inputError('credential attempt needs an object');
    const { sessionId, principal, token } = input;
    if (typeof sessionId !== 'string' || sessionId === '') throw inputError('sessionId must be a non-empty string');
    if (typeof principal !== 'string' || principal === '') throw inputError('principal must be a non-empty string');
    if (typeof token !== 'string' || token === '') throw inputError('token must be a non-empty string');
    let state = sessions.get(sessionId);
    if (state === undefined) {
      state = { principal, failures: 0, status: 'new', interruptId: null };
      sessions.set(sessionId, state);
    }
    const fingerprint = fingerprintCredential(principal, token);
    if (state.status === 'hitl' || state.status === 'awaiting-human') {
      state.status = 'awaiting-human';
      record({ at: now(), sessionId, principal, verdict: 'awaiting-human', fingerprint: null, remaining: 0 });
      return Object.freeze({
        admitted: false, status: 'awaiting-human', interruptId: state.interruptId,
        code: API_SKILL_ERRORS.CREDENTIAL_EXHAUSTED,
      });
    }
    state.principal = principal;
    const expected = credentials[principal];
    if (typeof expected === 'string' && sameFingerprint(expected, fingerprint)) {
      state.failures = 0;
      state.status = 'admitted';
      record({ at: now(), sessionId, principal, verdict: 'admitted', fingerprint, remaining: null });
      return Object.freeze({ admitted: true, status: 'admitted', fingerprint });
    }
    state.failures += 1;
    const remaining = config.maxAttempts - state.failures;
    if (remaining > 0) {
      state.status = 'retry';
      record({ at: now(), sessionId, principal, verdict: 'retry', fingerprint: null, remaining });
      return Object.freeze({
        admitted: false, status: 'retry', remaining, code: API_SKILL_ERRORS.PROXY_CREDENTIAL,
      });
    }
    state.status = 'hitl';
    const interruptId = `cred_${hash({ sessionId, principal, at: now() }).slice(0, 12)}`;
    state.interruptId = interruptId;
    const task = deepFreeze({
      kind: CREDENTIAL_REAUTH_TASK_KIND,
      interruptId,
      sessionId,
      principal,
      revision: 1,
      instruction: { action: 'clear-credential-cache', credentialKey: principal },
    });
    record({ at: now(), sessionId, principal, verdict: 'hitl', fingerprint: null, remaining: 0, interruptId });
    return Object.freeze({
      admitted: false, status: 'hitl', interruptId, task, code: API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL,
    });
  }

  function submitCredential(input = {}) {
    if (!isObject(input)) throw inputError('submitCredential needs an object');
    const { sessionId, interruptId, by } = input;
    const credential = input.credential;
    if (typeof sessionId !== 'string' || sessionId === '') throw inputError('sessionId must be a non-empty string');
    if (typeof interruptId !== 'string' || interruptId === '') throw inputError('interruptId must be a non-empty string');
    if (typeof by !== 'string' || by === '') throw inputError('by must be a non-empty string');
    if (typeof credential !== 'string' || credential === '') throw inputError('credential must be a non-empty string');
    const state = sessions.get(sessionId);
    if (state === undefined || state.interruptId === null || state.interruptId !== interruptId
      || (state.status !== 'hitl' && state.status !== 'awaiting-human')) {
      throw new ProxyError(API_SKILL_ERRORS.PROXY_CREDENTIAL_HITL,
        'no matching credential-reauth interrupt for this session');
    }
    const fingerprint = fingerprintCredential(state.principal, credential);
    credentials[state.principal] = fingerprint;
    state.failures = 0;
    state.status = 'new';
    state.interruptId = null;
    record({ at: now(), sessionId, principal: state.principal, verdict: 'reset', fingerprint, by });
    return Object.freeze({ ok: true, status: 'reset', fingerprint });
  }

  return Object.freeze({
    attempt,
    submitCredential,
    audit: () => deepFreeze(structuredClone(auditLog)),
  });
}

function sanitizeHeaders(headers, redact) {
  if (!isObject(headers)) return {};
  const out = {};
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    out[lower] = redact.has(lower) ? '[redacted]' : headers[key];
  }
  return out;
}

function truncateUtf8(text, maxBytes) {
  return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
}

function boundedBody(body, maxBytes) {
  if (body === undefined || body === null) return { body: null, bytes: 0, truncated: false };
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= maxBytes) return { body, bytes, truncated: false };
  return { body: truncateUtf8(text, maxBytes), bytes, truncated: true };
}

function auditTarget(url) {
  try {
    const parsed = new URL(url);
    return { host: parsed.hostname, url: `${parsed.protocol}//${parsed.host}${parsed.pathname}` };
  } catch {
    return { host: '', url: '' };
  }
}

/**
 * Create the Staff Proxy facade. `policy` is any `{ authorize({runId,url,method}) }`
 * (operon's `EgressPolicy` is the production one) and `transport` is any
 * `{ request(request) }` that returns `{status, headers, body, bytes?, truncated?}`.
 */
export function createStaffProxy(options = {}) {
  if (!isObject(options)) throw inputError('createStaffProxy needs an options object');
  const { policy, transport } = options;
  if (!isObject(policy) || typeof policy.authorize !== 'function') {
    throw inputError('staff proxy needs an egress policy');
  }
  if (!isObject(transport) || typeof transport.request !== 'function') {
    throw inputError('staff proxy needs a transport');
  }
  if (options.sleep !== undefined && typeof options.sleep !== 'function') {
    throw inputError('sleep must be a function');
  }
  if (options.random !== undefined && typeof options.random !== 'function') {
    throw inputError('random must be a function');
  }
  const config = resolveConfig(options.config);
  const retry = resolveRetry(options.retry);
  const methods = new Set(config.allowedMethods.map((method) => String(method).toUpperCase()));
  const redact = new Set(config.redactHeaders.map((name) => String(name).toLowerCase()));
  const now = typeof options.now === 'function' ? options.now : wallClock;
  const sleep = typeof options.sleep === 'function' ? options.sleep : wallSleep;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const gate = options.gate === undefined
    ? createCredentialGate({ credentials: options.credentials, config, now })
    : options.gate;
  if (!isObject(gate) || typeof gate.attempt !== 'function' || typeof gate.submitCredential !== 'function'
    || typeof gate.audit !== 'function') {
    throw inputError('staff proxy needs a credential gate with attempt, submitCredential and audit');
  }
  const sessions = new Map();
  const auditLog = [];
  const counters = {
    calls: 0,
    denied: 0,
    attempts: 0,
    retries: 0,
    rateLimited: 0,
    serverErrors: 0,
    timeouts: 0,
    budgetBlocked: 0,
    recovered: 0,
    exhausted: 0,
    writesNotRetried: 0,
    transportErrors: 0,
    backoffMs: 0,
  };
  let seq = 0;

  function appendAudit(entry) {
    auditLog.push(Object.freeze(entry));
  }

  function open(input = {}) {
    if (!isObject(input)) throw inputError('open needs an object');
    const outcome = gate.attempt({ sessionId: input.sessionId, principal: input.principal, token: input.token });
    if (outcome.admitted !== true) {
      sessions.delete(input.sessionId);
      return Object.freeze({ ok: false, ...outcome });
    }
    const runId = typeof input.runId === 'string' && input.runId !== ''
      ? input.runId : `apiskill-eval:${input.sessionId}`;
    sessions.set(input.sessionId, {
      sessionId: input.sessionId, principal: input.principal, runId, fingerprint: outcome.fingerprint,
    });
    return Object.freeze({ ok: true, sessionId: input.sessionId, principal: input.principal, runId, fingerprint: outcome.fingerprint });
  }

  function submitCredential(input = {}) {
    const outcome = gate.submitCredential(input);
    sessions.delete(input.sessionId);
    return outcome;
  }

  /**
   * Decide the wait before the next attempt. A server-directed Retry-After is
   * clamped to maxDelayMs and used as-is; otherwise the attempt's exponential
   * window is min(maxDelayMs, baseDelayMs * 2^(retry-1)) and equal jitter keeps
   * the delay in [(1 - jitterRatio) * window, window].
   */
  async function backoff(attempt, raw, throttled) {
    const directed = retryAfterMs(raw, now());
    const base = throttled ? retry.throttleBaseDelayMs : retry.baseDelayMs;
    const window = Math.min(retry.maxDelayMs, base * 2 ** (attempt - 1));
    const jittered = Math.round(window * (1 - retry.jitterRatio + retry.jitterRatio * random()));
    const delay = directed !== null ? Math.min(retry.maxDelayMs, directed) : Math.max(0, jittered);
    counters.backoffMs += delay;
    await sleep(delay);
  }

  function retryBudgetAllows(cost) {
    if (retry.budget.tokens < cost) {
      counters.budgetBlocked += 1;
      return false;
    }
    retry.budget.tokens -= cost;
    return true;
  }

  async function call(input = {}) {
    if (!isObject(input)) throw inputError('call needs an object');
    const session = typeof input.sessionId === 'string' ? sessions.get(input.sessionId) : undefined;
    if (session === undefined) {
      throw new ProxyError(API_SKILL_ERRORS.PROXY_NO_SESSION, 'staff proxy call requires an admitted session');
    }
    const verb = typeof input.method === 'string' ? input.method.trim().toUpperCase() : '';
    if (verb === '' || !methods.has(verb)) {
      throw inputError(`method ${String(input.method)} is not allowed by the staff proxy`);
    }
    if (typeof input.url !== 'string' || input.url === '') throw inputError('url must be a non-empty string');
    const tool = typeof input.tool === 'string' && input.tool !== '' ? input.tool : 'apiskill.eval';
    const target = auditTarget(input.url);
    const attempt = seq;
    seq += 1;
    const exchangeId = `ex_${hash({ sessionId: session.sessionId, attempt, method: verb, url: input.url }).slice(0, 16)}`;
    const base = {
      at: now(), sessionId: session.sessionId, principal: session.principal, tool,
      method: verb, host: target.host, url: target.url, exchangeId,
    };
    let decision;
    try {
      decision = policy.authorize({ runId: session.runId, url: input.url, method: verb, tool });
    } catch (err) {
      counters.denied += 1;
      appendAudit({
        ...base, decision: 'deny', via: null, rule: null, code: isObject(err) && typeof err.code === 'string' ? err.code : null,
      });
      throw err;
    }
    if (!isObject(decision) || decision.allowed !== true) {
      counters.denied += 1;
      appendAudit({ ...base, decision: 'deny', via: null, rule: null, code: API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED });
      throw new ProxyError(API_SKILL_ERRORS.EGRESS_NOT_WHITELISTED, 'egress policy refused the call',
        { exchangeId, host: target.host, method: verb });
    }
    const rule = isObject(decision.rule)
      ? { expiresAt: decision.rule.expiresAt ?? null, grantedBy: decision.rule.grantedBy ?? null }
      : null;
    const via = typeof decision.via === 'string' ? decision.via : 'whitelist';
    const host = typeof decision.host === 'string' ? decision.host : base.host;
    counters.calls += 1;
    const readMethod = retry.readMethods.has(verb);
    const eligible = retry.enabled && readMethod;
    let attempts = 0;
    let retries = 0;
    let raw;
    let finalStatus = null;
    for (;;) {
      attempts += 1;
      counters.attempts += 1;
      let response;
      try {
        response = await transport.request({
          url: input.url,
          method: verb,
          headers: isObject(input.headers) ? { ...input.headers } : {},
          body: input.body === undefined ? null : input.body,
          timeoutMs: config.timeoutMs,
          maxRedirects: config.maxRedirects,
          maxBytes: config.maxResponseBytes,
          exchangeId,
        });
      } catch (err) {
        const timedOut = isTimeoutError(err);
        if (timedOut) counters.timeouts += 1;
        if (timedOut && eligible && retry.retryOnTimeout && retries < retry.maxRetries
          && retryBudgetAllows(retry.budget.transientCost)) {
          retries += 1;
          counters.retries += 1;
          await backoff(retries, null, false);
          continue;
        }
        if (timedOut) {
          if (readMethod) counters.exhausted += 1;
          else counters.writesNotRetried += 1;
          appendAudit({
            ...base, host, decision: 'allow', via, rule, code: API_SKILL_ERRORS.EGRESS_TIMEOUT,
            attempts, retries,
          });
          throw new ProxyError(API_SKILL_ERRORS.EGRESS_TIMEOUT, 'staff proxy transport timed out',
            { exchangeId, cause: 'timeout', attempts, retries });
        }
        counters.transportErrors += 1;
        appendAudit({
          ...base, host, decision: 'allow', via, rule, code: API_SKILL_ERRORS.EGRESS_TRANSPORT,
          attempts, retries,
        });
        throw new ProxyError(API_SKILL_ERRORS.EGRESS_TRANSPORT, 'staff proxy transport failed',
          { exchangeId, cause: 'transport', attempts, retries });
      }
      const status = isObject(response) && typeof response.status === 'number' ? response.status : 0;
      const retryableStatus = retry.retryStatuses.has(status);
      if (retryableStatus && eligible && retries < retry.maxRetries) {
        const cost = status === 429 ? retry.budget.throttleCost : retry.budget.transientCost;
        if (retryBudgetAllows(cost)) {
          retries += 1;
          counters.retries += 1;
          if (status === 429) counters.rateLimited += 1;
          else counters.serverErrors += 1;
          await backoff(retries, response, status === 429);
          continue;
        }
      }
      raw = response;
      finalStatus = status;
      break;
    }
    if (retry.retryStatuses.has(finalStatus)) {
      if (readMethod) counters.exhausted += 1;
      else counters.writesNotRetried += 1;
    } else {
      if (retries > 0) counters.recovered += 1;
      if (retry.enabled) {
        retry.budget.tokens = Math.min(retry.budget.capacity,
          retry.budget.tokens + retry.budget.replenish);
      }
    }
    appendAudit({
      ...base, host, decision: 'allow', via, rule, code: null, attempts, retries,
    });
    const result = isObject(raw) ? raw : {};
    const sized = boundedBody(result.body, config.maxResponseBytes);
    const status = typeof result.status === 'number' ? result.status : 0;
    const bytes = Number.isInteger(result.bytes) && result.bytes >= 0 ? result.bytes : sized.bytes;
    return deepFreeze({
      schema: API_SKILL_STAFF_PROXY_SCHEMA,
      ok: true,
      allowed: true,
      via: 'staff-proxy',
      status,
      headers: sanitizeHeaders(result.headers, redact),
      body: sized.body,
      bytes,
      truncated: result.truncated === true || sized.truncated,
      exchangeId,
      attempts,
      retries,
    });
  }

  function metrics() {
    return deepFreeze({
      schema: API_SKILL_STAFF_PROXY_METRICS_SCHEMA,
      ...counters,
      retryTokens: retry.budget.tokens,
      retryBudgetCapacity: retry.budget.capacity,
    });
  }

  return Object.freeze({
    open,
    submitCredential,
    call,
    audit: () => deepFreeze(structuredClone(auditLog)),
    auditJsonl: () => auditLog.map((entry) => JSON.stringify(entry)).join('\n'),
    credentialAudit: () => gate.audit(),
    metrics,
  });
}

/** Adapt a Staff Proxy to the `{ transport: 'staff-proxy', invoke }` client contract. */
export function createStaffProxyClient(proxy, options = {}) {
  if (!isObject(proxy) || typeof proxy.call !== 'function') {
    throw inputError('staff proxy client needs a proxy with call');
  }
  if (!isObject(options)) throw inputError('staff proxy client needs an options object');
  if (typeof options.sessionId !== 'string' || options.sessionId === '') {
    throw inputError('sessionId must be a non-empty string');
  }
  const tool = typeof options.tool === 'string' && options.tool !== '' ? options.tool : 'apiskill.eval';
  return Object.freeze({
    transport: 'staff-proxy',
    invoke: (request) => proxy.call({
      sessionId: options.sessionId,
      method: request.method,
      url: request.url,
      headers: {},
      body: request.body,
      tool,
    }),
  });
}
