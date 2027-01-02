// Proactive skills-management steward.
//
// The skills side of the proactive loop is a deterministic gate in front of
// three existing engines: dispatcher retrieval (suggest a skill before the
// agent asks), trajectory distillation (propose a new skill from repeated
// successes), and health refinement (propose refinement or deprecation from
// recorded outcomes). The switch is resolved first; a disabled steward calls
// no search, reads no traces, and computes no health signal. Every decision
// depends only on injected options and the injected clock, so a replay of the
// same calls yields the same answers.

import { dueDistill, refineSignal } from './lifecycle.js';
import { induceSkill } from './induce.js';
import { sessionIdProblem } from '@agentix-e/operon-specs';

export const PROACTIVE_SKILLS_ENV_NAME = 'OPERON_PROACTIVE_SKILLS';

export const PROACTIVE_SKILLS_DEFAULTS = Object.freeze({
  minScore: 1,
  minConfidence: 0.5,
  cooldownMs: 60_000,
  minNewTraces: 3,
  minSamples: 20,
  deprecateFailureRate: 0.5,
} as const);

export const PROACTIVE_SKILLS_ERRORS = Object.freeze({
  CONFIG: 'E_PROACTIVE_SKILLS_CONFIG',
  INPUT: 'E_PROACTIVE_SKILLS_INPUT',
} as const);

export class ProactiveSkillError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ProactiveSkillError';
    this.code = code;
    this.details = details;
  }
}

export type ProactiveSkillsSwitch = boolean | string | number | undefined | null;

export function resolveProactiveSkillsSwitch(value: ProactiveSkillsSwitch): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 0) return false;
    if (value === 1) return true;
    throw new ProactiveSkillError(PROACTIVE_SKILLS_ERRORS.CONFIG, 'proactive skills switch number must be 0 or 1');
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  throw new ProactiveSkillError(
    PROACTIVE_SKILLS_ERRORS.CONFIG,
    'proactive skills switch must be a boolean or a recognized token',
  );
}

export interface ProactiveSkillSuggestion {
  readonly digest: string;
  readonly name: string;
  readonly path: readonly string[];
  readonly score: number;
}

export interface ProactiveSkillDispatcher {
  retrieve(query: string, options?: { topK?: number }): readonly ProactiveSkillSuggestion[];
}

export interface ProactiveSkillWikiLike {
  list(): ReadonlyArray<Readonly<{
    digest: string;
    steps: ReadonlyArray<Readonly<{ op?: string }>>;
  }>>;
}

export interface ProactiveSkillStewardOptions {
  readonly switch?: ProactiveSkillsSwitch;
  readonly dispatcher?: ProactiveSkillDispatcher | null;
  readonly wiki?: ProactiveSkillWikiLike | null;
  readonly now?: () => number;
  readonly minScore?: number;
  readonly minConfidence?: number;
  readonly cooldownMs?: number;
  readonly minNewTraces?: number;
  readonly minSamples?: number;
  readonly deprecateFailureRate?: number;
}

export interface ProactiveSkillCensus {
  readonly disabled: number;
  readonly unavailable: number;
  readonly none: number;
  readonly suppressed: number;
  readonly suggested: number;
  readonly traceSkipped: number;
  readonly traceDue: number;
  readonly traceDuplicate: number;
  readonly healthOk: number;
  readonly proposeRefine: number;
  readonly proposeDeprecate: number;
  readonly outcomes: number;
}

export interface ProactiveSkillProposal {
  readonly kind: 'distill' | 'refine' | 'deprecate';
  readonly steps: ReadonlyArray<Readonly<{ op: string }>>;
  readonly admitted: readonly string[];
  readonly traces: number;
  readonly nextWatermark: number;
  readonly sessionIds: readonly string[];
}

export type ConsiderResult =
  | { readonly action: 'disabled' | 'unavailable'; readonly reason: string; readonly suggestion: null }
  | { readonly action: 'none' | 'suppressed'; readonly reason: string; readonly suggestion: ProactiveSkillSuggestion | null }
  | { readonly action: 'suggest'; readonly reason: 'score'; readonly suggestion: ProactiveSkillSuggestion };

export type TraceReviewResult =
  | { readonly due: false; readonly reason: string; readonly proposal: null }
  | { readonly due: true; readonly reason: string; readonly proposal: ProactiveSkillProposal };

export interface HealthReviewResult {
  readonly state: 'disabled' | 'ok' | 'propose-refine' | 'propose-deprecate';
  readonly reason: string;
  readonly failureRate: number | null;
  readonly samples: number;
  readonly proposal: ProactiveSkillProposal | null;
}

export interface OutcomeRecordResult {
  readonly recorded: boolean;
  readonly reason?: string;
  readonly samples: number;
  readonly failures: number;
  readonly session: Readonly<{ sessionId: string; turn: number | null }> | null;
}

export interface ProactiveSkillSteward {
  status(): Readonly<Record<string, unknown>>;
  setEnabled(value: ProactiveSkillsSwitch): Readonly<Record<string, unknown>>;
  consider(input: unknown): ConsiderResult;
  reviewTraces(input: unknown): TraceReviewResult;
  reviewHealth(input: unknown): HealthReviewResult;
  recordOutcome(input: unknown): OutcomeRecordResult;
  census(): ProactiveSkillCensus;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function configFail(message: string): never {
  throw new ProactiveSkillError(PROACTIVE_SKILLS_ERRORS.CONFIG, message);
}

function inputFail(message: string): never {
  throw new ProactiveSkillError(PROACTIVE_SKILLS_ERRORS.INPUT, message);
}

function boundedNumber(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    configFail(`proactive skills ${name} must be a number in [${min}, ${max}]`);
  }
  return value;
}

function positiveInteger(value: unknown, name: string, max: number): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) {
    configFail(`proactive skills ${name} must be an integer 1..${max}`);
  }
  return value as number;
}

function stepOpsOf(steps: ReadonlyArray<unknown>): string {
  return steps
    .map((step) => (isPlainObject(step) && typeof step.op === 'string' ? step.op : ''))
    .join('\u0000');
}

interface OutcomeStats {
  samples: number;
  failures: number;
  lastSession: { sessionId: string; turn: number | null } | null;
}

/**
 * Create the skills-management steward. Options are closed and validated
 * eagerly; the switch defaults to off.
 */
export function createProactiveSkillSteward(options: unknown = {}): ProactiveSkillSteward {
  if (!isPlainObject(options)) configFail('proactive skills steward needs an options object');
  const allowed = [
    'switch', 'dispatcher', 'wiki', 'now', 'minScore', 'minConfidence', 'cooldownMs',
    'minNewTraces', 'minSamples', 'deprecateFailureRate',
  ];
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) configFail(`proactive skills options have unknown fields: ${unknown.join(', ')}`);
  let enabled = resolveProactiveSkillsSwitch(options.switch as ProactiveSkillsSwitch);
  const dispatcher = options.dispatcher === undefined || options.dispatcher === null ? null : options.dispatcher;
  if (dispatcher !== null && (!isPlainObject(dispatcher) || typeof dispatcher.retrieve !== 'function')) {
    configFail('proactive skills dispatcher must implement retrieve');
  }
  const wiki = options.wiki === undefined || options.wiki === null ? null : options.wiki;
  if (wiki !== null && (!isPlainObject(wiki) || typeof wiki.list !== 'function')) {
    configFail('proactive skills wiki must implement list');
  }
  const now = options.now === undefined ? (): number => Date.now() : options.now;
  if (typeof now !== 'function') configFail('proactive skills now must be a function');
  const minScore = options.minScore === undefined
    ? PROACTIVE_SKILLS_DEFAULTS.minScore
    : (typeof options.minScore === 'number' && Number.isFinite(options.minScore) && options.minScore >= 0
      ? options.minScore : configFail('proactive skills minScore must be a non-negative number'));
  const minConfidence = options.minConfidence === undefined
    ? PROACTIVE_SKILLS_DEFAULTS.minConfidence
    : boundedNumber(options.minConfidence, 'minConfidence', 0, 1);
  const cooldownMs = options.cooldownMs === undefined
    ? PROACTIVE_SKILLS_DEFAULTS.cooldownMs
    : boundedNumber(options.cooldownMs, 'cooldownMs', 0, 31_536_000_000);
  const minNewTraces = options.minNewTraces === undefined
    ? PROACTIVE_SKILLS_DEFAULTS.minNewTraces
    : positiveInteger(options.minNewTraces, 'minNewTraces', 100_000);
  const minSamples = options.minSamples === undefined
    ? PROACTIVE_SKILLS_DEFAULTS.minSamples
    : positiveInteger(options.minSamples, 'minSamples', 1_000_000);
  const deprecateFailureRate = options.deprecateFailureRate === undefined
    ? PROACTIVE_SKILLS_DEFAULTS.deprecateFailureRate
    : boundedNumber(options.deprecateFailureRate, 'deprecateFailureRate', 0, 1);
  const clock = now as () => number;

  const suggestedAt = new Map<string, number>();
  const outcomes = new Map<string, OutcomeStats>();
  let watermark = 0;
  let lastRunAt: number | null = null;
  let suggestedCount = 0;
  let dueCount = 0;
  let outcomeCount = 0;
  const counts = {
    disabled: 0, unavailable: 0, none: 0, suppressed: 0, suggested: 0,
    traceSkipped: 0, traceDue: 0, traceDuplicate: 0,
    healthOk: 0, proposeRefine: 0, proposeDeprecate: 0, outcomes: 0,
  };

  const status = (): Readonly<Record<string, unknown>> => Object.freeze({
    enabled,
    minScore,
    minConfidence,
    cooldownMs,
    suggested: suggestedCount,
    due: dueCount,
    outcomes: outcomeCount,
  });

  const census = (): ProactiveSkillCensus => Object.freeze({ ...counts });

  const consider = (input: unknown): ConsiderResult => {
    if (!isPlainObject(input)) inputFail('consider needs an object');
    const allowedInput = ['query', 'topK', 'confidence'];
    const extra = Object.keys(input).filter((key) => !allowedInput.includes(key));
    if (extra.length > 0) inputFail(`consider has unknown fields: ${extra.join(', ')}`);
    if (typeof input.query !== 'string' || input.query.trim().length === 0) {
      inputFail('consider query must be a non-empty string');
    }
    const topK = input.topK === undefined ? 3 : input.topK;
    if (!Number.isInteger(topK) || (topK as number) < 1 || (topK as number) > 50) {
      inputFail('consider topK must be an integer 1..50');
    }
    const confidence = input.confidence === undefined ? 1 : input.confidence;
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      inputFail('consider confidence must be a number in [0, 1]');
    }
    if (!enabled) {
      counts.disabled += 1;
      return Object.freeze({ action: 'disabled', reason: 'switch-off', suggestion: null });
    }
    if (dispatcher === null) {
      counts.unavailable += 1;
      return Object.freeze({ action: 'unavailable', reason: 'no-dispatcher', suggestion: null });
    }
    const hits = ((dispatcher as unknown) as ProactiveSkillDispatcher).retrieve(input.query, { topK: topK as number });
    const top = hits[0];
    if (top === undefined) {
      counts.none += 1;
      return Object.freeze({ action: 'none', reason: 'no-hits', suggestion: null });
    }
    const suggestion: ProactiveSkillSuggestion = Object.freeze({
      digest: top.digest, name: top.name, path: Object.freeze([...top.path]), score: top.score,
    });
    if (top.score < minScore) {
      counts.none += 1;
      return Object.freeze({ action: 'none', reason: 'below-score', suggestion });
    }
    if (confidence < minConfidence) {
      counts.none += 1;
      return Object.freeze({ action: 'none', reason: 'low-confidence', suggestion });
    }
    const previous = suggestedAt.get(top.digest);
    const nowMs = clock();
    if (previous !== undefined && nowMs - previous < cooldownMs) {
      counts.suppressed += 1;
      return Object.freeze({ action: 'suppressed', reason: 'cooldown', suggestion });
    }
    suggestedAt.set(top.digest, nowMs);
    suggestedCount += 1;
    counts.suggested += 1;
    return Object.freeze({ action: 'suggest', reason: 'score', suggestion });
  };

  const reviewTraces = (input: unknown): TraceReviewResult => {
    if (!isPlainObject(input)) inputFail('reviewTraces needs an object');
    const allowedInput = ['traces', 'watermark', 'manual'];
    const extra = Object.keys(input).filter((key) => !allowedInput.includes(key));
    if (extra.length > 0) inputFail(`reviewTraces has unknown fields: ${extra.join(', ')}`);
    if (!Array.isArray(input.traces)) inputFail('reviewTraces traces must be an array');
    const at = input.watermark === undefined ? watermark : input.watermark;
    if (!Number.isInteger(at) || (at as number) < 0) inputFail('reviewTraces watermark must be a non-negative integer');
    const manual = input.manual === undefined ? false : input.manual;
    if (typeof manual !== 'boolean') inputFail('reviewTraces manual must be a boolean');
    if (!enabled) {
      counts.traceSkipped += 1;
      return Object.freeze({ due: false, reason: 'disabled', proposal: null });
    }
    const decision = dueDistill({
      traces: input.traces as ReadonlyArray<Record<string, unknown>>,
      watermark: at as number,
      lastRunAt,
      now: clock(),
      manual,
      config: { trigger: { minNewTraces } },
    });
    if (!decision.due) return Object.freeze({ due: false, reason: decision.reason, proposal: null });
    const induced = induceSkill(decision.batch);
    if (induced.steps.length === 0) {
      return Object.freeze({ due: false, reason: 'empty-induced', proposal: null });
    }
    const ops = stepOpsOf(induced.steps);
    if (wiki !== null) {
      const existing = ((wiki as unknown) as ProactiveSkillWikiLike).list()
        .find((node) => stepOpsOf(node.steps) === ops);
      if (existing !== undefined) {
        counts.traceDuplicate += 1;
        watermark = decision.nextWatermark;
        lastRunAt = clock();
        return Object.freeze({ due: false, reason: 'duplicate', proposal: null });
      }
    }
    const sessionIds = [...new Set(
      decision.batch
        .map((trace) => (typeof trace.sessionId === 'string' ? trace.sessionId : null))
        .filter((sid): sid is string => sid !== null),
    )].sort();
    const proposal: ProactiveSkillProposal = Object.freeze({
      kind: 'distill',
      steps: Object.freeze(induced.steps.map((step) => Object.freeze({ op: step.op }))),
      admitted: Object.freeze([...induced.admitted]),
      traces: decision.batch.length,
      nextWatermark: decision.nextWatermark,
      sessionIds: Object.freeze(sessionIds),
    });
    watermark = decision.nextWatermark;
    lastRunAt = clock();
    dueCount += 1;
    counts.traceDue += 1;
    return Object.freeze({ due: true, reason: decision.reason, proposal });
  };

  const reviewHealth = (input: unknown): HealthReviewResult => {
    if (!isPlainObject(input)) inputFail('reviewHealth needs an object');
    const allowedInput = ['skill', 'stats', 'lastRefineAt'];
    const extra = Object.keys(input).filter((key) => !allowedInput.includes(key));
    if (extra.length > 0) inputFail(`reviewHealth has unknown fields: ${extra.join(', ')}`);
    const stats = input.stats === undefined || input.stats === null ? null : input.stats;
    if (stats !== null && !isPlainObject(stats)) inputFail('reviewHealth stats must be an object');
    const lastRefineAt = input.lastRefineAt === undefined ? null : input.lastRefineAt;
    if (lastRefineAt !== null && (typeof lastRefineAt !== 'number' || !Number.isFinite(lastRefineAt))) {
      inputFail('reviewHealth lastRefineAt must be a number or null');
    }
    if (!enabled) {
      return Object.freeze({ state: 'disabled', reason: 'switch-off', failureRate: null, samples: 0, proposal: null });
    }
    const samples = stats === null ? 0 : stats.samples;
    const failures = stats === null ? 0 : stats.failures;
    if (samples !== undefined && (!Number.isInteger(samples) || (samples as number) < 0)) {
      inputFail('reviewHealth stats.samples must be a non-negative integer');
    }
    if (failures !== undefined && (!Number.isInteger(failures) || (failures as number) < 0)) {
      inputFail('reviewHealth stats.failures must be a non-negative integer');
    }
    const sampleCount = (samples as number | undefined) ?? 0;
    const failureCount = (failures as number | undefined) ?? 0;
    const failureRate = sampleCount > 0 ? failureCount / sampleCount : null;
    const ok = (reason: string): HealthReviewResult => {
      counts.healthOk += 1;
      return Object.freeze({ state: 'ok', reason, failureRate, samples: sampleCount, proposal: null });
    };
    if (input.skill === undefined || input.skill === null) return ok('no-skill');
    if (sampleCount < minSamples || failureRate === null) return ok('insufficient-samples');
    const proposalBase = {
      steps: Object.freeze([] as Array<{ op: string }>),
      admitted: Object.freeze([] as string[]),
      traces: 0,
      nextWatermark: 0,
      sessionIds: Object.freeze([] as string[]),
    };
    if (failureRate >= deprecateFailureRate) {
      counts.proposeDeprecate += 1;
      return Object.freeze({
        state: 'propose-deprecate',
        reason: 'failure-rate',
        failureRate,
        samples: sampleCount,
        proposal: Object.freeze({ kind: 'deprecate', ...proposalBase }),
      });
    }
    if (failureCount === 0) return ok('healthy');
    const signal = refineSignal({
      skill: input.skill,
      stats: { samples: sampleCount, failures: failureCount },
      now: clock(),
      lastRefineAt,
      config: { refine: { minSamples, failureRate: 0, cooldownMs } },
    });
    if (!signal.due) return ok(signal.reason);
    counts.proposeRefine += 1;
    return Object.freeze({
      state: 'propose-refine',
      reason: signal.reason,
      failureRate,
      samples: sampleCount,
      proposal: Object.freeze({ kind: 'refine', ...proposalBase }),
    });
  };

  const recordOutcome = (input: unknown): OutcomeRecordResult => {
    if (!isPlainObject(input)) inputFail('recordOutcome needs an object');
    const allowedInput = ['skillId', 'success', 'sessionId', 'turn'];
    const extra = Object.keys(input).filter((key) => !allowedInput.includes(key));
    if (extra.length > 0) inputFail(`recordOutcome has unknown fields: ${extra.join(', ')}`);
    if (typeof input.skillId !== 'string' || input.skillId.trim().length === 0 || input.skillId.length > 128) {
      inputFail('recordOutcome skillId must be a non-empty string of at most 128 characters');
    }
    if (typeof input.success !== 'boolean') inputFail('recordOutcome success must be a boolean');
    let sessionId: string | null = null;
    if (input.sessionId !== undefined) {
      const problem = sessionIdProblem(input.sessionId);
      if (problem !== null) inputFail(`recordOutcome sessionId ${problem}`);
      sessionId = input.sessionId as string;
    }
    let turn: number | null = null;
    if (input.turn !== undefined) {
      if (!Number.isInteger(input.turn) || (input.turn as number) < 0) {
        inputFail('recordOutcome turn must be a non-negative integer');
      }
      turn = input.turn as number;
    }
    if (!enabled) {
      return Object.freeze({ recorded: false, reason: 'disabled', samples: 0, failures: 0, session: null });
    }
    const current = outcomes.get(input.skillId) ?? { samples: 0, failures: 0, lastSession: null };
    current.samples += 1;
    if (!input.success) current.failures += 1;
    if (sessionId !== null) current.lastSession = { sessionId, turn };
    outcomes.set(input.skillId, current);
    outcomeCount += 1;
    counts.outcomes += 1;
    return Object.freeze({
      recorded: true,
      samples: current.samples,
      failures: current.failures,
      session: current.lastSession === null ? null : Object.freeze({ ...current.lastSession }),
    });
  };

  return {
    status,
    setEnabled(value: ProactiveSkillsSwitch): Readonly<Record<string, unknown>> {
      enabled = resolveProactiveSkillsSwitch(value);
      return status();
    },
    consider,
    reviewTraces,
    reviewHealth,
    recordOutcome,
    census,
  };
}
