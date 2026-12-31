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

import {
  CAPABILITIES, OAUTH_PROTECTED_RESOURCE_PATH, buildBearerChallenge, normalizeProtectedResourceMetadata,
  normalizeScopes, protectedResourceMetadataUrl, normalizeObservabilityQuery, OBSERVABILITY_STREAM_SCHEMA,
} from '@agentix-e/operon-specs';
import type { AuthChallengeError, ProtectedResourceInput, ProtectedResourceMetadata } from '@agentix-e/operon-specs';
import { digestOf } from './hash.js';
import { VIEW_ERRORS } from './views.js';
import type { ViewRegistry } from './views.js';
import { ACTION_ERRORS } from './actions.js';
import type { ActionPath } from './actions.js';
import type { BusEvent, LinkageBus } from './bus.js';
import { gatewayError as fail } from './errors.js';
import {
  OBSERVABILITY_ERRORS, OBSERVABILITY_ROUTE, OBSERVABILITY_STREAM_ROUTE, isObservabilityPort,
  isObservabilityStreamUpdate, isObservabilityWatch,
} from './observability.js';
import type { ObservabilityPort, ObservabilityStreamUpdate, ObservabilityWatch } from './observability.js';

export { ACTION_ERRORS };

export const STREAM_ERRORS = Object.freeze({
  DISABLED: 'E_GATEWAY_DISABLED',
  CONFIG: 'E_GATEWAY_CONFIG_INVALID',
  SESSION: 'E_GATEWAY_SESSION_REQUIRED',
  SESSION_UNKNOWN: 'E_GATEWAY_SESSION_UNKNOWN',
  ROUTE: 'E_GATEWAY_ROUTE_UNKNOWN',
  TOKEN: 'E_GATEWAY_TOKEN_IN_BROWSER',
  NOT_AUTHORITY: 'E_GATEWAY_NOT_AUTHORITY',
  CURSOR: 'E_GATEWAY_CURSOR_UNKNOWN',
  INTERNAL: 'E_GATEWAY_INTERNAL',
} as const);

export const GATEWAY_AUTH_REALM = 'operon-gateway' as const;

export const GATEWAY_ROUTES = Object.freeze([
  Object.freeze({ method: 'POST', path: '/gateway/actions' }),
  Object.freeze({ method: 'GET', path: '/gateway/stream' }),
  Object.freeze({ method: 'GET', path: '/gateway/snapshot/{viewId}' }),
  Object.freeze({ method: 'POST', path: '/gateway/drafts' }),
  Object.freeze({ method: 'GET', path: OBSERVABILITY_ROUTE }),
  Object.freeze({ method: 'GET', path: OBSERVABILITY_STREAM_ROUTE }),
  Object.freeze({ method: 'POST', path: '/gateway/agent/delegate' }),
  Object.freeze({ method: 'GET', path: OAUTH_PROTECTED_RESOURCE_PATH }),
] as const);

export const DRAFT_ERRORS = Object.freeze({
  UNWIRED: 'E_GATEWAY_DRAFTS_UNWIRED',
  INPUT: 'E_GATEWAY_DRAFTS_INPUT',
  LIMIT: 'E_GATEWAY_DRAFTS_LIMIT',
} as const);

export const DRAFT_KEY_MAX = 240;
export const DRAFT_VALUE_MAX = 262144;

export const DELEGATE_ERRORS = Object.freeze({
  UNWIRED: 'E_GATEWAY_DELEGATE_UNWIRED',
  INPUT: 'E_GATEWAY_DELEGATE_INPUT',
  FAILED: 'E_GATEWAY_DELEGATE_FAILED',
  TRANSPORT: 'E_GATEWAY_DELEGATE_TRANSPORT',
} as const);

export interface AgentDelegateRequest {
  readonly opId: string;
  readonly runId: string;
  readonly pc: number;
  readonly step: Readonly<Record<string, unknown>>;
  readonly effect: Readonly<Record<string, unknown>>;
}

export interface AgentDelegatePort {
  delegate(request: AgentDelegateRequest, sessionId: string): Promise<unknown> | unknown;
}

export interface DraftState {
  revision: number;
  entries: Record<string, string>;
  tombstones: Record<string, number>;
}

export interface DraftsPort {
  list(sessionId: string): DraftState | null;
  set(sessionId: string, key: string, value: string): boolean | null;
  delete(sessionId: string, key: string): boolean | null;
}

export interface SessionsPort {
  get(handle: string): unknown | null;
}

export interface Capabilities {
  agent: boolean;
  sandbox: boolean;
  skills: boolean;
  gateway: boolean;
}

export interface StreamSnapshot {
  lsn: number;
  views: Record<string, unknown>;
  digest: string;
}

export interface SnapshotStream {
  mode: 'snapshot';
  sessionId: string;
  reason?: string;
  snapshot: StreamSnapshot;
  events: BusEvent[];
}

export interface ResumeStream {
  mode: 'resume';
  sessionId: string;
  events: BusEvent[];
  asOfLsn: number;
}

export type GatewayStream = SnapshotStream | ResumeStream;

export interface GatewayRequest {
  method?: string | undefined;
  path?: unknown;
  headers?: Record<string, string | undefined>;
  body?: unknown;
  /** Parsed URL query: one string per key, or an array for a repeated key. */
  query?: Record<string, string | readonly string[]>;
}

export interface GatewayResponse {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
  /**
   * A long-lived update stream for transports that can pump frames. When
   * present the adapter writes `frames()` and never serialises `body`.
   */
  live?: GatewayLiveStream;
}

export interface GatewayLiveStream {
  frames(): AsyncIterable<ObservabilityStreamUpdate>;
  close(): void;
}

export interface GatewayOptions {
  views?: ViewRegistry | null;
  bus?: LinkageBus | null;
  state?: unknown;
  enabled?: boolean | undefined;
  capabilities?: unknown;
  retain?: number | undefined;
  actions?: ActionPath | null | undefined;
  drafts?: unknown;
  sessions?: unknown;
  settle?: unknown;
  agentDelegate?: unknown;
  observability?: unknown;
  protectedResource?: ProtectedResourceInput | null | undefined;
}

export interface OpenStreamInput {
  sessionId?: string;
  lastEventId?: string | number | null | undefined;
}

export interface FoldableEvent {
  type: string;
  seq?: number;
  viewId?: string;
  payload?: unknown;
  [key: string]: unknown;
}

interface SessionWindow {
  events: BusEvent[];
}

const DRAFT_KEY_CHARS = /^[A-Za-z0-9._:%~!*'()-]+$/;
const validDraftKey = (key: unknown): key is string => typeof key === 'string'
  && key.length >= 1 && key.length <= DRAFT_KEY_MAX && DRAFT_KEY_CHARS.test(key);
const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isHex64 = (value: string): boolean => {
  if (value.length !== 64) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const digit = (code >= 48 && code <= 57) || (code >= 97 && code <= 102);
    if (!digit) return false;
  }
  return true;
};

/** Validate the closed delegate envelope structurally; return a refusal reason or null. */
function delegateRequestInvalid(body: Record<string, unknown>): string | null {
  if (typeof body.opId !== 'string' || !isHex64(body.opId)) return 'opId is 64 lowercase hex characters';
  if (typeof body.runId !== 'string' || body.runId.trim().length === 0) return 'runId is a non-empty string';
  if (typeof body.pc !== 'number' || !Number.isInteger(body.pc) || body.pc < 0) return 'pc is a non-negative integer';
  if (!isPlainObject(body.step)) return 'step is an object';
  if (!isPlainObject(body.effect)) return 'effect is an object';
  return null;
}


const sortedCapabilities = [...CAPABILITIES].sort();

/** Validate a four-key capability echo and report whether gateway is on. */
function gatewayEnabledFrom(capabilities: unknown): boolean {
  if (typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    throw fail(STREAM_ERRORS.CONFIG, 'capabilities must be an object with the four capability keys', {});
  }
  const record = capabilities as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== sortedCapabilities.length || keys.some((key, index) => key !== sortedCapabilities[index])) {
    throw fail(STREAM_ERRORS.CONFIG, `capabilities must carry exactly ${CAPABILITIES.join(', ')}`, { keys });
  }
  if (Object.values(record).some((value) => typeof value !== 'boolean')) {
    throw fail(STREAM_ERRORS.CONFIG, 'every capability flag must be boolean', {});
  }
  return record.gateway === true;
}

/** Fold a retained event list into the view map it describes: last write wins. */
export function foldEvents(events: readonly FoldableEvent[] = []): Record<string, unknown> {
  const views: Record<string, unknown> = {};
  for (const event of events) {
    if (event.type === 'STATE_SNAPSHOT' || event.viewId === undefined) continue;
    views[event.viewId] = event.payload;
  }
  return views;
}

export class Gateway {
  readonly views: ViewRegistry;
  readonly bus: LinkageBus;
  readonly state: unknown;
  readonly enabled: boolean;
  readonly retain: number;
  readonly protectedResource: ProtectedResourceMetadata | null;
  readonly resourceMetadataUrl: string | null;

  #sessions = new Map<string, SessionWindow>();
  #actions: ActionPath | null;
  #drafts: DraftsPort | null;
  #sessionsPort: SessionsPort | null;
  #settle: (() => Promise<void> | void) | null;
  #agentDelegate: AgentDelegatePort | null;
  #observability: ObservabilityPort | null;

  constructor(options: GatewayOptions = {}) {
    const {
      views, bus, state = null, enabled, capabilities = null, retain = 64,
      actions = null, drafts = null, sessions = null, settle = null, agentDelegate = null,
      observability = null, protectedResource = null,
    } = options;
    if (!views) throw fail(STREAM_ERRORS.CONFIG, 'a gateway needs a view registry', {});
    if (!bus) throw fail(STREAM_ERRORS.CONFIG, 'a gateway needs a linkage bus', {});
    if (!Number.isInteger(retain) || retain < 1) throw fail(STREAM_ERRORS.CONFIG, 'retain must be a positive integer', { retain });
    if (drafts !== null && (typeof drafts !== 'object' || typeof (drafts as DraftsPort).list !== 'function'
      || typeof (drafts as DraftsPort).set !== 'function' || typeof (drafts as DraftsPort).delete !== 'function')) {
      throw fail(STREAM_ERRORS.CONFIG, 'a drafts port provides list, set and delete', {});
    }
    if (sessions !== null && (typeof sessions !== 'object' || Array.isArray(sessions) || typeof (sessions as SessionsPort).get !== 'function')) {
      throw fail(STREAM_ERRORS.CONFIG, 'a sessions port provides get(handle)', {});
    }
    if (settle !== null && typeof settle !== 'function') {
      throw fail(STREAM_ERRORS.CONFIG, 'a gateway settle hook is a function when present', {});
    }
    if (agentDelegate !== null && (typeof agentDelegate !== 'object' || Array.isArray(agentDelegate)
      || typeof (agentDelegate as AgentDelegatePort).delegate !== 'function')) {
      throw fail(STREAM_ERRORS.CONFIG, 'an agent delegate port provides delegate(request, sessionId)', {});
    }
    if (observability !== null && !isObservabilityPort(observability)) {
      throw fail(STREAM_ERRORS.CONFIG, 'an observability port provides snapshot(sessionId)', {});
    }
    const metadata = protectedResource === null
      ? null
      : normalizeProtectedResourceMetadata(protectedResource);
    if (protectedResource !== null && metadata === null) {
      throw fail(STREAM_ERRORS.CONFIG, 'protectedResource must be a closed RFC 9728 resource description', {});
    }
    const active = capabilities === null ? (enabled ?? true) : gatewayEnabledFrom(capabilities);
    this.views = views;
    this.bus = bus;
    this.state = state;
    this.enabled = active;
    this.retain = retain;
    this.protectedResource = metadata;
    this.resourceMetadataUrl = metadata === null ? null : protectedResourceMetadataUrl(metadata.resource);
    this.#actions = actions;
    this.#drafts = drafts === null ? null : (drafts as DraftsPort);
    this.#sessionsPort = sessions === null ? null : (sessions as SessionsPort);
    this.#settle = settle === null ? null : (settle as () => Promise<void> | void);
    this.#agentDelegate = agentDelegate === null ? null : (agentDelegate as AgentDelegatePort);
    this.#observability = observability === null ? null : (observability as ObservabilityPort);
  }

  /**
   * The host's commit barrier. A host whose stores write through an
   * asynchronous port injects `settle` here so the HTTP edge can await it
   * before answering a POST; without one this resolves immediately.
   */
  async settle(): Promise<void> {
    if (this.#settle !== null) await this.#settle();
  }

  openSession(sessionId: string): { sessionId: string } {
    this.bus.open(sessionId);
    if (!this.#sessions.has(sessionId)) this.#sessions.set(sessionId, { events: [] });
    return { sessionId };
  }

  /** A view changed. One retained copy for the cursor, one fan-out for the sockets. */
  push({ sessionId, viewId, payload }: { sessionId: string; viewId: string; payload: unknown }): { seq: number; digest: string } {
    const session = this.#sessions.get(sessionId);
    if (!session) throw fail(STREAM_ERRORS.SESSION_UNKNOWN, `no session ${sessionId} is open`, { sessionId });
    const { seq } = this.bus.publish({ sessionId, event: { type: 'ViewUpdated', viewId, payload } });
    session.events.push({ seq, type: 'ViewUpdated', viewId, payload });
    if (session.events.length > this.retain) session.events.splice(0, session.events.length - this.retain);
    return { seq, digest: digestOf({ viewId, payload }) };
  }

  /** The whole world a client would need if it had no stream at all. */
  snapshot(sessionId: string | null = null): StreamSnapshot {
    const events = this.#eventsOf(this.#session(sessionId));
    const views = foldEvents(events);
    const last = events[events.length - 1];
    const lsn = last ? last.seq : 0;
    return { lsn, views, digest: digestOf({ lsn, views }) };
  }

  snapshotOf(viewId: string, sessionId: string | null = null): { viewId: string; lsn: number; payload: unknown; digest: string } {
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
  openStream({ sessionId, lastEventId = null }: OpenStreamInput = {}): GatewayStream {
    const session = this.#sessions.get(sessionId as string);
    if (!session) throw fail(STREAM_ERRORS.SESSION_UNKNOWN, `no session ${String(sessionId)} is open`, { sessionId });
    const sid = sessionId as string;

    if (lastEventId === null || lastEventId === undefined || lastEventId === '') {
      return { mode: 'snapshot', sessionId: sid, snapshot: this.snapshot(sid), events: this.#eventsOf(session) };
    }

    const cursor = Number(lastEventId);
    if (!Number.isInteger(cursor) || cursor < 0) throw fail(STREAM_ERRORS.CURSOR, `${JSON.stringify(lastEventId)} is not a cursor`, { lastEventId });
    const first = session.events[0];
    const oldest = first ? first.seq : 0;
    // The window starts at `oldest`; a client whose next wanted event is before
    // it is handed a snapshot with a reason rather than a replay with a hole.
    if (cursor + 1 < oldest) {
      return { mode: 'snapshot', sessionId: sid, reason: STREAM_ERRORS.CURSOR, snapshot: this.snapshot(sid), events: this.#eventsOf(session) };
    }
    const lastEvent = session.events[session.events.length - 1];
    return {
      mode: 'resume',
      sessionId: sid,
      events: this.#eventsOf(session).filter((event) => event.seq > cursor),
      // The end of a resume is the session's latest position, not the last
      // replayed event: a client that is already caught up (no replayed
      // events) or ahead of the log (cursor > latest) must see the real
      // position, so caught-up stays put and ahead triggers a resync.
      asOfLsn: lastEvent ? lastEvent.seq : 0,
    };
  }

  /**
   * Async router for host-authoritative effects. Only the delegate route
   * needs a port round trip; every other route keeps the synchronous answer
   * of `handle()` so the browser-facing read paths never wait on host work.
   */
  async handleAsync(request: GatewayRequest = {}): Promise<GatewayResponse> {
    if (request.method === 'POST' && request.path === '/gateway/agent/delegate') {
      return this.#delegateHandler(request);
    }
    return this.handle(request);
  }

  /** RFC 6750 challenge headers anchored to this gateway's metadata document. */
  #challenge(
    error: AuthChallengeError, errorDescription?: string, scope?: readonly string[],
  ): Record<string, string> {
    const metadataUrl = this.resourceMetadataUrl;
    return {
      'www-authenticate': buildBearerChallenge({
        realm: GATEWAY_AUTH_REALM,
        error,
        ...(errorDescription === undefined ? {} : { errorDescription }),
        ...(scope === undefined ? {} : { scope }),
        ...(metadataUrl === null ? {} : { resourceMetadata: metadataUrl }),
      }),
    };
  }

  /** Attach a bearer challenge to a token refusal or a scoped action denial. */
  #actionResponse(response: { status: number; body: Record<string, unknown> }): GatewayResponse {
    if (response.status === 401) {
      return {
        status: response.status,
        body: response.body,
        headers: this.#challenge('invalid_token', 'the gateway takes a session handle, never a token'),
      };
    }
    if (response.status === 403) {
      const scopes = normalizeScopes(response.body.requiredScopes);
      if (scopes !== null) {
        return {
          status: response.status,
          body: response.body,
          headers: this.#challenge('insufficient_scope', undefined, scopes),
        };
      }
    }
    return { status: response.status, body: response.body };
  }

  handle({ method, path, headers = {}, body = null, query }: GatewayRequest = {}): GatewayResponse {
    if (!this.enabled) return { status: 404, body: { code: STREAM_ERRORS.DISABLED } };
    if (typeof path !== 'string' || !path.startsWith('/gateway/')) {
      if (method === 'GET' && path === OAUTH_PROTECTED_RESOURCE_PATH && this.protectedResource !== null) {
        return { status: 200, body: this.protectedResource as unknown as Record<string, unknown> };
      }
      return { status: 404, body: { code: STREAM_ERRORS.ROUTE } };
    }

    if (headers.authorization || headers.Authorization) {
      return {
        status: 401,
        body: { code: STREAM_ERRORS.TOKEN, detail: 'the gateway takes a session handle, never a token' },
        headers: this.#challenge('invalid_token', 'the gateway takes a session handle, never a token'),
      };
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

    if (method === 'POST' && path === '/gateway/agent/delegate') {
      return { status: 501, body: { code: DELEGATE_ERRORS.UNWIRED, detail: 'use handleAsync for the delegate route' } };
    }

    if (method === 'POST' && path === '/gateway/drafts') {
      if (!this.#sessionLive(sessionId)) {
        return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      }
      return this.#draftsHandler({ sessionId, body });
    }

    if (method === 'GET' && path === OBSERVABILITY_ROUTE) {
      if (!this.#sessionLive(sessionId)) {
        return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      }
      const port = this.#observability;
      if (port === null) return { status: 501, body: { code: OBSERVABILITY_ERRORS.UNWIRED } };
      if (query === undefined || Object.keys(query).length === 0) {
        return this.#observabilityAnswer(() => port.snapshot(sessionId));
      }
      const normalized = normalizeObservabilityQuery(query);
      if (normalized === null) return { status: 400, body: { code: OBSERVABILITY_ERRORS.QUERY } };
      const answer = normalized.format === null ? port.page : port.exportAudit;
      if (typeof answer !== 'function') {
        return { status: 501, body: { code: OBSERVABILITY_ERRORS.QUERY_UNWIRED } };
      }
      return this.#observabilityAnswer(() => answer.call(port, sessionId, normalized));
    }

    if (method === 'GET' && path === OBSERVABILITY_STREAM_ROUTE) {
      if (!this.#sessionLive(sessionId)) {
        return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      }
      const port = this.#observability;
      if (port === null) return { status: 501, body: { code: OBSERVABILITY_ERRORS.UNWIRED } };
      const raw: Record<string, unknown> = query === undefined ? {} : { ...query };
      const lastEventId = headers['last-event-id'];
      if (typeof lastEventId === 'string' && lastEventId !== '') {
        if (raw.cursor !== undefined && raw.cursor !== lastEventId) {
          return { status: 400, body: { code: OBSERVABILITY_ERRORS.QUERY } };
        }
        raw.cursor = lastEventId;
      }
      const normalized = normalizeObservabilityQuery(raw);
      if (normalized === null || normalized.format !== null) {
        return { status: 400, body: { code: OBSERVABILITY_ERRORS.QUERY } };
      }
      const watch = port.watch;
      if (typeof watch !== 'function') {
        return { status: 501, body: { code: OBSERVABILITY_ERRORS.STREAM_UNWIRED } };
      }
      return this.#observabilityStreamAnswer(() => watch.call(port, sessionId, normalized));
    }

    if (method === 'GET' && path === '/gateway/stream') {
      if (this.#liveSession(sessionId) === null) {
        return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      }
      const stream = this.openStream({ sessionId, lastEventId: headers['last-event-id'] ?? null });
      return { status: 200, body: stream as unknown as Record<string, unknown>, headers: { 'content-type': 'text/event-stream' } };
    }

    const snapshotPath = /^\/gateway\/snapshot\/([A-Za-z0-9._-]+)$/.exec(path);
    if (method === 'GET' && snapshotPath) {
      if (this.#liveSession(sessionId) === null) {
        return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      }
      try {
        return { status: 200, body: { snapshot: this.snapshotOf(snapshotPath[1] as string, sessionId) } };
      } catch (err) {
        return { status: 404, body: { code: (err as { code?: string }).code } };
      }
    }

    // Any other session-addressed route still checks liveness, but without
    // opening a stream window for a route that does not serve one.
    if (!this.#sessionLive(sessionId)) {
      return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
    }
    return { status: 404, body: { code: STREAM_ERRORS.ROUTE } };
  }

  /** One port answer: a throwing or non-object value is an internal refusal. */
  #observabilityAnswer(read: () => unknown): GatewayResponse {
    let value: unknown;
    try {
      value = read();
    } catch {
      return { status: 500, body: { code: STREAM_ERRORS.INTERNAL } };
    }
    if (!isPlainObject(value)) return { status: 500, body: { code: STREAM_ERRORS.INTERNAL } };
    return { status: 200, body: value };
  }

  /** One live stream: a closed response head plus a validated frame iterator. */
  #observabilityStreamAnswer(open: () => unknown): GatewayResponse {
    let handle: unknown;
    try {
      handle = open();
    } catch {
      return { status: 500, body: { code: STREAM_ERRORS.INTERNAL } };
    }
    if (!isObservabilityWatch(handle)) return { status: 500, body: { code: STREAM_ERRORS.INTERNAL } };
    const watch = handle;
    return {
      status: 200,
      body: { schema: OBSERVABILITY_STREAM_SCHEMA },
      headers: { 'content-type': 'text/event-stream' },
      live: {
        frames: () => this.#observabilityFrames(watch),
        close: () => { watch.close(); },
      },
    };
  }

  /** Yield only closed host updates; a misbehaving port ends the stream. */
  async *#observabilityFrames(watch: ObservabilityWatch): AsyncGenerator<ObservabilityStreamUpdate> {
    for await (const update of watch) {
      if (!isObservabilityStreamUpdate(update)) {
        throw fail(STREAM_ERRORS.INTERNAL, 'observability stream updates are audit_page or reset frames', {});
      }
      yield update;
    }
  }

  /**
   * The server-authoritative delegate route. The browser sends one host
   * request keyed by its idempotency `opId`; the gateway resolves the session
   * handle, validates the envelope, and forwards to the host's delegate port.
   * A missing port is a wiring refusal, never a silent success.
   */
  async #delegateHandler({ headers = {}, body = null }: GatewayRequest): Promise<GatewayResponse> {
    if (!this.enabled) return { status: 404, body: { code: STREAM_ERRORS.DISABLED } };
    if (headers.authorization || headers.Authorization) {
      return {
        status: 401,
        body: { code: STREAM_ERRORS.TOKEN, detail: 'the gateway takes a session handle, never a token' },
        headers: this.#challenge('invalid_token', 'the gateway takes a session handle, never a token'),
      };
    }
    const sessionId = headers['x-operon-session'];
    if (!sessionId) return { status: 400, body: { code: STREAM_ERRORS.SESSION } };
    if (!this.#sessionLive(sessionId)) return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
    const port = this.#agentDelegate;
    if (port === null) return { status: 501, body: { code: DELEGATE_ERRORS.UNWIRED } };
    if (!isPlainObject(body)) {
      return { status: 400, body: { code: DELEGATE_ERRORS.INPUT, detail: 'a delegate request is a JSON object' } };
    }
    const allowed = ['effect', 'opId', 'pc', 'runId', 'step'];
    const keys = Object.keys(body).sort();
    if (keys.length !== allowed.length || keys.some((key, index) => key !== allowed[index])) {
      return { status: 400, body: { code: DELEGATE_ERRORS.INPUT, detail: 'a delegate request carries opId, runId, pc, step and effect', keys } };
    }
    const invalid = delegateRequestInvalid(body);
    if (invalid !== null) return { status: 400, body: { code: DELEGATE_ERRORS.INPUT, detail: invalid } };
    let result: unknown;
    try {
      result = await port.delegate(body as unknown as AgentDelegateRequest, sessionId);
    } catch {
      return { status: 502, body: { code: DELEGATE_ERRORS.FAILED, detail: 'the delegate port raised' } };
    }
    if (!isPlainObject(result) || typeof result.ok !== 'boolean') {
      return { status: 502, body: { code: DELEGATE_ERRORS.FAILED, detail: 'the delegate port returned a non-envelope result' } };
    }
    if (result.ok === false && (typeof result.code !== 'string' || result.code.trim().length === 0)) {
      return { status: 502, body: { code: DELEGATE_ERRORS.FAILED, detail: 'a refused delegate result carries a non-empty code' } };
    }
    return { status: 200, body: result };
  }

  /**
   * User draft state through a closed three-operation request.
   *
   * The port receives the session handle and resolves it on the host side, so a
   * revoked user becomes a named 404 instead of an empty list. Every refusal
   * happens before the port is touched.
   */
  #draftsHandler({ sessionId, body }: { sessionId: string; body: unknown }): GatewayResponse {
    const drafts = this.#drafts as DraftsPort;
    if (!drafts) return { status: 501, body: { code: DRAFT_ERRORS.UNWIRED } };
    if (!isPlainObject(body)) {
      return { status: 400, body: { code: DRAFT_ERRORS.INPUT, detail: 'a draft request is a JSON object' } };
    }
    const op = body.op;
    if (op !== 'list' && op !== 'set' && op !== 'delete') {
      return { status: 400, body: { code: DRAFT_ERRORS.INPUT, detail: 'a draft operation is list, set or delete', op: op ?? null } };
    }
    const allowed: string[] = op === 'list' ? ['op'] : (op === 'set' ? ['key', 'op', 'value'] : ['key', 'op']);
    const extra = Object.keys(body).filter((name) => !allowed.includes(name)).sort();
    if (extra.length > 0) {
      return { status: 400, body: { code: DRAFT_ERRORS.INPUT, detail: `a ${op} request carries only ${allowed.join(', ')}`, extra } };
    }
    if (op === 'list') {
      const state = drafts.list(sessionId);
      if (state === null) return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      return {
        status: 200,
        body: { revision: state.revision, entries: state.entries, tombstones: state.tombstones },
      };
    }
    const key = body.key;
    if (!validDraftKey(key)) {
      return { status: 400, body: { code: DRAFT_ERRORS.INPUT, detail: `a draft key is 1..${DRAFT_KEY_MAX} characters of [A-Za-z0-9._:%~!*'()-]` } };
    }
    if (op === 'delete') {
      const deleted = drafts.delete(sessionId, key);
      if (deleted === null) return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
      return { status: 200, body: { deleted, key } };
    }
    const value = body.value;
    if (typeof value !== 'string') {
      return { status: 400, body: { code: DRAFT_ERRORS.INPUT, detail: 'a draft value is a string' } };
    }
    if (value.length > DRAFT_VALUE_MAX) {
      return {
        status: 413,
        body: { code: DRAFT_ERRORS.LIMIT, detail: `a draft value holds at most ${DRAFT_VALUE_MAX} characters`, limit: DRAFT_VALUE_MAX },
      };
    }
    const stored = drafts.set(sessionId, key, value);
    if (stored === null) return { status: 404, body: { code: STREAM_ERRORS.SESSION_UNKNOWN } };
    if (!stored) {
      return { status: 409, body: { code: DRAFT_ERRORS.LIMIT, detail: 'the draft store holds too many keys for this user' } };
    }
    return { status: 200, body: { stored: true, key } };
  }

  /**
   * The one route that is not a projection.
   *
   * The refusals live here as well as in `actions.ts` on purpose: a body that
   * carries `decision` must be refused even by a deployment that forgot to wire
   * the port.
   */
  #actionsHandler({ headers, body }: { headers: Record<string, string | undefined>; body: unknown }): GatewayResponse {
    const record = body as Record<string, unknown> | null | undefined;
    if (record && 'policy' in record) return { status: 400, body: { code: STREAM_ERRORS.NOT_AUTHORITY } };
    if (record && ('decision' in record || 'effect' in record)) {
      return { status: 400, body: { code: STREAM_ERRORS.NOT_AUTHORITY, detail: 'the browser may not supply a decision' } };
    }
    if (!this.#actions) return { status: 500, body: { code: ACTION_ERRORS.UNWIRED, detail: 'no policy engine and dispatcher are wired into this gateway' } };
    return this.#actionResponse(this.#actions.post({ headers, body }));
  }

  /**
   * Whether the session is allowed to cross the gateway at all: a wired port
   * decides, otherwise the local table does. A handle the port stops resolving
   * loses its retained window here even on a route that never reads it.
   */
  #portAllows(sessionId: string, local: SessionWindow | null): boolean {
    if (this.#sessionsPort === null) return local !== null;
    if (this.#sessionsPort.get(sessionId)) return true;
    if (local !== null) this.#sessions.delete(sessionId);
    return false;
  }

  /** Liveness only; never opens or adopts a stream window. */
  #sessionLive(sessionId: string): boolean {
    return this.#portAllows(sessionId, this.#sessions.get(sessionId) ?? null);
  }

  /**
   * The local window for a session, verified against the injected liveness
   * port when one is wired. A revoked or expired session is refused even if
   * this process opened it earlier, and its retained window is dropped; a live
   * session this process has not seen (after a restart) gets a fresh window.
   */
  #liveSession(sessionId: string): SessionWindow | null {
    const local = this.#sessions.get(sessionId) ?? null;
    if (!this.#portAllows(sessionId, local)) return null;
    if (local !== null) return local;
    this.bus.open(sessionId);
    const opened: SessionWindow = { events: [] };
    this.#sessions.set(sessionId, opened);
    return opened;
  }

  #eventsOf(session: SessionWindow | null): BusEvent[] {
    return session ? session.events : [];
  }

  /**
   * The session a session-less call means: the first id in sorted order when
   * there are more, so a snapshot does not depend on iteration order.
   */
  #session(sessionId: string | null): SessionWindow | null {
    if (sessionId) return this.#sessions.get(sessionId) ?? null;
    const ids = [...this.#sessions.keys()].sort();
    return ids.length ? this.#sessions.get(ids[0] as string) as SessionWindow : null;
  }
}
