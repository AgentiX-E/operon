// AG-UI namespace semantics: fork branch views project, stamp and fold under
// their fork path, every malformed namespace is refused by name, and the host
// outcome projection reconstructs the same tree the fork kernel executed.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  toEvents, foldAgUiEvents, forkViews, AguiError, AGUI_ERRORS, AGUI_NAMESPACE_LIMITS,
  createAgentHost,
} from '../../dist/agent/index.js';
import type {
  AgentHostDelegateRequest, AgentHostDelegateResult, CompiledProgram,
} from '../../dist/agent/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const field = <T = unknown>(value: unknown, key: string): T => (value as Record<string, unknown>)[key] as T;
const badNamespace = (fn: () => unknown): void =>
  assert.throws(fn, (e: unknown) => e instanceof AguiError && e.code === AGUI_ERRORS.BAD_NAMESPACE);

test('toEvents stamps fork child views with their path namespace and keeps root events unchanged', () => {
  const events = toEvents({
    runId: 'r-ns',
    state: { root: true },
    patches: [[{ op: 'add', path: '/n', value: 1 }]],
    messages: [{ id: 'm1', content: 'root message' }],
    finished: true,
    forks: [
      {
        namespace: ['outer-local'],
        view: {
          state: { id: 'outer-local' },
          patches: [[{ op: 'add', path: '/done', value: true }]],
          messages: [{ content: 'branch message' }],
          interrupt: { questionId: 'q-branch' },
          finished: true,
          status: 'failed',
          forks: [{ namespace: ['fork.0', 'inner-tool'], view: { state: { nested: 1 }, finished: true } }],
        },
      },
      { namespace: ['remote-tool'], view: {} },
    ],
  });

  assert.deepEqual(events.map((event) => event.type), [
    'RUN_STARTED', 'STATE_SNAPSHOT', 'STATE_DELTA',
    'RUN_STARTED', 'STATE_SNAPSHOT', 'STATE_DELTA',
    'RUN_STARTED', 'STATE_SNAPSHOT', 'RUN_FINISHED',
    'TEXT_MESSAGE_CONTENT', 'CUSTOM', 'RUN_FINISHED',
    'RUN_STARTED', 'STATE_SNAPSHOT',
    'TEXT_MESSAGE_CONTENT', 'RUN_FINISHED',
  ]);

  // Root events keep their pre-namespace shape: no namespace member at all.
  for (const index of [0, 1, 2, 14, 15]) {
    assert.equal('namespace' in events[index]!, false);
  }
  const rootSnapshot = events[1]!;
  assert.deepEqual(field(rootSnapshot, 'snapshot'), { root: true });

  assert.deepEqual(events[3]!.namespace, ['outer-local']);
  assert.deepEqual(field(events[4]!, 'snapshot'), { id: 'outer-local' });
  assert.deepEqual(events[5]!.namespace, ['outer-local']);
  assert.deepEqual(field(events[5]!, 'delta'), [{ op: 'add', path: '/done', value: true }]);
  assert.deepEqual(events[6]!.namespace, ['outer-local', 'fork.0', 'inner-tool']);
  assert.deepEqual(field(events[7]!, 'snapshot'), { nested: 1 });
  assert.equal(events[8]!.status, 'completed');
  assert.equal(events[9]!.delta, 'branch message');
  assert.deepEqual(events[10]!.namespace, ['outer-local']);
  assert.equal(events[10]!.name, 'on_interrupt');
  assert.deepEqual(events[10]!.value, { questionId: 'q-branch' });
  assert.equal(events[11]!.status, 'failed');
  assert.deepEqual(events[12]!.namespace, ['remote-tool']);
  assert.deepEqual(field(events[13]!, 'snapshot'), {});

  const folded = foldAgUiEvents(events);
  assert.deepEqual(folded.snapshot, { root: true, n: 1 });
  assert.equal(folded.messages.length, 1);
  assert.equal(folded.namespaces.length, 2);
  const outer = folded.namespaces[0]!;
  assert.deepEqual(outer.namespace, ['outer-local']);
  assert.deepEqual(outer.view.snapshot, { id: 'outer-local', done: true });
  assert.equal(outer.view.deltaCount, 1);
  assert.deepEqual(outer.view.messages, [{ messageId: 'm-0', role: 'assistant', content: 'branch message' }]);
  assert.deepEqual(outer.view.interrupt, { questionId: 'q-branch' });
  assert.equal(outer.view.finished, true);
  assert.equal(outer.view.status, 'failed');
  const innerFork = outer.view.namespaces[0]!;
  assert.deepEqual(innerFork.namespace, ['fork.0']);
  const innerTool = innerFork.view.namespaces[0]!;
  assert.deepEqual(innerTool.namespace, ['inner-tool']);
  assert.deepEqual(innerTool.view.snapshot, { nested: 1 });
  assert.equal(innerTool.view.finished, true);
  const remote = folded.namespaces[1]!;
  assert.deepEqual(remote.namespace, ['remote-tool']);
  assert.deepEqual(remote.view.snapshot, {});
  assert.equal(remote.view.finished, false);
});

test('namespaces are validated on projection and on fold', () => {
  badNamespace(() => toEvents({ runId: 'r', forks: 'nope' }));
  badNamespace(() => toEvents({ runId: 'r', forks: [null] }));
  badNamespace(() => toEvents({ runId: 'r', forks: [[1]] }));
  const invalidNamespaces: unknown[] = [
    null,
    'outer',
    [],
    Array.from({ length: AGUI_NAMESPACE_LIMITS.maxSegments + 1 }, (_, index) => `s${index}`),
    ['ok', 3],
    ['ok', '   '],
    ['x'.repeat(AGUI_NAMESPACE_LIMITS.maxSegmentChars + 1)],
  ];
  for (const namespace of invalidNamespaces) {
    badNamespace(() => toEvents({ runId: 'r', forks: [{ namespace, view: {} }] }));
  }
  badNamespace(() => toEvents({ runId: 'r', forks: [{ namespace: ['a'], view: {} }, { namespace: ['a'], view: {} }] }));
  for (const view of [null, 'x', []]) {
    badNamespace(() => toEvents({ runId: 'r', forks: [{ namespace: ['a'], view }] }));
  }

  badNamespace(() => foldAgUiEvents([{ type: 'RUN_STARTED', namespace: 'a' }]));
  badNamespace(() => foldAgUiEvents([{ type: 'RUN_STARTED', namespace: [] }]));
  assert.throws(
    () => foldAgUiEvents([{ type: 'STATE_DELTA', namespace: ['a'], delta: [] }]),
    (e: unknown) => codeOf(e) === AGUI_ERRORS.NO_SNAPSHOT,
  );
  assert.throws(
    () => foldAgUiEvents([
      { type: 'STATE_SNAPSHOT', namespace: ['a'], snapshot: {} },
      { type: 'STATE_SNAPSHOT', namespace: ['a'], snapshot: {} },
    ]),
    (e: unknown) => codeOf(e) === AGUI_ERRORS.DUPLICATE_SNAPSHOT,
  );
});

test('forkViews projects a real nested host outcome into namespaced branch views', async () => {
  const program = {
    dsl: 'ns-views',
    digest: 'ns-views-1',
    instructions: [
      {
        pc: 0, id: 'f0', kind: 'fork', mode: 'serial',
        branches: [
          {
            id: 'outer-local', side: 'local',
            steps: [
              { kind: 'set', id: 'v', value: 1 },
              {
                kind: 'fork', mode: 'serial',
                branches: [
                  { id: 'inner-tool', side: 'remote', effect: { type: 'tool', tool: 'lookup', args: {} } },
                  { id: 'inner-local', side: 'local', steps: [{ kind: 'set', id: 'n', value: 2 }] },
                ],
              },
            ],
          },
          { id: 'remote-run', side: 'remote', effect: { type: 'run', command: ['echo', 'alpha'] } },
        ],
      },
    ],
  } as unknown as CompiledProgram;

  const delegate = (request: AgentHostDelegateRequest): AgentHostDelegateResult => {
    const branch = String((request.step as Record<string, unknown>).branch);
    return { ok: true, value: { from: branch }, authority: { position: 2, digest: `d-${branch}` } };
  };
  const host = createAgentHost({ runId: 'ns-views-run', program, delegate });
  const outcome = await host.run();
  assert.equal(outcome.status, 'completed');

  const views = forkViews(outcome);
  assert.deepEqual(views.map((entry) => entry.namespace), [
    ['outer-local'],
    ['outer-local', 'fork.1', 'inner-tool'],
    ['outer-local', 'fork.1', 'inner-local'],
    ['remote-run'],
  ]);
  for (const entry of views) {
    const view = entry.view as Record<string, unknown>;
    assert.equal(view.finished, true);
    assert.equal(view.status, 'completed');
  }
  const remoteView = views[3]!.view as Record<string, unknown>;
  assert.deepEqual(field(field(remoteView, 'state'), 'value'), { from: 'remote-run' });

  const events = toEvents({ runId: 'ns-views-run', state: outcome.state, forks: views });
  const folded = foldAgUiEvents(events);
  assert.equal(folded.namespaces.length, 2);
  const outer = folded.namespaces[0]!;
  assert.deepEqual(outer.namespace, ['outer-local']);
  const forkLevel = outer.view.namespaces[0]!;
  assert.deepEqual(forkLevel.namespace, ['fork.1']);
  assert.deepEqual(forkLevel.view.namespaces.map((entry) => entry.namespace), [['inner-tool'], ['inner-local']]);
  assert.deepEqual(field(forkLevel.view.namespaces[0]!.view.snapshot, 'value'), { from: 'inner-tool' });
  assert.deepEqual(folded.namespaces[1]!.namespace, ['remote-run']);
});

test('forkViews ignores malformed outcomes and aggregates without throwing', () => {
  assert.deepEqual(forkViews(null), []);
  assert.deepEqual(forkViews('x'), []);
  assert.deepEqual(forkViews({}), []);
  assert.deepEqual(forkViews({ trace: 'x' }), []);
  const views = forkViews({
    trace: [
      null,
      { route: 'local' },
      { route: 'fork', value: null },
      { route: 'fork', value: { branches: 'x' } },
      {
        route: 'fork',
        value: {
          branches: [
            null,
            'x',
            { id: 4, side: 'remote' },
            { id: '  ', side: 'remote' },
            { id: 'r1', side: 'remote', value: { v: 1 } },
            { id: 'l1', side: 'local', value: null },
            { id: 'l4', side: 'local', value: 'x' },
            { id: 'l2', side: 'local', value: { values: null } },
            { id: 'l5', side: 'local', value: { values: 5 } },
            {
              id: 'l3',
              side: 'local',
              value: {
                values: {
                  'fork.0': { branches: 'bad' },
                  'fork.x': { branches: [] },
                  other: 1,
                },
              },
            },
          ],
        },
      },
    ],
  });
  assert.deepEqual(views.map((entry) => entry.namespace), [['r1'], ['l1'], ['l4'], ['l2'], ['l5'], ['l3']]);
  for (const entry of views) {
    const view = entry.view as Record<string, unknown>;
    assert.equal(view.finished, true);
    assert.equal(view.status, 'completed');
  }
  const malformed = views[5]!.view as Record<string, unknown>;
  assert.deepEqual(field(field(field(malformed, 'state'), 'value'), 'values'), {
    'fork.0': { branches: 'bad' }, 'fork.x': { branches: [] }, other: 1,
  });
});
