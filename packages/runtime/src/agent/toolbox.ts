// The product's built-in model tool catalog and its execution bridge.
//
// A descriptor is not a capability until something offers it to the model and
// something executes the call that comes back. The runtime owns both halves
// here: `OPERON_BUILTIN_TOOLS` is the closed list of tool descriptors the
// product itself defines (OpenAI function-tool shape), and each built-in tool
// has one executor that turns the model call into a product artifact. A host
// wires a built-in tool by spreading the catalog into `tools` and routing the
// matching call to the executor; host-defined tools stay the host's own.
//
// AskUser is the first entry because a question the model cannot raise is a
// question the user never sees: the descriptor declares the shape, the
// executor maps the call to a closed AskUser envelope and hands that request
// to the host's `ask` port, and the port's answer becomes the tool result the
// model reads on the next round. Nothing here names a provider, a transport
// or a task family.

import {
  ASK_USER_TOOL, ASK_USER_TOOL_NAME, askUserRequestFromCall, isAskUserCall,
} from './ask-tool.js';
import type { AskUserRequest, AskUserToolContext } from './ask-tool.js';
import { ASK_ERROR_CODES } from '@agentix-e/operon-specs';
import { AskError } from './askuser.js';

/** Names of every tool descriptor the product itself defines, in catalog order. */
export const OPERON_BUILTIN_TOOL_NAMES = Object.freeze([ASK_USER_TOOL_NAME] as const);

/** The built-in tool descriptors a host offers to a model, in catalog order. */
export const OPERON_BUILTIN_TOOLS: readonly unknown[] = Object.freeze([ASK_USER_TOOL]);

/** One normalized tool call as `createToolLoop` hands it to `execute`. */
export interface BuiltinToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface AskUserToolExecutorOptions {
  /** Host port: present the question and resolve with the user's answer. */
  readonly ask: (request: AskUserRequest, call: BuiltinToolCall) => unknown;
  /** Host context attached to every envelope this executor raises. */
  readonly context?: AskUserToolContext;
}

/**
 * Build the executor for `operon_ask_user`. The returned function has the same
 * shape as `ToolLoopOptions.execute`: pass it directly (or route ask-user
 * calls to it from a dispatching executor) and a model call becomes one
 * closed AskUser envelope whose answer is reported back as the tool result.
 * A missing port or a call naming another tool is refused with
 * `E_ASK_MISSING_REQUIRED` before any question is raised.
 */
export function createAskUserToolExecutor(
  options: AskUserToolExecutorOptions,
): (call: BuiltinToolCall, context?: unknown) => Promise<Record<string, unknown>> {
  if (options === null || typeof options !== 'object' || typeof options.ask !== 'function') {
    throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'askUserToolExecutor needs an ask port function');
  }
  const { ask, context } = options;
  return async function executeAskUserTool(call: BuiltinToolCall): Promise<Record<string, unknown>> {
    if (!isAskUserCall(call)) {
      throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, `not an ${ASK_USER_TOOL_NAME} tool call`);
    }
    const request = askUserRequestFromCall(call, context ?? {});
    const answer = await ask(request, call);
    if (answer === undefined) {
      throw new AskError(ASK_ERROR_CODES.MISSING_REQUIRED, 'ask port resolved without an answer');
    }
    return Object.freeze({ asked: true, questionId: request.envelope.questionId, answer });
  };
}
