// IWorkflowClient: submit-and-return start, signal, read-only inspect.
//
// `start` never waits for completion: a waiting start turns the caller's
// timeout into a run failure while the run itself may be progressing
// normally. Completion is observed through `inspect` or by driving workers.

import { compileDefinition } from './definition.js';
import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import { hash } from './hash.js';
import { toPosition, type Position } from './position.js';
import type { CompiledDefinition, FunctionRegistry, Interrupt, WaitingState } from './types.js';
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

export interface IWorkflowClient {
  start(definition: unknown, input: unknown, opts?: StartOptions): ClientHandle;
  signal(runId: string, event: unknown, opts?: SignalOptions): SignalReceipt;
  inspect(runId: string): InspectReport;
  drive(runId: string, opts?: DriveOptions): WorkerRun;
}

export interface WorkflowClientOptions {
  runtime: DurableRuntime;
  worker: Worker;
  functions?: FunctionRegistry;
  nowTick?: number;
}

export function createWorkflowClient({
  runtime, worker, functions = {}, nowTick = 0,
}: WorkflowClientOptions): IWorkflowClient {
  const byKey = new Map<string, ClientHandle>();

  const driveOne = (runId: string, tick: number, interrupt: Interrupt | null = null): WorkerSnapshot => {
    if (worker.lease(runId, tick) === null) {
      throw new WorkflowError(WORKFLOW_ERRORS.LEASE_EXPIRED, `lease held by another worker for ${runId}`);
    }
    return worker.advance(runId, tick, interrupt);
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
        const run = worker.getRun(runId);
        if (run === null) throw new WorkflowError(WORKFLOW_ERRORS.NOT_FOUND, `unknown run ${runId}`);
        if (run.status === 'completed' || run.status === 'failed' || run.status === 'waiting') return run;
        driveOne(runId, tick);
      }
      throw new WorkflowError(WORKFLOW_ERRORS.STEP_LIMIT, `run ${runId} exceeded ${maxSteps} steps`);
    },
  };
}
