// SSE framing and Last-Event-ID resumption for the cluster data plane.
//
// Sequence numbers are dense per stream and carried as the SSE frame id. A
// reconnect resumes strictly after the cursor; a cursor that is not a decimal
// integer is refused rather than silently treated as absent.

import { ClusterError, CLUSTER_ERRORS } from './errors.mjs';
import { readHeader } from './auth.mjs';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseCursor(headers) {
  const raw = readHeader(headers, 'last-event-id');
  if (raw === undefined) return null;
  if (!/^\d+$/.test(raw)) {
    throw new ClusterError(CLUSTER_ERRORS.CURSOR_INVALID, 'Last-Event-ID must be a non-negative integer');
  }
  return Number(raw);
}

export function resumeEvents(events, cursor) {
  if (!Array.isArray(events)) {
    throw new ClusterError(CLUSTER_ERRORS.STREAM_EVENTS, 'events must be an array');
  }
  const out = [];
  let previous = -1;
  for (const event of events) {
    if (!isPlainObject(event) || !Number.isInteger(event.seq) || event.seq < 0
      || typeof event.type !== 'string' || event.type.length === 0) {
      throw new ClusterError(CLUSTER_ERRORS.STREAM_EVENTS, 'event needs seq and type');
    }
    if (event.seq <= previous) {
      throw new ClusterError(CLUSTER_ERRORS.STREAM_EVENTS, 'event seq must be strictly increasing');
    }
    previous = event.seq;
    if (cursor === null || event.seq > cursor) out.push(event);
  }
  return out;
}

export function encodeSseFrame(event) {
  const [item] = resumeEvents([event], null);
  return `id: ${item.seq}\nevent: ${item.type}\ndata: ${JSON.stringify(item.data ?? null)}\n\n`;
}

export function encodeSseEvents(events) {
  return events.map((event) => encodeSseFrame(event)).join('');
}
