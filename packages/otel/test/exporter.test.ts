import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOtlpHttpExporter } from '../dist/index.js';
import { startCollector, waitForRequests } from './collector.ts';
import type { CollectedRequest, LocalCollector } from './collector.ts';

const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);

interface OtlpAttr {
  readonly key: string;
  readonly value: Record<string, unknown>;
}

interface OtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes?: OtlpAttr[];
  readonly status: { code: number; message?: string };
}

interface OtlpLog {
  readonly timeUnixNano: string;
  readonly severityNumber: number;
  readonly severityText: string;
  readonly body: { stringValue: string };
  readonly attributes?: OtlpAttr[];
  readonly traceId?: string;
  readonly spanId?: string;
}

interface OtlpMetric {
  readonly name: string;
  readonly unit: string;
  readonly sum?: {
    readonly aggregationTemporality: number;
    readonly isMonotonic: boolean;
    readonly dataPoints: Array<Record<string, unknown>>;
  };
  readonly histogram?: {
    readonly aggregationTemporality: number;
    readonly dataPoints: Array<Record<string, unknown>>;
  };
}

function decodeAttrs(attrs: readonly OtlpAttr[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const attr of attrs ?? []) {
    const value = attr.value;
    if (typeof value.stringValue === 'string') out[attr.key] = value.stringValue;
    else if (typeof value.intValue === 'string') out[attr.key] = Number(value.intValue);
    else if (typeof value.doubleValue === 'number') out[attr.key] = value.doubleValue;
    else out[attr.key] = value.boolValue;
  }
  return out;
}

function traceBody(request: CollectedRequest): { spans: OtlpSpan[]; resource: Record<string, unknown>; scope: Record<string, unknown> } {
  const body = request.body as {
    resourceSpans: Array<{
      resource: { attributes: OtlpAttr[] };
      scopeSpans: Array<{ scope: Record<string, unknown>; spans: OtlpSpan[] }>;
    }>;
  };
  const first = body.resourceSpans[0];
  assert.ok(first);
  const scopeSpans = first.scopeSpans[0];
  assert.ok(scopeSpans);
  return { spans: scopeSpans.spans, resource: decodeAttrs(first.resource.attributes), scope: scopeSpans.scope };
}

function logBody(request: CollectedRequest): { records: OtlpLog[] } {
  const body = request.body as {
    resourceLogs: Array<{ scopeLogs: Array<{ logRecords: OtlpLog[] }> }>;
  };
  const scopeLogs = body.resourceLogs[0]?.scopeLogs[0];
  assert.ok(scopeLogs);
  return { records: scopeLogs.logRecords };
}

function metricBody(request: CollectedRequest): { metrics: OtlpMetric[] } {
  const body = request.body as {
    resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: OtlpMetric[] }> }>;
  };
  const scopeMetrics = body.resourceMetrics[0]?.scopeMetrics[0];
  assert.ok(scopeMetrics);
  return { metrics: scopeMetrics.metrics };
}

interface TestSpan {
  kind: 'span';
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  spanKind: 'internal' | 'server' | 'client';
  startEpochMs: number;
  durationMs: number;
  traceStartEpochMs?: number;
  status: 'ok' | 'error';
  errorCode?: string;
  attributes?: Record<string, string | number | boolean>;
}

function span(overrides: Partial<TestSpan> = {}): TestSpan {
  return {
    kind: 'span', traceId: TRACE, spanId: SPAN, parentSpanId: null,
    name: 'operon.agent.step', spanKind: 'internal',
    startEpochMs: 1_700_000_000_000, durationMs: 12.5, status: 'ok', ...overrides,
  };
}

function options(url: string, overrides: Record<string, unknown> = {}): Parameters<typeof createOtlpHttpExporter>[0] {
  return {
    url, serviceName: 'operon-test', serviceVersion: '0.1.0', flushIntervalMs: 0, retryDelayMs: 0,
    ...overrides,
  } as Parameters<typeof createOtlpHttpExporter>[0];
}

function requestsFor(collector: LocalCollector, path: string): CollectedRequest[] {
  return collector.requests.filter((request) => request.url === path);
}

test('exporter options are validated instead of failing later', () => {
  assert.throws(() => createOtlpHttpExporter(null as never), /options must be an object/);
  assert.throws(() => createOtlpHttpExporter(options('')), /url must be a non-empty string/);
  assert.throws(() => createOtlpHttpExporter(options(3 as never)), /url must be a non-empty string/);
  assert.throws(() => createOtlpHttpExporter(options('not a url')), /url must be an absolute URL/);
  assert.throws(() => createOtlpHttpExporter(options('ftp://example.test')), /http or https/);
  assert.throws(() => createOtlpHttpExporter(options('http://example.test', { headers: [] })), /headers must be an object/);
  assert.throws(() => createOtlpHttpExporter(options('http://example.test', { headers: { 'bad name': 'x' } })),
    /invalid header name/);
  assert.throws(() => createOtlpHttpExporter(options('http://example.test', { headers: { x: 3 } })),
    /invalid header value/);
  assert.throws(() => createOtlpHttpExporter(options('http://example.test', { headers: { x: '' } })),
    /invalid header value/);
  assert.throws(() => createOtlpHttpExporter(options('http://example.test', { headers: { x: 'a\nb' } })),
    /invalid header value/);
  assert.throws(() => createOtlpHttpExporter(options('http://example.test', { flushIntervalMs: -1 })),
    /flushIntervalMs must be an integer/);
  assert.throws(() => createOtlpHttpExporter(options('http://example.test', { maxBatchRecords: 0 })),
    /maxBatchRecords must be an integer/);
  assert.throws(() => createOtlpHttpExporter(options('http://example.test', { timeoutMs: 'x' })),
    /timeoutMs must be an integer/);
  assert.throws(() => createOtlpHttpExporter(options('http://example.test', { maxAttempts: 11 })),
    /maxAttempts must be an integer/);
  assert.throws(() => createOtlpHttpExporter(options('http://example.test', { retryDelayMs: -1 })),
    /retryDelayMs must be an integer/);
  assert.throws(() => createOtlpHttpExporter(options('http://example.test', { serviceName: '' })),
    /serviceName must be a non-empty string/);
});

test('spans, logs and metrics are encoded and exported with redaction and stats', async () => {
  const collector = await startCollector();
  try {
    const exporter = createOtlpHttpExporter(options(collector.url, {
      hostTags: { region: 'eu-west' }, headers: { 'x-fake': 'header' }, maxBatchRecords: 100,
    }));
    assert.equal(exporter.contract, 'operon.telemetry.port/1');
    exporter.emit([
      span(),
      span({ spanId: 'c'.repeat(16), parentSpanId: SPAN, spanKind: 'client', status: 'error',
        errorCode: 'E_TOOL_FAILED', attributes: { 'operon.outcome': 'error' } }),
      span({ spanId: 'd'.repeat(16), attributes: { authorization: 'plain' } }),
      { kind: 'log', epochMs: 1_700_000_000_000, level: 'warn', body: 'validation failed' },
      { kind: 'log', epochMs: 1_700_000_000_000, level: 'info', body: 'hook error', traceId: TRACE, spanId: SPAN,
        attributes: { 'operon.hook.node': 'agent.step.before' } },
      { kind: 'log', epochMs: 1_700_000_000_000, level: 'info', body: 'hook error', attributes: { token: 'x' } },
      { kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1, unit: '{request}',
        attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok' } },
      { kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1, unit: '{request}',
        attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok' } },
      { kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1.5, unit: '{request}',
        attributes: { 'operon.purpose': 'judge', 'operon.outcome': 'error' } },
      { kind: 'metric', name: 'gen_ai.client.operation.duration', type: 'histogram', value: 0.25, unit: 's',
        attributes: { 'gen_ai.provider.name': 'deepseek', 'gen_ai.request.model': 'deepseek-chat', 'operon.purpose': 'chat' } },
      { kind: 'other' } as never,
    ]);
    await exporter.flush();
    const trace = requestsFor(collector, '/v1/traces');
    assert.equal(trace.length, 1);
    const traceRequest = trace[0];
    assert.ok(traceRequest);
    assert.equal(traceRequest.headers['x-fake'], 'header');
    assert.equal((traceRequest.headers['content-type'] ?? '').toString().includes('application/json'), true);
    const decoded = traceBody(traceRequest);
    assert.deepEqual(decoded.resource, {
      'service.name': 'operon-test',
      'service.version': '0.1.0',
      'operon.otel.adapter': 'operon.otel.adapter/1',
      'operon.host.region': 'eu-west',
    });
    assert.deepEqual(decoded.scope, { name: '@agentix-e/operon-otel', version: '0.1.0' });
    assert.equal(decoded.spans.length, 3);
    assert.equal(decoded.spans[0]?.kind, 1);
    assert.equal(decoded.spans[0]?.status.code, 1);
    assert.equal(decoded.spans[1]?.kind, 3);
    assert.equal(decoded.spans[1]?.parentSpanId, SPAN);
    assert.deepEqual(decoded.spans[1]?.status, { code: 2, message: 'E_TOOL_FAILED' });
    assert.deepEqual(decodeAttrs(decoded.spans[1]?.attributes), { 'operon.outcome': 'error' });
    assert.deepEqual(decodeAttrs(decoded.spans[2]?.attributes), { authorization: '<redacted>' });
    assert.equal(decoded.spans[0]?.startTimeUnixNano, '1700000000000000000');
    assert.equal(decoded.spans[0]?.endTimeUnixNano, '1700000000012500000');

    const logRequests = requestsFor(collector, '/v1/logs');
    assert.equal(logRequests.length, 1);
    const logRequest = logRequests[0];
    assert.ok(logRequest);
    const logs = logBody(logRequest).records;
    assert.equal(logs.length, 3);
    assert.equal(logs[0]?.severityNumber, 13);
    assert.equal(logs[0]?.severityText, 'WARN');
    assert.equal(logs[0]?.body.stringValue, 'validation failed');
    assert.equal(logs[1]?.traceId, TRACE);
    assert.equal(logs[1]?.spanId, SPAN);
    assert.deepEqual(decodeAttrs(logs[1]?.attributes), { 'operon.hook.node': 'agent.step.before' });
    assert.deepEqual(decodeAttrs(logs[2]?.attributes), { token: '<redacted>' });

    const metricRequests = requestsFor(collector, '/v1/metrics');
    assert.equal(metricRequests.length, 1);
    const metricRequest = metricRequests[0];
    assert.ok(metricRequest);
    const metrics = metricBody(metricRequest).metrics;
    const requestsMetric = metrics.find((metric) => metric.name === 'operon.llm.requests');
    assert.ok(requestsMetric?.sum);
    assert.equal(requestsMetric.sum.aggregationTemporality, 2);
    assert.equal(requestsMetric.sum.isMonotonic, true);
    assert.equal(requestsMetric.sum.dataPoints.length, 2);
    const chatPoint = requestsMetric.sum.dataPoints.find(
      (point) => decodeAttrs(point.attributes as OtlpAttr[] | undefined)['operon.purpose'] === 'chat',
    );
    assert.equal(chatPoint?.asInt, '2');
    const judgePoint = requestsMetric.sum.dataPoints.find(
      (point) => decodeAttrs(point.attributes as OtlpAttr[] | undefined)['operon.purpose'] === 'judge',
    );
    assert.equal(judgePoint?.asDouble, 1.5);
    const durationMetric = metrics.find((metric) => metric.name === 'gen_ai.client.operation.duration');
    assert.ok(durationMetric?.histogram);
    const durationPoint = durationMetric.histogram.dataPoints[0];
    assert.equal(durationPoint?.count, '1');
    assert.equal(durationPoint?.sum, 0.25);
    assert.equal((durationPoint?.bucketCounts as string[])[1], '1');
    assert.equal((durationPoint?.explicitBounds as number[]).length, 15);
    const droppedMetric = metrics.find((metric) => metric.name === 'operon.telemetry.dropped');
    assert.ok(droppedMetric?.sum);
    const droppedReasons = droppedMetric.sum.dataPoints.map((point) => [
      decodeAttrs(point.attributes as OtlpAttr[] | undefined)['operon.reason'],
      point.asInt,
    ]);
    assert.deepEqual(droppedReasons.sort(), [['invalid', '1'], ['redacted', '2']]);

    const stats = exporter.stats();
    assert.equal(stats.emitted, 10);
    assert.equal(stats.droppedInvalid, 1);
    assert.equal(stats.droppedRedacted, 2);
    assert.equal(stats.droppedCardinality, 0);
    assert.equal(stats.droppedExport, 0);
    assert.equal(stats.exported, 10);
    assert.equal(Object.isFrozen(stats), true);

    // An empty flush performs no request; emit-while-stopped is a no-op.
    await exporter.flush();
    assert.equal(collector.requests.length, 3);
    await exporter.shutdown();
    await exporter.shutdown();
    exporter.emit([span()]);
    exporter.emit(null as never);
    assert.equal(exporter.stats().emitted, 10);
  } finally {
    await collector.close();
  }
});

test('flush sends only the payload kinds that have pending work', async () => {
  const collector = await startCollector();
  try {
    const spanOnly = createOtlpHttpExporter(options(collector.url));
    spanOnly.emit([span()]);
    await spanOnly.flush();
    assert.deepEqual(collector.requests.map((request) => request.url), ['/v1/traces']);

    const logOnly = createOtlpHttpExporter(options(collector.url));
    logOnly.emit([{ kind: 'log', epochMs: 1_700_000_000_000, level: 'debug', body: 'debug message' }]);
    await logOnly.flush();
    assert.deepEqual(collector.requests.map((request) => request.url).slice(1), ['/v1/logs']);

    const metricOnly = createOtlpHttpExporter(options(collector.url));
    metricOnly.emit([{
      kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1,
      attributes: { 'operon.purpose': 'chat', 'operon.outcome': 'ok' },
    }]);
    await metricOnly.flush();
    assert.deepEqual(collector.requests.map((request) => request.url).slice(2), ['/v1/metrics']);

    const empty = createOtlpHttpExporter(options(collector.url));
    await empty.flush();
    assert.equal(collector.requests.length, 3);
  } finally {
    await collector.close();
  }
});

test('metric series cardinality is capped per metric and drops are exported', async () => {
  const collector = await startCollector();
  try {
    const exporter = createOtlpHttpExporter(options(collector.url));
    for (let index = 0; index < 257; index += 1) {
      exporter.emit([{
        kind: 'metric', name: 'operon.llm.requests', type: 'counter', value: 1,
        attributes: { 'operon.purpose': `p${index}`, 'operon.outcome': 'ok' },
      }]);
    }
    for (let index = 0; index < 257; index += 1) {
      exporter.emit([{
        kind: 'metric', name: 'operon.workflow.nodes', type: 'histogram', value: 1,
        attributes: { 'operon.workflow.outcome': 'ok', 'operon.host.k': `v${index}` },
      }]);
    }
    await exporter.flush();
    assert.equal(exporter.stats().droppedCardinality, 2);
    assert.equal(exporter.stats().exported, 512);
    const metricRequest = requestsFor(collector, '/v1/metrics')[0];
    assert.ok(metricRequest);
    const metrics = metricBody(metricRequest).metrics;
    const dropped = metrics.find((metric) => metric.name === 'operon.telemetry.dropped');
    assert.ok(dropped?.sum);
    assert.equal(dropped.sum.dataPoints.length, 1);
    assert.equal(dropped.sum.dataPoints[0]?.asInt, '2');
    assert.deepEqual(decodeAttrs(dropped.sum.dataPoints[0]?.attributes as OtlpAttr[] | undefined),
      { 'operon.reason': 'cardinality' });
  } finally {
    await collector.close();
  }
});

test('export failures are counted, retried when retryable and surfaced as dropped metrics', async () => {
  let attempts = 0;
  const flaky = await startCollector(() => {
    attempts += 1;
    return attempts < 3 ? { status: 503 } : { status: 200 };
  });
  try {
    const exporter = createOtlpHttpExporter(options(flaky.url, { maxAttempts: 3 }));
    exporter.emit([span()]);
    await exporter.flush();
    assert.equal(attempts, 3);
    assert.equal(exporter.stats().exported, 1);
    assert.equal(exporter.stats().droppedExport, 0);
  } finally {
    await flaky.close();
  }

  const rejecting = await startCollector(() => ({ status: 400 }));
  try {
    const exporter = createOtlpHttpExporter(options(rejecting.url, { maxAttempts: 3 }));
    exporter.emit([span()]);
    await exporter.flush();
    assert.equal(rejecting.requests.length, 1);
    assert.equal(exporter.stats().droppedExport, 1);
    assert.equal(exporter.stats().exported, 0);
    // The export drop is reported on the next flush through the dropped metric.
    await exporter.flush();
    const metricRequest = requestsFor(rejecting, '/v1/metrics')[0];
    assert.ok(metricRequest);
    const metrics = metricBody(metricRequest).metrics;
    assert.equal(metrics[0]?.name, 'operon.telemetry.dropped');
    assert.deepEqual(decodeAttrs(metrics[0]?.sum?.dataPoints[0]?.attributes as OtlpAttr[] | undefined),
      { 'operon.reason': 'export' });
    // A second invalid record accumulates on the same drop series.
    exporter.emit([{ kind: 'nope' }] as never);
    await exporter.flush();
    exporter.emit([{ kind: 'nope' }] as never);
    await exporter.flush();
    const lastMetric = requestsFor(rejecting, '/v1/metrics').at(-1);
    assert.ok(lastMetric);
    const series = metricBody(lastMetric).metrics
      .flatMap((metric) => metric.sum?.dataPoints ?? [])
      .find((point) => decodeAttrs(point.attributes as OtlpAttr[] | undefined)['operon.reason'] === 'invalid');
    assert.equal(series?.asInt, '2');
  } finally {
    await rejecting.close();
  }
});

test('network errors retry up to the attempt limit and timeouts abort the request', async () => {
  const temp = http.createServer(() => {});
  await new Promise<void>((resolve) => temp.listen(0, '127.0.0.1', resolve));
  const closedPort = (temp.address() as AddressInfo).port;
  await new Promise<void>((resolve) => temp.close(() => resolve()));
  const deadUrl = `http://127.0.0.1:${closedPort}`;

  const retrying = createOtlpHttpExporter(options(deadUrl, { maxAttempts: 2 }));
  retrying.emit([span()]);
  await retrying.flush();
  assert.equal(retrying.stats().droppedExport, 1);

  const single = createOtlpHttpExporter(options(deadUrl, { maxAttempts: 1 }));
  single.emit([span()]);
  await single.flush();
  assert.equal(single.stats().droppedExport, 1);

  const silent = http.createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const silentPort = (silent.address() as AddressInfo).port;
  try {
    const timingOut = createOtlpHttpExporter(options(`http://127.0.0.1:${silentPort}`, {
      maxAttempts: 1, timeoutMs: 25,
    }));
    timingOut.emit([span()]);
    const started = Date.now();
    await timingOut.flush();
    assert.equal(Date.now() - started < 1000, true);
    assert.equal(timingOut.stats().droppedExport, 1);
  } finally {
    silent.closeAllConnections();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  }
});

test('batch thresholds and the flush interval schedule flushes without being awaited', async () => {
  const collector = await startCollector();
  try {
    const batch = createOtlpHttpExporter(options(collector.url, { maxBatchRecords: 2, maxAttempts: 1 }));
    batch.emit([span()]);
    assert.equal(collector.requests.length, 0);
    batch.emit([span({ spanId: 'c'.repeat(16) })]);
    await waitForRequests(collector, 1);
    assert.equal(collector.requests[0]?.url, '/v1/traces');
    await batch.shutdown();

    const interval = createOtlpHttpExporter(options(collector.url, { flushIntervalMs: 10, maxAttempts: 1 }));
    interval.emit([{ kind: 'log', epochMs: 1_700_000_000_000, level: 'info', body: 'interval tick' }]);
    await waitForRequests(collector, 2);
    assert.equal(collector.requests[1]?.url, '/v1/logs');
    await interval.shutdown();
    assert.equal(interval.stats().emitted, 1);
  } finally {
    await collector.close();
  }
});
