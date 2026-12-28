// Remote fork expansion: a remote branch may carry a remote-only fork plan
// whose leaves the host dispatches in parallel or serial mode. Every leaf
// keeps a path-scoped idempotency key and a namespaced lifecycle, delegate
// message tokens stream as namespaced TEXT_MESSAGE_CONTENT events, and the
// whole tree folds its authority receipts before one committed aggregate.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAgentHost, foldAgUiEvents, forkViews, HOST_ERRORS, MAX_FORK_DEPTH,
} from '../../dist/agent/index.js';
import type {
  AgentHostDelegateRequest, AgentHostDelegateResult, AguiEvent, CompiledProgram,
} from '../../dist/agent/index.js';

const program = (instructions: readonly Record<string, unknown>[]): CompiledProgram =>
  ({ dsl: 'remote-fork', digest: 'remote-fork-1', instructions: instructions as unknown as CompiledProgram['instructions'] });

const tool = (name: string): Record<string, unknown> => ({ type: 'tool', tool: name, args: { q: name } });
const run = (command: string): Record<string, unknown> => ({ type: 'run', command: ['echo', command] });
const remoteFork = (
  id: string,
  branches: readonly Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  side: 'remote',
  effect: { type: 'fork', branches, ...extra },
});
const remoteLeaf = (id: string, effect: Record<string, unknown>): Record<string, unknown> =>
  ({ id, side: 'remote', effect });
const localBranch = (id: string): Record<string, unknown> =>
  ({ id, side: 'local', steps: [{ kind: 'set', id: 's', value: 1 }] });

const byBranch = (request: AgentHostDelegateRequest, position: number): AgentHostDelegateResult => {
  const branch = String((request.step as Record<string, unknown>).branch);
  return { ok: true, value: { branch }, authority: { position, digest: `d-${branch}` } };
};

test('parallel remote fork starts every leaf before any leaf settles and folds the aggregate', async () => {
  const events: AguiEvent[] = [];
  const started: string[] = [];
  const gates: Array<() => void> = [];
  const host = createAgentHost({
    runId: 'remote-parallel',
    program: program([
      {
        pc: 0,
        id: 'f0',
        kind: 'fork',
        branches: [
          remoteFork('r', [remoteLeaf('a', tool('alpha')), remoteLeaf('b', run('beta'))], { mode: 'parallel' }),
        ],
      },
    ]),
    delegate: (request: AgentHostDelegateRequest) => {
      started.push(String((request.step as Record<string, unknown>).branch));
      return new Promise<AgentHostDelegateResult>((resolve) => {
        gates.push(() => resolve(byBranch(request, started.length + 10)));
      });
    },
    onEvent: (event: AguiEvent) => {
      events.push(event);
    },
  });
  const running = host.run();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['a', 'b']);
  gates[0]!();
  gates[1]!();
  const outcome = await running;
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(
    events.map((event) => [event.type, event.namespace, event.status ?? null]),
    [
      ['RUN_STARTED', ['r'], null],
      ['RUN_STARTED', ['r', 'fork.0', 'a'], null],
      ['RUN_STARTED', ['r', 'fork.1', 'b'], null],
      ['STATE_SNAPSHOT', ['r', 'fork.0', 'a'], null],
      ['RUN_FINISHED', ['r', 'fork.0', 'a'], 'completed'],
      ['STATE_SNAPSHOT', ['r', 'fork.1', 'b'], null],
      ['RUN_FINISHED', ['r', 'fork.1', 'b'], 'completed'],
      ['STATE_SNAPSHOT', ['r'], null],
      ['RUN_FINISHED', ['r'], 'completed'],
    ],
  );
  const aggregate = outcome.state.values['step.0'] as Record<string, unknown>;
  const outer = (aggregate.branches as Array<Record<string, unknown>>)[0]!;
  assert.equal(outer.side, 'remote');
  assert.equal('opId' in outer, false);
  const inner = outer.value as Record<string, unknown>;
  assert.equal(inner.schema, 'operon.agent.fork/1');
  assert.equal(inner.mode, 'parallel');
  assert.equal(inner.memory, null);
  const leaves = inner.branches as Array<Record<string, unknown>>;
  assert.deepEqual(leaves.map((leaf) => [leaf.id, leaf.side, leaf.value]), [
    ['a', 'remote', { branch: 'a' }],
    ['b', 'remote', { branch: 'b' }],
  ]);
  assert.match(String(leaves[0]!.opId), /^[0-9a-f]{64}$/);
  assert.notEqual(leaves[0]!.opId, leaves[1]!.opId);
});

test('serial remote fork dispatches leaves in declaration order and replays from the per-key cache', async () => {
  const calls: string[] = [];
  const host = createAgentHost({
    runId: 'remote-serial',
    program: program([
      {
        pc: 0,
        id: 'f0',
        kind: 'fork',
        mode: 'serial',
        branches: [
          remoteFork('r', [
            remoteLeaf('first', tool('one')),
            remoteLeaf('second', run('two')),
            remoteLeaf('third', tool('three')),
          ], { mode: 'serial' }),
        ],
      },
    ]),
    delegate: (request: AgentHostDelegateRequest) => {
      const branch = String((request.step as Record<string, unknown>).branch);
      calls.push(branch);
      return { ...byBranch(request, calls.length * 2), value: `value-${branch}` };
    },
  });
  const first = await host.run();
  assert.equal(first.status, 'completed');
  assert.deepEqual(calls, ['first', 'second', 'third']);
  assert.deepEqual(first.journal, { position: 6, digest: 'd-third' });
  const aggregate = first.state.values['step.0'] as Record<string, unknown>;
  const record = (aggregate.branches as Array<Record<string, unknown>>)[0]!;
  const value = record.value as Record<string, unknown>;
  assert.equal(value.mode, 'serial');
  assert.deepEqual(
    (value.branches as Array<Record<string, unknown>>).map((leaf) => leaf.value),
    ['value-first', 'value-second', 'value-third'],
  );
  const replay = await host.run();
  assert.equal(replay.status, 'completed');
  assert.deepEqual(calls, ['first', 'second', 'third']);
});

test('nested remote fork paths carry each fork index and keep distinct operation keys', async () => {
  const events: AguiEvent[] = [];
  const requests: AgentHostDelegateRequest[] = [];
  const host = createAgentHost({
    runId: 'remote-nested',
    program: program([
      {
        pc: 0,
        id: 'f0',
        kind: 'fork',
        branches: [
          remoteFork('r', [
            remoteFork('inner', [remoteLeaf('deep-a', tool('da')), remoteLeaf('deep-b', run('db'))], { mode: 'serial' }),
            remoteLeaf('sibling', tool('sib')),
          ], { mode: 'serial' }),
        ],
      },
    ]),
    delegate: (request: AgentHostDelegateRequest) => {
      requests.push(request);
      return byBranch(request, requests.length);
    },
    policy: { allow: () => true },
    onEvent: (event: AguiEvent) => {
      events.push(event);
    },
  });
  const outcome = await host.run();
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(
    events.map((event) => [event.type, event.namespace]),
    [
      ['RUN_STARTED', ['r']],
      ['RUN_STARTED', ['r', 'fork.0', 'inner']],
      ['RUN_STARTED', ['r', 'fork.0', 'inner', 'fork.0', 'deep-a']],
      ['STATE_SNAPSHOT', ['r', 'fork.0', 'inner', 'fork.0', 'deep-a']],
      ['RUN_FINISHED', ['r', 'fork.0', 'inner', 'fork.0', 'deep-a']],
      ['RUN_STARTED', ['r', 'fork.0', 'inner', 'fork.1', 'deep-b']],
      ['STATE_SNAPSHOT', ['r', 'fork.0', 'inner', 'fork.1', 'deep-b']],
      ['RUN_FINISHED', ['r', 'fork.0', 'inner', 'fork.1', 'deep-b']],
      ['STATE_SNAPSHOT', ['r', 'fork.0', 'inner']],
      ['RUN_FINISHED', ['r', 'fork.0', 'inner']],
      ['RUN_STARTED', ['r', 'fork.1', 'sibling']],
      ['STATE_SNAPSHOT', ['r', 'fork.1', 'sibling']],
      ['RUN_FINISHED', ['r', 'fork.1', 'sibling']],
      ['STATE_SNAPSHOT', ['r']],
      ['RUN_FINISHED', ['r']],
    ],
  );
  const paths = requests.map((request) => {
    const step = request.step as Record<string, unknown>;
    return { branch: step.branch, path: step.path };
  });
  assert.deepEqual(paths, [
    { branch: 'deep-a', path: ['r', 'fork.0', 'inner', 'fork.0'] },
    { branch: 'deep-b', path: ['r', 'fork.0', 'inner', 'fork.1'] },
    { branch: 'sibling', path: ['r', 'fork.1'] },
  ]);
  assert.equal(new Set(requests.map((request) => request.opId)).size, 3);
});

test('a refused remote fork leaf fails the tree with the folded partial journal and failed branch events', async () => {
  const events: AguiEvent[] = [];
  const host = createAgentHost({
    runId: 'remote-failure',
    program: program([
      {
        pc: 0,
        id: 'f0',
        kind: 'fork',
        branches: [
          remoteFork('r', [
            remoteLeaf('ok', tool('ok')),
            remoteFork('inner', [remoteLeaf('no', tool('no'))], { mode: 'serial' }),
          ], { mode: 'serial' }),
        ],
      },
    ]),
    delegate: (request: AgentHostDelegateRequest) => {
      const branch = String((request.step as Record<string, unknown>).branch);
      return branch === 'no'
        ? { ok: false, code: 'E_REMOTE_DENIED' }
        : { ok: true, value: 1, authority: { position: 4, digest: 'd-ok' } };
    },
    onEvent: (event: AguiEvent) => {
      events.push(event);
    },
  });
  const outcome = await host.run();
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.code, 'E_REMOTE_DENIED');
  assert.deepEqual(outcome.journal, { position: 4, digest: 'd-ok' });
  assert.equal(outcome.trace.length, 0);
  assert.equal(outcome.counts.delegated, 2);
  const finished = events.filter((event) => event.type === 'RUN_FINISHED')
    .map((event) => [event.namespace, event.status]);
  assert.deepEqual(finished, [
    [['r', 'fork.0', 'ok'], 'completed'],
    [['r', 'fork.1', 'inner', 'fork.0', 'no'], 'failed'],
    [['r', 'fork.1', 'inner'], 'failed'],
    [['r'], 'failed'],
  ]);
});

test('remote fork leaves are charged to delegation, tool-call and policy gates before any dispatch', async () => {
  const branches = [
    remoteFork('r', [remoteLeaf('t', tool('lookup')), remoteLeaf('u', run('echo'))]),
  ];
  let calls = 0;
  const delegate = (): AgentHostDelegateResult => {
    calls += 1;
    return { ok: true, value: 1, authority: { position: 1, digest: 'd' } };
  };
  const delegation = await createAgentHost({
    runId: 'remote-budget-delegations',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches }]),
    delegate,
    limits: { maxDelegations: 1 },
  }).run();
  assert.equal(delegation.status, 'refused');
  assert.equal(delegation.code, HOST_ERRORS.DELEGATION_BUDGET);
  assert.equal(delegation.counts.delegated, 0);

  const tools = await createAgentHost({
    runId: 'remote-budget-tools',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches }]),
    delegate,
    limits: { maxToolCalls: 0 },
  }).run();
  assert.equal(tools.status, 'refused');
  assert.equal(tools.code, 'E_GATE_BUDGET');

  const denied = await createAgentHost({
    runId: 'remote-policy-deny',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches }]),
    delegate,
    policy: { allow: (effect: unknown) => (effect as { type?: string }).type !== 'run' },
  }).run();
  assert.equal(denied.status, 'refused');
  assert.equal(denied.code, 'E_GATE_POLICY');
  assert.equal(calls, 0);
});

test('remote fork input is closed: local branches, memory, unknown keys and excess depth are rejected', async () => {
  let calls = 0;
  const delegate = (): AgentHostDelegateResult => {
    calls += 1;
    return { ok: true, value: 1 };
  };
  const failures: Array<[readonly Record<string, unknown>[], string]> = [
    [[remoteFork('r', [localBranch('l')])], HOST_ERRORS.FORK_INPUT],
    [[{ id: 'r', side: 'remote', effect: { type: 'fork', memory: { query: 'q' }, branches: [remoteLeaf('a', tool('a'))] } }], HOST_ERRORS.FORK_INPUT],
    [[{ id: 'r', side: 'remote', effect: { type: 'fork', branches: [remoteLeaf('a', tool('a'))], note: 'x' } }], HOST_ERRORS.FORK_INPUT],
    [[remoteFork('r', [])], HOST_ERRORS.FORK_INPUT],
    [[remoteFork('r', [{ id: 'a', side: 'remote', effect: { type: 'fork', branches: [remoteLeaf('b', tool('b'))], mode: 'staged' } }])], HOST_ERRORS.FORK_INPUT],
  ];
  for (const [branches, code] of failures) {
    const outcome = await createAgentHost({
      runId: 'remote-input',
      program: program([{ pc: 0, id: 'f0', kind: 'fork', branches }]),
      delegate,
    }).run();
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.code, code);
  }
  let deepest: Record<string, unknown> = remoteLeaf('leaf', tool('leaf'));
  for (let level = 0; level < MAX_FORK_DEPTH; level += 1) {
    deepest = { id: `l${level}`, side: 'remote', effect: { type: 'fork', branches: [deepest] } };
  }
  const tooDeep = await createAgentHost({
    runId: 'remote-depth',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches: [deepest] }]),
    delegate,
  }).run();
  assert.equal(tooDeep.status, 'failed');
  assert.equal(tooDeep.code, HOST_ERRORS.FORK_DEPTH);
  assert.equal(calls, 0);
});

test('delegate message tokens stream as namespaced TEXT_MESSAGE_CONTENT events and fold per namespace', async () => {
  const events: AguiEvent[] = [];
  const host = createAgentHost({
    runId: 'remote-tokens',
    program: program([
      {
        pc: 0,
        id: 'f0',
        kind: 'fork',
        branches: [remoteFork('r', [remoteLeaf('a', tool('a'))])],
      },
    ]),
    delegate: () => ({
      ok: true,
      value: 'done',
      authority: { position: 1, digest: 'd' },
      messages: [
        { delta: 'Hel' },
        { delta: 'lo', messageId: 'm-1', role: 'assistant' },
        { delta: '!', messageId: 'm-1' },
      ],
    }),
    onEvent: (event: AguiEvent) => {
      events.push(event);
    },
  });
  const outcome = await host.run();
  assert.equal(outcome.status, 'completed');
  const leafEvents = events.filter((event) => event.type === 'TEXT_MESSAGE_CONTENT');
  assert.deepEqual(
    leafEvents.map((event) => [event.namespace, event.messageId, event.role, event.delta]),
    [
      [['r', 'fork.0', 'a'], 'r/fork.0/a', 'assistant', 'Hel'],
      [['r', 'fork.0', 'a'], 'm-1', 'assistant', 'lo'],
      [['r', 'fork.0', 'a'], 'm-1', 'assistant', '!'],
    ],
  );
  assert.deepEqual(
    events.slice(2, 6).map((event) => event.type),
    ['TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CONTENT', 'STATE_SNAPSHOT'],
  );
  const folded = foldAgUiEvents(events);
  let view = folded.namespaces[0]!.view;
  view = view.namespaces[0]!.view;
  view = view.namespaces[0]!.view;
  assert.deepEqual(view.messages, [
    { messageId: 'r/fork.0/a', role: 'assistant', content: 'Hel' },
    { messageId: 'm-1', role: 'assistant', content: 'lo' },
    { messageId: 'm-1', role: 'assistant', content: '!' },
  ]);
});

test('delegate messages are validated and an empty list is accepted without emitting tokens', async () => {
  const bad: unknown[] = [
    'hello',
    [42],
    [{ delta: 7 }],
    [{ delta: '' }],
    [{ delta: 'x', messageId: '' }],
    [{ delta: 'x', messageId: 4 }],
    [{ delta: 'x', role: 'robot' }],
    [{ delta: 'x', role: 5 }],
    [{ delta: 'x', extra: true }],
  ];
  for (const messages of bad) {
    const outcome = await createAgentHost({
      runId: 'remote-bad-messages',
      program: program([{ pc: 0, id: 'f0', kind: 'fork', branches: [remoteFork('r', [remoteLeaf('a', tool('a'))])] }]),
      delegate: () => ({ ok: true, value: 1, messages }),
    }).run();
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, HOST_ERRORS.DELEGATE_RESULT);
  }
  const events: AguiEvent[] = [];
  const outcome = await createAgentHost({
    runId: 'remote-empty-messages',
    program: program([{ pc: 0, id: 'f0', kind: 'fork', branches: [remoteFork('r', [remoteLeaf('a', tool('a'))])] }]),
    delegate: () => ({ ok: true, value: 1, messages: [] }),
    onEvent: (event: AguiEvent) => {
      events.push(event);
    },
  }).run();
  assert.equal(outcome.status, 'completed');
  assert.equal(events.some((event) => event.type === 'TEXT_MESSAGE_CONTENT'), false);
});

test('forkViews projects remote fork children under their fork index namespaces', async () => {
  const host = createAgentHost({
    runId: 'remote-views',
    program: program([
      {
        pc: 0,
        id: 'f0',
        kind: 'fork',
        branches: [
          remoteFork('r', [
            remoteFork('inner', [remoteLeaf('deep', tool('deep'))], { mode: 'serial' }),
            remoteLeaf('leaf', run('leaf')),
            remoteLeaf('nil', tool('nil')),
          ], { mode: 'serial' }),
        ],
      },
    ]),
    delegate: (request: AgentHostDelegateRequest) => {
      const branch = String((request.step as Record<string, unknown>).branch);
      if (branch === 'leaf') return { ok: true, value: 'leaf-value', authority: { position: 1, digest: 'd' } };
      if (branch === 'nil') return { ok: true, value: null, authority: { position: 1, digest: 'd' } };
      return byBranch(request, 1);
    },
  });
  const outcome = await host.run();
  const views = forkViews(outcome);
  assert.deepEqual(
    views.map((entry) => entry.namespace),
    [
      ['r'],
      ['r', 'fork.0', 'inner'],
      ['r', 'fork.0', 'inner', 'fork.0', 'deep'],
      ['r', 'fork.1', 'leaf'],
      ['r', 'fork.2', 'nil'],
    ],
  );
  assert.equal((views[2]!.view as Record<string, unknown>).finished, true);
  assert.equal((views[4]!.view as Record<string, unknown>).status, 'completed');
});
