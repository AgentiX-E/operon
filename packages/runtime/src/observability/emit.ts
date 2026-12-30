// Runtime observability facade: one place where engines emit
// `operon.pipeline.hooks/1` events and `operon.telemetry/1` records.
//
// The facade is total: a missing telemetry port is a no-op, an invalid metric
// or record is dropped and counted (`operon.telemetry.dropped{reason=invalid}`),
// and a hook registry that throws on `decide` fails closed with `E_HOOK_THREW`.
// Nothing here reads the environment or imports a Node built-in, so the module
// stays browser-safe.

import {
  PIPELINE_HOOK_ERRORS, TELEMETRY_INSTRUMENTS, validateTelemetryRecord,
} from '@agentix-e/operon-specs';
import type {
  PipelineNode, PipelineVerdict, TelemetryAttributes, TelemetryLog, TelemetryLogLevel,
  TelemetryMetric, TelemetryPort, TelemetrySpan, VetoPipelineNode,
} from '@agentix-e/operon-specs';
import { createPipelineHooks } from './hooks.js';
import type { PipelineHookFailure, PipelineHooks } from './hooks.js';
import { createTelemetrySink } from './trace.js';
import type { TelemetrySink } from './trace.js';

export class ObservabilityError extends Error {
  readonly code = 'E_OBSERVABILITY_INPUT';

  constructor(message: string) {
    super(message);
    this.name = 'ObservabilityError';
  }
}

/** Run-scoped identity attached to hook events and log records. */
export interface ObservabilityIds {
  readonly runId?: string;
  readonly traceId?: string;
  readonly spanId?: string;
}

export interface ObservabilityOptions {
  /** Hook registry supplied by the host; omitted means one is created lazily. */
  readonly hooks?: PipelineHooks | null;
  /** Telemetry port (`operon.telemetry.port/1`) or an existing sink. */
  readonly telemetry?: TelemetryPort | TelemetrySink | null;
  /** Clock used for hook timestamps and log epochs; defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface Observability {
  /** Hook registry; the first access to a lazy registry enables event delivery. */
  readonly hooks: PipelineHooks;
  readonly telemetry: TelemetrySink;
  now(): number;
  event(node: PipelineNode, attributes: TelemetryAttributes, ids?: ObservabilityIds): void;
  veto(node: VetoPipelineNode, attributes: TelemetryAttributes, ids?: ObservabilityIds): PipelineVerdict;
  metric(name: string, value: number, attributes: TelemetryAttributes): void;
  span(record: TelemetrySpan): void;
  log(
    level: TelemetryLogLevel,
    body: string,
    attributes?: TelemetryAttributes,
    ids?: ObservabilityIds,
  ): void;
}

const ALLOW = Object.freeze({ allow: true }) as PipelineVerdict;

/** Structural check for an observability facade supplied by a host or engine. */
export function isObservability(value: unknown): value is Observability {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const telemetry = candidate.telemetry;
  const telemetryOk = telemetry !== null && typeof telemetry === 'object'
    && typeof (telemetry as { emit?: unknown }).emit === 'function';
  return telemetryOk
    && typeof candidate.event === 'function' && typeof candidate.veto === 'function'
    && typeof candidate.metric === 'function' && typeof candidate.span === 'function'
    && typeof candidate.log === 'function' && typeof candidate.now === 'function';
}

type DropReason = 'invalid' | 'redacted';

function isSink(value: unknown): value is TelemetrySink {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.emit === 'function' && typeof candidate.metric === 'function'
    && typeof candidate.log === 'function' && typeof candidate.traceId === 'function'
    && typeof candidate.spanId === 'function';
}

function assertTelemetry(value: unknown): TelemetryPort {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || typeof (value as { emit?: unknown }).emit !== 'function') {
    throw new ObservabilityError('telemetry must expose emit()');
  }
  return value as TelemetryPort;
}

function assertHooks(value: unknown): PipelineHooks {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || typeof (value as { emit?: unknown }).emit !== 'function'
    || typeof (value as { decide?: unknown }).decide !== 'function') {
    throw new ObservabilityError('hooks must expose emit() and decide()');
  }
  return value as PipelineHooks;
}

/** Create an observability facade over an optional hook registry and telemetry port. */
export function createObservability(options: ObservabilityOptions = {}): Observability {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new ObservabilityError('observability options must be an object');
  }
  const clock = options.now ?? Date.now;
  if (typeof clock !== 'function') throw new ObservabilityError('now must be a function');
  const rawTelemetry = options.telemetry ?? null;
  const telemetry: TelemetrySink = rawTelemetry === null
    ? createTelemetrySink(options.now === undefined ? {} : { now: clock })
    : isSink(rawTelemetry)
      ? rawTelemetry
      : createTelemetrySink({ port: assertTelemetry(rawTelemetry), now: clock });
  const rawHooks = options.hooks ?? null;
  let hooks: PipelineHooks | null = rawHooks === null ? null : assertHooks(rawHooks);

  function now(): number {
    const ms = Math.floor(clock());
    return Number.isFinite(ms) && ms >= 0 ? ms : 0;
  }

  function dropped(reason: DropReason): void {
    telemetry.metric({
      name: 'operon.telemetry.dropped', type: 'counter', unit: '{record}', value: 1,
      attributes: { 'operon.reason': reason },
    });
  }

  function report(failure: PipelineHookFailure): void {
    if (failure.kind !== 'event') {
      metric('operon.hooks.errors', 1, { 'operon.hook.node': failure.node, 'operon.hook.kind': failure.kind });
    }
    log('warn', 'hook error', { 'operon.hook.node': failure.node, 'operon.hook.kind': failure.kind });
  }

  function metric(name: string, value: number, attributes: TelemetryAttributes): void {
    if (telemetry.port === null) return;
    const spec = TELEMETRY_INSTRUMENTS[name];
    if (spec === undefined) {
      dropped('invalid');
      return;
    }
    const record: TelemetryMetric = { kind: 'metric', name, type: spec.type, unit: spec.unit, value, attributes };
    if (!validateTelemetryRecord(record).ok) {
      dropped('invalid');
      return;
    }
    telemetry.emit([record]);
  }

  function event(node: PipelineNode, attributes: TelemetryAttributes, ids: ObservabilityIds = {}): void {
    if (hooks === null) return;
    hooks.emit({
      node,
      atEpochMs: now(),
      ...(ids.runId === undefined ? {} : { runId: ids.runId }),
      ...(ids.traceId === undefined ? {} : { traceId: ids.traceId }),
      ...(ids.spanId === undefined ? {} : { spanId: ids.spanId }),
      attributes,
    });
  }

  function veto(node: VetoPipelineNode, attributes: TelemetryAttributes, ids: ObservabilityIds = {}): PipelineVerdict {
    if (hooks === null) return ALLOW;
    try {
      return hooks.decide({
        node,
        atEpochMs: now(),
        ...(ids.runId === undefined ? {} : { runId: ids.runId }),
        ...(ids.traceId === undefined ? {} : { traceId: ids.traceId }),
        ...(ids.spanId === undefined ? {} : { spanId: ids.spanId }),
        attributes,
      });
    } catch {
      report({
        node, kind: 'interceptor', code: PIPELINE_HOOK_ERRORS.HOOK_THREW, message: 'hook decision failed',
      });
      return Object.freeze({
        allow: false, code: PIPELINE_HOOK_ERRORS.HOOK_THREW, reason: 'hook decision failed',
      });
    }
  }

  function span(record: TelemetrySpan): void {
    if (telemetry.port === null) return;
    const checked = validateTelemetryRecord(record);
    if (!checked.ok) {
      dropped('invalid');
      return;
    }
    telemetry.emit([record]);
  }

  function log(
    level: TelemetryLogLevel,
    body: string,
    attributes: TelemetryAttributes = {},
    ids: ObservabilityIds = {},
  ): void {
    if (telemetry.port === null) return;
    const record: TelemetryLog = {
      kind: 'log',
      epochMs: now(),
      level,
      body,
      ...(ids.traceId === undefined ? {} : { traceId: ids.traceId }),
      ...(ids.spanId === undefined ? {} : { spanId: ids.spanId }),
      attributes,
    };
    const checked = validateTelemetryRecord(record);
    if (!checked.ok) {
      dropped('invalid');
      return;
    }
    telemetry.emit([record]);
  }

  return {
    get hooks() {
      if (hooks === null) hooks = createPipelineHooks({ onError: report });
      return hooks;
    },
    telemetry,
    now,
    event,
    veto,
    metric,
    span,
    log,
  };
}
