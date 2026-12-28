// Nested and recursive fork semantics: a local branch may hold nested `fork`
// steps up to `MAX_FORK_DEPTH`, every nested remote branch derives a
// path-scoped idempotency key, and the whole fork tree folds its authority
// receipts against one pre-fork floor before a single CAS commit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentHost, HOST_ERRORS, HOST_GENESIS, MAX_FORK_DEPTH } from '../../dist/agent/index.js';
import type {
  AgentHostDelegateRequest, AgentHostDelegateResult, CompiledProgram,
} from '../../dist/agent/index.js';

const program = (instructions: readonly Record<string, unknown>[]): CompiledProgram =>
  ({ dsl: 'fork-nested', digest: 'fork-nested-1', instructions: instructions as unknown as CompiledProgram['instructions'] });

const forkStep = (branches: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ pc: 0, id: 'f0', kind: 'fork', branches, ...extra });

const local = (id: string, steps: readonly Record<string, unknown>[]): Record<string, unknown> =>
  ({ id, side: 'local', steps });

const remote = (id: string, effect: Record<string, unknown>): Record<string, unknown> =>
  ({ id, side: 'remote', effect });

const tool = (name = 'lookup'): Record<string, unknown> => ({ type: 'tool', tool: name, args: { q: 'alpha' } });
const run = (): Record<string, unknown> => ({ type: 'run', command: ['echo', 'alpha'] });

interface Recorded {
  readonly request: AgentHostDelegateRequest;
}

function recordingDelegate(
  respond: (request: AgentHostDelegateRequest) => AgentHostDelegateResult,
): { readonly calls: Recorded[]; readonly delegate: (request: AgentHostDelegateRequest) => AgentHostDelegateResult } {
  const calls: Recorded[] = [];
  return {
    calls,
    delegate: (request) => {
      calls.push({ request });
      return respond(request);
    },
  };
}

const byBranch = (branch: string, position: number): AgentHostDelegateResult => ({
  ok: true,
  value: { from: branch, branch },
  authority: { position, digest: `d-${branch}` },
});

test('a nested fork runs inside its local branch and folds its remote leaves into the aggregate', async () => {
  const { calls, delegate } = recordingDelegate((request: AgentHostDelegateRequest) => {
    const branch = String((request.step as Record<string, unknown>).branch);
    const path = (request.step as Record<string, unknown>).path as readonly string[] | undefined;
    if (branch === 'inner-tool') {
      return {
        ok: true,
        value: { from: 'tool', branch, ...(path === undefined ? {} : { path: [...path] }) },
        authority: { position: 3, digest: 'd-inner-tool' },
      };
    }
    return { ok: true, value: { from: 'run', branch }, authority: { position: 1, digest: 'd-remote-run' } };
  });
  const host = createAgentHost({
    runId: 'nested-parallel',
    program: program([forkStep([
      local('outer', [
        { kind: 'set', id: 'note', value: 'outer-start' },
        {
          kind: 'fork',
          mode: 'serial',
          branches: [
            remote('inner-tool', tool()),
            local('inner-local', [
              { kind: 'set', id: 'inner', value: 1 },
              { kind: 'emit', event: 'inner.tick' },
            ]),
          ],
        },
        { kind: 'emit', event: 'outer.tick' },
      ]),
      remote('remote-run', run()),
    ])]),
    delegate,
  });
  const out = await host.run();
  assert.equal(out.ok, true);
  assert.equal(out.status, 'completed');
  assert.equal(out.counts.delegated, 2);
  assert.equal(out.counts.commits, 1);
  // One top-level fork step plus five local steps (set, nested fork, two
  // nested local steps, emit) and one delegated tool branch.
  assert.equal(out.state.steps, 6);
  assert.equal(out.state.toolCalls, 1);
  assert.deepEqual(out.journal, { position: 3, digest: 'd-inner-tool' });
  assert.equal(out.trace.length, 1);
  assert.deepEqual(out.trace[0]!.authority, { position: 3, digest: 'd-inner-tool' });

  const aggregate = out.trace[0]!.value as Record<string, unknown>;
  assert.equal(aggregate.schema, 'operon.agent.fork/1');
  assert.equal(aggregate.mode, 'parallel');
  assert.equal(aggregate.memory, null);
  const branches = aggregate.branches as Array<Record<string, unknown>>;
  assert.deepEqual(branches.map((branch) => branch.id), ['outer', 'remote-run']);
  assert.equal(branches[1]!.value !== null, true);

  const outerValue = branches[0]!.value as Record<string, unknown>;
  assert.deepEqual(outerValue.steps, 5);
  const outerValues = outerValue.values as Record<string, unknown>;
  assert.equal(outerValues.note, 'outer-start');
  const nested = outerValues['fork.1'] as Record<string, unknown>;
  assert.equal(nested.schema, 'operon.agent.fork/1');
  assert.equal(nested.mode, 'serial');
  assert.equal(nested.memory, null);
  const nestedBranches = nested.branches as Array<Record<string, unknown>>;
  assert.deepEqual(nestedBranches.map((branch) => branch.id), ['inner-tool', 'inner-local']);
  assert.match(String(nestedBranches[0]!.opId), /^[0-9a-f]{64}$/);
  assert.deepEqual(nestedBranches[0]!.value, {
    from: 'tool', branch: 'inner-tool', path: ['outer', 'fork.1'],
  });
  assert.deepEqual(nestedBranches[1]!.value, {
    values: { inner: 1 },
    effects: [
      { type: 'set', id: 'inner', value: 1 },
      { type: 'event', event: 'inner.tick', data: null },
    ],
    steps: 2,
  });
  const outerEffects = outerValue.effects as Array<Record<string, unknown>>;
  assert.deepEqual(outerEffects.map((effect) => effect.type), ['set', 'fork', 'event']);

  assert.equal(calls.length, 2);
  const nestedCall = calls.find((call) => (call.request.step as Record<string, unknown>).branch === 'inner-tool');
  assert.ok(nestedCall);
  assert.deepEqual((nestedCall.request.step as Record<string, unknown>).path, ['outer', 'fork.1']);
  assert.deepEqual(nestedCall.request.effect, tool());
  const topCall = calls.find((call) => (call.request.step as Record<string, unknown>).branch === 'remote-run');
  assert.ok(topCall);
  assert.equal('path' in (topCall.request.step as Record<string, unknown>), false);
});

test('top-level remote branch opIds stay unchanged when a local branch nests forks', async () => {
  const { calls, delegate } = recordingDelegate((request) => (
    byBranch(String((request.step as Record<string, unknown>).branch), 1)
  ));
  const host = createAgentHost({
    runId: 'nested-opid',
    program: program([forkStep([
      local('outer', [{ kind: 'fork', branches: [remote('inner', tool())] }]),
      remote('top', run()),
    ])]),
    delegate,
  });
  const out = await host.run();
  assert.equal(out.ok, true);
  const aggregate = out.trace[0]!.value as Record<string, unknown>;
  const branches = aggregate.branches as Array<Record<string, unknown>>;
  const topOpId = branches[1]!.opId;
  const topCall = calls.find((call) => (call.request.step as Record<string, unknown>).branch === 'top');
  assert.ok(topCall);
  assert.equal(topCall.request.opId, topOpId);
  const nestedCall = calls.find((call) => (call.request.step as Record<string, unknown>).branch === 'inner');
  assert.ok(nestedCall);
  assert.notEqual(nestedCall.request.opId, topOpId);
});

test('nested fork memory recall runs concurrently with its branches and folds into the nested aggregate', async () => {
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
    ok: true, schema: 'operon.memory.envelope/1', query: 'nested', items: [],
    local: { status: 'merged', code: null },
    counts: { local: 0, remote: 0, total: 0, unusable: 0, duplicates: 0, truncated: 0 },
    digest: 'nested-mem',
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
  const delegate = async (request: AgentHostDelegateRequest): Promise<AgentHostDelegateResult> => {
    const branch = String((request.step as Record<string, unknown>).branch);
    // Only the outer remote branch joins the barrier: the run resolves only
    // when both the branch and the nested memory recall are in flight.
    if (branch === 'outer-run') await barrier();
    return byBranch(branch, 1);
  };
  const host = createAgentHost({
    runId: 'nested-memory',
    program: program([forkStep([
      local('outer', [{
        kind: 'fork',
        branches: [remote('inner-tool', tool())],
        memory: { query: 'nested' },
      }]),
      remote('outer-run', run()),
    ])]),
    delegate,
    memory,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('nested memory recall did not run concurrently with the branches')), 3000);
    timer.unref();
  });
  const out = await Promise.race([host.run(), timeout]);
  clearTimeout(timer);
  assert.equal(starts, 2);
  assert.equal(out.ok, true);
  assert.deepEqual(recallCalls, [{ query: 'nested' }]);
  const aggregate = out.trace[0]!.value as Record<string, unknown>;
  assert.equal(aggregate.memory, null);
  const outerValue = (aggregate.branches as Array<Record<string, unknown>>)[0]!.value as Record<string, unknown>;
  const nested = (outerValue.values as Record<string, unknown>)['fork.0'] as Record<string, unknown>;
  assert.deepEqual(nested.memory, envelope);
});

test('a failing nested memory recall degrades instead of failing the fork', async () => {
  const host = createAgentHost({
    runId: 'nested-memory-degraded',
    program: program([forkStep([local('outer', [{
      kind: 'fork',
      branches: [remote('inner-tool', tool())],
      memory: { query: 'nested' },
    }])])]),
    delegate: () => byBranch('inner-tool', 1),
    memory: {
      contract: 'operon.memory.provider',
      recall: async () => {
        throw new Error('memory offline');
      },
      propose: async () => ({ ok: true, admitted: true, id: null, reason: null }),
    },
  });
  const out = await host.run();
  assert.equal(out.ok, true);
  const aggregate = out.trace[0]!.value as Record<string, unknown>;
  const outerValue = (aggregate.branches as Array<Record<string, unknown>>)[0]!.value as Record<string, unknown>;
  const nested = (outerValue.values as Record<string, unknown>)['fork.0'] as Record<string, unknown>;
  assert.deepEqual(nested.memory, {
    ok: false, degraded: true, code: 'E_MEMORY_PROVIDER_FAILED', cause: null,
  });
});

test('a nested fork that declares memory without a host memory runtime fails before any dispatch', async () => {
  let calls = 0;
  const host = createAgentHost({
    runId: 'nested-memory-missing',
    program: program([forkStep([
      local('outer', [{
        kind: 'fork',
        branches: [remote('inner-tool', tool())],
        memory: { query: 'nested' },
      }]),
      remote('outer-run', run()),
    ])]),
    delegate: () => {
      calls += 1;
      return byBranch('x', 1);
    },
  });
  const out = await host.run();
  assert.equal(out.ok, false);
  assert.equal(out.code, HOST_ERRORS.FORK_MEMORY);
  assert.equal(calls, 0);
});

test('nested fork steps reject malformed descriptors and depth overflow before any dispatch', async () => {
  const invalidNested: unknown[] = [
    [local('outer', [{ kind: 'call', tool: 'x' }])],
    [local('outer', [{ kind: 'fork', extra: true, branches: [remote('inner', tool())] }])],
    [local('outer', [{ kind: 'fork', branches: [] }])],
    [local('outer', [{ kind: 'fork', mode: 'weird', branches: [remote('inner', tool())] }])],
    [local('outer', [{ kind: 'fork', memory: { query: ' ' }, branches: [remote('inner', tool())] }])],
    [local('outer', [{
      kind: 'fork',
      branches: [
        { id: 'dup', side: 'local', steps: [{ kind: 'set', value: 1 }] },
        { id: 'dup', side: 'local', steps: [{ kind: 'set', value: 2 }] },
      ],
    }])],
  ];
  for (const branches of invalidNested) {
    let calls = 0;
    const host = createAgentHost({
      runId: 'nested-invalid',
      program: program([forkStep(branches)]),
      delegate: () => {
        calls += 1;
        return { ok: true, value: 1 };
      },
    });
    const out = await host.run();
    assert.equal(out.ok, false, JSON.stringify(branches));
    assert.equal(out.code, HOST_ERRORS.FORK_INPUT);
    assert.equal(calls, 0);
  }
  const nest = (levels: number): Record<string, unknown>[] => {
    if (levels <= 1) return [{ kind: 'set', value: levels }];
    return [
      { kind: 'set', value: levels },
      { kind: 'fork', branches: [local('level', nest(levels - 1))] },
    ];
  };
  let calls = 0;
  const tooDeep = createAgentHost({
    runId: 'nested-depth',
    program: program([forkStep([local('root', nest(MAX_FORK_DEPTH + 1))])]),
    delegate: () => {
      calls += 1;
      return { ok: true, value: 1 };
    },
  });
  const overflow = await tooDeep.run();
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, HOST_ERRORS.FORK_DEPTH);
  assert.equal(calls, 0);

  const atLimit = createAgentHost({
    runId: 'nested-depth-limit',
    program: program([forkStep([local('root', nest(MAX_FORK_DEPTH))])]),
    delegate: () => {
      calls += 1;
      return { ok: true, value: 1 };
    },
  });
  const ok = await atLimit.run();
  assert.equal(ok.ok, true);
  assert.equal(calls, 0);
});

test('nested fork cost is charged to step, tool call and delegation budgets before dispatch', async () => {
  const nested = [local('outer', [
    { kind: 'set', value: 1 },
    {
      kind: 'fork',
      branches: [
        remote('inner-tool', tool()),
        local('inner-local', [{ kind: 'set', value: 2 }, { kind: 'set', value: 3 }]),
      ],
    },
  ])];

  let calls = 0;
  const delegate = (): AgentHostDelegateResult => {
    calls += 1;
    return byBranch('x', 1);
  };
  const stepRefusal = await createAgentHost({
    runId: 'nested-budget-steps',
    program: program([forkStep(nested)]),
    delegate,
    limits: { maxSteps: 4 },
  }).run();
  assert.equal(stepRefusal.ok, false);
  assert.equal(stepRefusal.status, 'refused');
  assert.equal(stepRefusal.code, 'E_GATE_BUDGET');
  assert.equal(calls, 0);

  const toolRefusal = await createAgentHost({
    runId: 'nested-budget-tools',
    program: program([forkStep(nested)]),
    delegate,
    limits: { maxToolCalls: 0 },
  }).run();
  assert.equal(toolRefusal.code, 'E_GATE_BUDGET');
  assert.equal(calls, 0);

  const delegationRefusal = await createAgentHost({
    runId: 'nested-budget-delegations',
    program: program([forkStep([...nested, remote('outer-run', run())])]),
    delegate,
    limits: { maxDelegations: 1 },
  }).run();
  assert.equal(delegationRefusal.code, HOST_ERRORS.DELEGATION_BUDGET);
  assert.equal(calls, 0);
  assert.equal(delegationRefusal.counts.delegated, 0);
});

test('nested fork policy is checked before dispatch and allows an explicit pass', async () => {
  const branches = [
    local('outer', [
      { kind: 'set', id: 'pre', value: 1 },
      { kind: 'fork', branches: [remote('inner-tool', tool())] },
    ]),
    remote('outer-run', run()),
  ];
  let calls = 0;
  const delegate = (): AgentHostDelegateResult => {
    calls += 1;
    return { ok: true, value: 1, authority: { position: calls, digest: `d${calls}` } };
  };
  // Allow the top-level fork (it contains a nested fork step) but deny the
  // nested fork itself (its branches carry no nested fork step).
  const denyNested = {
    allow: (effect: unknown): boolean => {
      const list = (effect as { branches?: Array<{ steps?: Array<{ kind?: string }> }> }).branches ?? [];
      return list.some((branch) => Array.isArray(branch.steps) && branch.steps.some((s) => s.kind === 'fork'));
    },
  };
  const refused = await createAgentHost({
    runId: 'nested-policy-deny',
    program: program([forkStep(branches)]),
    delegate,
    policy: denyNested,
  }).run();
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 'refused');
  assert.equal(refused.code, 'E_GATE_POLICY');
  assert.equal(calls, 0);

  const allowed = await createAgentHost({
    runId: 'nested-policy-allow',
    program: program([forkStep(branches)]),
    delegate,
    policy: { allow: () => true },
  }).run();
  assert.equal(allowed.ok, true);
  assert.equal(calls, 2);
});

test('nested failures close the fork with its folded authority and stale nested receipts conflict', async () => {
  const branches = [
    local('outer', [{ kind: 'fork', branches: [remote('inner-tool', tool())] }]),
    remote('outer-run', run()),
  ];
  const denied = await createAgentHost({
    runId: 'nested-denied',
    program: program([forkStep(branches)]),
    delegate: (request: AgentHostDelegateRequest) => {
      const branch = String((request.step as Record<string, unknown>).branch);
      return branch === 'inner-tool'
        ? { ok: false, code: 'E_REMOTE_DENIED' }
        : { ok: true, value: 'ok', authority: { position: 2, digest: 'd2' } };
    },
  }).run();
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 'failed');
  assert.equal(denied.code, 'E_REMOTE_DENIED');
  assert.deepEqual(denied.journal, { position: 2, digest: 'd2' });
  assert.equal(denied.counts.delegated, 2);
  assert.equal(denied.trace.length, 0);

  const stale = await createAgentHost({
    runId: 'nested-stale',
    program: program([forkStep(branches)]),
    delegate: (request: AgentHostDelegateRequest) => {
      const branch = String((request.step as Record<string, unknown>).branch);
      return branch === 'inner-tool'
        ? { ok: true, value: 1, authority: { position: 0, digest: 'zero' } }
        : { ok: true, value: 2, authority: { position: 2, digest: 'd2' } };
    },
  }).run();
  assert.equal(stale.ok, false);
  assert.equal(stale.code, HOST_ERRORS.AUTHORITY_STALE);
  assert.deepEqual(stale.journal, { position: 0, digest: HOST_GENESIS });

  const bare = await createAgentHost({
    runId: 'nested-bare',
    program: program([forkStep(branches)]),
    delegate: (request: AgentHostDelegateRequest) => {
      const branch = String((request.step as Record<string, unknown>).branch);
      return branch === 'inner-tool' ? { ok: true } : { ok: true, value: 'outer' };
    },
  }).run();
  assert.equal(bare.ok, true);
  assert.equal(bare.journal.position, 1);
  assert.equal(bare.trace[0]!.authority, null);
  const aggregate = bare.trace[0]!.value as Record<string, unknown>;
  const outerValue = (aggregate.branches as Array<Record<string, unknown>>)[0]!.value as Record<string, unknown>;
  const nested = (outerValue.values as Record<string, unknown>)['fork.0'] as Record<string, unknown>;
  assert.equal((nested.branches as Array<Record<string, unknown>>)[0]!.value, null);
});

test('nested remote branch receipts replay from cache across runs', async () => {
  const { calls, delegate } = recordingDelegate((request) => (
    byBranch(String((request.step as Record<string, unknown>).branch), calls.length)
  ));
  const host = createAgentHost({
    runId: 'nested-replay',
    program: program([forkStep([
      local('outer', [{ kind: 'fork', branches: [remote('inner-tool', tool())] }]),
      remote('outer-run', run()),
    ])]),
    delegate,
  });
  const first = await host.run();
  const second = await host.run();
  assert.equal(calls.length, 2);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.deepEqual(second.trace[0]!.value, first.trace[0]!.value);
  assert.deepEqual(second.journal, first.journal);
  assert.equal(first.counts.delegated, 2);
  assert.equal(second.counts.delegated, 2);
});

test('an all-local nested fork commits a local receipt without calling the delegate', async () => {
  let calls = 0;
  const host = createAgentHost({
    runId: 'nested-local-only',
    program: program([forkStep([
      local('outer', [{ kind: 'fork', branches: [local('inner', [{ kind: 'set', id: 'x', value: 1 }])] }]),
    ])]),
    delegate: () => {
      calls += 1;
      return { ok: true };
    },
  });
  const out = await host.run();
  assert.equal(calls, 0);
  assert.equal(out.ok, true);
  assert.equal(out.journal.position, 1);
  assert.equal(out.trace[0]!.authority, null);
  // Top-level fork step (1) + nested fork step (1) + one inner set (1).
  assert.equal(out.state.steps, 3);
  const aggregate = out.trace[0]!.value as Record<string, unknown>;
  const outerValue = (aggregate.branches as Array<Record<string, unknown>>)[0]!.value as Record<string, unknown>;
  const nested = (outerValue.values as Record<string, unknown>)['fork.0'] as Record<string, unknown>;
  assert.equal(nested.mode, 'parallel');
  assert.equal((nested.branches as Array<Record<string, unknown>>)[0]!.side, 'local');
});
