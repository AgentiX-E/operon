// Egress policy: five ordered checks and four human verdicts.
//
//   1. parse URL + scheme        (never becomes a human question)
//   2. whitelist hit, unexpired  (a standing grant costs no attention)
//   3. allow-once hit            (a redirect chain costs one decision)
//   4. run already denied host   (a retry storm costs one decision)
//   5. ask a human; no channel refuses
//
// allow-once is bound to the method the human saw; deny is remembered for the
// run; allow-forever and allow-until are written through the single update().

import { SandboxError, SANDBOX_ERRORS } from './errors.mjs';

export const EGRESS_DECISIONS = Object.freeze(['allow-once', 'deny', 'allow-forever', 'allow-until']);

const bad = (code, message, details = {}) => new SandboxError(code, message, details);

export function normalizeHost(input) {
  if (typeof input !== 'string' || input.trim() === '') throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'host must be a non-empty string');
  const trimmed = input.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    if (!trimmed.endsWith(']')) throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, `invalid IPv6 host ${input}`);
    return trimmed;
  }
  // A linear scan, not a trailing-dot regex: the latter is polynomial on
  // hostile inputs with long runs of dots.
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 46) end -= 1;
  const bare = trimmed.slice(0, end);
  return bare.includes(':') ? `[${bare}]` : bare;
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  return a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
}

export function isPrivateHost(host) {
  const bare = host.replace(/^\[|\]$/g, '');
  if (bare === 'localhost' || bare === '::1') return true;
  if (isPrivateIpv4(bare)) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare);
  if (mapped) return isPrivateIpv4(mapped[1]);
  return /^f[cd][0-9a-f]{2}:/i.test(bare) || /^fe[89ab][0-9a-f]:/i.test(bare);
}

export function normalizeUrl(raw) {
  if (typeof raw !== 'string' || raw === '') throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'url must be a non-empty string');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, `invalid url ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_SCHEME, `scheme ${url.protocol} is not allowed`, { scheme: url.protocol });
  }
  const hostname = url.hostname;
  const host = hostname.startsWith('[') ? hostname.toLowerCase() : normalizeHost(hostname);
  const explicit = url.port === '' ? null : Number(url.port);
  const effectivePort = explicit ?? (url.protocol === 'https:' ? 443 : 80);
  return { host, port: explicit, effectivePort, explicitPort: explicit !== null, url: url.href };
}

export function createEgressRule(rule, nowMs) {
  if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress rule must be an object');
  }
  const host = normalizeHost(rule.host);
  const port = rule.port ?? null;
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress rule port must be 1..65535 or null');
  }
  const expiresAt = rule.expiresAt ?? null;
  if (expiresAt !== null) {
    const at = Date.parse(expiresAt);
    if (Number.isNaN(at)) throw bad(SANDBOX_ERRORS.EGRESS_BAD_DEADLINE, 'expiresAt must be an ISO time');
    if (at <= nowMs) throw bad(SANDBOX_ERRORS.EGRESS_BAD_DEADLINE, 'expiresAt must be in the future');
  }
  return Object.freeze({
    host,
    port,
    expiresAt,
    grantedBy: rule.grantedBy ?? 'human',
    note: rule.note ?? null,
  });
}

export function createEgressPolicy({ store, ask = null, now = () => Date.now() } = {}) {
  if (!store) throw new TypeError('egress policy requires a whitelist store');
  const allowOnce = new Map();
  const denied = new Map();

  const matchWhitelist = (state, target, nowMs) => state.entries.some((rule) => {
    if (rule.host !== target.host) return false;
    if (rule.port === null ? target.explicitPort : rule.port !== target.effectivePort) return false;
    return rule.expiresAt === null || Date.parse(rule.expiresAt) > nowMs;
  });

  function authorize({ runId, url, method = 'GET' } = {}) {
    if (typeof runId !== 'string' || runId === '') throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'runId is required');
    const target = normalizeUrl(url);
    const verb = typeof method === 'string' ? method.toUpperCase() : '';
    if (verb === '') throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'method is required');
    if (isPrivateHost(target.host)) {
      throw bad(SANDBOX_ERRORS.EGRESS_PRIVATE_ADDRESS, `${target.host} is a private address`, { host: target.host });
    }
    const nowMs = now();
    if (matchWhitelist(store.read(), target, nowMs)) {
      return { allowed: true, via: 'whitelist', host: target.host, port: target.effectivePort, method: verb };
    }
    const onceKey = `${runId}|${target.host}|${target.effectivePort}|${verb}`;
    if (allowOnce.has(onceKey)) {
      return { allowed: true, via: 'allow-once', host: target.host, port: target.effectivePort, method: verb };
    }
    const deniedHosts = denied.get(runId);
    if (deniedHosts !== undefined && deniedHosts.has(target.host)) {
      throw bad(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED, `${target.host} was denied for run ${runId}`, { host: target.host });
    }
    if (ask === null) {
      throw bad(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE, 'no human channel available for an egress decision', { host: target.host });
    }
    const decision = ask({ runId, host: target.host, port: target.effectivePort, method: verb, url: target.url });
    const kind = decision && decision.decision;
    if (!EGRESS_DECISIONS.includes(kind)) {
      throw bad(SANDBOX_ERRORS.EGRESS_BAD_DECISION, `unknown egress decision ${String(kind)}`);
    }
    if (kind === 'allow-once') {
      allowOnce.set(onceKey, true);
      return { allowed: true, via: 'ask', host: target.host, port: target.effectivePort, method: verb };
    }
    if (kind === 'deny') {
      const hosts = deniedHosts ?? new Set();
      hosts.add(target.host);
      denied.set(runId, hosts);
      throw bad(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED, `${target.host} was denied for run ${runId}`, { host: target.host });
    }
    let expiresAt = null;
    if (kind === 'allow-until') {
      if (typeof decision.deadline !== 'string') throw bad(SANDBOX_ERRORS.EGRESS_BAD_DEADLINE, 'allow-until requires a deadline');
      expiresAt = decision.deadline;
    }
    const rule = createEgressRule({
      host: target.host,
      port: target.port,
      expiresAt,
      grantedBy: 'human',
      note: decision.note ?? null,
    }, nowMs);
    store.update((draft) => ({ ...draft, entries: [...draft.entries, rule] }));
    return {
      allowed: true,
      via: kind === 'allow-until' ? 'allow-until' : 'allow-forever',
      host: target.host,
      port: target.effectivePort,
      method: verb,
    };
  }

  return {
    authorize,
    isAllowOnceActive: (key) => allowOnce.has(key),
    deniedHosts: (runId) => [...(denied.get(runId) ?? [])],
  };
}
