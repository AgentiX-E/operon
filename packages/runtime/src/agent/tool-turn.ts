// Deterministic tool-turn guard for model-driven tool loops.
//
// A host that drives an LLM tool loop pays twice for a blind repeat: a second
// call with identical arguments either repeats a side effect or spends a
// request re-reading a result that is already in the conversation, and a
// verbatim retry after a failure cannot succeed where the first attempt did
// not. The guard is a pure synchronous bookkeeper over `(tool, canonical
// arguments)` pairs: `inspect` answers whether the host should execute a
// proposed call or answer the model with a correction instead, and `record`
// stores the outcome the host observed. It owns no I/O, no clock and no model
// call, so replaying the same call log reproduces the same verdicts byte for
// byte.
//
// `AGENT_TOOL_TURN_GUIDANCE` is the matching prose contract for hosts that
// want the same disciplines stated to the model up front: call only when the
// request needs it, never guess a missing required parameter, finish the
// request in dependency order, reuse earlier tool values verbatim, do not
// repeat a call that succeeded, and change arguments after a failure. Hosts may
// use the guidance alone, the guard alone, or both; neither names a benchmark,
// a task family or a provider.

import { canonical } from './hash.js';

export const TOOL_TURN_GUARD_SCHEMA = 'operon.agent.tool-turn-guard/v1';

export const TOOL_TURN_VERDICT_CODES = Object.freeze({
  ALLOW: 'allow',
  REPEAT_SUCCESS: 'repeat_success',
  REPEAT_FAILURE: 'repeat_failure',
});

export const AGENT_TOOL_TURN_GUIDANCE = [
  'Tool-use rules for every turn:',
  '1. Call a tool only when the request needs it and an available tool can fulfil it; never invent a tool, and use a tool that becomes available later to finish a pending request.',
  '2. Never guess a required parameter the user has not provided: ask the user for that value instead of calling the tool.',
  '3. Carry out everything the request asks for, in dependency order, and keep calling tools until it is complete.',
  '4. Reuse values exactly as earlier tool results returned them: copy them verbatim without rephrasing, reordering, re-casing or re-punctuating.',
  '5. Do not repeat a call that already succeeded, and stop calling tools once the request is complete.',
  '6. After a call fails, change its arguments or the tool instead of repeating the identical call.',
].join(' ');

export interface ToolTurnCall {
  readonly tool: string;
  readonly args?: unknown;
}

export interface ToolTurnVerdict {
  readonly allow: boolean;
  readonly code: string;
  readonly message: string | null;
}

export interface ToolTurnGuardOptions {
  /** Read-only tools whose identical call may legitimately repeat. */
  readonly repeatableTools?: readonly string[];
}

export interface ToolTurnGuardStats {
  inspected: number;
  recorded: number;
  blocked: number;
  failures: number;
}

export interface ToolTurnGuard {
  /** Judge one proposed call without executing it. Denials count as blocked. */
  inspect(call: unknown): ToolTurnVerdict;
  /** Store the outcome the host observed for a call it executed. */
  record(call: unknown, outcome: unknown): void;
  stats(): Readonly<ToolTurnGuardStats>;
  reset(): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function readCall(value: unknown): { tool: string; key: string } {
  if (!isRecord(value)) {
    throw new TypeError('tool turn call must be an object with a non-empty tool name');
  }
  const tool = value.tool;
  if (typeof tool !== 'string' || tool.trim() === '') {
    throw new TypeError('tool turn call must be an object with a non-empty tool name');
  }
  return { tool, key: `${tool}\u0000${canonical(value.args === undefined ? null : value.args)}` };
}

function readRepeatable(value: unknown): ReadonlySet<string> {
  if (value === undefined) return new Set<string>();
  if (!isRecord(value)) throw new TypeError('tool turn guard options must be an object');
  const raw = value.repeatableTools;
  if (raw === undefined) return new Set<string>();
  if (!Array.isArray(raw) || raw.some((name) => typeof name !== 'string' || name.trim() === '')) {
    throw new TypeError('tool turn guard repeatableTools must be an array of tool names');
  }
  return new Set(raw as readonly string[]);
}

/**
 * Create a turn guard. `repeatableTools` lists read-only tools that stay
 * callable with the same arguments; every other tool is refused once its
 * identical call is already recorded as succeeded or failed.
 */
export function createToolTurnGuard(options: unknown = undefined): ToolTurnGuard {
  const repeatable = readRepeatable(options);
  const outcomes = new Map<string, boolean>();
  const counters: ToolTurnGuardStats = { inspected: 0, recorded: 0, blocked: 0, failures: 0 };

  return {
    inspect(call: unknown): ToolTurnVerdict {
      const { tool, key } = readCall(call);
      counters.inspected += 1;
      const previous = outcomes.get(key);
      if (previous === undefined || repeatable.has(tool)) {
        return Object.freeze({ allow: true, code: TOOL_TURN_VERDICT_CODES.ALLOW, message: null });
      }
      counters.blocked += 1;
      if (previous) {
        return Object.freeze({
          allow: false,
          code: TOOL_TURN_VERDICT_CODES.REPEAT_SUCCESS,
          message: `Tool ${tool} already succeeded with these exact arguments; its result is already in the conversation. Use that result instead of calling it again.`,
        });
      }
      return Object.freeze({
        allow: false,
        code: TOOL_TURN_VERDICT_CODES.REPEAT_FAILURE,
        message: `Tool ${tool} already failed with these exact arguments. Change the arguments or choose another tool instead of repeating the same call.`,
      });
    },

    record(call: unknown, outcome: unknown): void {
      const { key } = readCall(call);
      if (!isRecord(outcome) || typeof outcome.ok !== 'boolean') {
        throw new TypeError('tool turn outcome must be an object with a boolean ok');
      }
      outcomes.set(key, outcome.ok);
      counters.recorded += 1;
      if (!outcome.ok) counters.failures += 1;
    },

    stats(): Readonly<ToolTurnGuardStats> {
      return Object.freeze({ ...counters });
    },

    reset(): void {
      outcomes.clear();
      counters.inspected = 0;
      counters.recorded = 0;
      counters.blocked = 0;
      counters.failures = 0;
    },
  };
}
