import test from 'node:test';
import assert from 'node:assert/strict';
import { observability } from '../../dist/index.js';

const { TelemetrySinkInputError, createTelemetrySink } = observability;

const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);

test('sink options are validated before any record is accepted', () => {
  assert.throws(() => createTelemetrySink(null as never), (error: unknown) => error instanceof TelemetrySinkInputError
    && /options must be an object/.test(error.message));
  assert.throws(() => createTelemetrySink([] as never), /options must be an object/);
  assert.throws(() => createTelemetrySink({ port: 'port' as never }), /port must expose emit/);
  assert.throws(() => createTelemetrySink({ port: {} as never }), /port must expose emit/);
  assert.throws(() => createTelemetrySink({ now: 42 as never }), /now must be a function/);
  const empty = createTelemetrySink();
  assert.equal(empty.port, null);
  empty.emit([{ kind: 'log', epochMs: 1, level: 'info', body: 'ignored' }]);
  assert.deepEqual(empty.stats(), { accepted: 0, failed: 0 });
});

test('span, metric and log records are forwarded to the port with stable ids', () => {
  const emitted: unknown[][] = [];
  const port = {
    contract: 'operon.telemetry.port/1' as const,
    emit(records: readonly unknown[]) { emitted.push([...records]); },
  };
  let now = 1_700_000_000_000;
  const sink = createTelemetrySink({ port, now: () => now });
  assert.equal(sink.port, port);
  const firstTrace = sink.traceId();
  const secondTrace = sink.traceId();
  const firstSpan = sink.spanId();
  assert.equal(firstTrace.length, 32);
  assert.match(firstTrace, /^[0-9a-f]{32}$/);
  assert.notEqual(firstTrace, secondTrace);
  assert.equal(firstSpan.length, 16);
  assert.match(firstSpan, /^[0-9a-f]{16}$/);
  now = 0;
  assert.match(sink.traceId(), /^[0-9a-f]{32}$/);
  assert.equal(sink.traceId().startsWith('00000000'), true);

  sink.span({
    traceId: TRACE, spanId: SPAN, parentSpanId: null, name: 'operon.agent.step', spanKind: 'internal',
    startEpochMs: 1, durationMs: 2, status: 'ok',
  });
  sink.metric({
    name: 'operon.llm.requests', type: 'counter', value: 1,
    attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok' },
  });
  sink.log({ epochMs: 1, level: 'warn', body: 'validation failed' });
  assert.deepEqual(emitted.length, 3);
  assert.deepEqual((emitted[0]?.[0] as { kind?: string }).kind, 'span');
  assert.equal((emitted[1]?.[0] as { kind?: string }).kind, 'metric');
  assert.equal((emitted[2]?.[0] as { kind?: string }).kind, 'log');
  assert.deepEqual(sink.stats(), { accepted: 3, failed: 0 });
  assert.equal(Object.isFrozen(sink.stats()), true);

  // Invalid clock values fail loud at the id helper, never inside a record.
  const badClock = createTelemetrySink({ now: () => Number.NaN });
  assert.throws(() => badClock.traceId(), /non-negative finite/);
  const negative = createTelemetrySink({ now: () => -1 });
  assert.throws(() => negative.traceId(), /non-negative finite/);
});

test('port exceptions, malformed batches and lifecycle failures are contained', async () => {
  let emitCalls = 0;
  const throwing = {
    contract: 'operon.telemetry.port/1' as const,
    emit() {
      emitCalls += 1;
      throw new Error('collector down');
    },
    async flush() { throw new Error('flush down'); },
    async shutdown() { throw new Error('shutdown down'); },
  };
  const sink = createTelemetrySink({ port: throwing });
  sink.emit([{ kind: 'log', epochMs: 1, level: 'info', body: 'lost' }]);
  sink.emit(null as never);
  assert.equal(emitCalls, 1);
  assert.deepEqual(sink.stats(), { accepted: 0, failed: 2 });
  await sink.flush();
  await sink.shutdown();

  const minimal = createTelemetrySink({ port: { contract: 'operon.telemetry.port/1', emit() {} } });
  await minimal.flush();
  await minimal.shutdown();
  assert.deepEqual(minimal.stats(), { accepted: 0, failed: 0 });
});
