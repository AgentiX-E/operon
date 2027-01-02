// Example host wiring for the Playground session panel.
//
// The host owns one session ledger plus an optional memory host; this surface
// projects the node session host's answers over the five-key envelope so the
// browser can append turns, list them, read the ordinal summary and issue a
// session-scoped recall without holding ledger state of its own. Every request
// names its session id explicitly — nothing is derived from the opaque
// transport handle — and every option is validated once at construction so a
// misconfigured host fails before serving a request.

import { agent as __agent } from '@agentix-e/operon-runtime';
import { createNodeSessionHost, NODE_ERRORS } from '@agentix-e/operon-node';
import type { NodeSessionHost, NodeSessionHostOptions } from '@agentix-e/operon-node';
import { HOST_ERRORS, fail, requestPath } from './errors.js';

const { createSessionLedger } = __agent;

/** The closed route table of the session surface. */
export const SESSION_SURFACE_PATHS = Object.freeze({
  turns: '/sessions/turns',
  summary: '/sessions/summary',
  recall: '/sessions/recall',
} as const);

const TURN_KEYS = ['sessionId', 'role', 'text', 'ordinal', 'at', 'origin', 'skillRef', 'meta'] as const;
const RECALL_KEYS = ['sessionId', 'query', 'scope', 'limit', 'ticket'] as const;

export interface SessionSurfaceRequest {
  readonly method?: string | undefined;
  readonly path?: string | undefined;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
}

export interface SessionSurfaceReply {
  readonly status: number;
  readonly body: unknown;
}

export interface SessionSurfaceHostOptions {
  /** Far-side memory host; when omitted, recall is refused as unwired. */
  readonly memory?: NodeSessionHostOptions['memory'] | null;
}

export interface SessionSurfaceHost {
  handle(request: SessionSurfaceRequest): Promise<SessionSurfaceReply>;
}

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const envelope = (result: unknown): SessionSurfaceReply => Object.freeze({
  status: 200,
  body: Object.freeze({
    results: Object.freeze([result]),
    applied: 1,
    degraded: false,
    checks: Object.freeze({ ok: true }),
    explain: Object.freeze({}),
  }),
});

const refusal = (status: number, code: string, message: string): SessionSurfaceReply => Object.freeze({
  status,
  body: Object.freeze({ code, message, retryable: false }),
});

const parsePath = (raw: string): string => {
  const at = raw.indexOf('?');
  return at === -1 ? raw : raw.slice(0, at);
};

const messageOf = (error: unknown, fallback: string): string => (
  error instanceof Error && error.message.length > 0 ? error.message : fallback
);

const codeOf = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
};

function closedKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) fail(HOST_ERRORS.INPUT, `${what} has unknown fields: ${unknown.join(', ')}`);
}

function sessionIdOfQuery(query: unknown): string {
  if (query === undefined) fail(HOST_ERRORS.INPUT, 'a session query needs a sessionId');
  if (!isObject(query)) fail(HOST_ERRORS.INPUT, 'a session query must be an object');
  closedKeys(query, ['sessionId'], 'session query');
  const sessionId = query.sessionId;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    fail(HOST_ERRORS.INPUT, 'a session query needs a non-empty sessionId');
  }
  return sessionId;
}

/**
 * Build the session surface of the example host. A node session host owns the
 * turn validation and recall translation; this surface only closes the route
 * shapes and maps a malformed request to the host input refusal.
 */
export function createSessionSurfaceHost(options: SessionSurfaceHostOptions = {}): SessionSurfaceHost {
  if (!isObject(options)) fail(HOST_ERRORS.INPUT, 'session surface host options must be an object');
  closedKeys(options, ['memory'], 'session surface host options');
  const ledger = createSessionLedger();
  let sessionHost: NodeSessionHost;
  try {
    sessionHost = options.memory === undefined || options.memory === null
      ? createNodeSessionHost({ ledger })
      : createNodeSessionHost({ ledger, memory: options.memory });
  } catch (error) {
    fail(HOST_ERRORS.INPUT, messageOf(error, 'session surface host options are invalid'));
  }
  const memoryWired = options.memory !== undefined && options.memory !== null;

  async function appendTurn(body: unknown): Promise<SessionSurfaceReply> {
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'a session turn body must be an object');
    closedKeys(body, TURN_KEYS, 'session turn body');
    try {
      const turn = await sessionHost.turn(body);
      return envelope(turn);
    } catch (error) {
      if (codeOf(error) === NODE_ERRORS.SESSION_INPUT) {
        fail(HOST_ERRORS.INPUT, messageOf(error, 'session turn is invalid'));
      }
      return refusal(502, HOST_ERRORS.SESSION_FAILED, messageOf(error, 'session turn failed'));
    }
  }

  function listTurns(query: unknown): SessionSurfaceReply {
    const sessionId = sessionIdOfQuery(query);
    let turns: readonly unknown[];
    try {
      turns = ledger.turns(sessionId);
    } catch (error) {
      fail(HOST_ERRORS.INPUT, messageOf(error, 'session id is invalid'));
    }
    return envelope(Object.freeze({ sessionId, turns: Object.freeze([...turns]) }));
  }

  function summary(query: unknown): SessionSurfaceReply {
    const sessionId = sessionIdOfQuery(query);
    let value: unknown;
    try {
      value = sessionHost.summary(sessionId);
    } catch (error) {
      fail(HOST_ERRORS.INPUT, messageOf(error, 'session summary is invalid'));
    }
    return envelope(value);
  }

  async function recall(body: unknown): Promise<SessionSurfaceReply> {
    if (!isObject(body)) fail(HOST_ERRORS.INPUT, 'a session recall body must be an object');
    closedKeys(body, RECALL_KEYS, 'session recall body');
    const sessionId = body.sessionId;
    const query = body.query;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      fail(HOST_ERRORS.INPUT, 'a session recall body needs a non-empty sessionId');
    }
    if (typeof query !== 'string' || query.trim().length === 0) {
      fail(HOST_ERRORS.INPUT, 'a session recall body needs a non-empty query');
    }
    if (!memoryWired) {
      return refusal(501, HOST_ERRORS.SESSION_UNWIRED, 'no session memory host is configured');
    }
    try {
      const result = await sessionHost.recall(body);
      return envelope(result);
    } catch (error) {
      const code = codeOf(error);
      if (code === NODE_ERRORS.SESSION_INPUT) {
        fail(HOST_ERRORS.INPUT, messageOf(error, 'session recall is invalid'));
      }
      return refusal(502, HOST_ERRORS.SESSION_FAILED, messageOf(error, 'session recall failed'));
    }
  }

  return Object.freeze({
    async handle(request: SessionSurfaceRequest): Promise<SessionSurfaceReply> {
      const method = request?.method ?? 'GET';
      const path = parsePath(requestPath(request?.path));
      if (method === 'POST' && path === SESSION_SURFACE_PATHS.turns) return appendTurn(request?.body);
      if (method === 'GET' && path === SESSION_SURFACE_PATHS.turns) return listTurns(request?.query);
      if (method === 'GET' && path === SESSION_SURFACE_PATHS.summary) return summary(request?.query);
      if (method === 'POST' && path === SESSION_SURFACE_PATHS.recall) return recall(request?.body);
      return refusal(404, HOST_ERRORS.INPUT, 'unknown route');
    },
  });
}
