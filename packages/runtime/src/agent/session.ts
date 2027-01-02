// Session ledger: an ordered, digest-chained turn log with write-behind
// memory flushing. Context objects use the closed `SessionContext` shape, so a
// recall asks only for turns before `beforeTurn` (the current turn cannot echo
// itself) and a proposal names the exact ordinal it records.

import {
  normalizeSessionContext,
  normalizeSessionTurn,
  sessionIdProblem,
} from '@agentix-e/operon-specs';
import type { SessionContext, SessionScope, SessionSkillRef, SessionOrigin, SessionTurn, SessionTurnMeta } from '@agentix-e/operon-specs';
import { hash as runtimeHash } from './hash.js';

export const SESSION_ERRORS = Object.freeze({
  CONFIG: 'E_SESSION_CONFIG',
  INVALID_INPUT: 'E_SESSION_INVALID_INPUT',
  FLUSH_REQUIRED: 'E_SESSION_FLUSH_REQUIRED',
} as const);

export class SessionError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
    this.details = details;
  }
}

export interface SessionLedgerOptions {
  readonly now?: () => number;
  readonly hash?: (canonicalJson: string) => string;
  readonly maxTurnsPerSession?: number;
  readonly writeBehind?: boolean;
}

export interface SessionTurnInput {
  readonly sessionId: string;
  readonly role: SessionTurn['role'];
  readonly text: string;
  readonly ordinal?: number;
  readonly at?: number;
  readonly origin?: SessionOrigin;
  readonly skillRef?: SessionSkillRef;
  readonly meta?: SessionTurnMeta;
}

export interface SessionProposalEntry {
  readonly text: string;
  readonly context: SessionContext;
}

export type SessionPropose = (entry: SessionProposalEntry) => unknown;

export interface SessionSummary {
  readonly sessionId: string;
  readonly turns: number;
  readonly pending: number;
  readonly nextOrdinal: number;
  readonly lastDigest: string | null;
  readonly lastAt: number | null;
}

export interface SessionLedger {
  append(input: unknown): SessionTurn;
  nextOrdinal(sessionId: string): number;
  turns(sessionId: string): readonly SessionTurn[];
  pending(sessionId?: string): readonly SessionTurn[];
  recallContext(input: unknown): SessionContext;
  proposeContext(turn: SessionTurn): SessionContext;
  flush(propose?: SessionPropose): Promise<Readonly<{ flushed: number; failed: number }>>;
  summary(sessionId: string): SessionSummary;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function configFail(message: string): never {
  throw new SessionError(SESSION_ERRORS.CONFIG, message);
}

function inputFail(message: string): never {
  throw new SessionError(SESSION_ERRORS.INVALID_INPUT, message);
}

function validSessionId(value: unknown, what: string): string {
  const problem = sessionIdProblem(value);
  if (problem !== null) inputFail(`${what} ${problem}`);
  return value as string;
}

/**
 * Create an in-memory session ledger. Turns are digest-chained per session,
 * ordinals are strictly increasing, and `writeBehind` defers memory proposals
 * until `flush` is called in ordinal order.
 */
export function createSessionLedger(options: unknown = {}): SessionLedger {
  if (!isPlainObject(options)) configFail('session ledger needs an options object');
  const allowed = ['now', 'hash', 'maxTurnsPerSession', 'writeBehind'];
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) configFail(`session ledger options have unknown fields: ${unknown.join(', ')}`);
  const now = options.now === undefined ? (): number => Date.now() : options.now;
  if (typeof now !== 'function') configFail('session ledger now must be a function');
  const hashFn = options.hash === undefined ? runtimeHash : options.hash;
  if (typeof hashFn !== 'function') configFail('session ledger hash must be a function');
  const maxTurns = options.maxTurnsPerSession === undefined ? 512 : options.maxTurnsPerSession;
  if (!Number.isInteger(maxTurns) || (maxTurns as number) < 1 || (maxTurns as number) > 10000) {
    configFail('session ledger maxTurnsPerSession must be an integer 1..10000');
  }
  const writeBehind = options.writeBehind === undefined ? true : options.writeBehind;
  if (typeof writeBehind !== 'boolean') configFail('session ledger writeBehind must be a boolean');

  const clock = now as () => number;
  const digest = hashFn as (canonicalJson: string) => string;
  const limit = maxTurns as number;
  const sessions = new Map<string, SessionTurn[]>();
  const pending = new Map<string, SessionTurn[]>();

  const requireTurns = (sessionId: string): SessionTurn[] => {
    let list = sessions.get(sessionId);
    if (list === undefined) {
      list = [];
      sessions.set(sessionId, list);
    }
    return list;
  };

  const nextOrdinalFor = (sessionId: string): number => {
    const list = sessions.get(sessionId) ?? [];
    const last = list.at(-1);
    return last === undefined ? 0 : last.ordinal + 1;
  };

  const ledger: SessionLedger = {
    append(input: unknown): SessionTurn {
      if (!isPlainObject(input)) inputFail('session turn input must be an object');
      const allowedInput = ['sessionId', 'role', 'text', 'ordinal', 'at', 'origin', 'skillRef', 'meta'];
      const unknownFields = Object.keys(input).filter((key) => !allowedInput.includes(key));
      if (unknownFields.length > 0) inputFail(`session turn input has unknown fields: ${unknownFields.join(', ')}`);
      const sessionId = validSessionId(input.sessionId, 'session turn sessionId');
      const next = nextOrdinalFor(sessionId);
      let ordinal = next;
      if (input.ordinal !== undefined) {
        if (!Number.isInteger(input.ordinal) || (input.ordinal as number) < next) {
          inputFail(`session turn ordinal must be an integer of at least ${next}`);
        }
        ordinal = input.ordinal as number;
      }
      let at = input.at;
      if (at === undefined) at = clock();
      if (!Number.isFinite(at) || !Number.isInteger(at) || (at as number) < 0) {
        inputFail('session turn at must be a non-negative integer');
      }
      let turn: SessionTurn;
      try {
        turn = normalizeSessionTurn({
          schema: 'operon.session.turn/1',
          sessionId,
          ordinal,
          role: input.role,
          text: input.text,
          at,
          ...(input.origin === undefined ? {} : { origin: input.origin }),
          ...(input.skillRef === undefined ? {} : { skillRef: input.skillRef }),
          ...(input.meta === undefined ? {} : { meta: input.meta }),
        }, digest);
      } catch (error) {
        throw new SessionError(
          SESSION_ERRORS.INVALID_INPUT,
          error instanceof Error ? error.message : 'malformed session turn',
        );
      }
      const list = requireTurns(sessionId);
      list.push(turn);
      while (list.length > limit) {
        const dropped = list.shift();
        if (dropped !== undefined) {
          const queue = pending.get(sessionId);
          if (queue !== undefined) {
            const index = queue.findIndex((entry) => entry.digest === dropped.digest);
            if (index >= 0) queue.splice(index, 1);
          }
        }
      }
      if (writeBehind as boolean) {
        const queue = pending.get(sessionId) ?? [];
        queue.push(turn);
        pending.set(sessionId, queue);
      }
      return turn;
    },
    nextOrdinal(sessionId: string): number {
      return nextOrdinalFor(validSessionId(sessionId, 'session nextOrdinal sessionId'));
    },
    turns(sessionId: string): readonly SessionTurn[] {
      const sid = validSessionId(sessionId, 'session turns sessionId');
      return Object.freeze([...(sessions.get(sid) ?? [])]);
    },
    pending(sessionId?: string): readonly SessionTurn[] {
      if (sessionId !== undefined) {
        const sid = validSessionId(sessionId, 'session pending sessionId');
        return Object.freeze([...(pending.get(sid) ?? [])]);
      }
      const all: SessionTurn[] = [];
      for (const queue of pending.values()) all.push(...queue);
      return Object.freeze(all);
    },
    recallContext(input: unknown): SessionContext {
      if (!isPlainObject(input)) inputFail('recallContext needs an object');
      const unknown = Object.keys(input).filter((key) => key !== 'sessionId' && key !== 'scope');
      if (unknown.length > 0) inputFail('recallContext has unknown fields');
      const sessionId = validSessionId(input.sessionId, 'recallContext sessionId');
      const scope = input.scope === undefined ? 'all' : input.scope;
      if (typeof scope !== 'string' || !['session', 'cross-session', 'all'].includes(scope)) {
        inputFail('recallContext scope must be session, cross-session or all');
      }
      return normalizeSessionContext({
        sessionId,
        scope: scope as SessionScope,
        beforeTurn: nextOrdinalFor(sessionId),
      });
    },
    proposeContext(turn: SessionTurn): SessionContext {
      if (!isPlainObject(turn) || typeof turn.sessionId !== 'string' || !Number.isInteger(turn.ordinal)) {
        inputFail('proposeContext needs a normalized session turn');
      }
      const sid = validSessionId(turn.sessionId, 'proposeContext sessionId');
      return normalizeSessionContext({ sessionId: sid, turn: turn.ordinal });
    },
    async flush(propose?: SessionPropose): Promise<Readonly<{ flushed: number; failed: number }>> {
      if (propose !== undefined && typeof propose !== 'function') inputFail('flush propose must be a function');
      const queued = [...pending.values()].flat().sort((left, right) => {
        if (left.sessionId === right.sessionId) return left.ordinal - right.ordinal;
        return Number(left.sessionId > right.sessionId) * 2 - 1;
      });
      if (queued.length === 0) return Object.freeze({ flushed: 0, failed: 0 });
      if (propose === undefined) {
        throw new SessionError(SESSION_ERRORS.FLUSH_REQUIRED, 'session ledger flush needs a propose function');
      }
      let flushed = 0;
      for (const turn of queued) {
        let outcome: unknown;
        try {
          outcome = await propose({ text: turn.text, context: ledger.proposeContext(turn) });
        } catch {
          return Object.freeze({ flushed, failed: 1 });
        }
        if (isPlainObject(outcome) && outcome.ok === false) {
          return Object.freeze({ flushed, failed: 1 });
        }
        const queue = pending.get(turn.sessionId);
        if (queue !== undefined) {
          const index = queue.findIndex((entry) => entry.digest === turn.digest);
          if (index >= 0) queue.splice(index, 1);
          if (queue.length === 0) pending.delete(turn.sessionId);
        }
        flushed += 1;
      }
      return Object.freeze({ flushed, failed: 0 });
    },
    summary(sessionId: string): SessionSummary {
      const sid = validSessionId(sessionId, 'session summary sessionId');
      const list = sessions.get(sid) ?? [];
      const last = list.at(-1);
      return Object.freeze({
        sessionId: sid,
        turns: list.length,
        pending: pending.get(sid)?.length ?? 0,
        nextOrdinal: nextOrdinalFor(sid),
        lastDigest: last === undefined ? null : last.digest,
        lastAt: last === undefined ? null : last.at,
      });
    },
  };
  return Object.freeze(ledger);
}
