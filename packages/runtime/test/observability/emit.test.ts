import test from 'node:test';
import assert from 'node:assert/strict';
import { validateTelemetryRecord } from '@agentix-e/operon-specs';
import type {
  PipelineHookEvent, TelemetryLog, TelemetryMetric, TelemetryRecord, TelemetrySpan, TelemetryPort,
} from '@agentix-e/operon-specs';
import {
  ObservabilityError, createObservability, createPipelineHooks, createTelemetrySink,
} from '../../dist/observability/index.js';
import type { PipelineHooks } from '../../dist/observability/index.js';

const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);

function recorder(): { port: TelemetryPort; records: TelemetryRecord[] } {
  const records: TelemetryRecord[] = [];
  return {
    records,
    port: {
      contract: 'operon.telemetry.port/1',
      emit(list) { records.push(...list); },
    },
  };
}

const assertValid = (records: readonly TelemetryRecord[]): void => {
  for (const record of records) {
    assert.deepEqual(validateTelemetryRecord(record), { ok: true });
  }
};

test('observability options and collaborators are validated', () => {
  assert.throws(() => createObservability(null as never), ObservabilityError);
  assert.throws(() => createObservability([] as never), ObservabilityError);
  assert.throws(() => createObservability({ now: 42 as never }), /now must be a function/);
  assert.throws(() => createObservability({ telemetry: 'port' as never }), /telemetry must expose emit/);
  assert.throws(() => createObservability({ telemetry: {} as never }), /telemetry must expose emit/);
  assert.throws(() => createObservability({ hooks: {} as never }), /hooks must expose emit/);
  assert.throws(() => createObservability({ hooks: { emit() {} } as never }), /hooks must expose emit/);
  const error = new ObservabilityError('bad input');
  assert.equal(error.name, 'ObservabilityError');
  assert.equal(error.code, 'E_OBSERVABILITY_INPUT');
});

test('a facade without a port or hooks is inert and creates hooks lazily', () => {
  const obs = createObservability({ now: () => 123 });
  assert.equal(obs.telemetry.port, null);
  assert.equal(obs.now(), 123);
  obs.event('agent.run.before', { 'operon.run.kind': 'agent.host' }, { runId: 'r1' });
  assert.deepEqual(obs.veto('agent.tool.before', { 'operon.tool.name': 't' }), { allow: true });
  obs.metric('operon.agent.steps', 1, { 'operon.agent.outcome': 'done' });
  obs.log('info', 'inert');
  obs.span({
    kind: 'span', traceId: TRACE, spanId: SPAN, parentSpanId: null, name: 'operon.run', spanKind: 'internal',
    startEpochMs: 1, durationMs: 0, status: 'ok',
  });
  assert.deepEqual(obs.telemetry.stats(), { accepted: 0, failed: 0 });

  // Accessing the registry enables event delivery; observations carry ids and
  // redacted attributes, and omit id keys that were not supplied.
  const received: PipelineHookEvent[] = [];
  obs.hooks.observe('agent.step.after', (event) => { received.push(event); });
  obs.event('agent.step.after', { authorization: 'plain' }, { runId: 'r1', traceId: TRACE, spanId: SPAN });
  obs.event('agent.step.after', { 'operon.outcome': 'done' });
  assert.equal(received.length, 2);
  assert.equal(received[0]!.atEpochMs, 123);
  assert.equal(received[0]!.runId, 'r1');
  assert.equal(received[0]!.traceId, TRACE);
  assert.equal(received[0]!.spanId, SPAN);
  assert.equal(received[0]!.attributes.authorization, '<redacted>');
  assert.deepEqual(Object.keys(received[1]!).sort(), ['atEpochMs', 'attributes', 'node']);

  // A non-finite clock clamps to zero so hook events stay valid.
  const nanClock = createObservability({ now: () => Number.NaN });
  assert.equal(nanClock.now(), 0);
  const zeroClock = createObservability({ now: () => -5 });
  assert.equal(zeroClock.now(), 0);
});

test('observer failures are isolated and counted while interceptor failures fail closed', () => {
  const rec = recorder();
  const obs = createObservability({ telemetry: rec.port, now: () => 1000 });
  const stop = obs.hooks.observe('*', () => { throw new Error('observer boom'); });
  const allowed = obs.veto('agent.tool.before', { 'operon.tool.name': 'run' }, { runId: 'r1' });
  assert.deepEqual(allowed, { allow: true });
  assert.deepEqual(rec.records.map((record) => record.kind), ['metric', 'log']);
  assertValid(rec.records);
  const errorMetric = rec.records[0] as TelemetryMetric;
  assert.equal(errorMetric.name, 'operon.hooks.errors');
  assert.deepEqual(errorMetric.attributes, {
    'operon.hook.node': 'agent.tool.before', 'operon.hook.kind': 'observer',
  });
  assert.equal((rec.records[1] as TelemetryLog).body, 'hook error');
  stop();

  const deny = obs.hooks.intercept('agent.tool.before', () => ({ allow: false, code: 'E_POLICY_HELD', reason: 'held' }));
  assert.deepEqual(obs.veto('agent.tool.before', { 'operon.tool.name': 'run' }), {
    allow: false, code: 'E_POLICY_HELD', reason: 'held',
  });
  deny();

  // A registry whose decide() throws is treated as an interceptor failure.
  const brokenRec = recorder();
  const broken = { emit() {}, decide() { throw new Error('registry down'); } };
  const obs2 = createObservability({
    telemetry: brokenRec.port, hooks: broken as unknown as PipelineHooks, now: () => 5,
  });
  const blocked = obs2.veto('agent.tool.before', { 'operon.tool.name': 't' });
  assert.deepEqual(blocked, { allow: false, code: 'E_HOOK_THREW', reason: 'hook decision failed' });
  assert.deepEqual(brokenRec.records.map((record) => record.kind), ['metric', 'log']);
  assertValid(brokenRec.records);
  assert.deepEqual((brokenRec.records[0] as TelemetryMetric).attributes, {
    'operon.hook.node': 'agent.tool.before', 'operon.hook.kind': 'interceptor',
  });

  // A malformed event is diagnosed as an event failure: logged, not counted.
  const eventRec = recorder();
  const obs3 = createObservability({ telemetry: eventRec.port, now: () => 7 });
  obs3.hooks.observe('*', () => {});
  obs3.event('agent.run.before', { 'operon.bad': 'has\u0001control' }, { runId: 'r1' });
  assert.equal(eventRec.records.length, 1);
  assert.equal(eventRec.records[0]!.kind, 'log');
  assert.deepEqual((eventRec.records[0] as TelemetryLog).attributes, {
    'operon.hook.node': 'agent.run.before', 'operon.hook.kind': 'event',
  });
});

test('metrics, spans and logs are validated before leaving the runtime', () => {
  const rec = recorder();
  const obs = createObservability({ telemetry: rec.port, now: () => 1_700_000_000_000 });
  obs.metric('operon.agent.steps', 3, { 'operon.agent.outcome': 'done' });
  obs.metric('operon.agent.steps', -1, { 'operon.agent.outcome': 'done' });
  obs.metric('operon.agent.steps', Number.NaN, { 'operon.agent.outcome': 'done' });
  obs.metric('unknown.metric', 1, {});
  obs.metric('operon.agent.steps', 1, { 'operon.agent.outcome': 'maybe' });
  obs.metric('operon.agent.steps', 1, { 'operon.agent.outcome': 'done', 'operon.run_id': 'r1' });
  obs.metric('operon.agent.steps', 1, { 'operon.agent.outcome': 'done', 'operon.host.region': 'eu' });
  obs.span({
    kind: 'span', traceId: TRACE, spanId: SPAN, parentSpanId: null, name: 'operon.run', spanKind: 'internal',
    startEpochMs: 10, durationMs: 5, status: 'ok', attributes: { 'operon.surface': 'agent' },
  });
  obs.span({
    kind: 'span', traceId: TRACE, spanId: SPAN, parentSpanId: null, name: 'bad-name', spanKind: 'internal',
    startEpochMs: 10, durationMs: 5, status: 'ok',
  } as TelemetrySpan);
  obs.log('warn', 'validation failed', { 'operon.validation.kind': 'verdict_parse' }, { traceId: TRACE, spanId: SPAN });
  obs.log('info', 'x'.repeat(97));
  obs.log('info', 'hook error', {}, { spanId: SPAN });
  obs.log('debug', 'no attributes or ids');
  assertValid(rec.records);
  assert.deepEqual(
    rec.records.map((record) => (record.kind === 'metric' ? record.name : record.kind)),
    [
      'operon.agent.steps', 'operon.telemetry.dropped', 'operon.telemetry.dropped', 'operon.telemetry.dropped',
      'operon.telemetry.dropped', 'operon.telemetry.dropped', 'operon.agent.steps', 'span',
      'operon.telemetry.dropped', 'log', 'operon.telemetry.dropped', 'operon.telemetry.dropped', 'log',
    ],
  );
  const dropped = rec.records.filter(
    (record): record is TelemetryMetric => record.kind === 'metric' && record.name === 'operon.telemetry.dropped',
  );
  assert.equal(dropped.length, 8);
  for (const record of dropped) assert.deepEqual(record.attributes, { 'operon.reason': 'invalid' });
  const accepted = rec.records.filter(
    (record): record is TelemetryMetric => record.kind === 'metric' && record.name === 'operon.agent.steps',
  );
  assert.equal(accepted.length, 2);
  assert.deepEqual(accepted[1]!.attributes, { 'operon.agent.outcome': 'done', 'operon.host.region': 'eu' });
});

test('an existing sink or a host wrapper both work as the telemetry collaborator', () => {
  const rec = recorder();
  const sink = createTelemetrySink({ port: rec.port });
  const viaSink = createObservability({ telemetry: sink });
  assert.equal(viaSink.telemetry, sink);
  viaSink.metric('operon.agent.steps', 1, { 'operon.agent.outcome': 'done' });
  assert.equal(rec.records.length, 1);

  const wrapped: TelemetryRecord[] = [];
  const viaWrapper = createObservability({
    telemetry: { contract: 'operon.telemetry.port/1', emit(list) { wrapped.push(...list); } },
  });
  viaWrapper.metric('operon.agent.steps', 2, { 'operon.agent.outcome': 'done' });
  assert.equal(wrapped.length, 1);
  assert.equal((wrapped[0] as TelemetryMetric).value, 2);

  const ownHooks = createPipelineHooks();
  const explicit = createObservability({ hooks: ownHooks, telemetry: null });
  assert.equal(explicit.hooks, ownHooks);
});
