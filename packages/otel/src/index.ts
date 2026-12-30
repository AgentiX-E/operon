// @agentix-e/operon-otel -- zero-dependency OpenTelemetry adapter surface.
//
// The main entry imports no telemetry SDK and no Node built-in: it encodes
// internal telemetry records as OTLP/HTTP JSON and exports them with `fetch`.
// The optional SDK bridge lives in the `./sdk` subpath.

export { parseTraceparent, formatTraceparent } from './traceparent.js';
export type { ParsedTraceparent, TraceparentResult, TraceparentIds } from './traceparent.js';
export {
  OTEL_ADAPTER_SCHEMA, OTEL_ADAPTER_VERSION, OTEL_SCOPE_NAME, createOtelResourceAttributes,
} from './resource.js';
export type { OTelResourceInput } from './resource.js';
export { createOtlpHttpExporter } from './exporter.js';
export type { OtlpHttpExporter, OtlpHttpExporterOptions, OtlpHttpExporterStats } from './exporter.js';
export { encodeOtlpAttributes, encodeOtlpValue, histogramBucketIndex, logToOtlp, spanToOtlp, toUnixNano } from './encode.js';
export type {
  CounterSeries, HistogramSeries, OtlpAnyValue, OtlpHistogramMetric, OtlpKeyValue, OtlpLogRecord, OtlpMetric,
  OtlpNumberDataPoint, OtlpSpan, OtlpSumMetric,
} from './encode.js';
