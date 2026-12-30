import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { TracerProvider, SimpleSpanProcessor, InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import {
  AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  createHostOtlpTelemetry, createHostSdkTelemetry, createHostTelemetry,
} from '../dist/index.js';

const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);
const CANARY = 'sk-host-e2e-canary-0123456789abcdef';

interface Collected {
  readonly url: string;
  readonly raw: string;
  readonly body: Record<string, unknown>;
}

async function startCollector(): Promise<{ url: string; requests: Collected[]; close(): Promise<void> }> {
  const requests: Collected[] = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += String(chunk); });
    request.on('end', () => {
      requests.push({ url: request.url ?? '', raw, body: JSON.parse(raw) as Record<string, unknown> });
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

async function waitForRequests(requests: readonly Collected[], count: number): Promise<void> {
  const deadline = Date.now() + 2000;
  while (requests.length < count) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${count} requests, saw ${requests.length}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function resourceOf(body: Record<string, unknown>, signal: string): Record<string, unknown> {
  const signals = body[signal] as Array<Record<string, unknown>>;
  const resource = signals[0]?.resource as { attributes: Array<{ key: string; value: Record<string, unknown> }> };
  const decoded: Record<string, unknown> = {};
  for (const attr of resource.attributes) decoded[attr.key] = Object.values(attr.value)[0];
  return decoded;
}

test('host OTLP path delivers spans, metrics and logs with redacted credentials and validated resource tags', async () => {
  const collector = await startCollector();
  try {
    assert.throws(() => createHostOtlpTelemetry({
      url: collector.url, serviceName: 'operon-host-e2e', serviceVersion: '0.1.0',
      flushIntervalMs: 0, hostTags: { region: 'cn-north', token: CANARY },
    }), /hostTags invalid/);
    assert.equal(collector.requests.length, 0);

    const telemetry = createHostOtlpTelemetry({
      url: collector.url, serviceName: 'operon-host-e2e', serviceVersion: '0.1.0',
      flushIntervalMs: 0, hostTags: { region: 'cn-north' },
    });
    assert.equal(telemetry.mode, 'otlp');
    telemetry.emit([
      // Credential-shaped values are rejected before buffering: the canary
      // record never reaches the collector at all.
      {
        kind: 'span', traceId: TRACE, spanId: 'c'.repeat(16), parentSpanId: null,
        name: 'operon.agent.step', spanKind: 'internal', startEpochMs: 1_700_000_000_000, durationMs: 5,
        status: 'ok', attributes: { 'operon.step.kind': 'tool', authorization: CANARY, api_key: CANARY },
      },
      {
        kind: 'log', epochMs: 1_700_000_000_000, level: 'warn', body: 'validation failed',
        attributes: { 'operon.validation.kind': 'schema', token: CANARY },
      },
      // Key-shaped sensitive attributes with a non-credential value are
      // redacted in place instead of dropped.
      {
        kind: 'span', traceId: TRACE, spanId: SPAN, parentSpanId: null,
        name: 'operon.agent.step', spanKind: 'internal', startEpochMs: 1_700_000_000_000, durationMs: 5,
        status: 'ok', attributes: { 'operon.step.kind': 'tool', authorization: 'plain' },
      },
      {
        kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1, unit: '{request}',
        attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok' },
      },
      {
        kind: 'metric', name: 'gen_ai.client.operation.duration', type: 'histogram', value: 0.25, unit: 's',
        attributes: {
          'gen_ai.provider.name': 'deepseek', 'gen_ai.request.model': 'deepseek-chat', 'operon.purpose': 'chat',
        },
      },
      {
        kind: 'log', epochMs: 1_700_000_000_000, level: 'warn', body: 'validation failed',
        traceId: TRACE, spanId: SPAN, attributes: { 'operon.validation.kind': 'schema' },
      },
    ]);
    await telemetry.flush();
    await waitForRequests(collector.requests, 3);
    assert.deepEqual(collector.requests.map((request) => request.url).sort(), ['/v1/logs', '/v1/metrics', '/v1/traces']);
    for (const request of collector.requests) assert.equal(request.raw.includes(CANARY), false);

    const traces = collector.requests.find((request) => request.url === '/v1/traces')?.body;
    assert.ok(traces);
    assert.deepEqual(resourceOf(traces, 'resourceSpans'), {
      'service.name': 'operon-host-e2e', 'service.version': '0.1.0',
      'operon.otel.adapter': 'operon.otel.adapter/1', 'operon.host.region': 'cn-north',
    });
    const spans = (traces.resourceSpans as Array<{ scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }>)[0]
      ?.scopeSpans[0]?.spans;
    assert.equal(spans?.length, 1);
    const spanAttributes = spans?.[0]?.attributes as Array<{ key: string; value: Record<string, unknown> }>;
    const byKey = Object.fromEntries(spanAttributes.map((attr) => [attr.key, Object.values(attr.value)[0]]));
    assert.equal(byKey.authorization, '<redacted>');
    assert.equal(byKey['operon.step.kind'], 'tool');
    const exporterStats = (telemetry.port as unknown as {
      stats(): { emitted: number; exported: number; droppedInvalid: number; droppedRedacted: number };
    }).stats();
    assert.equal(exporterStats.emitted, 4);
    assert.equal(exporterStats.exported, 4);
    assert.equal(exporterStats.droppedInvalid, 2);
    assert.equal(exporterStats.droppedRedacted, 1);

    assert.equal(telemetry.stats().offered, 6);
    assert.equal(telemetry.stats().delivered, 6);
    assert.equal(telemetry.stats().failed, 0);
    await telemetry.shutdown();
    await telemetry.shutdown();
    telemetry.emit([{
      kind: 'log', epochMs: 1_700_000_000_000, level: 'info', body: 'ignored after shutdown',
    }]);
    assert.equal(telemetry.stats().offered, 6);
  } finally {
    await collector.close();
  }
});

test('host SDK path adapts records through real OpenTelemetry providers', async () => {
  const resource = resourceFromAttributes({ 'service.name': 'operon-host-sdk', 'operon.host.region': 'cn-north' });
  const spanExporter = new InMemorySpanExporter();
  const tracerProvider = new TracerProvider({
    resource, spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
  });
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const meterProvider = new MeterProvider({
    resource, readers: [new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 600_000 })],
  });
  const logExporter = new InMemoryLogRecordExporter();
  const loggerProvider = new LoggerProvider({
    resource, processors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
  });
  const telemetry = await createHostSdkTelemetry({
    tracerProvider: tracerProvider as never,
    meterProvider: meterProvider as never,
    loggerProvider: loggerProvider as never,
    scopeName: 'operon-host-e2e',
    flushIntervalMs: 0,
  });
  assert.equal(telemetry.mode, 'sdk');
  telemetry.emit([
    {
      kind: 'span', traceId: TRACE, spanId: SPAN, parentSpanId: null,
      name: 'operon.agent.step', spanKind: 'internal', startEpochMs: 1_700_000_000_000, durationMs: 4,
      status: 'ok', attributes: { 'operon.step.kind': 'tool', authorization: 'plain' },
    },
    {
      kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1,
      attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok' },
    },
    {
      kind: 'log', epochMs: 1_700_000_000_000, level: 'warn', body: 'validation failed',
      attributes: { 'operon.validation.kind': 'schema' },
    },
  ]);
  await telemetry.flush();
  await meterProvider.forceFlush();

  const spans = spanExporter.getFinishedSpans();
  assert.equal(spans.length, 1);
  assert.equal(spans[0]?.name, 'operon.agent.step');
  assert.equal(spans[0]?.attributes.authorization, '<redacted>');
  const logs = logExporter.getFinishedLogRecords();
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.body, 'validation failed');
  const metrics = metricExporter.getMetrics()[0];
  const metric = metrics?.scopeMetrics[0]?.metrics.find((entry) => entry.descriptor.name === 'operon.llm.requests');
  assert.ok(metric);
  const point = metric.dataPoints[0];
  assert.equal(point?.value, 1);

  assert.deepEqual(telemetry.stats(), { offered: 3, delivered: 3, failed: 0 });
  await telemetry.shutdown();
  assert.equal(spanExporter.getFinishedSpans().length, 1);
});

test('host telemetry wrapper contains throwing ports and validates the port shape', async () => {
  assert.throws(() => createHostTelemetry(null as never, 'otlp'), /telemetry port object/);
  assert.throws(() => createHostTelemetry('port' as never, 'otlp'), /telemetry port object/);
  assert.throws(() => createHostTelemetry({} as never, 'otlp'), /contract and emit/);
  assert.throws(() => createHostTelemetry({ contract: 'operon.telemetry.port/1' } as never, 'otlp'), /contract and emit/);
  const minimal = createHostTelemetry({
    contract: 'operon.telemetry.port/1', emit() {},
  }, 'sdk');
  minimal.emit([{ kind: 'log', epochMs: 1_700_000_000_000, level: 'info', body: 'minimal' }]);
  await minimal.flush();
  await minimal.shutdown();
  assert.deepEqual(minimal.stats(), { offered: 1, delivered: 1, failed: 0 });
  let emitCalls = 0;
  let flushCalls = 0;
  let shutdownCalls = 0;
  const throwingPort = {
    contract: 'operon.telemetry.port/1' as const,
    emit() {
      emitCalls += 1;
      throw new Error('port down');
    },
    async flush() {
      flushCalls += 1;
      throw new Error('flush down');
    },
    async shutdown() {
      shutdownCalls += 1;
      throw new Error('shutdown down');
    },
  };
  const wrapped = createHostTelemetry(throwingPort, 'otlp');
  wrapped.emit([{ kind: 'log', epochMs: 1_700_000_000_000, level: 'info', body: 'hello' }]);
  wrapped.emit(null as never);
  assert.deepEqual(wrapped.stats(), { offered: 1, delivered: 0, failed: 2 });
  await wrapped.flush();
  await wrapped.shutdown();
  await wrapped.shutdown();
  assert.equal(emitCalls, 1);
  assert.equal(flushCalls, 1);
  assert.equal(shutdownCalls, 1);
  wrapped.emit([{ kind: 'log', epochMs: 1_700_000_000_000, level: 'info', body: 'stopped' }]);
  assert.equal(wrapped.stats().offered, 1);
  assert.equal(Object.isFrozen(wrapped.stats()), true);
});
