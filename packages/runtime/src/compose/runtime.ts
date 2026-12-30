// Host-neutral composition root of the six engines.
//
// Every host (browser, node, cluster, federation, or an application's own
// host) supplies only an environment: a sandbox registry, an optional durable
// journal, the host's workflow functions and the optional ports (skills,
// memory, oak, limits). This module creates the workflow runtime, worker and
// clients, adapts the sandbox gateway and the skill wiki to the specs port
// contracts, wires them into the agent and returns the assembled runtime. No
// host is imported here and nothing here is host-specific.
//
// The engine directories never import each other and never import this layer;
// `compose/` is the only module inside runtime that crosses engine boundaries.

import type {
  AgentConfig, IWorkflowClient, JsonValue, MemoryPort, OakKernelPort, SandboxProvider, SkillIndex, TelemetryPort,
} from '@agentix-e/operon-specs';
import { createAgent } from '../agent/assembly.js';
import { BehaviorLog } from '../agent/history.js';
import type { Definition, FrozenAgent } from '../agent/types.js';
import { createObservability } from '../observability/emit.js';
import type { Observability } from '../observability/emit.js';
import type { PipelineHooks } from '../observability/hooks.js';
import type { TelemetrySink } from '../observability/trace.js';
import type { SkillWiki } from '../skills/wiki.js';
import { createWorkflowClient, toAsyncWorkflowClient } from '../workflow/client.js';
import type { DriveOptions, StartOptions, WorkflowClient } from '../workflow/client.js';
import type { Journal } from '../workflow/journal.js';
import { createRuntime } from '../workflow/runtime.js';
import type { DurableRuntime } from '../workflow/runtime.js';
import { ISOLATED_EXECUTOR_KEY } from '../workflow/types.js';
import type { FunctionRegistry } from '../workflow/types.js';
import { createWorker } from '../workflow/worker.js';
import type { Worker, WorkerRun } from '../workflow/worker.js';
import { ComposeError, COMPOSE_ERRORS } from './errors.js';
import { createIsolatedExecutor } from './isolated.js';
import { planToWorkflowDefinition } from './plan.js';
import { createSandboxPort, createSkillIndexPort } from './ports.js';
import type { SandboxEnvironment } from './ports.js';

export interface OperonEnvironment {
  /** Sandbox registry and the provider this runtime executes `run` effects on. */
  readonly sandbox: SandboxEnvironment;
  /** Durable workflow journal; defaults to the in-memory journal. */
  readonly journal?: Journal;
  /** Initial epoch fence value; defaults to the journal's epoch. */
  readonly epoch?: number;
  /** Host functions a workflow `call` may resolve. */
  readonly functions?: FunctionRegistry;
  readonly workerId?: string;
  readonly leaseTicks?: number;
  readonly nowTick?: number;
  /** Behaviour history; defaults to a fresh in-memory `BehaviorLog`. */
  readonly history?: BehaviorLog;
  /** Skill wiki exposed to the agent as `SkillIndex`. */
  readonly skills?: SkillWiki;
  readonly memory?: MemoryPort;
  readonly oak?: OakKernelPort;
  readonly limits?: AgentConfig['limits'];
  /** Host pipeline hook registry; omitted means no hook delivery. */
  readonly hooks?: PipelineHooks | null;
  /** Host telemetry port or sink; omitted means no telemetry records are exported. */
  readonly telemetry?: TelemetryPort | TelemetrySink | null;
}

export interface WorkflowFacade {
  readonly runtime: DurableRuntime;
  readonly worker: Worker;
  /** The async `operon-specs` port the agent is configured with. */
  readonly client: IWorkflowClient;
  /** The synchronous local client; also owns `drive`. */
  readonly local: WorkflowClient;
  drive(runId: string, options?: DriveOptions): WorkerRun;
  driveAsync(runId: string, options?: DriveOptions): Promise<WorkerRun>;
}

export interface PlanSubmission {
  readonly definition: Definition;
  readonly runId: string;
  readonly position: unknown;
  readonly digest: string;
  readonly run: WorkerRun;
}

export interface SubmitPlanOptions {
  readonly start?: StartOptions;
  readonly drive?: DriveOptions;
}

export interface OperonRuntime {
  readonly agent: FrozenAgent;
  readonly workflow: WorkflowFacade;
  readonly sandbox: SandboxProvider;
  readonly skills: SkillIndex | null;
  /** The facade every engine in this runtime emits through. */
  readonly observability: Observability;
  /** Project a plan draft, start the run through the async port and drive it. */
  submitPlan(draft: unknown, input?: JsonValue | null, options?: SubmitPlanOptions): Promise<PlanSubmission>;
}

const invalidEnvironment = (message: string, details: Record<string, unknown> = {}): ComposeError => (
  new ComposeError(COMPOSE_ERRORS.E_COMPOSE_ENVIRONMENT_INVALID, message, details)
);

function assertSandbox(environment: Record<string, unknown>): SandboxEnvironment {
  const sandbox = environment.sandbox;
  if (sandbox === null || typeof sandbox !== 'object' || Array.isArray(sandbox)) {
    throw invalidEnvironment('environment.sandbox must be an object', { field: 'sandbox' });
  }
  const candidate = sandbox as Record<string, unknown>;
  if (typeof candidate.providerId !== 'string' || candidate.providerId.length === 0) {
    throw invalidEnvironment('environment.sandbox.providerId must be a non-empty string', { field: 'sandbox.providerId' });
  }
  const registry = candidate.registry;
  if (registry === null || typeof registry !== 'object' || typeof (registry as { get?: unknown }).get !== 'function') {
    throw invalidEnvironment('environment.sandbox.registry must be a provider registry', { field: 'sandbox.registry' });
  }
  return sandbox as unknown as SandboxEnvironment;
}

function assertObservability(environment: Record<string, unknown>): {
  hooks: PipelineHooks | null;
  telemetry: TelemetryPort | TelemetrySink | null;
} {
  const hooks = environment.hooks ?? null;
  if (hooks !== null && (typeof hooks !== 'object' || Array.isArray(hooks)
    || typeof (hooks as { emit?: unknown }).emit !== 'function'
    || typeof (hooks as { decide?: unknown }).decide !== 'function')) {
    throw invalidEnvironment('environment.hooks must be a pipeline hooks registry', { field: 'hooks' });
  }
  const telemetry = environment.telemetry ?? null;
  if (telemetry !== null && (typeof telemetry !== 'object' || Array.isArray(telemetry)
    || typeof (telemetry as { emit?: unknown }).emit !== 'function')) {
    throw invalidEnvironment('environment.telemetry must be a telemetry port or sink', { field: 'telemetry' });
  }
  return { hooks: hooks as PipelineHooks | null, telemetry: telemetry as TelemetryPort | TelemetrySink | null };
}

export function createOperonRuntime(environment: OperonEnvironment): OperonRuntime {
  if (environment === null || typeof environment !== 'object' || Array.isArray(environment)) {
    throw invalidEnvironment('environment must be an object');
  }
  const record = environment as unknown as Record<string, unknown>;
  const sandboxEnvironment = assertSandbox(record);
  const { hooks, telemetry } = assertObservability(record);
  const observability = createObservability({
    ...(hooks === null ? {} : { hooks }),
    ...(telemetry === null ? {} : { telemetry }),
  });

  const sandbox = createSandboxPort(sandboxEnvironment, { observability });
  // Host functions win; without an explicit isolated executor the sandbox
  // port runs shell `run` tasks, so a compiled run step is never left dead.
  const functions: FunctionRegistry = { ...(environment.functions ?? {}) };
  if (!(ISOLATED_EXECUTOR_KEY in functions)) {
    functions[ISOLATED_EXECUTOR_KEY] = createIsolatedExecutor(sandbox);
  }
  const durable = createRuntime({
    ...(environment.journal === undefined ? {} : { journal: environment.journal }),
    ...(environment.epoch === undefined ? {} : { epoch: environment.epoch }),
  });
  const worker = createWorker({
    runtime: durable,
    functions,
    observability,
    ...(environment.workerId === undefined ? {} : { workerId: environment.workerId }),
    ...(environment.leaseTicks === undefined ? {} : { leaseTicks: environment.leaseTicks }),
    ...(environment.epoch === undefined ? {} : { epoch: environment.epoch }),
  });
  const local = createWorkflowClient({
    runtime: durable,
    worker,
    functions,
    ...(environment.nowTick === undefined ? {} : { nowTick: environment.nowTick }),
  });
  const client = toAsyncWorkflowClient(local);
  const skills = environment.skills === undefined ? null : createSkillIndexPort(environment.skills);
  const agent = createAgent({
    workflow: client,
    sandbox,
    history: environment.history ?? new BehaviorLog(),
    observability,
    ...(skills === null ? {} : { skillIndex: skills }),
    ...(environment.memory === undefined ? {} : { memory: environment.memory }),
    ...(environment.oak === undefined ? {} : { oak: environment.oak }),
    ...(environment.limits === undefined ? {} : { limits: environment.limits }),
  });
  const workflow: WorkflowFacade = {
    runtime: durable,
    worker,
    client,
    local,
    drive: (runId, options = {}) => local.drive(runId, options),
    driveAsync: (runId, options = {}) => local.driveAsync(runId, options),
  };
  return {
    agent,
    workflow,
    sandbox,
    skills,
    observability,
    async submitPlan(draft, input = null, options = {}) {
      const definition = planToWorkflowDefinition(draft);
      const handle = await client.start(definition, input, { ...(options.start ?? {}) });
      const run = await workflow.driveAsync(handle.runId, options.drive ?? {});
      return { definition, runId: handle.runId, position: handle.position, digest: handle.digest, run };
    },
  };
}
