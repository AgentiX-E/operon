import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAgentHost, AgentHostError, HOST_ERRORS, HOST_GENESIS,
  createMemoryRuntime, createReferenceMemoryProvider,
} from '../../dist/agent/index.js';
import type {
  AgentHostDelegateRequest, AgentHostDelegateResult, AgentHostRunOptions, AgentHostRuntime, CompiledProgram,
} from '../../dist/agent/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectHostError = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error) => error instanceof AgentHostError && codeOf(error) === code);
};

function program(instructions: readonly Record<string, unknown>[], digest = 'program-digest'): CompiledProgram {
  return { dsl: 'test', digest, instructions: instructions as unknown as CompiledProgram['instructions'] };
}

const step = (pc: number, kind: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ pc, id: `s${pc}`, kind, ...extra });

const allowAll = (): AgentHostDelegateResult => ({ ok: true, value: { answer: 1 } });

test('createAgentHost validates its configuration surface', () => {
  for (const bad of [null, 'x', 7, [], true]) {
    expectHostError(() => createAgentHost(bad), HOST_ERRORS.CONFIG);
  }
  expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, extra: true }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: '', delegate: allowAll }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: '   ', delegate: allowAll }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ delegate: allowAll }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: 'r' }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: 'r', delegate: 'x' }), HOST_ERRORS.CONFIG);
  for (const badProgram of [{}, { digest: '', instructions: [] }, { digest: 'd' }, { digest: 'd', instructions: 'x' }, 'p']) {
    expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, program: badProgram }), HOST_ERRORS.CONFIG);
  }
  expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, memory: {} }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, memory: { contract: 'x', recall: allowAll, propose: allowAll } }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, memory: { contract: 'operon.memory.provider', recall: allowAll } }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, policy: {} }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, policy: 'x' }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, limits: 'x' }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, limits: { maxSteps: 1, other: 2 } }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, limits: { maxSteps: -1 } }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, limits: { maxToolCalls: 1.5 } }), HOST_ERRORS.CONFIG);
  expectHostError(() => createAgentHost({ runId: 'r', delegate: allowAll, limits: { maxDelegations: '1' } }), HOST_ERRORS.CONFIG);
  const valid = createAgentHost({ runId: 'r', delegate: allowAll, program: null, memory: null, policy: null, limits: {} });
  assert.equal(valid.contract, 'operon.agent.host');
  assert.equal(valid.runId, 'r');
  assert.equal(valid.hasMemory, false);
});

test('run validates options and state', async () => {
  const host = createAgentHost({ runId: 'r', delegate: allowAll });
  const runUnchecked = (options: unknown): Promise<unknown> => host.run(options as AgentHostRunOptions);
  for (const bad of [null, 'x', 7, []]) {
    await assert.rejects(runUnchecked(bad), (error) => error instanceof AgentHostError && codeOf(error) === HOST_ERRORS.CONFIG);
  }
  await assert.rejects(runUnchecked({ extra: true }), (error) => codeOf(error) === HOST_ERRORS.CONFIG);
  await assert.rejects(runUnchecked({ program: { digest: '', instructions: [] } }), (error) => codeOf(error) === HOST_ERRORS.CONFIG);
  await assert.rejects(runUnchecked({ state: 'x' }), (error) => codeOf(error) === HOST_ERRORS.CONFIG);
  await assert.rejects(runUnchecked({ state: [] }), (error) => codeOf(error) === HOST_ERRORS.CONFIG);
});

test('a local run interprets, gates and commits every step with a deterministic trace', async () => {
  const host = createAgentHost({
    runId: 'run-local',
    program: program([
      step(0, 'set', { value: { a: 1 } }),
      step(1, 'emit', { event: 'tick', args: { x: 2 } }),
    ]),
    delegate: allowAll,
  });
  const first = await host.run();
  assert.equal(first.ok, true);
  assert.equal(first.status, 'completed');
  assert.equal(first.code, null);
  assert.equal(first.counts.steps, 2);
  assert.equal(first.counts.delegated, 0);
  assert.equal(first.counts.commits, 2);
  assert.equal(first.trace.length, 2);
  assert.equal(first.trace[0]!.route, 'local');
  assert.equal(first.trace[0]!.effectType, 'set');
  assert.equal(first.trace[0]!.opId, null);
  assert.equal(first.trace[0]!.authority, null);
  assert.equal(first.trace[1]!.effectType, 'event');
  assert.equal(first.trace[1]!.value, null);
  assert.deepEqual(first.state.values, { s0: { a: 1 } });
  assert.equal(first.state.done, true);
  assert.equal(first.journal.position, 2);
  assert.notEqual(first.journal.digest, HOST_GENESIS);
  const second = await host.run();
  assert.deepEqual(second.trace, first.trace);
  assert.deepEqual(second.journal, first.journal);
});

test('a delegated effect reaches the delegate once, rebases the journal on server authority and replays idempotently', async () => {
  const requests: AgentHostDelegateRequest[] = [];
  const host = createAgentHost({
    runId: 'run-dual',
    program: program([
      step(0, 'set', { value: 1 }),
      step(1, 'call', { tool: 'lookup', args: { q: 'x' } }),
      step(2, 'run', { ref: 'skill-1' }),
      step(3, 'set', { value: 2 }),
    ]),
    delegate: (request: AgentHostDelegateRequest) => {
      requests.push(request);
      if (request.pc === 1) {
        return { ok: true, value: { hits: 2 }, authority: { position: 10, digest: 'server-10' } };
      }
      return { ok: true, value: { ran: true } };
    },
  });
  const outcome = await host.run();
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.counts.delegated, 2);
  assert.equal(outcome.counts.commits, 4);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.runId, 'run-dual');
  assert.equal(requests[0]!.pc, 1);
  assert.equal(requests[0]!.effect.type, 'tool');
  assert.equal(typeof requests[0]!.opId, 'string');
  assert.equal(requests[0]!.opId.length, 64);
  assert.notEqual(requests[0]!.opId, requests[1]!.opId);
  assert.equal(outcome.trace[0]!.route, 'local');
  assert.equal(outcome.trace[1]!.route, 'delegated');
  assert.equal(outcome.trace[1]!.opId, requests[0]!.opId);
  assert.deepEqual(outcome.trace[1]!.value, { hits: 2 });
  assert.equal(outcome.trace[1]!.position, 2);
  assert.deepEqual(outcome.trace[1]!.authority, { position: 10, digest: 'server-10' });
  assert.equal(outcome.trace[2]!.effectType, 'run');
  assert.equal(outcome.trace[2]!.position, 11);
  assert.equal(outcome.trace[2]!.authority, null);
  assert.deepEqual(outcome.state.values, { s0: 1, 'step.1': { hits: 2 }, 'step.2': { ran: true }, s3: 2 });
  assert.equal(outcome.journal.position, 12);
  const replay = await host.run();
  assert.equal(requests.length, 2, 'a replay must not call the delegate again');
  assert.deepEqual(replay.trace, outcome.trace);
  assert.deepEqual(replay.journal, outcome.journal);
});

test('delegate failures and malformed envelopes fail closed with named codes', async () => {
  const failWith = async (delegate: (request: AgentHostDelegateRequest) => unknown, expected: string): Promise<void> => {
    const host = createAgentHost({ runId: 'r', program: program([step(0, 'call', { tool: 't' })]), delegate });
    const outcome = await host.run();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.code, expected);
    assert.equal(outcome.counts.commits, 0);
    assert.equal(outcome.counts.delegated, 1);
    assert.equal(outcome.trace.length, 0);
    assert.equal(outcome.state.pc, 1);
  };
  await failWith(() => ({ ok: false }), HOST_ERRORS.DELEGATE_FAILED);
  await failWith(() => ({ ok: false, code: 'E_REMOTE_REFUSED' }), 'E_REMOTE_REFUSED');
  await failWith(() => { throw new Error('socket closed'); }, HOST_ERRORS.DELEGATE_FAILED);
  for (const malformed of [
    null, 'x', 7, [], { ok: 'yes' }, { ok: true, code: 5 }, { ok: true, authority: 'x' },
    { ok: true, authority: { position: -1, digest: 'd' } },
    { ok: true, authority: { position: 1.5, digest: 'd' } },
    { ok: true, authority: { position: 1, digest: '  ' } },
    { ok: false, code: 7 },
  ]) {
    await failWith(() => malformed, HOST_ERRORS.DELEGATE_RESULT);
  }
});

test('an explicit null authority is treated as absent', async () => {
  const host = createAgentHost({
    runId: 'r',
    program: program([step(0, 'call', { tool: 't' })]),
    delegate: () => ({ ok: true, value: 7, authority: null }),
  });
  const outcome = await host.run();
  assert.equal(outcome.ok, true);
  assert.equal(outcome.trace[0]!.authority, null);
  assert.equal(outcome.journal.position, 1);
  assert.equal(outcome.trace[0]!.value, 7);
  const valueless = createAgentHost({
    runId: 'r',
    program: program([step(0, 'call', { tool: 't' })]),
    delegate: () => ({ ok: true }),
  });
  const blank = await valueless.run();
  assert.equal(blank.ok, true);
  assert.equal(blank.trace[0]!.value, null);
  assert.equal(blank.state.values['step.0'], null);
});

test('a stale server authority receipt is a conflict, not a silent rollback', async () => {
  const host = createAgentHost({
    runId: 'r',
    program: program([step(0, 'call', { tool: 't' })]),
    delegate: () => ({ ok: true, value: 1, authority: { position: 0, digest: 'old' } }),
  });
  const outcome = await host.run();
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.code, HOST_ERRORS.AUTHORITY_STALE);
  assert.equal(outcome.counts.commits, 1);
  assert.equal(outcome.trace.length, 0);
  assert.deepEqual(outcome.journal, { position: 0, digest: HOST_GENESIS });
});

test('a server authority is monotonic in its own sequence, not compared to local step counts', async () => {
  const sequence = [4, 4, 9];
  let call = 0;
  const host = createAgentHost({
    runId: 'run-local-first',
    program: program([
      step(0, 'set', { value: 1 }),
      step(1, 'set', { value: 2 }),
      step(2, 'call', { tool: 'a' }),
      step(3, 'call', { tool: 'b' }),
      step(4, 'call', { tool: 'c' }),
    ]),
    delegate: () => ({ ok: true, value: call, authority: { position: sequence[call++] ?? 9, digest: `d${call}` } }),
  });
  const outcome = await host.run();
  assert.equal(outcome.ok, true);
  assert.equal(outcome.counts.delegated, 3);
  assert.deepEqual(outcome.trace[2]!.authority, { position: 4, digest: 'd1' });
  assert.deepEqual(outcome.trace[3]!.authority, { position: 4, digest: 'd2' });
  assert.deepEqual(outcome.trace[4]!.authority, { position: 9, digest: 'd3' });
  assert.equal(outcome.journal.position, 9);

  const positions = [5, 3];
  let index = 0;
  const stale = createAgentHost({
    runId: 'run-stale-second',
    program: program([step(0, 'call', { tool: 'a' }), step(1, 'call', { tool: 'b' })]),
    delegate: () => {
      const position = positions[index++]!;
      return { ok: true, value: index, authority: { position, digest: `s${position}` } };
    },
  });
  const refused = await stale.run();
  assert.equal(refused.ok, false);
  assert.equal(refused.code, HOST_ERRORS.AUTHORITY_STALE);
  assert.equal(refused.counts.commits, 2);
  assert.equal(refused.journal.position, 5);
});

test('budget, policy and verdict gates refuse without committing; faults fail the run', async () => {
  const two = program([step(0, 'set', { value: 1 }), step(1, 'call', { tool: 't' })]);
  const refused = async (
    options: Record<string, unknown>, expected: string, status: 'refused' | 'failed' = 'refused',
  ): Promise<void> => {
    const host = createAgentHost({ runId: 'r', delegate: allowAll, program: two, ...options });
    const outcome = await host.run();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.status, status);
    assert.equal(outcome.code, expected);
  };
  await refused({ limits: { maxSteps: 0 } }, 'E_GATE_BUDGET');
  await refused({ limits: { maxToolCalls: 0 } }, 'E_GATE_BUDGET');
  await refused({ limits: { maxDelegations: 0 } }, HOST_ERRORS.DELEGATION_BUDGET);
  await refused({ policy: { allow: () => false } }, 'E_GATE_POLICY');
  const raise = program([step(0, 'raise', { error: 'E_BOOM' })]);
  const host = createAgentHost({ runId: 'r', delegate: allowAll, program: raise });
  const raised = await host.run();
  assert.equal(raised.status, 'refused');
  assert.equal(raised.code, 'E_GATE_VERDICT');
  const fault = createAgentHost({ runId: 'r', delegate: allowAll, program: program([step(0, 'unknown-kind')]) });
  const faulted = await fault.run();
  assert.equal(faulted.status, 'failed');
  assert.equal(faulted.code, 'E_STEP_UNSUPPORTED');
  assert.equal(faulted.state.steps, 0);
});

test('run supports empty programs, initial state, program override and immediate completion', async () => {
  const host = createAgentHost({ runId: 'r', delegate: allowAll });
  const empty = await host.run();
  assert.equal(empty.ok, true);
  assert.equal(empty.status, 'completed');
  assert.equal(empty.counts.steps, 0);
  assert.deepEqual(empty.journal, { position: 0, digest: HOST_GENESIS });
  const explicitNull = await host.run({ program: null });
  assert.equal(explicitNull.ok, true);
  assert.equal(explicitNull.counts.steps, 0);
  const started = await host.run({
    program: program([step(0, 'set', { value: 1 }), step(1, 'set', { value: 2 })]),
    state: { pc: 1, values: { seed: true }, effects: [], steps: 3, toolCalls: 1, done: false },
  });
  assert.equal(started.ok, true);
  assert.equal(started.counts.commits, 1);
  assert.equal(started.state.pc, 2);
  assert.equal(started.state.steps, 4);
  const done = await host.run({
    program: program([step(0, 'set', { value: 1 })]),
    state: { pc: 0, values: {}, effects: [], steps: 0, toolCalls: 0, done: true },
  });
  assert.equal(done.ok, true);
  assert.equal(done.counts.commits, 0);
  const beyond = await host.run({
    program: program([step(0, 'set', { value: 1 })]),
    state: { pc: 5, values: {}, effects: [], steps: 0, toolCalls: 0, done: false },
  });
  assert.equal(beyond.ok, true);
  assert.equal(beyond.counts.commits, 0);
});

test('memory ports are wired through the host runtime', async () => {
  const provider = createReferenceMemoryProvider({
    remote: [{ id: 'r1', text: 'remote runbook', score: 1 }],
    local: [{ id: 'l1', text: 'local runbook', score: 2 }],
    localRecall: true,
    deviceId: 'dev-1',
    owner: 'owner-1',
    tickets: [{ token: 'ticket-1' }],
  });
  const memory = createMemoryRuntime({ provider });
  const host: AgentHostRuntime = createAgentHost({ runId: 'r', delegate: allowAll, memory });
  assert.equal(host.hasMemory, true);
  const recalled = await host.recall({
    query: 'runbook', ticket: { schema: 'operon.memory.ticket/1', token: 'ticket-1' },
  });
  assert.ok(recalled !== null);
  assert.equal(recalled.ok, true);
  assert.equal(recalled.ok ? recalled.counts.total : 0, 2);
  const proposed = await host.propose({ text: 'a new memory' });
  assert.ok(proposed !== null);
  assert.equal(proposed.ok, true);
  const bare = createAgentHost({ runId: 'r', delegate: allowAll });
  assert.equal(await bare.recall({ query: 'q' }), null);
  assert.equal(await bare.propose({ text: 'q' }), null);
});
