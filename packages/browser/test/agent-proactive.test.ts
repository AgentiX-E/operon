import test from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_ERRORS, PROACTIVE_DECISION_SCHEMA } from '@agentix-e/operon-specs';
import {
  BrowserError, createBrowserAgentRuntime, captureSnapshot,
} from '../dist/index.js';
import { agent as __agent } from '@agentix-e/operon-runtime';
const { hash, createSessionLedger } = __agent;
type MemoryRecallRequest = __agent.MemoryRecallRequest;
type MemoryProposeRequest = __agent.MemoryProposeRequest;
type GateContext = Parameters<__agent.ProactiveGate>[0];

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectConfig = (fn: () => unknown): void => {
  assert.throws(fn, (error) => error instanceof BrowserError && codeOf(error) === BROWSER_ERRORS.AGENT_CONFIG);
};
const delegate = () => ({ ok: true, value: { answer: 1 } });
const store = () => {
  let raw: unknown = null;
  return { read: () => raw, write: (_key: string, value: unknown) => { raw = value; } };
};
const observation = (text = 'alpha beta service waiting') => ({
  url: 'https://example.test/app', title: 'App', lines: text.split('\n'), text,
  controls: [{ ref: 'e1', name: 'Open', value: '', disabled: false }],
});

test('the default runtime has no proactive controller and consult returns null', async () => {
  const runtime = createBrowserAgentRuntime({ runId: 'run-1', delegate });
  assert.equal(runtime.proactive, null);
  assert.equal(runtime.session, null);
  assert.equal(await runtime.consult({ anything: true }), null);
  const envelope = runtime.perceive({ observation: observation() });
  assert.ok(envelope !== null);
  assert.equal(envelope.schema, 'operon.perception/1');
  assert.equal(envelope.tick, 0);
  assert.equal(envelope.text, 'alpha beta service waiting');
});

test('browser proactive and session options are validated eagerly', () => {
  const base = { runId: 'r', delegate };
  for (const bad of [
    { ...base, proactive: 'yes' },
    { ...base, proactive: { extra: 1 } },
    { ...base, proactive: { enabled: 'maybe' } },
    { ...base, proactive: { minConfidence: 2 } },
    { ...base, proactive: { gate: 'no' } },
    { ...base, session: 'x' },
    { ...base, session: { extra: 1 } },
    { ...base, session: { id: 'bad id' } },
    { ...base, session: { recallScope: 'global' } },
    { ...base, session: { ledger: {} } },
  ]) expectConfig(() => createBrowserAgentRuntime(bad));
  const session = createBrowserAgentRuntime({ ...base, session: { id: 'session-1', recallScope: 'session' } }).session;
  assert.ok(session !== null);
  assert.equal(session.sessionId, 'session-1');
  assert.equal(session.recallScope, 'session');
  const generated = createBrowserAgentRuntime({ ...base, session: {} }).session;
  assert.ok(generated !== null);
  assert.match(generated.sessionId, /^session-[0-9a-f]{16}$/);
  assert.equal(generated.recallScope, 'all');
  const disabled = createBrowserAgentRuntime({ ...base, proactive: false });
  assert.equal(disabled.proactive, null);
  const controller = createBrowserAgentRuntime({ ...base, proactive: { enabled: false } });
  assert.ok(controller.proactive !== null);
  assert.equal(controller.proactive.status().enabled, false);
});

test('a disabled proactive controller performs zero memory recalls and gate calls', async () => {
  let recalls = 0;
  let gates = 0;
  const runtime = createBrowserAgentRuntime({
    runId: 'r',
    delegate,
    memory: {
      store: store(),
      deviceId: 'd1',
      remote: { recall: () => { recalls += 1; return { items: [{ id: 'r1', text: 'alpha beta' }] }; } },
    },
    proactive: { enabled: false, gate: () => { gates += 1; return 'SPEAK'; } },
  });
  const envelope = runtime.perceive({ observation: observation() });
  assert.ok(envelope !== null);
  const decision = await runtime.consult({ envelope, message: 'open loop: alpha beta' });
  assert.ok(decision !== null);
  assert.equal(decision.status, 'disabled');
  assert.equal(decision.schema, PROACTIVE_DECISION_SCHEMA);
  assert.equal(recalls, 0);
  assert.equal(gates, 0);
});

test('an enabled controller consults memory, calls the gate and suppresses repeats', async () => {
  const received: unknown[] = [];
  let gates = 0;
  const runtime = createBrowserAgentRuntime({
    runId: 'r',
    delegate,
    memory: {
      store: store(),
      deviceId: 'd1',
      remote: {
        recall: (request: MemoryRecallRequest) => {
          received.push(request);
          return { items: [{ id: 'r1', text: 'alpha beta service' }] };
        },
      },
    },
    proactive: {
      enabled: true,
      minConfidence: 0.5,
      gate: (context: GateContext) => {
        gates += 1;
        assert.equal(context.message, 'open loop: alpha beta');
        assert.equal(context.sessionId, 'session-1');
        assert.deepEqual(context.recalled, { local: 0, remote: 1, total: 1 });
        return 'SPEAK';
      },
    },
    session: { id: 'session-1' },
  });
  const envelope = runtime.perceive({ observation: observation() });
  assert.ok(envelope !== null);
  const first = await runtime.consult({ envelope, message: 'open loop: alpha beta', confidence: 0.9 });
  assert.ok(first !== null);
  assert.equal(first.status, 'speak');
  assert.equal(first.recalled.remote, 1);
  assert.equal(gates, 1);
  assert.equal(received.length, 1);
  const otherEnvelope = runtime.perceive({ observation: observation('alpha beta gamma') });
  assert.ok(otherEnvelope !== null);
  const low = await runtime.consult({ envelope: otherEnvelope, message: 'open loop: alpha beta', confidence: 0.1 });
  assert.equal(low?.status, 'low-confidence');
  const second = await runtime.consult({ envelope, message: 'open loop: alpha beta', confidence: 0.9 });
  assert.equal(second?.status, 'already-spoken');
  assert.equal(gates, 1);
});

test('session context is added to recall and proposal requests and absent otherwise', async () => {
  const recalls: MemoryRecallRequest[] = [];
  const proposals: MemoryProposeRequest[] = [];
  const memory = {
    store: store(),
    deviceId: 'd1',
    owner: 'o1',
    share: true,
    remote: {
      recall: (request: MemoryRecallRequest) => { recalls.push(request); return { items: [] }; },
      propose: (request: MemoryProposeRequest) => { proposals.push(request); return { admitted: true, id: 'm1', reason: 'stored' }; },
    },
  };
  const withSession = createBrowserAgentRuntime({
    runId: 'r', delegate, memory, session: { id: 'session-9', recallScope: 'session' },
  });
  const ticket = { schema: 'operon.memory.ticket/1' as const, token: 't1' };
  await withSession.recall({ query: 'hello', ticket, context: { hint: 'x' } });
  assert.equal(recalls.length, 1);
  assert.deepEqual(recalls[0]?.context, { hint: 'x', sessionId: 'session-9', scope: 'session', beforeTurn: 0 });
  await withSession.propose({ text: 'note', context: { hint: 'y' } });
  assert.equal(proposals.length, 1);
  assert.deepEqual(proposals[0]?.context, { hint: 'y', sessionId: 'session-9', scope: 'all', turn: 0 });
  await withSession.propose({ text: 'no context' });
  assert.deepEqual(proposals[1]?.context, { sessionId: 'session-9', scope: 'all', turn: 0 });
  await assert.rejects(withSession.recall({ query: 'q', context: 'scalar' }),
    (error) => error instanceof BrowserError && codeOf(error) === BROWSER_ERRORS.AGENT_CONFIG);
  const plain = createBrowserAgentRuntime({ runId: 'r', delegate, memory: { ...memory, store: store(), share: true } });
  await plain.recall({ query: 'hello', ticket, context: { hint: 'x' } });
  assert.deepEqual(recalls[1]?.context, { hint: 'x' });
  await plain.propose({ text: 'note' });
  assert.equal(proposals[2]?.context, null);
});

test('perceive ticks increment, suppress quiet ticks and keep keyframe distance history', () => {
  const runtime = createBrowserAgentRuntime({ runId: 'r', delegate });
  const first = runtime.perceive({ observation: observation('alpha') });
  assert.ok(first !== null);
  assert.equal(first.tick, 0);
  assert.equal(runtime.perceive({ observation: observation('alpha') }), null);
  const second = runtime.perceive({ observation: observation('alpha\nbeta') });
  assert.ok(second !== null);
  assert.equal(second.tick, 2);
  assert.deepEqual(second.changes.text.added, ['beta']);
  const imagePixels = Array.from({ length: 72 }, (_, index) => (index % 9) * 10);
  const image = { width: 9, height: 8, pixels: imagePixels, bytes: 144 };
  const frame = runtime.perceive({ observation: observation('alpha\nbeta'), image });
  assert.ok(frame !== null);
  assert.equal(frame.keyframe?.changed, true);
  assert.equal(frame.keyframe?.bytes, 144);
  assert.equal(runtime.perceive({ observation: observation('alpha\nbeta'), image }), null);
  const ticked = runtime.perceive({ observation: observation('gamma'), tick: 10 });
  assert.ok(ticked !== null);
  assert.equal(ticked.tick, 10);
  assert.equal(runtime.perceive({ observation: observation('delta') })?.tick, 11);
  expectConfig(() => runtime.perceive(null));
  expectConfig(() => runtime.perceive({ observation: observation(), extra: 1 }));
  expectConfig(() => runtime.perceive({}));
  expectConfig(() => runtime.perceive({ observation: observation(), tick: -1 }));
  expectConfig(() => runtime.perceive({ observation: 7 }));
  const hostile = { url: () => 'https://x.test', title: () => 'T', text: () => { throw 'boom'; } };
  assert.throws(() => runtime.perceive({ observation: hostile }), (error) => error instanceof BrowserError
    && codeOf(error) === BROWSER_ERRORS.AGENT_CONFIG && error.message === 'boom');
  expectConfig(() => runtime.perceive({
    observation: observation(), image: { width: 0, height: 1, pixels: [] },
  }));
  assert.ok(captureSnapshot(observation()) !== null);
});

test('consult accepts a custom session ledger and defaults sessionId from the runtime', async () => {
  const ledger = createSessionLedger({ now: () => 5 });
  const runtime = createBrowserAgentRuntime({
    runId: 'r', delegate, session: { id: 'custom-1', ledger }, proactive: true,
  });
  const envelope = runtime.perceive({ observation: observation() });
  assert.ok(envelope !== null);
  const decision = await runtime.consult({ envelope, message: 'open loop: alpha beta service' });
  assert.equal(decision?.status, 'speak');
  assert.equal(ledger.append({ sessionId: 'custom-1', role: 'user', text: 'hi' }).at, 5);
  assert.equal(hash({ a: 1 }), hash({ a: 1 }));
});
