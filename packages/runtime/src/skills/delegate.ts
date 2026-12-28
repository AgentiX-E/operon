// Host-neutral skill delegate executor.
//
// A browser host proposes server-authoritative effects, and the server host
// executes them behind an injected delegate port. This module turns that port
// into a closed allow-list of registered skills: a delegated `tool` effect is
// accepted only when its identifier matches one registered entry, the optional
// host authorization gate permits it, and the skill runs through `executeSkill`
// against that entry's injected transport. The delegated envelope never
// chooses a transport, never carries secrets and never reaches an unregistered
// tool; refusals and failures come back as named codes.
//
// Every registration carries a source namespace (optional) and a SHA-256 digest
// over the canonical `{ skill, catalog }` pair computed once at construction.
// The effective identifier is `source/tool` when a source is declared, else
// `tool`, and successful receipts echo `{ tool, source, digest }` so a host can
// bind an approval to the exact registered version. An authorization gate may
// answer `true`, a step-up descriptor `{ scope, resource? }` that becomes a
// machine-readable `E_SKILL_DELEGATE_INSUFFICIENT_SCOPE` refusal, or an
// approval descriptor `{ approval: true, reason? }` that either reaches the
// injected `approve` gate or returns `E_SKILL_DELEGATE_APPROVAL_REQUIRED` with
// the digest-bound approval request.
//
// The executor is a plain async function with the same shape as the node,
// cluster and federation delegate executors, so a host wires it in without
// this package importing any runtime or storage package.

import { inputError, isObject } from './apiskill/internal.js';
import {
  ARAZZO_RUNTIME_DEFAULT_MAX_TRANSITIONS, executeSkill,
} from './apiskill/arazzo-runtime.js';
import { hash } from './hash.js';

export const SKILL_DELEGATE_ERRORS = Object.freeze({
  INPUT: 'E_SKILL_DELEGATE_INPUT',
  UNKNOWN_TOOL: 'E_SKILL_DELEGATE_UNKNOWN_TOOL',
  DENIED: 'E_SKILL_DELEGATE_DENIED',
  INSUFFICIENT_SCOPE: 'E_SKILL_DELEGATE_INSUFFICIENT_SCOPE',
  APPROVAL_REQUIRED: 'E_SKILL_DELEGATE_APPROVAL_REQUIRED',
  FAILED: 'E_SKILL_DELEGATE_FAILED',
});

/** Registration identity echoed in receipts and approval requests. */
export interface SkillDelegateDigest {
  /** Effective registered identifier (`source/tool` when namespaced). */
  readonly tool: string;
  readonly source: string | null;
  /** SHA-256 over the canonical `{ skill, catalog }` pair. */
  readonly digest: string;
}

export interface SkillDelegateApprovalRequest extends SkillDelegateDigest {
  readonly reason?: string;
}

export interface SkillDelegateAuthorization {
  readonly tool: string;
  readonly source: string | null;
  readonly digest: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly effect: Readonly<Record<string, unknown>>;
  readonly request: Readonly<Record<string, unknown>>;
  readonly sessionId: string | null;
}

export interface SkillDelegateApprovalGateInput extends SkillDelegateAuthorization {
  readonly reason?: string;
}

/** OAuth-style step-up request: scopes and optional resource indicator. */
export interface SkillDelegateStepUp {
  readonly scope: string | readonly string[];
  readonly resource?: string;
}

export interface SkillDelegateApprovalDecision {
  readonly approval: true;
  readonly reason?: string;
}

export type SkillDelegateAuthorizationResult =
  | boolean
  | SkillDelegateStepUp
  | SkillDelegateApprovalDecision;

export type SkillDelegateGate = (
  input: SkillDelegateAuthorization,
) => SkillDelegateAuthorizationResult | Promise<SkillDelegateAuthorizationResult>;

export type SkillDelegateApprovalGate = (
  input: SkillDelegateApprovalGateInput,
) => boolean | Promise<boolean>;

export type SkillDelegateResult =
  | {
    readonly ok: true;
    readonly value: unknown;
    readonly receipt: SkillDelegateDigest;
  }
  | {
    readonly ok: false;
    readonly code: string;
    readonly scope?: readonly string[];
    readonly resource?: string;
    readonly approval?: SkillDelegateApprovalRequest;
  };

export interface SkillDelegateTool {
  readonly tool: string;
  readonly source?: string;
  readonly skill: unknown;
  readonly catalog: unknown;
  readonly transport?: unknown;
  readonly inputs?: Record<string, unknown>;
  readonly maxTransitions?: number;
}

export interface SkillDelegateOptions {
  readonly tools: readonly SkillDelegateTool[];
  readonly transport?: unknown;
  readonly authorize?: SkillDelegateGate;
  readonly approve?: SkillDelegateApprovalGate;
  readonly maxTransitions?: number;
}

export type SkillDelegateExecutor = ((
  request: unknown,
  sessionId?: string,
) => Promise<SkillDelegateResult>) & {
  readonly tools: readonly string[];
  readonly registrations: readonly SkillDelegateDigest[];
};

const OPTION_KEYS = Object.freeze(['approve', 'authorize', 'maxTransitions', 'tools', 'transport']);
const TOOL_KEYS = Object.freeze(['catalog', 'inputs', 'maxTransitions', 'skill', 'source', 'tool', 'transport']);
const TOOL_NAME_MAX = 128;
const RESOURCE_MAX = 2048;
const APPROVAL_REASON_MAX = 512;

interface ResolvedTool {
  readonly tool: string;
  readonly source: string | null;
  readonly digest: string;
  readonly skill: unknown;
  readonly catalog: unknown;
  readonly transport: { invoke(request: unknown): unknown };
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly maxTransitions: number;
}

function failed(code: string): SkillDelegateResult {
  return Object.freeze({ ok: false, code });
}

function errorCode(error: unknown): string {
  const record = error as { code?: unknown } | null | undefined;
  return typeof record?.code === 'string' && record.code.length > 0
    ? record.code : SKILL_DELEGATE_ERRORS.FAILED;
}

function boundedLabel(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value.trim() === value;
}

function identifier(value: unknown): value is string {
  return boundedLabel(value, TOOL_NAME_MAX);
}

function toolName(value: unknown): value is string {
  return identifier(value) && !value.includes('/');
}

function sourceName(value: unknown): value is string {
  return boundedLabel(value, TOOL_NAME_MAX) && !/[\s/]/.test(value);
}

/** Normalize an OAuth-style scope value into a non-empty list of tokens. */
function scopesOf(value: unknown): readonly string[] | null {
  const raw = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const scopes: string[] = [];
  for (const scope of raw as unknown[]) {
    if (!boundedLabel(scope, TOOL_NAME_MAX)) return null;
    scopes.push(scope);
  }
  return Object.freeze(scopes);
}

function stepUpOf(raw: Record<string, unknown>): { scope: readonly string[]; resource?: string } | null {
  for (const key of Object.keys(raw)) {
    if (key !== 'scope' && key !== 'resource') return null;
  }
  const scope = scopesOf(raw.scope);
  if (scope === null) return null;
  const resource = raw.resource;
  if (resource === undefined) return Object.freeze({ scope });
  if (!boundedLabel(resource, RESOURCE_MAX)) return null;
  return Object.freeze({ scope, resource });
}

function approvalOf(raw: Record<string, unknown>): { reason?: string } | null {
  for (const key of Object.keys(raw)) {
    if (key !== 'approval' && key !== 'reason') return null;
  }
  if (raw.approval !== true) return null;
  const reason = raw.reason;
  if (reason === undefined) return Object.freeze({});
  if (!boundedLabel(reason, APPROVAL_REASON_MAX)) return null;
  return Object.freeze({ reason });
}

function maxTransitionsOf(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw inputError(`${label} maxTransitions must be a positive integer`);
  }
  return value;
}

function transportOf(value: unknown, label: string): { invoke(request: unknown): unknown } {
  if (!isObject(value) || typeof value.invoke !== 'function') {
    throw inputError(`${label} needs a transport with an invoke function`);
  }
  return value as unknown as { invoke(request: unknown): unknown };
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw inputError(`${label} has unknown fields`, { unknown });
}

/**
 * Create a skill delegate executor over a closed, non-empty allow-list of
 * registered skills. Options: `tools` (each with `tool`, optional `source`,
 * `skill`, `catalog`, and optional `transport`, `inputs`, `maxTransitions`),
 * an optional shared `transport`, optional `authorize` and `approve` gates, and
 * an optional shared `maxTransitions`. Construction refuses malformed entries,
 * duplicate effective identifiers and registrations without a transport.
 */
export function createSkillDelegateExecutor(options: unknown): SkillDelegateExecutor {
  if (!isObject(options)) throw inputError('skill delegate needs an options object');
  rejectUnknownKeys(options, OPTION_KEYS, 'skill delegate options');
  const authorize = options.authorize;
  if (authorize !== undefined && typeof authorize !== 'function') {
    throw inputError('skill delegate authorize must be a function');
  }
  const approve = options.approve;
  if (approve !== undefined && typeof approve !== 'function') {
    throw inputError('skill delegate approve must be a function');
  }
  const sharedTransitions = maxTransitionsOf(
    options.maxTransitions, ARAZZO_RUNTIME_DEFAULT_MAX_TRANSITIONS, 'skill delegate',
  );
  const sharedTransport = options.transport === undefined
    ? undefined : transportOf(options.transport, 'skill delegate');
  const rawTools = options.tools;
  if (!Array.isArray(rawTools) || rawTools.length === 0) {
    throw inputError('skill delegate tools must be a non-empty array');
  }
  const registry = new Map<string, ResolvedTool>();
  for (const raw of rawTools as unknown[]) {
    if (!isObject(raw)) throw inputError('skill delegate tool entry must be an object');
    rejectUnknownKeys(raw, TOOL_KEYS, 'skill delegate tool entry');
    const tool = raw.tool;
    if (!toolName(tool)) {
      throw inputError('skill delegate tool name must be a trimmed non-empty string without "/"');
    }
    const source = raw.source;
    if (source !== undefined && !sourceName(source)) {
      throw inputError(`skill delegate tool ${tool} source must be a trimmed single segment`, { tool });
    }
    const id = source === undefined ? tool : `${source as string}/${tool}`;
    if (id.length > TOOL_NAME_MAX) {
      throw inputError(`skill delegate tool id exceeds ${TOOL_NAME_MAX} characters`, { tool: id });
    }
    if (registry.has(id)) throw inputError(`skill delegate registers tool ${id} twice`, { tool: id });
    if (!isObject(raw.skill) || !isObject(raw.catalog)) {
      throw inputError(`skill delegate tool ${id} needs a skill and a catalog object`, { tool: id });
    }
    const rawInputs = raw.inputs;
    if (rawInputs !== undefined && !isObject(rawInputs)) {
      throw inputError(`skill delegate tool ${id} inputs must be an object`, { tool: id });
    }
    const transport = raw.transport === undefined
      ? sharedTransport
      : transportOf(raw.transport, `skill delegate tool ${id}`);
    if (transport === undefined) {
      throw inputError(`skill delegate tool ${id} needs a transport`, { tool: id });
    }
    const maxTransitions = maxTransitionsOf(raw.maxTransitions, sharedTransitions, `skill delegate tool ${id}`);
    registry.set(id, Object.freeze({
      tool: id,
      source: (source ?? null) as string | null,
      digest: hash({ skill: raw.skill, catalog: raw.catalog }),
      skill: raw.skill,
      catalog: raw.catalog,
      transport,
      inputs: Object.freeze({ ...(rawInputs ?? {}) }),
      maxTransitions,
    }));
  }
  const gate = authorize as SkillDelegateGate | undefined;
  const approvalGate = approve as SkillDelegateApprovalGate | undefined;
  const allowedTools = Object.freeze([...registry.keys()]);
  const registrations = Object.freeze([...registry.values()].map((entry) => Object.freeze({
    tool: entry.tool,
    source: entry.source,
    digest: entry.digest,
  })));

  const execute = async (request: unknown, sessionId?: string): Promise<SkillDelegateResult> => {
    if (!isObject(request) || !isObject(request.effect)) return failed(SKILL_DELEGATE_ERRORS.INPUT);
    const effect = request.effect;
    if (effect.type !== 'tool') return failed(SKILL_DELEGATE_ERRORS.INPUT);
    if (!identifier(effect.tool)) return failed(SKILL_DELEGATE_ERRORS.INPUT);
    const entry = registry.get(effect.tool);
    if (entry === undefined) return failed(SKILL_DELEGATE_ERRORS.UNKNOWN_TOOL);
    if (effect.args !== undefined && !isObject(effect.args)) return failed(SKILL_DELEGATE_ERRORS.INPUT);
    const args: Record<string, unknown> = {
      ...entry.inputs,
      ...((effect.args as Record<string, unknown> | undefined) ?? {}),
    };
    const base = {
      tool: entry.tool,
      source: entry.source,
      digest: entry.digest,
      args,
      effect,
      request,
      sessionId: sessionId ?? null,
    };
    let pending: { reason?: string } | null = null;
    if (gate !== undefined) {
      let decision: SkillDelegateAuthorizationResult;
      try {
        decision = await gate(base);
      } catch (error) {
        return failed(errorCode(error));
      }
      if (decision !== true) {
        if (isObject(decision) && 'scope' in decision) {
          const stepUp = stepUpOf(decision);
          if (stepUp === null) return failed(SKILL_DELEGATE_ERRORS.DENIED);
          return Object.freeze({
            ok: false,
            code: SKILL_DELEGATE_ERRORS.INSUFFICIENT_SCOPE,
            scope: stepUp.scope,
            ...(stepUp.resource !== undefined ? { resource: stepUp.resource } : {}),
          });
        }
        pending = isObject(decision) && 'approval' in decision ? approvalOf(decision) : null;
        if (pending === null) return failed(SKILL_DELEGATE_ERRORS.DENIED);
      }
    }
    if (pending !== null) {
      const approval: SkillDelegateApprovalRequest = Object.freeze({
        tool: entry.tool,
        source: entry.source,
        digest: entry.digest,
        ...(pending.reason !== undefined ? { reason: pending.reason } : {}),
      });
      if (approvalGate === undefined) {
        return Object.freeze({
          ok: false, code: SKILL_DELEGATE_ERRORS.APPROVAL_REQUIRED, approval,
        });
      }
      let allowed: unknown;
      try {
        allowed = await approvalGate({
          ...base,
          ...(pending.reason !== undefined ? { reason: pending.reason } : {}),
        });
      } catch (error) {
        return failed(errorCode(error));
      }
      if (allowed !== true) return failed(SKILL_DELEGATE_ERRORS.DENIED);
    }
    let outcome: unknown;
    try {
      outcome = await executeSkill(entry.skill, entry.catalog, {
        inputs: args,
        transport: entry.transport,
        maxTransitions: entry.maxTransitions,
      });
    } catch (error) {
      return failed(errorCode(error));
    }
    try {
      return Object.freeze({
        ok: true,
        value: JSON.parse(JSON.stringify(outcome)) as unknown,
        receipt: Object.freeze({
          tool: entry.tool,
          source: entry.source,
          digest: entry.digest,
        }),
      });
    } catch {
      return failed(SKILL_DELEGATE_ERRORS.FAILED);
    }
  };
  return Object.freeze(Object.assign(execute, {
    tools: allowedTools,
    registrations,
  })) as SkillDelegateExecutor;
}
