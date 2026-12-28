// Execute one delegated agent effect through the composed runtime.
//
// A browser run delegates its `tool` and `run` effects to the host. The node
// host journals the closed receipt this executor returns; this module is the
// one place where a delegated effect reaches the composition root: `run`
// crosses the runtime's sandbox port (request validation, tier admission and
// provider error mapping stay in the sandbox gateway) and `tool` calls a host
// tool from the closed table. Any other effect type is refused by name instead
// of being treated as a silent no-op.

import type { JsonValue, SandboxProvider } from '@agentix-e/operon-specs';
import type { NodeAgentDelegateExecute, NodeAgentDelegateRequest } from '@agentix-e/operon-node';
import { sandbox as __sandbox } from '@agentix-e/operon-runtime';
const { runResultToJson } = __sandbox;
import { HOST_ERRORS, fail } from './errors.js';

export interface RuntimeHostToolContext {
  readonly sessionId: string;
  readonly runId: string;
  readonly opId: string;
  readonly pc: number;
}

export type RuntimeHostTool = (
  args: Readonly<Record<string, JsonValue>>, context: RuntimeHostToolContext,
) => unknown;

export interface RuntimeEffectExecutorOptions {
  /** Composed runtime whose sandbox port executes `run` effects. */
  readonly runtime: { readonly sandbox: SandboxProvider };
  /** Host tools callable by delegated `tool` effects, keyed by tool name. */
  readonly tools?: Readonly<Record<string, RuntimeHostTool>>;
}

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

/** Keep a named refusal code and replace an unclassified failure with a host code. */
function codeOf(error: unknown, fallback: string): string {
  const record = error as { code?: unknown } | null | undefined;
  return typeof record?.code === 'string' && record.code.length > 0 ? record.code : fallback;
}

async function runEffect(
  sandbox: SandboxProvider, request: NodeAgentDelegateRequest,
): Promise<unknown> {
  const effect = request.effect;
  const command = effect.command;
  if (!Array.isArray(command) || command.length === 0
    || !command.every((part) => typeof part === 'string')) {
    return { ok: false, code: HOST_ERRORS.EFFECT_INPUT };
  }
  const runtime = effect.runtime;
  try {
    const result = await sandbox.run({
      opId: request.opId,
      command: [...command] as string[],
      ...(typeof runtime === 'string' ? { runtime } : {}),
    });
    return {
      ok: true,
      value: runResultToJson(result as Parameters<typeof runResultToJson>[0]),
    };
  } catch (error) {
    return { ok: false, code: codeOf(error, HOST_ERRORS.EFFECT_FAILED) };
  }
}

async function toolEffect(
  tools: Readonly<Record<string, RuntimeHostTool>>,
  request: NodeAgentDelegateRequest,
  sessionId: string,
): Promise<unknown> {
  const effect = request.effect;
  const name = effect.tool;
  if (typeof name !== 'string' || !Object.hasOwn(tools, name)) {
    return { ok: false, code: HOST_ERRORS.TOOL_UNKNOWN };
  }
  const args = effect.args;
  if (args !== undefined && !isObject(args)) {
    return { ok: false, code: HOST_ERRORS.EFFECT_INPUT };
  }
  const context: RuntimeHostToolContext = {
    sessionId, runId: request.runId, opId: request.opId, pc: request.pc,
  };
  try {
    const value = await tools[name]!((args ?? {}) as Record<string, JsonValue>, context);
    return { ok: true, value: value === undefined ? null : value };
  } catch (error) {
    return { ok: false, code: codeOf(error, HOST_ERRORS.EFFECT_FAILED) };
  }
}

/**
 * Build the node host's delegate executor over a composed runtime. The table
 * is validated once at construction so a missing or malformed tool is a
 * startup error, never a refusal discovered after a run started.
 */
export function createRuntimeEffectExecutor(
  options: RuntimeEffectExecutorOptions,
): NodeAgentDelegateExecute {
  if (!isObject(options)) {
    fail(HOST_ERRORS.EFFECT_INPUT, 'runtime effect executor options must be an object');
  }
  const runtime = (options as Record<string, unknown>).runtime;
  const sandbox = isObject(runtime) ? runtime.sandbox : null;
  if (sandbox === null || !isObject(sandbox) || typeof sandbox.run !== 'function') {
    fail(HOST_ERRORS.EFFECT_INPUT, 'runtime effect executor needs a runtime with sandbox.run()');
  }
  const tools = options.tools === undefined ? {} : options.tools;
  if (!isObject(tools)) {
    fail(HOST_ERRORS.EFFECT_INPUT, 'runtime host tools must be an object keyed by tool name');
  }
  for (const [name, tool] of Object.entries(tools)) {
    if (typeof tool !== 'function') {
      fail(HOST_ERRORS.EFFECT_INPUT, `runtime host tool ${name} must be a function`, { tool: name });
    }
  }
  const sandboxPort = (runtime as { sandbox: SandboxProvider }).sandbox;
  return async (request, sessionId) => {
    const type = request.effect.type;
    if (type === 'run') return runEffect(sandboxPort, request);
    if (type === 'tool') return toolEffect(tools as Readonly<Record<string, RuntimeHostTool>>, request, sessionId);
    return { ok: false, code: HOST_ERRORS.EFFECT_UNSUPPORTED };
  };
}
