// Workers, leases and one-step advancement.
//
// A lease never spans runs, and lease expiry does not fail the run: another
// worker may take over from the last committed position, while the original
// worker's later writes are refused. The step itself is the pure interpreter;
// the worker only commits its effect and checkpoint.

import { WorkflowError, WORKFLOW_ERRORS } from './errors.mjs';
import { initialState, stepOnce } from './interpret.mjs';
import { hash } from './hash.mjs';
import { toPosition } from './position.mjs';

export function createLeaseRegistry() {
  const leases = new Map();
  return {
    acquire(runId, owner, nowTick, ttl) {
      const current = leases.get(runId);
      if (current && current.owner !== owner && current.expiresAtTick > nowTick) return null;
      const lease = { runId, owner, expiresAtTick: nowTick + ttl };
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

const snapshot = (run) => ({
  runId: run.runId,
  status: run.status,
  pc: run.pc,
  state: run.state,
  output: run.output,
  waiting: run.waiting,
  fault: run.fault,
  position: run.position,
});

export function createWorker({ runtime, functions = {}, workerId = 'worker-1', leaseTicks = 5, leases = createLeaseRegistry(), epoch = runtime.position().epoch } = {}) {
  const runs = new Map();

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
      const current = leases.peek(runId);
      if (!current || current.owner !== workerId || current.expiresAtTick <= nowTick) {
        throw new WorkflowError(WORKFLOW_ERRORS.LEASE_EXPIRED, `lease missing or expired for ${runId}`);
      }
      const run = runs.get(runId);
      if (!run) throw new WorkflowError(WORKFLOW_ERRORS.NOT_FOUND, `unknown run ${runId}`);
      if (run.status === 'completed' || run.status === 'failed') return snapshot(run);
      const step = stepOnce({ program: run.program, pc: run.pc, state: run.state, functions, interrupt });
      const kind = step.fault ? 'RunFailed' : step.waiting ? 'RunSuspended' : step.done ? 'RunCompleted' : 'StepCheckpoint';
      const payloadDigest = hash({ pc: run.pc, effect: step.effect, fault: step.fault });
      // A loop revisits the same pc with the same effect, so pc and effect
      // digest alone would fold a later iteration onto the first one's entry
      // and make its checkpoint regress. The committed position before this
      // step is the monotonic identity; a retry of the same attempt keeps it.
      const fromPosition = run.position === null ? runtime.position().committedPosition : run.position;
      const commit = runtime.commitCAS({
        runId,
        idempotencyKey: `step:${runId}:${fromPosition}:${run.pc}:${payloadDigest.slice(0, 16)}`,
        epoch,
        event: { kind, runId, generation: run.generation, taskPath: String(run.pc) },
        payloadDigest,
      });
      if (!commit.ok) throw new WorkflowError(commit.code, `advance refused: ${commit.error}`);
      const position = toPosition(commit.lsn);
      runtime.checkpoint(runId, position, payloadDigest);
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
    },
  };
}
