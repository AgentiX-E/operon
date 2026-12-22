// SSE framing and Last-Event-ID resumption for the cluster data plane.
//
// Sequence numbers are dense per stream and carried as the SSE frame id. A
// reconnect resumes strictly after the cursor; a cursor that is not a decimal
// integer is refused rather than silently treated as absent.

import { ClusterError, CLUSTER_ERRORS } from './errors.js';
import { readHeader } from './auth.js';
import type { StreamEvent } from './types.js';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseCursor(headers: unknown): number | null {
  const raw = readHeader(headers, 'last-event-id');
  if (raw === undefined) return null;
  if (!/^\d+$/.test(raw)) {
    throw new ClusterError(CLUSTER_ERRORS.CURSOR_INVALID, 'Last-Event-ID must be a non-negative integer');
  }
  return Number(raw);
}

export function resumeEvents(events: unknown, cursor: number | null): readonly StreamEvent[] {
  if (!Array.isArray(events)) {
    throw new ClusterError(CLUSTER_ERRORS.STREAM_EVENTS, 'events must be an array');
  }
  const out: StreamEvent[] = [];
  let previous = -1;
  for (const event of events as unknown[]) {
    if (!isPlainObject(event) || !Number.isInteger(event.seq) || (event.seq as number) < 0
      || typeof event.type !== 'string' || event.type.length === 0) {
      throw new ClusterError(CLUSTER_ERRORS.STREAM_EVENTS, 'event needs seq and type');
    }
    const seq = event.seq as number;
    if (seq <= previous) {
      throw new ClusterError(CLUSTER_ERRORS.STREAM_EVENTS, 'event seq must be strictly increasing');
    }
    previous = seq;
    if (cursor === null || seq > cursor) out.push(event as unknown as StreamEvent);
  }
  return out;
}

export function encodeSseFrame(event: StreamEvent): string {
  const [item] = resumeEvents([event], null);
  return `id: ${item!.seq}\nevent: ${item!.type}\ndata: ${JSON.stringify(item!.data ?? null)}\n\n`;
}

export function encodeSseEvents(events: ReadonlyArray<StreamEvent>): string {
  return events.map((event) => encodeSseFrame(event)).join('');
}
