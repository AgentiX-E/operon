// The router: the only place a browser may talk to, and the four answers it
// gives.
//
// The gateway is a transport adapter over ports that already exist, so the
// interesting part is what it refuses:
//
//   1. a browser bearing a token         401; the gateway takes a session handle.
//   2. an action with no permit          403; the host's PDP decides.
//   3. an action carrying a policy       400; accepting a rule set here would make
//      or a decision                     the gateway a second authorization engine.
//   4. everything, when the capability   404; a gateway that is off must look like
//      is disabled                       one that was never deployed.
//
// The drafts route is the one browser-writable user state: a closed three-op
// request (list / set / delete) forwarded to the host's depersonalised draft
// port, so a reopened review finds its draft from another session or device.
//
// The stream is folded from one retained event list, which makes Last-Event-ID
// a cursor: resume replays strictly after it, a cursor older than the window
// falls back to a snapshot with a reason, and the snapshot endpoint and the
// stream end at the same digest.

import { CAPABILITIES } from '@agentix-e/operon-specs';
import { digestOf } from './hash.mjs';
import { VIEW_ERRORS } from './views.mjs';
import { ACTION_ERRORS } from './actions.mjs';

export { ACTION_ERRORS };

export const STREAM_ERRORS = {
  DISABLED: 'E_GATEWAY_DISABLED',
  CONFIG: 'E_GATEWAY_CONFIG_INVALID',
  SESSION: 'E_GATEWAY_SESSION_REQUIRED',
  SESSION_UNKNOWN: 'E_GATEWAY_SESSION_UNKNOWN',
  ROUTE: 'E_GATEWAY_ROUTE_UNKNOWN',
  TOKEN: 'E_GATEWAY_TOKEN_IN_BROWSER',
  NOT_AUTHORITY: 'E_GATEWAY_NOT_AUTHORITY',
  CURSOR: 'E_GATEWAY_CURSOR_UNKNOWN',
  INTERNAL: 'E_GATEWAY_INTERNAL',
};

export const GATEWAY_ROUTES = Object.freeze([
  Object.freeze({ method: 'POST', path: '/gateway/actions' }),
  Object.freeze({ method: 'GET', path: '/gateway/stream' }),
  Object.freeze({ method: 'GET', path: '/gateway/snapshot/{viewId}' }),
  Object.freeze({ method: 'POST', path: '/gateway/drafts' }),
]);

export const DRAFT_ERRORS = Object.freeze({
  UNWIRED: 'E_GATEWAY_DRAFTS_UNWIRED',
  INPUT: 'E_GATEWAY_DRAFTS_INPUT',
  LIMIT: 'E_GATEWAY_DRAFTS_LIMIT',
});

export const DRAFT_KEY_MAX = 240;
export const DRAFT_VALUE_MAX = 262144;

const DRAFT_KEY_CHARS = /^[A-Za-z0-9._:%~!*'()-]+$/;
const validDraftKey = (key) => typeof key === 'string'
  && key.length >= 1 && key.length <= DRAFT_KEY_MAX && DRAFT_KEY_CHARS.test(key);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const fail = (code, message, detail = {}) => Object.assign(new Error(message), { code, ...detail });

const sortedCapabilities = [...CAPABILITIES].sort();

/** Validate a four-key capability echo and report whether gateway is on. */
function gatewayEnabledFrom(capabilities) {
  if (typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    throw fail(STREAM_ERRORS.CONFIG, 'capabilities must be an object with the four capability keys', {});
  }
  const keys = Object.keys(capabilities).sort();
  if (keys.length !== sortedCapabilities.length || keys.some((k, i) => k !== sortedCapabilities[i])) {
    throw fail(STREAM_ERRORS.CONFIG, `capabilities must carry exactly ${CAPABILITIES.join(', ')}`, { keys });
  }
  if (Object.values(capabilities).some((v) => typeof v !== 'boolean')) {
    throw fail(STREAM_ERRORS.CONFIG, 'every capability flag must be boolean', {});
  }
  return capabilities.gateway === true;
}

/** Fold a retained event list into the view map it describes: last write wins. */
export function foldEvents(events = []) {
  const views = {};
  for (const event of events) {
    if (event.type === 'STATE_SNAPSHOT' || event.viewId === undefined) continue;
    views[event.viewId] = event.payload;
  }
  return views;
}

export class Gateway {
  #sessions = new Map();

  #actions = null;

  #drafts = null;

  #sessionsPort = null;

  constructor({ views, bus, state = null, enabled, capabilities = null, retain = 64, actions = null, drafts = null, sessions = null } = {}) {
    if (!views) throw fail(STREAM_ERRORS.CONFIG, 'a gateway needs a view registry', {});
    if (!bus) throw fail(STREAM_ERRORS.CONFIG, 'a gateway needs a linkage bus', {});
    if (!Number.isInteger(retain) || retain < 1) throw fail(STREAM_ERRORS.CONFIG, 'retain must be a positive integer', { retain });
    if (drafts !== null && (typeof drafts !== 'object' || typeof drafts.list !== 'function'
      || typeof drafts.set !== 'function' || typeof drafts.delete !== 'function')) {
      throw fail(STREAM_ERRORS.CONFIG, 'a drafts port provides list, set and delete', {});
    }
    if (sessions !== null && (typeof sessions !== 'object' || Array.isArray(sessions) || typeof sessions.get !== 'function')) {
      throw fail(STREAM_ERRORS.CONFIG, 'a sessions port provides get(handle)', {});
    }
    const active = capabilities === null ? (enabled ?? true) : gatewayEnabledFrom(capabilities);
    this.views = views;
    this.bus = bus;
    this.state = state;
    this.enabled = active;
    this.retain = retain;
    this.#actions = actions;
    this.#drafts = drafts;
    this.#sessionsPort = sessions;
  }

  openSession(sessionId) {
    this.bus.open(sessionId);
    if (!this.#sessions.has(sessionId)) this.#sessions.set(sessionId, { events: [] });
    return { sessionId };
  }

  /** A view changed. One retained copy for the cursor, one fan-out for the sockets. */
  push({ sessionId, viewId, payload }) {
    const session = this.#sessions.get(sessionId);
    if (!session) throw fail(STREAM_ERRORS.SESSION_UNKNOWN, `no session ${sessionId} is open`, { sessionId });
    const { seq } = this.bus.publish({ sessionId, event: { type: 'ViewUpdated', viewId, payload } });
    session.events.push({ seq, type: 'ViewUpdated', viewId, payload });
    if (session.events.length > this.retain) session.events.splice(0, session.events.length - this.retain);
    return { seq, digest: digestOf({ viewId, payload }) };
  }

  /** The whole world a client would need if it had no stream at all. */
  snapshot(sessionId = null) {
    const events = this.#eventsOf(this.#session(sessionId));
    const views = foldEvents(events);
    const lsn = events.length ? events[events.length - 1].seq : 0;
    return { lsn, views, digest: digestOf({ lsn, views }) };
  }

  snapshotOf(viewId, sessionId = null) {
    const all = this.snapshot(sessionId);
    if (!(viewId in all.views)) throw fail(VIEW_ERRORS.UNKNOWN, `no view ${viewId} has been pushed in this gateway`, { viewId, pushed: Object.keys(all.views).sort() });
    return { viewId, lsn: all.lsn, payload: all.views[viewId], digest: digestOf({ viewId, lsn: all.lsn, payload: all.views[viewId] }) };
  }

  /**
   * Open the stream at a cursor.
   *
   * `resume`   strictly after the cursor, from the retained window;
   * `snapshot` no cursor, or a cursor the window can no longer serve. The second
   *            case carries `reason`, because starting over and being too far
   *            behind are different operational facts.
   */
  openStream({ sessionId, lastEventId = null } = {}) {
    const session = this.#sessions.get(sessionId);
    if (!session) throw fail(STREAM_ERRORS.SESSION_UNKNOWN, `no session ${sessionId} is open`, { sessionId });

    if (lastEventId === null || lastEventId === undefined || lastEventId === '') {
      return { mode: 'snapshot', sessionId, snapshot: this.snapshot(sessionId), events: this.#eventsOf(session) };
    }

    const cursor = Number(lastEventId);
    if (!Number.isInteger(cursor) || cursor < 0) throw fail(STREAM_ERRORS.CURSOR, `${JSON.stringify(lastEventId)} is not a cursor`, { lastEventId });
    const oldest = session.events.length ? session.events[0].seq : 0;
    // The window starts at `oldest`; a client whose next wanted event is before
    // it is handed a snapshot with a reason rather than a replay with a hole.
    if (cursor + 1 < oldest) {
      return { mode: 'snapshot', sessionId, reason: STREAM_ERRORS.CURSOR, snapshot: this.snapshot(sessionId), events: this.#eventsOf(session) };
    }
    return {
      mode: 'resume',
      sessionId,
      events: this.#eventsOf(session).filter((e) => e.seq > cursor),
      // The end of a resume is the session's latest position, not the last
      // replayed event: a client that is already caught up (no replayed
      // events) or ahead of the log (cursor > latest) must see the real
      // position, so caught-up stays put and ahead triggers a resync.
      asOfLsn: session.events.length ? session.events[session.events.length - 1].seq : 0,
    };
  }

  handle({ method, path, headers = {}, body = null } = {}) {
    if (!this.enabled) return { status: 404, body: { code: STREAM_ERRORS.DISABLED } };
    if (typeof path !== 'string' || !path.startsWith('/gateway/')) return { status: 404, body: { code: STREAM_ERRORS.ROUTE } };

    if (headers.authorization || headers.Authorization) {
      return { status: 401, body: { code: STREAM_ERRORS.TOKEN, detail: 'the gateway takes a session handle, never a token' } };
    }

    const sessionId = headers['x-operon-session'];

    // Actions first, and they do not consult this process's open streams. An
    // approval does not require a live SSE connection; the action path resolves
    // the session against the host's session store, the authority for "who is
    // this", not against a socket this process happens to hold.
    if (method === 'POST' && path === '/gateway/actions') {
      return this.#actionsHandler({ headers, body });
    }

    if (!sessionId) return { status: 400, body: { code: STREAM_ERRORS.SESSION } };

    if (method === 'POST' && path === '/gateway/drafts') {
      if (!this.#sessionLive(sessionId)) {
        return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      }
      return this.#draftsHandler({ sessionId, body });
    }

    if (method === 'GET' && path === '/gateway/stream') {
      if (this.#liveSession(sessionId) === null) {
        return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      }
      const stream = this.openStream({ sessionId, lastEventId: headers['last-event-id'] ?? null });
      return { status: 200, body: stream, headers: { 'content-type': 'text/event-stream' } };
    }

    const snapshotPath = /^\/gateway\/snapshot\/([A-Za-z0-9._-]+)$/.exec(path);
    if (method === 'GET' && snapshotPath) {
      if (this.#liveSession(sessionId) === null) {
        return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      }
      try { return { status: 200, body: { snapshot: this.snapshotOf(snapshotPath[1], sessionId) } }; } catch (err) { return { status: 404, body: { code: err.code } }; }
    }

    // Any other session-addressed route still checks liveness, but without
    // opening a stream window for a route that does not serve one.
    if (!this.#sessionLive(sessionId)) {
      return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
    }
    return { status: 404, body: { code: STREAM_ERRORS.ROUTE } };
  }

  /**
   * User draft state through a closed three-operation request.
   *
   * The port receives the session handle and resolves it on the host side, so a
   * revoked user becomes a named 404 instead of an empty list. Every refusal
   * happens before the port is touched.
   */
  #draftsHandler({ sessionId, body }) {
    if (!this.#drafts) return { status: 501, body: { code: DRAFT_ERRORS.UNWIRED } };
    if (!isPlainObject(body)) {
      return { status: 400, body: { code: DRAFT_ERRORS.INPUT, detail: 'a draft request is a JSON object' } };
    }
    const op = body.op;
    if (op !== 'list' && op !== 'set' && op !== 'delete') {
      return { status: 400, body: { code: DRAFT_ERRORS.INPUT, detail: 'a draft operation is list, set or delete', op: op ?? null } };
    }
    const allowed = op === 'list' ? ['op'] : (op === 'set' ? ['key', 'op', 'value'] : ['key', 'op']);
    const extra = Object.keys(body).filter((name) => !allowed.includes(name)).sort();
    if (extra.length > 0) {
      return { status: 400, body: { code: DRAFT_ERRORS.INPUT, detail: `a ${op} request carries only ${allowed.join(', ')}`, extra } };
    }
    if (op === 'list') {
      const state = this.#drafts.list(sessionId);
      if (state === null) return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      return {
        status: 200,
        body: { revision: state.revision, entries: state.entries, tombstones: state.tombstones },
      };
    }
    if (!validDraftKey(body.key)) {
      return { status: 400, body: { code: DRAFT_ERRORS.INPUT, detail: `a draft key is 1..${DRAFT_KEY_MAX} characters of [A-Za-z0-9._:%~!*'()-]` } };
    }
    if (op === 'delete') {
      const deleted = this.#drafts.delete(sessionId, body.key);
      if (deleted === null) return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      return { status: 200, body: { deleted, key: body.key } };
    }
    if (typeof body.value !== 'string') {
      return { status: 400, body: { code: DRAFT_ERRORS.INPUT, detail: 'a draft value is a string' } };
    }
    if (body.value.length > DRAFT_VALUE_MAX) {
      return {
        status: 413,
        body: { code: DRAFT_ERRORS.LIMIT, detail: `a draft value holds at most ${DRAFT_VALUE_MAX} characters`, limit: DRAFT_VALUE_MAX },
      };
    }
    const stored = this.#drafts.set(sessionId, body.key, body.value);
    if (stored === null) return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
    if (!stored) {
      return { status: 409, body: { code: DRAFT_ERRORS.LIMIT, detail: 'the draft store holds too many keys for this user' } };
    }
    return { status: 200, body: { stored: true, key: body.key } };
  }

  /**
   * The one route that is not a projection.
   *
   * The refusals live here as well as in `actions.mjs` on purpose: a body that
   * carries `decision` must be refused even by a deployment that forgot to wire
   * the port.
   */
  #actionsHandler({ headers, body }) {
    if (body && 'policy' in body) return { status: 400, body: { code: STREAM_ERRORS.NOT_AUTHORITY } };
    if (body && ('decision' in body || 'effect' in body)) {
      return { status: 400, body: { code: STREAM_ERRORS.NOT_AUTHORITY, detail: 'the browser may not supply a decision' } };
    }
    if (!this.#actions) return { status: 500, body: { code: ACTION_ERRORS.UNWIRED, detail: 'no policy engine and dispatcher are wired into this gateway' } };
    return this.#actions.post({ headers, body });
  }

  /**
   * Whether the session is allowed to cross the gateway at all: a wired port
   * decides, otherwise the local table does. A handle the port stops resolving
   * loses its retained window here even on a route that never reads it.
   */
  #portAllows(sessionId, local) {
    if (this.#sessionsPort === null) return local !== null;
    if (this.#sessionsPort.get(sessionId)) return true;
    if (local !== null) this.#sessions.delete(sessionId);
    return false;
  }

  /** Liveness only; never opens or adopts a stream window. */
  #sessionLive(sessionId) {
    return this.#portAllows(sessionId, this.#sessions.get(sessionId) ?? null);
  }

  /**
   * The local window for a session, verified against the injected liveness
   * port when one is wired. A revoked or expired session is refused even if
   * this process opened it earlier, and its retained window is dropped; a live
   * session this process has not seen (after a restart) gets a fresh window.
   */
  #liveSession(sessionId) {
    const local = this.#sessions.get(sessionId) ?? null;
    if (!this.#portAllows(sessionId, local)) return null;
    if (local !== null) return local;
    this.bus.open(sessionId);
    const opened = { events: [] };
    this.#sessions.set(sessionId, opened);
    return opened;
  }

  #eventsOf(session) {
    return session ? session.events : [];
  }

  /**
   * The session a session-less call means: the first id in sorted order when
   * there are more, so a snapshot does not depend on iteration order.
   */
  #session(sessionId) {
    if (sessionId) return this.#sessions.get(sessionId) ?? null;
    const ids = [...this.#sessions.keys()].sort();
    return ids.length ? this.#sessions.get(ids[0]) : null;
  }
}
