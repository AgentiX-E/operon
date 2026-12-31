// Adapter from the product tool-call client to the agent tool loop.
//
// `createToolCallClient` speaks OpenAI-compatible chat completions with
// native `tool_calls`; the agent tool loop speaks a neutral transcript. This
// adapter is the one place the two meet: it maps the loop's messages to
// `ToolCallInputMessage`, forwards the request unchanged (tools, tool choice),
// and maps the response back to a completion. A call the client already
// refused (`valid: false`) is forwarded with its reason so the loop reports
// the failure to the model instead of executing it.

import type { ToolCallClient, ToolCallInputMessage } from '../skills/types.js';
import type {
  ToolLoopCall, ToolLoopComplete, ToolLoopCompletion, ToolLoopMessage, ToolLoopRequest,
} from '../agent/tool-loop.js';
import { COMPOSE_ERRORS, ComposeError } from './errors.js';

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function toInputMessage(message: ToolLoopMessage): ToolCallInputMessage {
  const toolCalls = message.toolCalls === undefined
    ? undefined
    : message.toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }));
  return {
    role: message.role,
    content: message.content,
    ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
    ...(message.toolCallId === undefined ? {} : { tool_call_id: message.toolCallId }),
  };
}

function toCall(call: { id: string; name: string; arguments: Record<string, unknown> | null; valid: boolean; error: string | null }): ToolLoopCall {
  if (call.valid) {
    return { id: call.id, name: call.name, arguments: JSON.stringify(call.arguments ?? {}) };
  }
  return {
    id: call.id,
    name: call.name,
    arguments: '{}',
    invalidReason: call.error ?? 'tool arguments are invalid',
  };
}

/**
 * Wrap a `ToolCallClient` as the tool loop's `complete` callback. A client
 * without a `call()` method is refused at construction with
 * `E_COMPOSE_TOOL_LOOP_INPUT`.
 */
export function createToolCallCompleter(client: ToolCallClient): ToolLoopComplete {
  if (!isObject(client) || typeof (client as { call?: unknown }).call !== 'function') {
    throw new ComposeError(COMPOSE_ERRORS.E_COMPOSE_TOOL_LOOP_INPUT, 'tool call completer needs a client with call()');
  }
  return async function complete(request: ToolLoopRequest): Promise<ToolLoopCompletion> {
    const response = await client.call({
      messages: request.messages.map(toInputMessage),
      tools: [...request.tools],
      toolChoice: request.toolChoice,
    });
    const content = typeof response.content === 'string'
      ? response.content
      : response.content === null || response.content === undefined
        ? ''
        : JSON.stringify(response.content);
    return {
      content,
      calls: response.calls.map(toCall),
      finishReason: response.finishReason,
    };
  };
}
