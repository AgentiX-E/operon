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
//
// Proactive consultation and session context are optional host surfaces: when
// omitted the runtime is byte-for-byte the baseline loop. When present, a
// deterministic perception envelope gates proactive utterances (switch,
// spoken ledger, visibility/confidence, lexical prefilter, optional gate) and
// every memory call carries the closed session context.

import { PROACTIVE_REQUEST_SCHEMA, normalizeSessionContext, sessionIdProblem } from '@agentix-e/operon-specs';
import type { TelemetryPort } from '@agentix-e/operon-specs';
import { agent as __agent, observability as __observability } from '@agentix-e/operon-runtime/browser';
const {
  createAgentHost, createMemoryRuntime, createProactiveController, resolveProactiveSwitch,
  createSessionLedger, hash: runtimeHash,
} = __agent;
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
type PerceptionEnvelope = __agent.PerceptionEnvelope;
type ProactiveController = __agent.ProactiveController;
type ProactiveDecision = __agent.ProactiveDecision;
type ProactiveGate = __agent.ProactiveGate;
type SessionLedger = __agent.SessionLedger;
type PipelineHooks = __observability.PipelineHooks;
type TelemetrySink = __observability.TelemetrySink;

import { createBrowserMemoryProvider } from './memory.js';
import type { BrowserMemoryProviderOptions } from './memory.js';
import { createGatewayDelegateTransport } from './transport.js';
import type { BrowserDelegate, GatewayTransportOptions } from './transport.js';
import { BROWSER_ERRORS, BrowserError } from './errors.js';
import { buildEnvelope } from './perception.js';
import { createBrowserVision, resolveVisionSwitch } from './vision.js';
import type { BrowserVision, BrowserVisionOptions } from './vision.js';
import type { VisionOutcome } from './vision-provider.js';
import { captureSnapshot } from './snapshot-diff.js';
import type { FrameImage } from './dhash.js';
import type { BrowserSnapshot } from './snapshot-diff.js';

export type BrowserRecallScope = 'session' | 'cross-session' | 'all';

export interface BrowserProactiveOptions {
  readonly enabled?: boolean | string | number;
  readonly minConfidence?: number;
  readonly gate?: ProactiveGate;
}

export interface BrowserSessionOptions {
  readonly id?: string;
  readonly ledger?: SessionLedger;
  readonly recallScope?: BrowserRecallScope;
}

export interface BrowserAgentSession {
  readonly sessionId: string;
  readonly ledger: SessionLedger;
  readonly recallScope: BrowserRecallScope;
}

export interface BrowserPerceiveInput {
  readonly observation: unknown;
  readonly image?: FrameImage | null;
  readonly tick?: number;
}

export interface BrowserAgentRuntimeOptions {
  readonly runId: string;
  readonly program?: CompiledProgram | null;
  /** Host-provided delegate function, or a gateway transport descriptor. */
  readonly delegate?: BrowserDelegate;
  readonly transport?: GatewayTransportOptions;
  /** Near/far memory configuration; omit for a memory-less loop. */
  readonly memory?: BrowserMemoryProviderOptions | null;
  readonly proactive?: boolean | BrowserProactiveOptions | null;
  readonly session?: BrowserSessionOptions | null;
  readonly vision?: boolean | BrowserVisionOptions | null;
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
  readonly proactive: ProactiveController | null;
  readonly session: BrowserAgentSession | null;
  readonly vision: BrowserVision | null;
  run(options?: AgentHostRunOptions): Promise<AgentHostOutcome>;
  recall(input: unknown): Promise<MemoryRecallOutcome | null>;
  propose(input: unknown): Promise<MemoryProposeOutcome | null>;
  consult(input: unknown): Promise<ProactiveDecision | null>;
  annotateImage(input: unknown, request?: unknown): Promise<VisionOutcome | null>;
  perceive(input: unknown): PerceptionEnvelope | null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function configFail(message: string): never {
  throw new BrowserError(BROWSER_ERRORS.AGENT_CONFIG, message);
}


function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeProactiveOption(raw: unknown): {
  enabled: boolean;
  minConfidence?: number;
  gate?: ProactiveGate;
} | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) return { enabled: true };
  if (!isPlainObject(raw)) configFail('browser proactive must be a boolean or an options object');
  const allowed = ['enabled', 'minConfidence', 'gate'];
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) configFail(`browser proactive options have unknown fields: ${unknown.join(', ')}`);
  let enabled = true;
  if (raw.enabled !== undefined) {
    try {
      enabled = resolveProactiveSwitch(raw.enabled as boolean | string | number);
    } catch (error) {
      configFail(errorMessage(error));
    }
  }
  const result: { enabled: boolean; minConfidence?: number; gate?: ProactiveGate } = { enabled };
  if (raw.minConfidence !== undefined) {
    if (typeof raw.minConfidence !== 'number' || !Number.isFinite(raw.minConfidence)
      || raw.minConfidence < 0 || raw.minConfidence > 1) {
      configFail('browser proactive minConfidence must be in [0, 1]');
    }
    result.minConfidence = raw.minConfidence;
  }
  if (raw.gate !== undefined) {
    if (typeof raw.gate !== 'function') configFail('browser proactive gate must be a function');
    result.gate = raw.gate as ProactiveGate;
  }
  return result;
}

function normalizeVisionOption(raw: unknown): BrowserVision | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (typeof raw === 'boolean' || typeof raw === 'string' || typeof raw === 'number') {
    let enabled: boolean;
    try {
      enabled = resolveVisionSwitch(raw);
    } catch (error) {
      configFail(errorMessage(error));
    }
    if (!enabled) return null;
    return createBrowserVision({ enabled: true });
  }
  if (!isPlainObject(raw)) configFail('browser vision must be a boolean or an options object');
  try {
    return createBrowserVision(raw);
  } catch (error) {
    configFail(errorMessage(error));
  }
}

function normalizeSessionOption(raw: unknown, runId: string): BrowserAgentSession | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) configFail('browser session must be an object');
  const allowed = ['id', 'ledger', 'recallScope'];
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) configFail(`browser session options have unknown fields: ${unknown.join(', ')}`);
  let sessionId: string;
  if (raw.id === undefined) {
    sessionId = `session-${runtimeHash({ runId }).slice(0, 16)}`;
  } else {
    if (sessionIdProblem(raw.id) !== null) configFail('browser session id is invalid');
    sessionId = raw.id as string;
  }
  const scope = raw.recallScope === undefined ? 'all' : raw.recallScope;
  if (scope !== 'session' && scope !== 'cross-session' && scope !== 'all') {
    configFail('browser session recallScope must be session, cross-session or all');
  }
  let ledger: SessionLedger;
  if (raw.ledger === undefined) {
    ledger = createSessionLedger({});
  } else {
    if (!isPlainObject(raw.ledger)
      || typeof raw.ledger.append !== 'function'
      || typeof raw.ledger.recallContext !== 'function'
      || typeof raw.ledger.nextOrdinal !== 'function'
      || typeof raw.ledger.summary !== 'function') {
      configFail('browser session ledger must be a session ledger');
    }
    ledger = raw.ledger as unknown as SessionLedger;
  }
  return Object.freeze({ sessionId, ledger, recallScope: scope });
}

function mergeSessionContext(existing: unknown, context: unknown, what: string): unknown {
  if (existing === undefined || existing === null) return context;
  if (!isPlainObject(existing)) configFail(`browser ${what} context must be an object when a session is active`);
  return { ...existing, ...(context as Record<string, unknown>) };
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
    'runId', 'program', 'delegate', 'transport', 'memory', 'proactive', 'session', 'vision',
    'limits', 'policy', 'onEvent', 'hooks', 'telemetry',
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
  const session = normalizeSessionOption(options.session, options.runId as string);
  const vision = normalizeVisionOption(options.vision);
  const proactiveConfig = normalizeProactiveOption(options.proactive);
  let proactive: ProactiveController | null = null;
  if (proactiveConfig !== null) {
    proactive = createProactiveController({
      enabled: proactiveConfig.enabled,
      memory,
      sessionId: session === null ? 'default' : session.sessionId,
      ...(proactiveConfig.minConfidence === undefined ? {} : { minConfidence: proactiveConfig.minConfidence }),
      ...(proactiveConfig.gate === undefined ? {} : { gate: proactiveConfig.gate }),
    });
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
  let previousSnapshot: BrowserSnapshot | null = null;
  let previousImageDigest: string | null = null;
  let nextTick = 0;

  const recall = async (input: unknown): Promise<MemoryRecallOutcome | null> => {
    if (session === null || !isPlainObject(input)) return host.recall(input);
    const context = session.ledger.recallContext({ sessionId: session.sessionId, scope: session.recallScope });
    return host.recall({ ...input, context: mergeSessionContext(input.context, context, 'recall') });
  };

  const propose = async (input: unknown): Promise<MemoryProposeOutcome | null> => {
    if (session === null || !isPlainObject(input)) return host.propose(input);
    const context = normalizeSessionContext({
      sessionId: session.sessionId,
      turn: session.ledger.nextOrdinal(session.sessionId),
    });
    return host.propose({ ...input, context: mergeSessionContext(input.context, context, 'proposal') });
  };

  const consult = async (input: unknown): Promise<ProactiveDecision | null> => {
    if (proactive === null) return null;
    let prepared = input;
    if (isPlainObject(input)) {
      const copy: Record<string, unknown> = { ...input };
      if (copy.schema === undefined) copy.schema = PROACTIVE_REQUEST_SCHEMA;
      if (session !== null && copy.sessionId === undefined) copy.sessionId = session.sessionId;
      prepared = copy;
    }
    return proactive.consult(prepared);
  };

  const perceive = (input: unknown): PerceptionEnvelope | null => {
    if (!isPlainObject(input)) configFail('browser perceive input must be an object');
    const allowedInput = ['observation', 'image', 'tick'];
    const unknownInput = Object.keys(input).filter((key) => !allowedInput.includes(key));
    if (unknownInput.length > 0) configFail('browser perceive input has unknown fields');
    if (input.observation === undefined) configFail('browser perceive needs an observation');
    let tick: number;
    if (input.tick === undefined) {
      tick = nextTick;
    } else {
      if (!Number.isInteger(input.tick) || (input.tick as number) < 0) {
        configFail('browser perceive tick must be a non-negative integer');
      }
      tick = input.tick as number;
    }
    let snapshot: BrowserSnapshot;
    try {
      snapshot = captureSnapshot(input.observation);
    } catch (error) {
      configFail(errorMessage(error));
    }
    const image = input.image === undefined || input.image === null ? null : input.image as FrameImage;
    let envelope: PerceptionEnvelope | null;
    try {
      envelope = buildEnvelope({
        tick,
        previous: previousSnapshot,
        current: snapshot,
        image,
        previousImageDigest,
        hash: runtimeHash,
      });
    } catch (error) {
      configFail(errorMessage(error));
    }
    previousSnapshot = snapshot;
    if (envelope !== null && envelope.keyframe !== null && envelope.keyframe.changed) {
      previousImageDigest = envelope.keyframe.digest;
    }
    nextTick = tick + 1;
    return envelope;
  };

  const annotateImage = async (input: unknown, request?: unknown): Promise<VisionOutcome | null> => {
    if (vision === null) return null;
    return vision.annotate(input, request);
  };

  return Object.freeze({
    contract: 'operon.browser.agent' as const,
    runId: host.runId,
    hasMemory: host.hasMemory,
    host,
    memory,
    proactive,
    session,
    vision,
    run: host.run,
    recall,
    propose,
    consult,
    annotateImage,
    perceive,
  });
}
