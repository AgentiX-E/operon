import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentHost, HOST_ERRORS, HOST_GENESIS } from '../../dist/agent/index.js';
import type {
  AgentHostDelegateRequest, AgentHostDelegateResult, CompiledProgram,
} from '../../dist/agent/index.js';

const program = (instructions: readonly Record<string, unknown>[], digest = 'fork-digest'): CompiledProgram =>
  ({ dsl: 'fork-test', digest, instructions: instructions as unknown as CompiledProgram['instructions'] });

const local = (
  id: string,
  steps: readonly Record<string, unknown>[] = [{ kind: 'set', id: 'note', value: `${id}-value` }],
): Record<string, unknown> => ({ id, side: 'local', steps });

const remote = (
  id: string,
  effect: Record<string, unknown> = { type: 'tool', tool: 'lookup', args: { q: 'alpha' } },
): Record<string, unknown> => ({ id, side: 'remote', effect });

const forkProgram = (branches: unknown, extra: Record<string, unknown> = {}): CompiledProgram => program([
  { pc: 0, id: 's0', kind: 'set', value: { seed: 1 } },
  { pc: 1, id: 'f1', kind: 'fork', branches, ...extra },
]);

async function expectForkFailure(
  branches: unknown,
  extra: Record<string, unknown>,
  code: string,
  limits?: Record<string, unknown>,
): Promise<{ calls: number; steps: number }> {
  let calls = 0;
  const host = createAgentHost({
    runId: 'reject',
    program: forkProgram(branches, extra),
    delegate: () => {
      calls += 1;
      return { ok: true, value: 1, authority: { position: 1, digest: 'd' } } satisfies AgentHostDelegateResult;
    },
    ...(limits !== undefined ? { limits } : {}),
  });
  const out = await host.run();
  assert.equal(out.ok, false);
  assert.equal(out.code, code);
  return { calls, steps: out.state.steps };
}

test('fork refuses malformed branch descriptors, modes and memory requests before any dispatch', async () => {
  const invalidBranches: unknown[] = [
    undefined,
    'x',
    [],
    [null],
    [{ id: 'a', side: 'local', steps: [{ kind: 'set', value: 1 }], extra: 1 }],
    [{ side: 'local', steps: [{ kind: 'set', value: 1 }] }],
    [{ id: '   ', side: 'local', steps: [{ kind: 'set', value: 1 }] }],
    [{ id: 'a', side: 'local', steps: 'x' }],
    [{ id: 'a', side: 'local', steps: [] }],
    [{ id: 'a', side: 'local', steps: [{ kind: 'set', value: 1 }], effect: { type: 'tool' } }],
    [{ id: 'a', side: 'local', steps: ['x'] }],
    [{ id: 'a', side: 'local', steps: [{ kind: 'call', tool: 't' }] }],
    [{ id: 'a', side: 'remote', steps: [{ kind: 'set', value: 1 }], effect: { type: 'tool' } }],
    [{ id: 'a', side: 'remote', effect: 'x' }],
    [{ id: 'a', side: 'remote', effect: { type: 'set' } }],
    [{ id: 'a', side: 'remote' }],
    [{ id: 'a', steps: [{ kind: 'set', value: 1 }] }],
    [{ id: 'a', side: 'weird' }],
    [remote('a'), remote('a', { type: 'run', command: ['echo'] })],
  ];
  for (const branches of invalidBranches) {
    const result = await expectForkFailure(branches, {}, HOST_ERRORS.FORK_INPUT);
    assert.equal(result.calls, 0, JSON.stringify(branches));
  }
  const badExtras: Array<Record<string, unknown>> = [
    { mode: 'weird' },
    { memory: 'x' },
    { memory: [] },
    { memory: { query: 'q', extra: 1 } },
    { memory: { query: '  ' } },
    { memory: { query: 7 } },
    { memory: { query: 'q', ticket: 'x' } },
  ];
  for (const extra of badExtras) {
    const result = await expectForkFailure([remote('a')], extra, HOST_ERRORS.FORK_INPUT);
    assert.equal(result.calls, 0);
  }
  const noMemoryRuntime = await expectForkFailure([local('a')], { memory: { query: 'q' } }, HOST_ERRORS.FORK_MEMORY);
  assert.equal(noMemoryRuntime.calls, 0);
});

test('fork budget gates count local branch steps, tool branches and delegations before dispatch', async () => {
  const stepsRefusal = await expectForkFailure(
    [local('a', [{ kind: 'set', value: 1 }, { kind: 'set', value: 2 }])], {}, 'E_GATE_BUDGET', { maxSteps: 2 },
  );
  assert.equal(stepsRefusal.calls, 0);
  const toolRefusal = await expectForkFailure([remote('t')], {}, 'E_GATE_BUDGET', { maxToolCalls: 0 });
  assert.equal(toolRefusal.calls, 0);
  const delegationRefusal = await expectForkFailure(
    [remote('a'), remote('b', { type: 'run', command: ['echo'] })], {}, HOST_ERRORS.DELEGATION_BUDGET, { maxDelegations: 1 },
  );
  assert.equal(delegationRefusal.calls, 0);
});

test('fork runs local and remote branches in parallel and aggregates in declaration order', async () => {
  let inFlight = 0;
  let peak = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const calls: AgentHostDelegateRequest[] = [];
  const delegate = async (request: AgentHostDelegateRequest): Promise<AgentHostDelegateResult> => {
    calls.push(request);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    if (inFlight === 2) release();
    await gate;
    inFlight -= 1;
    return {
      ok: true,
      value: { from: String(request.effect.type), branch: (request.step as Record<string, unknown>).branch as string },
      authority: { position: request.effect.type === 'tool' ? 2 : 1, digest: `digest-${request.effect.type}` },
    };
  };
  const host = createAgentHost({
    runId: 'parallel',
    program: forkProgram([
      { id: 'local-a', side: 'local', steps: [{ kind: 'set', id: 'note', value: 'alpha local' }, { kind: 'emit', event: 'tick', args: { n: 1 } }] },
      remote('remote-tool'),
      remote('remote-run', { type: 'run', command: ['echo', 'alpha'] }),
    ], { mode: 'parallel' }),
    delegate,
  });
  const fallback = setTimeout(release, 500);
  let out;
  try {
    out = await host.run();
  } finally {
    clearTimeout(fallback);
  }
  assert.equal(peak, 2);
  assert.equal(out.ok, true);
  assert.equal(out.status, 'completed');
  assert.equal(out.code, null);
  assert.equal(out.counts.delegated, 2);
  assert.equal(out.counts.steps, 4);
  assert.equal(out.state.toolCalls, 1);
  assert.equal(out.trace.length, 2);
  const entry = out.trace[1]!;
  assert.equal(entry.route, 'fork');
  assert.equal(entry.effectType, 'fork');
  assert.equal(entry.opId, null);
  assert.equal(entry.position, 2);
  assert.deepEqual(entry.authority, { position: 2, digest: 'digest-tool' });
  assert.deepEqual(out.journal, { position: 2, digest: 'digest-tool' });
  const aggregate = entry.value as Record<string, unknown>;
  assert.equal(aggregate.schema, 'operon.agent.fork/1');
  assert.equal(aggregate.mode, 'parallel');
  assert.equal(aggregate.memory, null);
  const branches = aggregate.branches as Array<Record<string, unknown>>;
  assert.equal(branches.length, 3);
  assert.equal(branches[0]!.id, 'local-a');
  assert.equal(branches[0]!.side, 'local');
  assert.equal('opId' in branches[0]!, false);
  assert.deepEqual(branches[0]!.value, {
    values: { note: 'alpha local' },
    effects: [
      { type: 'set', id: 'note', value: 'alpha local' },
      { type: 'event', event: 'tick', data: { n: 1 } },
    ],
    steps: 2,
  });
  assert.equal(branches[1]!.id, 'remote-tool');
  assert.equal(branches[1]!.side, 'remote');
  assert.match(String(branches[1]!.opId), /^[0-9a-f]{64}$/);
  assert.deepEqual(branches[1]!.value, { from: 'tool', branch: 'remote-tool' });
  assert.equal(branches[2]!.id, 'remote-run');
  assert.deepEqual(branches[2]!.value, { from: 'run', branch: 'remote-run' });
  assert.deepEqual(out.state.values['step.1'], aggregate);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => (call.step as Record<string, unknown>).branch).sort(), ['remote-run', 'remote-tool']);
  assert.deepEqual(calls.map((call) => call.effect.type).sort(), ['run', 'tool']);
});

test('fork serial mode executes delegated branches strictly in declaration order', async () => {
  const order: string[] = [];
  const delegate = (request: AgentHostDelegateRequest): AgentHostDelegateResult => {
    order.push(String((request.step as Record<string, unknown>).branch));
    return { ok: true, value: order.length };
  };
  const host = createAgentHost({
    runId: 'serial',
    program: program([{
      pc: 0, id: 'f0', kind: 'fork', mode: 'serial',
      branches: [remote('r1', { type: 'run', command: ['a'] }), remote('r2')],
    }]),
    delegate,
  });
  const out = await host.run();
  assert.equal(out.ok, true);
  assert.deepEqual(order, ['r1', 'r2']);
  const aggregate = out.trace[0]!.value as Record<string, unknown>;
  assert.equal(aggregate.mode, 'serial');
  assert.deepEqual((aggregate.branches as Array<Record<string, unknown>>).map((branch) => branch.value), [1, 2]);
  assert.equal(out.counts.delegated, 2);
  assert.equal(out.state.toolCalls, 1);
  assert.equal(out.journal.position, 1);
});

test('fork recalls combined memory concurrently with its branches and folds the outcome into the aggregate', async () => {
  let starts = 0;
  let releaseBoth!: () => void;
  const both = new Promise<void>((resolve) => { releaseBoth = resolve; });
  const barrier = async (): Promise<void> => {
    starts += 1;
    if (starts === 2) releaseBoth();
    await both;
  };
  const recallCalls: unknown[] = [];
  const envelope = {
    ok: true, schema: 'operon.memory.envelope/1', query: 'alpha', items: [],
    local: { status: 'merged', code: null },
    counts: { local: 0, remote: 0, total: 0, unusable: 0, duplicates: 0, truncated: 0 },
    digest: 'mem-digest',
  };
  const memory = {
    contract: 'operon.memory.provider',
    recall: async (input: unknown) => {
      recallCalls.push(input);
      await barrier();
      return envelope;
    },
    propose: async () => ({ ok: true, admitted: true, id: null, reason: null }),
  };
  const delegate = async (): Promise<AgentHostDelegateResult> => {
    await barrier();
    return { ok: true, value: 'branch-value' };
  };
  const host = createAgentHost({
    runId: 'memory-fork',
    program: program([{
      pc: 0, id: 'f0', kind: 'fork',
      branches: [remote('r1')],
      memory: { query: 'alpha', ticket: { schema: 'operon.memory.ticket/1', token: 'tk-1' } },
    }]),
    delegate,
    memory,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('memory recall did not run concurrently with the branches')), 3000);
    timer.unref();
  });
  const out = await Promise.race([host.run(), timeout]);
  clearTimeout(timer);
  assert.equal(starts, 2);
  assert.deepEqual(recallCalls, [{ query: 'alpha', ticket: { schema: 'operon.memory.ticket/1', token: 'tk-1' } }]);
  const aggregate = out.trace[0]!.value as Record<string, unknown>;
  assert.deepEqual(aggregate.memory, envelope);
  assert.equal((out.trace[0]!.value as Record<string, unknown>).memory === null, false);
});

test('fork accepts a memory request without a ticket and degrades a failing recall instead of failing the run', async () => {
  const recallCalls: unknown[] = [];
  const host = createAgentHost({
    runId: 'memory-degraded',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches: [local('a')], memory: { query: 'beta' } }]),
    delegate: () => ({ ok: true, value: null }),
    memory: {
      contract: 'operon.memory.provider',
      recall: async (input: unknown) => {
        recallCalls.push(input);
        throw new Error('memory provider offline');
      },
      propose: async () => ({ ok: true, admitted: true, id: null, reason: null }),
    },
  });
  const out = await host.run();
  assert.equal(out.ok, true);
  assert.deepEqual(recallCalls, [{ query: 'beta' }]);
  assert.deepEqual((out.trace[0]!.value as Record<string, unknown>).memory, {
    ok: false, degraded: true, code: 'E_MEMORY_PROVIDER_FAILED', cause: null,
  });
});

test('fork fails closed when a branch refuses, when authority is stale, or commits a local receipt without authority', async () => {
  const refusalHost = createAgentHost({
    runId: 'refuse',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches: [remote('a'), remote('b', { type: 'run', command: ['x'] })] }]),
    delegate: (request: AgentHostDelegateRequest) => (request.effect.type === 'tool'
      ? { ok: true, value: 'ok', authority: { position: 1, digest: 'd1' } }
      : { ok: false, code: 'E_REMOTE_DENIED' }),
  });
  const refused = await refusalHost.run();
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 'failed');
  assert.equal(refused.code, 'E_REMOTE_DENIED');
  assert.deepEqual(refused.journal, { position: 1, digest: 'd1' });
  assert.equal(refused.counts.delegated, 2);
  assert.equal(refused.trace.length, 0);

  const refusalNoAuthority = createAgentHost({
    runId: 'refuse-bare',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches: [remote('a')] }]),
    delegate: () => ({ ok: false, code: 'E_X' }),
  });
  const bare = await refusalNoAuthority.run();
  assert.equal(bare.status, 'failed');
  assert.equal(bare.code, 'E_X');
  assert.deepEqual(bare.journal, { position: 0, digest: HOST_GENESIS });

  const staleHost = createAgentHost({
    runId: 'stale',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches: [remote('a')] }]),
    delegate: () => ({ ok: true, value: 1, authority: { position: 0, digest: 'zero' } }),
  });
  const stale = await staleHost.run();
  assert.equal(stale.ok, false);
  assert.equal(stale.code, HOST_ERRORS.AUTHORITY_STALE);
  assert.deepEqual(stale.journal, { position: 0, digest: HOST_GENESIS });

  let calls = 0;
  const receiptHost = createAgentHost({
    runId: 'receipt',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches: [remote('a')] }]),
    delegate: () => {
      calls += 1;
      return { ok: true };
    },
  });
  const receipt = await receiptHost.run();
  assert.equal(calls, 1);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.journal.position, 1);
  assert.equal(receipt.trace[0]!.authority, null);
  const branch = (receipt.trace[0]!.value as { branches: Array<Record<string, unknown>> }).branches[0]!;
  assert.equal(branch.value, null);
});

test('fork replays cached remote branch receipts without calling the delegate again', async () => {
  let calls = 0;
  const delegate = (): AgentHostDelegateResult => {
    calls += 1;
    return { ok: true, value: calls, authority: { position: calls, digest: `d${calls}` } };
  };
  const host = createAgentHost({
    runId: 'replay',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches: [remote('a'), remote('b', { type: 'run', command: ['y'] })] }]),
    delegate,
  });
  const first = await host.run();
  const second = await host.run();
  assert.equal(calls, 2);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.counts.delegated, 2);
  assert.equal(second.counts.delegated, 2);
  assert.deepEqual(first.journal, { position: 2, digest: 'd2' });
  assert.deepEqual(second.journal, { position: 2, digest: 'd2' });
  assert.deepEqual(
    (first.trace[0]!.value as { branches: Array<Record<string, unknown>> }).branches.map((branch) => branch.value),
    [1, 2],
  );
  assert.deepEqual(
    (second.trace[0]!.value as { branches: Array<Record<string, unknown>> }).branches.map((branch) => branch.value),
    [1, 2],
  );
});

test('fork with only local branches never calls the delegate and commits a local fork receipt', async () => {
  let calls = 0;
  const host = createAgentHost({
    runId: 'local-only',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches: [local('a'), local('b', [{ kind: 'emit', event: 'x' }])], memory: null }]),
    delegate: () => {
      calls += 1;
      return { ok: true };
    },
  });
  const out = await host.run();
  assert.equal(calls, 0);
  assert.equal(out.ok, true);
  assert.equal(out.journal.position, 1);
  assert.equal(out.trace[0]!.route, 'fork');
  assert.equal(out.trace[0]!.authority, null);
  const branches = (out.trace[0]!.value as { branches: Array<Record<string, unknown>> }).branches;
  assert.deepEqual(branches.map((branch) => branch.id), ['a', 'b']);
  assert.equal(out.state.steps, 3);
});
