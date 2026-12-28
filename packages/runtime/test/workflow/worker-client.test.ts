import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileDefinition, createRuntime, createWorker, createLeaseRegistry,
  createWorkflowClient, createTriggers, projectRuns,
  WorkflowError, WORKFLOW_ERRORS,
} from '../../dist/workflow/index.js';
import type { WorkerSnapshot } from '../../dist/workflow/index.js';

const doc = { dsl: '1.1.0', namespace: 'acme', name: 'flow', version: '1.0.0' };
const make = (tasks: unknown[]) => ({ document: { ...doc }, do: tasks });

test('lease registry isolates runs, renews the owner and allows takeover after expiry', () => {
  const leases = createLeaseRegistry();
  assert.equal(leases.peek('r1'), null);
  const first = leases.acquire('r1', 'w1', 0, 5);
  assert.deepEqual(first, { runId: 'r1', owner: 'w1', expiresAtTick: 5 });
  assert.equal(leases.acquire('r1', 'w2', 1, 5), null);
  // The owner renews its own lease at the same tick boundary.
  assert.equal(leases.acquire('r1', 'w1', 5, 5)!.expiresAtTick, 10);
  // Another owner can take over once the lease has expired.
  assert.equal(leases.acquire('r1', 'w2', 10, 5)!.owner, 'w2');
  assert.equal(leases.release('r1', 'w1'), false);
  assert.equal(leases.release('r1', 'w2'), true);
  assert.equal(leases.release('r1', 'w2'), false);
  assert.equal(leases.peek('r1'), null);
});

test('worker advances one pure step per call and commits the effect', () => {
  const runtime = createRuntime();
  const compiled = compileDefinition(make([
    { set: { a: 1 } },
    { call: 'twice', with: { n: '$.vars.a' }, output: 'out' },
    { wait: { for: 'go' } },
    { set: { done: '$.vars.go' } },
  ]), { functions: { twice: () => 2 } });
  const worker = createWorker({ runtime, functions: { twice: () => 2 } });
  worker.addRun('r1', compiled, null);
  assert.equal(worker.getRun('r1')!.status, 'created');
  assert.equal(worker.getRun('missing'), null);
  assert.equal(worker.getRun('r1') !== null, true);

  assert.throws(
    () => worker.advance('r1', 0),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.LEASE_EXPIRED,
  );
  const lease = worker.lease('r1', 0);
  assert.equal(lease!.expiresAtTick, 5);
  worker.lease('ghost', 0);
  assert.throws(
    () => worker.advance('ghost', 0),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.NOT_FOUND,
  );

  let step = worker.advance('r1', 1);
  assert.equal(step.status, 'running');
  assert.equal(step.effect!.kind, 'set');
  step = worker.advance('r1', 1);
  assert.equal(step.effect!.kind, 'call');
  assert.equal(step.state.vars.out, 2);
  step = worker.advance('r1', 1);
  assert.equal(step.status, 'waiting');
  assert.equal(step.waiting!.key, 'go');
  step = worker.advance('r1', 1, { key: 'go', payload: 'yes' });
  assert.equal(step.status, 'running');
  step = worker.advance('r1', 1);
  assert.equal(step.status, 'running');
  step = worker.advance('r1', 1);
  assert.equal(step.status, 'completed');
  assert.equal(step.state.vars.done, 'yes');
  // Advancing a terminal run is a no-op snapshot.
  assert.equal(worker.advance('r1', 1).status, 'completed');
  assert.equal(runtime.journal.verify().ok, true);
});

test('worker marks faults as failed and does not re-execute terminal runs', () => {
  const runtime = createRuntime();
  const compiled = compileDefinition(make([{ raise: { type: 'Bad' } }]));
  const worker = createWorker({ runtime });
  worker.addRun('r1', compiled, null);
  worker.lease('r1', 0);
  const step = worker.advance('r1', 0);
  assert.equal(step.status, 'failed');
  assert.equal(step.fault!.type, 'Bad');
  assert.equal(worker.advance('r1', 0).status, 'failed');
});

test('lease expiry does not fail the run: a second worker takes over and the first is fenced', () => {
  const runtime = createRuntime();
  const leases = createLeaseRegistry();
  const compiled = compileDefinition(make([{ set: { a: 1 } }, { set: { b: 2 } }]));
  const w1 = createWorker({ runtime, workerId: 'w1', leaseTicks: 2, leases });
  const w2 = createWorker({ runtime, workerId: 'w2', leaseTicks: 2, leases });
  w1.addRun('r1', compiled, null);
  w2.addRun('r1', compiled, null);
  assert.notEqual(w1.lease('r1', 0), null);
  assert.equal(w2.lease('r1', 1), null);
  assert.equal(w1.advance('r1', 1).status, 'running');
  assert.throws(
    () => w1.advance('r1', 3),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.LEASE_EXPIRED,
  );
  assert.notEqual(w2.lease('r1', 3), null);
  // w1 lost the lease to w2 and remains refused.
  assert.throws(
    () => w1.advance('r1', 3),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.LEASE_EXPIRED,
  );
  assert.equal(w1.release('r1'), false);
  let last: WorkerSnapshot | undefined;
  for (let i = 0; i < 4; i += 1) last = w2.advance('r1', 3);
  assert.equal(last!.status, 'completed');
});

test('client start is submit-and-return, folds idempotency keys and surfaces CAS and fence refusals', () => {
  const runtime = createRuntime();
  const worker = createWorker({ runtime });
  const client = createWorkflowClient({ runtime, worker });
  const definition = make([{ set: { a: '$.input.a' } }]);

  const handle = client.start(definition, { a: 1 }, { idempotencyKey: 'k1' });
  assert.match(handle.runId, /^run-[0-9a-f]{16}$/);
  assert.equal(typeof handle.position, 'number');
  assert.match(handle.digest, /^[0-9a-f]{64}$/);
  // start returned before any step ran.
  assert.equal(client.inspect(handle.runId).status, 'created');
  assert.equal(runtime.journal.head().lsn, 1);

  // Same key and definition fold onto the same handle.
  assert.deepEqual(client.start(definition, { a: 999 }, { idempotencyKey: 'k1' }), handle);
  // Same key with a different definition is a conflict rather than a silent reuse.
  const other = make([{ set: { b: 2 } }]);
  assert.throws(
    () => client.start(other, null, { idempotencyKey: 'k1' }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.IDEMPOTENT_CONFLICT,
  );

  // Default key is derived from digest + input, so identical inputs fold and others do not.
  const defaulted = client.start(definition, { a: 1 });
  assert.deepEqual(client.start(definition, { a: 1 }), defaulted);
  assert.notEqual(client.start(definition, { a: 2 }).runId, defaulted.runId);

  // A stale expected position is refused with the CAS conflict code.
  assert.throws(
    () => client.start(definition, { a: 1 }, { idempotencyKey: 'k2', expectedPosition: 0 }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.CAS_CONFLICT,
  );

  runtime.fence(4);
  assert.throws(
    () => client.start(definition, { a: 1 }, { idempotencyKey: 'k3', epoch: 1 }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.EPOCH_FENCED,
  );

  // A precompiled definition is accepted as-is.
  const compiled = compileDefinition(other);
  const precompiled = client.start(compiled, null, { idempotencyKey: 'k4' });
  assert.equal(precompiled.digest, compiled.digest);
});

test('client signal resumes only a matching wait; inspect is read-only; drive completes', () => {
  const runtime = createRuntime();
  const worker = createWorker({ runtime });
  const client = createWorkflowClient({ runtime, worker });
  const definition = make([
    { name: 'gate', wait: { for: 'go' } },
    { set: { answer: '$.vars.go' } },
  ]);
  const handle = client.start(definition, null, { idempotencyKey: 'k' });

  assert.throws(
    () => client.signal('missing', { key: 'go' }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.NOT_FOUND,
  );
  // Driving runs until the wait.
  const waiting = client.drive(handle.runId);
  assert.equal(waiting.status, 'waiting');
  const inspected = client.inspect(handle.runId);
  assert.equal(inspected.phase, 'waiting');
  assert.equal(inspected.stale, false);
  assert.equal(inspected.waiting!.key, 'go');
  const before = runtime.journal.head().lsn;
  client.inspect(handle.runId);
  assert.equal(runtime.journal.head().lsn, before);

  assert.throws(
    () => client.signal(handle.runId, { key: 'other' }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.SIGNAL_REJECTED,
  );
  const ack = client.signal(handle.runId, { key: 'go', payload: 'yes' });
  assert.equal(ack.accepted, true);
  assert.equal(ack.status, 'running');
  const done = client.drive(handle.runId);
  assert.equal(done.status, 'completed');
  assert.equal(done.state.vars.answer, 'yes');
  assert.equal(client.inspect(handle.runId).phase, 'executing');
  assert.throws(
    () => client.signal(handle.runId, { key: 'go' }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.SIGNAL_REJECTED,
  );
  assert.throws(
    () => client.inspect('missing'),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.NOT_FOUND,
  );
});

test('client drive refuses when another worker holds the lease and stops at the step limit', () => {
  const runtime = createRuntime();
  const leases = createLeaseRegistry();
  const worker = createWorker({ runtime, workerId: 'w1', leases });
  const other = createWorker({ runtime, workerId: 'w2', leases });
  const client = createWorkflowClient({ runtime, worker });
  const definition = make([{ set: { a: 1 } }]);
  const handle = client.start(definition, null, { idempotencyKey: 'k' });
  other.lease(handle.runId, 0);
  assert.throws(
    () => client.drive(handle.runId, { maxSteps: 3 }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.LEASE_EXPIRED,
  );
  assert.throws(
    () => client.drive('missing'),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.NOT_FOUND,
  );

  const runtime2 = createRuntime();
  const worker2 = createWorker({ runtime: runtime2 });
  const client2 = createWorkflowClient({ runtime: runtime2, worker: worker2 });
  const loop = compileDefinition(definition);
  const program = { ...loop.program, code: [{ op: 'jmp', target: 'loop' }], labels: { loop: 0 } };
  const looping = client2.start({ ...loop, program }, null, { idempotencyKey: 'loop' });
  assert.throws(
    () => client2.drive(looping.runId, { maxSteps: 2 }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.STEP_LIMIT,
  );
});

test('three triggers share one idempotency domain', () => {
  const runtime = createRuntime();
  const worker = createWorker({ runtime });
  const client = createWorkflowClient({ runtime, worker });
  const triggers = createTriggers(client);
  const definition = make([{ set: { a: 1 } }]);

  const api = triggers.api(definition, null, { idempotencyKey: 'shared' });
  const cron = triggers.cron(definition, null, { idempotencyKey: 'shared' });
  const programmatic = triggers.programmatic(definition, null, { idempotencyKey: 'shared' });
  assert.deepEqual(cron, api);
  assert.deepEqual(programmatic, api);
  assert.notEqual(triggers.fire('api', definition, null, { idempotencyKey: 'other' }).runId, api.runId);

  assert.throws(
    () => triggers.fire('webhook', definition, null, { idempotencyKey: 'x' }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.TRIGGER_INVALID,
  );
  assert.throws(
    () => triggers.api(definition, null, {}),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.TRIGGER_INVALID,
  );
  assert.throws(
    () => triggers.api(definition, null),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.TRIGGER_INVALID,
  );
});

test('projection folds every event kind, skips unknown runs and reports staleness', () => {
  const entries = [
    { lsn: 1, kind: 'RunStarted', runId: 'r1' },
    { lsn: 2, kind: 'StepCheckpoint', runId: 'r1' },
    { lsn: 3, kind: 'RunSuspended', runId: 'r1' },
    { lsn: 4, kind: 'RunResumed', runId: 'r1' },
    { lsn: 5, kind: 'RunCompleted', runId: 'r1' },
    { lsn: 6, kind: 'RunStarted', runId: 'r2' },
    { lsn: 7, kind: 'RunFailed', runId: 'r2' },
    { lsn: 8, kind: 'Commit', runId: 'r2' },
    { lsn: 9, kind: 'StepCheckpoint', runId: 'ghost' },
  ];
  const full = projectRuns(entries);
  assert.equal(full.stale, false);
  assert.equal(full.asOfLsn, 9);
  assert.deepEqual(full.runs.r1, { runId: 'r1', status: 'completed', steps: 1, lsn: 5 });
  assert.deepEqual(full.runs.r2, { runId: 'r2', status: 'failed', steps: 0, lsn: 8 });
  assert.equal(full.runs.ghost, undefined);

  const partial = projectRuns(entries, { upTo: 4, head: 9 });
  assert.equal(partial.stale, true);
  assert.equal(partial.asOfLsn, 4);
  assert.equal(partial.runs.r1!.status, 'running');
  assert.equal(partial.runs.r1!.lsn, 4);
  assert.equal(partial.runs.r2, undefined);

  const waiting = projectRuns(entries, { upTo: 3, head: 3 });
  assert.equal(waiting.stale, false);
  assert.equal(waiting.runs.r1!.status, 'waiting');
  assert.equal(projectRuns([]).asOfLsn, 0);
});

test('a worker is fenced when the runtime epoch advances past the one it was created in', () => {
  const runtime = createRuntime();
  const worker = createWorker({ runtime, workerId: 'w1' });
  const compiled = compileDefinition(make([{ set: { a: 1 } }]));
  worker.addRun('r1', compiled, null);
  worker.lease('r1', 0);
  runtime.fence(2);
  assert.throws(
    () => worker.advance('r1', 0),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.EPOCH_FENCED,
  );
  assert.equal(runtime.journal.head().lsn, 0);
  assert.equal(worker.getRun('r1')!.status, 'created');
});

test('two clients sharing a runtime share one idempotency domain without resetting a run', () => {
  const runtime = createRuntime();
  const worker = createWorker({ runtime });
  const clientA = createWorkflowClient({ runtime, worker });
  const clientB = createWorkflowClient({ runtime, worker });
  const clientC = createWorkflowClient({ runtime, worker });
  const definition = make([{ set: { a: 1 } }]);
  const first = clientA.start(definition, null, { idempotencyKey: 'shared-key' });
  const folded = clientB.start(definition, null, { idempotencyKey: 'shared-key' });
  assert.deepEqual(folded, first);
  assert.equal(runtime.journal.head().lsn, 1);
  const other = make([{ set: { b: 2 } }]);
  assert.throws(
    () => clientC.start(other, null, { idempotencyKey: 'shared-key' }),
    (err) => err instanceof WorkflowError && err.code === WORKFLOW_ERRORS.IDEMPOTENT_CONFLICT,
  );
  assert.equal(clientA.drive(first.runId).status, 'completed');
});

test('worker advances loop iterations without reusing an earlier step idempotency key', () => {
  const runtime = createRuntime();
  const compiled = compileDefinition(make([
    {
      name: 'loop',
      for: {
        in: '$.input.items',
        each: 'item',
        do: [{ name: 'keep', set: { last: '$.vars.item' } }],
      },
    },
  ]));
  const worker = createWorker({ runtime });
  worker.addRun('r-loop', compiled, { items: [1, 1, 2] });
  worker.lease('r-loop', 0);
  let advances = 0;
  let step: WorkerSnapshot | null = null;
  for (let i = 0; i < 40; i += 1) {
    step = worker.advance('r-loop', 0);
    advances += 1;
    if (step.status === 'completed') break;
  }
  assert.equal(step!.status, 'completed');
  assert.equal(step!.state.vars.last, 2);
  assert.equal(runtime.journal.verify().ok, true);
  const entries = runtime.journal.all();
  // Each advance writes its commit entry and its StepCheckpoint entry.
  assert.equal(entries.length, advances * 2);
  assert.deepEqual(entries.map((entry) => entry.lsn), entries.map((_, index) => index + 1));
});
