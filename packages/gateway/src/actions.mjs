// The action path: three processes, one credential, and a reference that must
// cross the boundary instead of a decision value.
//
// The browser posts an intent. The gateway resolves the session handle to a
// subject, asks the host's policy engine, stores the decision and forwards only
// its `evaluationId` plus `actorScope`. The dispatcher reloads the decision from
// the authority and checks existence, effect, actor scope and action before it
// performs the side effect. A fabricated id resolves to nothing; an id replayed
// from another action resolves to a decision about that other action.

import { subjectFromSession } from './subject.mjs';

export const ACTION_ERRORS = {
  SESSION: 'E_GATEWAY_SESSION_REQUIRED',
  SESSION_UNKNOWN: 'E_GATEWAY_SESSION_UNKNOWN',
  TOKEN: 'E_GATEWAY_TOKEN_IN_BROWSER',
  NOT_AUTHORITY: 'E_GATEWAY_NOT_AUTHORITY',
  UNWIRED: 'E_GATEWAY_ACTION_PATH_UNWIRED',
  INPUT: 'E_GATEWAY_ACTION_INPUT',
  DENIED: 'E_PERMISSION_DENIED',
  UNATTRIBUTED: 'E_ACTION_UNATTRIBUTED',
};

const fail = (code, message, detail = {}) => Object.assign(new Error(message), { code, ...detail });

// Header names come from the caller; `out[name] = value` on a plain object
// would route a `__proto__` key through the prototype setter and let an
// attacker-supplied header object change the result's prototype. Defining an
// own data property keeps every header name as data and invisible to reads of
// other names.
const setOwn = (target, key, value) => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  return target;
};

/** Values that are credentials rather than session handles. */
const TOKEN_SHAPED = /^(bearer\s|basic\s|github_pat_|ghp_|gho_|sk-|xox[bap]-|ey[A-Za-z0-9_-]{10,}\.)/i;

/** Nothing a browser sends may name itself as the decider. */
const FORBIDDEN_BODY_KEYS = ['decision', 'effect', 'policy', 'policies', 'obligations'];

/**
 * What a frame may contain. A header with a credential-ish name is redacted
 * whatever it holds, and a header with a credential-ish value is redacted
 * whatever it is called.
 */
export function redactHeaders(headers = {}) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const named = /^(authorization|cookie|x-api-key|x-auth-token)$/i.test(name);
    const valued = typeof value === 'string' && TOKEN_SHAPED.test(value);
    setOwn(out, name, named || valued ? '<redacted:credential>' : value);
  }
  return out;
}

let opCounter = 0;
const nextOpId = () => `op-${String(++opCounter).padStart(4, '0')}`;

/**
 * The gateway's half: session -> subject -> policy engine -> a reference.
 * `pep` is a port: the browser's only input to the decision is which session it
 * holds.
 */
export function createActionPath({ sessions, pep, decisions, dispatcher, frames = [] }) {
  for (const [name, value] of Object.entries({ pep, decisions, dispatcher })) {
    if (!value) throw fail(ACTION_ERRORS.UNWIRED, `the action path needs a ${name} port`, { missing: name });
  }

  const record = (hop, payload) => {
    frames.push({ hop, payload });
    return payload;
  };

  function sessionOf(handle) {
    if (!handle) return { status: 400, body: { code: ACTION_ERRORS.SESSION } };
    if (TOKEN_SHAPED.test(String(handle))) {
      return { status: 401, body: { code: ACTION_ERRORS.TOKEN, detail: 'a session handle, never a token — a token in this header is a front end holding a credential' } };
    }
    const session = sessions.get(handle);
    if (!session) return { status: 404, body: { code: ACTION_ERRORS.SESSION_UNKNOWN } };
    return { session };
  }

  return {
    frames,

    /** What a browser may send: a session handle, an action, arguments. Nothing else. */
    post({ headers = {}, body } = {}) {
      // The frame records what crossed, with the credential redacted. Logging a
      // rejected Authorization header writes the secret into the log.
      record('browser→gateway', { headers: redactHeaders(headers), body });

      if (headers.authorization || headers.Authorization) {
        return { status: 401, body: { code: ACTION_ERRORS.TOKEN, detail: 'the gateway takes a session handle, never a token' } };
      }

      const smuggled = body ? FORBIDDEN_BODY_KEYS.filter((k) => k in body) : [];
      if (smuggled.length) {
        // The browser does not get a vote. Refused with 400, never reaches the PEP.
        return { status: 400, body: { code: ACTION_ERRORS.NOT_AUTHORITY, detail: `the browser may not supply ${smuggled.join(', ')}`, keys: smuggled } };
      }

      const found = sessionOf(headers['x-operon-session']);
      if (!found.session) return found;

      const actionId = body && (body.actionId ?? body.action?.name);
      if (!actionId || typeof actionId !== 'string') return { status: 400, body: { code: ACTION_ERRORS.INPUT, detail: 'an action needs an id' } };

      const subject = subjectFromSession(found.session);
      const request = {
        subject,
        action: actionId,
        resource: body.resource ?? { type: 'run', id: body.runId ?? null },
        context: { sessionId: headers['x-operon-session'], runId: body.runId ?? null, args: body.args ?? null },
      };
      record('gateway→pep', request);

      const decision = pep.authorize(request);
      record('pep→gateway', decision);

      // The authority keeps the decision; the boundary carries its id.
      decisions.put(decision);

      // A permit that cannot name its actor or its own record is not a permit.
      if (decision.effect === 'permit' && (!decision.evaluationId || !decision.actorScope)) {
        throw fail(ACTION_ERRORS.UNATTRIBUTED, 'the policy engine returned a permit with no evaluation id or no actor scope', {
          evaluationId: decision.evaluationId ?? null,
          actorScope: decision.actorScope ?? null,
        });
      }

      if (decision.effect !== 'permit') {
        return {
          status: 403,
          body: {
            code: ACTION_ERRORS.DENIED,
            effect: decision.effect,
            reason: decision.reason ?? null,
            accessRequestId: decision.accessRequestId ?? null,
          },
        };
      }

      const payload = {
        opId: nextOpId(),
        actionId,
        args: (body && body.args) ?? null,
        evaluationId: decision.evaluationId,
        actorScope: decision.actorScope,
      };
      record('gateway→dispatcher', payload);

      const result = dispatcher.dispatch(payload);
      record('dispatcher→caller', result);
      return { status: 202, body: { forwarded: true, opId: payload.opId, evaluationId: payload.evaluationId, ...result } };
    },
  };
}

/**
 * The dispatcher's half: reload, then decide again, without trusting the
 * payload. The four checks below are the four ways a reference can be wrong,
 * and each has its own detail so an incident report says which one happened.
 */
export function createDispatcher({ decisions, run, frames = [] }) {
  if (!decisions) throw fail(ACTION_ERRORS.UNWIRED, 'a dispatcher needs the decision store', { missing: 'decisions' });

  return {
    frames,

    dispatch(payload = {}) {
      const { evaluationId, actorScope, actionId, args } = payload;
      frames.push({ hop: 'dispatcher:received', payload: { ...payload } });

      if (!evaluationId) throw fail(ACTION_ERRORS.UNATTRIBUTED, 'a dispatched action must cite an evaluation id', { actionId });
      const decision = decisions.get(evaluationId);
      if (!decision) throw fail(ACTION_ERRORS.UNATTRIBUTED, `no decision ${evaluationId} exists; the reference does not resolve`, { evaluationId, actionId });
      if (decision.effect !== 'permit') throw fail(ACTION_ERRORS.DENIED, `decision ${evaluationId} says ${decision.effect}`, { evaluationId, effect: decision.effect });
      if (decision.actorScope !== actorScope) {
        throw fail(ACTION_ERRORS.UNATTRIBUTED, `decision ${evaluationId} is scoped to ${decision.actorScope}, payload claims ${actorScope}`, { evaluationId, expected: decision.actorScope, claimed: actorScope });
      }
      if (decision.action !== actionId) {
        throw fail(ACTION_ERRORS.UNATTRIBUTED, `decision ${evaluationId} is about ${decision.action}, payload asks for ${actionId}`, { evaluationId, decisionAction: decision.action, requested: actionId });
      }

      const result = run ? run({ evaluationId, actionId, args }) : { opId: payload.opId };
      frames.push({ hop: 'dispatcher→effect', payload: result });
      return result;
    },
  };
}
