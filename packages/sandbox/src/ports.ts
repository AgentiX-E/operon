// Sandbox cluster port group: the `sandbox.*` operations the cluster route
// table names, backed by the gateway, the isolation-tier admission rules and
// the optional host-injected ports (materializer, artifact store, egress
// policy, approval authority).
//
// Cluster routes look handlers up by `sandbox.<operation>` in the injected
// `ports` object, so the assembly root composes this group into the cluster.
// The handlers return plain JSON values; refusals are thrown SandboxError
// instances whose codes the cluster transport maps to HTTP statuses.
//
// Run facts are recorded under their `opId` in a bounded in-process ledger so
// `runStatus` and `replay` answer from the committed record and replay never
// re-executes a provider. The ledger carries an append-only audit chain that
// `audit` projects and `stream` serves as SSE frames.

import { SandboxError, SANDBOX_ERRORS } from './errors.js';
import { runResultToJson } from './gateway.js';
import type { SandboxGateway } from './gateway.js';
import type { ProviderRegistry } from './registry.js';
import { validateRunRequest } from './request.js';
import { hash } from './hash.js';
import type { ApprovalAuthority } from './approval.js';
import type { EgressAuthorizeArgs } from './egress.js';
import {
  ISOLATION_TIERS, TIERS, resolveIsolationAdmission,
} from './tiers.js';
import type { IsolationAdmissionResult } from './tiers.js';

export interface SandboxPortContext {
  readonly body?: unknown;
  readonly params?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
}

export interface SandboxEgressPort {
  authorize(args?: EgressAuthorizeArgs): unknown;
}

export interface SandboxArtifactStore {
  get(digest: string): unknown;
}

export interface SandboxPortGroupOptions {
  readonly gateway: SandboxGateway;
  readonly registry?: ProviderRegistry | undefined;
  readonly declaredTier?: string;
  readonly available?: readonly string[];
  readonly profile?: 'production' | 'development';
  readonly materialize?: ((digest: string) => unknown) | undefined;
  readonly artifacts?: SandboxArtifactStore | undefined;
  readonly egress?: SandboxEgressPort | undefined;
  readonly approvals?: ApprovalAuthority | undefined;
  readonly claimDir?: string | undefined;
  readonly auditLimit?: number | undefined;
}

export interface SandboxPortGroup {
  health(): Record<string, unknown>;
  capabilities(): Record<string, unknown>;
  providers(): Record<string, unknown>;
  resolve(context: SandboxPortContext): Record<string, unknown>;
  run(context: SandboxPortContext): Promise<Record<string, unknown>>;
  hostedRun(context: SandboxPortContext): Promise<Record<string, unknown>>;
  runStatus(context: SandboxPortContext): Record<string, unknown>;
  replay(context: SandboxPortContext): Record<string, unknown>;
  materialize(context: SandboxPortContext): Record<string, unknown>;
  artifact(context: SandboxPortContext): Record<string, unknown>;
  egressCheck(context: SandboxPortContext): Record<string, unknown>;
  approve(context: SandboxPortContext): Record<string, unknown>;
  audit(context: SandboxPortContext): Record<string, unknown>;
  stream(context: SandboxPortContext): Record<string, unknown>;
}

export interface SandboxAuditEntry {
  readonly seq: number;
  readonly op: string;
  readonly opId: string | null;
  readonly digest: string;
}

const MAX_RECORDED_RUNS = 1024;
const DEFAULT_AUDIT_LIMIT = 1024;
const MAX_AUDIT_LIMIT = 4096;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const invalidRequest = (message: string, details: Record<string, unknown> = {}): SandboxError =>
  new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, message, details);

const admissionView = (admission: IsolationAdmissionResult): Record<string, unknown> => ({
  declaredTier: admission.declaredTier,
  effectiveTier: admission.effectiveTier,
  degraded: admission.degraded,
  profile: admission.profile,
  isolationTier: admission.isolationTier,
  providerTier: admission.providerTier,
});

function requirePathParam(context: SandboxPortContext, key: string): string {
  const value = context.params === undefined ? undefined : context.params[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidRequest(`${key} path parameter is required`, { param: key });
  }
  return value;
}

function requireBodyObject(context: SandboxPortContext): Record<string, unknown> {
  if (!isObject(context.body)) throw invalidRequest('request body must be an object');
  return context.body;
}

function requireClosedBody(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw invalidRequest(`unknown sandbox field ${key}`, { field: key });
  }
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidRequest(`${field} must be a non-empty string`, { field });
  }
  return value;
}

export function createSandboxPortGroup(options: SandboxPortGroupOptions): SandboxPortGroup {
  if (!isObject(options)) throw new TypeError('sandbox port group options must be an object');
  const {
    gateway, registry, declaredTier = 'S3', available = ['J+D'], profile = 'production',
    materialize, artifacts, egress, approvals, claimDir, auditLimit: rawAuditLimit,
  } = options;
  if (!isObject(gateway) || typeof gateway.run !== 'function') {
    throw new TypeError('sandbox port group requires a gateway with run()');
  }
  if (materialize !== undefined && typeof materialize !== 'function') {
    throw new TypeError('sandbox port group materialize must be a function');
  }
  if (artifacts !== undefined && (!isObject(artifacts) || typeof artifacts.get !== 'function')) {
    throw new TypeError('sandbox port group artifacts must expose get()');
  }
  if (egress !== undefined && (!isObject(egress) || typeof egress.authorize !== 'function')) {
    throw new TypeError('sandbox port group egress must expose authorize()');
  }
  if (approvals !== undefined && (!isObject(approvals) || typeof approvals.redeem !== 'function')) {
    throw new TypeError('sandbox port group approvals must expose redeem()');
  }
  if ((approvals === undefined) !== (claimDir === undefined)) {
    throw new TypeError('sandbox port group approvals and claimDir must be provided together');
  }
  if (claimDir !== undefined && (typeof claimDir !== 'string' || claimDir.trim() === '')) {
    throw new TypeError('sandbox port group claimDir must be a non-empty string');
  }
  const auditLimit = rawAuditLimit ?? DEFAULT_AUDIT_LIMIT;
  if (!Number.isInteger(auditLimit) || auditLimit < 1 || auditLimit > MAX_AUDIT_LIMIT) {
    throw new TypeError(`sandbox port group auditLimit must be an integer between 1 and ${MAX_AUDIT_LIMIT}`);
  }
  const tiers = [...TIERS];
  const isolationTiers = [...ISOLATION_TIERS];
  // Admission is resolved once at composition time: a group whose declared
  // tier cannot be honoured is a wiring error, not a per-request refusal.
  const admission = resolveIsolationAdmission({ declared: declaredTier, available: [...available], profile });
  const providerList = (): string[] => (registry === undefined ? [] : registry.list());

  const runs = new Map<string, Readonly<Record<string, unknown>>>();
  const auditEntries: SandboxAuditEntry[] = [];
  let auditSeq = 0;

  const appendAudit = (op: string, opId: string | null, value: unknown): void => {
    auditSeq += 1;
    auditEntries.push(Object.freeze({ seq: auditSeq, op, opId, digest: hash(value) }));
    if (auditEntries.length > auditLimit) auditEntries.shift();
  };

  const recordRun = (opId: string, json: Record<string, unknown>): void => {
    runs.set(opId, Object.freeze({ state: 'completed', result: json }));
    if (runs.size > MAX_RECORDED_RUNS) {
      const oldest = runs.keys().next().value as string;
      runs.delete(oldest);
    }
    appendAudit('sandbox.run', opId, json);
  };

  const runWithBody = async (body: unknown): Promise<{ json: Record<string, unknown>; opId: string }> => {
    const request = validateRunRequest(body);
    const json = runResultToJson(await gateway.run(request));
    return { json, opId: request.opId as string };
  };

  const lookupRun = (opId: string): Readonly<Record<string, unknown>> => {
    const record = runs.get(opId);
    if (record === undefined) {
      throw new SandboxError(SANDBOX_ERRORS.RUN_UNKNOWN, `no recorded sandbox run ${opId}`, { opId });
    }
    return record;
  };

  return {
    health: () => ({ ok: true, status: 'ok', tiers, isolationTiers }),
    capabilities: () => ({
      ...admissionView(admission),
      tiers,
      isolationTiers,
      providers: providerList(),
    }),
    providers: () => ({ providers: providerList() }),
    resolve: (context) => {
      const body = context.body;
      if (!isObject(body) || typeof body.isolationTier !== 'string' || body.isolationTier.length === 0) {
        throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, 'resolve needs an isolationTier string');
      }
      try {
        return admissionView(resolveIsolationAdmission({
          declared: body.isolationTier, available: [...available], profile,
        }));
      } catch (error) {
        // An unknown tier is a caller mistake on the wire, not an internal
        // fault: translate the RangeError into the request refusal the
        // transport already knows how to render.
        if (error instanceof RangeError) {
          throw new SandboxError(SANDBOX_ERRORS.REQUEST_INVALID, error.message);
        }
        throw error;
      }
    },
    run: async (context) => {
      const { json, opId } = await runWithBody(context.body);
      recordRun(opId, json);
      return json;
    },
    hostedRun: async (context) => {
      const request = validateRunRequest(context.body);
      // A hosted command is the S0 position: it runs on the host runtime with
      // no network capability, so a caller cannot widen it by asking for one.
      if (request.runtime !== 'host' || request.network !== 'none') {
        throw new SandboxError(
          SANDBOX_ERRORS.HOSTED_FORBIDDEN,
          'hosted run must use the host runtime with no network',
          { runtime: request.runtime, network: request.network },
        );
      }
      const json = runResultToJson(await gateway.run(request));
      recordRun(request.opId as string, json);
      return json;
    },
    runStatus: (context) => {
      const opId = requirePathParam(context, 'opId');
      return { opId, ...lookupRun(opId) };
    },
    replay: (context) => {
      const body = requireBodyObject(context);
      requireClosedBody(body, ['opId']);
      const opId = requireNonEmptyString(body.opId, 'opId');
      const record = lookupRun(opId);
      appendAudit('sandbox.replay', opId, record);
      return { opId, replayed: true, state: record.state, result: record.result };
    },
    materialize: (context) => {
      if (materialize === undefined) {
        throw new SandboxError(SANDBOX_ERRORS.MATERIALIZER_UNWIRED, 'no package materializer is wired');
      }
      const body = requireBodyObject(context);
      requireClosedBody(body, ['digest']);
      const digest = requireNonEmptyString(body.digest, 'digest');
      const result = materialize(digest) ?? null;
      appendAudit('sandbox.materialize', digest, result);
      return { materialized: true, digest, result };
    },
    artifact: (context) => {
      if (artifacts === undefined) {
        throw new SandboxError(SANDBOX_ERRORS.ARTIFACT_STORE_UNWIRED, 'no artifact store is wired');
      }
      const digest = requirePathParam(context, 'digest');
      const value = artifacts.get(digest);
      if (value === undefined || value === null) {
        throw new SandboxError(SANDBOX_ERRORS.ARTIFACT_UNKNOWN, `unknown artifact ${digest}`, { digest });
      }
      return { digest, artifact: value };
    },
    egressCheck: (context) => {
      if (egress === undefined) {
        throw new SandboxError(SANDBOX_ERRORS.EGRESS_UNWIRED, 'no egress policy is wired');
      }
      const body = requireBodyObject(context);
      requireClosedBody(body, ['runId', 'url', 'method', 'tenant']);
      const runId = requireNonEmptyString(body.runId, 'runId');
      const url = requireNonEmptyString(body.url, 'url');
      const args: Record<string, unknown> = { runId, url };
      if (body.method !== undefined) args.method = body.method;
      if (body.tenant !== undefined) args.tenant = body.tenant;
      return { decision: egress.authorize(args as EgressAuthorizeArgs) };
    },
    approve: (context) => {
      if (approvals === undefined) {
        throw new SandboxError(SANDBOX_ERRORS.APPROVAL_UNWIRED, 'no approval authority is wired');
      }
      const interruptId = requirePathParam(context, 'interruptId');
      const body = requireBodyObject(context);
      requireClosedBody(body, ['token', 'commandDigest', 'nowTick']);
      if (!isObject(body.token)) throw invalidRequest('approval token must be an object', { field: 'token' });
      const commandDigest = requireNonEmptyString(body.commandDigest, 'commandDigest');
      const nowTick = body.nowTick;
      if (typeof nowTick !== 'number' || !Number.isInteger(nowTick) || nowTick < 0) {
        throw invalidRequest('nowTick must be a non-negative integer', { field: 'nowTick' });
      }
      const receipt = approvals.redeem({
        token: body.token, commandDigest, nowTick, claimDir: claimDir as string,
      });
      if (receipt.interruptId !== interruptId) {
        throw new SandboxError(
          SANDBOX_ERRORS.APPROVAL_MISMATCH,
          'approval token is bound to a different interrupt',
          { interruptId },
        );
      }
      appendAudit('sandbox.approve', interruptId, receipt);
      return { ...receipt };
    },
    audit: (context) => {
      const rawSince = context.query === undefined ? undefined : context.query.since;
      if (rawSince === undefined) return { head: auditSeq, entries: [...auditEntries] };
      if (!/^\d+$/.test(rawSince)) throw invalidRequest('since must be a non-negative integer', { field: 'since' });
      const since = Number(rawSince);
      return { head: auditSeq, entries: auditEntries.filter((entry) => entry.seq > since) };
    },
    stream: () => ({
      sse: auditEntries.map((entry) => ({
        seq: entry.seq,
        type: 'sandbox.audit',
        data: { ...entry, head: auditSeq },
      })),
    }),
  };
}
