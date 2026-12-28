// Host tool gateway for sandbox-hosted tools.
//
// The gateway is the host-side dispatcher between an agent `tool` effect (or
// a skill tool call) and the immutable sandbox toolkit. It enforces a
// per-session call budget, an optional host policy hook that fails closed when
// it throws or returns anything but an explicit allow, and keeps a bounded
// per-session ledger of tool names, outcomes, failure codes and durations.
// Ledger rows intentionally carry no arguments and no outputs, so payloads and
// credential references never enter the audit trail.

import { SandboxError } from './errors.js';
import { deepFreeze, isPlainRecord } from './tool-types.js';
import type { SandboxToolContext, SandboxToolDescriptor, SandboxToolResult } from './tool-types.js';

export const TOOL_GATEWAY_ERRORS = Object.freeze({
  CONFIG: 'E_TOOL_GATEWAY_CONFIG',
  INPUT: 'E_TOOL_GATEWAY_INPUT',
  BUDGET: 'E_TOOL_GATEWAY_BUDGET',
  DENIED: 'E_TOOL_GATEWAY_DENIED',
  EXECUTION: 'E_TOOL_GATEWAY_EXECUTION',
} as const);

export const TOOL_GATEWAY_DEFAULTS = Object.freeze({
  maxCallsPerSession: 64,
  maxLedgerEntries: 256,
});

const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const EFFECT_TOOL_MAX = 128;
const REASON_MAX = 200;
const DEFAULT_SESSION = 'default';
const OPTION_KEYS = ['toolkit', 'maxCallsPerSession', 'maxLedgerEntries', 'policy'] as const;
const CALL_OPTION_KEYS = ['sessionId'] as const;
const EFFECT_KEYS = ['type', 'tool', 'args'] as const;

export interface ToolGatewayCallOptions {
  readonly sessionId?: string;
}

export interface ToolGatewayPolicyInput {
  readonly tool: string;
  readonly input: unknown;
  readonly sessionId: string;
}

export type ToolGatewayPolicyDecision =
  | boolean
  | { readonly allow: boolean; readonly reason?: string };

export type ToolGatewayPolicy = (
  call: ToolGatewayPolicyInput,
) => ToolGatewayPolicyDecision | Promise<ToolGatewayPolicyDecision>;

export interface ToolGatewayLedgerEntry {
  readonly seq: number;
  readonly tool: string;
  readonly ok: boolean;
  readonly code: string | null;
  readonly durationMs: number;
}

export interface ToolGatewayStats {
  readonly sessionId: string;
  readonly calls: number;
  readonly denied: number;
  readonly remaining: number;
  readonly ledgerEntries: number;
}

export interface ToolGatewayOptions {
  readonly toolkit: unknown;
  readonly maxCallsPerSession?: number;
  readonly maxLedgerEntries?: number;
  readonly policy?: ToolGatewayPolicy;
}

interface GatewayToolkit {
  readonly names: readonly string[];
  readonly describe: () => readonly SandboxToolDescriptor[];
  readonly execute: (name: string, input: unknown, context?: SandboxToolContext) => Promise<SandboxToolResult>;
}

export interface ToolGateway {
  readonly names: readonly string[];
  readonly maxCallsPerSession: number;
  describe(): readonly SandboxToolDescriptor[];
  execute(tool: string, input: unknown, options?: ToolGatewayCallOptions): Promise<SandboxToolResult>;
  executeEffect(effect: unknown, options?: ToolGatewayCallOptions): Promise<SandboxToolResult>;
  ledger(sessionId?: string): readonly ToolGatewayLedgerEntry[];
  stats(sessionId?: string): ToolGatewayStats;
}

interface SessionState {
  calls: number;
  denied: number;
  seq: number;
  readonly ledger: ToolGatewayLedgerEntry[];
}

const configError = (message: string, details: Record<string, unknown> = {}): SandboxError =>
  new SandboxError(TOOL_GATEWAY_ERRORS.CONFIG, message, details);

function configInteger(value: unknown, fallback: number, label: string, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw configError(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function isToolkit(value: unknown): value is GatewayToolkit {
  return isPlainRecord(value)
    && Array.isArray(value.names)
    && value.names.every((entry) => typeof entry === 'string')
    && typeof value.describe === 'function'
    && typeof value.execute === 'function';
}

function failure(name: string, code: string, message: string, details: Record<string, unknown>): SandboxToolResult {
  return Object.freeze({
    ok: false,
    name,
    output: null,
    error: Object.freeze({ code, message, details: deepFreeze(details) }),
    durationMs: 0,
  });
}

function labelOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseCallOptions(raw: unknown): string | null {
  if (raw === undefined) return DEFAULT_SESSION;
  if (!isPlainRecord(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (!(CALL_OPTION_KEYS as readonly string[]).includes(key)) return null;
  }
  const sessionId = raw.sessionId;
  if (sessionId === undefined) return DEFAULT_SESSION;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  return sessionId;
}

function denyReason(decision: unknown): string | null {
  if (!isPlainRecord(decision) || typeof decision.reason !== 'string') return null;
  const reason = decision.reason.trim();
  if (reason.length === 0 || reason.length > REASON_MAX || /[\u0000-\u001f\u007f]/.test(reason)) return null;
  return reason;
}

export function createToolGateway(rawOptions: unknown = {}): ToolGateway {
  if (!isPlainRecord(rawOptions)) throw configError('tool gateway options must be an object');
  for (const key of Object.keys(rawOptions)) {
    if (!(OPTION_KEYS as readonly string[]).includes(key)) {
      throw configError(`tool gateway has unknown option ${key}`, { option: key });
    }
  }
  if (!isToolkit(rawOptions.toolkit)) {
    throw configError('tool gateway needs a toolkit with names, describe() and execute()');
  }
  const toolkit = rawOptions.toolkit;
  const maxCallsPerSession = configInteger(
    rawOptions.maxCallsPerSession, TOOL_GATEWAY_DEFAULTS.maxCallsPerSession, 'maxCallsPerSession', 1, 100000,
  );
  const maxLedgerEntries = configInteger(
    rawOptions.maxLedgerEntries, TOOL_GATEWAY_DEFAULTS.maxLedgerEntries, 'maxLedgerEntries', 1, 4096,
  );
  const rawPolicy = rawOptions.policy;
  if (rawPolicy !== undefined && typeof rawPolicy !== 'function') {
    throw configError('tool gateway policy must be a function');
  }
  const policy = (rawPolicy ?? null) as ToolGatewayPolicy | null;
  const sessions = new Map<string, SessionState>();
  const names = Object.freeze([...toolkit.names]);

  const sessionOf = (sessionId: string): SessionState => {
    let session = sessions.get(sessionId);
    if (session === undefined) {
      session = { calls: 0, denied: 0, seq: 0, ledger: [] };
      sessions.set(sessionId, session);
    }
    return session;
  };

  const record = (
    session: SessionState, tool: string, ok: boolean, code: string | null, durationMs: number,
  ): void => {
    session.seq += 1;
    session.ledger.push(Object.freeze({ seq: session.seq, tool, ok, code, durationMs }));
    if (session.ledger.length > maxLedgerEntries) session.ledger.shift();
  };

  const execute = async (
    tool: string, input: unknown, options?: ToolGatewayCallOptions,
  ): Promise<SandboxToolResult> => {
    const label = labelOf(tool);
    const sessionId = parseCallOptions(options);
    if (sessionId === null) {
      return failure(label, TOOL_GATEWAY_ERRORS.INPUT, 'tool gateway call options must be { sessionId? }', {});
    }
    const session = sessionOf(sessionId);
    if (session.calls >= maxCallsPerSession) {
      session.denied += 1;
      record(session, label, false, TOOL_GATEWAY_ERRORS.BUDGET, 0);
      return failure(
        label, TOOL_GATEWAY_ERRORS.BUDGET,
        `tool gateway call budget of ${maxCallsPerSession} calls per session is exhausted`,
        { sessionId, limit: maxCallsPerSession },
      );
    }
    if (policy !== null) {
      let allowed = false;
      let reason: string | null = null;
      try {
        const decision = await policy({ tool: label, input, sessionId });
        allowed = decision === true || (isPlainRecord(decision) && decision.allow === true);
        if (!allowed) reason = denyReason(decision);
      } catch {
        allowed = false;
      }
      if (!allowed) {
        session.denied += 1;
        record(session, label, false, TOOL_GATEWAY_ERRORS.DENIED, 0);
        const message = reason === null
          ? 'tool call was denied by host policy'
          : `tool call was denied by host policy: ${reason}`;
        return failure(label, TOOL_GATEWAY_ERRORS.DENIED, message, reason === null ? {} : { reason });
      }
    }
    session.calls += 1;
    let result: SandboxToolResult;
    try {
      result = await toolkit.execute(tool, input, { runId: sessionId });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      result = failure(label, TOOL_GATEWAY_ERRORS.EXECUTION, `tool gateway execution failed: ${detail}`, {});
    }
    const code = result.error === null ? null : result.error.code;
    record(session, result.name, result.ok, code, result.durationMs);
    return result;
  };

  const executeEffect = async (
    effect: unknown, options?: ToolGatewayCallOptions,
  ): Promise<SandboxToolResult> => {
    const label = isPlainRecord(effect) ? labelOf(effect.tool) : '';
    if (!isPlainRecord(effect)
      || effect.type !== 'tool'
      || Object.keys(effect).some((key) => !(EFFECT_KEYS as readonly string[]).includes(key))
      || typeof effect.tool !== 'string'
      || effect.tool.length === 0
      || effect.tool.length > EFFECT_TOOL_MAX
      || /[\u0000-\u001f\u007f]/.test(effect.tool)
      || (effect.args !== undefined && !isPlainRecord(effect.args))) {
      return failure(label, TOOL_GATEWAY_ERRORS.INPUT, 'tool effect must be { type: "tool", tool, args? }', {});
    }
    return execute(effect.tool, effect.args === undefined ? {} : effect.args, options);
  };

  return Object.freeze({
    names,
    maxCallsPerSession,
    describe(): readonly SandboxToolDescriptor[] {
      return toolkit.describe();
    },
    execute,
    executeEffect,
    ledger(sessionId: string = DEFAULT_SESSION): readonly ToolGatewayLedgerEntry[] {
      const session = sessions.get(sessionId);
      if (session === undefined) return Object.freeze([]);
      return Object.freeze(session.ledger.map((entry) => entry));
    },
    stats(sessionId: string = DEFAULT_SESSION): ToolGatewayStats {
      const session = sessions.get(sessionId);
      const calls = session?.calls ?? 0;
      const denied = session?.denied ?? 0;
      return Object.freeze({
        sessionId,
        calls,
        denied,
        remaining: maxCallsPerSession - calls,
        ledgerEntries: session?.ledger.length ?? 0,
      });
    },
  });
}
