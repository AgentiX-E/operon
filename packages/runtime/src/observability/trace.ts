// Runtime telemetry sink: deterministic trace/span identifiers and a contained
// `TelemetryPort` writer. Nothing here throws into the pipeline: a missing or
// throwing port is counted, and flush/shutdown transport failures are
// contained the same way.

import type {
  TelemetryLog, TelemetryMetric, TelemetryPort, TelemetryRecord, TelemetrySpan,
} from '@agentix-e/operon-specs';

export interface TelemetrySinkOptions {
  readonly port?: TelemetryPort | null;
  readonly now?: () => number;
}

export interface TelemetrySinkStats {
  readonly accepted: number;
  readonly failed: number;
}

export interface TelemetrySink {
  readonly port: TelemetryPort | null;
  traceId(): string;
  spanId(): string;
  span(input: Omit<TelemetrySpan, 'kind'>): void;
  metric(input: Omit<TelemetryMetric, 'kind'>): void;
  log(input: Omit<TelemetryLog, 'kind'>): void;
  emit(records: readonly TelemetryRecord[]): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  stats(): TelemetrySinkStats;
}

export class TelemetrySinkInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelemetrySinkInputError';
  }
}

function hexPad(value: number, width: number): string {
  const integer = Math.max(0, Math.floor(value));
  return integer.toString(16).padStart(width, '0').slice(-width);
}

/** Create a contained writer over an optional `operon.telemetry.port/1`. */
export function createTelemetrySink(options: TelemetrySinkOptions = {}): TelemetrySink {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TelemetrySinkInputError('telemetry sink options must be an object');
  }
  const rawPort = options.port ?? null;
  if (rawPort !== null) {
    if (typeof rawPort !== 'object' || typeof rawPort.emit !== 'function') {
      throw new TelemetrySinkInputError('telemetry sink port must expose emit()');
    }
  }
  const port = rawPort as TelemetryPort | null;
  const rawNow = options.now ?? Date.now;
  if (typeof rawNow !== 'function') {
    throw new TelemetrySinkInputError('telemetry sink now must be a function');
  }
  const now = rawNow;
  const state = { accepted: 0, failed: 0 };
  let sequence = 0;

  function nextSequence(): number {
    sequence = (sequence + 1) % 0x100000000;
    return sequence;
  }

  function emit(records: readonly TelemetryRecord[]): void {
    if (port === null) return;
    if (!Array.isArray(records)) {
      state.failed += 1;
      return;
    }
    state.accepted += records.length;
    try {
      port.emit(records);
    } catch {
      state.accepted -= records.length;
      state.failed += records.length;
    }
  }

  return {
    port,
    traceId() {
      const ms = Math.floor(now());
      if (!Number.isFinite(ms) || ms < 0) {
        throw new TelemetrySinkInputError('telemetry sink clock must return a non-negative finite number');
      }
      const high = Math.floor(ms / 0x100000000);
      const low = ms % 0x100000000;
      const seq = nextSequence();
      return `${hexPad(high, 8)}${hexPad(low, 8)}${hexPad(seq, 8)}${hexPad(Math.floor(seq / 0x100000000), 8)}`;
    },
    spanId() {
      const ms = Math.floor(now());
      const seq = nextSequence();
      return `${hexPad(ms % 0x100000000, 8)}${hexPad(seq, 8)}`;
    },
    span(input) {
      emit([{ kind: 'span', ...input }]);
    },
    metric(input) {
      emit([{ kind: 'metric', ...input }]);
    },
    log(input) {
      emit([{ kind: 'log', ...input }]);
    },
    emit,
    async flush() {
      try {
        await port?.flush?.();
      } catch {
        // Transport failures are reported by the port's own counters.
      }
    },
    async shutdown() {
      try {
        await port?.shutdown?.();
      } catch {
        // Shutdown stays idempotent from the runtime's point of view.
      }
    },
    stats() {
      return Object.freeze({ ...state });
    },
  };
}
