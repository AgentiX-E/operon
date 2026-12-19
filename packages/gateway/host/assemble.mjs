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
} = {}) {
  if (!nonEmpty(dir)) fail(HOST_ERRORS.INPUT, 'a host needs a state directory');
  if (!views || !bus) fail(HOST_ERRORS.INPUT, 'a host needs a view registry and a linkage bus');
  if (dispatch !== undefined && typeof dispatch !== 'function') {
    fail(HOST_ERRORS.INPUT, 'a host dispatcher is a function when present');
  }
  const sessions = createFileSessionStore({ file: join(dir, 'sessions.json'), ttlMs: sessionTtlMs, clock });
  const pdp = createGrantPdp({ policies });
  const decisions = createFileDecisionStore({ file: join(dir, 'decisions.json') });
  const dispatcher = createDispatcher({ decisions, run: dispatch, frames });
  const actions = createActionPath({ sessions, pep: pdp, decisions, dispatcher, frames });
  const gateway = new Gateway({ views, bus, state, enabled, capabilities, retain, actions });

  /** Issue a session handle and open its gateway stream session. */
  function openSession(subject, options = {}) {
    const issued = sessions.issue(subject, options);
    gateway.openSession(issued.handle);
    return issued;
  }

  return Object.freeze({
    gateway, sessions, pdp, decisions, dispatcher, actions, frames, openSession,
  });
}

function nonEmpty(v) {
  return typeof v === 'string' && v.length > 0;
}
