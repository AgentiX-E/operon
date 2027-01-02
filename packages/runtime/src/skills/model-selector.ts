// Dynamic model selection (`operon.model.select/1`): hard constraints are
// always filtered first, a deterministic heuristic ranks the feasible set, and
// an optional host-injected advisor chooses inside that set. Advisor failures
// never escape: the selection falls back to the heuristic plan and records the
// closed reason label (`advisor-error`, `advisor-timeout`,
// `advisor-invalid-plan`).

import {
  MODEL_SELECT_ERRORS, MODEL_SELECT_SCHEMA, normalizeModelSelectionPlan,
  normalizeModelSelectionRequest,
} from '@agentix-e/operon-specs';
import type {
  ModelCandidate, ModelConstraints, ModelFeatures, ModelSelectionKind,
  ModelSelectionPlan, ModelSelectionRequest,
} from '@agentix-e/operon-specs';
import { hash } from './hash.js';

export const MODEL_CANDIDATE_MODES = Object.freeze(['local', 'remote'] as const);
export type ModelCandidateMode = (typeof MODEL_CANDIDATE_MODES)[number];
export const MODEL_SELECTOR_DEFAULTS = Object.freeze({
  advisorTimeoutMs: 2000,
  cacheSize: 16,
});

export class ModelSelectError extends Error {
  readonly code: string;
  readonly detail: string;

  constructor(detail: string, message: string) {
    super(message);
    this.name = 'ModelSelectError';
    this.code = MODEL_SELECT_ERRORS.REQUEST;
    this.detail = detail;
  }
}

export interface ModelAdvisorRequest {
  readonly kind: ModelSelectionKind;
  readonly candidates: readonly ModelCandidate[];
  readonly constraints?: ModelConstraints;
  readonly features?: ModelFeatures;
}

export interface ModelAdvisor {
  readonly id: string;
  advise(request: ModelAdvisorRequest): unknown;
}

export interface ModelSelectorOptions {
  readonly advisor?: ModelAdvisor | null;
  readonly advisorTimeoutMs?: number;
  readonly cacheSize?: number;
}

export interface ModelSelectorStats {
  readonly calls: number;
  readonly hits: number;
  readonly misses: number;
  readonly advisorCalls: number;
  readonly fallbacks: number;
}

export interface ModelSelector {
  select(request: unknown): Promise<ModelSelectionPlan>;
  clearCache(): void;
  stats(): ModelSelectorStats;
}

export interface ModelSlot {
  readonly name: string;
  readonly request: unknown;
}

export interface ModelSelectionBinding {
  readonly slot: string;
  readonly chosenId: string;
  readonly modelId: string;
  readonly plan: ModelSelectionPlan;
}

class AdvisorTimeoutError extends Error {}

interface RankedCandidate {
  readonly candidate: ModelCandidate;
  readonly score: number;
}

type AdvisorOutcome =
  | { readonly ok: true; readonly chosenId: string; readonly reason?: string; readonly confidence?: number }
  | { readonly ok: false; readonly reason: 'advisor-error' | 'advisor-timeout' | 'advisor-invalid-plan' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requestError(caught: unknown): ModelSelectError {
  const message = caught instanceof Error ? caught.message : String(caught);
  let detail = 'invalid-request';
  if (message.includes('empty-candidates')) detail = 'empty-candidates';
  else if (message.includes('duplicate-id')) detail = 'duplicate-id';
  else if (message.includes('too-many-candidates')) detail = 'too-many-candidates';
  return new ModelSelectError(detail, `${MODEL_SELECT_ERRORS.REQUEST}: ${detail} (${message})`);
}

function normalizeRequest(input: unknown): ModelSelectionRequest {
  try {
    return normalizeModelSelectionRequest(input);
  } catch (error) {
    throw requestError(error);
  }
}

function noEligibleError(): ModelSelectError {
  return new ModelSelectError('no-eligible-candidate', `${MODEL_SELECT_ERRORS.REQUEST}: no-eligible-candidate`);
}

function eligibleCandidates(request: ModelSelectionRequest): readonly ModelCandidate[] {
  const constraints = request.constraints;
  const required = constraints?.requiredCapabilities ?? [];
  const eligible = request.candidates.filter((candidate) => {
    if (!candidate.available) return false;
    if (constraints?.offline === true && candidate.remote) return false;
    if (constraints?.maxLatencyMs !== undefined && candidate.latencyMs > constraints.maxLatencyMs) return false;
    if (constraints?.minQualityTier !== undefined && candidate.qualityTier < constraints.minQualityTier) return false;
    if (constraints?.maxCostTier !== undefined && candidate.costTier > constraints.maxCostTier) return false;
    if (required.some((capability) => !candidate.capabilities.includes(capability))) return false;
    if (constraints?.needOcr === true && !candidate.capabilities.includes('ocr')) return false;
    if (constraints?.needCaption === true && !candidate.capabilities.includes('caption')) return false;
    return true;
  });
  return Object.freeze(eligible);
}

function candidateScore(candidate: ModelCandidate): number {
  return candidate.qualityTier * 100 - candidate.costTier * 15 - candidate.latencyMs / 1000
    + candidate.capabilities.length * 2 - (candidate.remote ? 1 : 0);
}

function rankedCandidates(eligible: readonly ModelCandidate[]): readonly RankedCandidate[] {
  return Object.freeze([...eligible]
    .map((candidate) => ({ candidate, score: candidateScore(candidate) }))
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.candidate.id.localeCompare(right.candidate.id);
    }));
}

function heuristicConfidence(ranked: readonly RankedCandidate[]): number {
  if (ranked.length <= 1) return 1;
  const first = ranked[0]!;
  const second = ranked[1]!;
  const margin = first.score - second.score;
  const raw = 0.5 + margin / (2 * (Math.abs(first.score) + 1));
  return Number(Math.min(1, Math.max(0, raw)).toFixed(4));
}

function heuristicPlan(
  kind: ModelSelectionKind,
  ranked: readonly RankedCandidate[],
  fallback?: string,
): ModelSelectionPlan {
  const top = ranked[0];
  if (top === undefined) throw noEligibleError();
  const payload: Record<string, unknown> = {
    schema: MODEL_SELECT_SCHEMA,
    kind,
    chosenId: top.candidate.id,
    fallbackIds: ranked.slice(1).map((entry) => entry.candidate.id),
    confidence: heuristicConfidence(ranked),
    reason: `heuristic: ${top.candidate.id} scored ${top.score.toFixed(2)} over ${ranked.length} eligible candidate(s)`,
    source: 'heuristic',
  };
  if (fallback !== undefined) payload.fallback = fallback;
  return normalizeModelSelectionPlan(payload);
}

/** Deterministic, offline selection over the feasible candidate set. */
export function selectModelHeuristically(input: unknown): ModelSelectionPlan {
  const request = normalizeRequest(input);
  const eligible = eligibleCandidates(request);
  if (eligible.length === 0) throw noEligibleError();
  return heuristicPlan(request.kind, rankedCandidates(eligible));
}

function validateAdvisorReply(raw: unknown, eligible: readonly ModelCandidate[]): AdvisorOutcome {
  if (!isPlainObject(raw)) return { ok: false, reason: 'advisor-invalid-plan' };
  for (const key of Object.keys(raw)) {
    if (key !== 'chosenId' && key !== 'reason' && key !== 'confidence') {
      return { ok: false, reason: 'advisor-invalid-plan' };
    }
  }
  const chosenId = raw.chosenId;
  if (typeof chosenId !== 'string' || !eligible.some((candidate) => candidate.id === chosenId)) {
    return { ok: false, reason: 'advisor-invalid-plan' };
  }
  const reason = raw.reason;
  if (reason !== undefined && (typeof reason !== 'string' || reason.trim().length === 0)) {
    return { ok: false, reason: 'advisor-invalid-plan' };
  }
  const confidence = raw.confidence;
  if (confidence !== undefined && (typeof confidence !== 'number' || !Number.isFinite(confidence)
    || confidence < 0 || confidence > 1)) {
    return { ok: false, reason: 'advisor-invalid-plan' };
  }
  return {
    ok: true,
    chosenId,
    ...(reason === undefined ? {} : { reason: reason as string }),
    ...(confidence === undefined ? {} : { confidence: confidence as number }),
  };
}

async function consultAdvisor(
  advisor: ModelAdvisor,
  request: ModelAdvisorRequest,
  timeoutMs: number,
): Promise<AdvisorOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const invocation = Promise.resolve().then(() => advisor.advise(request));
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AdvisorTimeoutError('advisor timed out')), timeoutMs);
    });
    const raw = await Promise.race([invocation, timeout]);
    return validateAdvisorReply(raw, request.candidates);
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof AdvisorTimeoutError ? 'advisor-timeout' : 'advisor-error',
    };
  } finally {
    clearTimeout(timer);
  }
}

function advisorSuccessPlan(
  kind: ModelSelectionKind,
  ranked: readonly RankedCandidate[],
  advisorId: string,
  outcome: Extract<AdvisorOutcome, { ok: true }>,
): ModelSelectionPlan {
  const chosenRanked = ranked.find((entry) => entry.candidate.id === outcome.chosenId)!;
  const fallbackIds = ranked
    .filter((entry) => entry.candidate.id !== outcome.chosenId)
    .map((entry) => entry.candidate.id);
  const top = ranked[0]!;
  const confidence = outcome.confidence ?? (top.candidate.id === outcome.chosenId
    ? heuristicConfidence(ranked) : 0.5);
  return normalizeModelSelectionPlan({
    schema: MODEL_SELECT_SCHEMA,
    kind,
    chosenId: outcome.chosenId,
    fallbackIds,
    confidence,
    reason: outcome.reason ?? `advisor ${advisorId}: selected ${outcome.chosenId} (score ${chosenRanked.score.toFixed(2)})`,
    source: 'llm',
    advisorId,
  });
}

function normalizeSelectorOptions(options: unknown): {
  advisor: ModelAdvisor | null;
  advisorTimeoutMs: number;
  cacheSize: number;
} {
  if (!isPlainObject(options)) {
    throw new ModelSelectError('invalid-options', `${MODEL_SELECT_ERRORS.REQUEST}: invalid-options must be an object`);
  }
  for (const key of Object.keys(options)) {
    if (key !== 'advisor' && key !== 'advisorTimeoutMs' && key !== 'cacheSize') {
      throw new ModelSelectError('invalid-options', `${MODEL_SELECT_ERRORS.REQUEST}: invalid-options unknown field ${key}`);
    }
  }
  let advisor: ModelAdvisor | null = null;
  if (options.advisor !== undefined && options.advisor !== null) {
    const raw = options.advisor;
    if (!isPlainObject(raw) || typeof raw.id !== 'string' || raw.id.trim().length === 0
      || typeof raw.advise !== 'function') {
      throw new ModelSelectError('invalid-options', `${MODEL_SELECT_ERRORS.REQUEST}: invalid-options advisor needs id and advise`);
    }
    advisor = raw as unknown as ModelAdvisor;
  }
  const timeout = options.advisorTimeoutMs === undefined
    ? MODEL_SELECTOR_DEFAULTS.advisorTimeoutMs : options.advisorTimeoutMs;
  if (!Number.isInteger(timeout) || (timeout as number) < 1 || (timeout as number) > 600000) {
    throw new ModelSelectError('invalid-options', `${MODEL_SELECT_ERRORS.REQUEST}: invalid-options advisorTimeoutMs`);
  }
  const cacheSize = options.cacheSize === undefined
    ? MODEL_SELECTOR_DEFAULTS.cacheSize : options.cacheSize;
  if (!Number.isInteger(cacheSize) || (cacheSize as number) < 0 || (cacheSize as number) > 1024) {
    throw new ModelSelectError('invalid-options', `${MODEL_SELECT_ERRORS.REQUEST}: invalid-options cacheSize`);
  }
  return { advisor, advisorTimeoutMs: timeout as number, cacheSize: cacheSize as number };
}

/** Create a selector: hard filter, deterministic heuristic, optional advisor, request-hash cache. */
export function createModelSelector(options: unknown = {}): ModelSelector {
  const { advisor, advisorTimeoutMs, cacheSize } = normalizeSelectorOptions(options);
  const cache = new Map<string, ModelSelectionPlan>();
  let calls = 0;
  let hits = 0;
  let misses = 0;
  let advisorCalls = 0;
  let fallbacks = 0;

  const select = async (input: unknown): Promise<ModelSelectionPlan> => {
    const request = normalizeRequest(input);
    calls += 1;
    const key = hash(request);
    const cached = cache.get(key);
    if (cached !== undefined) {
      hits += 1;
      return cached;
    }
    misses += 1;
    const eligible = eligibleCandidates(request);
    if (eligible.length === 0) throw noEligibleError();
    const ranked = rankedCandidates(eligible);
    let plan: ModelSelectionPlan;
    if (advisor === null) {
      plan = heuristicPlan(request.kind, ranked);
    } else {
      advisorCalls += 1;
      const advisorRequest: ModelAdvisorRequest = {
        kind: request.kind,
        candidates: eligible,
        ...(request.constraints === undefined ? {} : { constraints: request.constraints }),
        ...(request.features === undefined ? {} : { features: request.features }),
      };
      const outcome = await consultAdvisor(advisor, advisorRequest, advisorTimeoutMs);
      if (outcome.ok) {
        plan = advisorSuccessPlan(request.kind, ranked, advisor.id, outcome);
      } else {
        fallbacks += 1;
        plan = heuristicPlan(request.kind, ranked, outcome.reason);
      }
    }
    if (cacheSize > 0) {
      if (cache.size >= cacheSize) {
        for (const oldest of cache.keys()) {
          cache.delete(oldest);
          break;
        }
      }
      cache.set(key, plan);
    }
    return plan;
  };

  return {
    select,
    clearCache: (): void => {
      cache.clear();
    },
    stats: (): ModelSelectorStats => Object.freeze({ calls, hits, misses, advisorCalls, fallbacks }),
  };
}

/** Resolve a selector plan into the concrete model id for one engine slot. */
export async function selectModelBinding(selector: unknown, slot: unknown): Promise<ModelSelectionBinding> {
  if (!isPlainObject(selector) || typeof selector.select !== 'function') {
    throw new ModelSelectError('invalid-binding', `${MODEL_SELECT_ERRORS.REQUEST}: invalid-binding selector needs select()`);
  }
  if (!isPlainObject(slot)) {
    throw new ModelSelectError('invalid-binding', `${MODEL_SELECT_ERRORS.REQUEST}: invalid-binding slot must be an object`);
  }
  for (const key of Object.keys(slot)) {
    if (key !== 'name' && key !== 'request') {
      throw new ModelSelectError('invalid-binding', `${MODEL_SELECT_ERRORS.REQUEST}: invalid-binding unknown field ${key}`);
    }
  }
  const name = slot.name;
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > 128) {
    throw new ModelSelectError('invalid-binding', `${MODEL_SELECT_ERRORS.REQUEST}: invalid-binding slot name`);
  }
  const request = normalizeRequest(slot.request);
  const plan = await (selector as { select(input: unknown): Promise<unknown> }).select(request) as ModelSelectionPlan;
  const chosen = request.candidates.find((candidate) => candidate.id === plan.chosenId);
  if (chosen === undefined) {
    throw new ModelSelectError('invalid-binding', `${MODEL_SELECT_ERRORS.REQUEST}: invalid-binding plan chose an unknown candidate`);
  }
  return Object.freeze({
    slot: name,
    chosenId: plan.chosenId,
    modelId: chosen.modelId,
    plan,
  });
}

/** Deterministic selection features derived from a resource-ish input. */
export function resourceSelectionFeatures(input: unknown): ModelFeatures {
  const record = isPlainObject(input) ? input : {};
  const kindRaw = record.kind;
  const kind = typeof kindRaw === 'string' && kindRaw.trim().length > 0
    ? kindRaw.trim().slice(0, 64) : 'unknown';
  const text = typeof record.text === 'string' ? record.text : '';
  const chunks = Array.isArray(record.chunks) ? record.chunks.length : 0;
  const images = Array.isArray(record.images) ? record.images.length : 0;
  const frames = Array.isArray(record.frames) ? record.frames.length : 0;
  const hasImages = record.hasImages === true || images > 0 || frames > 0;
  return Object.freeze({
    kind,
    textLength: text.length,
    chunks,
    images: images + frames,
    hasImages,
  });
}
