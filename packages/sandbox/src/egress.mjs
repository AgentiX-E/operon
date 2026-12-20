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

import { isIP } from 'node:net';
import { SandboxError, SANDBOX_ERRORS } from './errors.mjs';
import { normalizeHost, normalizeWhitelistMethods, normalizeWhitelistTenant } from './whitelist.mjs';

export { normalizeHost };

export const EGRESS_DECISIONS = Object.freeze(['allow-once', 'deny', 'allow-forever', 'allow-until']);

const bad = (code, message, details = {}) => new SandboxError(code, message, details);

// Special-use IPv4 ranges that must never be reachable from a tool call.
const V4_BLOCKS = Object.freeze([
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]);

const v4ToInt = (ip) => ip.split('.').reduce((acc, part) => (((acc << 8) >>> 0) + Number(part)) >>> 0, 0);

/** True for any address that must not be dialled; non-IP input fails closed. */
export function isPrivateAddress(ip) {
  if (typeof ip !== 'string') return true;
  const family = isIP(ip);
  if (family === 4) {
    const value = v4ToInt(ip);
    return V4_BLOCKS.some(([base, bits]) => {
      const mask = (0xffffffff << (32 - bits)) >>> 0;
      return ((value & mask) >>> 0) === ((v4ToInt(base) & mask) >>> 0);
    });
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(lower) || /^fe[89ab][0-9a-f]:/.test(lower)) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateAddress(mapped[1]);
    return false;
  }
  return true;
}

export function isPrivateHost(host) {
  const bare = host.replace(/^\[|\]$/g, '');
  if (bare === 'localhost') return true;
  if (isIP(bare) === 0) return false;
  return isPrivateAddress(bare);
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
  const methods = normalizeWhitelistMethods(rule.methods);
  let tenant = null;
  if (rule.tenant !== undefined && rule.tenant !== null) {
    if (typeof rule.tenant !== 'string' || rule.tenant.trim() === '') {
      throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress rule tenant must be a non-empty string');
    }
    tenant = rule.tenant.trim();
  }
  const entry = {
    host,
    port,
    expiresAt,
    grantedBy: rule.grantedBy ?? 'human',
    note: rule.note ?? null,
  };
  if (tenant !== null) entry.tenant = tenant;
  return Object.freeze(methods === null ? entry : { ...entry, methods });
}

export function createEgressPolicy({ store, ask = null, now = () => Date.now() } = {}) {
  if (!store) throw new TypeError('egress policy requires a whitelist store');
  const allowOnce = new Map();
  const denied = new Map();

  const matchWhitelist = (state, target, verb, nowMs) => state.entries.find((rule) => {
    if (rule === null || typeof rule !== 'object') return false;
    if (rule.host !== target.host) return false;
    if (rule.port === null ? target.explicitPort : rule.port !== target.effectivePort) return false;
    const ruleTenant = typeof rule.tenant === 'string' && rule.tenant.trim() !== '' ? rule.tenant.trim() : null;
    if (rule.tenant !== undefined && rule.tenant !== null && ruleTenant === null) return false;
    if (ruleTenant !== null && ruleTenant !== target.tenant) return false;
    // A method-scoped grant covers exactly the methods it names; an entry
    // without `methods` keeps the host-wide meaning.
    if (Array.isArray(rule.methods) && rule.methods.length > 0 && !rule.methods.includes(verb)) return false;
    return rule.expiresAt === null || Date.parse(rule.expiresAt) > nowMs;
  });

  function authorize({ runId, url, method = 'GET', tenant } = {}) {
    if (typeof runId !== 'string' || runId === '') throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'runId is required');
    let tenantKey = null;
    if (tenant !== undefined && tenant !== null) {
      if (typeof tenant !== 'string' || tenant.trim() === '') {
        throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'tenant must be a non-empty string');
      }
      tenantKey = tenant.trim();
    }
    const target = { ...normalizeUrl(url), tenant: tenantKey };
    const verb = typeof method === 'string' ? method.toUpperCase() : '';
    if (verb === '') throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'method is required');
    if (isPrivateHost(target.host)) {
      throw bad(SANDBOX_ERRORS.EGRESS_PRIVATE_ADDRESS, `${target.host} is a private address`, { host: target.host });
    }
    const nowMs = now();
    const matched = matchWhitelist(store.read(), target, verb, nowMs);
    if (matched !== undefined) {
      return {
        allowed: true,
        via: 'whitelist',
        host: target.host,
        port: target.effectivePort,
        method: verb,
        rule: { expiresAt: matched.expiresAt ?? null, grantedBy: matched.grantedBy ?? 'human' },
      };
    }
    const scope = tenantKey === null ? runId : `${runId}|${tenantKey}`;
    const onceKey = `${scope}|${target.host}|${target.effectivePort}|${verb}`;
    if (allowOnce.has(onceKey)) {
      return { allowed: true, via: 'allow-once', host: target.host, port: target.effectivePort, method: verb };
    }
    const deniedHosts = denied.get(scope);
    if (deniedHosts !== undefined && deniedHosts.has(target.host)) {
      throw bad(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED, `${target.host} was denied for run ${runId}`, { host: target.host });
    }
    if (ask === null) {
      throw bad(SANDBOX_ERRORS.EGRESS_ASK_UNAVAILABLE, 'no human channel available for an egress decision', { host: target.host });
    }
    const request = { runId, host: target.host, port: target.effectivePort, method: verb, url: target.url };
    if (tenantKey !== null) request.tenant = tenantKey;
    const decision = ask(request);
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
      denied.set(scope, hosts);
      throw bad(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED, `${target.host} was denied for run ${runId}`, { host: target.host });
    }
    let expiresAt = null;
    if (kind === 'allow-until') {
      if (typeof decision.deadline !== 'string') throw bad(SANDBOX_ERRORS.EGRESS_BAD_DEADLINE, 'allow-until requires a deadline');
      expiresAt = decision.deadline;
    }
    const ruleInput = {
      host: target.host,
      port: target.port,
      expiresAt,
      grantedBy: 'human',
      note: decision.note ?? null,
    };
    if (tenantKey !== null) ruleInput.tenant = tenantKey;
    const rule = createEgressRule(ruleInput, nowMs);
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
    deniedHosts: (runId, tenant) => {
      const key = tenant === undefined || tenant === null || tenant === '' ? runId : `${runId}|${tenant}`;
      return [...(denied.get(key) ?? [])];
    },
  };
}
