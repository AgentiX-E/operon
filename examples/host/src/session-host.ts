// Example host wiring for a scripted two-turn session.
//
// The host owns a node session ledger and an optional memory host; this
// surface adds `runTurns` so a demo or test can replay a scripted transcript
// in order without duplicating the turn envelope. Every turn goes through the
// product session host, so ordinals and recall context stay authoritative.

import { createNodeSessionHost } from '@agentix-e/operon-node';
import { HOST_ERRORS, fail } from './errors.js';

const OPTION_KEYS = ['memory', 'ledger'];

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export interface ScriptedTurn {
  readonly role: string;
  readonly text: string;
}

export interface SessionHostOptions {
  readonly memory?: unknown;
  readonly ledger?: unknown;
}

export interface SessionHost {
  turn(input: unknown): Promise<unknown>;
  recall(input: unknown): Promise<unknown>;
  summary(sessionId: string): unknown;
  runTurns(sessionId: string, turns: readonly ScriptedTurn[]): Promise<readonly unknown[]>;
}

/** Build the session host over an optional memory host and shared ledger. */
export function createSessionHost(options: SessionHostOptions = {}): SessionHost {
  if (!isObject(options)) fail(HOST_ERRORS.INPUT, 'session host options must be an object');
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.includes(key)) fail(HOST_ERRORS.INPUT, `session host options carry unknown field ${key}`);
  }
  const inner = createNodeSessionHost({
    ...(options.memory === undefined || options.memory === null ? {} : { memory: options.memory }),
    ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
  });
  const runTurns = async (sessionId: string, turns: readonly ScriptedTurn[]): Promise<readonly unknown[]> => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      fail(HOST_ERRORS.INPUT, 'session host runTurns needs a sessionId');
    }
    if (!Array.isArray(turns)) fail(HOST_ERRORS.INPUT, 'session host runTurns needs a turns array');
    const results: unknown[] = [];
    for (const turn of turns) {
      if (!isObject(turn) || typeof turn.role !== 'string' || typeof turn.text !== 'string') {
        fail(HOST_ERRORS.INPUT, 'session host turn needs role and text strings');
      }
      results.push(await inner.turn({ sessionId, role: turn.role, text: turn.text }));
    }
    return Object.freeze(results);
  };
  return Object.freeze({
    turn: (input: unknown) => inner.turn(input),
    recall: (input: unknown) => inner.recall(input),
    summary: (sessionId: string) => inner.summary(sessionId),
    runTurns,
  });
}
