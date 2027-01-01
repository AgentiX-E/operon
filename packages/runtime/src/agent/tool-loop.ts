// Product tool-turn loop: one user turn of a model-driven tool session.
//
// The five deterministic policies that live beside this file only become
// useful when one loop applies them together: the turn policy chooses the
// first request's `tool_choice`, the turn guard refuses an identical repeat,
// the value ledger repairs a re-quoted tool value before dispatch, the
// action-claim audit checks a final answer against the calls that succeeded,
// and the finalize policy reserves the last round for a tool-free final
// answer. This module is that loop. It owns no transport, no clock and no provider: the
// host supplies `complete` (a model call) and `execute` (a tool call), and
// every policy stays a pure function of the conversation so a replay of the
// same completions and tool outcomes reproduces the same transcript.
//
// Nothing here names a benchmark, a provider or a task family. A host that
// wraps `createToolCallClient` behind `complete` (the composition layer does
// this with `createToolCallCompleter`) gets the product defaults: the tool
// guidance in the system prompt, the guard and the ledger on, one reserved
// final round, and hooks plus tool metrics when an observability facade is
// injected.

import { createFinalizePolicy, FINALIZE_ANSWER_GUIDANCE } from './finalize-policy.js';
import type { FinalizePolicy } from './finalize-policy.js';
import { turnToolChoice, TURN_TOOL_CHOICE_POLICIES } from './turn-policy.js';
import type { TurnToolChoicePolicy } from './turn-policy.js';
import { AGENT_TOOL_TURN_GUIDANCE, createToolTurnGuard } from './tool-turn.js';
import type { ToolTurnGuard } from './tool-turn.js';
import { createToolValueLedger } from './tool-fidelity.js';
import type { ToolValueLedger } from './tool-fidelity.js';
import { createActionClaimGuard } from './action-claims.js';
import type { ActionClaimGuard } from './action-claims.js';
import { safeAttributeCode } from '../observability/attributes.js';
import { isObservability } from '../observability/emit.js';
import type { Observability, ObservabilityIds } from '../observability/emit.js';

export const TOOL_LOOP_SCHEMA = 'operon.agent.tool-loop/v1';

export const TOOL_LOOP_ERRORS = Object.freeze({
  E_TOOL_LOOP_INPUT: 'E_TOOL_LOOP_INPUT',
  E_TOOL_LOOP_OUTPUT: 'E_TOOL_LOOP_OUTPUT',
} as const);

export type ToolLoopErrorCode = (typeof TOOL_LOOP_ERRORS)[keyof typeof TOOL_LOOP_ERRORS];

export class ToolLoopError extends Error {
  readonly code: ToolLoopErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ToolLoopErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ToolLoopError';
    this.code = code;
    this.details = details;
  }
}

const ROLES = Object.freeze(['system', 'user', 'assistant', 'tool'] as const);
export type ToolLoopRole = (typeof ROLES)[number];

/** One tool call as the model produced it. `arguments` is the raw JSON text. */
export interface ToolLoopCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
  /** Set when a provider adapter already refused the arguments; never executed. */
  readonly invalidReason?: string | null;
}

/** One conversation message in the neutral shape the loop keeps. */
export interface ToolLoopMessage {
  readonly role: ToolLoopRole;
  readonly content: string;
  readonly toolCalls?: readonly ToolLoopCall[];
  readonly toolCallId?: string;
}

export interface ToolLoopCompletion {
  readonly content?: string | null;
  readonly calls?: readonly ToolLoopCall[];
  readonly finishReason?: string | null;
}

export interface ToolLoopRequest {
  readonly messages: readonly ToolLoopMessage[];
  readonly tools: readonly unknown[];
  readonly toolChoice: 'auto' | 'none' | 'required';
  /** Zero-based request index within this run. */
  readonly step: number;
  readonly finalizing: boolean;
}

export type ToolLoopComplete = (request: ToolLoopRequest) => ToolLoopCompletion | Promise<ToolLoopCompletion>;

export interface ToolLoopCallContext {
  readonly step: number;
  readonly index: number;
  readonly callId: string;
}

export interface ToolLoopOptions {
  /** Model call. Receives the transcript and the offered tools. */
  readonly complete: ToolLoopComplete;
  /** Tool executor. Returning a value is success; throwing is a failed call. */
  readonly execute: (call: { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> },
    context: ToolLoopCallContext) => unknown;
  /** Tool descriptors offered to the model; empty means a chat-only loop. */
  readonly tools?: readonly unknown[];
  /** Hard tool-round limit and the final-answer reserve, as `createFinalizePolicy` takes them. */
  readonly limits: { readonly maxSteps: number; readonly reserveSteps?: number };
  /** Turn tool-choice policy; defaults to `inherit` (the model may answer directly). */
  readonly turnPolicy?: TurnToolChoicePolicy;
  /** Repeat-call guard; `true` (default) enables it with no repeatable tools. */
  readonly guard?: boolean | { readonly repeatableTools?: readonly string[] };
  /** Value ledger; `true` (default) enables it. */
  readonly fidelity?: boolean | { readonly minLength?: number };
  /**
   * Action-claim audit; `true` (default) inspects every final answer and
   * reports unsupported completion claims without changing the transcript.
   * `{ nudge: true }` feeds the corrective sentence back once per run.
   */
  readonly claims?: boolean | { readonly nudge?: boolean; readonly maxNudges?: number };
  /** `append` (default) adds `AGENT_TOOL_TURN_GUIDANCE` to the system message. */
  readonly guidance?: 'append' | 'none';
  readonly observability?: Observability | null;
  readonly ids?: ObservabilityIds;
}

export interface ToolLoopRunInput {
  readonly messages: readonly ToolLoopMessage[];
  /** Per-run tool override; omitted uses the loop's tools. */
  readonly tools?: readonly unknown[];
}

export type ToolLoopEnding = 'answer' | 'empty' | 'budget_finalize' | 'finalize_refused';

export interface ToolLoopRunResult {
  readonly schema: typeof TOOL_LOOP_SCHEMA;
  readonly answer: string;
  readonly messages: readonly ToolLoopMessage[];
  /** Requests sent to the model in this run. */
  readonly steps: number;
  /** Tool calls proposed by the model. */
  readonly toolCalls: number;
  /** Tool rounds dispatched (one per assistant message carrying calls). */
  readonly rounds: number;
  readonly blocked: number;
  readonly invalid: number;
  readonly failed: number;
  readonly repaired: number;
  /** Corrective nudges injected for unsupported action claims. */
  readonly claimNudges: number;
  /** Completion claims in final answers that no successful call backed. */
  readonly unsupportedClaims: number;
  readonly endedBy: ToolLoopEnding;
  readonly finishReason: string | null;
}

export interface ToolLoopStats {
  readonly runs: number;
  readonly requests: number;
  readonly toolCalls: number;
  readonly rounds: number;
  readonly blocked: number;
  readonly invalid: number;
  readonly failed: number;
  readonly repaired: number;
  readonly claimNudges: number;
  readonly unsupportedClaims: number;
}

export interface ToolLoop {
  readonly schema: typeof TOOL_LOOP_SCHEMA;
  run(input: ToolLoopRunInput): Promise<ToolLoopRunResult>;
  stats(): Readonly<ToolLoopStats>;
}

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function fail(code: ToolLoopErrorCode, message: string, details: Record<string, unknown> = {}): never {
  throw new ToolLoopError(code, message, details);
}

function readTools(value: unknown, field: string): readonly unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, `${field} must be an array`);
  return value;
}

function readLimit(limits: unknown): FinalizePolicy {
  try {
    return createFinalizePolicy(limits);
  } catch (error) {
    fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, `limits are invalid: ${(error as Error).message}`);
  }
}

function readTurnPolicy(value: unknown): TurnToolChoicePolicy {
  if (value === undefined) return 'inherit';
  if (typeof value !== 'string' || !(TURN_TOOL_CHOICE_POLICIES as readonly string[]).includes(value)) {
    fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT,
      `turnPolicy must be one of ${TURN_TOOL_CHOICE_POLICIES.join(', ')}`);
  }
  return value as TurnToolChoicePolicy;
}

function readGuardOption(value: unknown): ToolTurnGuard | null {
  if (value === undefined || value === true) return createToolTurnGuard();
  if (value === false) return null;
  if (!isObject(value)) fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'guard must be a boolean or an options object');
  try {
    return createToolTurnGuard(value);
  } catch (error) {
    fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, (error as Error).message);
  }
}

function readLedgerOption(value: unknown): ToolValueLedger | null {
  if (value === undefined || value === true) return createToolValueLedger();
  if (value === false) return null;
  if (!isObject(value)) fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'fidelity must be a boolean or an options object');
  try {
    return createToolValueLedger(value);
  } catch (error) {
    fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, (error as Error).message);
  }
}

function readGuidance(value: unknown): 'append' | 'none' {
  if (value === undefined) return 'append';
  if (value !== 'append' && value !== 'none') fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'guidance must be append or none');
  return value;
}

function readCall(raw: unknown, code: ToolLoopErrorCode, field: string): ToolLoopCall {
  if (!isObject(raw)) fail(code, `${field} must be an object`);
  const { id, name, arguments: rawArguments, invalidReason } = raw;
  if (typeof id !== 'string' || id.length === 0) fail(code, `${field}.id must be a non-empty string`);
  if (typeof name !== 'string' || name.length === 0) fail(code, `${field}.name must be a non-empty string`);
  if (typeof rawArguments !== 'string') fail(code, `${field}.arguments must be the raw JSON text`);
  if (invalidReason !== undefined && invalidReason !== null && typeof invalidReason !== 'string') {
    fail(code, `${field}.invalidReason must be a string when present`);
  }
  return invalidReason === undefined || invalidReason === null
    ? Object.freeze({ id, name, arguments: rawArguments })
    : Object.freeze({ id, name, arguments: rawArguments, invalidReason });
}

function readMessage(raw: unknown, index: number): ToolLoopMessage {
  if (!isObject(raw)) fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, `messages[${index}] must be an object`);
  const { role, content, toolCalls, toolCallId } = raw;
  if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) {
    fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, `messages[${index}].role must be one of ${ROLES.join(', ')}`);
  }
  if (typeof content !== 'string') fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, `messages[${index}].content must be a string`);
  if (role === 'tool' && typeof toolCallId !== 'string') {
    fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, `messages[${index}].toolCallId must be a string on a tool message`);
  }
  if (toolCallId !== undefined && typeof toolCallId !== 'string') {
    fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, `messages[${index}].toolCallId must be a string`);
  }
  let calls: readonly ToolLoopCall[] | undefined;
  if (toolCalls !== undefined) {
    if (!Array.isArray(toolCalls)) fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, `messages[${index}].toolCalls must be an array`);
    calls = toolCalls.map((call, at) => readCall(call, TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, `messages[${index}].toolCalls[${at}]`));
  }
  return Object.freeze({
    role: role as ToolLoopRole,
    content,
    ...(calls === undefined ? {} : { toolCalls: calls }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
  });
}

interface CompletionView {
  readonly content: string;
  readonly calls: readonly ToolLoopCall[];
  readonly finishReason: string | null;
}

function readCompletion(raw: unknown): CompletionView {
  if (!isObject(raw)) fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_OUTPUT, 'completion must be an object');
  const content = raw.content;
  if (content !== undefined && content !== null && typeof content !== 'string') {
    fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_OUTPUT, 'completion.content must be a string when present');
  }
  const finishReason = raw.finishReason;
  if (finishReason !== undefined && finishReason !== null && typeof finishReason !== 'string') {
    fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_OUTPUT, 'completion.finishReason must be a string when present');
  }
  const rawCalls = raw.calls;
  let calls: readonly ToolLoopCall[] = [];
  if (rawCalls !== undefined) {
    if (!Array.isArray(rawCalls)) fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_OUTPUT, 'completion.calls must be an array');
    calls = rawCalls.map((call, at) => readCall(call, TOOL_LOOP_ERRORS.E_TOOL_LOOP_OUTPUT, `completion.calls[${at}]`));
  }
  return {
    content: content ?? '',
    calls,
    finishReason: finishReason ?? null,
  };
}

/** Rewrite string leaves through the ledger; returns the rewritten value and repair count. */
function repairArguments(value: unknown, ledger: ToolValueLedger): { value: unknown; repaired: number } {
  if (typeof value === 'string') {
    const match = ledger.match(value);
    return match === null ? { value, repaired: 0 } : { value: match, repaired: 1 };
  }
  if (Array.isArray(value)) {
    let repaired = 0;
    const items = value.map((item) => {
      const result = repairArguments(item, ledger);
      repaired += result.repaired;
      return result.value;
    });
    return { value: items, repaired };
  }
  if (isObject(value)) {
    let repaired = 0;
    const entries: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const result = repairArguments(entry, ledger);
      repaired += result.repaired;
      entries[key] = result.value;
    }
    return { value: entries, repaired };
  }
  return { value, repaired: 0 };
}

function appendGuidance(messages: ToolLoopMessage[]): void {
  const at = messages.findIndex((message) => message.role === 'system');
  if (at === -1) {
    messages.unshift({ role: 'system', content: AGENT_TOOL_TURN_GUIDANCE });
    return;
  }
  const system = messages[at]!;
  if (system.content.includes(AGENT_TOOL_TURN_GUIDANCE)) return;
  messages[at] = Object.freeze({
    ...system,
    content: system.content.length === 0 ? AGENT_TOOL_TURN_GUIDANCE : `${system.content}\n\n${AGENT_TOOL_TURN_GUIDANCE}`,
  });
}

function executePayload(ok: boolean, value: unknown, code: string, message: string): string {
  return ok
    ? JSON.stringify({ ok: true, content: value === undefined ? null : value })
    : JSON.stringify({ ok: false, code, message });
}

function failureOf(error: unknown): { code: string; message: string } {
  const failure = error as { code?: unknown; message?: unknown } | null | undefined;
  const code = typeof failure?.code === 'string' && failure.code.length > 0 ? failure.code : 'E_TOOL_FAILED';
  const message = typeof failure?.message === 'string' && failure.message.length > 0
    ? failure.message : 'tool execution failed';
  return { code, message };
}

interface ClaimsPolicy {
  readonly nudge: boolean;
  readonly maxNudges: number;
}

function readClaimsPolicy(value: unknown): ClaimsPolicy | null {
  if (value === false) return null;
  if (value === undefined || value === true) return { nudge: false, maxNudges: 0 };
  if (!isObject(value)) fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'claims must be a boolean or an options object');
  const nudge = value.nudge;
  if (nudge !== undefined && typeof nudge !== 'boolean') {
    fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'claims.nudge must be a boolean');
  }
  const rawMax = value.maxNudges;
  let maxNudges = 1;
  if (rawMax !== undefined) {
    if (typeof rawMax !== 'number' || !Number.isInteger(rawMax) || rawMax < 0 || rawMax > 5) {
      fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'claims.maxNudges must be an integer between 0 and 5');
    }
    maxNudges = rawMax;
  }
  if (nudge !== true || maxNudges === 0) return { nudge: false, maxNudges: 0 };
  return { nudge: true, maxNudges };
}

function toolNameOf(descriptor: unknown): string | null {
  if (typeof descriptor === 'string') return descriptor.trim() === '' ? null : descriptor;
  if (!isObject(descriptor)) return null;
  if (typeof descriptor.name === 'string' && descriptor.name.trim() !== '') return descriptor.name;
  const fn = descriptor.function;
  if (isObject(fn) && typeof fn.name === 'string' && fn.name.trim() !== '') return fn.name;
  return null;
}

function readToolNames(tools: readonly unknown[]): string[] {
  const names: string[] = [];
  for (const descriptor of tools) {
    const name = toolNameOf(descriptor);
    if (name !== null) names.push(name);
  }
  return names;
}

export function createToolLoop(options: ToolLoopOptions): ToolLoop {
  if (!isObject(options)) fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'tool loop needs an options object');
  const record = options as unknown as Record<string, unknown>;
  if (typeof record.complete !== 'function') fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'complete must be a function');
  if (typeof record.execute !== 'function') fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'execute must be a function');
  const complete = record.complete as ToolLoopComplete;
  const execute = record.execute as ToolLoopOptions['execute'];
  const tools = readTools(record.tools, 'tools');
  const policy = readLimit(record.limits);
  const turnPolicy = readTurnPolicy(record.turnPolicy);
  const guard = readGuardOption(record.guard);
  const ledger = readLedgerOption(record.fidelity);
  const claimsPolicy = readClaimsPolicy(record.claims);
  const guidance = readGuidance(record.guidance);
  const rawObservability = record.observability ?? null;
  if (rawObservability !== null && !isObservability(rawObservability)) {
    fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'observability must be an observability facade');
  }
  const obs = rawObservability as Observability | null;
  const ids = (record.ids ?? {}) as ObservabilityIds;
  const totals = {
    runs: 0, requests: 0, toolCalls: 0, rounds: 0, blocked: 0, invalid: 0, failed: 0, repaired: 0,
    claimNudges: 0, unsupportedClaims: 0,
  };

  async function run(input: ToolLoopRunInput): Promise<ToolLoopRunResult> {
    if (!isObject(input)) fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'tool loop input must be an object');
    if (!Array.isArray(input.messages) || input.messages.length === 0) {
      fail(TOOL_LOOP_ERRORS.E_TOOL_LOOP_INPUT, 'tool loop input needs a non-empty messages array');
    }
    const runTools = input.tools === undefined ? tools : readTools(input.tools, 'tools');
    const working: ToolLoopMessage[] = input.messages.map((message, index) => readMessage(message, index));
    if (guidance === 'append') appendGuidance(working);
    totals.runs += 1;
    const toolNames = readToolNames(runTools);
    const claimGuard: ActionClaimGuard | null = claimsPolicy === null || toolNames.length === 0
      ? null : createActionClaimGuard({ tools: toolNames });

    let executedRounds = 0;
    let steps = 0;
    let toolCalls = 0;
    let blocked = 0;
    let invalid = 0;
    let failed = 0;
    let repaired = 0;
    let claimNudges = 0;
    let unsupportedClaims = 0;
    let answer = '';
    let finishReason: string | null = null;
    let endedBy: ToolLoopEnding = 'answer';

    for (;;) {
      const finalizing = policy.shouldFinalize(executedRounds);
      if (finalizing) {
        working.push({ role: 'user', content: FINALIZE_ANSWER_GUIDANCE });
      }
      let toolChoice: 'auto' | 'none' | 'required';
      if (finalizing || runTools.length === 0) toolChoice = 'none';
      else toolChoice = turnToolChoice(turnPolicy, steps) === 'required' ? 'required' : 'auto';
      const offered = finalizing ? [] : runTools;
      const step = steps;
      steps += 1;
      const completion = readCompletion(await complete({
        messages: Object.freeze([...working]), tools: offered, toolChoice, step, finalizing,
      }));
      finishReason = completion.finishReason;
      if (finalizing) {
        answer = completion.content;
        endedBy = completion.calls.length === 0 && answer.trim().length > 0 ? 'budget_finalize' : 'finalize_refused';
        break;
      }
      if (completion.calls.length === 0) {
        const answerText = completion.content;
        if (claimGuard !== null) {
          const report = claimGuard.inspect(answerText);
          unsupportedClaims += report.unsupported.length;
          if (claimsPolicy !== null && claimsPolicy.nudge && report.nudge !== null
            && claimNudges < claimsPolicy.maxNudges) {
            claimNudges += 1;
            working.push({ role: 'assistant', content: answerText });
            working.push({ role: 'user', content: report.nudge });
            continue;
          }
        }
        answer = answerText;
        endedBy = answer.trim().length === 0 ? 'empty' : 'answer';
        working.push({ role: 'assistant', content: answer });
        break;
      }
      working.push({ role: 'assistant', content: completion.content, toolCalls: completion.calls });
      for (let index = 0; index < completion.calls.length; index += 1) {
        const call = completion.calls[index]!;
        toolCalls += 1;
        let args: Record<string, unknown> | null = null;
        let invalidReason = typeof call.invalidReason === 'string' && call.invalidReason.length > 0
          ? call.invalidReason : null;
        if (invalidReason === null) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(call.arguments);
          } catch {
            invalidReason = 'arguments are not valid JSON';
          }
          if (invalidReason === null) {
            if (isObject(parsed)) args = parsed;
            else invalidReason = 'arguments must be a JSON object';
          }
        }
        if (args === null) {
          invalid += 1;
          working.push({
            role: 'tool', toolCallId: call.id,
            content: JSON.stringify({ ok: false, code: 'E_TOOL_ARGUMENTS_INVALID', message: invalidReason ?? 'arguments are invalid' }),
          });
          continue;
        }
        if (ledger !== null) {
          const rewritten = repairArguments(args, ledger);
          args = rewritten.value as Record<string, unknown>;
          repaired += rewritten.repaired;
        }
        const baseAttributes = {
          'operon.tool.name': safeAttributeCode(call.name),
          'operon.tool.source': 'gateway',
        };
        if (obs !== null) {
          const verdict = obs.veto('agent.tool.before', baseAttributes, ids);
          if (!verdict.allow) {
            blocked += 1;
            working.push({
              role: 'tool', toolCallId: call.id,
              content: executePayload(false, null, verdict.code, verdict.reason ?? 'tool call denied by hook'),
            });
            continue;
          }
        }
        if (guard !== null) {
          const verdict = guard.inspect({ tool: call.name, args });
          if (!verdict.allow) {
            blocked += 1;
            working.push({
              role: 'tool', toolCallId: call.id,
              content: executePayload(false, null, verdict.code, verdict.message ?? 'tool call refused'),
            });
            continue;
          }
        }
        const startedAt = obs === null ? 0 : obs.now();
        let ok = true;
        let failure = { code: '', message: '' };
        let value: unknown;
        try {
          value = await execute({ id: call.id, name: call.name, arguments: args },
            { step, index, callId: call.id });
        } catch (error) {
          ok = false;
          failure = failureOf(error);
        }
        if (guard !== null) guard.record({ tool: call.name, args }, { ok });
        if (claimGuard !== null) claimGuard.observe(call.name, ok);
        if (ok && ledger !== null) ledger.observe(value);
        if (!ok) failed += 1;
        working.push({
          role: 'tool', toolCallId: call.id,
          content: ok ? executePayload(true, value, '', '') : executePayload(false, null, failure.code, failure.message),
        });
        if (obs !== null) {
          const outcome = ok ? 'ok' : 'error';
          const attributes = { ...baseAttributes, 'operon.outcome': outcome };
          obs.event('agent.tool.after', ok ? attributes : { ...attributes, 'operon.error_code': failure.code }, ids);
          obs.metric('operon.tool.calls', 1, { 'operon.tool.source': 'gateway', 'operon.outcome': outcome });
          obs.metric('operon.tool.duration', Math.max(0, obs.now() - startedAt) / 1000, {
            'operon.tool.source': 'gateway', 'operon.outcome': outcome,
          });
        }
      }
      executedRounds += 1;
    }

    const result: ToolLoopRunResult = Object.freeze({
      schema: TOOL_LOOP_SCHEMA,
      answer,
      messages: Object.freeze(working.map((message) => Object.freeze(message))),
      steps,
      toolCalls,
      rounds: executedRounds,
      blocked,
      invalid,
      failed,
      repaired,
      claimNudges,
      unsupportedClaims,
      endedBy,
      finishReason,
    });
    totals.requests += steps;
    totals.toolCalls += toolCalls;
    totals.rounds += executedRounds;
    totals.blocked += blocked;
    totals.invalid += invalid;
    totals.failed += failed;
    totals.repaired += repaired;
    totals.claimNudges += claimNudges;
    totals.unsupportedClaims += unsupportedClaims;
    return result;
  }

  return Object.freeze({
    schema: TOOL_LOOP_SCHEMA,
    run,
    stats: () => Object.freeze({ ...totals }),
  });
}
