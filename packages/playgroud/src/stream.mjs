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

import { PLAYGROUND_ERRORS, fail } from './errors.mjs';
import { assertSessionHandle } from './http.mjs';
import { decodeSseStream } from './sse.mjs';

export const STREAM_EVENTS = Object.freeze(['state_snapshot', 'state_delta', 'end']);
export const STREAM_ROUTES = Object.freeze({
  stream: '/gateway/stream',
  actions: '/gateway/actions',
  snapshot: '/gateway/snapshot/',
});

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

function parseFrame(frame) {
  try {
    return JSON.parse(frame.data);
  } catch {
    fail(PLAYGROUND_ERRORS.SSE, 'a stream frame carried non-JSON data', { event: frame.event });
  }
}

export function createSessionStream(opts = {}) {
  const { transport, session } = opts ?? {};
  if (!transport || typeof transport.stream !== 'function' || typeof transport.request !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the stream client needs a transport');
  }
  assertSessionHandle(session);

  async function sync({ lastEventId = null, onEvent = null } = {}) {
    if (lastEventId !== null && (typeof lastEventId !== 'string' || !/^\d+$/.test(lastEventId))) {
      fail(PLAYGROUND_ERRORS.CURSOR, 'Last-Event-ID is a cursor (a non-negative integer string)', { lastEventId });
    }
    const response = await transport.stream({ path: STREAM_ROUTES.stream, session, lastEventId });
    let views = {};
    // A resume starts where its cursor stands; the server replays strictly
    // after it, so the first delta it sends must be cursor + 1.
    let lsn = lastEventId === null ? 0 : Number(lastEventId);
    let cursor = lastEventId;
    let resync = null;
    let ended = false;
    let applied = 0;
    const emit = (event) => {
      if (onEvent) onEvent(event);
    };

    await decodeSseStream(response.body, (rawFrame) => {
      if (resync !== null) return;
      // The decoder reports the retained last event id, which is '' before the
      // first `id:` field; an empty id means the frame carried none.
      const frame = { ...rawFrame, id: rawFrame.id === '' ? undefined : rawFrame.id };
      const name = frame.event.toLowerCase();
      if (!STREAM_EVENTS.includes(name)) {
        fail(PLAYGROUND_ERRORS.SSE, `unknown stream event ${frame.event}`, { event: frame.event });
      }
      const data = parseFrame(frame);
      if (name === 'state_snapshot') {
        if (!isPlainObject(data) || !Number.isInteger(data.lsn) || data.lsn < 0 || !isPlainObject(data.views)) {
          fail(PLAYGROUND_ERRORS.SSE, 'state_snapshot carries {lsn, views, digest}');
        }
        if (frame.id !== undefined && frame.id !== String(data.lsn)) {
          resync = PLAYGROUND_ERRORS.RESYNC;
          return;
        }
        views = clone(data.views);
        lsn = data.lsn;
        if (frame.id !== undefined) cursor = frame.id;
        else if (data.lsn === 0) cursor = null;
        emit({ event: 'state_snapshot', lsn, views });
        return;
      }
      if (name === 'state_delta') {
        const valid = isPlainObject(data) && Number.isInteger(data.seq) && data.seq >= 1
          && data.type === 'ViewUpdated' && nonEmpty(data.viewId) && 'payload' in data;
        if (!valid) fail(PLAYGROUND_ERRORS.SSE, 'state_delta carries a ViewUpdated event', { data });
        if (frame.id !== undefined && frame.id !== String(data.seq)) {
          resync = PLAYGROUND_ERRORS.RESYNC;
          return;
        }
        if (data.seq <= lsn) return; // duplicate delivery: already folded
        if (data.seq !== lsn + 1) {
          resync = PLAYGROUND_ERRORS.RESYNC;
          return;
        }
        lsn = data.seq;
        views = { ...views, [data.viewId]: clone(data.payload) };
        cursor = frame.id ?? String(data.seq);
        applied += 1;
        emit({ event: 'state_delta', seq: lsn, viewId: data.viewId, payload: views[data.viewId] });
        return;
      }
      if (!isPlainObject(data) || !Number.isInteger(data.asOfLsn) || data.asOfLsn < 0) {
        fail(PLAYGROUND_ERRORS.SSE, 'end carries {asOfLsn}');
      }
      ended = true;
      if (data.asOfLsn !== lsn) resync = PLAYGROUND_ERRORS.RESYNC;
    });

    return { resync: resync !== null, reason: resync, views, lsn, cursor, ended, applied };
  }

  async function fetchView({ viewId } = {}) {
    if (!nonEmpty(viewId)) fail(PLAYGROUND_ERRORS.VIEW, 'fetchView needs a viewId');
    const body = await transport.request({
      method: 'GET',
      path: `${STREAM_ROUTES.snapshot}${encodeURIComponent(viewId)}`,
      session,
    });
    const snapshot = isPlainObject(body) ? body.snapshot : null;
    if (!isPlainObject(snapshot) || snapshot.viewId !== viewId || !Number.isInteger(snapshot.lsn) || !('payload' in snapshot)) {
      fail(PLAYGROUND_ERRORS.VIEW, 'a view snapshot carries {viewId, lsn, payload, digest}', { viewId });
    }
    return snapshot;
  }

  async function postAction({ actionId, runId = null, resource = null, args = null } = {}) {
    if (!nonEmpty(actionId)) fail(PLAYGROUND_ERRORS.CONFIG, 'an action needs an id');
    return transport.request({
      method: 'POST',
      path: STREAM_ROUTES.actions,
      session,
      body: { actionId, runId, resource, args },
    });
  }

  async function answerInterrupt({ runId, interruptId, body } = {}) {
    if (!nonEmpty(runId) || !nonEmpty(interruptId)) {
      fail(PLAYGROUND_ERRORS.ANSWER, 'answering needs a runId and an interruptId');
    }
    if (!isPlainObject(body)) fail(PLAYGROUND_ERRORS.ANSWER, 'an answer body is a plain object');
    return transport.request({
      method: 'POST',
      path: `/runs/${encodeURIComponent(runId)}/ask/${encodeURIComponent(interruptId)}/answer`,
      session,
      body,
    });
  }

  return { sync, fetchView, postAction, answerInterrupt };
}
