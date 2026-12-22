// The gateway session stream, read from the browser.
//
// The gateway exports three things a browser uses: a retained per-session
// stream addressed by `Last-Event-ID`, a snapshot endpoint for one view, and
// the action endpoint. This module wraps them with the two client rules the
// plan states:
//
//   - a resume replays strictly after the cursor; if the stream cannot prove it
//     is contiguous from where the client stands (a gap, a bad frame id, an end
//     position that disagrees), the client does not patch around it — it asks
//     for a snapshot by reconnecting without a cursor;
//   - a duplicate frame at or before the current position is skipped, never
//     applied twice.

import { PLAYGROUND_ERRORS, fail } from './errors.js';
import { assertSessionHandle } from './http.js';
import { clone, isInteger, isNonEmptyString, isPlainObject } from './guards.js';
import { decodeSseStream } from './sse.js';
import type { SessionStream, StreamSyncResult, Transport, ViewSnapshot } from './types.js';

export const STREAM_EVENTS = Object.freeze(['state_snapshot', 'state_delta', 'end'] as const);
export const STREAM_ROUTES = Object.freeze({
  stream: '/gateway/stream',
  actions: '/gateway/actions',
  snapshot: '/gateway/snapshot/',
});

function parseFrame(frame: { event: string; data: string }): unknown {
  try {
    return JSON.parse(frame.data) as unknown;
  } catch {
    fail(PLAYGROUND_ERRORS.SSE, 'a stream frame carried non-JSON data', { event: frame.event });
  }
}

interface ClientFrame {
  readonly id: string | undefined;
  readonly event: string;
  readonly data: string;
}

export function createSessionStream(opts: { transport: Transport; session: string }): SessionStream {
  const transport: unknown = opts?.transport;
  const session: unknown = opts?.session;
  if (!isPlainObject(transport) || typeof transport.stream !== 'function' || typeof transport.request !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the stream client needs a transport');
  }
  assertSessionHandle(session);
  const client = transport as unknown as Transport;
  const sessionHandle = session as string;

  async function sync({ lastEventId = null, onEvent = null }: {
    lastEventId?: string | null;
    onEvent?: ((event: Record<string, unknown>) => void) | null;
  } = {}): Promise<StreamSyncResult> {
    if (lastEventId !== null && (typeof lastEventId !== 'string' || !/^\d+$/.test(lastEventId))) {
      fail(PLAYGROUND_ERRORS.CURSOR, 'Last-Event-ID is a cursor (a non-negative integer string)', { lastEventId });
    }
    const response = await client.stream({ path: STREAM_ROUTES.stream, session: sessionHandle, lastEventId });
    let views: Record<string, unknown> = {};
    // A resume starts where its cursor stands; the server replays strictly
    // after it, so the first delta it sends must be cursor + 1.
    let lsn = lastEventId === null ? 0 : Number(lastEventId);
    let cursor: string | null = lastEventId;
    let resync: string | null = null;
    let ended = false;
    let applied = 0;
    const emit = (event: Record<string, unknown>): void => {
      if (onEvent) onEvent(event);
    };

    await decodeSseStream(response.body as unknown as AsyncIterable<Uint8Array>, (rawFrame) => {
      if (resync !== null) return;
      // The decoder reports the retained last event id, which is '' before the
      // first `id:` field; an empty id means the frame carried none.
      const frame: ClientFrame = { ...rawFrame, id: rawFrame.id === '' ? undefined : rawFrame.id };
      const name = frame.event.toLowerCase();
      if (!(STREAM_EVENTS as readonly string[]).includes(name)) {
        fail(PLAYGROUND_ERRORS.SSE, `unknown stream event ${frame.event}`, { event: frame.event });
      }
      const parsed = parseFrame(frame);
      if (name === 'state_snapshot') {
        if (!isPlainObject(parsed) || !isInteger(parsed.lsn) || parsed.lsn < 0 || !isPlainObject(parsed.views)) {
          fail(PLAYGROUND_ERRORS.SSE, 'state_snapshot carries {lsn, views, digest}');
        }
        const snapshotLsn = parsed.lsn;
        if (frame.id !== undefined && frame.id !== String(snapshotLsn)) {
          resync = PLAYGROUND_ERRORS.RESYNC;
          return;
        }
        views = clone(parsed.views);
        lsn = snapshotLsn;
        if (frame.id !== undefined) cursor = frame.id;
        else if (snapshotLsn === 0) cursor = null;
        emit({ event: 'state_snapshot', lsn, views });
        return;
      }
      if (name === 'state_delta') {
        if (!isPlainObject(parsed) || !isInteger(parsed.seq) || parsed.seq < 1
          || parsed.type !== 'ViewUpdated' || !isNonEmptyString(parsed.viewId) || !('payload' in parsed)) {
          fail(PLAYGROUND_ERRORS.SSE, 'state_delta carries a ViewUpdated event', { data: parsed });
        }
        if (frame.id !== undefined && frame.id !== String(parsed.seq)) {
          resync = PLAYGROUND_ERRORS.RESYNC;
          return;
        }
        if (parsed.seq <= lsn) return; // duplicate delivery: already folded
        if (parsed.seq !== lsn + 1) {
          resync = PLAYGROUND_ERRORS.RESYNC;
          return;
        }
        lsn = parsed.seq;
        const viewId = parsed.viewId;
        views = { ...views, [viewId]: clone(parsed.payload) };
        cursor = frame.id ?? String(parsed.seq);
        applied += 1;
        emit({ event: 'state_delta', seq: lsn, viewId, payload: views[viewId] });
        return;
      }
      if (!isPlainObject(parsed) || !isInteger(parsed.asOfLsn) || parsed.asOfLsn < 0) {
        fail(PLAYGROUND_ERRORS.SSE, 'end carries {asOfLsn}');
      }
      ended = true;
      if (parsed.asOfLsn !== lsn) resync = PLAYGROUND_ERRORS.RESYNC;
    });

    return { resync: resync !== null, reason: resync, views, lsn, cursor, ended, applied };
  }

  async function fetchView(view: { viewId?: unknown } = {}): Promise<ViewSnapshot> {
    const { viewId } = view;
    if (!isNonEmptyString(viewId)) fail(PLAYGROUND_ERRORS.VIEW, 'fetchView needs a viewId');
    const body = await client.request({
      method: 'GET',
      path: `${STREAM_ROUTES.snapshot}${encodeURIComponent(viewId)}`,
      session: sessionHandle,
    });
    const snapshot = isPlainObject(body) ? body.snapshot : null;
    if (!isPlainObject(snapshot) || snapshot.viewId !== viewId || !isInteger(snapshot.lsn) || !('payload' in snapshot)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a view snapshot carries {viewId, lsn, payload, digest}', { viewId });
    }
    return snapshot as unknown as ViewSnapshot;
  }

  async function postAction(action: { actionId?: unknown; runId?: unknown; resource?: unknown; args?: unknown } = {}): Promise<unknown> {
    const { actionId, runId = null, resource = null, args = null } = action;
    if (!isNonEmptyString(actionId)) fail(PLAYGROUND_ERRORS.CONFIG, 'an action needs an id');
    return client.request({
      method: 'POST',
      path: STREAM_ROUTES.actions,
      session: sessionHandle,
      body: { actionId, runId, resource, args },
    });
  }

  async function answerInterrupt(input: { runId?: unknown; interruptId?: unknown; body?: unknown } = {}): Promise<unknown> {
    const { runId, interruptId, body } = input;
    if (!isNonEmptyString(runId) || !isNonEmptyString(interruptId)) {
      fail(PLAYGROUND_ERRORS.ANSWER, 'answering needs a runId and an interruptId');
    }
    if (!isPlainObject(body)) fail(PLAYGROUND_ERRORS.ANSWER, 'an answer body is a plain object');
    return client.request({
      method: 'POST',
      path: `/runs/${encodeURIComponent(runId)}/ask/${encodeURIComponent(interruptId)}/answer`,
      session: sessionHandle,
      body,
    });
  }

  return { sync, fetchView, postAction, answerInterrupt };
}
