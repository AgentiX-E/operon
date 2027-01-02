// Node-side session surface: a turn ledger plus session-scoped memory recall.
//
// The ledger assigns strictly increasing ordinals per session and computes a
// recall context that stops before the next turn, so a recall issued for a
// session never echoes a turn that has not been written yet. Recall carries
// the closed `SessionContext` as `context` on the host-neutral memory request
// and leaves every top-level memory field untouched. Unknown sessions are not
// an error: they answer an empty summary and a zero-ordinal recall context.

import {
  MEMORY_PROVIDER_CONTRACT, MEMORY_SCHEMA_VERSIONS, SESSION_SCOPES, normalizeSessionContext,
  sessionIdProblem,
} from '@agentix-e/operon-specs';
import type { SessionContext, SessionScope } from '@agentix-e/operon-specs';
import { agent as __agent } from '@agentix-e/operon-runtime';
import { NodeError, NODE_ERRORS } from './errors.js';
import type { NodeMemoryHost } from './memory.js';

const { SESSION_ERRORS, createSessionLedger } = __agent;

export const NODE_SESSION_PATHS = Object.freeze({
  turn: '/node/session/turn',
  recall: '/node/session/recall',
  summary: '/node/session/summary',
});

export const NODE_SESSION_DEFAULTS = Object.freeze({
  limit: 8,
});

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function inputError(message: string): NodeError {
  return new NodeError(NODE_ERRORS.SESSION_INPUT, message);
}

export interface NodeSessionHost {
  turn(input: unknown): Promise<unknown>;
  recall(input: unknown): Promise<unknown>;
  summary(sessionId: string): unknown;
}

export interface NodeSessionHostOptions {
  /** Optional shared ledger; a fresh one is created when omitted. */
  readonly ledger?: unknown;
  /** Durable far-side memory host used by session recall. */
  readonly memory?: NodeMemoryHost | null;
}

/** First offending field of a `POST /node/session/turn` body, or null. */
export function nodeSessionTurnRequestInvalid(input: unknown): string | null {
  if (!isPlainObject(input)) return 'a session turn body is an object';
  if (typeof input.sessionId !== 'string' || input.sessionId.length === 0) {
    return 'a session turn body needs a sessionId string';
  }
  if (typeof input.text !== 'string') return 'a session turn body needs a text string';
  if (typeof input.role !== 'string') return 'a session turn body needs a role string';
  return null;
}

/** First offending field of a `POST /node/session/recall` body, or null. */
export function nodeSessionRecallRequestInvalid(input: unknown): string | null {
  if (!isPlainObject(input)) return 'a session recall body is an object';
  const unknownFields = Object.keys(input)
    .filter((key) => !['sessionId', 'query', 'scope', 'limit', 'ticket'].includes(key));
  if (unknownFields.length > 0) return `session recall body has unknown fields: ${unknownFields.join(', ')}`;
  if (typeof input.sessionId !== 'string' || input.sessionId.length === 0) {
    return 'a session recall body needs a sessionId string';
  }
  if (typeof input.query !== 'string' || input.query.trim().length === 0 || input.query.length > 512) {
    return 'a session recall body needs a non-empty bounded query';
  }
  if (input.scope !== undefined
    && (typeof input.scope !== 'string' || !(SESSION_SCOPES as readonly string[]).includes(input.scope))) {
    return `session recall scope must be one of ${SESSION_SCOPES.join(', ')}`;
  }
  if (input.limit !== undefined
    && (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 64)) {
    return 'session recall limit is an integer in [1, 64]';
  }
  if (input.ticket !== undefined && input.ticket !== null) {
    if (!isPlainObject(input.ticket)
      || Object.keys(input.ticket).some((key) => key !== 'schema' && key !== 'token')
      || input.ticket.schema !== MEMORY_SCHEMA_VERSIONS.TICKET
      || typeof input.ticket.token !== 'string' || input.ticket.token.trim().length === 0) {
      return 'session recall ticket is an operon.memory.ticket/1 reference';
    }
  }
  return null;
}

function summarySessionProblem(value: unknown): string | null {
  const problem = sessionIdProblem(value);
  return problem === null ? null : `session summary sessionId ${problem}`;
}

/**
 * Create a node session host over a turn ledger and an optional memory host.
 * Options are closed; a turn ledger rejects malformed turns with its closed
 * error, which this host maps to the session input code.
 */
export function createNodeSessionHost(options: unknown = {}): NodeSessionHost {
  if (!isPlainObject(options)) {
    throw new NodeError(NODE_ERRORS.CONFIG, 'node session host needs an options object');
  }
  const unknownFields = Object.keys(options).filter((key) => key !== 'ledger' && key !== 'memory');
  if (unknownFields.length > 0) {
    throw new NodeError(NODE_ERRORS.CONFIG, `node session host options have unknown fields: ${unknownFields.join(', ')}`);
  }
  let ledger: __agent.SessionLedger;
  if (options.ledger === undefined) {
    ledger = createSessionLedger();
  } else {
    const candidate = options.ledger as Partial<__agent.SessionLedger> | null;
    if (!isPlainObject(candidate) || typeof candidate.append !== 'function'
      || typeof candidate.recallContext !== 'function' || typeof candidate.summary !== 'function') {
      throw new NodeError(NODE_ERRORS.CONFIG, 'node session ledger provides append, recallContext and summary');
    }
    ledger = candidate as __agent.SessionLedger;
  }
  let memory: NodeMemoryHost | null = null;
  if (options.memory !== undefined && options.memory !== null) {
    const candidate = options.memory as Partial<NodeMemoryHost>;
    if (!isPlainObject(candidate) || !isPlainObject(candidate.provider)
      || typeof candidate.provider.recall !== 'function') {
      throw new NodeError(NODE_ERRORS.CONFIG, 'node session memory provides provider.recall');
    }
    memory = candidate as NodeMemoryHost;
  }

  const turn = async (input: unknown): Promise<unknown> => {
    const invalid = nodeSessionTurnRequestInvalid(input);
    if (invalid !== null) throw inputError(invalid);
    const body = input as Record<string, unknown>;
    try {
      const appended = ledger.append({
        sessionId: body.sessionId,
        role: body.role,
        text: body.text,
        ...(body.ordinal === undefined ? {} : { ordinal: body.ordinal }),
        ...(body.at === undefined ? {} : { at: body.at }),
        ...(body.origin === undefined ? {} : { origin: body.origin }),
        ...(body.skillRef === undefined ? {} : { skillRef: body.skillRef }),
        ...(body.meta === undefined ? {} : { meta: body.meta }),
      });
      return appended;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === SESSION_ERRORS.INVALID_INPUT) throw inputError((error as Error).message);
      throw error;
    }
  };

  const recall = async (input: unknown): Promise<unknown> => {
    const invalid = nodeSessionRecallRequestInvalid(input);
    if (invalid !== null) throw inputError(invalid);
    const body = input as {
      sessionId: string; query: string; scope?: SessionScope; limit?: number;
      ticket?: { schema: 'operon.memory.ticket/1'; token: string } | null;
    };
    let context: SessionContext;
    try {
      context = normalizeSessionContext(ledger.recallContext({
        sessionId: body.sessionId,
        scope: body.scope ?? 'all',
      }));
    } catch (error) {
      throw inputError(error instanceof Error ? error.message : 'malformed session recall context');
    }
    if (memory === null) {
      throw new NodeError(NODE_ERRORS.SESSION_FAILED, 'session recall needs a memory host');
    }
    const host = memory;
    const ticket = body.ticket ?? null;
    let recalled: unknown;
    try {
      recalled = await host.provider.recall({
        contract: MEMORY_PROVIDER_CONTRACT,
        schema: MEMORY_SCHEMA_VERSIONS.REQUEST,
        scope: 'remote',
        query: body.query,
        limit: body.limit ?? NODE_SESSION_DEFAULTS.limit,
        ticket,
        owner: null,
        deviceId: null,
        context,
      });
    } catch {
      throw new NodeError(NODE_ERRORS.SESSION_FAILED, 'the session memory host raised');
    }
    if (!isPlainObject(recalled)) {
      throw new NodeError(NODE_ERRORS.SESSION_FAILED, 'the session memory host returned a non-object result');
    }
    return Object.freeze({ sessionId: body.sessionId, context, recalled });
  };

  const summary = (sessionId: string): unknown => {
    const problem = summarySessionProblem(sessionId);
    if (problem !== null) throw inputError(problem);
    return ledger.summary(sessionId);
  };

  return Object.freeze({ turn, recall, summary });
}
