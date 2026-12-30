// LLM call instrumentation shared by the provider-agnostic chat client and
// the OpenAI-compatible planner. One `gen_ai.chat` client span, the GenAI
// token and operation-duration histograms, request/retry/rate-limit counters
// and the vetoable `agent.llm.before` node are emitted here so both clients
// report identically. Prompts, completions and credentials never enter a
// record: only closed purpose codes, provider/model codes and token counts.

import type { PipelineVerdict, TelemetryAttributes } from '@agentix-e/operon-specs';
import { safeAttributeCode } from '../../observability/attributes.js';
import type { Observability } from '../../observability/emit.js';
import { isObservability } from '../../observability/emit.js';
import { inputError } from './internal.js';

export const LLM_PURPOSES = Object.freeze(['chat', 'planner', 'judge', 'repair', 'rerank'] as const);
export type LlmPurpose = (typeof LLM_PURPOSES)[number];
export type LlmRetryReason = '429' | '5xx' | 'timeout';

const ALLOW: PipelineVerdict = Object.freeze({ allow: true });
const SAFE_ERROR_CODE = /^E_[A-Z0-9_]+$/;

/** Validate a call purpose against the closed list, defaulting when absent. */
export function normalizeLlmPurpose(value: unknown, fallback: LlmPurpose = 'chat'): LlmPurpose {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !(LLM_PURPOSES as readonly string[]).includes(value)) {
    throw inputError(`purpose must be one of ${LLM_PURPOSES.join(', ')}`);
  }
  return value as LlmPurpose;
}

/** Validate the optional host-supplied observability facade. */
export function resolveLlmObservability(value: unknown): Observability | null {
  if (value === undefined || value === null) return null;
  if (!isObservability(value)) throw inputError('observability must be an observability facade');
  return value;
}

export interface LlmCallTrace {
  readonly provider: string;
  readonly model: string;
  readonly purpose: LlmPurpose;
  readonly maxTokens: number;
  readonly temperature: number;
  readonly startedAt: number;
}

/** Open a call trace and emit the vetoable `agent.llm.before` node. */
export function beginLlmCall(
  obs: Observability | null,
  input: {
    readonly provider: string;
    readonly model: string;
    readonly purpose: LlmPurpose;
    readonly maxTokens: number;
    readonly temperature: number;
  },
): { readonly trace: LlmCallTrace; readonly verdict: PipelineVerdict } {
  const trace: LlmCallTrace = Object.freeze({
    ...input,
    startedAt: obs === null ? 0 : obs.now(),
  });
  if (obs === null) return { trace, verdict: ALLOW };
  const verdict = obs.veto('agent.llm.before', {
    'operon.purpose': trace.purpose,
    'gen_ai.provider.name': safeAttributeCode(trace.provider, 'unknown'),
    'gen_ai.request.model': safeAttributeCode(trace.model, 'unknown'),
  });
  return { trace, verdict };
}

/** Record a refused `agent.llm.before` decision; no request was sent. */
export function refusalLlmCall(obs: Observability | null, trace: LlmCallTrace, code: string): void {
  if (obs === null) return;
  obs.event('agent.llm.after', {
    'operon.purpose': trace.purpose,
    'operon.outcome': 'refused',
    'operon.error_code': safeAttributeCode(code, 'E_HOOK_DENIED'),
  });
}

/** Count one retry and, for HTTP 429, one rate-limit response. */
export function retryLlmCall(obs: Observability | null, trace: LlmCallTrace, reason: LlmRetryReason): void {
  if (obs === null) return;
  obs.metric('operon.llm.retries', 1, { 'operon.purpose': trace.purpose, 'operon.reason': reason });
}

/** Count one HTTP 429 response regardless of whether a retry follows. */
export function rateLimitedLlmCall(obs: Observability | null, trace: LlmCallTrace): void {
  if (obs === null) return;
  obs.metric('operon.llm.rate_limited', 1, { 'operon.purpose': trace.purpose, 'operon.reason': '429' });
}

function traceAttributes(trace: LlmCallTrace): { readonly provider: string; readonly model: string } {
  return {
    provider: safeAttributeCode(trace.provider, 'unknown'),
    model: safeAttributeCode(trace.model, 'unknown'),
  };
}

/** Emit the success span, token/duration histograms and ok counters. */
export function completeLlmCall(
  obs: Observability | null,
  trace: LlmCallTrace,
  result: { readonly finishReason: string | null; readonly promptTokens: number; readonly completionTokens: number },
): void {
  if (obs === null) return;
  const { provider, model } = traceAttributes(trace);
  const durationMs = Math.max(0, obs.now() - trace.startedAt);
  const attributes: TelemetryAttributes = {
    'gen_ai.operation.name': 'chat',
    'gen_ai.provider.name': provider,
    'gen_ai.request.model': model,
    'gen_ai.request.max_tokens': trace.maxTokens,
    'gen_ai.request.temperature': trace.temperature,
    'gen_ai.usage.input_tokens': result.promptTokens,
    'gen_ai.usage.output_tokens': result.completionTokens,
    'operon.purpose': trace.purpose,
    ...(result.finishReason === null
      ? {}
      : { 'gen_ai.response.finish_reasons': safeAttributeCode(result.finishReason, 'unknown') }),
  };
  obs.span({
    kind: 'span',
    traceId: obs.telemetry.traceId(),
    spanId: obs.telemetry.spanId(),
    parentSpanId: null,
    name: 'gen_ai.chat',
    spanKind: 'client',
    startEpochMs: trace.startedAt,
    durationMs,
    status: 'ok',
    attributes,
  });
  obs.metric('gen_ai.client.operation.duration', durationMs / 1000, {
    'gen_ai.provider.name': provider, 'gen_ai.request.model': model, 'operon.purpose': trace.purpose,
  });
  for (const entry of [
    { type: 'input', value: result.promptTokens },
    { type: 'output', value: result.completionTokens },
  ] as const) {
    obs.metric('gen_ai.client.token.usage', entry.value, {
      'gen_ai.provider.name': provider,
      'gen_ai.request.model': model,
      'gen_ai.token.type': entry.type,
      'operon.purpose': trace.purpose,
    });
  }
  obs.metric('operon.llm.requests', 1, { 'operon.purpose': trace.purpose, 'operon.outcome': 'ok' });
  obs.event('agent.llm.after', { 'operon.purpose': trace.purpose, 'operon.outcome': 'ok' });
}

/** Emit the failed span (sanitised error code), duration histogram and error counters. */
export function failLlmCall(obs: Observability | null, trace: LlmCallTrace, code: string): void {
  if (obs === null) return;
  const { provider, model } = traceAttributes(trace);
  const durationMs = Math.max(0, obs.now() - trace.startedAt);
  const safeCode = safeAttributeCode(code, 'E_LLM_REQUEST_FAILED');
  obs.span({
    kind: 'span',
    traceId: obs.telemetry.traceId(),
    spanId: obs.telemetry.spanId(),
    parentSpanId: null,
    name: 'gen_ai.chat',
    spanKind: 'client',
    startEpochMs: trace.startedAt,
    durationMs,
    status: 'error',
    errorCode: SAFE_ERROR_CODE.test(safeCode) ? safeCode : 'E_LLM_REQUEST_FAILED',
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': provider,
      'gen_ai.request.model': model,
      'gen_ai.request.max_tokens': trace.maxTokens,
      'gen_ai.request.temperature': trace.temperature,
      'operon.purpose': trace.purpose,
      'error.type': safeCode,
    },
  });
  obs.metric('gen_ai.client.operation.duration', durationMs / 1000, {
    'gen_ai.provider.name': provider, 'gen_ai.request.model': model, 'operon.purpose': trace.purpose,
  });
  obs.metric('operon.llm.requests', 1, { 'operon.purpose': trace.purpose, 'operon.outcome': 'error' });
  obs.event('agent.llm.after', {
    'operon.purpose': trace.purpose, 'operon.outcome': 'error', 'operon.error_code': safeCode,
  });
}
