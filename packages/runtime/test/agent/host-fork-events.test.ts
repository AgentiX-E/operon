// Host branch lifecycle events: every fork branch — local, remote, top-level
// or nested — reports RUN_STARTED, STATE_SNAPSHOT and RUN_FINISHED stamped
// with its fork-path namespace while the tree is still executing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentHost, HOST_ERRORS, AgentHostError } from '../../dist/agent/index.js';
import type {
  AgentHostDelegateRequest, AgentHostDelegateResult, AguiEvent, CompiledProgram,
} from '../../dist/agent/index.js';

const program = (instructions: readonly Record<string, unknown>[]): CompiledProgram =>
  ({ dsl: 'fork-events', digest: 'fork-events-1', instructions: instructions as unknown as CompiledProgram['instructions'] });

const field = <T = unknown>(value: unknown, key: string): T => (value as Record<string, unknown>)[key] as T;

const successFor = (request: AgentHostDelegateRequest, position: number): AgentHostDelegateResult => {
  const branch = String((request.step as Record<string, unknown>).branch);
  return { ok: true, value: { from: branch }, authority: { position, digest: `d-${branch}` } };
};

test('onEvent is validated with the rest of the host options', () => {
  for (const onEvent of ['x', 42, {}]) {
    assert.throws(
      () => createAgentHost({ runId: 'r', delegate: () => ({ ok: true }), onEvent }),
      (error: unknown) => error instanceof AgentHostError && error.code === HOST_ERRORS.CONFIG,
    );
  }
  const host = createAgentHost({ runId: 'r', delegate: () => ({ ok: true }), onEvent: null });
  assert.equal(host.runId, 'r');
});

test('nested branch events carry their full fork-path namespace in declaration order', async () => {
  const events: AguiEvent[] = [];
  const host = createAgentHost({
    runId: 'events-run',
    program: program([
      {
        pc: 0, id: 'f0', kind: 'fork', mode: 'serial',
        branches: [
          {
            id: 'outer-local', side: 'local',
            steps: [
              { kind: 'set', id: 'seed', value: 1 },
              {
                kind: 'fork', mode: 'serial',
                branches: [
                  { id: 'inner-tool', side: 'remote', effect: { type: 'tool', tool: 'lookup', args: {} } },
                  { id: 'inner-local', side: 'local', steps: [{ kind: 'set', id: 'deep', value: 2 }] },
                ],
              },
            ],
          },
          { id: 'remote-a', side: 'remote', effect: { type: 'run', command: ['echo'] } },
        ],
      },
    ]),
    delegate: (request: AgentHostDelegateRequest) => successFor(request, 2),
    onEvent: (event: AguiEvent) => {
      events.push(event);
    },
  });
  const outcome = await host.run();
  assert.equal(outcome.status, 'completed');

  assert.deepEqual(
    events.map((event) => [event.type, event.namespace]),
    [
      ['RUN_STARTED', ['outer-local']],
      ['RUN_STARTED', ['outer-local', 'fork.1', 'inner-tool']],
      ['STATE_SNAPSHOT', ['outer-local', 'fork.1', 'inner-tool']],
      ['RUN_FINISHED', ['outer-local', 'fork.1', 'inner-tool']],
      ['RUN_STARTED', ['outer-local', 'fork.1', 'inner-local']],
      ['STATE_SNAPSHOT', ['outer-local', 'fork.1', 'inner-local']],
      ['RUN_FINISHED', ['outer-local', 'fork.1', 'inner-local']],
      ['STATE_SNAPSHOT', ['outer-local']],
      ['RUN_FINISHED', ['outer-local']],
      ['RUN_STARTED', ['remote-a']],
      ['STATE_SNAPSHOT', ['remote-a']],
      ['RUN_FINISHED', ['remote-a']],
    ],
  );
  for (const event of events) assert.equal(event.runId, 'events-run');
  const innerTool = field<Record<string, unknown>>(events[2]!, 'snapshot');
  assert.equal(innerTool.id, 'inner-tool');
  assert.equal(innerTool.side, 'remote');
  assert.equal(typeof innerTool.opId, 'string');
  assert.deepEqual(innerTool.value, { from: 'inner-tool' });
  const innerLocal = field<Record<string, unknown>>(events[5]!, 'snapshot');
  assert.equal(innerLocal.id, 'inner-local');
  assert.equal(innerLocal.side, 'local');
  const innerLocalValue = field<Record<string, unknown>>(innerLocal, 'value');
  assert.deepEqual(innerLocalValue.values, { deep: 2 });
  assert.equal(innerLocalValue.steps, 1);
  const outer = field<Record<string, unknown>>(events[7]!, 'snapshot');
  assert.equal(outer.id, 'outer-local');
  const outerValues = field<Record<string, unknown>>(field(outer, 'value'), 'values');
  assert.equal(outerValues.seed, 1);
  assert.equal(field<Record<string, unknown>>(outerValues['fork.1'], 'schema'), 'operon.agent.fork/1');
  assert.deepEqual(field<Record<string, unknown>>(field(events[10]!, 'snapshot'), 'value'), { from: 'remote-a' });
  for (const index of [3, 6, 8, 11]) assert.equal(events[index]!.status, 'completed');
});

test('a parallel branch streams RUN_STARTED before it settles and reports a failed finish', async () => {
  const events: AguiEvent[] = [];
  let release: ((result: AgentHostDelegateResult) => void) | null = null;
  const slowGate = new Promise<AgentHostDelegateResult>((resolve) => {
    release = resolve;
  });
  const host = createAgentHost({
    runId: 'live-run',
    program: program([
      {
        pc: 0, id: 'f0', kind: 'fork', mode: 'parallel',
        branches: [
          { id: 'slow', side: 'remote', effect: { type: 'tool', tool: 'slow', args: {} } },
          { id: 'fast', side: 'remote', effect: { type: 'tool', tool: 'fast', args: {} } },
        ],
      },
    ]),
    delegate: async (request: AgentHostDelegateRequest) => {
      const branch = String((request.step as Record<string, unknown>).branch);
      if (branch === 'slow') return slowGate;
      return successFor(request, 2);
    },
    onEvent: (event: AguiEvent) => {
      events.push(event);
    },
  });

  let settled = false;
  const runPromise = host.run().then((outcome) => {
    settled = true;
    return outcome;
  });
  const started = (namespace: string[]): boolean =>
    events.some((event) => event.type === 'RUN_STARTED' && JSON.stringify(event.namespace) === JSON.stringify(namespace));
  for (let spin = 0; spin < 1000 && !(started(['slow']) && started(['fast'])); spin += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(started(['slow']), true);
  assert.equal(started(['fast']), true);
  assert.equal(settled, false);
  const slowEvents = (): AguiEvent[] => events.filter((event) => JSON.stringify(event.namespace) === JSON.stringify(['slow']));
  assert.deepEqual(slowEvents().map((event) => event.type), ['RUN_STARTED']);
  assert.equal(events.some((event) => event.type === 'RUN_FINISHED' && event.status === 'failed'), false);

  const releaseSlow = release as unknown as (result: AgentHostDelegateResult) => void;
  releaseSlow({ ok: false, code: 'E_SLOW_FAIL' });
  const outcome = await runPromise;
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.code, 'E_SLOW_FAIL');
  assert.deepEqual(slowEvents().map((event) => event.type), ['RUN_STARTED', 'STATE_SNAPSHOT', 'RUN_FINISHED']);
  assert.equal(slowEvents()[2]!.status, 'failed');
  assert.deepEqual(slowEvents()[1]!.snapshot, { id: 'slow', side: 'remote', opId: field(slowEvents()[1]!.snapshot, 'opId'), value: null });
  const fastFinish = events.find((event) => event.type === 'RUN_FINISHED'
    && JSON.stringify(event.namespace) === JSON.stringify(['fast']));
  assert.equal(fastFinish!.status, 'completed');
});

test('a throwing observer aborts the run before the fork commits', async () => {
  let delegateCalls = 0;
  const host = createAgentHost({
    runId: 'observer-throw',
    program: program([
      {
        pc: 0, id: 'f0', kind: 'fork', mode: 'serial',
        branches: [
          { id: 'local-a', side: 'local', steps: [{ kind: 'set', id: 'v', value: 1 }] },
          { id: 'remote-b', side: 'remote', effect: { type: 'tool', tool: 'lookup', args: {} } },
        ],
      },
    ]),
    delegate: (request: AgentHostDelegateRequest) => {
      delegateCalls += 1;
      return successFor(request, 2);
    },
    onEvent: (event: AguiEvent) => {
      if (event.type === 'STATE_SNAPSHOT') throw new Error('observer boom');
    },
  });
  await assert.rejects(host.run(), /observer boom/);
  assert.equal(delegateCalls, 0);
});
