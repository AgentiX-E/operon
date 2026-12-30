// Browser-side agent runtime.
//
// This is the main `@agentix-e/operon-browser` entry: an Operon agent host
// that runs inside an ordinary browser tab or Web Worker — no CDP, no Node
// builtins — and collaborates with the server-side agent loop. The browser
// loop interprets and gates steps locally, handles local effects, and
// delegates server-authoritative effects (`tool`, `run`) through an injected
// gateway transport. The server journal stays the sole authority.
//
// Memory is the injected near/far provider pair: device-local entries in a
// browser store plus an optional host memory port. Driving a page from outside
// (CDP / WebDriver) is a separate, optional capability exported from
// `@agentix-e/operon-browser/page-control`.

import { agent as __agent, observability as __observability } from '@agentix-e/operon-runtime/browser';
const { createAgentHost, createMemoryRuntime } = __agent;
type AgentHostBudget = __agent.AgentHostBudget;
type AgentHostOutcome = __agent.AgentHostOutcome;
type AgentHostPolicy = __agent.AgentHostPolicy;
type AgentHostRunOptions = __agent.AgentHostRunOptions;
type AgentHostRuntime = __agent.AgentHostRuntime;
type AguiEvent = __agent.AguiEvent;
type CompiledProgram = __agent.CompiledProgram;
type MemoryProposeOutcome = __agent.MemoryProposeOutcome;
type MemoryRecallOutcome = __agent.MemoryRecallOutcome;
type MemoryRuntime = __agent.MemoryRuntime;
type PipelineHooks = __observability.PipelineHooks;
type TelemetrySink = __observability.TelemetrySink;

import type { TelemetryPort } from '@agentix-e/operon-specs';
import { createBrowserMemoryProvider } from './memory.js';
import type { BrowserMemoryProviderOptions } from './memory.js';
import { createGatewayDelegateTransport } from './transport.js';
import type { BrowserDelegate, GatewayTransportOptions } from './transport.js';
import { BROWSER_ERRORS, BrowserError } from './errors.js';

export interface BrowserAgentRuntimeOptions {
  readonly runId: string;
  readonly program?: CompiledProgram | null;
  /** Host-provided delegate function, or a gateway transport descriptor. */
  readonly delegate?: BrowserDelegate;
  readonly transport?: GatewayTransportOptions;
  /** Near/far memory configuration; omit for a memory-less loop. */
  readonly memory?: BrowserMemoryProviderOptions | null;
  readonly limits?: AgentHostBudget;
  readonly policy?: AgentHostPolicy | null;
  /** Observer for namespaced fork branch events (passed to the agent host). */
  readonly onEvent?: ((event: AguiEvent) => void) | null;
  /** Pipeline hook registry passed through to the agent host. */
  readonly hooks?: PipelineHooks | null;
  /** Telemetry port or sink passed through to the agent host. */
  readonly telemetry?: TelemetryPort | TelemetrySink | null;
}

export interface BrowserAgentRuntime {
  readonly contract: 'operon.browser.agent';
  readonly runId: string;
  readonly hasMemory: boolean;
  readonly host: AgentHostRuntime;
  readonly memory: MemoryRuntime | null;
  run(options?: AgentHostRunOptions): Promise<AgentHostOutcome>;
  recall(input: unknown): Promise<MemoryRecallOutcome | null>;
  propose(input: unknown): Promise<MemoryProposeOutcome | null>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function configFail(message: string): never {
  throw new BrowserError(BROWSER_ERRORS.AGENT_CONFIG, message);
}

/**
 * Create a browser-side agent runtime. Exactly one of `delegate` (an injected
 * function) or `transport` (a gateway endpoint plus session handle) is
 * required. Host-field validation (runId, program, limits, policy) is owned by
 * `createAgentHost`; browser-specific validation throws `E_BROWSER_AGENT_CONFIG`.
 */
export function createBrowserAgentRuntime(options: unknown): BrowserAgentRuntime {
  if (!isPlainObject(options)) configFail('browser agent runtime needs an options object');
  const allowed = [
    'runId', 'program', 'delegate', 'transport', 'memory', 'limits', 'policy', 'onEvent', 'hooks', 'telemetry',
  ];
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) configFail('browser agent runtime options have unknown fields');
  const hasDelegate = options.delegate !== undefined;
  const hasTransport = options.transport !== undefined;
  if (hasDelegate === hasTransport) configFail('browser agent runtime needs exactly one of delegate or transport');
  let delegate: BrowserDelegate;
  if (hasDelegate) {
    if (typeof options.delegate !== 'function') configFail('browser agent runtime delegate must be a function');
    delegate = options.delegate as BrowserDelegate;
  } else {
    delegate = createGatewayDelegateTransport(options.transport);
  }
  let memory: MemoryRuntime | null = null;
  if (options.memory !== undefined && options.memory !== null) {
    memory = createMemoryRuntime({ provider: createBrowserMemoryProvider(options.memory) });
  }
  const host = createAgentHost({
    runId: options.runId,
    program: options.program ?? null,
    delegate,
    memory,
    limits: options.limits,
    policy: options.policy,
    onEvent: options.onEvent ?? null,
    hooks: options.hooks ?? null,
    telemetry: options.telemetry ?? null,
  });
  return Object.freeze({
    contract: 'operon.browser.agent' as const,
    runId: host.runId,
    hasMemory: host.hasMemory,
    host,
    memory,
    run: host.run,
    recall: host.recall,
    propose: host.propose,
  });
}
