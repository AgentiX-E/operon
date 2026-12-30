// OTLP/HTTP JSON projections for internal telemetry records.
//
// Field names follow the OTLP JSON mapping: identifiers are lowercase hex,
// timestamps are decimal strings of Unix nanoseconds and attribute values are
// typed AnyValue objects. Nothing here imports an OpenTelemetry package.

import type {
  TelemetryAttributes, TelemetryLog, TelemetryLogLevel, TelemetryScalar, TelemetrySpan,
} from '@agentix-e/operon-specs';

export type OtlpAnyValue =
  | { readonly stringValue: string }
  | { readonly boolValue: boolean }
  | { readonly intValue: string }
  | { readonly doubleValue: number };

export interface OtlpKeyValue {
  readonly key: string;
  readonly value: OtlpAnyValue;
}

export interface OtlpSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes?: readonly OtlpKeyValue[];
  readonly status: { readonly code: number; readonly message?: string };
}

export interface OtlpLogRecord {
  readonly timeUnixNano: string;
  readonly severityNumber: number;
  readonly severityText: string;
  readonly body: { readonly stringValue: string };
  readonly attributes?: readonly OtlpKeyValue[];
  readonly traceId?: string;
  readonly spanId?: string;
}

export interface OtlpNumberDataPoint {
  readonly attributes: readonly OtlpKeyValue[];
  readonly startTimeUnixNano: string;
  readonly timeUnixNano: string;
  readonly asInt?: string;
  readonly asDouble?: number;
}

export interface OtlpHistogramDataPoint {
  readonly attributes: readonly OtlpKeyValue[];
  readonly startTimeUnixNano: string;
  readonly timeUnixNano: string;
  readonly count: string;
  readonly sum: number;
  readonly bucketCounts: readonly string[];
  readonly explicitBounds: readonly number[];
}

export interface OtlpSumMetric {
  readonly name: string;
  readonly unit: string;
  readonly sum: {
    readonly dataPoints: readonly OtlpNumberDataPoint[];
    readonly aggregationTemporality: 2;
    readonly isMonotonic: true;
  };
}

export interface OtlpHistogramMetric {
  readonly name: string;
  readonly unit: string;
  readonly histogram: {
    readonly dataPoints: readonly OtlpHistogramDataPoint[];
    readonly aggregationTemporality: 2;
  };
}

export type OtlpMetric = OtlpSumMetric | OtlpHistogramMetric;

export interface CounterSeries {
  readonly name: string;
  readonly unit: string;
  readonly attributes: TelemetryAttributes;
  readonly startEpochMs: number;
  value: number;
}

export interface HistogramSeries {
  readonly name: string;
  readonly unit: string;
  readonly attributes: TelemetryAttributes;
  readonly startEpochMs: number;
  count: number;
  sum: number;
  readonly bucketCounts: number[];
}

/** The OpenTelemetry JS default histogram boundaries. */
export const OTEL_HISTOGRAM_BOUNDS: readonly number[] = Object.freeze([
  0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000,
]);

const SPAN_KIND_CODE: Readonly<Record<string, number>> = Object.freeze({
  internal: 1,
  server: 2,
  client: 3,
});

const LOG_SEVERITY: Readonly<Record<TelemetryLogLevel, readonly [number, string]>> = Object.freeze({
  debug: [5, 'DEBUG'],
  info: [9, 'INFO'],
  warn: [13, 'WARN'],
  error: [17, 'ERROR'],
});

export function encodeOtlpValue(value: TelemetryScalar): OtlpAnyValue {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  if (Number.isSafeInteger(value)) return { intValue: String(value) };
  return { doubleValue: value };
}

export function encodeOtlpAttributes(attributes: TelemetryAttributes): readonly OtlpKeyValue[] {
  return Object.freeze(Object.keys(attributes).sort().map((key) => ({
    key,
    value: encodeOtlpValue(attributes[key] as TelemetryScalar),
  })));
}

/** Absolute epoch milliseconds to a Unix nanosecond decimal string. */
export function toUnixNano(epochMs: number): string {
  return (BigInt(Math.trunc(epochMs)) * 1_000_000n).toString();
}

/** End timestamp for a span: start epoch plus a monotonic duration. */
export function spanEndUnixNano(startEpochMs: number, durationMs: number): string {
  return (BigInt(startEpochMs) * 1_000_000n + BigInt(Math.round(durationMs * 1_000_000))).toString();
}

export function spanKindCode(spanKind: TelemetrySpan['spanKind']): number {
  return SPAN_KIND_CODE[spanKind] as number;
}

export function spanToOtlp(span: TelemetrySpan): OtlpSpan {
  const status: { readonly code: number; readonly message?: string } = span.status === 'ok'
    ? { code: 1 }
    : (span.errorCode !== undefined
      ? { code: 2, message: span.errorCode }
      : { code: 2 });
  return Object.freeze({
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId === null ? {} : { parentSpanId: span.parentSpanId }),
    name: span.name,
    kind: spanKindCode(span.spanKind),
    startTimeUnixNano: toUnixNano(span.startEpochMs),
    endTimeUnixNano: spanEndUnixNano(span.startEpochMs, span.durationMs),
    ...(span.attributes === undefined ? {} : { attributes: encodeOtlpAttributes(span.attributes) }),
    status: Object.freeze(status),
  });
}

export function logSeverity(level: TelemetryLogLevel): readonly [number, string] {
  return LOG_SEVERITY[level];
}

export function logToOtlp(log: TelemetryLog): OtlpLogRecord {
  const [severityNumber, severityText] = logSeverity(log.level);
  return Object.freeze({
    timeUnixNano: toUnixNano(log.epochMs),
    severityNumber,
    severityText,
    body: Object.freeze({ stringValue: log.body }),
    ...(log.attributes === undefined ? {} : { attributes: encodeOtlpAttributes(log.attributes) }),
    ...(log.traceId === undefined ? {} : { traceId: log.traceId }),
    ...(log.spanId === undefined ? {} : { spanId: log.spanId }),
  });
}

export function histogramBucketIndex(value: number): number {
  for (let index = 0; index < OTEL_HISTOGRAM_BOUNDS.length; index += 1) {
    if (value <= (OTEL_HISTOGRAM_BOUNDS[index] as number)) return index;
  }
  return OTEL_HISTOGRAM_BOUNDS.length;
}

function counterDataPoint(series: CounterSeries, timeUnixNano: string): OtlpNumberDataPoint {
  return Object.freeze({
    attributes: encodeOtlpAttributes(series.attributes),
    startTimeUnixNano: toUnixNano(series.startEpochMs),
    timeUnixNano,
    ...(Number.isSafeInteger(series.value) ? { asInt: String(series.value) } : { asDouble: series.value }),
  });
}

// OTLP carries every dimension tuple of one metric name as data points of a
// single Metric message, so callers group series by name before encoding.
export function encodeCounterMetric(seriesList: readonly CounterSeries[], timeUnixNano: string): OtlpSumMetric {
  const first = seriesList[0];
  if (first === undefined) throw new TypeError('encodeCounterMetric requires at least one series');
  return Object.freeze({
    name: first.name,
    unit: first.unit,
    sum: Object.freeze({
      dataPoints: Object.freeze(seriesList.map((series) => counterDataPoint(series, timeUnixNano))),
      aggregationTemporality: 2 as const,
      isMonotonic: true as const,
    }),
  });
}

export function encodeCounterSeries(series: CounterSeries, timeUnixNano: string): OtlpSumMetric {
  return encodeCounterMetric([series], timeUnixNano);
}

function histogramDataPoint(series: HistogramSeries, timeUnixNano: string): OtlpHistogramDataPoint {
  return Object.freeze({
    attributes: encodeOtlpAttributes(series.attributes),
    startTimeUnixNano: toUnixNano(series.startEpochMs),
    timeUnixNano,
    count: String(series.count),
    sum: series.sum,
    bucketCounts: Object.freeze(series.bucketCounts.map((count) => String(count))),
    explicitBounds: OTEL_HISTOGRAM_BOUNDS,
  });
}

export function encodeHistogramMetric(
  seriesList: readonly HistogramSeries[], timeUnixNano: string,
): OtlpHistogramMetric {
  const first = seriesList[0];
  if (first === undefined) throw new TypeError('encodeHistogramMetric requires at least one series');
  return Object.freeze({
    name: first.name,
    unit: first.unit,
    histogram: Object.freeze({
      dataPoints: Object.freeze(seriesList.map((series) => histogramDataPoint(series, timeUnixNano))),
      aggregationTemporality: 2 as const,
    }),
  });
}

export function encodeHistogramSeries(series: HistogramSeries, timeUnixNano: string): OtlpHistogramMetric {
  return encodeHistogramMetric([series], timeUnixNano);
}
