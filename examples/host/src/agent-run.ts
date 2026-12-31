// Reference host agent: the one call a host makes to run a model tool turn.
//
// `createAgentRunner` in the runtime owns the wiring; this module is the
// reference caller of it. A host hands over a tool-call client configuration
// and its own tools, and gets back a runner that offers the product catalogue,
// asks the host's ask port when the model raises a question, runs the host's
// own tools beside it and returns the loop result. The host does not
// re-declare descriptors, does not build a dispatcher and does not decide
// whether the ask tool is reachable: `offeredTools` reports exactly what the
// model was offered.
//
// The ask port defaults to a fresh in-process port the host answers through
// `agent.ask`; `ask: null` means a host that cannot ask a human, and the
// built-in ask tool is then not offered at all.

import { createAgentRunner } from '@agentix-e/operon-runtime';
import type {
  AgentHostTool, AgentRunner, AgentRunnerOptions, ToolLoopMessage, ToolLoopRunResult,
} from '@agentix-e/operon-runtime';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { createToolCallClient } = __skills;
import { HOST_ERRORS, fail } from './errors.js';
import { createHostAskPort } from './host-ask.js';
import type { HostAskPort } from './host-ask.js';

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export interface HostAgentOptions {
  /** `createToolCallClient` options: provider, model, baseUrl, apiKey and transport tuning. */
  readonly client: Parameters<typeof createToolCallClient>[0];
  /** Host tools offered beside the product catalogue. */
  readonly tools?: readonly AgentHostTool[];
  /** Host ask port; omitted creates an in-process port, `null` disables asking. */
  readonly ask?: HostAskPort | null;
  /** Host context attached to every ask envelope. */
  readonly askContext?: AgentRunnerOptions['askContext'];
  /** Tool-round limit; defaults to six rounds with one reserved for the final answer. */
  readonly limits?: AgentRunnerOptions['limits'];
  readonly turnPolicy?: AgentRunnerOptions['turnPolicy'];
  readonly guard?: AgentRunnerOptions['guard'];
  readonly fidelity?: AgentRunnerOptions['fidelity'];
  readonly guidance?: AgentRunnerOptions['guidance'];
  readonly observability?: AgentRunnerOptions['observability'];
  readonly ids?: AgentRunnerOptions['ids'];
}

export interface HostAgent {
  readonly runner: AgentRunner;
  /** The ask port the host answers through; `null` when asking is disabled. */
  readonly ask: HostAskPort | null;
  /** Frozen descriptors offered to the model. */
  readonly offeredTools: readonly unknown[];
  run(messages: readonly ToolLoopMessage[]): Promise<ToolLoopRunResult>;
  /** Close the port this host agent created; a host-supplied port stays open. */
  close(): void;
}

export function createHostAgent(options: HostAgentOptions): HostAgent {
  if (!isObject(options)) fail(HOST_ERRORS.INPUT, 'host agent options must be an object');
  const client = createToolCallClient(options.client);
  const ask: HostAskPort | null = options.ask === undefined ? createHostAskPort() : options.ask;
  const ownedPort = options.ask === undefined ? ask : null;
  const runner = createAgentRunner({
    client,
    ...(ask === null ? {} : { ask: ask.ask }),
    ...(options.askContext === undefined ? {} : { askContext: options.askContext }),
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    limits: options.limits ?? { maxSteps: 6 },
    ...(options.turnPolicy === undefined ? {} : { turnPolicy: options.turnPolicy }),
    ...(options.guard === undefined ? {} : { guard: options.guard }),
    ...(options.fidelity === undefined ? {} : { fidelity: options.fidelity }),
    ...(options.guidance === undefined ? {} : { guidance: options.guidance }),
    ...(options.observability === undefined ? {} : { observability: options.observability }),
    ...(options.ids === undefined ? {} : { ids: options.ids }),
  });
  return Object.freeze({
    runner,
    ask,
    offeredTools: runner.offeredTools,
    run: (messages: readonly ToolLoopMessage[]) => runner.run({ messages }),
    close: () => { ownedPort?.close(); },
  });
}
