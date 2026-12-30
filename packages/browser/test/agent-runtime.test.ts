import test from 'node:test';
import assert from 'node:assert/strict';
import { agent as __agent, observability as __observability } from '@agentix-e/operon-runtime';
const { AgentHostError, HOST_ERRORS } = __agent;
type AgentHostDelegateRequest = __agent.AgentHostDelegateRequest;
type CompiledProgram = __agent.CompiledProgram;

import { BROWSER_ERRORS } from '@agentix-e/operon-specs';
import { BrowserError, createBrowserAgentRuntime } from '../dist/index.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectBrowserConfig = (fn: () => unknown): void => {
  assert.throws(fn, (error) => error instanceof BrowserError && codeOf(error) === BROWSER_ERRORS.AGENT_CONFIG);
};
const program: CompiledProgram = {
  dsl: 'runtime', digest: 'runtime-1',
  instructions: [
    { pc: 0, id: 's0', kind: 'set', value: 'local' },
    { pc: 1, id: 's1', kind: 'call', tool: 'compute', args: { n: 2 } },
  ],
};
const delegate = (request: AgentHostDelegateRequest) => ({ ok: true, value: { op: request.pc, done: true } });
const store = () => {
  let raw: unknown = null;
  return { read: () => raw, write: (_key: string, value: unknown) => { raw = value; } };
};

test('createBrowserAgentRuntime validates the browser-specific surface', () => {
  for (const bad of [null, 'x', 7, []]) expectBrowserConfig(() => createBrowserAgentRuntime(bad));
  expectBrowserConfig(() => createBrowserAgentRuntime({ runId: 'r', delegate, extra: 1 }));
  expectBrowserConfig(() => createBrowserAgentRuntime({ runId: 'r' }));
  expectBrowserConfig(() => createBrowserAgentRuntime({ runId: 'r', delegate, transport: { endpoint: 'http://x', session: 's' } }));
  expectBrowserConfig(() => createBrowserAgentRuntime({ runId: 'r', delegate: 'x' }));
  expectBrowserConfig(() => createBrowserAgentRuntime({ runId: 'r', delegate, memory: { store: 'x' } }));
  assert.throws(
    () => createBrowserAgentRuntime({ runId: '', delegate }),
    (error) => error instanceof AgentHostError && codeOf(error) === HOST_ERRORS.CONFIG,
  );
  assert.throws(
    () => createBrowserAgentRuntime({ runId: 'r', delegate, limits: { maxSteps: -1 } }),
    (error) => error instanceof AgentHostError && codeOf(error) === HOST_ERRORS.CONFIG,
  );
});

test('a runtime without memory runs the local loop and delegates server-authoritative steps', async () => {
  const requests: AgentHostDelegateRequest[] = [];
  const runtime = createBrowserAgentRuntime({
    runId: 'run-1',
    program,
    delegate: (request: AgentHostDelegateRequest) => {
      requests.push(request);
      return { ok: true, value: { answer: 4 } };
    },
  });
  assert.equal(runtime.contract, 'operon.browser.agent');
  assert.equal(runtime.runId, 'run-1');
  assert.equal(runtime.hasMemory, false);
  assert.equal(runtime.memory, null);
  assert.equal(await runtime.recall({ query: 'x' }), null);
  assert.equal(await runtime.propose({ text: 'x' }), null);
  const outcome = await runtime.run();
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.counts.delegated, 1);
  assert.equal(requests.length, 1);
  assert.deepEqual(outcome.state.values, { s0: 'local', 'step.1': { answer: 4 } });
});

test('pipeline hooks and telemetry ports pass through to the browser agent host', async () => {
  const hooks = __observability.createPipelineHooks();
  const seen: string[] = [];
  hooks.observe('*', (event: { node: string }) => { seen.push(event.node); });
  const records: Array<{ name?: string }> = [];
  const port = {
    contract: 'operon.telemetry.port/1' as const,
    emit(list: readonly { name?: string }[]) { records.push(...list); },
  };
  const runtime = createBrowserAgentRuntime({
    runId: 'run-observable', program, delegate, hooks, telemetry: port,
  });
  const outcome = await runtime.run();
  assert.equal(outcome.status, 'completed');
  assert.equal(seen.includes('agent.run.before'), true);
  assert.equal(seen.includes('agent.tool.before'), true);
  assert.equal(records.some((record) => record.name === 'operon.agent.steps'), true);
});

test('memory is nearest-first and proposals stay in the browser store', async () => {
  const runtime = createBrowserAgentRuntime({
    runId: 'run-memory',
    program,
    delegate,
    memory: { store: store(), deviceId: 'dev-browser', owner: 'owner-browser' },
  });
  assert.equal(runtime.hasMemory, true);
  assert.ok(runtime.memory !== null);
  const proposed = await runtime.propose({ text: 'alpha local note' });
  assert.equal(proposed?.ok, true);
  const recalled = await runtime.recall({
    query: 'alpha',
    ticket: { schema: 'operon.memory.ticket/1', token: 'ticket-browser' },
  });
  assert.equal(recalled?.ok, true);
  if (recalled === null || !recalled.ok) return;
  assert.equal(recalled.counts.local, 1);
  assert.equal(recalled.counts.total, 1);
  assert.equal(recalled.items[0]!.text, 'alpha local note');
  const outcome = await runtime.run();
  assert.equal(outcome.ok, true);
  assert.equal(outcome.counts.delegated, 1);
});
