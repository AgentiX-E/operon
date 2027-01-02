// Entry 7: session ledger and memory recall.
//
// The client does not keep a second ledger and never invents an ordinal: the
// host answers with the turn it appended, the ledger summary, the ordered
// turns or the recall context, and this entry refuses a reply that does not
// match the documented shape. Every call names its session explicitly: the
// configured id is the default and a per-call override is validated before a
// request leaves the browser, so the session id is passed through untouched
// instead of being derived from the opaque transport handle.

import {
  SESSION_ORIGINS, SESSION_ROLES, SESSION_SCOPES, SESSION_TURN_SCHEMA, sessionIdProblem,
} from '@agentix-e/operon-specs';
import type {
  SessionOrigin, SessionRole, SessionScope, SessionSkillRef, SessionTurnMeta,
} from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from '../errors.js';
import { isPlainObject } from '../guards.js';
import type {
  SessionEntry, SessionEntryState, SessionRecallInput, SessionRecallRecord, SessionSummaryRecord,
  SessionTurnInput, SessionTurnRecord, Transport,
} from '../types.js';
import { firstResult, requireArray, requireInteger, requireString } from './shared.js';

export const SESSION_ENTRY_PATHS = Object.freeze({
  turns: '/sessions/turns',
  summary: '/sessions/summary',
  recall: '/sessions/recall',
} as const);

const HEX64 = /^[0-9a-f]{64}$/;
const OPTION_KEYS = ['transport', 'sessionId'] as const;
const TURN_KEYS = [
  'schema', 'sessionId', 'ordinal', 'role', 'text', 'at', 'digest', 'origin', 'skillRef', 'meta',
] as const;
const TURN_INPUT_KEYS = ['sessionId', 'role', 'text', 'origin', 'skillRef', 'meta'] as const;
const RECALL_INPUT_KEYS = ['sessionId', 'query', 'scope', 'limit', 'ticket'] as const;
const SUMMARY_KEYS = ['sessionId', 'turns', 'pending', 'nextOrdinal', 'lastDigest', 'lastAt'] as const;
const CONTEXT_KEYS = ['sessionId', 'scope', 'turn', 'beforeTurn'] as const;
const RECALL_REPLY_KEYS = ['sessionId', 'context', 'recalled'] as const;
const SKILL_REF_KEYS = ['skillId', 'op'] as const;
const META_KEYS = ['agentId', 'model'] as const;
const TICKET_KEYS = ['schema', 'token'] as const;

const seg = (value: string): string => encodeURIComponent(value);

function closedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
  code: string = PLAYGROUND_ERRORS.ENTRY,
): void {
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    fail(code, `${what} carries unknown fields: ${unknown.join(', ')}`, { what, unknown });
  }
}

function sessionIdOrFail(value: unknown, what: string): string {
  const problem = sessionIdProblem(value);
  if (problem !== null) {
    fail(PLAYGROUND_ERRORS.SESSION, `${what} is not a valid session id (${problem})`, {
      problem,
      sessionId: value ?? null,
    });
  }
  return value as string;
}

function roleOrFail(value: unknown, what: string): SessionRole {
  if (typeof value !== 'string' || !(SESSION_ROLES as readonly string[]).includes(value)) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be one of ${SESSION_ROLES.join(', ')}`, { what });
  }
  return value as SessionRole;
}

function originOrFail(value: unknown, what: string): SessionOrigin {
  if (typeof value !== 'string' || !(SESSION_ORIGINS as readonly string[]).includes(value)) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be one of ${SESSION_ORIGINS.join(', ')}`, { what });
  }
  return value as SessionOrigin;
}

function skillRefOrFail(value: unknown, what: string): SessionSkillRef {
  if (!isPlainObject(value)) fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be an object`, { what });
  closedKeys(value, SKILL_REF_KEYS, what);
  const skillId = requireString(value.skillId, `${what}.skillId`);
  if (value.op !== 'read' && value.op !== 'act') {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what}.op must be read or act`, { what });
  }
  return Object.freeze({ skillId, op: value.op });
}

function metaOrFail(value: unknown, what: string): SessionTurnMeta {
  if (!isPlainObject(value)) fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be an object`, { what });
  closedKeys(value, META_KEYS, what);
  const meta: { agentId?: string; model?: string } = {};
  for (const key of META_KEYS) {
    if (value[key] !== undefined) {
      meta[key] = requireString(value[key], `${what}.${key}`);
    }
  }
  return Object.freeze(meta);
}

function ticketOrFail(value: unknown, what: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be an object or null`, { what });
  closedKeys(value, TICKET_KEYS, what);
  return Object.freeze({
    schema: requireString(value.schema, `${what}.schema`),
    token: requireString(value.token, `${what}.token`),
  });
}

function parseTurn(raw: unknown, expectedSessionId: string, what: string): SessionTurnRecord {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be an object`, { what });
  closedKeys(raw, TURN_KEYS, what);
  if (raw.schema !== SESSION_TURN_SCHEMA) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what}.schema must be ${SESSION_TURN_SCHEMA}`, { what });
  }
  const sessionId = requireString(raw.sessionId, `${what}.sessionId`);
  if (sessionId !== expectedSessionId) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} names another session`, { what, sessionId });
  }
  const ordinal = requireInteger(raw.ordinal, `${what}.ordinal`, { min: 0 });
  const role = roleOrFail(raw.role, `${what}.role`);
  const text = requireString(raw.text, `${what}.text`);
  const at = requireInteger(raw.at, `${what}.at`, { min: 0 });
  const digest = requireString(raw.digest, `${what}.digest`);
  if (!HEX64.test(digest)) fail(PLAYGROUND_ERRORS.ENTRY, `${what}.digest must be 64 lowercase hex`, { what });
  const turn: {
    schema: typeof SESSION_TURN_SCHEMA;
    sessionId: string;
    ordinal: number;
    role: SessionRole;
    text: string;
    at: number;
    digest: string;
    origin?: SessionOrigin;
    skillRef?: SessionSkillRef;
    meta?: SessionTurnMeta;
  } = {
    schema: SESSION_TURN_SCHEMA,
    sessionId,
    ordinal,
    role,
    text,
    at,
    digest,
  };
  if (raw.origin !== undefined) {
    turn.origin = originOrFail(raw.origin, `${what}.origin`);
  }
  if (raw.skillRef !== undefined) {
    turn.skillRef = skillRefOrFail(raw.skillRef, `${what}.skillRef`);
  }
  if (raw.meta !== undefined) {
    turn.meta = metaOrFail(raw.meta, `${what}.meta`);
  }
  return Object.freeze(turn);
}

function nullableDigest(value: unknown, what: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !HEX64.test(value)) {
    fail(PLAYGROUND_ERRORS.ENTRY, `${what} must be 64 lowercase hex or null`, { what });
  }
  return value;
}

function nullableInteger(value: unknown, what: string): number | null {
  if (value === null) return null;
  return requireInteger(value, what, { min: 0 });
}

function parseSummary(raw: unknown, expectedSessionId: string): SessionSummaryRecord {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'session summary must be an object');
  closedKeys(raw, SUMMARY_KEYS, 'session summary');
  const sessionId = requireString(raw.sessionId, 'summary.sessionId');
  if (sessionId !== expectedSessionId) {
    fail(PLAYGROUND_ERRORS.ENTRY, 'session summary names another session', { sessionId });
  }
  const turns = requireInteger(raw.turns, 'summary.turns', { min: 0 });
  const pending = requireInteger(raw.pending, 'summary.pending', { min: 0 });
  if (pending > turns) {
    fail(PLAYGROUND_ERRORS.ENTRY, 'session summary pending turns cannot exceed recorded turns');
  }
  const nextOrdinal = requireInteger(raw.nextOrdinal, 'summary.nextOrdinal', { min: 0 });
  const lastDigest = nullableDigest(raw.lastDigest, 'summary.lastDigest');
  const lastAt = nullableInteger(raw.lastAt, 'summary.lastAt');
  return Object.freeze({ sessionId, turns, pending, nextOrdinal, lastDigest, lastAt });
}

function parseContext(raw: unknown, expectedSessionId: string): SessionRecallRecord['context'] {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'session recall context must be an object');
  closedKeys(raw, CONTEXT_KEYS, 'session recall context');
  const sessionId = requireString(raw.sessionId, 'context.sessionId');
  if (sessionId !== expectedSessionId) {
    fail(PLAYGROUND_ERRORS.ENTRY, 'session recall context names another session', { sessionId });
  }
  if (typeof raw.scope !== 'string' || !(SESSION_SCOPES as readonly string[]).includes(raw.scope)) {
    fail(PLAYGROUND_ERRORS.ENTRY, `session recall context scope must be one of ${SESSION_SCOPES.join(', ')}`);
  }
  const beforeTurn = requireInteger(raw.beforeTurn, 'context.beforeTurn', { min: 0 });
  const context: {
    sessionId: string;
    scope: SessionScope;
    beforeTurn: number;
    turn?: number;
  } = {
    sessionId,
    scope: raw.scope as SessionScope,
    beforeTurn,
  };
  if (raw.turn !== undefined) context.turn = requireInteger(raw.turn, 'context.turn', { min: 0 });
  return Object.freeze(context);
}

function parseRecall(raw: unknown, expectedSessionId: string): SessionRecallRecord {
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.ENTRY, 'session recall reply must be an object');
  closedKeys(raw, RECALL_REPLY_KEYS, 'session recall reply');
  const sessionId = requireString(raw.sessionId, 'recall.sessionId');
  if (sessionId !== expectedSessionId) {
    fail(PLAYGROUND_ERRORS.ENTRY, 'session recall reply names another session', { sessionId });
  }
  const context = parseContext(raw.context, expectedSessionId);
  if (!isPlainObject(raw.recalled)) {
    fail(PLAYGROUND_ERRORS.ENTRY, 'session recall recalled must be an object');
  }
  const recalled = Object.freeze({ ...raw.recalled });
  return Object.freeze({ sessionId, context, recalled });
}

export function createSessionEntry(input: { transport: Transport; sessionId: string }): SessionEntry {
  const raw: unknown = input;
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.CONFIG, 'the session entry needs an options object');
  closedKeys(raw, OPTION_KEYS, 'session entry options', PLAYGROUND_ERRORS.CONFIG);
  const transport = raw.transport as Partial<Transport> | undefined;
  if (!transport || typeof transport.requestEnvelope !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'the session entry needs a transport');
  }
  const client = transport as Transport;
  const defaultSessionId = sessionIdOrFail(raw.sessionId, 'session entry sessionId');

  let activeSessionId = defaultSessionId;
  let turns: readonly SessionTurnRecord[] = Object.freeze([]);
  let summary: SessionSummaryRecord | null = null;
  let recall: SessionRecallRecord | null = null;

  function select(sessionId: string): void {
    if (sessionId === activeSessionId) return;
    activeSessionId = sessionId;
    turns = Object.freeze([]);
    summary = null;
    recall = null;
  }

  const entry: SessionEntry = {
    sessionId: defaultSessionId,
    getState(): SessionEntryState {
      return Object.freeze({
        sessionId: activeSessionId,
        turns: Object.freeze([...turns]),
        summary,
        recall,
      });
    },
    async appendTurn(input: SessionTurnInput): Promise<SessionTurnRecord> {
      const rawTurn: unknown = input;
      if (!isPlainObject(rawTurn)) fail(PLAYGROUND_ERRORS.ENTRY, 'a session turn must be an object');
      closedKeys(rawTurn, TURN_INPUT_KEYS, 'session turn');
      const sessionId = rawTurn.sessionId === undefined
        ? defaultSessionId
        : sessionIdOrFail(rawTurn.sessionId, 'session turn sessionId');
      const role = roleOrFail(rawTurn.role, 'session turn role');
      const text = requireString(rawTurn.text, 'session turn text');
      const body: Record<string, unknown> = { sessionId, role, text };
      if (rawTurn.origin !== undefined) body.origin = originOrFail(rawTurn.origin, 'session turn origin');
      if (rawTurn.skillRef !== undefined) body.skillRef = skillRefOrFail(rawTurn.skillRef, 'session turn skillRef');
      if (rawTurn.meta !== undefined) body.meta = metaOrFail(rawTurn.meta, 'session turn meta');
      const envelope = await client.requestEnvelope({ method: 'POST', path: SESSION_ENTRY_PATHS.turns, body });
      const turn = parseTurn(firstResult(envelope, 'session turn'), sessionId, 'session turn');
      select(sessionId);
      turns = Object.freeze([...turns, turn]);
      return turn;
    },
    async listTurns(sessionId?: string): Promise<readonly SessionTurnRecord[]> {
      const resolved = sessionId === undefined ? defaultSessionId : sessionIdOrFail(sessionId, 'session list sessionId');
      const envelope = await client.requestEnvelope({
        method: 'GET',
        path: `${SESSION_ENTRY_PATHS.turns}?sessionId=${seg(resolved)}`,
      });
      const result = firstResult(envelope, 'session turns');
      closedKeys(result, ['sessionId', 'turns'], 'session turns');
      const named = requireString(result.sessionId, 'turns.sessionId');
      if (named !== resolved) {
        fail(PLAYGROUND_ERRORS.ENTRY, 'session turns name another session', { sessionId: named });
      }
      let previous = -1;
      const list = requireArray(result.turns, 'turns').map((item) => {
        const turn = parseTurn(item, resolved, 'session turn');
        if (turn.ordinal <= previous) {
          fail(PLAYGROUND_ERRORS.ENTRY, 'session turn ordinals must strictly increase');
        }
        previous = turn.ordinal;
        return turn;
      });
      select(resolved);
      turns = Object.freeze(list);
      return turns;
    },
    async summary(sessionId?: string): Promise<SessionSummaryRecord> {
      const resolved = sessionId === undefined ? defaultSessionId : sessionIdOrFail(sessionId, 'session summary sessionId');
      const envelope = await client.requestEnvelope({
        method: 'GET',
        path: `${SESSION_ENTRY_PATHS.summary}?sessionId=${seg(resolved)}`,
      });
      const next = parseSummary(firstResult(envelope, 'session summary'), resolved);
      select(resolved);
      summary = next;
      return next;
    },
    async recall(input: SessionRecallInput): Promise<SessionRecallRecord> {
      const rawRecall: unknown = input;
      if (!isPlainObject(rawRecall)) fail(PLAYGROUND_ERRORS.ENTRY, 'a session recall must be an object');
      closedKeys(rawRecall, RECALL_INPUT_KEYS, 'session recall');
      const sessionId = rawRecall.sessionId === undefined
        ? defaultSessionId
        : sessionIdOrFail(rawRecall.sessionId, 'session recall sessionId');
      const query = requireString(rawRecall.query, 'session recall query');
      if (query.length > 512) fail(PLAYGROUND_ERRORS.ENTRY, 'session recall query is limited to 512 characters');
      const body: Record<string, unknown> = { sessionId, query };
      if (rawRecall.scope !== undefined) {
        if (typeof rawRecall.scope !== 'string' || !(SESSION_SCOPES as readonly string[]).includes(rawRecall.scope)) {
          fail(PLAYGROUND_ERRORS.ENTRY, `session recall scope must be one of ${SESSION_SCOPES.join(', ')}`);
        }
        body.scope = rawRecall.scope;
      }
      if (rawRecall.limit !== undefined) {
        const limit = requireInteger(rawRecall.limit, 'session recall limit', { min: 1 });
        if (limit > 64) fail(PLAYGROUND_ERRORS.ENTRY, 'session recall limit is an integer in [1, 64]');
        body.limit = limit;
      }
      if (rawRecall.ticket !== undefined && rawRecall.ticket !== null) {
        body.ticket = ticketOrFail(rawRecall.ticket, 'session recall ticket');
      }
      const envelope = await client.requestEnvelope({ method: 'POST', path: SESSION_ENTRY_PATHS.recall, body });
      const next = parseRecall(firstResult(envelope, 'session recall'), sessionId);
      select(sessionId);
      recall = next;
      return next;
    },
  };
  return Object.freeze(entry);
}
