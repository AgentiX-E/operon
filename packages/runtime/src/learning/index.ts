// Host-neutral learning runtime over `operon.learning.port/1`.
//
// The port owns the feedback store (a host adapter or an external engine such
// as microglia); this runtime normalizes every input against the closed
// specs contract, applies the vetoable `learning.feedback.before` policy node,
// emits `learning.*` pipeline events and `operon.learning.operations` counters,
// and degrades provider failures into a typed outcome instead of throwing.
// Recall is fail-open, record is best-effort and distill is optional.

import {
  LEARNING_ERRORS,
  LEARNING_PORT_CONTRACT,
  normalizeLearningDistillInput,
  normalizeLearningRecallQuery,
  normalizeLearningRecordInput,
} from '@agentix-e/operon-specs';
import type {
  LearningDistillInput, LearningPort, LearningRecallItem, LearningRecallQuery, LearningRecordInput,
} from '@agentix-e/operon-specs';
import { safeAttributeCode } from '../observability/attributes.js';
import { createObservability, isObservability } from '../observability/emit.js';
import type { Observability } from '../observability/emit.js';

export const LEARNING_RUNTIME_CONTRACT = 'operon.learning.runtime/1' as const;
export const LEARNING_RUNTIME_ERRORS = Object.freeze({
  CONFIG: 'E_LEARNING_CONFIG',
  PROVIDER_FAILED: 'E_LEARNING_PROVIDER_FAILED',
  UNAVAILABLE: 'E_LEARNING_UNAVAILABLE',
  DENIED: 'E_LEARNING_DENIED',
});

export class LearningError extends Error {
  readonly code: string;
  readonly reason: string | null;

  constructor(code: string, message: string, reason: string | null = null) {
    super(message);
    this.name = 'LearningError';
    this.code = code;
    this.reason = reason;
  }
}

export interface LearningDegraded {
  readonly ok: false;
  readonly degraded: true;
  readonly code: string;
  readonly reason: string;
}

export type LearningRecallOutcome =
  | { readonly ok: true; readonly items: readonly LearningRecallItem[] }
  | LearningDegraded;
export type LearningRecordOutcome = { readonly ok: true } | LearningDegraded;
export type LearningDistillOutcome = { readonly ok: true; readonly value: unknown } | LearningDegraded;

export interface LearningRuntimeOptions {
  readonly port: unknown;
  readonly observability?: unknown;
}

export interface LearningRuntimeStats {
  readonly recalls: number;
  readonly records: number;
  readonly distills: number;
  readonly degraded: number;
}

export interface LearningRuntime {
  readonly contract: typeof LEARNING_RUNTIME_CONTRACT;
  recall(query: unknown): Promise<LearningRecallOutcome>;
  record(input: unknown): Promise<LearningRecordOutcome>;
  distill(input: unknown): Promise<LearningDistillOutcome>;
  stats(): Readonly<LearningRuntimeStats>;
}

function degraded(code: string, reason: string): LearningDegraded {
  return Object.freeze({ ok: false, degraded: true, code, reason });
}

function assertPort(value: unknown): LearningPort {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new LearningError(LEARNING_RUNTIME_ERRORS.CONFIG, 'port must be a learning port object');
  }
  const record = value as Record<string, unknown>;
  if (record.contract !== LEARNING_PORT_CONTRACT) {
    throw new LearningError(LEARNING_RUNTIME_ERRORS.CONFIG, `port must declare contract ${LEARNING_PORT_CONTRACT}`);
  }
  if (typeof record.recall !== 'function' || typeof record.record !== 'function') {
    throw new LearningError(LEARNING_RUNTIME_ERRORS.CONFIG, 'port must expose recall() and record()');
  }
  if (record.distill !== undefined && typeof record.distill !== 'function') {
    throw new LearningError(LEARNING_RUNTIME_ERRORS.CONFIG, 'port distill must be a function when present');
  }
  return value as LearningPort;
}

function resolveObservability(value: unknown): Observability {
  if (value === undefined || value === null) return createObservability();
  if (!isObservability(value)) {
    throw new LearningError(LEARNING_RUNTIME_ERRORS.CONFIG, 'observability must be an observability facade');
  }
  return value;
}

/** Wrap a learning port with validation, policy hooks and telemetry. */
export function createLearningRuntime(options: LearningRuntimeOptions): LearningRuntime {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new LearningError(LEARNING_RUNTIME_ERRORS.CONFIG, 'createLearningRuntime needs an options object');
  }
  const port = assertPort(options.port);
  const obs = resolveObservability(options.observability);
  let recalls = 0;
  let records = 0;
  let distills = 0;
  let degradedCount = 0;

  async function recall(query: unknown): Promise<LearningRecallOutcome> {
    const normalized = normalizeLearningRecallQuery(query);
    if (!normalized.ok) {
      throw new LearningError(normalized.code, `invalid learning recall query: ${normalized.reason}`, normalized.reason);
    }
    const request: LearningRecallQuery = normalized.value;
    recalls += 1;
    const base = { 'operon.learning.op': 'recall' };
    obs.event('learning.recall.before', base);
    try {
      const raw: unknown = await port.recall(request);
      if (!Array.isArray(raw)) throw new TypeError('learning port recall returned a non-array');
      obs.metric('operon.learning.operations', 1, { 'operon.learning.op': 'recall', 'operon.outcome': 'ok' });
      obs.event('learning.recall.after', { ...base, 'operon.outcome': 'ok' });
      return Object.freeze({ ok: true as const, items: Object.freeze([...raw]) as readonly LearningRecallItem[] });
    } catch {
      degradedCount += 1;
      obs.metric('operon.learning.operations', 1, { 'operon.learning.op': 'recall', 'operon.outcome': 'error' });
      obs.event('learning.recall.after', {
        ...base, 'operon.outcome': 'error', 'operon.error_code': LEARNING_RUNTIME_ERRORS.PROVIDER_FAILED,
      });
      obs.log('warn', 'learning recall failed', base);
      return degraded(LEARNING_RUNTIME_ERRORS.PROVIDER_FAILED, 'provider-failed');
    }
  }

  async function record(input: unknown): Promise<LearningRecordOutcome> {
    const normalized = normalizeLearningRecordInput(input);
    if (!normalized.ok) {
      throw new LearningError(normalized.code, `invalid learning record input: ${normalized.reason}`, normalized.reason);
    }
    const feedback: LearningRecordInput = normalized.value;
    records += 1;
    const base = { 'operon.learning.op': 'record' };
    const feedbackBase = { 'operon.feedback.kind': feedback.kind };
    obs.event('learning.record.before', base);
    const verdict = obs.veto('learning.feedback.before', base);
    if (!verdict.allow) {
      degradedCount += 1;
      const code = safeAttributeCode(verdict.code, LEARNING_RUNTIME_ERRORS.DENIED);
      obs.metric('operon.learning.operations', 1, { 'operon.learning.op': 'record', 'operon.outcome': 'error' });
      obs.event('learning.feedback.after', { ...feedbackBase, 'operon.outcome': 'refused', 'operon.error_code': code });
      obs.event('learning.record.after', { ...base, 'operon.outcome': 'error', 'operon.error_code': code });
      return degraded(code, 'hook-denied');
    }
    try {
      await port.record(feedback);
      obs.metric('operon.learning.operations', 1, { 'operon.learning.op': 'record', 'operon.outcome': 'ok' });
      obs.event('learning.feedback.after', { ...feedbackBase, 'operon.outcome': 'ok' });
      obs.event('learning.record.after', { ...base, 'operon.outcome': 'ok' });
      return Object.freeze({ ok: true as const });
    } catch {
      degradedCount += 1;
      obs.metric('operon.learning.operations', 1, { 'operon.learning.op': 'record', 'operon.outcome': 'error' });
      obs.event('learning.feedback.after', {
        ...feedbackBase, 'operon.outcome': 'error', 'operon.error_code': LEARNING_RUNTIME_ERRORS.PROVIDER_FAILED,
      });
      obs.event('learning.record.after', {
        ...base, 'operon.outcome': 'error', 'operon.error_code': LEARNING_RUNTIME_ERRORS.PROVIDER_FAILED,
      });
      obs.log('warn', 'learning record failed', base);
      return degraded(LEARNING_RUNTIME_ERRORS.PROVIDER_FAILED, 'provider-failed');
    }
  }

  async function distill(input: unknown): Promise<LearningDistillOutcome> {
    const normalized = normalizeLearningDistillInput(input);
    if (!normalized.ok) {
      throw new LearningError(normalized.code, `invalid learning distill input: ${normalized.reason}`, normalized.reason);
    }
    const request: LearningDistillInput = normalized.value;
    distills += 1;
    const base = { 'operon.learning.op': 'distill' };
    if (port.distill === undefined) {
      degradedCount += 1;
      obs.metric('operon.learning.operations', 1, { 'operon.learning.op': 'distill', 'operon.outcome': 'error' });
      obs.log('warn', 'learning distill unavailable', base);
      return degraded(LEARNING_RUNTIME_ERRORS.UNAVAILABLE, 'provider-unavailable');
    }
    try {
      const value: unknown = await port.distill(request);
      obs.metric('operon.learning.operations', 1, { 'operon.learning.op': 'distill', 'operon.outcome': 'ok' });
      return Object.freeze({ ok: true as const, value });
    } catch {
      degradedCount += 1;
      obs.metric('operon.learning.operations', 1, { 'operon.learning.op': 'distill', 'operon.outcome': 'error' });
      obs.log('warn', 'learning distill failed', base);
      return degraded(LEARNING_RUNTIME_ERRORS.PROVIDER_FAILED, 'provider-failed');
    }
  }

  return Object.freeze({
    contract: LEARNING_RUNTIME_CONTRACT,
    recall,
    record,
    distill,
    stats: () => Object.freeze({ recalls, records, distills, degraded: degradedCount }),
  });
}

export { LEARNING_ERRORS };
