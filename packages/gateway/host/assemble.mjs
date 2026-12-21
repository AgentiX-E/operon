// The example host assembly around the gateway.
//
// It wires the gateway to real host ports: a file-backed session store, the
// reference policy decision point and a file-backed decision authority, plus a
// dispatcher that performs the side effect. The gateway itself still imports
// no domain package; everything domain-shaped enters through these ports.

import { join } from 'node:path';
import { Gateway, createActionPath, createDispatcher } from '../src/index.mjs';
import { HOST_ERRORS, fail } from './errors.mjs';
import { createFileSessionStore, DEFAULT_SESSION_TTL_MS } from './sessions.mjs';
import { createGrantPdp } from './pdp.mjs';
import { createFileDecisionStore } from './decisions.mjs';
import { createFileDraftStore } from './drafts.mjs';

export function createHost({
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
  decisions: providedDecisions = null,
} = {}) {
  // A port may be injected by a host that keeps its state in a cluster rather
  // than on local disk; the remaining ports still need a directory. Requiring
  // every store together makes a half-wired host a construction error instead
  // of a mix of backed and in-memory state discovered at the first request.
  const injected = providedSessions !== null && providedDecisions !== null && providedDrafts !== null;
  if (!injected && !nonEmpty(dir)) {
    fail(HOST_ERRORS.INPUT, 'a host needs a state directory unless every store is injected');
  }
  if (!views || !bus) fail(HOST_ERRORS.INPUT, 'a host needs a view registry and a linkage bus');
  if (dispatch !== undefined && typeof dispatch !== 'function') {
    fail(HOST_ERRORS.INPUT, 'a host dispatcher is a function when present');
  }
  if (providedSessions !== null && (typeof providedSessions !== 'object'
    || typeof providedSessions.get !== 'function' || typeof providedSessions.issue !== 'function'
    || typeof providedSessions.revoke !== 'function')) {
    fail(HOST_ERRORS.INPUT, 'a host session store provides get, issue and revoke');
  }
  if (providedDecisions !== null && (typeof providedDecisions !== 'object'
    || typeof providedDecisions.put !== 'function' || typeof providedDecisions.get !== 'function')) {
    fail(HOST_ERRORS.INPUT, 'a host decision store provides put and get');
  }
  if (providedDrafts !== null && (typeof providedDrafts !== 'object'
    || typeof providedDrafts.list !== 'function' || typeof providedDrafts.set !== 'function'
    || typeof providedDrafts.delete !== 'function')) {
    fail(HOST_ERRORS.INPUT, 'a host draft store provides list, set and delete');
  }
  const sessions = providedSessions ?? createFileSessionStore({ file: join(dir, 'sessions.json'), ttlMs: sessionTtlMs, clock });
  const pdp = createGrantPdp({ policies });
  const decisions = providedDecisions ?? createFileDecisionStore({ file: join(dir, 'decisions.json') });
  const draftStore = providedDrafts ?? createFileDraftStore({ file: join(dir, 'drafts.json') });
  const drafts = Object.freeze({
    list: (sessionId) => resolveSubject(sessions, sessionId, (subject) => draftStore.list(subject)),
    set: (sessionId, key, value) => resolveSubject(sessions, sessionId, (subject) => draftStore.set(subject, key, value)),
    delete: (sessionId, key) => resolveSubject(sessions, sessionId, (subject) => draftStore.delete(subject, key)),
  });
  const dispatcher = createDispatcher({ decisions, run: dispatch, frames });
  const actions = createActionPath({ sessions, pep: pdp, decisions, dispatcher, frames });
  // The host session store is the authority for liveness: the gateway never
  // serves a stream or snapshot for a revoked or expired handle.
  const gateway = new Gateway({ views, bus, state, enabled, capabilities, retain, actions, drafts, sessions });

  /** Issue a session handle and open its gateway stream session. */
  function openSession(subject, options = {}) {
    const issued = sessions.issue(subject, options);
    gateway.openSession(issued.handle);
    return issued;
  }

  return Object.freeze({
    gateway, sessions, pdp, decisions, drafts: draftStore, dispatcher, actions, frames, openSession,
  });
}

/** Resolve a session handle to a subject before touching per-user drafts. */
function resolveSubject(sessions, sessionId, action) {
  const subject = sessions.get(sessionId);
  return subject === null ? null : action(subject);
}

function nonEmpty(v) {
  return typeof v === 'string' && v.length > 0;
}
