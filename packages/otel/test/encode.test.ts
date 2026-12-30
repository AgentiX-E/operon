import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeCounterMetric, encodeCounterSeries, encodeHistogramMetric, encodeHistogramSeries, encodeOtlpAttributes,
  encodeOtlpValue, histogramBucketIndex, logSeverity,
  logToOtlp, OTEL_HISTOGRAM_BOUNDS, spanEndUnixNano, spanKindCode, spanToOtlp, toUnixNano,
} from '../dist/encode.js';

const TRACE = 'a'.repeat(32);
const SPAN = 'b'.repeat(16);

test('OTLP value and attribute encoding is typed and deterministic', () => {
  assert.deepEqual(encodeOtlpValue('text'), { stringValue: 'text' });
  assert.deepEqual(encodeOtlpValue(true), { boolValue: true });
  assert.deepEqual(encodeOtlpValue(3), { intValue: '3' });
  assert.deepEqual(encodeOtlpValue(1.5), { doubleValue: 1.5 });
  assert.deepEqual(encodeOtlpAttributes({ z: 'last', a: 1 }), [
    { key: 'a', value: { intValue: '1' } },
    { key: 'z', value: { stringValue: 'last' } },
  ]);
  assert.equal(toUnixNano(1_700_000_000_000), '1700000000000000000');
  assert.equal(spanEndUnixNano(1_700_000_000_000, 20), '1700000000020000000');
  assert.equal(spanEndUnixNano(1_700_000_000_000, 0.0000004), '1700000000000000000');
});

test('span projection carries parent, kind, status and optional attributes', () => {
  const base = {
    kind: 'span' as const, traceId: TRACE, spanId: SPAN, parentSpanId: null,
    name: 'operon.run', spanKind: 'internal' as const, startEpochMs: 1_700_000_000_000, durationMs: 20,
    status: 'ok' as const,
  };
  assert.deepEqual(spanToOtlp(base), {
    traceId: TRACE, spanId: SPAN, name: 'operon.run', kind: 1,
    startTimeUnixNano: '1700000000000000000', endTimeUnixNano: '1700000000020000000',
    status: { code: 1 },
  });
  const child = spanToOtlp({
    ...base, parentSpanId: 'c'.repeat(16), spanKind: 'client', status: 'error', errorCode: 'E_TOOL_FAILED',
    attributes: { 'operon.outcome': 'error' },
  });
  assert.equal(child.parentSpanId, 'c'.repeat(16));
  assert.equal(child.kind, 3);
  assert.deepEqual(child.status, { code: 2, message: 'E_TOOL_FAILED' });
  assert.deepEqual(child.attributes, [{ key: 'operon.outcome', value: { stringValue: 'error' } }]);
  assert.deepEqual(spanToOtlp({ ...base, spanKind: 'server', status: 'error' }).status, { code: 2 });
  assert.equal(spanKindCode('server'), 2);
});

test('log projection maps severity, body, attributes and trace correlation', () => {
  const base = {
    kind: 'log' as const, epochMs: 1_700_000_000_000, level: 'info' as const, body: 'hook error',
  };
  assert.deepEqual(logToOtlp(base), {
    timeUnixNano: '1700000000000000000', severityNumber: 9, severityText: 'INFO',
    body: { stringValue: 'hook error' },
  });
  assert.deepEqual(logToOtlp({
    ...base, level: 'error', traceId: TRACE, spanId: SPAN, attributes: { 'operon.hook.node': 'agent.step.before' },
  }), {
    timeUnixNano: '1700000000000000000', severityNumber: 17, severityText: 'ERROR',
    body: { stringValue: 'hook error' },
    attributes: [{ key: 'operon.hook.node', value: { stringValue: 'agent.step.before' } }],
    traceId: TRACE, spanId: SPAN,
  });
  assert.equal(logSeverity('debug')[0], 5);
  assert.equal(logSeverity('warn')[0], 13);
});

test('histogram buckets and series encoders follow the cumulative contract', () => {
  assert.equal(OTEL_HISTOGRAM_BOUNDS.length, 15);
  assert.equal(histogramBucketIndex(-1), 0);
  assert.equal(histogramBucketIndex(0), 0);
  assert.equal(histogramBucketIndex(0.25), 1);
  assert.equal(histogramBucketIndex(5), 1);
  assert.equal(histogramBucketIndex(10000), 14);
  assert.equal(histogramBucketIndex(10001), 15);

  const counter = encodeCounterSeries({
    name: 'operon.llm.requests', unit: '{request}', attributes: { 'operon.outcome': 'ok' },
    startEpochMs: 1_700_000_000_000, value: 2,
  }, '1700000000020000000');
  assert.deepEqual(counter, {
    name: 'operon.llm.requests', unit: '{request}',
    sum: {
      dataPoints: [{
        attributes: [{ key: 'operon.outcome', value: { stringValue: 'ok' } }],
        startTimeUnixNano: '1700000000000000000', timeUnixNano: '1700000000020000000', asInt: '2',
      }],
      aggregationTemporality: 2, isMonotonic: true,
    },
  });
  const fractional = encodeCounterSeries({
    name: 'operon.llm.requests', unit: '{request}', attributes: { 'operon.outcome': 'ok' },
    startEpochMs: 1_700_000_000_000, value: 1.5,
  }, '1700000000020000000');
  assert.equal(fractional.sum.dataPoints[0]?.asDouble, 1.5);

  const bucketCounts = new Array<number>(OTEL_HISTOGRAM_BOUNDS.length + 1).fill(0);
  bucketCounts[1] = 2;
  const histogram = encodeHistogramSeries({
    name: 'gen_ai.client.operation.duration', unit: 's',
    attributes: { 'operon.purpose': 'chat' }, startEpochMs: 1_700_000_000_000,
    count: 2, sum: 0.5, bucketCounts,
  }, '1700000000020000000');
  assert.equal(histogram.histogram.aggregationTemporality, 2);
  const point = histogram.histogram.dataPoints[0];
  assert.equal(point?.count, '2');
  assert.equal(point?.sum, 0.5);
  assert.equal(point?.bucketCounts[1], '2');
  assert.equal(point?.bucketCounts.length, 16);
  assert.deepEqual(point?.explicitBounds, OTEL_HISTOGRAM_BOUNDS);

  const grouped = encodeCounterMetric([
    { name: 'operon.llm.requests', unit: '{request}', attributes: { 'operon.outcome': 'ok' },
      startEpochMs: 1_700_000_000_000, value: 3 },
    { name: 'operon.llm.requests', unit: '{request}', attributes: { 'operon.outcome': 'error' },
      startEpochMs: 1_700_000_000_000, value: 1 },
  ], '1700000000020000000');
  assert.equal(grouped.sum.dataPoints.length, 2);
  assert.equal(grouped.sum.dataPoints[0]?.asInt, '3');
  assert.equal(grouped.sum.dataPoints[1]?.asInt, '1');
  assert.throws(() => encodeCounterMetric([], '1700000000020000000'), /at least one series/);
  const groupedHistogram = encodeHistogramMetric([{
    name: 'gen_ai.client.operation.duration', unit: 's',
    attributes: { 'operon.purpose': 'chat' }, startEpochMs: 1_700_000_000_000,
    count: 1, sum: 0.25, bucketCounts,
  }], '1700000000020000000');
  assert.equal(groupedHistogram.histogram.dataPoints.length, 1);
  assert.throws(() => encodeHistogramMetric([], '1700000000020000000'), /at least one series/);
});
