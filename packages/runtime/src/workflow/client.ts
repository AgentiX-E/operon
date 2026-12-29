// The local workflow client: submit-and-return start, signal, read-only inspect,
// and drive. `IWorkflowClient` is the async port contract in specs; the
// adapter pair at the bottom of this file exposes the local client through it.
//
// `start` never waits for completion: a waiting start turns the caller's
// timeout into a run failure while the run itself may be progressing
// normally. Completion is observed through `inspect` or by driving workers.

import { compileDefinition } from './definition.js';
import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import { hash } from './hash.js';
import { toPosition, type Position } from './position.js';
import type { CompiledDefinition, FunctionRegistry, Interrupt, WaitingState } from './types.js';
import type { IWorkflowClient as AsyncWorkflowClient } from '@agentix-e/operon-specs';
import type { DurableRuntime } from './runtime.js';
import type { Worker, WorkerRun, WorkerSnapshot } from './worker.js';

export interface StartOptions {
  idempotencyKey?: string;
  expectedPosition?: number | null;
  epoch?: number;
  trigger?: string;
  [key: string]: unknown;
}

export interface ClientHandle {
  runId: string;
  position: Position;
  digest: string;
}

export interface SignalOptions {
  nowTick?: number;
}

export interface DriveOptions {
  tick?: number;
  maxSteps?: number;
}

export interface InspectReport {
  runId: string;
  status: string;
  phase: string;
  pc: number;
  waiting: WaitingState | null;
  stale: boolean;
  asOfLsn: number;
}

export interface SignalReceipt {
  accepted: boolean;
  position: Position;
  status: string;
}

export interface WorkflowClient {
  start(definition: unknown, input: unknown, opts?: StartOptions): ClientHandle;
  signal(runId: string, event: unknown, opts?: SignalOptions): SignalReceipt;
  inspect(runId: string): InspectReport;
  drive(runId: string, opts?: DriveOptions): WorkerRun;
  /** Drive with the async interpreter so sandbox-bound and async handlers settle. */
  driveAsync(runId: string, opts?: DriveOptions): Promise<WorkerRun>;
}

export interface WorkflowClientOptions {
  runtime: DurableRuntime;
  worker: Worker;
  functions?: FunctionRegistry;
  nowTick?: number;
}

export function createWorkflowClient({
  runtime, worker, functions = {}, nowTick = 0,
}: WorkflowClientOptions): WorkflowClient {
  const byKey = new Map<string, ClientHandle>();

  const assertLease = (runId: string, tick: number): void => {
    if (worker.lease(runId, tick) === null) {
      throw new WorkflowError(WORKFLOW_ERRORS.LEASE_EXPIRED, `lease held by another worker for ${runId}`);
    }
  };

  const driveOne = (runId: string, tick: number, interrupt: Interrupt | null = null): WorkerSnapshot => {
    assertLease(runId, tick);
    return worker.advance(runId, tick, interrupt);
  };

  const driveOneAsync = async (
    runId: string, tick: number, interrupt: Interrupt | null = null,
  ): Promise<WorkerSnapshot> => {
    assertLease(runId, tick);
    return worker.advanceAsync(runId, tick, interrupt);
  };

  // A run that has finished, failed or parked needs no more steps; unknown
  // runs are refused rather than reported as settled.
  const settled = (runId: string): WorkerRun | undefined => {
    const run = worker.getRun(runId);
    if (run === null) throw new WorkflowError(WORKFLOW_ERRORS.NOT_FOUND, `unknown run ${runId}`);
    return run.status === 'completed' || run.status === 'failed' || run.status === 'waiting'
      ? run
      : undefined;
  };

  return {
    start(definition, input, opts = {}) {
      const maybe = definition as Partial<CompiledDefinition> | null | undefined;
      const compiled = maybe && maybe.program && maybe.digest
        ? maybe as CompiledDefinition
        : compileDefinition(definition, { functions });
      const idempotencyKey = opts.idempotencyKey ?? hash({ digest: compiled.digest, input });
      const prior = byKey.get(idempotencyKey);
      if (prior !== undefined) {
        if (prior.digest !== compiled.digest) {
          throw new WorkflowError(WORKFLOW_ERRORS.IDEMPOTENT_CONFLICT, 'idempotency key already used for another definition');
        }
        return prior;
      }
      const runId = `run-${hash({ digest: compiled.digest, key: idempotencyKey }).slice(0, 16)}`;
      const commit = runtime.commitCAS({
        runId,
        idempotencyKey,
        expectedPosition: opts.expectedPosition ?? null,
        epoch: opts.epoch ?? runtime.position().epoch,
        event: { kind: 'RunStarted', runId, generation: 0, taskPath: '', trigger: opts.trigger ?? 'api' },
      });
      if (!commit.ok) throw new WorkflowError(commit.code as string, `start refused: ${commit.error}`);
      const handle: ClientHandle = { runId, position: toPosition(commit.lsn as number), digest: compiled.digest };
      byKey.set(idempotencyKey, handle);
      if (worker.getRun(runId) === null) worker.addRun(runId, compiled, input ?? null);
      return handle;
    },

    signal(runId, event, opts = {}) {
      const run = worker.getRun(runId);
      if (run === null) throw new WorkflowError(WORKFLOW_ERRORS.NOT_FOUND, `unknown run ${runId}`);
      const waiting = run.waiting as WaitingState;
      const signal = event as { key?: unknown; payload?: unknown } | null | undefined;
      if (run.status !== 'waiting') throw new WorkflowError(WORKFLOW_ERRORS.SIGNAL_REJECTED, `run ${runId} is not waiting`);
      if (!signal || signal.key !== waiting.key) {
        throw new WorkflowError(WORKFLOW_ERRORS.SIGNAL_REJECTED, `signal key does not match wait ${waiting.key}`);
      }
      const step = driveOne(runId, opts.nowTick ?? nowTick, signal as Interrupt);
      return { accepted: true, position: toPosition(step.position as number), status: step.status };
    },

    inspect(runId) {
      const run = worker.getRun(runId);
      if (run === null) throw new WorkflowError(WORKFLOW_ERRORS.NOT_FOUND, `unknown run ${runId}`);
      const position = runtime.position();
      return {
        runId,
        status: run.status,
        phase: run.status === 'waiting' ? 'waiting' : 'executing',
        pc: run.pc,
        waiting: run.waiting,
        stale: false,
        asOfLsn: position.committedPosition,
      };
    },

    drive(runId, { tick = nowTick, maxSteps = 1000 } = {}) {
      for (let i = 0; i < maxSteps; i += 1) {
        const run = settled(runId);
        if (run !== undefined) return run;
        driveOne(runId, tick);
      }
      throw new WorkflowError(WORKFLOW_ERRORS.STEP_LIMIT, `run ${runId} exceeded ${maxSteps} steps`);
    },

    async driveAsync(runId, { tick = nowTick, maxSteps = 1000 } = {}) {
      for (let i = 0; i < maxSteps; i += 1) {
        const run = settled(runId);
        if (run !== undefined) return run;
        await driveOneAsync(runId, tick);
      }
      throw new WorkflowError(WORKFLOW_ERRORS.STEP_LIMIT, `run ${runId} exceeded ${maxSteps} steps`);
    },
  };
}

/**
 * View the synchronous local client through the async `IWorkflowClient` port
 * from specs. `start`, `signal` and `inspect` become promises; `drive` stays
 * on the local client because advancing a run is a worker concern, not a port
 * operation an agent may invoke. The view shares the local client's
 * idempotency map, so a run started through either view is the same run.
 */
export function toAsyncWorkflowClient(client: WorkflowClient): AsyncWorkflowClient {
  return {
    async start(definition: unknown, input: unknown, opts: Record<string, unknown>) {
      const handle = client.start(definition, input, opts as StartOptions);
      return { runId: handle.runId, position: handle.position, digest: handle.digest };
    },
    async signal(runId: string, event: unknown) {
      client.signal(runId, event);
    },
    async inspect(runId: string) {
      return client.inspect(runId);
    },
  };
}

/** Build the local client and view it through the async port in one step. */
export function createAsyncWorkflowClient(options: WorkflowClientOptions): AsyncWorkflowClient {
  return toAsyncWorkflowClient(createWorkflowClient(options));
}
