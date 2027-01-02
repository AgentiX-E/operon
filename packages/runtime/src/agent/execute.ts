// Effect execution: the only place the agent calls its workflow and sandbox
// ports.
//
// `interpretStep` stays pure and returns an effect; this adapter decides
// which effects cross a port boundary. `run` effects are executed by the
// sandbox port with the twelve-field contract, `wait` and `listen` inspect the
// workflow run, and every other effect is either pure (no port) or refused
// with a named code so an executor cannot silently skip it.

import type {
  AgentConfig, OakKernelToolResult, SandboxRunRequest, SandboxRunResult, TelemetryAttributes,
} from '@agentix-e/operon-specs';
import { safeAttributeCode } from '../observability/attributes.js';
import type { Observability, ObservabilityIds } from '../observability/emit.js';
import { hash } from './hash.js';

export const EFFECT_ERRORS = Object.freeze({
  E_EFFECT_INVALID: 'E_EFFECT_INVALID',
  E_EFFECT_UNSUPPORTED: 'E_EFFECT_UNSUPPORTED',
  E_EFFECT_RUN_ID_REQUIRED: 'E_EFFECT_RUN_ID_REQUIRED',
  E_SANDBOX_FAILED: 'E_SANDBOX_FAILED',
  E_WORKFLOW_FAILED: 'E_WORKFLOW_FAILED',
  E_OAK_TOOL_FAILED: 'E_OAK_TOOL_FAILED',
} as const);

export interface EffectExecution {
  ok: boolean;
  kind: 'none' | 'sandbox' | 'workflow' | 'oak';
  code?: string;
  message?: string;
  result?: SandboxRunResult;
  state?: unknown;
  tool?: OakKernelToolResult;
}

export interface EffectExecutionOptions {
  runId?: string | undefined;
  /** Observability facade; when present oak tool effects emit hook events and tool metrics. */
  observability?: Observability | null | undefined;
  /** Run-scoped identity attached to hook events. */
  ids?: ObservabilityIds | undefined;
}

function recordOakTool(
  obs: Observability | null,
  attributes: TelemetryAttributes,
  ids: ObservabilityIds,
  outcome: 'ok' | 'error',
  errorCode: string | undefined,
  startedAt: number,
): void {
  if (obs === null) return;
  obs.event('agent.tool.after', {
    ...attributes,
    'operon.outcome': outcome,
    ...(errorCode === undefined ? {} : { 'operon.error_code': errorCode }),
  }, ids);
  obs.metric('operon.tool.calls', 1, { 'operon.tool.source': 'oak', 'operon.outcome': outcome });
  obs.metric('operon.tool.duration', Math.max(0, obs.now() - startedAt) / 1000, {
    'operon.tool.source': 'oak', 'operon.outcome': outcome,
  });
}

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const isStringArray = (value: unknown): value is string[] => (
  Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string')
);

const ENVIRONMENT_KEY = /^[0-9a-f]{64}$/;

function sandboxRequest(effect: Record<string, unknown>, command: string[]): SandboxRunRequest {
  const opId = typeof effect.opId === 'string' && effect.opId.length > 0
    ? effect.opId
    : hash({ command, ref: effect.ref ?? null, runtime: effect.runtime ?? 'host' });
  return {
    opId,
    command: [...command],
    ...(typeof effect.skillDigest === 'string' ? { skillDigest: effect.skillDigest } : {}),
    ...(typeof effect.runtime === 'string' ? { runtime: effect.runtime } : {}),
    ...(isObject(effect.limits) ? { limits: { ...effect.limits } } : {}),
    ...(typeof effect.environmentKey === 'string' ? { environment: { key: effect.environmentKey } } : {}),
  };
}

/** Execute one effect through the agent's ports. Never throws on port failure. */
export async function executeEffect(
  ports: Pick<AgentConfig, 'sandbox' | 'workflow' | 'oak'>,
  effect: unknown,
  options: EffectExecutionOptions = {},
): Promise<EffectExecution> {
  if (!isObject(effect) || typeof effect.type !== 'string') {
    return { ok: false, kind: 'none', code: EFFECT_ERRORS.E_EFFECT_INVALID, message: 'effect must be an object with a string type' };
  }
  const record = effect;
  if (record.type === 'run') {
    if (!isStringArray(record.command)) {
      return {
        ok: false, kind: 'sandbox', code: EFFECT_ERRORS.E_EFFECT_INVALID,
        message: 'run effect requires a non-empty string command array',
      };
    }
    if (record.environmentKey !== undefined
      && (typeof record.environmentKey !== 'string' || !ENVIRONMENT_KEY.test(record.environmentKey))) {
      return {
        ok: false, kind: 'sandbox', code: EFFECT_ERRORS.E_EFFECT_INVALID,
        message: 'run effect environmentKey must be 64 lowercase hex characters',
      };
    }
    try {
      const result = await ports.sandbox.run(sandboxRequest(record, record.command));
      return { ok: true, kind: 'sandbox', result };
    } catch (error) {
      const failure = error as { code?: unknown; message?: unknown };
      return {
        ok: false, kind: 'sandbox',
        code: typeof failure.code === 'string' ? failure.code : EFFECT_ERRORS.E_SANDBOX_FAILED,
        message: typeof failure.message === 'string' ? failure.message : 'sandbox provider failed',
      };
    }
  }
  if (record.type === 'wait' || record.type === 'listen') {
    if (typeof options.runId !== 'string' || options.runId.length === 0) {
      return {
        ok: false, kind: 'workflow', code: EFFECT_ERRORS.E_EFFECT_RUN_ID_REQUIRED,
        message: 'wait and listen effects require a runId',
      };
    }
    try {
      const state = await ports.workflow.inspect(options.runId);
      return { ok: true, kind: 'workflow', state };
    } catch (error) {
      const failure = error as { code?: unknown; message?: unknown };
      return {
        ok: false, kind: 'workflow',
        code: typeof failure.code === 'string' ? failure.code : EFFECT_ERRORS.E_WORKFLOW_FAILED,
        message: typeof failure.message === 'string' ? failure.message : 'workflow inspect failed',
      };
    }
  }
  if (record.type === 'tool') {
    const oak = ports.oak;
    if (!oak || typeof oak.execute !== 'function') {
      return {
        ok: false, kind: 'none', code: EFFECT_ERRORS.E_EFFECT_UNSUPPORTED,
        message: 'tool effects need an injected kernel port or the host tool gateway',
      };
    }
    if (typeof record.tool !== 'string' || record.tool.length === 0) {
      return {
        ok: false, kind: 'oak', code: EFFECT_ERRORS.E_EFFECT_INVALID,
        message: 'tool effect requires a non-empty tool name',
      };
    }
    const obs = options.observability ?? null;
    const ids = options.ids ?? {};
    const baseAttributes: TelemetryAttributes = {
      'operon.tool.name': safeAttributeCode(record.tool),
      'operon.tool.source': 'oak',
    };
    if (obs !== null) {
      const verdict = obs.veto('agent.tool.before', baseAttributes, ids);
      if (!verdict.allow) {
        const code = safeAttributeCode(verdict.code, 'E_HOOK_DENIED');
        recordOakTool(obs, baseAttributes, ids, 'error', code, obs.now());
        return { ok: false, kind: 'oak', code, message: verdict.reason ?? 'tool denied by hook' };
      }
    }
    const startedAt = obs === null ? 0 : obs.now();
    const args = record.args === undefined ? {} : record.args;
    const slots = isObject(record.slots) ? record.slots : undefined;
    let result: OakKernelToolResult;
    try {
      result = oak.execute(record.tool, args, slots === undefined ? undefined : { slots });
    } catch (error) {
      const failure = error as { code?: unknown; message?: unknown } | null | undefined;
      const code = typeof failure?.code === 'string' ? failure.code : EFFECT_ERRORS.E_OAK_TOOL_FAILED;
      recordOakTool(obs, baseAttributes, ids, 'error', safeAttributeCode(code, EFFECT_ERRORS.E_OAK_TOOL_FAILED), startedAt);
      return {
        ok: false, kind: 'oak', code,
        message: typeof failure?.message === 'string' ? failure.message : 'kernel port failed',
      };
    }
    if (!result || result.ok !== true) {
      const code = typeof result?.code === 'string' ? result.code : EFFECT_ERRORS.E_OAK_TOOL_FAILED;
      recordOakTool(obs, baseAttributes, ids, 'error', safeAttributeCode(code, EFFECT_ERRORS.E_OAK_TOOL_FAILED), startedAt);
      return {
        ok: false, kind: 'oak', code,
        message: typeof result?.message === 'string' ? result.message : 'kernel tool failed',
        ...(result === null || result === undefined ? {} : { tool: result }),
      };
    }
    recordOakTool(obs, baseAttributes, ids, 'ok', undefined, startedAt);
    return { ok: true, kind: 'oak', tool: result };
  }
  return { ok: true, kind: 'none' };
}
