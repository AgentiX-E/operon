// Host telemetry assembly over the internal `operon.telemetry.port/1` contract.
//
// Two production paths share one lifecycle surface: the zero-dependency
// OTLP/HTTP JSON exporter from `@agentix-e/operon-otel` (`.`) and the optional
// real-SDK bridge (`./sdk`). Neither path can throw into the host pipeline on
// emit; flush and shutdown failures are isolated so a broken collector never
// blocks host shutdown.

import { createOtlpHttpExporter } from '@agentix-e/operon-otel';
import type { OtlpHttpExporterOptions } from '@agentix-e/operon-otel';
import { createOtelSdkTelemetryPort } from '@agentix-e/operon-otel/sdk';
import type { OtelSdkBridgeOptions } from '@agentix-e/operon-otel/sdk';
import type { TelemetryPort, TelemetryRecord } from '@agentix-e/operon-specs';

export type HostTelemetryMode = 'otlp' | 'sdk';

export interface HostTelemetryCounters {
  readonly offered: number;
  readonly delivered: number;
  readonly failed: number;
}

export interface HostTelemetry {
  readonly mode: HostTelemetryMode;
  readonly port: TelemetryPort;
  /** Offer records to the port; a throwing port is contained and counted. */
  emit(records: readonly TelemetryRecord[]): void;
  /** Flush pending records; a failing flush is contained. */
  flush(): Promise<void>;
  /** Stop accepting records and flush once; repeated calls are no-ops. */
  shutdown(): Promise<void>;
  stats(): HostTelemetryCounters;
}

function assertPort(port: unknown): TelemetryPort {
  if (port === null || typeof port !== 'object') {
    throw new TypeError('host telemetry needs a telemetry port object');
  }
  const candidate = port as Record<string, unknown>;
  if (typeof candidate.contract !== 'string' || typeof candidate.emit !== 'function') {
    throw new TypeError('host telemetry port must expose contract and emit()');
  }
  return port as TelemetryPort;
}

/**
 * Wrap any `operon.telemetry.port/1` implementation with the host lifecycle.
 * `mode` labels the wiring path for observability reports; the port contract
 * is identical on both paths.
 */
export function createHostTelemetry(port: TelemetryPort, mode: HostTelemetryMode): HostTelemetry {
  const inner = assertPort(port);
  let offered = 0;
  let delivered = 0;
  let failed = 0;
  let stopped = false;
  return {
    mode,
    port: inner,
    emit(records) {
      if (stopped) return;
      if (!Array.isArray(records)) {
        failed += 1;
        return;
      }
      offered += records.length;
      try {
        inner.emit(records);
        delivered += records.length;
      } catch {
        failed += records.length;
      }
    },
    async flush() {
      try {
        await inner.flush?.();
      } catch {
        // A collector or SDK failure is transport state, never host state.
      }
    },
    async shutdown() {
      if (stopped) return;
      stopped = true;
      try {
        await inner.shutdown?.();
      } catch {
        // Shutdown stays idempotent even when the transport rejects.
      }
    },
    stats() {
      return Object.freeze({ offered, delivered, failed });
    },
  };
}

/** Zero-dependency OTLP/HTTP JSON path (no `@opentelemetry/*` needed). */
export function createHostOtlpTelemetry(options: OtlpHttpExporterOptions): HostTelemetry {
  return createHostTelemetry(createOtlpHttpExporter(options), 'otlp');
}

/** Real OpenTelemetry SDK path over host-owned providers. */
export async function createHostSdkTelemetry(options: OtelSdkBridgeOptions): Promise<HostTelemetry> {
  return createHostTelemetry(await createOtelSdkTelemetryPort(options), 'sdk');
}
