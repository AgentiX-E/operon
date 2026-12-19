// IWorkflowClient: submit-and-return start, signal, read-only inspect.
//
// `start` never waits for completion: a waiting start turns the caller's
// timeout into a run failure while the run itself may be progressing
// normally. Completion is observed through `inspect` or by driving workers.

import { compileDefinition } from './definition.mjs';
import { WorkflowError, WORKFLOW_ERRORS } from './errors.mjs';
import { hash } from './hash.mjs';
import { toPosition } from './position.mjs';

export function createWorkflowClient({ runtime, worker, functions = {}, nowTick = 0 } = {}) {
  const byKey = new Map();

  const driveOne = (runId, tick, interrupt = null) => {
    if (worker.lease(runId, tick) === null) {
      throw new WorkflowError(WORKFLOW_ERRORS.LEASE_EXPIRED, `lease held by another worker for ${runId}`);
    }
    return worker.advance(runId, tick, interrupt);
  };

  return {
    start(definition, input, opts = {}) {
      const compiled = definition && definition.program && definition.digest
        ? definition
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
      if (!commit.ok) throw new WorkflowError(commit.code, `start refused: ${commit.error}`);
      const handle = { runId, position: toPosition(commit.lsn), digest: compiled.digest };
      byKey.set(idempotencyKey, handle);
      if (worker.getRun(runId) === null) worker.addRun(runId, compiled, input ?? null);
      return handle;
    },

    signal(runId, event, opts = {}) {
      const run = worker.getRun(runId);
      if (run === null) throw new WorkflowError(WORKFLOW_ERRORS.NOT_FOUND, `unknown run ${runId}`);
      if (run.status !== 'waiting') throw new WorkflowError(WORKFLOW_ERRORS.SIGNAL_REJECTED, `run ${runId} is not waiting`);
      if (!event || event.key !== run.waiting.key) {
        throw new WorkflowError(WORKFLOW_ERRORS.SIGNAL_REJECTED, `signal key does not match wait ${run.waiting.key}`);
      }
      const step = driveOne(runId, opts.nowTick ?? nowTick, event);
      return { accepted: true, position: toPosition(step.position), status: step.status };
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
