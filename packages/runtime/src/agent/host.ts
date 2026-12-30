// Host-neutral agent host runtime.
//
// One kernel serves every host: a browser worker, a Node worker, a cluster
// member or a federation site. The host injects only the ports it owns — a
// delegate transport for server-authoritative effects, an optional memory
// runtime and optional policy hooks — and the kernel drives the pure loop
// primitives (`interpretStep`, `runGates`, `commitBatch`) with a deterministic
// trace.
//
// Dual-loop authority: the server journal is authoritative. A delegated effect
// carries a deterministic idempotency key derived from the run, the pc and the
// step digest; the server accepts or rejects it, and its receipt (position and
// digest) rebases the local journal. A stale server receipt (behind the local
// position) is a conflict, never a silent rollback. Delegation results are
// cached per operation key, so re-running the same program never repeats a
// server side effect.
//
// Bifurcated execution: a `fork` step splits work into local branches (pure
// `set`/`emit` steps run inside the host) and remote branches (`tool`/`run`
// effects delegated to the authority), in parallel or serial mode, and folds
// the results in declaration order. A local branch may itself contain nested
// `fork` steps, recursively up to `MAX_FORK_DEPTH`; every nested remote branch
// derives its idempotency key from the enclosing branch path so replays never
// collide, and the whole fork tree folds its authority receipts against one
// floor before a single CAS commit records the aggregate.
//
// The kernel never imports a runtime builtin: it is safe to bundle for a
// browser tab or a worker.

import { MEMORY_ERRORS } from '@agentix-e/operon-specs';
import type {
  JsonValue, TelemetryAttributes, TelemetryPort,
} from '@agentix-e/operon-specs';
import { createObservability } from '../observability/emit.js';
import type { PipelineHooks } from '../observability/hooks.js';
import type { Observability, ObservabilityIds } from '../observability/emit.js';
import type { TelemetrySink } from '../observability/trace.js';
import { commitBatch, interpretStep, runGates } from './loop.js';
import { hash } from './hash.js';
import type { AguiEvent, CompiledProgram, LoopState } from './types.js';
import type { MemoryRecallOutcome, MemoryProposeOutcome, MemoryRuntime } from './memory.js';

export const HOST_ERRORS = Object.freeze({
  CONFIG: 'E_AGENT_HOST_CONFIG',
  DELEGATE_FAILED: 'E_AGENT_HOST_DELEGATE_FAILED',
  DELEGATE_RESULT: 'E_AGENT_HOST_DELEGATE_RESULT',
  DELEGATION_BUDGET: 'E_AGENT_HOST_DELEGATION_BUDGET',
  AUTHORITY_STALE: 'E_AGENT_HOST_AUTHORITY_STALE',
  FORK_INPUT: 'E_AGENT_HOST_FORK_INPUT',
  FORK_MEMORY: 'E_AGENT_HOST_FORK_MEMORY',
  FORK_DEPTH: 'E_AGENT_HOST_FORK_DEPTH',
});

export const HOST_GENESIS = 'GENESIS';

/** Maximum number of nested `fork` levels accepted inside one fork tree. */
export const MAX_FORK_DEPTH = 8;

export class AgentHostError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AgentHostError';
    this.code = code;
    this.details = details;
  }
}

export interface AgentHostBudget {
  readonly maxSteps?: number;
  readonly maxToolCalls?: number;
  readonly maxDelegations?: number;
}

export interface AgentHostAuthority {
  readonly position: number;
  readonly digest: string;
}

export interface AgentHostDelegateRequest {
  readonly opId: string;
  readonly runId: string;
  readonly pc: number;
  readonly step: Readonly<Record<string, unknown>>;
  readonly effect: Readonly<Record<string, unknown>>;
}

/** One streamed assistant token segment returned by a delegate. */
export interface AgentHostDelegateMessage {
  readonly delta: string;
  readonly messageId?: string;
  readonly role?: string;
}

export interface AgentHostDelegateResult {
  readonly ok: boolean;
  readonly value?: JsonValue;
  readonly code?: string;
  readonly authority?: AgentHostAuthority;
  /**
   * Optional token segments for a successful delegated leaf. The host streams
   * each segment as a namespaced `TEXT_MESSAGE_CONTENT` event while the branch
   * runs; journal receipts stay `{ ok, value, authority }`.
   */
  readonly messages?: readonly AgentHostDelegateMessage[];
}

export type AgentHostDelegate = (request: AgentHostDelegateRequest) => unknown;

export interface AgentHostPolicy {
  allow(effect: unknown): boolean;
}

export interface AgentHostOptions {
  readonly runId: string;
  readonly program?: CompiledProgram | null;
  readonly delegate: AgentHostDelegate;
  readonly memory?: MemoryRuntime | null;
  readonly limits?: AgentHostBudget;
  readonly policy?: AgentHostPolicy | null;
  /**
   * Observer for branch lifecycle events. While a fork tree runs, every
   * branch — local or remote, top-level or nested — emits `RUN_STARTED` with
   * its fork-path `namespace`, then `STATE_SNAPSHOT` and `RUN_FINISHED`
   * (`completed`, or `failed` for a refused remote branch). Parallel branches
   * interleave; a throwing observer aborts the run before the fork commits.
   */
  readonly onEvent?: ((event: AguiEvent) => void) | null;
  /** Pipeline hook registry (`operon.pipeline.hooks/1`); omitted means lazy. */
  readonly hooks?: PipelineHooks | null;
  /** OTel-shaped telemetry port or sink; omitted means no records are sent. */
  readonly telemetry?: TelemetryPort | TelemetrySink | null;
}

export interface AgentHostRunOptions {
  readonly program?: CompiledProgram | null;
  readonly state?: unknown;
}

export interface AgentHostTraceEntry {
  readonly pc: number;
  readonly stepDigest: string;
  readonly effectType: string;
  readonly route: 'local' | 'delegated' | 'fork';
  readonly opId: string | null;
  readonly value: JsonValue;
  readonly position: number;
  readonly digest: string;
  readonly authority: AgentHostAuthority | null;
}

export interface AgentHostCounts {
  readonly steps: number;
  readonly delegated: number;
  readonly commits: number;
}

export type AgentHostStatus = 'completed' | 'refused' | 'failed';

export interface AgentHostOutcome {
  readonly ok: boolean;
  readonly status: AgentHostStatus;
  readonly code: string | null;
  readonly state: LoopState;
  readonly trace: readonly AgentHostTraceEntry[];
  readonly journal: AgentHostAuthority;
  readonly counts: AgentHostCounts;
}

export interface AgentHostRuntime {
  readonly contract: 'operon.agent.host';
  readonly runId: string;
  readonly hasMemory: boolean;
  run(options?: AgentHostRunOptions): Promise<AgentHostOutcome>;
  recall(input: unknown): Promise<MemoryRecallOutcome | null>;
  propose(input: unknown): Promise<MemoryProposeOutcome | null>;
}

interface HostConfig {
  readonly runId: string;
  readonly program: CompiledProgram | null;
  readonly delegate: AgentHostDelegate;
  readonly memory: MemoryRuntime | null;
  readonly limits: AgentHostBudget;
  readonly policy: AgentHostPolicy | null;
  readonly onEvent: ((event: AguiEvent) => void) | null;
  readonly hooks: PipelineHooks | null;
  readonly telemetry: TelemetryPort | TelemetrySink | null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function configFail(message: string, details: Record<string, unknown> = {}): never {
  throw new AgentHostError(HOST_ERRORS.CONFIG, message, details);
}

function isProgram(value: unknown): value is CompiledProgram {
  return isPlainObject(value)
    && typeof value.digest === 'string'
    && value.digest.trim().length > 0
    && Array.isArray(value.instructions);
}

function parseBudget(raw: unknown): AgentHostBudget {
  if (raw === undefined) return Object.freeze({});
  if (!isPlainObject(raw)) configFail('limits must be an object');
  const unknown = Object.keys(raw).filter((key) => !['maxSteps', 'maxToolCalls', 'maxDelegations'].includes(key));
  if (unknown.length > 0) configFail('limits have unknown fields', { unknown });
  const budget: Record<string, number> = {};
  for (const key of ['maxSteps', 'maxToolCalls', 'maxDelegations'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      configFail(`limits.${key} must be a non-negative integer`);
    }
    budget[key] = value;
  }
  return Object.freeze(budget);
}

function parseConfig(options: unknown): HostConfig {
  if (!isPlainObject(options)) configFail('createAgentHost needs an options object');
  const unknown = Object.keys(options)
    .filter((key) => !['runId', 'program', 'delegate', 'memory', 'limits', 'policy', 'onEvent', 'hooks', 'telemetry']
      .includes(key));
  if (unknown.length > 0) configFail('createAgentHost options have unknown fields', { unknown });
  const runId = options.runId;
  if (typeof runId !== 'string' || runId.trim().length === 0) configFail('runId must be a non-empty string');
  const program = options.program ?? null;
  if (program !== null && !isProgram(program)) configFail('program must be null or a compiled program');
  const delegate = options.delegate;
  if (typeof delegate !== 'function') configFail('delegate must be a function');
  const memory = options.memory ?? null;
  if (memory !== null) {
    if (!isPlainObject(memory) || memory.contract !== 'operon.memory.provider'
      || typeof memory.recall !== 'function' || typeof memory.propose !== 'function') {
      configFail('memory must be a memory runtime');
    }
  }
  const rawPolicy = options.policy ?? null;
  if (rawPolicy !== null && (!isPlainObject(rawPolicy) || typeof rawPolicy.allow !== 'function')) {
    configFail('policy must expose an allow function');
  }
  const rawOnEvent = options.onEvent ?? null;
  if (rawOnEvent !== null && typeof rawOnEvent !== 'function') {
    configFail('onEvent must be a function');
  }
  const rawHooks = options.hooks ?? null;
  if (rawHooks !== null && (!isPlainObject(rawHooks)
    || typeof rawHooks.emit !== 'function' || typeof rawHooks.decide !== 'function')) {
    configFail('hooks must be a pipeline hooks registry');
  }
  const rawTelemetry = options.telemetry ?? null;
  if (rawTelemetry !== null && (!isPlainObject(rawTelemetry) || typeof rawTelemetry.emit !== 'function')) {
    configFail('telemetry must be a telemetry port or sink');
  }
  return {
    runId,
    program,
    delegate: delegate as AgentHostDelegate,
    memory: memory as MemoryRuntime | null,
    limits: parseBudget(options.limits),
    policy: rawPolicy as AgentHostPolicy | null,
    onEvent: rawOnEvent as ((event: AguiEvent) => void) | null,
    hooks: rawHooks as PipelineHooks | null,
    telemetry: rawTelemetry as TelemetryPort | TelemetrySink | null,
  };
}

type ParsedDelegateResult =
  | {
    readonly ok: true;
    readonly value?: JsonValue;
    readonly authority?: AgentHostAuthority;
    readonly messages?: readonly AgentHostDelegateMessage[];
  }
  | { readonly ok: false; readonly code: string };

const DELEGATE_INVALID: ParsedDelegateResult = Object.freeze({
  ok: false,
  code: HOST_ERRORS.DELEGATE_RESULT,
});

function parseAuthority(raw: unknown): AgentHostAuthority | 'invalid' | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) return 'invalid';
  const position = raw.position;
  const digest = raw.digest;
  if (typeof position !== 'number' || !Number.isInteger(position) || position < 0) return 'invalid';
  if (typeof digest !== 'string' || digest.trim().length === 0) return 'invalid';
  return Object.freeze({ position, digest });
}

const DELEGATE_ROLES = Object.freeze(['user', 'assistant', 'system', 'tool']);

function parseDelegateMessages(raw: unknown): readonly AgentHostDelegateMessage[] | 'invalid' | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return 'invalid';
  const messages: AgentHostDelegateMessage[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return 'invalid';
    if (Object.keys(item).some((key) => !['delta', 'messageId', 'role'].includes(key))) return 'invalid';
    const delta = item.delta;
    if (typeof delta !== 'string' || delta.length === 0) return 'invalid';
    const messageId = item.messageId;
    if (messageId !== undefined && (typeof messageId !== 'string' || messageId.trim().length === 0)) return 'invalid';
    const role = item.role;
    if (role !== undefined && (typeof role !== 'string' || !DELEGATE_ROLES.includes(role))) return 'invalid';
    messages.push(Object.freeze({
      delta,
      ...(messageId !== undefined ? { messageId } : {}),
      ...(role !== undefined ? { role } : {}),
    }));
  }
  return Object.freeze(messages);
}

function parseDelegateResult(raw: unknown): ParsedDelegateResult {
  if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return DELEGATE_INVALID;
  const code = raw.code;
  if (code !== undefined && typeof code !== 'string') return DELEGATE_INVALID;
  if (!(raw.ok as boolean)) {
    const failure = code as string | undefined;
    return Object.freeze({ ok: false, code: failure === undefined ? HOST_ERRORS.DELEGATE_FAILED : failure });
  }
  const authority = parseAuthority(raw.authority);
  if (authority === 'invalid') return DELEGATE_INVALID;
  const messages = parseDelegateMessages(raw.messages);
  if (messages === 'invalid') return DELEGATE_INVALID;
  return Object.freeze({
    ok: true,
    ...(raw.value !== undefined ? { value: raw.value as JsonValue } : {}),
    ...(authority !== null ? { authority } : {}),
    ...(messages !== undefined ? { messages } : {}),
  });
}

const emptyState = (): LoopState => ({
  pc: 0,
  values: {},
  effects: [],
  steps: 0,
  toolCalls: 0,
  done: false,
});

type RefusalGate = 'step' | 'tool' | 'delegation' | 'budget';

const SAFE_ATTRIBUTE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SPAN_ERROR_CODE = /^E_[A-Z0-9_]+$/;

/** Codes become span/log attributes only when they fit the closed shape. */
function attributeCode(code: string | null | undefined): string | null {
  return typeof code === 'string' && SAFE_ATTRIBUTE_CODE.test(code) ? code : null;
}

function errorCodeAttribute(code: string | null | undefined): TelemetryAttributes {
  const safe = attributeCode(code);
  return safe === null ? {} : { 'operon.error_code': safe };
}

function spanErrorCode(code: string | null): string {
  return code !== null && SPAN_ERROR_CODE.test(code) ? code : 'E_RUN_FAILED';
}

function effectToolName(effect: Record<string, unknown>): string {
  const name = effect.type === 'tool' ? effect.tool : effect.ref;
  return typeof name === 'string' && SAFE_ATTRIBUTE_CODE.test(name) ? name : 'unknown';
}

function gateCategory(
  gate: 'budget' | 'policy' | 'approval' | 'verdict',
  effect: Record<string, unknown> | null,
): RefusalGate {
  if (gate === 'budget') return 'budget';
  return effect !== null && (effect.type === 'tool' || effect.type === 'run') ? 'tool' : 'step';
}

interface ForkMemoryRequest {
  readonly query: string;
  readonly ticket?: Record<string, unknown>;
}

/** Budget cost of one fork tree: every nested level is counted once. */
interface ForkCost {
  readonly localSteps: number;
  readonly toolCalls: number;
  readonly delegations: number;
  readonly needsMemory: boolean;
}

interface ForkLocalStep {
  readonly kind: 'step';
  readonly step: Record<string, unknown>;
}

interface ForkNestedStep {
  readonly kind: 'fork';
  readonly step: Record<string, unknown>;
  readonly effect: Record<string, unknown>;
  readonly fork: ForkPlan;
}

type LocalBranchStep = ForkLocalStep | ForkNestedStep;

interface ForkLocalBranch {
  readonly id: string;
  readonly side: 'local';
  readonly steps: readonly LocalBranchStep[];
}

interface ForkRemoteBranch {
  readonly id: string;
  readonly side: 'remote';
  readonly effect: Record<string, unknown>;
  /** Non-null when the remote branch carries a remote-only fork plan. */
  readonly fork: ForkPlan | null;
  readonly toolCalls: number;
}

type ForkBranch = ForkLocalBranch | ForkRemoteBranch;

interface ForkPlan {
  readonly mode: 'parallel' | 'serial';
  readonly branches: readonly ForkBranch[];
  readonly memory: ForkMemoryRequest | null;
  readonly cost: ForkCost;
}

type ForkParse<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string };

const forkInput = <T>(): ForkParse<T> => ({ ok: false, code: HOST_ERRORS.FORK_INPUT });

const NESTED_FORK_KEYS = Object.freeze(['kind', 'id', 'branches', 'mode', 'memory']);
const REMOTE_FORK_KEYS = Object.freeze(['type', 'mode', 'branches', 'memory']);

function parseForkMemory(raw: unknown): ForkMemoryRequest | null | 'invalid' {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) return 'invalid';
  if (Object.keys(raw).some((key) => key !== 'query' && key !== 'ticket')) return 'invalid';
  const query = raw.query;
  if (typeof query !== 'string' || query.trim().length === 0) return 'invalid';
  const ticket = raw.ticket;
  if (ticket === undefined) return { query };
  if (!isPlainObject(ticket)) return 'invalid';
  return { query, ticket };
}

function forkEffectOf(raw: Record<string, unknown>): Record<string, unknown> {
  const effect: Record<string, unknown> = { type: 'fork', branches: raw.branches };
  if (raw.mode !== undefined) effect.mode = raw.mode;
  if (raw.memory !== undefined) effect.memory = raw.memory;
  return effect;
}

function forkCostOf(branches: readonly ForkBranch[], hasMemory: boolean): ForkCost {
  let localSteps = 0;
  let toolCalls = 0;
  let delegations = 0;
  let needsMemory = hasMemory;
  for (const branch of branches) {
    if (branch.side === 'remote') {
      if (branch.fork === null) {
        delegations += 1;
        toolCalls += branch.toolCalls;
      } else {
        delegations += branch.fork.cost.delegations;
        toolCalls += branch.fork.cost.toolCalls;
      }
      continue;
    }
    for (const entry of branch.steps) {
      localSteps += 1;
      if (entry.kind === 'fork') {
        localSteps += entry.fork.cost.localSteps;
        toolCalls += entry.fork.cost.toolCalls;
        delegations += entry.fork.cost.delegations;
        needsMemory = needsMemory || entry.fork.cost.needsMemory;
      }
    }
  }
  return { localSteps, toolCalls, delegations, needsMemory };
}

function parseForkBody(raw: Record<string, unknown>, depth: number): ForkParse<ForkPlan> {
  const mode = raw.mode === undefined ? 'parallel' : raw.mode;
  if (mode !== 'parallel' && mode !== 'serial') return forkInput();
  const rawBranches = raw.branches;
  if (!Array.isArray(rawBranches) || rawBranches.length === 0) return forkInput();
  const branches: ForkBranch[] = [];
  const seen = new Set<string>();
  for (const item of rawBranches) {
    const branch = parseForkBranch(item, depth);
    if (!branch.ok) return branch;
    if (seen.has(branch.value.id)) return forkInput();
    seen.add(branch.value.id);
    branches.push(branch.value);
  }
  const memory = parseForkMemory(raw.memory);
  if (memory === 'invalid') return forkInput();
  return { ok: true, value: { mode, branches, memory, cost: forkCostOf(branches, memory !== null) } };
}

function parseForkBranch(raw: unknown, depth: number): ForkParse<ForkBranch> {
  if (!isPlainObject(raw)) return forkInput();
  if (Object.keys(raw).some((key) => !['id', 'side', 'steps', 'effect'].includes(key))) return forkInput();
  const id = raw.id;
  if (typeof id !== 'string' || id.trim().length === 0) return forkInput();
  if (raw.side === 'local') {
    if ('effect' in raw || !Array.isArray(raw.steps) || raw.steps.length === 0) return forkInput();
    const steps: LocalBranchStep[] = [];
    for (const subStep of raw.steps) {
      if (!isPlainObject(subStep)) return forkInput();
      if (subStep.kind === 'set' || subStep.kind === 'emit') {
        steps.push({ kind: 'step', step: subStep });
        continue;
      }
      if (subStep.kind !== 'fork') return forkInput();
      if (Object.keys(subStep).some((key) => !NESTED_FORK_KEYS.includes(key))) return forkInput();
      if (depth >= MAX_FORK_DEPTH) return { ok: false, code: HOST_ERRORS.FORK_DEPTH };
      const nested = parseForkBody(subStep, depth + 1);
      if (!nested.ok) return nested;
      steps.push({ kind: 'fork', step: subStep, effect: forkEffectOf(subStep), fork: nested.value });
    }
    return { ok: true, value: { id, side: 'local', steps } };
  }
  if (raw.side === 'remote') {
    if ('steps' in raw || !isPlainObject(raw.effect)) return forkInput();
    const effect = raw.effect;
    if (effect.type === 'tool' || effect.type === 'run') {
      return {
        ok: true,
        value: { id, side: 'remote', effect, fork: null, toolCalls: effect.type === 'tool' ? 1 : 0 },
      };
    }
    if (effect.type === 'fork') {
      if (Object.keys(effect).some((key) => !REMOTE_FORK_KEYS.includes(key))) return forkInput();
      if (depth >= MAX_FORK_DEPTH) return { ok: false, code: HOST_ERRORS.FORK_DEPTH };
      const nested = parseForkBody(effect, depth + 1);
      if (!nested.ok) return nested;
      if (nested.value.memory !== null) return forkInput();
      if (nested.value.branches.some((branch) => branch.side !== 'remote')) return forkInput();
      return {
        ok: true,
        value: { id, side: 'remote', effect, fork: nested.value, toolCalls: nested.value.cost.toolCalls },
      };
    }
    return forkInput();
  }
  return forkInput();
}

function parseForkEffect(effect: Record<string, unknown>): ForkParse<ForkPlan> {
  return parseForkBody(effect, 1);
}

/** Nested fork effects inside a local branch tree, in declaration order. */
function nestedForkEffects(plan: ForkPlan): Array<Record<string, unknown>> {
  const effects: Array<Record<string, unknown>> = [];
  const collectRemote = (remote: ForkPlan): void => {
    for (const branch of remote.branches as readonly ForkRemoteBranch[]) {
      if (branch.fork === null) effects.push(branch.effect);
      else collectRemote(branch.fork);
    }
  };
  for (const branch of plan.branches) {
    if (branch.side === 'remote') {
      if (branch.fork !== null) collectRemote(branch.fork);
      continue;
    }
    for (const entry of branch.steps) {
      if (entry.kind === 'step') continue;
      effects.push(entry.effect);
      effects.push(...nestedForkEffects(entry.fork));
    }
  }
  return effects;
}

/** Deterministic idempotency key for one remote branch; nested keys carry the path. */
function remoteBranchOpId(
  runId: string,
  pc: number,
  stepDigest: string,
  forkPath: readonly string[],
  branchId: string,
): string {
  return forkPath.length === 0
    ? hash({ runId, pc, stepDigest, branch: branchId, side: 'remote' })
    : hash({ runId, pc, stepDigest, path: forkPath, branch: branchId, side: 'remote' });
}

function finish(
  ok: boolean,
  status: AgentHostStatus,
  code: string | null,
  state: LoopState,
  trace: AgentHostTraceEntry[],
  journal: AgentHostAuthority,
  delegated: number,
  commits: number,
): AgentHostOutcome {
  const counts: AgentHostCounts = Object.freeze({ steps: state.steps, delegated, commits });
  return Object.freeze({
    ok,
    status,
    code,
    state,
    trace: Object.freeze([...trace]),
    journal,
    counts,
  });
}

/**
 * Create a host-neutral agent host runtime. The returned runtime can run a
 * compiled program any number of times; delegation results and commit receipts
 * are cached per operation key so a retry replays instead of repeating side
 * effects.
 */
export function createAgentHost(options: unknown): AgentHostRuntime {
  const config = parseConfig(options);
  const obs: Observability = createObservability({ hooks: config.hooks, telemetry: config.telemetry });
  const delegateCache = new Map<string, ParsedDelegateResult>();
  const commitSeen = new Map<string, { ok: true; replayed: boolean; position: number; digest: string }>();
  const limitsForGates = {
    ...(config.limits.maxSteps !== undefined ? { maxSteps: config.limits.maxSteps } : {}),
    ...(config.limits.maxToolCalls !== undefined ? { maxToolCalls: config.limits.maxToolCalls } : {}),
  };

  const invokeDelegate = async (request: AgentHostDelegateRequest): Promise<ParsedDelegateResult> => {
    let raw: unknown;
    try {
      raw = await config.delegate(request);
    } catch {
      return Object.freeze({ ok: false, code: HOST_ERRORS.DELEGATE_FAILED });
    }
    return parseDelegateResult(raw);
  };

  const memoryIds: ObservabilityIds = { runId: config.runId };

  const recallWithObservability = async (
    runtime: MemoryRuntime,
    request: unknown,
    ids: ObservabilityIds,
  ): Promise<MemoryRecallOutcome> => {
    obs.event('memory.recall.before', { 'operon.memory.op': 'recall' }, ids);
    let outcome: MemoryRecallOutcome;
    try {
      outcome = await runtime.recall(request);
    } catch (error) {
      obs.metric('operon.memory.operations', 1, { 'operon.memory.op': 'recall', 'operon.outcome': 'error' });
      obs.event('memory.recall.after', { 'operon.memory.op': 'recall', 'operon.outcome': 'error' }, ids);
      throw error;
    }
    const outcomeName = outcome.ok ? 'ok' : 'error';
    obs.metric('operon.memory.operations', 1, { 'operon.memory.op': 'recall', 'operon.outcome': outcomeName });
    obs.event('memory.recall.after', {
      'operon.memory.op': 'recall', 'operon.outcome': outcomeName, ...errorCodeAttribute(outcome.ok ? null : outcome.code),
    }, ids);
    return outcome;
  };

  const runLoop = async (
    program: CompiledProgram | null,
    initialState: LoopState,
    ids: ObservabilityIds,
  ): Promise<AgentHostOutcome> => {
    const instructions = program === null ? [] : program.instructions;
    let state = initialState;
    let journal: AgentHostAuthority = Object.freeze({ position: 0, digest: HOST_GENESIS });
    // The authority sequence is the server's own monotonic journal, not the
    // browser's local step counter: a run may commit local steps the server
    // never sees, so comparing an authority position to a local receipt would
    // reject the first delegated step after any local step. The first receipt
    // must record at least position 1 (the delegated effect itself), and every
    // later receipt may not move behind the last accepted authority.
    let authorityFloor = 1;
    const trace: AgentHostTraceEntry[] = [];
    let delegated = 0;
    let commits = 0;

    while (state.done !== true && state.pc < instructions.length) {
      const pc = state.pc;
      const step = instructions[pc]!;
      const stepDigest = hash(step);
      const stepAttributes: TelemetryAttributes = {
        'operon.step.index': pc,
        'operon.step.kind': attributeCode(step.kind) ?? 'unknown',
      };
      obs.event('agent.step.before', stepAttributes, ids);
      const interpreted = interpretStep(state, step, program);
      if (interpreted.fault !== null) {
        obs.event('agent.step.after', {
          ...stepAttributes, 'operon.outcome': 'error', 'operon.error_code': interpreted.fault,
        }, ids);
        return finish(false, 'failed', interpreted.fault, interpreted.state, trace, journal, delegated, commits);
      }
      obs.event('agent.gate.before', stepAttributes, ids);
      const gates = runGates({
        state: interpreted.state,
        effect: interpreted.effect as Record<string, unknown>,
        limits: limitsForGates,
        policy: config.policy,
      });
      if (!gates.ok) {
        const refusal = gates.first!;
        obs.metric('operon.agent.gate.refusals', 1, {
          'operon.gate': gateCategory(refusal.gate, interpreted.effect as Record<string, unknown>),
          'operon.error_code': refusal.code,
        });
        const refusedAttributes: TelemetryAttributes = {
          ...stepAttributes, 'operon.outcome': 'refused', 'operon.error_code': refusal.code,
        };
        obs.event('agent.gate.after', refusedAttributes, ids);
        obs.event('agent.step.after', refusedAttributes, ids);
        return finish(false, 'refused', gates.first!.code, interpreted.state, trace, journal, delegated, commits);
      }
      obs.event('agent.gate.after', { ...stepAttributes, 'operon.outcome': 'ok' }, ids);
      const effect = interpreted.effect as Record<string, unknown>;
      if (effect.type === 'fork') {
        const parsed = parseForkEffect(effect);
        if (!parsed.ok) {
          obs.event('agent.step.after', {
            ...stepAttributes, 'operon.outcome': 'error', 'operon.error_code': parsed.code,
          }, ids);
          return finish(false, 'failed', parsed.code, interpreted.state, trace, journal, delegated, commits);
        }
        const fork = parsed.value;
        if (fork.cost.needsMemory && config.memory === null) {
          obs.event('agent.step.after', {
            ...stepAttributes, 'operon.outcome': 'error', 'operon.error_code': HOST_ERRORS.FORK_MEMORY,
          }, ids);
          return finish(false, 'failed', HOST_ERRORS.FORK_MEMORY, interpreted.state, trace, journal, delegated, commits);
        }
        const branchGates = runGates({
          state: {
            steps: interpreted.state.steps + fork.cost.localSteps,
            toolCalls: interpreted.state.toolCalls + fork.cost.toolCalls,
          },
          limits: limitsForGates,
        });
        if (!branchGates.ok) {
          const refusal = branchGates.first!;
          obs.metric('operon.agent.gate.refusals', 1, {
            'operon.gate': gateCategory(refusal.gate, null), 'operon.error_code': refusal.code,
          });
          const refusedAttributes: TelemetryAttributes = {
            ...stepAttributes, 'operon.outcome': 'refused', 'operon.error_code': refusal.code,
          };
          obs.event('agent.gate.after', refusedAttributes, ids);
          obs.event('agent.step.after', refusedAttributes, ids);
          return finish(false, 'refused', branchGates.first!.code, interpreted.state, trace, journal, delegated, commits);
        }
        if (config.limits.maxDelegations !== undefined
          && delegated + fork.cost.delegations > config.limits.maxDelegations) {
          obs.metric('operon.agent.gate.refusals', 1, {
            'operon.gate': 'delegation', 'operon.error_code': HOST_ERRORS.DELEGATION_BUDGET,
          });
          obs.event('agent.step.after', {
            ...stepAttributes, 'operon.outcome': 'refused', 'operon.error_code': HOST_ERRORS.DELEGATION_BUDGET,
          }, ids);
          return finish(false, 'refused', HOST_ERRORS.DELEGATION_BUDGET, interpreted.state, trace, journal, delegated, commits);
        }
        let deniedEffect: Record<string, unknown> | null = null;
        if (config.policy !== null) {
          for (const nestedEffect of nestedForkEffects(fork)) {
            if (!config.policy.allow(nestedEffect)) {
              deniedEffect = nestedEffect;
              break;
            }
          }
        }
        if (deniedEffect !== null) {
          obs.metric('operon.agent.gate.refusals', 1, {
            'operon.gate': gateCategory('policy', deniedEffect), 'operon.error_code': 'E_GATE_POLICY',
          });
          obs.event('agent.step.after', {
            ...stepAttributes, 'operon.outcome': 'refused', 'operon.error_code': 'E_GATE_POLICY',
          }, ids);
          return finish(false, 'refused', 'E_GATE_POLICY', interpreted.state, trace, journal, delegated, commits);
        }
        const floor = authorityFloor;
        const nextDelegated = delegated + fork.cost.delegations;
        const results = new Map<string, ParsedDelegateResult>();
        const memoryRuntime = config.memory;

        const emitEvent = (event: AguiEvent): void => {
          if (config.onEvent !== null) config.onEvent(event);
        };

        const recallMemory = (request: ForkMemoryRequest): Promise<MemoryRecallOutcome | null> => recallWithObservability(
          memoryRuntime as MemoryRuntime, request, ids,
        ).catch((): MemoryRecallOutcome => Object.freeze({
          ok: false as const,
          degraded: true as const,
          code: MEMORY_ERRORS.PROVIDER_FAILED,
          cause: null,
        }));

        const dispatchRemote = async (
          forkPath: readonly string[],
          branchId: string,
          branchEffect: Record<string, unknown>,
        ): Promise<ParsedDelegateResult> => {
          const opId = remoteBranchOpId(config.runId, pc, stepDigest, forkPath, branchId);
          const cached = delegateCache.get(opId);
          const result = cached ?? await invokeDelegate({
            opId,
            runId: config.runId,
            pc,
            step: forkPath.length === 0
              ? { ...step, branch: branchId }
              : { ...step, branch: branchId, path: [...forkPath] },
            effect: branchEffect,
          });
          if (cached === undefined) delegateCache.set(opId, result);
          results.set(opId, result);
          return result;
        };

        const emitBranchMessages = (namespace: readonly string[], result: ParsedDelegateResult): void => {
          if (!result.ok || result.messages === undefined) return;
          const fallbackId = namespace.join('/');
          for (const message of result.messages) {
            emitEvent({
              type: 'TEXT_MESSAGE_CONTENT',
              runId: config.runId,
              namespace,
              messageId: message.messageId ?? fallbackId,
              role: message.role ?? 'assistant',
              delta: message.delta,
            });
          }
        };

        interface RemoteForkOutcome {
          readonly value: JsonValue;
          readonly failed: boolean;
        }

        /**
         * Expand a remote-only fork plan into leaf delegations. Leaves keep
         * path-scoped idempotency keys (`[...planPath, 'fork.<index>', id]`)
         * and namespaced lifecycle events; the plan folds its branch records
         * in declaration order into the same fork aggregate schema.
         */
        const executeRemoteFork = async (
          plan: ForkPlan,
          planPath: readonly string[],
        ): Promise<RemoteForkOutcome> => {
          const branches = plan.branches as readonly ForkRemoteBranch[];
          const runBranch = async (
            branch: ForkRemoteBranch,
            index: number,
          ): Promise<{ readonly record: Record<string, JsonValue>; readonly failed: boolean }> => {
            const leafPath = [...planPath, `fork.${index}`];
            const namespace = [...leafPath, branch.id];
            emitEvent({ type: 'RUN_STARTED', runId: config.runId, namespace });
            if (branch.fork !== null) {
              const nested = await executeRemoteFork(branch.fork, namespace);
              const record = { id: branch.id, side: 'remote', value: nested.value } as Record<string, JsonValue>;
              emitEvent({
                type: 'STATE_SNAPSHOT', runId: config.runId, namespace, snapshot: record as unknown as JsonValue,
              });
              emitEvent({
                type: 'RUN_FINISHED', runId: config.runId, namespace,
                status: nested.failed ? 'failed' : 'completed',
              });
              return { record, failed: nested.failed };
            }
            const result = await dispatchRemote(leafPath, branch.id, branch.effect);
            emitBranchMessages(namespace, result);
            const record = {
              id: branch.id,
              side: 'remote',
              opId: remoteBranchOpId(config.runId, pc, stepDigest, leafPath, branch.id),
              value: result.ok ? (result.value ?? null) : null,
            } as Record<string, JsonValue>;
            emitEvent({
              type: 'STATE_SNAPSHOT', runId: config.runId, namespace, snapshot: record as unknown as JsonValue,
            });
            emitEvent({
              type: 'RUN_FINISHED', runId: config.runId, namespace,
              status: result.ok ? 'completed' : 'failed',
            });
            return { record, failed: !result.ok };
          };
          const entries: Array<{ readonly record: Record<string, JsonValue>; readonly failed: boolean }> = [];
          if (plan.mode === 'parallel') {
            entries.push(...await Promise.all(branches.map((branch, index) => runBranch(branch, index))));
          } else {
            for (let index = 0; index < branches.length; index += 1) {
              entries.push(await runBranch(branches[index]!, index));
            }
          }
          const value = {
            schema: 'operon.agent.fork/1',
            mode: plan.mode,
            branches: entries.map((entry) => entry.record),
            memory: null,
          } as unknown as JsonValue;
          return { value, failed: entries.some((entry) => entry.failed) };
        };

        const executeFork = async (plan: ForkPlan, forkPath: readonly string[]): Promise<JsonValue> => {
          const memoryTask: Promise<MemoryRecallOutcome | null> = plan.memory === null
            ? Promise.resolve(null)
            : recallMemory(plan.memory);
          const executeBranch = async (branch: ForkBranch): Promise<Record<string, JsonValue>> => {
            const namespace = [...forkPath, branch.id];
            if (branch.side === 'remote') {
              emitEvent({ type: 'RUN_STARTED', runId: config.runId, namespace });
              if (branch.fork !== null) {
                const expanded = await executeRemoteFork(branch.fork, namespace);
                const record = {
                  id: branch.id,
                  side: 'remote',
                  value: expanded.value,
                } as Record<string, JsonValue>;
                emitEvent({
                  type: 'STATE_SNAPSHOT', runId: config.runId, namespace, snapshot: record as unknown as JsonValue,
                });
                emitEvent({
                  type: 'RUN_FINISHED', runId: config.runId, namespace,
                  status: expanded.failed ? 'failed' : 'completed',
                });
                return record;
              }
              const result = await dispatchRemote(forkPath, branch.id, branch.effect);
              emitBranchMessages(namespace, result);
              const record = {
                id: branch.id,
                side: 'remote',
                opId: remoteBranchOpId(config.runId, pc, stepDigest, forkPath, branch.id),
                value: result.ok ? (result.value ?? null) : null,
              } as Record<string, JsonValue>;
              emitEvent({
                type: 'STATE_SNAPSHOT', runId: config.runId, namespace, snapshot: record as unknown as JsonValue,
              });
              emitEvent({
                type: 'RUN_FINISHED', runId: config.runId, namespace,
                status: result.ok ? 'completed' : 'failed',
              });
              return record;
            }
            emitEvent({ type: 'RUN_STARTED', runId: config.runId, namespace });
            let branchState = emptyState();
            for (let index = 0; index < branch.steps.length; index += 1) {
              const entry = branch.steps[index]!;
              const interpretedSub = interpretStep(branchState, entry.step, null);
              if (entry.kind === 'step') {
                branchState = interpretedSub.state;
                continue;
              }
              const nested = await executeFork(entry.fork, [...forkPath, branch.id, `fork.${index}`]);
              branchState = {
                ...interpretedSub.state,
                values: { ...interpretedSub.state.values, [`fork.${index}`]: nested },
                steps: interpretedSub.state.steps + entry.fork.cost.localSteps,
              };
            }
            const value = {
              values: branchState.values,
              effects: branchState.effects,
              steps: branchState.steps,
            } as unknown as JsonValue;
            const record = { id: branch.id, side: 'local', value } as Record<string, JsonValue>;
            emitEvent({
              type: 'STATE_SNAPSHOT', runId: config.runId, namespace, snapshot: record as unknown as JsonValue,
            });
            emitEvent({ type: 'RUN_FINISHED', runId: config.runId, namespace, status: 'completed' });
            return record;
          };
          const branchValues: Array<Record<string, JsonValue>> = [];
          if (plan.mode === 'parallel') {
            branchValues.push(...await Promise.all(plan.branches.map((branch) => executeBranch(branch))));
          } else {
            for (const branch of plan.branches) branchValues.push(await executeBranch(branch));
          }
          const memoryOutcome = await memoryTask;
          return {
            schema: 'operon.agent.fork/1',
            mode: plan.mode,
            branches: branchValues,
            memory: memoryOutcome as unknown as JsonValue,
          } as unknown as JsonValue;
        };

        const aggregate = await executeFork(fork, []);
        const receipts: Array<{ readonly result: ParsedDelegateResult }> = [];
        const collectRemoteForkReceipts = (plan: ForkPlan, planPath: readonly string[]): void => {
          const branches = plan.branches as readonly ForkRemoteBranch[];
          for (let index = 0; index < branches.length; index += 1) {
            const branch = branches[index]!;
            const namespace = [...planPath, `fork.${index}`, branch.id];
            if (branch.fork !== null) {
              collectRemoteForkReceipts(branch.fork, namespace);
              continue;
            }
            const opId = remoteBranchOpId(config.runId, pc, stepDigest, [...planPath, `fork.${index}`], branch.id);
            receipts.push({ result: results.get(opId) as ParsedDelegateResult });
          }
        };
        const collectReceipts = (plan: ForkPlan, planPath: readonly string[]): void => {
          for (const branch of plan.branches) {
            if (branch.side === 'remote') {
              if (branch.fork !== null) {
                collectRemoteForkReceipts(branch.fork, [...planPath, branch.id]);
                continue;
              }
              const opId = remoteBranchOpId(config.runId, pc, stepDigest, planPath, branch.id);
              receipts.push({ result: results.get(opId) as ParsedDelegateResult });
              continue;
            }
            for (let index = 0; index < branch.steps.length; index += 1) {
              const entry = branch.steps[index]!;
              if (entry.kind === 'fork') {
                collectReceipts(entry.fork, [...planPath, branch.id, `fork.${index}`]);
              }
            }
          }
        };
        collectReceipts(fork, []);
        let maxAuthority: AgentHostAuthority | null = null;
        for (const receipt of receipts) {
          if (!receipt.result.ok) continue;
          const authority = receipt.result.authority ?? null;
          if (authority === null) continue;
          if (authority.position < floor) {
            obs.event('agent.step.after', {
              ...stepAttributes, 'operon.outcome': 'error', 'operon.error_code': HOST_ERRORS.AUTHORITY_STALE,
            }, ids);
            return finish(false, 'failed', HOST_ERRORS.AUTHORITY_STALE, interpreted.state, trace, journal, nextDelegated, commits);
          }
          if (maxAuthority === null || authority.position > maxAuthority.position) maxAuthority = authority;
        }
        const partialJournal = maxAuthority ?? journal;
        for (const receipt of receipts) {
          if (!receipt.result.ok) {
            obs.event('agent.step.after', {
              ...stepAttributes,
              'operon.outcome': 'error',
              'operon.error_code': attributeCode(receipt.result.code) ?? HOST_ERRORS.DELEGATE_FAILED,
            }, ids);
            return finish(false, 'failed', receipt.result.code, interpreted.state, trace, partialJournal, nextDelegated, commits);
          }
        }
        const nextState: LoopState = {
          ...interpreted.state,
          values: { ...interpreted.state.values, [`step.${pc}`]: aggregate },
          steps: interpreted.state.steps + fork.cost.localSteps,
          toolCalls: interpreted.state.toolCalls + fork.cost.toolCalls,
        };
        const receipt = commitBatch({
          state: journal,
          expectedPosition: journal.position,
          batch: [{ pc, stepDigest, route: 'fork', effect, value: aggregate }],
          idempotencyKey: hash({ runId: config.runId, pc, stepDigest }),
          seen: commitSeen,
        }) as Extract<ReturnType<typeof commitBatch>, { ok: true }>;
        commits += 1;
        let entryAuthority: AgentHostAuthority | null = null;
        if (maxAuthority !== null) {
          entryAuthority = maxAuthority;
          authorityFloor = maxAuthority.position;
          journal = maxAuthority;
        } else {
          journal = Object.freeze({ position: receipt.position, digest: receipt.digest });
        }
        trace.push(Object.freeze({
          pc,
          stepDigest,
          effectType: effect.type as string,
          route: 'fork',
          opId: null,
          value: aggregate,
          position: receipt.position,
          digest: receipt.digest,
          authority: entryAuthority,
        }));
        delegated = nextDelegated;
        state = nextState;
        obs.event('agent.step.after', { ...stepAttributes, 'operon.outcome': 'done' }, ids);
        continue;
      }
      const routed = effect.type === 'tool' || effect.type === 'run' ? 'delegated' : 'local';
      let value: JsonValue = null;
      let authority: AgentHostAuthority | null = null;
      let opId: string | null = null;
      if (routed === 'delegated') {
        const toolAttributes: TelemetryAttributes = {
          'operon.tool.name': effectToolName(effect),
          'operon.tool.source': 'gateway',
        };
        const verdict = obs.veto('agent.tool.before', toolAttributes, ids);
        if (!verdict.allow) {
          obs.metric('operon.agent.gate.refusals', 1, {
            'operon.gate': 'tool', 'operon.error_code': verdict.code,
          });
          const refusedAttributes: TelemetryAttributes = {
            ...stepAttributes, 'operon.outcome': 'refused', 'operon.error_code': verdict.code,
          };
          obs.event('agent.tool.after', { ...toolAttributes, 'operon.outcome': 'refused' }, ids);
          obs.event('agent.step.after', refusedAttributes, ids);
          return finish(false, 'refused', verdict.code, interpreted.state, trace, journal, delegated, commits);
        }
        if (config.limits.maxDelegations !== undefined && delegated >= config.limits.maxDelegations) {
          obs.metric('operon.agent.gate.refusals', 1, {
            'operon.gate': 'delegation', 'operon.error_code': HOST_ERRORS.DELEGATION_BUDGET,
          });
          obs.event('agent.step.after', {
            ...stepAttributes, 'operon.outcome': 'refused', 'operon.error_code': HOST_ERRORS.DELEGATION_BUDGET,
          }, ids);
          return finish(false, 'refused', HOST_ERRORS.DELEGATION_BUDGET, interpreted.state, trace, journal, delegated, commits);
        }
        delegated += 1;
        opId = hash({ runId: config.runId, pc, stepDigest });
        const cached = delegateCache.get(opId);
        const delegateStartedAt = obs.now();
        const result = cached ?? await invokeDelegate({ opId, runId: config.runId, pc, step, effect });
        const delegateSeconds = Math.max(0, obs.now() - delegateStartedAt) / 1000;
        if (cached === undefined) delegateCache.set(opId, result);
        const toolOutcome = result.ok ? 'ok' : 'error';
        obs.metric('operon.tool.calls', 1, { 'operon.tool.source': 'gateway', 'operon.outcome': toolOutcome });
        obs.metric('operon.tool.duration', delegateSeconds, {
          'operon.tool.source': 'gateway', 'operon.outcome': toolOutcome,
        });
        obs.event('agent.tool.after', {
          ...toolAttributes,
          'operon.outcome': toolOutcome,
          ...errorCodeAttribute(result.ok ? null : result.code),
        }, ids);
        if (!result.ok) {
          obs.event('agent.step.after', {
            ...stepAttributes,
            'operon.outcome': 'error',
            'operon.error_code': attributeCode(result.code) ?? HOST_ERRORS.DELEGATE_FAILED,
          }, ids);
          return finish(false, 'failed', result.code, interpreted.state, trace, journal, delegated, commits);
        }
        value = result.value ?? null;
        authority = result.authority ?? null;
      }
      const nextState: LoopState = routed === 'delegated'
        ? { ...interpreted.state, values: { ...interpreted.state.values, [`step.${pc}`]: value } }
        : interpreted.state;
      // commitBatch cannot refuse here by construction: expectedPosition is the
      // journal position and the batch always carries the step, so the CAS
      // precondition holds. Conflict semantics stay tested in loop.test.ts.
      const receipt = commitBatch({
        state: journal,
        expectedPosition: journal.position,
        batch: [{ pc, stepDigest, route: routed, effect, value }],
        idempotencyKey: hash({ runId: config.runId, pc, stepDigest }),
        seen: commitSeen,
      }) as Extract<ReturnType<typeof commitBatch>, { ok: true }>;
      commits += 1;
      let entryAuthority: AgentHostAuthority | null = null;
      if (authority !== null) {
        if (authority.position < authorityFloor) {
          obs.event('agent.step.after', {
            ...stepAttributes, 'operon.outcome': 'error', 'operon.error_code': HOST_ERRORS.AUTHORITY_STALE,
          }, ids);
          return finish(false, 'failed', HOST_ERRORS.AUTHORITY_STALE, nextState, trace, journal, delegated, commits);
        }
        entryAuthority = authority;
        authorityFloor = authority.position;
        journal = authority;
      } else {
        journal = Object.freeze({ position: receipt.position, digest: receipt.digest });
      }
      trace.push(Object.freeze({
        pc,
        stepDigest,
        effectType: effect.type as string,
        route: routed,
        opId,
        value,
        position: receipt.position,
        digest: receipt.digest,
        authority: entryAuthority,
      }));
      state = nextState;
      obs.event('agent.step.after', { ...stepAttributes, 'operon.outcome': 'done' }, ids);
    }
    return finish(true, 'completed', null, state, trace, journal, delegated, commits);
  };

  const run = async (runOptions: unknown = {}): Promise<AgentHostOutcome> => {
    if (!isPlainObject(runOptions)) configFail('run options must be an object');
    const unknown = Object.keys(runOptions).filter((key) => key !== 'program' && key !== 'state');
    if (unknown.length > 0) configFail('run options have unknown fields', { unknown });
    const programOption = runOptions.program;
    if (programOption !== undefined && programOption !== null && !isProgram(programOption)) {
      configFail('program must be null or a compiled program');
    }
    const program = programOption === undefined ? config.program : (programOption as CompiledProgram | null);
    const initial = runOptions.state === undefined ? emptyState() : runOptions.state;
    if (!isPlainObject(initial)) configFail('state must be an object');
    const startedAt = obs.now();
    const traceId = obs.telemetry.traceId();
    const spanId = obs.telemetry.spanId();
    const ids: ObservabilityIds = { runId: config.runId, traceId, spanId };
    obs.event('agent.run.before', { 'operon.run.kind': 'agent.host' }, ids);
    const outcome = await runLoop(program, initial as unknown as LoopState, ids);
    const outcomeName = outcome.status === 'completed' ? 'done' : outcome.status === 'refused' ? 'refused' : 'error';
    const runAttributes: TelemetryAttributes = {
      'operon.agent.outcome': outcomeName, ...errorCodeAttribute(outcome.code),
    };
    obs.metric('operon.agent.steps', outcome.counts.steps, { 'operon.agent.outcome': outcomeName });
    obs.span({
      kind: 'span',
      traceId,
      spanId,
      parentSpanId: null,
      name: 'operon.run',
      spanKind: 'internal',
      startEpochMs: startedAt,
      durationMs: Math.max(0, obs.now() - startedAt),
      status: outcome.ok ? 'ok' : 'error',
      ...(outcome.ok ? {} : { errorCode: spanErrorCode(outcome.code) }),
      attributes: { 'operon.surface': 'agent', 'operon.run.kind': 'agent.host', ...errorCodeAttribute(outcome.code) },
    });
    obs.event('agent.run.after', runAttributes, ids);
    return outcome;
  };

  const proposeWithObservability = async (input: unknown): Promise<MemoryProposeOutcome | null> => {
    const runtime = config.memory;
    if (runtime === null) return null;
    const verdict = obs.veto('memory.propose.before', { 'operon.memory.op': 'propose' }, memoryIds);
    if (!verdict.allow) {
      obs.metric('operon.memory.operations', 1, { 'operon.memory.op': 'propose', 'operon.outcome': 'error' });
      obs.event('memory.propose.after', {
        'operon.memory.op': 'propose', 'operon.outcome': 'refused', ...errorCodeAttribute(verdict.code),
      }, memoryIds);
      return Object.freeze({ ok: false, degraded: true, code: verdict.code, cause: 'hook-denied' });
    }
    let outcome: MemoryProposeOutcome;
    try {
      outcome = await runtime.propose(input);
    } catch (error) {
      obs.metric('operon.memory.operations', 1, { 'operon.memory.op': 'propose', 'operon.outcome': 'error' });
      obs.event('memory.propose.after', { 'operon.memory.op': 'propose', 'operon.outcome': 'error' }, memoryIds);
      throw error;
    }
    const outcomeName = outcome.ok ? 'ok' : 'error';
    obs.metric('operon.memory.operations', 1, { 'operon.memory.op': 'propose', 'operon.outcome': outcomeName });
    obs.event('memory.propose.after', {
      'operon.memory.op': 'propose', 'operon.outcome': outcomeName, ...errorCodeAttribute(outcome.ok ? null : outcome.code),
    }, memoryIds);
    return outcome;
  };

  return Object.freeze({
    contract: 'operon.agent.host' as const,
    runId: config.runId,
    hasMemory: config.memory !== null,
    run,
    recall: async (input: unknown): Promise<MemoryRecallOutcome | null> => (
      config.memory === null ? null : recallWithObservability(config.memory, input, memoryIds)
    ),
    propose: proposeWithObservability,
  });
}
