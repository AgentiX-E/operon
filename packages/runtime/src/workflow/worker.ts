// Workers, leases and one-step advancement.
//
// A lease never spans runs, and lease expiry does not fail the run: another
// worker may take over from the last committed position, while the original
// worker's later writes are refused. The step itself is the pure interpreter;
// the worker only commits its effect and checkpoint.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.js';
import { initialState, stepOnce, stepOnceAsync } from './interpret.js';
import { hash } from './hash.js';
import { toPosition, type Position } from './position.js';
import type { DurableRuntime } from './runtime.js';
import type {
  CompiledDefinition, CompiledProgram, Effect, Fault, FunctionRegistry, RunState, StepResult, WaitingState,
} from './types.js';

export interface LeaseHandle {
  runId: string;
  owner: string;
  expiresAtTick: number;
}

export interface LeaseRegistry {
  acquire(runId: string, owner: string, nowTick: number, ttl: number): LeaseHandle | null;
  release(runId: string, owner: string): boolean;
  peek(runId: string): LeaseHandle | null;
}

export function createLeaseRegistry(): LeaseRegistry {
  const leases = new Map<string, LeaseHandle>();
  return {
    acquire(runId, owner, nowTick, ttl) {
      const current = leases.get(runId);
      if (current && current.owner !== owner && current.expiresAtTick > nowTick) return null;
      const lease: LeaseHandle = { runId, owner, expiresAtTick: nowTick + ttl };
      leases.set(runId, lease);
      return { ...lease };
    },
    release(runId, owner) {
      const current = leases.get(runId);
      if (current && current.owner === owner) {
        leases.delete(runId);
        return true;
      }
      return false;
    },
    peek(runId) {
      const current = leases.get(runId);
      return current ? { ...current } : null;
    },
  };
}

export interface WorkerRun {
  runId: string;
  program: CompiledProgram;
  pc: number;
  state: RunState;
  status: string;
  generation: number;
  output: unknown;
  waiting: WaitingState | null;
  fault: Fault | null;
  position: Position | null;
}

export interface WorkerSnapshot {
  runId: string;
  status: string;
  pc: number;
  state: RunState;
  output: unknown;
  waiting: WaitingState | null;
  fault: Fault | null;
  position: Position | null;
  effect?: Effect | null;
}

export interface Worker {
  workerId: string;
  lease(runId: string, nowTick: number): LeaseHandle | null;
  release(runId: string): boolean;
  addRun(runId: string, compiled: CompiledDefinition, input?: unknown): void;
  getRun(runId: string): WorkerRun | null;
  advance(runId: string, nowTick: number, interrupt?: unknown): WorkerSnapshot;
  /** Same step, but awaits sandbox-bound and async handlers before committing. */
  advanceAsync(runId: string, nowTick: number, interrupt?: unknown): Promise<WorkerSnapshot>;
}

export interface WorkerOptions {
  runtime: DurableRuntime;
  functions?: FunctionRegistry;
  workerId?: string;
  leaseTicks?: number;
  leases?: LeaseRegistry;
  epoch?: number;
}

const snapshot = (run: WorkerRun): WorkerSnapshot => ({
  runId: run.runId,
  status: run.status,
  pc: run.pc,
  state: run.state,
  output: run.output,
  waiting: run.waiting,
  fault: run.fault,
  position: run.position,
});

export function createWorker({
  runtime, functions = {}, workerId = 'worker-1', leaseTicks = 5,
  leases = createLeaseRegistry(), epoch = runtime.position().epoch,
}: WorkerOptions): Worker {
  const runs = new Map<string, WorkerRun>();

  const activeRun = (runId: string, nowTick: number): { run: WorkerRun } | { settled: WorkerSnapshot } => {
    const current = leases.peek(runId);
    if (!current || current.owner !== workerId || current.expiresAtTick <= nowTick) {
      throw new WorkflowError(WORKFLOW_ERRORS.LEASE_EXPIRED, `lease missing or expired for ${runId}`);
    }
    const run = runs.get(runId);
    if (!run) throw new WorkflowError(WORKFLOW_ERRORS.NOT_FOUND, `unknown run ${runId}`);
    if (run.status === 'completed' || run.status === 'failed') return { settled: snapshot(run) };
    return { run };
  };

  const commitStep = (run: WorkerRun, step: StepResult): WorkerSnapshot => {
    const kind = step.fault ? 'RunFailed' : step.waiting ? 'RunSuspended' : step.done ? 'RunCompleted' : 'StepCheckpoint';
    const payloadDigest = hash({ pc: run.pc, effect: step.effect, fault: step.fault });
    // A loop revisits the same pc with the same effect, so pc and effect
    // digest alone would fold a later iteration onto the first one's entry
    // and make its checkpoint regress. The committed position before this
    // step is the monotonic identity; a retry of the same attempt keeps it.
    const fromPosition = run.position === null ? runtime.position().committedPosition : run.position;
    const commit = runtime.commitCAS({
      runId: run.runId,
      idempotencyKey: `step:${run.runId}:${fromPosition}:${run.pc}:${payloadDigest.slice(0, 16)}`,
      epoch,
      event: { kind, runId: run.runId, generation: run.generation, taskPath: String(run.pc) },
      payloadDigest,
    });
    if (!commit.ok) throw new WorkflowError(commit.code as string, `advance refused: ${commit.error}`);
    const position = toPosition(commit.lsn as number);
    runtime.checkpoint(run.runId, position, payloadDigest);
    if (!step.done) run.pc = step.pc;
    run.state = step.state;
    run.position = position;
    if (step.fault) {
      run.status = 'failed';
      run.fault = step.fault;
      run.waiting = null;
    } else if (step.waiting) {
      run.status = 'waiting';
      run.waiting = step.waiting;
    } else if (step.done) {
      run.status = 'completed';
      run.output = step.state.output;
      run.waiting = null;
    } else {
      run.status = 'running';
      run.waiting = null;
    }
    return { ...snapshot(run), effect: step.effect };
  };

  return {
    workerId,
    lease(runId, nowTick) {
      return leases.acquire(runId, workerId, nowTick, leaseTicks);
    },
    release(runId) {
      return leases.release(runId, workerId);
    },
    addRun(runId, compiled, input = null) {
      runs.set(runId, {
        runId,
        program: compiled.program,
        pc: 0,
        state: initialState(input),
        status: 'created',
        generation: 0,
        output: null,
        waiting: null,
        fault: null,
        position: null,
      });
    },
    getRun(runId) {
      return runs.get(runId) ?? null;
    },
    advance(runId, nowTick, interrupt = null) {
      const active = activeRun(runId, nowTick);
      if ('settled' in active) return active.settled;
      const run = active.run;
      const step = stepOnce({
        program: run.program,
        pc: run.pc,
        state: run.state,
        functions,
        interrupt: interrupt as Parameters<typeof stepOnce>[0]['interrupt'] ?? null,
      });
      return commitStep(run, step);
    },
    async advanceAsync(runId, nowTick, interrupt = null) {
      const active = activeRun(runId, nowTick);
      if ('settled' in active) return active.settled;
      const run = active.run;
      const step = await stepOnceAsync({
        program: run.program,
        pc: run.pc,
        state: run.state,
        functions,
        interrupt: interrupt as Parameters<typeof stepOnce>[0]['interrupt'] ?? null,
      });
      return commitStep(run, step);
    },
  };
}
