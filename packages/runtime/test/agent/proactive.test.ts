import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createProactiveController, ProactiveError, PROACTIVE_ERRORS, resolveProactiveSwitch,
  PROACTIVE_ENV_NAME, PROACTIVE_DEFAULTS,
} from '../../dist/agent/proactive.js';
import { createMemoryRuntime } from '../../dist/agent/memory.js';
import { hash } from '../../dist/agent/hash.js';
import { normalizePerceptionEnvelope } from '@agentix-e/operon-specs';
import type { MemoryProvider } from '../../dist/agent/memory.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
const expectProactiveError = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error) => error instanceof ProactiveError && codeOf(error) === code);
};

function envelope(overrides: Record<string, unknown> = {}): ReturnType<typeof normalizePerceptionEnvelope> {
  return normalizePerceptionEnvelope({
    schema: 'operon.perception/1',
    tick: 0,
    url: 'https://example.test',
    title: 'Example',
    visibility: 'full',
    text: 'alpha beta service is waiting for approval',
    truncated: false,
    changes: { text: { added: ['alpha beta service is waiting for approval'], removed: [], updated: [] }, controls: [] },
    keyframe: null,
    signals: { domChanged: true, frameChanged: false, nodeCount: 1, htmlBytes: 100 },
    ...overrides,
  }, hash);
}

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'operon.proactive.request/1',
    envelope: envelope(),
    message: 'open loop: alpha beta approval',
    confidence: 0.9,
    ...overrides,
  };
}

function providerRecorder(items: readonly Record<string, unknown>[] = []): { provider: MemoryProvider; calls: unknown[] } {
  const calls: unknown[] = [];
  const provider: MemoryProvider = {
    name: 'recorder',
    recall: (req) => {
      calls.push(req);
      return { items };
    },
    propose: () => ({ admitted: true, id: 'x', reason: 'stored' }),
  };
  return { provider, calls };
}

test('proactive constants, switch tokens and defaults are closed', () => {
  assert.equal(PROACTIVE_ENV_NAME, 'OPERON_PROACTIVE');
  assert.equal(PROACTIVE_ERRORS.CONFIG, 'E_PROACTIVE_CONFIG');
  assert.equal(PROACTIVE_ERRORS.REQUEST, 'E_PROACTIVE_REQUEST');
  assert.equal(PROACTIVE_DEFAULTS.minConfidence, 0.8);
  assert.equal(PROACTIVE_DEFAULTS.minTermCoverage, 0.4);
  for (const value of [undefined, null, false, 0, '0', 'false', 'NO', 'off', '  ']) {
    if (typeof value === 'string' && value.trim().length === 0) continue;
    assert.equal(resolveProactiveSwitch(value), false, String(value));
  }
  for (const value of [true, 1, '1', 'true', 'YES', 'on']) {
    assert.equal(resolveProactiveSwitch(value), true, String(value));
  }
  for (const bad of [2, -1, 'maybe', '', {}, [], Number.NaN]) {
    expectProactiveError(() => resolveProactiveSwitch(bad as never), PROACTIVE_ERRORS.CONFIG);
  }
});

test('controller options are validated eagerly', () => {
  for (const bad of [null, 'x', 7, [], true]) {
    expectProactiveError(() => createProactiveController(bad), PROACTIVE_ERRORS.CONFIG);
  }
  for (const bad of [
    { extra: 1 },
    { memory: {} },
    { memory: { recall: () => ({ items: [] }) } },
    { gate: 'no' },
    { sessionId: 'bad id' },
    { sessionId: 7 },
    { minConfidence: 1.5 },
    { minConfidence: -0.1 },
    { minConfidence: '0.5' },
    { minTermCoverage: 2 },
    { minTermCoverage: Number.NaN },
    { requireOpenLoop: 'yes' },
    { ticket: 'x' },
    { ticket: { schema: 'operon.memory.ticket/2', token: 't' } },
    { ticket: { schema: 'operon.memory.ticket/1', token: '' } },
    { ticket: { schema: 'operon.memory.ticket/1', token: 't', extra: 1 } },
  ]) {
    expectProactiveError(() => createProactiveController(bad), PROACTIVE_ERRORS.CONFIG);
  }
  const controller = createProactiveController({ enabled: 'off', memory: null, minConfidence: 0.5, minTermCoverage: 0, requireOpenLoop: false });
  assert.equal(controller.status().enabled, false);
  assert.equal(controller.status().minConfidence, 0.5);
  assert.throws(() => controller.setEnabled('yes' as never), ProactiveError);
  assert.equal(controller.setEnabled(true).enabled, true);
});

test('a disabled controller recalls nothing and calls no gate', async () => {
  const { provider, calls } = providerRecorder([{ id: 'r1', text: 'alpha' }]);
  const memory = createMemoryRuntime({ provider });
  let gateCalls = 0;
  const controller = createProactiveController({
    enabled: false,
    memory,
    gate: () => { gateCalls += 1; return 'SPEAK'; },
  });
  const decision = await controller.consult(request());
  assert.equal(decision.status, 'disabled');
  assert.equal(decision.schema, 'operon.proactive.decision/1');
  assert.equal(decision.recalled.total, 0);
  assert.equal(calls.length, 0);
  assert.equal(gateCalls, 0);
  assert.equal(controller.census().disabled, 1);
  assert.equal(controller.census().total, 1);
  assert.equal(Object.isFrozen(decision), true);
  assert.equal(Object.isFrozen(controller.census()), true);
});

test('visibility and confidence gate before any recall or gate call', async () => {
  const { provider, calls } = providerRecorder();
  const memory = createMemoryRuntime({ provider });
  let gateCalls = 0;
  const controller = createProactiveController({
    enabled: true, memory, gate: () => { gateCalls += 1; return true; },
  });
  const hidden = await controller.consult(request({ envelope: envelope({ visibility: 'hidden' }) }));
  assert.equal(hidden.status, 'low-confidence');
  const low = await controller.consult(request({ confidence: 0.2 }));
  assert.equal(low.status, 'low-confidence');
  assert.equal(calls.length, 0);
  assert.equal(gateCalls, 0);
  assert.equal(controller.census()['low-confidence'], 2);
});

test('lexical prefilter requires the open-loop marker and grounded target terms', async () => {
  const { provider, calls } = providerRecorder();
  const memory = createMemoryRuntime({ provider });
  const controller = createProactiveController({ enabled: true, memory, minTermCoverage: 0.4 });
  const noMarker = await controller.consult(request({ message: 'alpha beta approval' }));
  assert.equal(noMarker.status, 'gate-declined');
  const ungrounded = await controller.consult(request({ message: 'open loop: zebra yak' }));
  assert.equal(ungrounded.status, 'gate-declined');
  const noTerms = await controller.consult(request({ message: 'open loop: a b' }));
  assert.equal(noTerms.status, 'gate-declined');
  const tooFew = await controller.consult(request({ message: 'open loop: alpha gamma delta' }));
  assert.equal(tooFew.status, 'gate-declined');
  assert.equal(calls.length, 0);
  const permissive = createProactiveController({ enabled: true, memory, requireOpenLoop: false, minTermCoverage: 0 });
  const allowed = await permissive.consult(request({ message: 'alpha beta approval' }));
  assert.equal(allowed.status, 'speak');
  assert.equal(calls.length, 1);
  assert.equal(controller.census()['gate-declined'], 4);
});

test('memory recall counts local and remote items and degrades to zero on failure', async () => {
  const localRemote = {
    name: 'local-remote',
    describe: () => ({ localRecall: true }),
    deviceId: () => 'device-1',
    recall: (req: { scope: string; ticket: unknown }) => ({
      items: req.scope === 'local'
        ? [{ id: 'local-1', text: 'alpha local', score: 2 }]
        : [{ id: 'remote-1', text: 'alpha remote', score: 1 }],
    }),
    propose: () => ({ admitted: true, id: 'x', reason: 'stored' }),
  };
  const memory = createMemoryRuntime({ provider: localRemote });
  const ticket = { schema: 'operon.memory.ticket/1' as const, token: 't1' };
  const controller = createProactiveController({ enabled: true, memory, ticket });
  const decision = await controller.consult(request());
  assert.equal(decision.status, 'speak');
  assert.deepEqual(decision.recalled, { local: 1, remote: 1, total: 2 });
  const failed = createMemoryRuntime({
    provider: {
      name: 'failing',
      recall: () => ({ skipped: { code: 'E_MEMORY_TICKET_MISSING' } }),
    },
  });
  const degraded = createProactiveController({ enabled: true, memory: failed });
  assert.equal((await degraded.consult(request())).status, 'speak');
  assert.equal((await degraded.consult(request({ sessionId: 'other' }))).recalled.total, 0);
  const throwing = {
    contract: 'operon.memory.provider',
    providerName: 'throw',
    maxItems: 8,
    recall: async () => { throw new Error('boom'); },
    propose: async () => ({ ok: true, admitted: true, id: null, reason: null }),
    enrichRequest: async () => ({ ok: false, degraded: true, code: 'x', cause: null }),
    handleAguiEvent: async () => ({ ok: true, triggered: false, reason: 'ignored-event', eventId: 'e' }),
  };
  const thrown = createProactiveController({ enabled: true, memory: throwing });
  const decisionThrown = await thrown.consult(request());
  assert.equal(decisionThrown.status, 'speak');
  assert.equal(decisionThrown.recalled.total, 0);
});

test('gate decisions are closed, fail closed and mark spoken exactly once', async () => {
  const { provider } = providerRecorder([{ id: 'r1', text: 'alpha' }]);
  const memory = createMemoryRuntime({ provider });
  for (const answer of [false, 'SILENT', 'silent', 'maybe', null]) {
    const controller = createProactiveController({ enabled: true, memory, gate: () => answer });
    const decision = await controller.consult(request());
    assert.equal(decision.status, 'gate-declined', String(answer));
  }
  const throwing = createProactiveController({ enabled: true, memory, gate: () => { throw new Error('gate down'); } });
  assert.equal((await throwing.consult(request())).status, 'gate-declined');
  for (const answer of [true, 'SPEAK', 'speak']) {
    const controller = createProactiveController({ enabled: true, memory, gate: () => answer });
    const first = await controller.consult(request());
    assert.equal(first.status, 'speak');
    assert.equal(first.message, 'open loop: alpha beta approval');
    assert.equal(first.recalled.remote, 1);
    const second = await controller.consult(request());
    assert.equal(second.status, 'already-spoken');
    assert.equal(controller.census().speak, 1);
    assert.equal(controller.census()['already-spoken'], 1);
    controller.setEnabled(false);
    assert.equal((await controller.consult(request())).status, 'disabled');
    controller.setEnabled(true);
    assert.equal((await controller.consult(request())).status, 'already-spoken');
  }
});

test('markSpoken validates its input and suppresses a later utterance', async () => {
  const controller = createProactiveController({ enabled: true, sessionId: 'session-1' });
  for (const bad of [null, 'x', [], { envelopeDigest: 'short' }, { envelopeDigest: 'a'.repeat(64), extra: 1 },
    { envelopeDigest: 'a'.repeat(64), sessionId: 'bad id' }, { envelopeDigest: 'a'.repeat(64), loopDigest: 'xyz' }]) {
    expectProactiveError(() => controller.markSpoken(bad), PROACTIVE_ERRORS.REQUEST);
  }
  assert.equal(controller.markSpoken({ envelopeDigest: 'a'.repeat(64) }), true);
  assert.equal(controller.markSpoken({ envelopeDigest: 'a'.repeat(64) }), false);
  assert.equal(controller.markSpoken({ sessionId: 'other', envelopeDigest: 'a'.repeat(64), loopDigest: 'b'.repeat(64) }), true);
  const decision = await controller.consult(request({
    envelope: envelope(),
    message: 'open loop: alpha beta approval',
    sessionId: 'session-1',
  }));
  assert.equal(decision.status, 'speak');
  const loopDigest = decision.loopDigest;
  assert.ok(typeof loopDigest === 'string');
  assert.equal(controller.markSpoken({ envelopeDigest: decision.envelopeDigest, loopDigest }), false);
});

test('control labels without values still ground the target terms', async () => {
  const withControls = envelope({
    text: 'nothing relevant shown',
    changes: {
      text: { added: [], removed: [], updated: [] },
      controls: [{ ref: 'c1', name: 'Approve', value: 'pending' }, { ref: 'c2', name: 'Submit' }],
    },
  });
  const controller = createProactiveController({ enabled: true });
  const decision = await controller.consult(request({
    envelope: withControls,
    message: 'open loop: approve submit',
  }));
  assert.equal(decision.status, 'speak');
});

test('consult wraps hostile non-error throws as request errors', async () => {
  const controller = createProactiveController({ enabled: true });
  const hostile = {
    schema: 'operon.proactive.request/1',
    get envelope(): never { throw 'boom'; },
  };
  await assert.rejects(controller.consult(hostile), (error) => error instanceof ProactiveError
    && codeOf(error) === PROACTIVE_ERRORS.REQUEST
    && error.message === 'malformed proactive request');
  assert.equal(controller.census().total, 0);
});

test('consult rejects malformed requests before any side effect', async () => {
  const { provider, calls } = providerRecorder();
  const memory = createMemoryRuntime({ provider });
  const controller = createProactiveController({ enabled: true, memory });
  for (const bad of [null, {}, { ...request(), schema: 'bad' }, { ...request(), confidence: 2 }]) {
    await assert.rejects(controller.consult(bad), (error) => error instanceof ProactiveError
      && codeOf(error) === PROACTIVE_ERRORS.REQUEST);
  }
  assert.equal(calls.length, 0);
  assert.equal(controller.census().total, 0);
});
