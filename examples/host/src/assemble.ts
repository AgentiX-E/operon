// The example host assembly around the gateway.
//
// It wires the gateway to real host ports: a file-backed session store, the
// reference policy decision point and a file-backed decision authority, plus a
// dispatcher that performs the side effect. The gateway itself still imports
// no domain package; everything domain-shaped enters through these ports.

import { join } from 'node:path';
import { gateway as __gateway } from '@agentix-e/operon-runtime';
const { Gateway, createActionPath, createDispatcher } = __gateway;
type Gateway = __gateway.Gateway;
type ActionPath = __gateway.ActionPath;
type Dispatcher = __gateway.Dispatcher;
type Frame = __gateway.Frame;
type LinkageBus = __gateway.LinkageBus;
type ViewRegistry = __gateway.ViewRegistry;

import { HOST_ERRORS, fail } from './errors.js';
import { createFileSessionStore, DEFAULT_SESSION_TTL_MS } from './sessions.js';
import type { IssuedSession, SessionStore, SessionSubject } from './sessions.js';
import { createGrantPdp } from './pdp.js';
import type { PolicyDecisionPoint } from './pdp.js';
import { createFileDecisionStore } from './decisions.js';
import type { FileDecisionStore } from './decisions.js';
import { createFileDraftStore } from './drafts.js';
import type { DraftListState, FileDraftStore } from './drafts.js';
import { createHostStoragePorts } from './storage-port.js';
import type { HostStoragePorts } from './storage-port.js';
import { createHostAgent } from './agent-run.js';
import type { HostAgent, HostAgentOptions } from './agent-run.js';

export interface DispatchSummary {
  evaluationId: string;
  actionId?: string | undefined;
  args?: unknown;
}

export interface HostOptions {
  dir?: unknown;
  policies?: unknown;
  sessionTtlMs?: unknown;
  clock?: unknown;
  views?: ViewRegistry | null;
  bus?: LinkageBus | null;
  dispatch?: ((payload: DispatchSummary) => Record<string, unknown>) | string;
  state?: unknown;
  enabled?: boolean;
  capabilities?: unknown;
  retain?: number;
  frames?: Frame[];
  drafts?: unknown;
  sessions?: unknown;
  decisions?: unknown;
  /** A nine-method StoragePort that carries all three stores instead of files. */
  storage?: unknown;
  /** A gateway agent-delegate port (`delegate(request, sessionId)`) for the browser route. */
  agentDelegate?: unknown;
  /** A gateway observability port (`snapshot(sessionId)`) for the read-only panel route. */
  observability?: unknown;
  /** Host agent options; when given the assembly builds the agent runner and its ask port. */
  agent?: HostAgentOptions | null;
}

export interface HostDraftsPort {
  list(sessionId: string): DraftListState | null;
  set(sessionId: string, key: string, value: string): boolean | null;
  delete(sessionId: string, key: string): boolean | null;
}

export interface HostAssembly {
  gateway: Gateway;
  sessions: SessionStore;
  pdp: PolicyDecisionPoint;
  decisions: FileDecisionStore;
  drafts: FileDraftStore;
  dispatcher: Dispatcher;
  actions: ActionPath;
  frames: Frame[];
  storage: HostStoragePorts | null;
  /** The host agent runner and ask port, or null when no agent options were given. */
  agent: HostAgent | null;
  ready: Promise<void>;
  flush(): Promise<void>;
  openSession(subject: unknown, options?: { ttlMs?: unknown }): IssuedSession;
}

export function createHost(input: HostOptions = {}): HostAssembly {
  const {
    dir,
    policies,
    sessionTtlMs = DEFAULT_SESSION_TTL_MS,
    clock = Date.now,
    views,
    bus,
    dispatch,
    state,
    enabled,
    capabilities,
    retain,
    frames = [],
    drafts: providedDrafts = null,
    sessions: providedSessions = null,
    agentDelegate = null,
    observability = null,
    decisions: providedDecisions = null,
    storage: providedStorage = null,
    agent: agentOptions = null,
  } = input;
  // A port may be injected by a host that keeps its state in a cluster rather
  // than on local disk; the remaining ports still need a directory. Requiring
  // every store together makes a half-wired host a construction error instead
  // of a mix of backed and in-memory state discovered at the first request.
  // A single StoragePort is the other complete wiring: it replaces the three
  // stores and the directory rather than mixing with either.
  const hasStorage = providedStorage !== null;
  const injected = providedSessions !== null && providedDecisions !== null && providedDrafts !== null;
  if (hasStorage) {
    if (nonEmpty(dir)) fail(HOST_ERRORS.INPUT, 'a host takes either a state directory or a storage port');
    if (providedSessions !== null || providedDecisions !== null || providedDrafts !== null) {
      fail(HOST_ERRORS.INPUT, 'a host storage port replaces injected stores');
    }
  }
  if (!injected && !hasStorage && !nonEmpty(dir)) {
    fail(HOST_ERRORS.INPUT, 'a host needs a state directory unless every store is injected');
  }
  if (!views || !bus) fail(HOST_ERRORS.INPUT, 'a host needs a view registry and a linkage bus');
  if (dispatch !== undefined && typeof dispatch !== 'function') {
    fail(HOST_ERRORS.INPUT, 'a host dispatcher is a function when present');
  }
  if (providedSessions !== null && (typeof providedSessions !== 'object'
    || typeof (providedSessions as SessionStore).get !== 'function' || typeof (providedSessions as SessionStore).issue !== 'function'
    || typeof (providedSessions as SessionStore).revoke !== 'function')) {
    fail(HOST_ERRORS.INPUT, 'a host session store provides get, issue and revoke');
  }
  if (providedDecisions !== null && (typeof providedDecisions !== 'object'
    || typeof (providedDecisions as FileDecisionStore).put !== 'function' || typeof (providedDecisions as FileDecisionStore).get !== 'function')) {
    fail(HOST_ERRORS.INPUT, 'a host decision store provides put and get');
  }
  if (providedDrafts !== null && (typeof providedDrafts !== 'object'
    || typeof (providedDrafts as FileDraftStore).list !== 'function' || typeof (providedDrafts as FileDraftStore).set !== 'function'
    || typeof (providedDrafts as FileDraftStore).delete !== 'function')) {
    fail(HOST_ERRORS.INPUT, 'a host draft store provides list, set and delete');
  }
  const portStores: HostStoragePorts | null = hasStorage
    ? createHostStoragePorts({ port: providedStorage, ttlMs: sessionTtlMs, clock })
    : null;
  const sessions: SessionStore = portStores !== null
    ? portStores.sessions
    : (providedSessions ?? createFileSessionStore({
      file: join(dir as string, 'sessions.json'), ttlMs: sessionTtlMs, clock,
    })) as SessionStore;
  const pdp = createGrantPdp({ policies });
  const decisions: FileDecisionStore = portStores !== null
    ? portStores.decisions
    : (providedDecisions ?? createFileDecisionStore({
      file: join(dir as string, 'decisions.json'),
    })) as FileDecisionStore;
  const draftStore: FileDraftStore = portStores !== null
    ? portStores.drafts
    : (providedDrafts ?? createFileDraftStore({
      file: join(dir as string, 'drafts.json'),
    })) as FileDraftStore;
  const drafts: HostDraftsPort = Object.freeze({
    list: (sessionId: string): DraftListState | null => resolveSubject(sessions, sessionId, (subject) => draftStore.list(subject)),
    set: (sessionId: string, key: string, value: string): boolean | null => resolveSubject(sessions, sessionId, (subject) => draftStore.set(subject, key, value)),
    delete: (sessionId: string, key: string): boolean | null => resolveSubject(sessions, sessionId, (subject) => draftStore.delete(subject, key)),
  });
  const dispatcher = createDispatcher({ decisions, run: dispatch, frames });
  const actions = createActionPath({ sessions, pep: pdp, decisions, dispatcher, frames });
  // The host session store is the authority for liveness: the gateway never
  // serves a stream or snapshot for a revoked or expired handle.
  const gateway = new Gateway({
    views, bus, state, enabled, capabilities, retain, actions, drafts, sessions, agentDelegate,
    observability,
    settle: portStores === null ? null : () => portStores.flush(),
  });

  /** Issue a session handle and open its gateway stream session. */
  function openSession(subject: unknown, options: { ttlMs?: unknown } = {}): IssuedSession {
    const issued = sessions.issue(subject, options);
    gateway.openSession(issued.handle);
    return issued;
  }

  const agent = agentOptions === null ? null : createHostAgent(agentOptions);
  const ready = portStores === null ? Promise.resolve() : portStores.ready;
  const flush = (): Promise<void> => (portStores === null ? Promise.resolve() : portStores.flush());

  return Object.freeze({
    gateway, sessions, pdp, decisions, drafts: draftStore, dispatcher, actions, frames,
    storage: portStores, agent, ready, flush, openSession,
  });
}

/** Resolve a session handle to a subject before touching per-user drafts. */
function resolveSubject<T>(sessions: SessionStore, sessionId: string, action: (subject: Readonly<SessionSubject>) => T): T | null {
  const subject = sessions.get(sessionId);
  return subject === null ? null : action(subject);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
