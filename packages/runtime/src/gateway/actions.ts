// The action path: three processes, one credential, and a reference that must
// cross the boundary instead of a decision value.
//
// The browser posts an intent. The gateway resolves the session handle to a
// subject, asks the host's policy engine, stores the decision and forwards only
// its `evaluationId` plus `actorScope`. The dispatcher reloads the decision from
// the authority and checks existence, effect, actor scope and action before it
// performs the side effect. A fabricated id resolves to nothing; an id replayed
// from another action resolves to a decision about that other action.

import { normalizeScopes } from '@agentix-e/operon-specs';
import { subjectFromSession } from './subject.js';
import type { Subject } from './subject.js';
import { gatewayError as fail } from './errors.js';

export const ACTION_ERRORS = Object.freeze({
  SESSION: 'E_GATEWAY_SESSION_REQUIRED',
  SESSION_UNKNOWN: 'E_GATEWAY_SESSION_UNKNOWN',
  TOKEN: 'E_GATEWAY_TOKEN_IN_BROWSER',
  NOT_AUTHORITY: 'E_GATEWAY_NOT_AUTHORITY',
  UNWIRED: 'E_GATEWAY_ACTION_PATH_UNWIRED',
  INPUT: 'E_GATEWAY_ACTION_INPUT',
  DENIED: 'E_PERMISSION_DENIED',
  UNATTRIBUTED: 'E_ACTION_UNATTRIBUTED',
} as const);

export interface Frame {
  hop: string;
  payload: unknown;
}

export interface Decision {
  effect: string;
  evaluationId?: string | undefined;
  actorScope?: string | undefined;
  action?: string | undefined;
  reason?: string | null | undefined;
  accessRequestId?: string | null | undefined;
  /** Scopes a deny/escalate decision names as the gap; echoed only when valid. */
  requiredScopes?: readonly string[] | undefined;
  [key: string]: unknown;
}

export interface ActionRequest {
  subject: Subject;
  action: string;
  resource: Record<string, unknown>;
  context: Record<string, unknown>;
}

export interface ActionResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface ActionPostInput {
  headers?: Record<string, string | undefined>;
  body?: unknown;
}

export interface ActionPath {
  frames: Frame[];
  post(input?: ActionPostInput): ActionResponse;
}

export interface PepPort {
  authorize(request: ActionRequest): Decision;
}

export interface DecisionSink {
  put(decision: Decision): unknown;
}

export interface DecisionSource {
  get(evaluationId: string): Decision | null | undefined;
}

export interface DecisionStore extends DecisionSink, DecisionSource {}

export interface DispatchPayload {
  opId: string;
  actionId: string;
  args: unknown;
  evaluationId: string;
  actorScope: string;
  [key: string]: unknown;
}

export interface DispatchInput {
  opId?: string | undefined;
  actionId?: string | undefined;
  args?: unknown;
  evaluationId?: string | undefined;
  actorScope?: string | undefined;
}

export interface DispatcherPort {
  dispatch(payload: DispatchPayload): Record<string, unknown>;
}

export interface Dispatcher {
  frames: Frame[];
  dispatch(payload?: DispatchInput): Record<string, unknown>;
}

export interface SessionLookup {
  get(handle: string): Record<string, unknown> | null | undefined;
}

export interface ActionPathOptions {
  sessions?: SessionLookup;
  pep?: PepPort;
  decisions?: DecisionSink;
  dispatcher?: DispatcherPort;
  frames?: Frame[];
}

export interface DispatcherOptions {
  decisions?: DecisionSource;
  run?: ((input: { evaluationId: string; actionId?: string | undefined; args?: unknown }) => Record<string, unknown>) | undefined;
  frames?: Frame[];
}

// Header names come from the caller; `out[name] = value` on a plain object
// would route a `__proto__` key through the prototype setter and let an
// attacker-supplied header object change the result's prototype. Defining an
// own data property keeps every header name as data and invisible to reads of
// other names.
const setOwn = (target: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> => {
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
export function redactHeaders(headers: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    const named = /^(authorization|cookie|x-api-key|x-auth-token)$/i.test(name);
    const valued = typeof value === 'string' && TOKEN_SHAPED.test(value);
    setOwn(out, name, named || valued ? '<redacted:credential>' : value);
  }
  return out;
}

let opCounter = 0;
const nextOpId = (): string => `op-${String(++opCounter).padStart(4, '0')}`;

type SessionLookupResult =
  | { status: number; body: Record<string, unknown>; session?: undefined }
  | { session: Record<string, unknown>; status?: undefined; body?: undefined };

/**
 * The gateway's half: session -> subject -> policy engine -> a reference.
 * `pep` is a port: the browser's only input to the decision is which session it
 * holds.
 */
export function createActionPath(input: ActionPathOptions = {}): ActionPath {
  const { sessions, pep, decisions, dispatcher, frames = [] } = input;
  for (const [name, value] of Object.entries({ pep, decisions, dispatcher })) {
    if (!value) throw fail(ACTION_ERRORS.UNWIRED, `the action path needs a ${name} port`, { missing: name });
  }
  const policyEngine = pep as PepPort;
  const decisionStore = decisions as DecisionSink;
  const actionDispatcher = dispatcher as DispatcherPort;
  const sessionLookup = sessions as SessionLookup;

  const record = (hop: string, payload: unknown): unknown => {
    frames.push({ hop, payload });
    return payload;
  };

  function sessionOf(handle: string | undefined): SessionLookupResult {
    if (!handle) return { status: 400, body: { code: ACTION_ERRORS.SESSION } };
    if (TOKEN_SHAPED.test(String(handle))) {
      return { status: 401, body: { code: ACTION_ERRORS.TOKEN, detail: 'a session handle, never a token — a token in this header is a front end holding a credential' } };
    }
    const session = sessionLookup.get(handle);
    if (!session) return { status: 404, body: { code: ACTION_ERRORS.SESSION_UNKNOWN } };
    return { session };
  }

  return {
    frames,

    /** What a browser may send: a session handle, an action, arguments. Nothing else. */
    post({ headers = {}, body }: ActionPostInput = {}): ActionResponse {
      // The frame records what crossed, with the credential redacted. Logging a
      // rejected Authorization header writes the secret into the log.
      record('browser→gateway', { headers: redactHeaders(headers), body });

      if (headers.authorization || headers.Authorization) {
        return { status: 401, body: { code: ACTION_ERRORS.TOKEN, detail: 'the gateway takes a session handle, never a token' } };
      }

      const payload = body as Record<string, unknown> | null | undefined;
      const smuggled = payload ? FORBIDDEN_BODY_KEYS.filter((key) => key in payload) : [];
      if (smuggled.length) {
        // The browser does not get a vote. Refused with 400, never reaches the PEP.
        return { status: 400, body: { code: ACTION_ERRORS.NOT_AUTHORITY, detail: `the browser may not supply ${smuggled.join(', ')}`, keys: smuggled } };
      }

      const found = sessionOf(headers['x-operon-session']);
      if (!found.session) {
        return { status: found.status as number, body: found.body as Record<string, unknown> };
      }

      const actionId = payload && (payload.actionId ?? (payload.action as { name?: unknown } | undefined)?.name);
      if (!actionId || typeof actionId !== 'string') return { status: 400, body: { code: ACTION_ERRORS.INPUT, detail: 'an action needs an id' } };

      const source = payload as Record<string, unknown>;
      const subject = subjectFromSession(found.session);
      const request: ActionRequest = {
        subject,
        action: actionId,
        resource: (source.resource as Record<string, unknown> | undefined) ?? { type: 'run', id: source.runId ?? null },
        context: { sessionId: headers['x-operon-session'], runId: source.runId ?? null, args: source.args ?? null },
      };
      record('gateway→pep', request);

      const decision = policyEngine.authorize(request);
      record('pep→gateway', decision);

      // The authority keeps the decision; the boundary carries its id.
      decisionStore.put(decision);

      // A permit that cannot name its actor or its own record is not a permit.
      if (decision.effect === 'permit' && (!decision.evaluationId || !decision.actorScope)) {
        throw fail(ACTION_ERRORS.UNATTRIBUTED, 'the policy engine returned a permit with no evaluation id or no actor scope', {
          evaluationId: decision.evaluationId ?? null,
          actorScope: decision.actorScope ?? null,
        });
      }

      if (decision.effect !== 'permit') {
        const rawRequired = decision.requiredScopes;
        let requiredScopes: readonly string[] | undefined;
        if (rawRequired !== undefined) {
          const scopes = normalizeScopes(rawRequired);
          if (scopes === null) {
            throw fail(ACTION_ERRORS.INPUT, 'a non-permit decision requiredScopes must be 1..16 unique scope tokens', {});
          }
          requiredScopes = scopes;
        }
        return {
          status: 403,
          body: {
            code: ACTION_ERRORS.DENIED,
            effect: decision.effect,
            reason: decision.reason ?? null,
            accessRequestId: decision.accessRequestId ?? null,
            ...(requiredScopes === undefined ? {} : { requiredScopes }),
          },
        };
      }

      const evaluationId = decision.evaluationId as string;
      const actorScope = decision.actorScope as string;
      const dispatchPayload: DispatchPayload = {
        opId: nextOpId(),
        actionId,
        args: source.args ?? null,
        evaluationId,
        actorScope,
      };
      record('gateway→dispatcher', dispatchPayload);

      const result = actionDispatcher.dispatch(dispatchPayload);
      record('dispatcher→caller', result);
      return { status: 202, body: { forwarded: true, opId: dispatchPayload.opId, evaluationId, ...result } };
    },
  };
}

/**
 * The dispatcher's half: reload, then decide again, without trusting the
 * payload. The four checks below are the four ways a reference can be wrong,
 * and each has its own detail so an incident report says which one happened.
 */
export function createDispatcher(input: DispatcherOptions = {}): Dispatcher {
  const { decisions, run, frames = [] } = input;
  if (!decisions) throw fail(ACTION_ERRORS.UNWIRED, 'a dispatcher needs the decision store', { missing: 'decisions' });
  const decisionStore = decisions as DecisionSource;

  return {
    frames,

    dispatch(payload: DispatchInput = {}): Record<string, unknown> {
      const { evaluationId, actorScope, actionId, args } = payload;
      frames.push({ hop: 'dispatcher:received', payload: { ...payload } });

      if (!evaluationId) throw fail(ACTION_ERRORS.UNATTRIBUTED, 'a dispatched action must cite an evaluation id', { actionId });
      const decision = decisionStore.get(evaluationId);
      if (!decision) throw fail(ACTION_ERRORS.UNATTRIBUTED, `no decision ${evaluationId} exists; the reference does not resolve`, { evaluationId, actionId });
      if (decision.effect !== 'permit') throw fail(ACTION_ERRORS.DENIED, `decision ${evaluationId} says ${decision.effect}`, { evaluationId, effect: decision.effect });
      if (decision.actorScope !== actorScope) {
        throw fail(ACTION_ERRORS.UNATTRIBUTED, `decision ${evaluationId} is scoped to ${String(decision.actorScope)}, payload claims ${String(actorScope)}`, { evaluationId, expected: decision.actorScope, claimed: actorScope });
      }
      if (decision.action !== actionId) {
        throw fail(ACTION_ERRORS.UNATTRIBUTED, `decision ${evaluationId} is about ${String(decision.action)}, payload asks for ${String(actionId)}`, { evaluationId, decisionAction: decision.action, requested: actionId });
      }

      const result = run ? run({ evaluationId, actionId, args }) : { opId: payload.opId };
      frames.push({ hop: 'dispatcher→effect', payload: result });
      return result;
    },
  };
}
