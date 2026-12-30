// Zero-dependency OTLP/HTTP JSON exporter.
//
// `emit()` validates and buffers synchronously and never throws into the
// pipeline. A flush posts up to three OTLP JSON requests (traces, metrics,
// logs) with bounded retries; failures are counted, never re-thrown. Metric
// series are aggregated cumulatively per (name, dimension tuple) and capped
// at the contract's per-metric series limit.

import {
  TELEMETRY_CONTRACT, TELEMETRY_INSTRUMENTS, TELEMETRY_LIMITS, redactTelemetryAttributes, validateTelemetryRecord,
} from '@agentix-e/operon-specs';
import type {
  TelemetryAttributes, TelemetryInstrument, TelemetryLog, TelemetryMetric, TelemetryPort,
  TelemetryRecord, TelemetrySpan,
} from '@agentix-e/operon-specs';
import { unrefIfSupported } from './call.js';
import {
  OTEL_HISTOGRAM_BOUNDS, encodeCounterMetric, encodeHistogramMetric, encodeOtlpAttributes, histogramBucketIndex,
  logToOtlp, spanToOtlp, toUnixNano,
} from './encode.js';
import type { CounterSeries, HistogramSeries, OtlpMetric } from './encode.js';
import { OTEL_ADAPTER_VERSION, OTEL_SCOPE_NAME, createOtelResourceAttributes } from './resource.js';

export interface OtlpHttpExporterOptions {
  readonly url: string;
  readonly serviceName: string;
  readonly serviceVersion: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly hostTags?: Readonly<Record<string, string>>;
  readonly flushIntervalMs?: number;
  readonly maxBatchRecords?: number;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
}

export interface OtlpHttpExporterStats {
  readonly emitted: number;
  readonly exported: number;
  readonly droppedInvalid: number;
  readonly droppedRedacted: number;
  readonly droppedCardinality: number;
  readonly droppedExport: number;
}

export interface OtlpHttpExporter extends TelemetryPort {
  readonly contract: typeof TELEMETRY_CONTRACT;
  emit(records: readonly TelemetryRecord[]): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  stats(): OtlpHttpExporterStats;
}

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const HEADER_NAME = /^[A-Za-z0-9-]+$/;

function endpointOf(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('url must be a non-empty string');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError('url must be an absolute URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError('url must use http or https');
  }
  // Trim trailing slashes with a linear scan: a trailing `/+$` regex over a
  // caller-supplied URL is quadratic on long runs of slashes.
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function headerRecord(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return Object.freeze({});
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('headers must be an object');
  }
  const record = value as Record<string, unknown>;
  const headers: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (!HEADER_NAME.test(key)) throw new TypeError(`invalid header name: ${key}`);
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 1024 || CONTROL_CHARACTER.test(entry)) {
      throw new TypeError(`invalid header value for ${key}`);
    }
    headers[key] = entry;
  }
  return Object.freeze(headers);
}

function integerOption(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`${name} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function seriesKey(name: string, attributes: TelemetryAttributes): string {
  const parts = Object.keys(attributes).sort()
    .map((key) => `${key}=${typeof attributes[key]}:${String(attributes[key])}`);
  return `${name}\u0000${parts.join('\u0001')}`;
}

interface DropSeries {
  readonly startEpochMs: number;
  value: number;
}

interface DropTotals {
  readonly totals: Map<string, DropSeries>;
  readonly pending: Map<string, number>;
}

export function createOtlpHttpExporter(options: OtlpHttpExporterOptions): OtlpHttpExporter {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('exporter options must be an object');
  }
  const url = endpointOf(options.url);
  const resourceAttributes = createOtelResourceAttributes({
    serviceName: options.serviceName,
    serviceVersion: options.serviceVersion,
    ...(options.hostTags === undefined ? {} : { hostTags: options.hostTags }),
  });
  const headers = headerRecord(options.headers);
  const flushIntervalMs = integerOption(options.flushIntervalMs, 5000, 0, 3_600_000, 'flushIntervalMs');
  const maxBatchRecords = integerOption(options.maxBatchRecords, 512, 1, 100_000, 'maxBatchRecords');
  const timeoutMs = integerOption(options.timeoutMs, 10_000, 1, 600_000, 'timeoutMs');
  const maxAttempts = integerOption(options.maxAttempts, 3, 1, 10, 'maxAttempts');
  const retryDelayMs = integerOption(options.retryDelayMs, 100, 0, 60_000, 'retryDelayMs');

  const state = {
    emitted: 0,
    exported: 0,
    droppedInvalid: 0,
    droppedRedacted: 0,
    droppedCardinality: 0,
    droppedExport: 0,
  };
  const pendingSpans: TelemetrySpan[] = [];
  const pendingLogs: TelemetryLog[] = [];
  const counters = new Map<string, CounterSeries>();
  const histograms = new Map<string, HistogramSeries>();
  const dirtyCounters = new Set<string>();
  const dirtyHistograms = new Set<string>();
  const seriesPerMetric = new Map<string, number>();
  const drops: DropTotals = { totals: new Map(), pending: new Map() };
  let dirtyCounterRecords = 0;
  let dirtyHistogramRecords = 0;
  let stopped = false;
  let chain: Promise<void> = Promise.resolve();
  let timer: unknown = null;

  function recordDrop(reason: string, count = 1): void {
    drops.pending.set(reason, (drops.pending.get(reason) ?? 0) + count);
  }

  function reserveSeries(name: string): boolean {
    const count = seriesPerMetric.get(name) ?? 0;
    if (count >= TELEMETRY_LIMITS.maxSeriesPerMetric) return false;
    seriesPerMetric.set(name, count + 1);
    return true;
  }

  function applyHistogram(series: HistogramSeries, value: number): void {
    series.count += 1;
    series.sum += value;
    const index = histogramBucketIndex(value);
    series.bucketCounts[index] = (series.bucketCounts[index] as number) + 1;
  }

  function emitMetric(record: TelemetryMetric): void {
    const spec = TELEMETRY_INSTRUMENTS[record.name] as TelemetryInstrument;
    const key = seriesKey(record.name, record.attributes);
    if (record.type === 'counter') {
      const existing = counters.get(key);
      if (existing !== undefined) {
        existing.value += record.value;
        dirtyCounters.add(key);
        dirtyCounterRecords += 1;
        return;
      }
      if (!reserveSeries(record.name)) {
        state.droppedCardinality += 1;
        recordDrop('cardinality');
        return;
      }
      counters.set(key, {
        name: record.name, unit: spec.unit, attributes: record.attributes,
        startEpochMs: Date.now(), value: record.value,
      });
      dirtyCounters.add(key);
      dirtyCounterRecords += 1;
      return;
    }
    const existing = histograms.get(key);
    if (existing !== undefined) {
      applyHistogram(existing, record.value);
      dirtyHistograms.add(key);
      dirtyHistogramRecords += 1;
      return;
    }
    if (!reserveSeries(record.name)) {
      state.droppedCardinality += 1;
      recordDrop('cardinality');
      return;
    }
    const series: HistogramSeries = {
      name: record.name, unit: spec.unit, attributes: record.attributes, startEpochMs: Date.now(),
      count: 0, sum: 0, bucketCounts: new Array<number>(OTEL_HISTOGRAM_BOUNDS.length + 1).fill(0),
    };
    applyHistogram(series, record.value);
    histograms.set(key, series);
    dirtyHistograms.add(key);
    dirtyHistogramRecords += 1;
  }

  function emit(records: readonly TelemetryRecord[]): void {
    if (stopped) return;
    if (!Array.isArray(records)) return;
    for (const record of records) {
      const validation = validateTelemetryRecord(record);
      if (!validation.ok) {
        state.droppedInvalid += 1;
        recordDrop('invalid');
        continue;
      }
      state.emitted += 1;
      if (record.kind === 'span') {
        if (record.attributes === undefined) {
          pendingSpans.push(record);
        } else {
          const redaction = redactTelemetryAttributes(record.attributes);
          if (redaction.redacted > 0) {
            state.droppedRedacted += 1;
            recordDrop('redacted');
            pendingSpans.push({ ...record, attributes: redaction.attributes });
          } else {
            pendingSpans.push(record);
          }
        }
      } else if (record.kind === 'log') {
        if (record.attributes === undefined) {
          pendingLogs.push(record);
        } else {
          const redaction = redactTelemetryAttributes(record.attributes);
          if (redaction.redacted > 0) {
            state.droppedRedacted += 1;
            recordDrop('redacted');
            pendingLogs.push({ ...record, attributes: redaction.attributes });
          } else {
            pendingLogs.push(record);
          }
        }
      } else {
        emitMetric(record);
      }
      if (pendingSpans.length + pendingLogs.length >= maxBatchRecords) void flush();
    }
  }

  function delay(ms: number): Promise<void> {
    // Retry delays are awaited by flush(): the timer must keep the event loop
    // alive, unlike the periodic flush timer below.
    return new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  async function send(path: string, payload: unknown): Promise<boolean> {
    let attempt = 1;
    for (;;) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      unrefIfSupported(timeout);
      let retry: boolean;
      try {
        const response = await fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (response.ok) return true;
        retry = retryableStatus(response.status) && attempt < maxAttempts;
      } catch {
        retry = attempt < maxAttempts;
      } finally {
        clearTimeout(timeout);
      }
      if (!retry) return false;
      attempt += 1;
      await delay(retryDelayMs * 2 ** (attempt - 2));
    }
  }

  function resourcePayload(): { readonly attributes: ReturnType<typeof encodeOtlpAttributes> } {
    return { attributes: encodeOtlpAttributes(resourceAttributes) };
  }

  async function runFlush(): Promise<void> {
    const hasWork = pendingSpans.length > 0 || pendingLogs.length > 0
      || dirtyCounters.size > 0 || dirtyHistograms.size > 0 || drops.pending.size > 0;
    if (!hasWork) return;
    const timeUnixNano = toUnixNano(Date.now());
    if (drops.pending.size > 0) {
      for (const [reason, count] of drops.pending) {
        const prior = drops.totals.get(reason);
        if (prior === undefined) drops.totals.set(reason, { startEpochMs: Date.now(), value: count });
        else prior.value += count;
      }
      drops.pending.clear();
    }
    const spans = pendingSpans.splice(0, pendingSpans.length);
    const logs = pendingLogs.splice(0, pendingLogs.length);
    const counterBatch: CounterSeries[] = [];
    for (const key of dirtyCounters) counterBatch.push(counters.get(key) as CounterSeries);
    dirtyCounters.clear();
    const counterRecords = dirtyCounterRecords;
    dirtyCounterRecords = 0;
    const histogramBatch: HistogramSeries[] = [];
    for (const key of dirtyHistograms) histogramBatch.push(histograms.get(key) as HistogramSeries);
    dirtyHistograms.clear();
    const histogramRecords = dirtyHistogramRecords;
    dirtyHistogramRecords = 0;
    const metrics: OtlpMetric[] = [];
    const counterByName = new Map<string, CounterSeries[]>();
    for (const series of counterBatch) {
      const group = counterByName.get(series.name);
      if (group === undefined) counterByName.set(series.name, [series]);
      else group.push(series);
    }
    for (const group of counterByName.values()) metrics.push(encodeCounterMetric(group, timeUnixNano));
    const histogramByName = new Map<string, HistogramSeries[]>();
    for (const series of histogramBatch) {
      const group = histogramByName.get(series.name);
      if (group === undefined) histogramByName.set(series.name, [series]);
      else group.push(series);
    }
    for (const group of histogramByName.values()) metrics.push(encodeHistogramMetric(group, timeUnixNano));
    if (drops.totals.size > 0) {
      const spec = TELEMETRY_INSTRUMENTS['operon.telemetry.dropped'] as TelemetryInstrument;
      const dropSeries: CounterSeries[] = [];
      for (const [reason, total] of drops.totals) {
        const attributes: TelemetryAttributes = Object.freeze({ 'operon.reason': reason });
        dropSeries.push({
          name: 'operon.telemetry.dropped', unit: spec.unit, attributes,
          startEpochMs: total.startEpochMs, value: total.value,
        });
      }
      metrics.push(encodeCounterMetric(dropSeries, timeUnixNano));
    }
    let droppedExport = 0;
    if (spans.length > 0) {
      const payload = {
        resourceSpans: [{
          resource: resourcePayload(),
          scopeSpans: [{
            scope: { name: OTEL_SCOPE_NAME, version: OTEL_ADAPTER_VERSION },
            spans: spans.map(spanToOtlp),
          }],
        }],
      };
      if (await send(`${url}/v1/traces`, payload)) state.exported += spans.length;
      else droppedExport += spans.length;
    }
    if (logs.length > 0) {
      const payload = {
        resourceLogs: [{
          resource: resourcePayload(),
          scopeLogs: [{
            scope: { name: OTEL_SCOPE_NAME, version: OTEL_ADAPTER_VERSION },
            logRecords: logs.map(logToOtlp),
          }],
        }],
      };
      if (await send(`${url}/v1/logs`, payload)) state.exported += logs.length;
      else droppedExport += logs.length;
    }
    if (metrics.length > 0) {
      const payload = {
        resourceMetrics: [{
          resource: resourcePayload(),
          scopeMetrics: [{
            scope: { name: OTEL_SCOPE_NAME, version: OTEL_ADAPTER_VERSION },
            metrics,
          }],
        }],
      };
      if (await send(`${url}/v1/metrics`, payload)) state.exported += counterRecords + histogramRecords;
      else droppedExport += counterRecords + histogramRecords;
    }
    if (droppedExport > 0) {
      state.droppedExport += droppedExport;
      recordDrop('export');
    }
  }

  function flush(): Promise<void> {
    chain = chain.then(runFlush, runFlush);
    return chain;
  }

  async function shutdown(): Promise<void> {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      clearInterval(timer as ReturnType<typeof setInterval>);
      timer = null;
    }
    await flush();
  }

  function stats(): OtlpHttpExporterStats {
    return Object.freeze({
      emitted: state.emitted,
      exported: state.exported,
      droppedInvalid: state.droppedInvalid,
      droppedRedacted: state.droppedRedacted,
      droppedCardinality: state.droppedCardinality,
      droppedExport: state.droppedExport,
    });
  }

  if (flushIntervalMs > 0) {
    timer = setInterval(() => {
      void flush();
    }, flushIntervalMs);
    unrefIfSupported(timer);
  }

  return {
    contract: TELEMETRY_CONTRACT,
    emit,
    flush,
    shutdown,
    stats,
  };
}
