import test from 'node:test';
import assert from 'node:assert/strict';
import { TracerProvider, SimpleSpanProcessor, InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import {
  AggregationTemporality, DataPointType, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  OtelSdkInputError, OtelSdkMissingError, createOtelSdkTelemetryPort, loadOtelApi,
} from '../dist/sdk.js';
import type {
  OtelLoggerProviderLike, OtelMeterProviderLike, OtelSpanLike, OtelTracerProviderLike,
} from '../dist/sdk.js';

const TRACE = 'a'.repeat(32);
const ROOT_SPAN = '1'.repeat(16);
const CHILD_SPAN = '2'.repeat(16);
const GRANDCHILD_SPAN = '3'.repeat(16);

interface ValidApi {
  context: { active(): unknown };
  trace: { setSpanContext(context: unknown, spanContext: unknown): unknown };
  ROOT_CONTEXT: unknown;
  SpanKind: { INTERNAL: number; SERVER: number; CLIENT: number };
  SpanStatusCode: { OK: number; ERROR: number };
}

function validApi(): ValidApi {
  return {
    context: { active: () => ({}) },
    trace: { setSpanContext: () => ({}) },
    ROOT_CONTEXT: {},
    SpanKind: { INTERNAL: 0, SERVER: 1, CLIENT: 2 },
    SpanStatusCode: { OK: 1, ERROR: 2 },
  };
}

test('loadOtelApi fails closed with typed errors and accepts the real api', async () => {
  await assert.rejects(
    () => loadOtelApi(async () => { throw new Error('missing module'); }),
    (error: unknown) => error instanceof OtelSdkMissingError
      && error.code === 'E_OTEL_SDK_MISSING'
      && /missing module/.test(error.message),
  );
  await assert.rejects(
    () => loadOtelApi(async () => { throw 'string failure'; }),
    /could not be loaded: string failure/,
  );
  await assert.rejects(() => loadOtelApi(async () => null), /does not expose the expected/);
  await assert.rejects(() => loadOtelApi(async () => ({})), /does not expose the expected/);
  const withoutTrace = validApi() as unknown as Record<string, unknown>;
  delete withoutTrace.trace;
  await assert.rejects(() => loadOtelApi(async () => withoutTrace), /does not expose the expected/);
  const withoutContext = validApi() as unknown as Record<string, unknown>;
  delete withoutContext.context;
  await assert.rejects(() => loadOtelApi(async () => withoutContext), /does not expose the expected/);
  const withoutRoot = validApi() as unknown as Record<string, unknown>;
  delete withoutRoot.ROOT_CONTEXT;
  await assert.rejects(() => loadOtelApi(async () => withoutRoot), /does not expose the expected/);
  const withoutKind = validApi() as unknown as Record<string, unknown>;
  delete withoutKind.SpanKind;
  await assert.rejects(() => loadOtelApi(async () => withoutKind), /does not expose the expected/);
  const withoutStatus = validApi() as unknown as Record<string, unknown>;
  delete withoutStatus.SpanStatusCode;
  await assert.rejects(() => loadOtelApi(async () => withoutStatus), /does not expose the expected/);
  const loaded = await loadOtelApi(async () => validApi());
  assert.equal(typeof loaded.trace.setSpanContext, 'function');
  const real = await loadOtelApi();
  assert.equal(typeof real.trace.setSpanContext, 'function');
  assert.equal(typeof real.SpanKind.INTERNAL, 'number');
});

test('bridge options are validated before contacting the SDK', async () => {
  const validProviders = {
    tracerProvider: { getTracer: () => ({ startSpan: () => { throw new Error('unused'); } }) },
    meterProvider: { getMeter: () => ({ createCounter: () => ({}), createHistogram: () => ({}) }) },
  };
  await assert.rejects(
    () => createOtelSdkTelemetryPort(null as never),
    (error: unknown) => error instanceof OtelSdkInputError && /options must be an object/.test(error.message),
  );
  await assert.rejects(
    () => createOtelSdkTelemetryPort({ ...validProviders, tracerProvider: {} } as never),
    /tracerProvider.getTracer must be a function/,
  );
  await assert.rejects(
    () => createOtelSdkTelemetryPort({ ...validProviders, meterProvider: {} } as never),
    /meterProvider.getMeter must be a function/,
  );
  await assert.rejects(
    () => createOtelSdkTelemetryPort({ ...validProviders, loggerProvider: {} } as never),
    /loggerProvider.getLogger must be a function/,
  );
  await assert.rejects(
    () => createOtelSdkTelemetryPort({ ...validProviders, flushIntervalMs: -1 } as never),
    /flushIntervalMs must be an integer/,
  );
  await assert.rejects(
    () => createOtelSdkTelemetryPort({ ...validProviders, maxPendingRecords: 0 } as never),
    /maxPendingRecords must be an integer/,
  );
});

test('bridge materializes spans in tree order, correlates logs and exports metrics via the real SDK', async () => {
  const resource = resourceFromAttributes({ 'service.name': 'operon-bridge-test' });
  const spanExporter = new InMemorySpanExporter();
  const tracerProvider = new TracerProvider({
    resource, spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
  });
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const meterProvider = new MeterProvider({
    resource, readers: [new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 600000 })],
  });
  const logExporter = new InMemoryLogRecordExporter();
  const loggerProvider = new LoggerProvider({
    resource, processors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
  });
  const port = await createOtelSdkTelemetryPort({
    tracerProvider: tracerProvider as unknown as OtelTracerProviderLike,
    meterProvider: meterProvider as unknown as OtelMeterProviderLike,
    loggerProvider: loggerProvider as unknown as OtelLoggerProviderLike,
    scopeName: 'test-scope',
    scopeVersion: '9.9.9',
    flushIntervalMs: 0,
  });
  assert.equal(port.contract, 'operon.telemetry.port/1');
  port.emit([
    {
      kind: 'span', traceId: TRACE, spanId: GRANDCHILD_SPAN, parentSpanId: CHILD_SPAN,
      name: 'operon.agent.step', spanKind: 'internal', startEpochMs: 1_700_000_000_007, durationMs: 1, status: 'ok',
    },
    {
      kind: 'span', traceId: TRACE, spanId: CHILD_SPAN, parentSpanId: ROOT_SPAN,
      name: 'operon.agent.tool', spanKind: 'client', startEpochMs: 1_700_000_000_005, durationMs: 5,
      status: 'error', errorCode: 'E_TOOL_FAILED', attributes: { 'operon.outcome': 'error', authorization: 'plain' },
    },
    {
      kind: 'span', traceId: TRACE, spanId: ROOT_SPAN, parentSpanId: null,
      name: 'operon.run', spanKind: 'server', startEpochMs: 1_700_000_000_000, durationMs: 20, status: 'ok',
      attributes: { 'operon.surface': 'agent' },
    },
    {
      kind: 'log', epochMs: 1_700_000_000_006, level: 'warn', body: 'validation failed',
      traceId: TRACE, spanId: CHILD_SPAN, attributes: { 'operon.validation.kind': 'schema' },
    },
    {
      kind: 'log', epochMs: 1_700_000_000_008, level: 'info', body: 'run finished', traceId: TRACE,
    },
    {
      kind: 'log', epochMs: 1_700_000_000_009, level: 'info', body: 'run finished', traceId: TRACE, spanId: 'f'.repeat(16),
    },
    { kind: 'log', epochMs: 1_700_000_000_010, level: 'debug', body: 'debug note' },
    {
      kind: 'log', epochMs: 1_700_000_000_011, level: 'error', body: 'hook error',
      attributes: { token: 'x' },
    },
    {
      kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1,
      attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok' },
    },
    {
      kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1,
      attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok' },
    },
    {
      kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1.5,
      attributes: { 'operon.purpose': 'judge', 'operon.outcome': 'error' },
    },
    {
      kind: 'metric', name: 'gen_ai.client.operation.duration', type: 'histogram', value: 0.25,
      attributes: { 'gen_ai.provider.name': 'deepseek', 'gen_ai.request.model': 'deepseek-chat', 'operon.purpose': 'chat' },
    },
    { kind: 'unknown' } as never,
  ]);
  port.emit(null as never);
  await port.flush();
  await port.flush();

  const spans = spanExporter.getFinishedSpans();
  assert.equal(spans.length, 3);
  const root = spans.find((span) => span.name === 'operon.run');
  const child = spans.find((span) => span.name === 'operon.agent.tool');
  const grandchild = spans.find((span) => span.name === 'operon.agent.step');
  assert.ok(root);
  assert.ok(child);
  assert.ok(grandchild);
  assert.equal(root.kind, 1);
  assert.equal(child.kind, 2);
  assert.equal(grandchild.kind, 0);
  assert.deepEqual(root.status, { code: 1 });
  assert.deepEqual(child.status, { code: 2, message: 'E_TOOL_FAILED' });
  assert.equal(root.parentSpanContext, undefined);
  assert.equal(child.parentSpanContext?.spanId, root.spanContext().spanId);
  assert.equal(grandchild.parentSpanContext?.spanId, child.spanContext().spanId);
  assert.equal(child.spanContext().traceId, root.spanContext().traceId);
  assert.equal(grandchild.spanContext().traceId, root.spanContext().traceId);
  assert.equal(root.spanContext().traceId.length, 32);
  assert.deepEqual(root.startTime, [1700000000, 0]);
  assert.deepEqual(root.endTime, [1700000000, 20000000]);
  assert.equal(root.resource.attributes['service.name'], 'operon-bridge-test');
  assert.equal(child.instrumentationScope.name, 'test-scope');
  assert.equal(child.instrumentationScope.version, '9.9.9');
  assert.deepEqual({ ...root.attributes }, { 'operon.surface': 'agent' });
  assert.deepEqual({ ...child.attributes }, { 'operon.outcome': 'error', authorization: '<redacted>' });
  assert.deepEqual({ ...grandchild.attributes }, {});

  const logs = logExporter.getFinishedLogRecords();
  assert.equal(logs.length, 5);
  const childLog = logs[0];
  assert.ok(childLog);
  assert.equal(childLog.severityNumber, 13);
  assert.equal(childLog.severityText, 'WARN');
  assert.equal(childLog.body, 'validation failed');
  assert.deepEqual({ ...childLog.attributes }, { 'operon.validation.kind': 'schema' });
  assert.equal(childLog.spanContext?.traceId, child.spanContext().traceId);
  assert.equal(childLog.spanContext?.spanId, child.spanContext().spanId);
  assert.equal(logs[1]?.spanContext?.traceId, root.spanContext().traceId);
  assert.equal(logs[1]?.spanContext?.spanId, root.spanContext().spanId);
  assert.equal(logs[2]?.spanContext?.spanId, root.spanContext().spanId);
  assert.equal(logs[3]?.spanContext, undefined);
  assert.deepEqual({ ...logs[4]?.attributes }, { token: '<redacted>' });

  const metrics = metricExporter.getMetrics()[0];
  assert.ok(metrics);
  const scopeMetrics = metrics.scopeMetrics[0];
  assert.ok(scopeMetrics);
  assert.equal(scopeMetrics.scope.name, 'test-scope');
  const metricList = scopeMetrics.metrics;
  const requests = metricList.find((metric) => metric.descriptor.name === 'operon.llm.requests');
  assert.ok(requests);
  assert.equal(requests.descriptor.unit, '{request}');
  assert.equal(requests.dataPointType, DataPointType.SUM);
  if (requests.dataPointType !== DataPointType.SUM) throw new Error('expected a sum metric');
  assert.equal(requests.isMonotonic, true);
  assert.equal(requests.aggregationTemporality, AggregationTemporality.CUMULATIVE);
  const chatPoint = requests.dataPoints.find(
    (point) => (point.attributes as Record<string, unknown>)['operon.purpose'] === 'chat',
  );
  assert.ok(chatPoint);
  assert.equal(chatPoint.value, 2);
  const judgePoint = requests.dataPoints.find(
    (point) => (point.attributes as Record<string, unknown>)['operon.purpose'] === 'judge',
  );
  assert.equal(judgePoint?.value, 1.5);
  const duration = metricList.find((metric) => metric.descriptor.name === 'gen_ai.client.operation.duration');
  assert.ok(duration);
  const histogramPoint = duration.dataPoints[0];
  assert.ok(histogramPoint);
  const bucket = histogramPoint.value as {
    count: number; sum: number; buckets: { counts: number[]; boundaries: number[] };
  };
  assert.equal(bucket.count, 1);
  assert.equal(bucket.sum, 0.25);
  assert.equal(bucket.buckets.counts[1], 1);
  assert.equal(bucket.buckets.boundaries.length, 15);

  const stats = port.stats();
  assert.equal(stats.emitted, 12);
  assert.equal(stats.droppedInvalid, 1);
  assert.equal(stats.droppedRedacted, 2);
  assert.equal(stats.droppedUnsupported, 0);
  assert.equal(stats.droppedProvider, 0);
  assert.equal(Object.isFrozen(stats), true);

  await port.shutdown();
  await port.shutdown();
  port.emit([{ kind: 'unknown' }] as never);
  assert.equal(port.stats().emitted, 12);
});

test('missing logger, optional provider hooks and provider failures are isolated', async () => {
  let started = 0;
  let shutdownCalls = 0;
  const tracer = {
    startSpan: (name: string): OtelSpanLike => {
      started += 1;
      return {
        spanContext: () => ({ traceId: TRACE, spanId: ROOT_SPAN, traceFlags: 1 }),
        setStatus: () => {},
        end: () => { void name; },
      };
    },
  };
  const structuralMeter: OtelMeterProviderLike = {
    getMeter: () => ({
      createCounter: () => ({ add: () => {} }),
      createHistogram: () => ({ record: () => {} }),
    }),
  };
  const noHooks: OtelTracerProviderLike = {
    getTracer: () => tracer,
    shutdown: async () => { shutdownCalls += 1; },
  };
  const noLoggerPort = await createOtelSdkTelemetryPort({
    tracerProvider: noHooks, meterProvider: structuralMeter, flushIntervalMs: 0, shutdownProviders: true,
  });
  noLoggerPort.emit([
    {
      kind: 'span', traceId: TRACE, spanId: ROOT_SPAN, parentSpanId: null,
      name: 'operon.run', spanKind: 'internal', startEpochMs: 1_700_000_000_000, durationMs: 1, status: 'ok',
    },
    { kind: 'log', epochMs: 1_700_000_000_000, level: 'info', body: 'dropped log' },
    {
      kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1,
      attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok' },
    },
  ]);
  await noLoggerPort.flush();
  assert.equal(started, 1);
  assert.equal(noLoggerPort.stats().droppedUnsupported, 1);
  await noLoggerPort.shutdown();
  assert.equal(shutdownCalls, 1);

  const faulty = await createOtelSdkTelemetryPort({
    tracerProvider: {
      getTracer: () => ({ startSpan: () => { throw new Error('tracer down'); } }),
    } as unknown as OtelTracerProviderLike,
    meterProvider: {
      getMeter: () => ({
        createCounter: () => ({}),
        createHistogram: () => ({ record: 1 }),
      }),
    } as unknown as OtelMeterProviderLike,
    loggerProvider: {
      getLogger: () => ({ emit: () => { throw new Error('logger down'); } }),
    } as unknown as OtelLoggerProviderLike,
    flushIntervalMs: 0,
  });
  faulty.emit([
    {
      kind: 'span', traceId: TRACE, spanId: ROOT_SPAN, parentSpanId: null,
      name: 'operon.run', spanKind: 'internal', startEpochMs: 1_700_000_000_000, durationMs: 1, status: 'ok',
    },
    { kind: 'log', epochMs: 1_700_000_000_000, level: 'info', body: 'log fails' },
    {
      kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1,
      attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok' },
    },
    {
      kind: 'metric', name: 'gen_ai.client.operation.duration', type: 'histogram', value: 1,
      attributes: { 'gen_ai.provider.name': 'deepseek', 'gen_ai.request.model': 'deepseek-chat', 'operon.purpose': 'chat' },
    },
  ]);
  await faulty.flush();
  assert.equal(faulty.stats().droppedProvider, 4);
  await faulty.shutdown();
});

test('pending thresholds and the flush interval schedule materialization', async () => {
  let started = 0;
  const tracerProvider = {
    getTracer: () => ({
      startSpan: (): OtelSpanLike => {
        started += 1;
        return {
          spanContext: () => ({ traceId: TRACE, spanId: ROOT_SPAN, traceFlags: 1 }),
          setStatus: () => {},
          end: () => {},
        };
      },
    }),
  };
  const meterProvider = {
    getMeter: () => ({ createCounter: () => ({ add: () => {} }), createHistogram: () => ({ record: () => {} }) }),
  };
  const batch = await createOtelSdkTelemetryPort({
    tracerProvider: tracerProvider as unknown as OtelTracerProviderLike,
    meterProvider: meterProvider as unknown as OtelMeterProviderLike,
    flushIntervalMs: 0,
    maxPendingRecords: 2,
  });
  const span = {
    kind: 'span' as const, traceId: TRACE, spanId: ROOT_SPAN, parentSpanId: null,
    name: 'operon.run', spanKind: 'internal' as const, startEpochMs: 1_700_000_000_000, durationMs: 1,
    status: 'ok' as const,
  };
  batch.emit([span]);
  assert.equal(started, 0);
  batch.emit([span]);
  const startedAt = Date.now();
  while (started < 2 && Date.now() - startedAt < 1000) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(started, 2);
  await batch.shutdown();

  let intervalStarted = 0;
  const interval = await createOtelSdkTelemetryPort({
    tracerProvider: {
      getTracer: () => ({
        startSpan: (): OtelSpanLike => {
          intervalStarted += 1;
          return {
            spanContext: () => ({ traceId: TRACE, spanId: ROOT_SPAN, traceFlags: 1 }),
            setStatus: () => {},
            end: () => {},
          };
        },
      }),
    } as unknown as OtelTracerProviderLike,
    meterProvider: meterProvider as unknown as OtelMeterProviderLike,
    flushIntervalMs: 10,
  });
  interval.emit([span]);
  const tickStarted = Date.now();
  while (intervalStarted < 1 && Date.now() - tickStarted < 1000) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(intervalStarted, 1);
  await interval.shutdown();
});
