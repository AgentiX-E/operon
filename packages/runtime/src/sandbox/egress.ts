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
import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import {
  normalizeHost, normalizeWhitelistMethods,
  type EgressRule, type WhitelistState, type WhitelistStore,
} from './whitelist.js';
import {
  createPermitLedger, createPermitVerifier,
  type PermitDemand, type PermitLedger, type PermitVerifier,
} from './permit-receipt.js';
import type { PermitBudgetGate } from './permit-budget.js';
import { createDpopVerifier } from './dpop-proof.js';
import type { DpopNonceIssuer, DpopVerifier } from './dpop-proof.js';

export { normalizeHost };

export const EGRESS_DECISIONS = Object.freeze(['allow-once', 'deny', 'allow-forever', 'allow-until'] as const);

export type EgressDecisionKind = (typeof EGRESS_DECISIONS)[number];

export interface NormalizedUrl {
  host: string;
  port: number | null;
  effectivePort: number;
  explicitPort: boolean;
  url: string;
}

export interface EgressAuthorizeArgs {
  runId?: unknown;
  url?: unknown;
  method?: unknown;
  tenant?: unknown;
  argumentDigest?: unknown;
  permit?: unknown;
  proof?: unknown;
  operationKey?: unknown;
  dpop?: unknown;
  accessToken?: unknown;
}

export interface EgressAuthorizeResult {
  allowed: boolean;
  via: string;
  host: string;
  port: number;
  method: string;
  rule?: { expiresAt: string | null; grantedBy: string };
}

export interface EgressPolicy {
  authorize(args?: EgressAuthorizeArgs): EgressAuthorizeResult;
  isAllowOnceActive(key: string): boolean;
  deniedHosts(runId: string, tenant?: string | null): string[];
}

export type EgressAsk = (request: Record<string, unknown>) => unknown;

export interface EgressPermitBudgetOptions {
  gate: PermitBudgetGate;
  capabilityId: string;
  amount: number;
}

export interface EgressPermitDpopOptions {
  senderKeys: Record<string, string>;
  nonces?: DpopNonceIssuer;
  maxAgeMs?: number;
  maxReplayEntries?: number;
}

export interface EgressPermitsOptions {
  trustedKeys?: Record<string, string>;
  holderKeys?: Record<string, string>;
  requireHolderProof?: boolean;
  proofMaxAgeMs?: number;
  maxDepth?: number;
  ledger?: PermitLedger;
  maxEntries?: number;
  budget?: EgressPermitBudgetOptions;
  dpop?: EgressPermitDpopOptions;
}

export interface EgressPolicyOptions {
  store?: WhitelistStore;
  ask?: EgressAsk | null;
  now?: () => number;
  epoch?: string | (() => string);
  permits?: EgressPermitsOptions;
}

const bad = (code: string, message: string, details: Record<string, unknown> = {}): SandboxError => (
  new SandboxError(code, message, details)
);

// Special-use IPv4 ranges that must never be reachable from a tool call.
const V4_BLOCKS: ReadonlyArray<readonly [string, number]> = Object.freeze([
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]);

const v4ToInt = (ip: string): number => ip.split('.').reduce((acc, part) => (((acc << 8) >>> 0) + Number(part)) >>> 0, 0);

/** True for any address that must not be dialled; non-IP input fails closed. */
export function isPrivateAddress(ip: unknown): boolean {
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

export function isPrivateHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '');
  if (bare === 'localhost') return true;
  if (isIP(bare) === 0) return false;
  return isPrivateAddress(bare);
}

export function normalizeUrl(raw: unknown): NormalizedUrl {
  if (typeof raw !== 'string' || raw === '') throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'url must be a non-empty string');
  let url: URL;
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

export function createEgressRule(rule: unknown, nowMs: number): Readonly<EgressRule> {
  if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress rule must be an object');
  }
  const record = rule as Record<string, unknown>;
  const host = normalizeHost(record.host);
  const port = (record.port as number | null | undefined) ?? null;
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress rule port must be 1..65535 or null');
  }
  const expiresAt = (record.expiresAt as string | null | undefined) ?? null;
  if (expiresAt !== null) {
    const at = Date.parse(expiresAt);
    if (Number.isNaN(at)) throw bad(SANDBOX_ERRORS.EGRESS_BAD_DEADLINE, 'expiresAt must be an ISO time');
    if (at <= nowMs) throw bad(SANDBOX_ERRORS.EGRESS_BAD_DEADLINE, 'expiresAt must be in the future');
  }
  const methods = normalizeWhitelistMethods(record.methods);
  let tenant: string | null = null;
  if (record.tenant !== undefined && record.tenant !== null) {
    if (typeof record.tenant !== 'string' || record.tenant.trim() === '') {
      throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress rule tenant must be a non-empty string');
    }
    tenant = record.tenant.trim();
  }
  const entry: EgressRule = {
    host,
    port,
    expiresAt,
    grantedBy: (record.grantedBy as string | undefined) ?? 'human',
    note: (record.note as string | null | undefined) ?? null,
  };
  if (tenant !== null) entry.tenant = tenant;
  return Object.freeze(methods === null ? entry : { ...entry, methods });
}

export function createEgressPolicy({
  store, ask = null, now = () => Date.now(), epoch, permits,
}: EgressPolicyOptions = {}): EgressPolicy {
  if (!store) throw new TypeError('egress policy requires a whitelist store');
  if (epoch !== undefined && typeof epoch !== 'string' && typeof epoch !== 'function') {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress policy epoch must be a string or function');
  }
  if (typeof epoch === 'string' && epoch.trim() === '') {
    throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress policy epoch must be a non-empty string');
  }
  const whitelist = store;
  type PermitsRuntime =
    | { readonly kind: 'ledger'; readonly verifier: PermitVerifier; readonly ledger: PermitLedger }
    | { readonly kind: 'budget'; readonly gate: PermitBudgetGate; readonly capabilityId: string; readonly amount: number };
  let permitsRuntime: PermitsRuntime | null = null;
  if (permits !== undefined) {
    if (permits === null || typeof permits !== 'object' || Array.isArray(permits)) {
      throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress permits options must be an object');
    }
    if (permits.budget !== undefined) {
      if (permits.trustedKeys !== undefined || permits.holderKeys !== undefined
        || permits.requireHolderProof !== undefined || permits.proofMaxAgeMs !== undefined
        || permits.maxDepth !== undefined || permits.ledger !== undefined || permits.maxEntries !== undefined) {
        throw bad(
          SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
          'egress permit budget cannot be combined with a standalone permit verifier or ledger',
        );
      }
      const budget: unknown = permits.budget;
      if (budget === null || typeof budget !== 'object' || Array.isArray(budget)) {
        throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress permit budget must be an object');
      }
      const budgetRecord = budget as Record<string, unknown>;
      const gate = budgetRecord.gate;
      if (gate === null || typeof gate !== 'object'
        || typeof (gate as { charge?: unknown }).charge !== 'function') {
        throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress permit budget gate must expose charge');
      }
      const capabilityId = budgetRecord.capabilityId;
      if (typeof capabilityId !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(capabilityId)) {
        throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress permit budget capabilityId must be a valid identifier');
      }
      const amount = budgetRecord.amount;
      if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1) {
        throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress permit budget amount must be a positive safe integer');
      }
      permitsRuntime = { kind: 'budget', gate: gate as PermitBudgetGate, capabilityId, amount };
    } else {
      const verifier = createPermitVerifier({
        trustedKeys: permits.trustedKeys as Record<string, string>,
        now,
        ...(permits.holderKeys === undefined ? {} : { holderKeys: permits.holderKeys }),
        ...(permits.requireHolderProof === undefined ? {} : { requireHolderProof: permits.requireHolderProof }),
        ...(permits.proofMaxAgeMs === undefined ? {} : { proofMaxAgeMs: permits.proofMaxAgeMs }),
        ...(permits.maxDepth === undefined ? {} : { maxDepth: permits.maxDepth }),
      });
      let ledger: PermitLedger;
      if (permits.ledger === undefined) {
        ledger = createPermitLedger({
          now,
          ...(permits.maxEntries === undefined ? {} : { maxEntries: permits.maxEntries }),
        });
      } else if (permits.ledger === null || typeof permits.ledger !== 'object'
        || typeof permits.ledger.consume !== 'function') {
        throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress permits ledger must expose consume');
      } else {
        ledger = permits.ledger;
      }
      permitsRuntime = { kind: 'ledger', verifier, ledger };
    }
  }
  let dpopVerifier: DpopVerifier | null = null;
  if (permits !== undefined && permits.dpop !== undefined) {
    const rawDpop: unknown = permits.dpop;
    if (rawDpop === null || typeof rawDpop !== 'object' || Array.isArray(rawDpop)) {
      throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress permits dpop must be an object');
    }
    const dpopRecord = rawDpop as Record<string, unknown>;
    if (dpopRecord.senderKeys === undefined) {
      throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress permits dpop requires senderKeys');
    }
    if (permitsRuntime !== null && permitsRuntime.kind === 'budget'
      && typeof (permitsRuntime.gate as { verify?: unknown }).verify !== 'function') {
      throw bad(
        SANDBOX_ERRORS.EGRESS_BAD_REQUEST,
        'egress permit budget gate must expose verify for dpop sender constraints',
      );
    }
    dpopVerifier = createDpopVerifier({
      senderKeys: dpopRecord.senderKeys as Record<string, string>,
      ...(dpopRecord.nonces === undefined ? {} : { nonces: dpopRecord.nonces as DpopNonceIssuer }),
      ...(dpopRecord.maxAgeMs === undefined ? {} : { maxAgeMs: dpopRecord.maxAgeMs as number }),
      ...(dpopRecord.maxReplayEntries === undefined
        ? {} : { maxReplayEntries: dpopRecord.maxReplayEntries as number }),
      now,
    });
  }
  const allowOnce = new Map<string, boolean>();
  const denied = new Map<string, Set<string>>();

  const resolveEpoch = (): string | undefined => {
    if (epoch === undefined) return undefined;
    if (typeof epoch === 'string') return epoch;
    const value = (epoch as () => unknown)();
    if (typeof value !== 'string' || value.trim() === '') {
      throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress policy epoch function must return a non-empty string');
    }
    return value;
  };

  const matchesRule = (
    rule: Record<string, unknown>,
    target: NormalizedUrl & { tenant: string | null },
    verb: string,
    nowMs: number,
    digest: string | null,
    currentEpoch: string | undefined,
  ): boolean => {
    if (rule.host !== target.host) return false;
    if (rule.port === null ? target.explicitPort : rule.port !== target.effectivePort) return false;
    const ruleTenant = typeof rule.tenant === 'string' && rule.tenant.trim() !== '' ? rule.tenant.trim() : null;
    if (rule.tenant !== undefined && rule.tenant !== null && ruleTenant === null) return false;
    if (ruleTenant !== null && ruleTenant !== target.tenant) return false;
    // An entry stamped with an epoch only matches the policy's current epoch;
    // rotating the epoch revokes every permit stamped with an older value.
    if (rule.epoch !== undefined && rule.epoch !== currentEpoch) return false;
    // `singleUse: true` consumes the listed digest on first admission and can
    // only be combined with an explicit `argumentDigests` permit list.
    if (rule.singleUse !== undefined && typeof rule.singleUse !== 'boolean') return false;
    if (rule.singleUse === true && !Array.isArray(rule.argumentDigests)) return false;
    // An entry that declares `argumentDigests` is a per-call permit: it only
    // matches a call whose digest is listed. Entries without it keep the
    // origin-scoped meaning.
    if (rule.argumentDigests !== undefined) {
      if (digest === null || !Array.isArray(rule.argumentDigests)
        || !(rule.argumentDigests as unknown[]).includes(digest)) return false;
    }
    // A method-scoped grant covers exactly the methods it names; an entry
    // without `methods` keeps the host-wide meaning.
    if (Array.isArray(rule.methods) && rule.methods.length > 0 && !(rule.methods as unknown[]).includes(verb)) return false;
    return rule.expiresAt === null || Date.parse(rule.expiresAt as string) > nowMs;
  };

  const matchWhitelist = (
    state: WhitelistState,
    target: NormalizedUrl & { tenant: string | null },
    verb: string,
    nowMs: number,
    argumentDigest: unknown,
    currentEpoch: string | undefined,
  ): Record<string, unknown> | undefined => {
    const digest = typeof argumentDigest === 'string' && argumentDigest !== '' ? argumentDigest : null;
    const entries = state.entries as unknown[];
    const match = entries.find((raw) => raw !== null && typeof raw === 'object'
      && matchesRule(raw as Record<string, unknown>, target, verb, nowMs, digest, currentEpoch));
    return match as Record<string, unknown> | undefined;
  };

  const consumeSingleUsePermit = (
    target: NormalizedUrl & { tenant: string | null },
    verb: string,
    nowMs: number,
    digest: string,
    currentEpoch: string | undefined,
  ): boolean => {
    let consumed = false;
    whitelist.update((draft) => {
      const entries = draft.entries as unknown[];
      const index = entries.findIndex((raw) => raw !== null && typeof raw === 'object'
        && (raw as Record<string, unknown>).singleUse === true
        && matchesRule(raw as Record<string, unknown>, target, verb, nowMs, digest, currentEpoch));
      if (index === -1) return draft;
      consumed = true;
      const entry = entries[index] as Record<string, unknown>;
      const remaining = (entry.argumentDigests as unknown[]).filter((value) => value !== digest);
      const nextEntries = [...entries];
      if (remaining.length === 0) nextEntries.splice(index, 1);
      else nextEntries[index] = { ...entry, argumentDigests: remaining };
      return { ...draft, entries: nextEntries };
    });
    return consumed;
  };

  function authorize(args: EgressAuthorizeArgs = {}): EgressAuthorizeResult {
    const {
      runId, url, method = 'GET', tenant, argumentDigest, permit, proof, operationKey, dpop, accessToken,
    } = args;
    if (typeof runId !== 'string' || runId === '') throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'runId is required');
    let tenantKey: string | null = null;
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
    const currentEpoch = resolveEpoch();
    const digest = typeof argumentDigest === 'string' && argumentDigest !== '' ? argumentDigest : null;
    const wantsDpop = dpop !== undefined || accessToken !== undefined;
    if (dpopVerifier === null && wantsDpop) {
      throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress policy has no dpop sender constraint configured');
    }
    if (permit === undefined && wantsDpop) {
      throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress dpop proof requires a permit');
    }
    const verifyDpop = (holder: string): void => {
      if (dpopVerifier === null) return;
      dpopVerifier.verify(dpop, {
        holder,
        method: verb,
        url: target.url,
        ...(accessToken === undefined ? {} : { accessToken: accessToken as string }),
      });
    };
    if (permit !== undefined) {
      if (permitsRuntime === null) {
        throw bad(SANDBOX_ERRORS.EGRESS_BAD_REQUEST, 'egress policy has no permit verifier configured');
      }
      const demand = {
        host: target.host, port: target.effectivePort, method: verb, argumentDigest: digest ?? '',
        ...(operationKey === undefined ? {} : { operationKey }),
      } as unknown as PermitDemand;
      if (permitsRuntime.kind === 'ledger') {
        const verified = permitsRuntime.verifier.verify(permit, demand, currentEpoch, proof);
        verifyDpop(verified.leaf.holder);
        permitsRuntime.ledger.consume(verified);
        return {
          allowed: true,
          via: 'permit',
          host: target.host,
          port: target.effectivePort,
          method: verb,
          rule: { expiresAt: verified.leaf.expiresAt, grantedBy: `permit:${verified.leaf.issuer}` },
        };
      }
      const chargeInput = {
        chain: permit,
        demand,
        ...(currentEpoch === undefined ? {} : { epoch: currentEpoch }),
        ...(proof === undefined ? {} : { proof }),
        capabilityId: permitsRuntime.capabilityId,
        amount: permitsRuntime.amount,
      };
      if (dpopVerifier !== null) {
        const verified = permitsRuntime.gate.verify(chargeInput);
        verifyDpop(verified.leaf.holder);
      }
      const charged = permitsRuntime.gate.charge(chargeInput);
      return {
        allowed: true,
        via: 'permit',
        host: target.host,
        port: target.effectivePort,
        method: verb,
        rule: { expiresAt: charged.permit.expiresAt, grantedBy: `permit:${charged.permit.issuer}` },
      };
    }
    let matched = matchWhitelist(whitelist.read(), target, verb, nowMs, digest, currentEpoch);
    if (matched !== undefined && matched.singleUse === true) {
      if (consumeSingleUsePermit(target, verb, nowMs, digest as string, currentEpoch)) {
        matched = matched;
      } else {
        matched = undefined;
      }
    }
    if (matched !== undefined) {
      return {
        allowed: true,
        via: 'whitelist',
        host: target.host,
        port: target.effectivePort,
        method: verb,
        rule: {
          expiresAt: (matched.expiresAt as string | null | undefined) ?? null,
          grantedBy: (matched.grantedBy as string | undefined) ?? 'human',
        },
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
    const request: Record<string, unknown> = { runId, host: target.host, port: target.effectivePort, method: verb, url: target.url };
    if (tenantKey !== null) request.tenant = tenantKey;
    const decision = ask(request) as Record<string, unknown> | null | undefined;
    const kind = decision && decision.decision;
    if (!(EGRESS_DECISIONS as readonly unknown[]).includes(kind)) {
      throw bad(SANDBOX_ERRORS.EGRESS_BAD_DECISION, `unknown egress decision ${String(kind)}`);
    }
    if (kind === 'allow-once') {
      allowOnce.set(onceKey, true);
      return { allowed: true, via: 'ask', host: target.host, port: target.effectivePort, method: verb };
    }
    if (kind === 'deny') {
      const hosts = deniedHosts ?? new Set<string>();
      hosts.add(target.host);
      denied.set(scope, hosts);
      throw bad(SANDBOX_ERRORS.EGRESS_NOT_WHITELISTED, `${target.host} was denied for run ${runId}`, { host: target.host });
    }
    const chosen = decision as Record<string, unknown>;
    let expiresAt: string | null = null;
    if (kind === 'allow-until') {
      if (typeof chosen.deadline !== 'string') throw bad(SANDBOX_ERRORS.EGRESS_BAD_DEADLINE, 'allow-until requires a deadline');
      expiresAt = chosen.deadline;
    }
    const ruleInput: Record<string, unknown> = {
      host: target.host,
      port: target.port,
      expiresAt,
      grantedBy: 'human',
      note: chosen.note ?? null,
    };
    if (tenantKey !== null) ruleInput.tenant = tenantKey;
    const rule = createEgressRule(ruleInput, nowMs);
    whitelist.update((draft) => ({ ...draft, entries: [...draft.entries, rule] }));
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
