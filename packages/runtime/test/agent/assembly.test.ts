import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAgent, createWorker, AgentConfigError, BehaviorLog, DecisionGuard,
  planToDefinition, interpretStep, hash,
} from '../../dist/agent/index.js';

const stubWorkflow = { start: async () => ({ runId: 'r', position: 1, digest: 'd' }), inspect: async () => ({}) };
const stubSandbox = { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) };

const missingOf = (error: unknown): string[] => (error as { details: { missing: string[] } }).details.missing;

function makeAgent(extra: Record<string, unknown> = {}) {
  return createAgent({ workflow: stubWorkflow, sandbox: stubSandbox, history: new BehaviorLog(), ...extra });
}

test('createAgent validates required ports and returns a frozen surface', () => {
  assert.throws(() => createAgent(null), (e) => e instanceof AgentConfigError && e.code === 'E_AGENT_CONFIG');
  assert.throws(() => createAgent({}), (e) => missingOf(e).length === 3);
  assert.throws(() => createAgent({ workflow: stubWorkflow }), (e) => missingOf(e).includes('sandbox'));
  assert.throws(() => createAgent({ workflow: stubWorkflow, sandbox: stubSandbox }), (e) => missingOf(e).includes('history'));
  assert.throws(() => createAgent({ workflow: {}, sandbox: stubSandbox, history: new BehaviorLog() }),
    (e) => missingOf(e).includes('workflow'));
  assert.throws(() => createAgent({ workflow: stubWorkflow, sandbox: {}, history: new BehaviorLog() }),
    (e) => missingOf(e).includes('sandbox'));
  assert.throws(() => createAgent({ workflow: stubWorkflow, sandbox: stubSandbox, history: 42 }),
    (e) => missingOf(e).includes('history'));
  assert.throws(() => createAgent({ workflow: stubWorkflow, sandbox: stubSandbox, history: () => {} }),
    (e) => missingOf(e).includes('history'));

  const agent = makeAgent();
  assert.equal(Object.isFrozen(agent), true);
  assert.deepEqual(agent.limits, { maxReplan: 3, maxSteps: 32, maxToolCalls: 8 });
  assert.equal(agent.skillIndex, null);
  assert.equal(agent.memory, null);
  assert.equal(typeof agent.plan, 'function');
  assert.equal(typeof agent.compile, 'function');
  assert.equal(typeof agent.diagnose, 'function');
  assert.equal(typeof agent.repair, 'function');
  assert.equal(typeof agent.resolve, 'function');
  assert.equal(typeof agent.replan, 'function');
  assert.equal(typeof agent.interpretStep, 'function');
  assert.equal(typeof agent.runGates, 'function');
  assert.equal(typeof agent.commitBatch, 'function');
  assert.equal(typeof agent.parseVerdict, 'function');

  const custom = makeAgent({
    guard: new DecisionGuard({ minScore: 0.5 }),
    limits: { maxReplan: 5, maxSteps: 10 },
    skillIndex: { retrieve: () => [] },
    memory: { remember: async () => {}, recall: async () => [] },
  });
  assert.equal(custom.limits.maxReplan, 5);
  assert.equal(custom.limits.maxSteps, 10);
  assert.equal(custom.limits.maxToolCalls, 8);
  assert.equal(typeof custom.skillIndex!.retrieve, 'function');
  assert.equal(typeof custom.memory!.recall, 'function');
  const withOptionsGuard = makeAgent({ guard: { minScore: 0.5 } });
  assert.equal(withOptionsGuard.judge('{"status":"pass","score":0.6,"reason":"ok"}').decision, 'accept');
});

test('agent surface composes planner, loop, verdict, ask, agui, and review', () => {
  const agent = makeAgent();
  const def = agent.plan({ goal: 'g', steps: [{ id: 'a', kind: 'call', tool: 'fetch' }] });
  assert.equal(agent.compile(def).ok, true);
  assert.equal(agent.judge('not-json').decision, 'escalate');
  assert.equal(agent.judge('not-json').ok, false);
  assert.equal(agent.judge('{"status":"fail","score":0,"reason":"no"}').decision, 'reject');
  assert.equal(agent.judge('{"status":"pass","score":0.95,"reason":"ok"}').decision, 'accept');
  assert.equal(agent.judge('{"status":"pass","score":0.95,"reason":"ok"}', { irreversible: true, requireExplicitForIrreversible: true }).decision, 'escalate');

  const env = agent.ask.create({ questionId: 'q', slots: ['s'], options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }], generation: 1 });
  assert.equal(agent.ask.validate(env).ok, true);
  const session = agent.ask.open(env);
  assert.equal(session.start().ok, true);

  const events = agent.agui.toEvents({ runId: 'r', state: { x: 1 }, patches: [[{ op: 'replace', path: '/x', value: 2 }]] });
  assert.equal((agent.agui.fold(events).snapshot as { x: number }).x, 2);
  assert.equal(agent.agui.applyPatch({ x: 1 }, [{ op: 'replace', path: '/x', value: 3 }]).x, 3);
  assert.deepEqual(agent.agui.forks({ trace: [] }), []);
  const forkViews = agent.agui.forks({
    trace: [{ route: 'fork', value: { branches: [{ id: 'b1', side: 'local', value: { values: {} } }] } }],
  });
  assert.equal(forkViews.length, 1);
  assert.deepEqual(forkViews[0]!.namespace, ['b1']);

  const review = agent.review();
  const rev = review.open({ revision: 1, files: [{ path: 'a', content: 'x' }], author: 'a' });
  assert.equal(review.decide({ actor: 'b', decision: 'approve', expectedRevision: 1, expectedDigest: rev.digest }).ok, true);
});

test('createWorker leases, advances purely, records history, and surfaces refusals', () => {
  assert.throws(() => createWorker({}), AgentConfigError);
  assert.throws(() => createWorker({ agent: {} }), AgentConfigError);
  const agent = makeAgent();
  assert.throws(() => createWorker({ agent, id: '' }), AgentConfigError);
  assert.throws(() => createWorker({ agent, leaseTicks: 0 }), AgentConfigError);

  assert.throws(() => createWorker({ agent: 42 }), (e) => e instanceof AgentConfigError);
  assert.throws(() => createWorker({ agent: () => {} }), (e) => e instanceof AgentConfigError);
  const worker = createWorker({ agent });
  assert.equal(worker.id, 'worker-1');
  const lease = worker.lease(5);
  assert.equal(lease.expiresAtTick, 35);
  assert.equal(Object.isFrozen(worker), true);
  assert.equal(worker.advance(null, { kind: 'set' }).code, 'E_WORKER_RUN');
  assert.equal(worker.advance({ state: null }, { kind: 'set' }).code, 'E_WORKER_RUN');
  assert.equal(worker.advance({ state: { pc: 0, values: {}, effects: [], steps: 0, toolCalls: 0, done: false }, workerId: 'other' }, { kind: 'set' }).code, 'E_WORKER_LEASE');
  assert.equal(worker.advance({ state: { pc: 0, values: {}, effects: [], steps: 0, toolCalls: 0, done: false } }, { kind: 'bogus' }).fault, 'E_STEP_UNSUPPORTED');

  const run = {
    runId: 'r9',
    generation: 2,
    state: { pc: 0, values: {}, effects: [], steps: 0, toolCalls: 0, done: false },
    program: { instructions: [{}] },
    workerId: 'worker-1',
  };
  const out = worker.advance(run, { id: 's1', kind: 'set', value: 1 }, 7);
  assert.equal(out.ok, true);
  assert.equal(out.lsn, 1);
  assert.equal(out.done, true);
  const record = agent.history.read()[0]!;
  assert.equal(record.runId, 'r9');
  assert.equal(record.generation, 2);
  assert.equal(record.kind, 'step');
  assert.equal(record.taskPath, 's1');
  assert.equal(record.actor, 'worker-1');
  assert.equal(record.tick, 7);

  const minimal = createWorker({ agent, id: 'w2', leaseTicks: 5 });
  const bare = minimal.advance({ state: { pc: 0, values: {}, effects: [], steps: 0, toolCalls: 0, done: false } }, { kind: 'emit', event: 'e' });
  assert.equal(bare.ok, true);
  assert.equal(agent.history.read().at(-1)!.generation, 1);
  assert.equal(agent.history.read().at(-1)!.runId, 'run');

  const failing = createWorker({
    agent: {
      interpretStep,
      history: {
        append: () => ({ ok: false, error: 'E_FULL', field: 'x' }),
        read: () => [], head: () => ({ lsn: 0, digest: 'GENESIS' }), verify: () => ({ ok: true }),
      },
    },
  });
  const refused = failing.advance({ state: { pc: 0, values: {}, effects: [], steps: 0, toolCalls: 0, done: false } }, { kind: 'set', value: 1 });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'E_FULL');

  assert.equal(agent.plan.toString().slice(0, 1), 'f');
  assert.equal(planToDefinition({ goal: 'g', steps: [] }).do.length, 0);
  assert.equal(hash({ a: 1 }), hash({ a: 1 }));
});
