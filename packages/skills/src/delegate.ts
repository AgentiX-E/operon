// Host-neutral skill delegate executor.
//
// A browser host proposes server-authoritative effects, and the server host
// executes them behind an injected delegate port. This module turns that port
// into a closed allow-list of registered skills: a delegated `tool` effect is
// accepted only when its tool name matches one registered entry, the optional
// host authorization gate permits it, and the skill runs through
// `executeSkill` against that entry's injected transport. The delegated
// envelope never chooses a transport, never carries secrets and never reaches
// an unregistered tool; refusals and failures come back as named codes.
//
// The executor is a plain async function with the same shape as the node,
// cluster and federation delegate executors, so a host wires it in without
// this package importing any runtime or storage package.

import { inputError, isObject } from './apiskill/internal.js';
import {
  ARAZZO_RUNTIME_DEFAULT_MAX_TRANSITIONS, executeSkill,
} from './apiskill/arazzo-runtime.js';

export const SKILL_DELEGATE_ERRORS = Object.freeze({
  INPUT: 'E_SKILL_DELEGATE_INPUT',
  UNKNOWN_TOOL: 'E_SKILL_DELEGATE_UNKNOWN_TOOL',
  DENIED: 'E_SKILL_DELEGATE_DENIED',
  FAILED: 'E_SKILL_DELEGATE_FAILED',
});

export type SkillDelegateResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: string };

export interface SkillDelegateAuthorization {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly effect: Readonly<Record<string, unknown>>;
  readonly request: Readonly<Record<string, unknown>>;
  readonly sessionId: string | null;
}

export interface SkillDelegateTool {
  readonly tool: string;
  readonly skill: unknown;
  readonly catalog: unknown;
  readonly transport?: unknown;
  readonly inputs?: Record<string, unknown>;
  readonly maxTransitions?: number;
}

export interface SkillDelegateOptions {
  readonly tools: readonly SkillDelegateTool[];
  readonly transport?: unknown;
  readonly authorize?: (input: SkillDelegateAuthorization) => boolean;
  readonly maxTransitions?: number;
}

export type SkillDelegateExecutor = ((
  request: unknown,
  sessionId?: string,
) => Promise<SkillDelegateResult>) & {
  readonly tools: readonly string[];
};

const OPTION_KEYS = Object.freeze(['authorize', 'maxTransitions', 'tools', 'transport']);
const TOOL_KEYS = Object.freeze(['catalog', 'inputs', 'maxTransitions', 'skill', 'tool', 'transport']);
const TOOL_NAME_MAX = 128;

interface ResolvedTool {
  readonly tool: string;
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

function toolName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= TOOL_NAME_MAX
    && value.trim() === value;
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
 * registered skills. Options: `tools` (each with `tool`, `skill`, `catalog`,
 * and optional `transport`, `inputs`, `maxTransitions`), an optional shared
 * `transport`, an optional `authorize` gate and an optional shared
 * `maxTransitions`. Construction refuses malformed entries, duplicate tool
 * names and registrations without a transport.
 */
export function createSkillDelegateExecutor(options: unknown): SkillDelegateExecutor {
  if (!isObject(options)) throw inputError('skill delegate needs an options object');
  rejectUnknownKeys(options, OPTION_KEYS, 'skill delegate options');
  const authorize = options.authorize;
  if (authorize !== undefined && typeof authorize !== 'function') {
    throw inputError('skill delegate authorize must be a function');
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
    if (!toolName(tool)) throw inputError('skill delegate tool name must be a trimmed non-empty string');
    if (registry.has(tool)) throw inputError(`skill delegate registers tool ${tool} twice`, { tool });
    if (!isObject(raw.skill) || !isObject(raw.catalog)) {
      throw inputError(`skill delegate tool ${tool} needs a skill and a catalog object`, { tool });
    }
    const rawInputs = raw.inputs;
    if (rawInputs !== undefined && !isObject(rawInputs)) {
      throw inputError(`skill delegate tool ${tool} inputs must be an object`, { tool });
    }
    const transport = raw.transport === undefined
      ? sharedTransport
      : transportOf(raw.transport, `skill delegate tool ${tool}`);
    if (transport === undefined) {
      throw inputError(`skill delegate tool ${tool} needs a transport`, { tool });
    }
    const maxTransitions = maxTransitionsOf(raw.maxTransitions, sharedTransitions, `skill delegate tool ${tool}`);
    registry.set(tool, Object.freeze({
      tool,
      skill: raw.skill,
      catalog: raw.catalog,
      transport,
      inputs: Object.freeze({ ...(rawInputs ?? {}) }),
      maxTransitions,
    }));
  }
  const gate = authorize as ((input: SkillDelegateAuthorization) => boolean) | undefined;
  const allowedTools = Object.freeze([...registry.keys()]);

  const execute = async (request: unknown, sessionId?: string): Promise<SkillDelegateResult> => {
    if (!isObject(request) || !isObject(request.effect)) return failed(SKILL_DELEGATE_ERRORS.INPUT);
    const effect = request.effect;
    if (effect.type !== 'tool') return failed(SKILL_DELEGATE_ERRORS.INPUT);
    if (!toolName(effect.tool)) return failed(SKILL_DELEGATE_ERRORS.INPUT);
    const entry = registry.get(effect.tool);
    if (entry === undefined) return failed(SKILL_DELEGATE_ERRORS.UNKNOWN_TOOL);
    if (effect.args !== undefined && !isObject(effect.args)) return failed(SKILL_DELEGATE_ERRORS.INPUT);
    const args: Record<string, unknown> = {
      ...entry.inputs,
      ...((effect.args as Record<string, unknown> | undefined) ?? {}),
    };
    if (gate !== undefined) {
      let allowed: unknown;
      try {
        allowed = gate({
          tool: entry.tool, args, effect, request, sessionId: sessionId ?? null,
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
      return Object.freeze({ ok: true, value: JSON.parse(JSON.stringify(outcome)) as unknown });
    } catch {
      return failed(SKILL_DELEGATE_ERRORS.FAILED);
    }
  };
  return Object.freeze(Object.assign(execute, { tools: allowedTools })) as SkillDelegateExecutor;
}
