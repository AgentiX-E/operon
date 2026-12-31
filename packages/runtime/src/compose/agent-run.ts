// Reference assembly for one host-driven agent turn.
//
// A host that wants a model-driven tool turn should not have to re-derive the
// same wiring every time: offer the product's built-in tools, dispatch their
// calls to the product executors, put host tools beside them, and hand the
// model call to the tool loop. `createAgentRunner` is that one call, and it
// keeps the two halves of a capability together -- the tool list a model is
// offered and the dispatcher that executes the call it returns are derived
// from the same validated table, so a runner can never advertise a tool it
// cannot run or run a tool it never advertised.
//
// Nothing here names a provider, a transport or a task family. The model call
// is either a `complete` function or a `ToolCallClient` (composed through the
// tool-loop adapter), the ask port stays the host's own, and host tools stay
// the host's own: their descriptors and their handlers are registered as one
// entry so the two cannot drift apart.

import { createToolCallCompleter } from './tool-loop.js';
import { COMPOSE_ERRORS, ComposeError } from './errors.js';
import { createToolLoop } from '../agent/tool-loop.js';
import type {
  ToolLoopCallContext, ToolLoopComplete, ToolLoopMessage, ToolLoopOptions, ToolLoopRunResult,
  ToolLoopStats,
} from '../agent/tool-loop.js';
import { createAskUserToolExecutor, OPERON_BUILTIN_TOOLS, OPERON_BUILTIN_TOOL_NAMES } from '../agent/toolbox.js';
import { isAskUserCall } from '../agent/ask-tool.js';
import type { AskUserRequest, AskUserToolContext } from '../agent/ask-tool.js';

export const AGENT_RUNNER_SCHEMA = 'operon.agent.runner/v1';

/** One host tool: the descriptor the model sees and the handler that runs it. */
export interface AgentHostTool {
  /** OpenAI function-tool descriptor; `function.name` is the call name. */
  readonly descriptor: unknown;
  /** Handler invoked with the parsed arguments and the loop's call context. */
  readonly run: (args: Readonly<Record<string, unknown>>, context: ToolLoopCallContext) => unknown;
}

export interface AgentRunnerOptions {
  /** Model completion port: the raw tool-loop callback. */
  readonly complete?: ToolLoopComplete;
  /** Model completion port: an OpenAI-compatible tool-call client. */
  readonly client?: unknown;
  /** Host ask port invoked for `operon_ask_user`; omitted disables the built-in ask tool. */
  readonly ask?: (request: AskUserRequest, call: unknown) => unknown;
  /** Host context attached to every ask envelope this runner raises. */
  readonly askContext?: AskUserToolContext;
  /** Host tools offered beside the built-in catalog. */
  readonly tools?: readonly AgentHostTool[];
  /** Tool-round limit and the final-answer reserve, as `createToolLoop` takes them. */
  readonly limits: ToolLoopOptions['limits'];
  readonly turnPolicy?: ToolLoopOptions['turnPolicy'];
  readonly guard?: ToolLoopOptions['guard'];
  readonly fidelity?: ToolLoopOptions['fidelity'];
  readonly guidance?: ToolLoopOptions['guidance'];
  readonly observability?: ToolLoopOptions['observability'];
  readonly ids?: ToolLoopOptions['ids'];
}

export interface AgentRunInput {
  readonly messages: readonly ToolLoopMessage[];
}

export interface AgentRunner {
  readonly schema: typeof AGENT_RUNNER_SCHEMA;
  /** Frozen descriptors the model is offered, built-in tools first. */
  readonly offeredTools: readonly unknown[];
  run(input: AgentRunInput): Promise<ToolLoopRunResult>;
  stats(): Readonly<ToolLoopStats>;
}

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function fail(message: string, details: Record<string, unknown> = {}): never {
  throw new ComposeError(COMPOSE_ERRORS.E_COMPOSE_AGENT_RUN_INPUT, message, details);
}

function readComplete(record: Record<string, unknown>): ToolLoopComplete {
  if (typeof record.complete === 'function') return record.complete as ToolLoopComplete;
  if (isObject(record.client)) {
    try {
      return createToolCallCompleter(record.client as unknown as Parameters<typeof createToolCallCompleter>[0]);
    } catch (error) {
      fail(`client is not a tool call client: ${(error as Error).message}`);
    }
  }
  return fail('an agent runner needs either complete() or a tool call client');
}

function readAsk(record: Record<string, unknown>): ((request: AskUserRequest, call: unknown) => unknown) | null {
  if (record.ask === undefined) return null;
  if (typeof record.ask !== 'function') fail('ask must be a function when present');
  return record.ask as (request: AskUserRequest, call: unknown) => unknown;
}

interface RegisteredTool {
  readonly name: string;
  readonly descriptor: unknown;
  readonly run: AgentHostTool['run'];
}

function readHostTools(value: unknown): readonly RegisteredTool[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('tools must be an array of { descriptor, run } entries');
  const seen = new Set<string>(OPERON_BUILTIN_TOOL_NAMES);
  const registered: RegisteredTool[] = [];
  for (const [index, entry] of value.entries()) {
    if (!isObject(entry)) fail(`tools[${index}] must be an object`);
    const { descriptor, run } = entry;
    if (!isObject(descriptor) || !isObject(descriptor.function)) {
      fail(`tools[${index}].descriptor must be a function tool descriptor`);
    }
    const name = descriptor.function.name;
    if (typeof name !== 'string' || name.length === 0) {
      fail(`tools[${index}].descriptor.function.name must be a non-empty string`);
    }
    if (typeof descriptor.function.description !== 'string' || descriptor.function.description.length === 0) {
      fail(`tools[${index}].descriptor.function.description must be a non-empty string`, { tool: name });
    }
    if (typeof run !== 'function') fail(`tools[${index}].run must be a function`, { tool: name });
    if (seen.has(name)) {
      fail(`tool ${name} is registered twice or collides with a built-in tool`, { tool: name });
    }
    seen.add(name);
    registered.push({ name, descriptor: Object.freeze(descriptor), run: run as AgentHostTool['run'] });
  }
  return Object.freeze(registered);
}

/**
 * Compose one host-driven agent turn: validate the model port, the ask port
 * and the host tools once at construction, offer the resulting catalogue to
 * the model, and dispatch every returned call back through the same table.
 */
export function createAgentRunner(options: AgentRunnerOptions): AgentRunner {
  if (!isObject(options)) fail('agent runner needs an options object');
  const record = options as unknown as Record<string, unknown>;
  const complete = readComplete(record);
  const ask = readAsk(record);
  const tools = readHostTools(record.tools);

  const context = record.askContext;
  if (context !== undefined && !isObject(context)) fail('askContext must be an object when present');
  let askExecutor: ReturnType<typeof createAskUserToolExecutor> | null = null;
  if (ask !== null) {
    askExecutor = createAskUserToolExecutor({
      ask: (request, call) => ask(request, call),
      ...(context === undefined ? {} : { context: context as AskUserToolContext }),
    });
  }

  const offeredTools: readonly unknown[] = Object.freeze([
    ...(askExecutor === null ? [] : OPERON_BUILTIN_TOOLS),
    ...tools.map((tool) => tool.descriptor),
  ]);
  const handlers = new Map<string, AgentHostTool['run']>(tools.map((tool) => [tool.name, tool.run]));

  const loop = createToolLoop({
    complete,
    tools: offeredTools,
    limits: options.limits,
    execute: async (call, context) => {
      const executor = askExecutor;
      if (executor !== null && isAskUserCall(call as Parameters<typeof isAskUserCall>[0])) {
        return executor(call, context);
      }
      const handler = handlers.get(call.name);
      if (handler === undefined) {
        throw new ComposeError(COMPOSE_ERRORS.E_COMPOSE_AGENT_TOOL_UNKNOWN,
          `tool ${call.name} is not offered by this runner`, { tool: call.name });
      }
      return handler(call.arguments, context);
    },
    ...(options.turnPolicy === undefined ? {} : { turnPolicy: options.turnPolicy }),
    ...(options.guard === undefined ? {} : { guard: options.guard }),
    ...(options.fidelity === undefined ? {} : { fidelity: options.fidelity }),
    ...(options.guidance === undefined ? {} : { guidance: options.guidance }),
    ...(options.observability === undefined ? {} : { observability: options.observability }),
    ...(options.ids === undefined ? {} : { ids: options.ids }),
  });

  return Object.freeze({
    schema: AGENT_RUNNER_SCHEMA,
    offeredTools,
    run: async (input: AgentRunInput) => {
      if (!isObject(input) || !Array.isArray(input.messages)) {
        fail('agent run input needs a messages array');
      }
      return loop.run({ messages: input.messages });
    },
    stats: () => loop.stats(),
  });
}
