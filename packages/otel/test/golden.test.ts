import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import {
  MeterProvider, PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { createOtlpHttpExporter } from '../dist/index.js';
import { startCollector, waitForRequests } from './collector.ts';
import type { CollectedRequest } from './collector.ts';

interface JsonObject { readonly [key: string]: unknown }

function asObject(value: unknown): JsonObject {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as JsonObject;
}

function asArray(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value as unknown[];
}

function attrMap(value: unknown): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  for (const entry of asArray(value)) {
    const attr = asObject(entry);
    const decoded = asObject(attr.value);
    const scalar = decoded.stringValue ?? decoded.boolValue ?? decoded.intValue ?? decoded.doubleValue;
    map[String(attr.key)] = typeof scalar === 'string' && /^-?\d+$/.test(scalar) ? Number(scalar) : scalar;
  }
  return map;
}

function numericField(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value);
  assert.fail(`expected a number or numeric string, received ${String(value)}`);
}

function findRequest(requests: readonly CollectedRequest[], path: string): JsonObject {
  const request = requests.find((candidate) => candidate.url === path);
  assert.ok(request, `missing ${path} request`);
  return asObject(request.body);
}

function officialSpanBody(body: JsonObject): JsonObject {
  const resourceSpans = asObject(asArray(body.resourceSpans)[0]);
  const scopeSpans = asObject(asArray(resourceSpans.scopeSpans)[0]);
  return { resource: asObject(resourceSpans.resource), scope: asObject(scopeSpans.scope), spans: asArray(scopeSpans.spans) };
}

function officialMetricBody(body: JsonObject): JsonObject {
  const resourceMetrics = asObject(asArray(body.resourceMetrics)[0]);
  const scopeMetrics = asObject(asArray(resourceMetrics.scopeMetrics)[0]);
  return {
    resource: asObject(resourceMetrics.resource), scope: asObject(scopeMetrics.scope),
    metrics: asArray(scopeMetrics.metrics),
  };
}

function officialLogBody(body: JsonObject): JsonObject {
  const resourceLogs = asObject(asArray(body.resourceLogs)[0]);
  const scopeLogs = asObject(asArray(resourceLogs.scopeLogs)[0]);
  return { resource: asObject(resourceLogs.resource), scope: asObject(scopeLogs.scope), logs: asArray(scopeLogs.logRecords) };
}

test('OTLP/HTTP payloads match the official OpenTelemetry SDK exporters on the same inputs', async () => {
  const collector = await startCollector();
  try {
    const resource = resourceFromAttributes({ 'service.name': 'golden', 'operon.host.region': 'eu-west' });

    // Official SDK exporters over OTLP/HTTP JSON.
    const tracerProvider = new TracerProvider({
      resource,
      spanProcessors: [new SimpleSpanProcessor({
        exporter: new OTLPTraceExporter({ url: `${collector.url}/v1/traces` }),
      })],
    });
    const span = tracerProvider.getTracer('golden-scope', '1.2.3').startSpan('operon.agent.step', {
      kind: 1,
      attributes: { 'operon.surface': 'agent' },
    });
    span.setStatus({ code: 2, message: 'E_GOLDEN' });
    span.end();

    const meterProvider = new MeterProvider({
      resource,
      readers: [new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: `${collector.url}/v1/metrics` }),
        exportIntervalMillis: 600_000,
      })],
    });
    const meter = meterProvider.getMeter('golden-scope', '1.2.3');
    meter.createCounter('operon.llm.requests', { unit: '{request}' }).add(2, {
      'operon.purpose': 'chat', 'operon.outcome': 'ok',
    });
    meter.createHistogram('gen_ai.client.operation.duration', { unit: 's' }).record(0.25, {
      'gen_ai.provider.name': 'deepseek', 'gen_ai.request.model': 'deepseek-chat', 'operon.purpose': 'chat',
    });
    await meterProvider.forceFlush();

    const loggerProvider = new LoggerProvider({
      resource,
      processors: [new SimpleLogRecordProcessor({
        exporter: new OTLPLogExporter({ url: `${collector.url}/v1/logs` }),
      })],
    });
    loggerProvider.getLogger('golden-scope', '1.2.3').emit({
      severityNumber: 13, severityText: 'WARN', body: 'validation failed',
      attributes: { 'operon.validation.kind': 'schema' },
    });
    await loggerProvider.forceFlush();
    await waitForRequests(collector, 3);

    // Our zero-dependency adapter with equivalent records.
    const adapter = createOtlpHttpExporter({
      url: collector.url, serviceName: 'golden', serviceVersion: '1', hostTags: { region: 'eu-west' },
      flushIntervalMs: 0, maxAttempts: 1,
    });
    adapter.emit([
      {
        kind: 'span', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), parentSpanId: null,
        name: 'operon.agent.step', spanKind: 'server', startEpochMs: 1_700_000_000_000, durationMs: 1,
        status: 'error', errorCode: 'E_GOLDEN', attributes: { 'operon.surface': 'agent' },
      },
      {
        kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 2, unit: '{request}',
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
        attributes: { 'operon.validation.kind': 'schema' },
      },
    ]);
    await adapter.flush();
    await waitForRequests(collector, 6);

    const officialTraces = officialSpanBody(findRequest(collector.requests.slice(0, 3), '/v1/traces'));
    const adapterTraces = officialSpanBody(findRequest(collector.requests.slice(3), '/v1/traces'));
    const officialSpan = asObject(asArray(officialTraces.spans)[0]);
    const adapterSpan = asObject(asArray(adapterTraces.spans)[0]);
    assert.equal(adapterSpan.name, officialSpan.name);
    assert.equal(adapterSpan.kind, officialSpan.kind);
    assert.deepEqual(attrMap(adapterSpan.attributes), attrMap(officialSpan.attributes));
    assert.deepEqual(adapterSpan.status, officialSpan.status);
    assert.equal(typeof adapterSpan.startTimeUnixNano, 'string');
    assert.equal(typeof adapterSpan.endTimeUnixNano, 'string');
    assert.equal(adapterSpan.traceId, 'a'.repeat(32));
    assert.equal(adapterSpan.spanId, 'b'.repeat(16));
    assert.equal(adapterSpan.parentSpanId, undefined);
    assert.equal(adapterTraces.resource && typeof adapterTraces.resource, officialTraces.resource && typeof officialTraces.resource);
    assert.deepEqual(adapterTraces.scope, { name: '@agentix-e/operon-otel', version: '0.1.0' });
    assert.deepEqual(Object.keys(asObject(officialTraces.scope)).sort(), ['name', 'version']);

    const officialMetrics = officialMetricBody(findRequest(collector.requests.slice(0, 3), '/v1/metrics'));
    const adapterMetrics = officialMetricBody(findRequest(collector.requests.slice(3), '/v1/metrics'));
    const officialCounter = asObject(asArray(officialMetrics.metrics)
      .find((metric) => asObject(metric).name === 'operon.llm.requests'));
    const adapterCounter = asObject(asArray(adapterMetrics.metrics)
      .find((metric) => asObject(metric).name === 'operon.llm.requests'));
    assert.equal(adapterCounter.unit, officialCounter.unit);
    const officialSum = asObject(officialCounter.sum);
    const adapterSum = asObject(adapterCounter.sum);
    assert.equal(adapterSum.aggregationTemporality, officialSum.aggregationTemporality);
    assert.equal(adapterSum.isMonotonic, officialSum.isMonotonic);
    const officialPoint = asObject(asArray(officialSum.dataPoints)[0]);
    const adapterPoint = asObject(asArray(adapterSum.dataPoints)[0]);
    assert.deepEqual(attrMap(adapterPoint.attributes), attrMap(officialPoint.attributes));
    assert.equal(
      numericField(adapterPoint.asInt ?? adapterPoint.asDouble),
      numericField(officialPoint.asInt ?? officialPoint.asDouble),
    );

    const officialHistogram = asObject(asArray(officialMetrics.metrics)
      .find((metric) => asObject(metric).name === 'gen_ai.client.operation.duration'));
    const adapterHistogram = asObject(asArray(adapterMetrics.metrics)
      .find((metric) => asObject(metric).name === 'gen_ai.client.operation.duration'));
    const officialHistogramData = asObject(officialHistogram.histogram);
    const adapterHistogramData = asObject(adapterHistogram.histogram);
    assert.equal(adapterHistogram.unit, officialHistogram.unit);
    assert.equal(adapterHistogramData.aggregationTemporality, officialHistogramData.aggregationTemporality);
    const officialHistogramPoint = asObject(asArray(officialHistogramData.dataPoints)[0]);
    const adapterHistogramPoint = asObject(asArray(adapterHistogramData.dataPoints)[0]);
    assert.deepEqual(attrMap(adapterHistogramPoint.attributes), attrMap(officialHistogramPoint.attributes));
    assert.equal(numericField(adapterHistogramPoint.count), numericField(officialHistogramPoint.count));
    assert.equal(adapterHistogramPoint.sum, officialHistogramPoint.sum);
    assert.deepEqual(
      asArray(adapterHistogramPoint.bucketCounts).map(numericField),
      asArray(officialHistogramPoint.bucketCounts).map(numericField),
    );
    assert.deepEqual(adapterHistogramPoint.explicitBounds, officialHistogramPoint.explicitBounds);
    assert.equal(asArray(adapterHistogramPoint.bucketCounts).length, 16);

    const officialLogs = officialLogBody(findRequest(collector.requests.slice(0, 3), '/v1/logs'));
    const adapterLogs = officialLogBody(findRequest(collector.requests.slice(3), '/v1/logs'));
    const officialLog = asObject(asArray(officialLogs.logs)[0]);
    const adapterLog = asObject(asArray(adapterLogs.logs)[0]);
    assert.equal(adapterLog.severityNumber, officialLog.severityNumber);
    assert.equal(adapterLog.severityText, officialLog.severityText);
    assert.deepEqual(adapterLog.body, officialLog.body);
    assert.deepEqual(attrMap(adapterLog.attributes), attrMap(officialLog.attributes));
    assert.equal(typeof adapterLog.timeUnixNano, 'string');
  } finally {
    await collector.close();
  }
});

test('the package tree works without @opentelemetry installed and the SDK entry fails closed', async () => {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)), '..', '..');
  const temp = mkdtempSync(join(tmpdir(), 'operon-otel-isolated-'));
  try {
    for (const [name, source] of [['operon-otel', 'packages/otel'], ['operon-specs', 'packages/specs']] as const) {
      const target = join(temp, 'node_modules', '@agentix-e', name);
      cpSync(join(root, source, 'dist'), join(target, 'dist'), { recursive: true });
      cpSync(join(root, source, 'package.json'), join(target, 'package.json'));
    }
    const main = await import(pathToFileURL(join(temp, 'node_modules/@agentix-e/operon-otel/dist/index.js')).href) as {
      parseTraceparent(header: string): { ok: boolean };
      createOtlpHttpExporter(options: Record<string, unknown>): { contract: string };
    };
    assert.equal(main.parseTraceparent(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`).ok, true);
    const exporter = main.createOtlpHttpExporter({
      url: 'http://127.0.0.1:9', serviceName: 'isolated', serviceVersion: '0.0.1', flushIntervalMs: 0,
    });
    assert.equal(exporter.contract, 'operon.telemetry.port/1');

    const sdk = await import(pathToFileURL(join(temp, 'node_modules/@agentix-e/operon-otel/dist/sdk.js')).href) as {
      loadOtelApi(): Promise<unknown>;
      createOtelSdkTelemetryPort(options: Record<string, unknown>): Promise<unknown>;
      OtelSdkMissingError: new (...args: never[]) => Error & { code: string };
    };
    await assert.rejects(
      () => sdk.loadOtelApi(),
      (error: unknown) => error instanceof sdk.OtelSdkMissingError && error.code === 'E_OTEL_SDK_MISSING',
    );
    await assert.rejects(
      () => sdk.createOtelSdkTelemetryPort({
        tracerProvider: { getTracer: () => ({ startSpan: () => { throw new Error('unused'); } }) },
        meterProvider: { getMeter: () => ({ createCounter: () => ({}), createHistogram: () => ({}) }) },
      }),
      (error: unknown) => error instanceof sdk.OtelSdkMissingError && error.code === 'E_OTEL_SDK_MISSING',
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
