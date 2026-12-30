// Optional OpenTelemetry SDK bridge (subpath `./sdk`).
//
// The bridge adapts `TelemetryPort` records to host-owned SDK providers passed
// by structure. The only OpenTelemetry import is a dynamic import of
// `@opentelemetry/api` inside `loadOtelApi`; no provider is ever registered
// globally and no host provider is shut down unless explicitly requested.
//
// The SDK owns trace and span id allocation. Span records are buffered and
// materialized in start-time order at flush, so children reference the SDK
// span context assigned to their contract parent and logs reuse the mapped
// SDK context for trace correlation.

import {
  TELEMETRY_CONTRACT, TELEMETRY_INSTRUMENTS, redactTelemetryAttributes, validateTelemetryRecord,
} from '@agentix-e/operon-specs';
import type {
  TelemetryAttributes, TelemetryInstrument, TelemetryLog, TelemetryMetric, TelemetryPort, TelemetryRecord,
  TelemetrySpan,
} from '@agentix-e/operon-specs';
import { awaitOptional, unrefIfSupported } from './call.js';
import { logSeverity } from './encode.js';
import { OTEL_ADAPTER_VERSION, OTEL_SCOPE_NAME } from './resource.js';

export class OtelSdkMissingError extends Error {
  readonly code = 'E_OTEL_SDK_MISSING' as const;
  constructor(message: string) {
    super(message);
    this.name = 'OtelSdkMissingError';
  }
}

export class OtelSdkInputError extends Error {
  readonly code = 'E_OTEL_SDK_INPUT' as const;
  constructor(message: string) {
    super(message);
    this.name = 'OtelSdkInputError';
  }
}

export interface OtelSpanContextLike {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: number;
  readonly isRemote?: boolean;
}

export interface OtelSpanLike {
  spanContext(): OtelSpanContextLike;
  setStatus(status: { code: number; message?: string }): void;
  end(endTime?: Date): void;
}

export interface OtelTracerLike {
  startSpan(
    name: string,
    options: { startTime?: Date; attributes?: Record<string, string | number | boolean>; kind?: number },
    context?: unknown,
  ): OtelSpanLike;
}

export interface OtelTracerProviderLike {
  getTracer(name: string, version?: string): OtelTracerLike;
  forceFlush?(): Promise<void>;
  shutdown?(): Promise<void>;
}

export interface OtelInstrumentLike {
  add?(value: number, attributes?: Record<string, string | number | boolean>, context?: unknown): void;
  record?(value: number, attributes?: Record<string, string | number | boolean>, context?: unknown): void;
}

export interface OtelMeterLike {
  createCounter(name: string, options?: { unit?: string; description?: string }): OtelInstrumentLike;
  createHistogram(name: string, options?: { unit?: string; description?: string }): OtelInstrumentLike;
}

export interface OtelMeterProviderLike {
  getMeter(name: string, version?: string): OtelMeterLike;
  forceFlush?(): Promise<void>;
  shutdown?(): Promise<void>;
}

export interface OtelLogRecordLike {
  severityNumber: number;
  severityText?: string;
  body: string;
  attributes?: Record<string, string | number | boolean>;
  context?: unknown;
}

export interface OtelLoggerLike {
  emit(record: OtelLogRecordLike): void;
}

export interface OtelLoggerProviderLike {
  getLogger(name: string, version?: string): OtelLoggerLike;
  forceFlush?(): Promise<void>;
  shutdown?(): Promise<void>;
}

export interface OtelSdkBridgeOptions {
  readonly tracerProvider: OtelTracerProviderLike;
  readonly meterProvider: OtelMeterProviderLike;
  readonly loggerProvider?: OtelLoggerProviderLike;
  readonly scopeName?: string;
  readonly scopeVersion?: string;
  readonly shutdownProviders?: boolean;
  readonly flushIntervalMs?: number;
  readonly maxPendingRecords?: number;
}

export interface OtelSdkBridgeStats {
  readonly emitted: number;
  readonly droppedInvalid: number;
  readonly droppedRedacted: number;
  readonly droppedUnsupported: number;
  readonly droppedProvider: number;
}

export interface OtelSdkTelemetryPort extends TelemetryPort {
  readonly contract: typeof TELEMETRY_CONTRACT;
  emit(records: readonly TelemetryRecord[]): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  stats(): OtelSdkBridgeStats;
}

export interface OtelApiLike {
  readonly context: { active(): unknown };
  readonly trace: { setSpanContext(context: unknown, spanContext: OtelSpanContextLike): unknown };
  readonly ROOT_CONTEXT: unknown;
  readonly SpanKind: { readonly INTERNAL: number; readonly SERVER: number; readonly CLIENT: number };
  readonly SpanStatusCode: { readonly OK: number; readonly ERROR: number };
}

export type OtelApiImporter = () => Promise<unknown>;

const defaultOtelApiImporter: OtelApiImporter = () => import('@opentelemetry/api');

/** Load `@opentelemetry/api` and verify the primitives the bridge needs. */
export async function loadOtelApi(importer: OtelApiImporter = defaultOtelApiImporter): Promise<OtelApiLike> {
  let raw: unknown;
  try {
    raw = await importer();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new OtelSdkMissingError(`@opentelemetry/api could not be loaded: ${reason}`);
  }
  const candidate = raw as Partial<OtelApiLike> | null;
  if (candidate === null || typeof candidate !== 'object'
    || typeof candidate.trace?.setSpanContext !== 'function'
    || typeof candidate.context?.active !== 'function'
    || candidate.ROOT_CONTEXT === undefined
    || typeof candidate.SpanKind?.INTERNAL !== 'number'
    || typeof candidate.SpanStatusCode?.ERROR !== 'number') {
    throw new OtelSdkMissingError(
      '@opentelemetry/api is present but does not expose the expected context and trace primitives',
    );
  }
  return candidate as OtelApiLike;
}

function hasMethod(value: unknown, method: string): boolean {
  return value !== null && typeof value === 'object'
    && typeof (value as Record<string, unknown>)[method] === 'function';
}

function bridgeIntegerOption(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new OtelSdkInputError(`${name} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function toSdkAttributes(attributes: TelemetryAttributes): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes)) out[key] = value;
  return out;
}

function sdkSpanKind(api: OtelApiLike, kind: TelemetrySpan['spanKind']): number {
  if (kind === 'server') return api.SpanKind.SERVER;
  if (kind === 'client') return api.SpanKind.CLIENT;
  return api.SpanKind.INTERNAL;
}

export async function createOtelSdkTelemetryPort(options: OtelSdkBridgeOptions): Promise<OtelSdkTelemetryPort> {
  if (options === null || typeof options !== 'object') {
    throw new OtelSdkInputError('options must be an object');
  }
  const tracerProvider = options.tracerProvider;
  if (!hasMethod(tracerProvider, 'getTracer')) {
    throw new OtelSdkInputError('tracerProvider.getTracer must be a function');
  }
  const meterProvider = options.meterProvider;
  if (!hasMethod(meterProvider, 'getMeter')) {
    throw new OtelSdkInputError('meterProvider.getMeter must be a function');
  }
  const loggerProvider = options.loggerProvider;
  if (loggerProvider !== undefined && !hasMethod(loggerProvider, 'getLogger')) {
    throw new OtelSdkInputError('loggerProvider.getLogger must be a function');
  }
  const flushIntervalMs = bridgeIntegerOption(options.flushIntervalMs, 5000, 0, 3_600_000, 'flushIntervalMs');
  const maxPendingRecords = bridgeIntegerOption(options.maxPendingRecords, 512, 1, 100_000, 'maxPendingRecords');
  const api = await loadOtelApi();
  const scopeName = options.scopeName ?? OTEL_SCOPE_NAME;
  const scopeVersion = options.scopeVersion ?? OTEL_ADAPTER_VERSION;
  const tracer = tracerProvider.getTracer(scopeName, scopeVersion);
  const meter = meterProvider.getMeter(scopeName, scopeVersion);
  const logger = loggerProvider === undefined ? null : loggerProvider.getLogger(scopeName, scopeVersion);
  const state = { emitted: 0, droppedInvalid: 0, droppedRedacted: 0, droppedUnsupported: 0, droppedProvider: 0 };
  const instruments = new Map<string, (value: number, attributes: Record<string, string | number | boolean>) => void>();
  const pendingSpans: TelemetrySpan[] = [];
  const pendingLogs: TelemetryLog[] = [];
  const spanContexts = new Map<string, OtelSpanContextLike>();
  const traceRoots = new Map<string, OtelSpanContextLike>();
  let stopped = false;
  let timer: unknown = null;

  function contextFor(sdkContext: OtelSpanContextLike): unknown {
    return api.trace.setSpanContext(api.ROOT_CONTEXT, {
      traceId: sdkContext.traceId,
      spanId: sdkContext.spanId,
      traceFlags: sdkContext.traceFlags,
      isRemote: false,
    });
  }

  function metricInstrument(metric: TelemetryMetric): (value: number, attributes: Record<string, string | number | boolean>) => void {
    const key = `${metric.name}\u0000${metric.type}`;
    const cached = instruments.get(key);
    if (cached !== undefined) return cached;
    const spec = TELEMETRY_INSTRUMENTS[metric.name] as TelemetryInstrument;
    if (metric.type === 'counter') {
      const instrument = meter.createCounter(metric.name, { unit: spec.unit });
      const add = instrument.add;
      if (typeof add !== 'function') throw new OtelSdkInputError(`counter ${metric.name} has no add method`);
      const bound = (value: number, attributes: Record<string, string | number | boolean>): void => {
        add.call(instrument, value, attributes);
      };
      instruments.set(key, bound);
      return bound;
    }
    const instrument = meter.createHistogram(metric.name, { unit: spec.unit });
    const record = instrument.record;
    if (typeof record !== 'function') throw new OtelSdkInputError(`histogram ${metric.name} has no record method`);
    const bound = (value: number, attributes: Record<string, string | number | boolean>): void => {
      record.call(instrument, value, attributes);
    };
    instruments.set(key, bound);
    return bound;
  }

  function materializeSpans(): void {
    const spans = pendingSpans.splice(0, pendingSpans.length);
    spans.sort((left, right) => left.startEpochMs - right.startEpochMs);
    for (const span of spans) {
      try {
        const parent = span.parentSpanId === null ? undefined : spanContexts.get(span.parentSpanId);
        const context = parent === undefined ? api.ROOT_CONTEXT : contextFor(parent);
        const sdkSpan = tracer.startSpan(span.name, {
          startTime: new Date(span.startEpochMs),
          kind: sdkSpanKind(api, span.spanKind),
          ...(span.attributes === undefined ? {} : { attributes: toSdkAttributes(span.attributes) }),
        }, context);
        if (span.status === 'error') {
          sdkSpan.setStatus({ code: api.SpanStatusCode.ERROR, message: span.errorCode as string });
        } else {
          sdkSpan.setStatus({ code: api.SpanStatusCode.OK });
        }
        const sdkContext = sdkSpan.spanContext();
        spanContexts.set(span.spanId, sdkContext);
        if (!traceRoots.has(span.traceId)) traceRoots.set(span.traceId, sdkContext);
        sdkSpan.end(new Date(span.startEpochMs + span.durationMs));
      } catch {
        state.droppedProvider += 1;
      }
    }
  }

  function materializeLogs(): void {
    if (logger === null) {
      pendingLogs.splice(0, pendingLogs.length);
      return;
    }
    const logs = pendingLogs.splice(0, pendingLogs.length);
    for (const log of logs) {
      try {
        const spanContext = log.spanId === undefined ? undefined : spanContexts.get(log.spanId);
        const traceRoot = log.traceId === undefined ? undefined : traceRoots.get(log.traceId);
        const chosen = spanContext ?? traceRoot;
        const [severityNumber, severityText] = logSeverity(log.level);
        logger.emit({
          severityNumber,
          severityText,
          body: log.body,
          ...(log.attributes === undefined ? {} : { attributes: toSdkAttributes(log.attributes) }),
          context: chosen === undefined ? api.ROOT_CONTEXT : contextFor(chosen),
        });
      } catch {
        state.droppedProvider += 1;
      }
    }
  }

  function emit(records: readonly TelemetryRecord[]): void {
    if (stopped) return;
    if (!Array.isArray(records)) return;
    for (const record of records) {
      const validation = validateTelemetryRecord(record);
      if (!validation.ok) {
        state.droppedInvalid += 1;
        continue;
      }
      state.emitted += 1;
      if (record.kind === 'span') {
        if (record.attributes === undefined) {
          pendingSpans.push(record);
        } else {
          const redaction = redactTelemetryAttributes(record.attributes);
          if (redaction.redacted > 0) state.droppedRedacted += 1;
          pendingSpans.push({ ...record, attributes: redaction.attributes });
        }
      } else if (record.kind === 'log') {
        if (logger === null) {
          state.droppedUnsupported += 1;
          continue;
        }
        if (record.attributes === undefined) {
          pendingLogs.push(record);
        } else {
          const redaction = redactTelemetryAttributes(record.attributes);
          if (redaction.redacted > 0) state.droppedRedacted += 1;
          pendingLogs.push({ ...record, attributes: redaction.attributes });
        }
      } else {
        try {
          const instrument = metricInstrument(record);
          instrument(record.value, toSdkAttributes(record.attributes));
        } catch {
          state.droppedProvider += 1;
        }
      }
      if (pendingSpans.length + pendingLogs.length >= maxPendingRecords) void flush();
    }
  }

  async function flush(): Promise<void> {
    materializeSpans();
    materializeLogs();
    await awaitOptional(tracerProvider, 'forceFlush');
    await awaitOptional(meterProvider, 'forceFlush');
    await awaitOptional(loggerProvider, 'forceFlush');
  }

  async function shutdown(): Promise<void> {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      clearInterval(timer as ReturnType<typeof setInterval>);
      timer = null;
    }
    await flush();
    if (options.shutdownProviders === true) {
      await awaitOptional(tracerProvider, 'shutdown');
      await awaitOptional(meterProvider, 'shutdown');
      await awaitOptional(loggerProvider, 'shutdown');
    }
  }

  function stats(): OtelSdkBridgeStats {
    return Object.freeze({
      emitted: state.emitted,
      droppedInvalid: state.droppedInvalid,
      droppedRedacted: state.droppedRedacted,
      droppedUnsupported: state.droppedUnsupported,
      droppedProvider: state.droppedProvider,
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
