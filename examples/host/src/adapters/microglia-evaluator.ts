// Host-side adapter from a skill score seat to microglia's evaluator program.
//
// The host injects the evaluator functions (`scoreEvaluatorProgram` and
// `compareCandidates` from `@agentix-e/microglia/evaluator`) and a projection
// from a skill to the program's candidate observation, so this module never
// imports microglia itself. Scoring is synchronous because `refineSkill`'s
// `evaluateDetail` seat is synchronous. Every malformed program result fails
// closed with a `HostError`; `evaluate` reports the decisive/additive breakdown
// as a criterion string that fits the telemetry attribute ceiling.

import { HOST_ERRORS, fail } from '../errors.js';

export const MICROGLIA_EVALUATOR_ADAPTER = 'operon.host.microglia-evaluator/1' as const;

export interface EvaluatorCandidateLike {
  readonly candidate: string;
  readonly sheet: Readonly<Record<string, string>>;
  readonly observations: readonly unknown[];
}

export interface MicrogliaEvaluatorOptions {
  /** Validated microglia evaluator program (passed through untouched). */
  readonly program: unknown;
  /** `{ scoreEvaluatorProgram, compareCandidates }` from the microglia evaluator subpath. */
  readonly evaluator: unknown;
  /** Projection from a skill to `{ sheet, observations }`. */
  readonly project: unknown;
  readonly tieTolerance?: unknown;
}

export interface MicrogliaSkillScore {
  readonly score: number;
  readonly criterion: 'decisive' | 'additive' | 'neutral';
  readonly decisive: number;
  readonly additive: number;
}

export interface MicrogliaComparison {
  readonly winner: 'a' | 'b' | null;
  readonly margin: number;
  readonly tie: boolean;
}

export interface MicrogliaEvaluator {
  readonly adapter: typeof MICROGLIA_EVALUATOR_ADAPTER;
  readonly tieTolerance: number;
  evaluate(skill: unknown): MicrogliaSkillScore;
  compare(left: unknown, right: unknown): MicrogliaComparison;
}

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function numeric(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(HOST_ERRORS.MICROGLIA_EVALUATOR, `evaluator score ${field} must be a finite number`);
  }
  return value;
}

export function createMicrogliaEvaluator(options: MicrogliaEvaluatorOptions): MicrogliaEvaluator {
  if (!isObject(options)) fail(HOST_ERRORS.MICROGLIA_EVALUATOR, 'microglia evaluator needs an options object');
  const evaluator = options.evaluator;
  if (!isObject(evaluator) || typeof evaluator.scoreEvaluatorProgram !== 'function'
    || typeof evaluator.compareCandidates !== 'function') {
    fail(HOST_ERRORS.MICROGLIA_EVALUATOR,
      'evaluator must expose scoreEvaluatorProgram() and compareCandidates()');
  }
  if (typeof options.project !== 'function') {
    fail(HOST_ERRORS.MICROGLIA_EVALUATOR, 'project must be a function');
  }
  let tieTolerance = 0;
  if (options.tieTolerance !== undefined) {
    const rawTolerance = options.tieTolerance;
    if (typeof rawTolerance !== 'number' || !Number.isFinite(rawTolerance) || rawTolerance < 0) {
      fail(HOST_ERRORS.MICROGLIA_EVALUATOR, 'tieTolerance must be a finite number >= 0');
    }
    tieTolerance = rawTolerance;
  }
  const scoreEvaluatorProgram = evaluator.scoreEvaluatorProgram as (program: unknown, observation: unknown) => unknown;
  const compareCandidates = evaluator.compareCandidates as (scores: readonly unknown[], tolerance?: number) => unknown;
  const project = options.project as (skill: unknown) => unknown;

  function projectCandidate(skill: unknown, candidate: string): EvaluatorCandidateLike {
    const raw = project(skill);
    if (!isObject(raw) || !isObject(raw.sheet) || !Array.isArray(raw.observations)) {
      fail(HOST_ERRORS.MICROGLIA_EVALUATOR, 'project must return { sheet, observations }');
    }
    return Object.freeze({
      candidate,
      sheet: raw.sheet as Readonly<Record<string, string>>,
      observations: Object.freeze([...raw.observations]),
    });
  }

  function scored(observations: readonly EvaluatorCandidateLike[]): readonly unknown[] {
    const result = scoreEvaluatorProgram(options.program, observations);
    if (!isObject(result) || result.ok !== true || !Array.isArray(result.scores)) {
      const detail = isObject(result) && typeof result.code === 'string' ? result.code : 'invalid-result';
      fail(HOST_ERRORS.MICROGLIA_EVALUATOR, `evaluator program scoring failed: ${detail}`);
    }
    return result.scores;
  }

  function breakdown(score: unknown): Record<string, unknown> {
    if (!isObject(score)) fail(HOST_ERRORS.MICROGLIA_EVALUATOR, 'evaluator score entry must be an object');
    return score;
  }

  function evaluate(skill: unknown): MicrogliaSkillScore {
    const scores = scored([projectCandidate(skill, 'candidate')]);
    if (scores.length !== 1) fail(HOST_ERRORS.MICROGLIA_EVALUATOR, 'evaluator returned an unexpected score count');
    const entry = breakdown(scores[0]);
    const total = numeric(entry.total, 'total');
    const decisive = numeric(entry.decisive, 'decisive');
    const additive = numeric(entry.additive, 'additive');
    const criterion = decisive !== 0 ? 'decisive' : additive !== 0 ? 'additive' : 'neutral';
    return Object.freeze({ score: total, criterion, decisive, additive });
  }

  function compare(left: unknown, right: unknown): MicrogliaComparison {
    const scores = scored([projectCandidate(left, 'a'), projectCandidate(right, 'b')]);
    if (scores.length !== 2) fail(HOST_ERRORS.MICROGLIA_EVALUATOR, 'evaluator returned an unexpected score count');
    const result = compareCandidates(scores, tieTolerance);
    if (!isObject(result)) {
      fail(HOST_ERRORS.MICROGLIA_EVALUATOR, 'compareCandidates returned a malformed comparison');
    }
    const margin = result.margin;
    const tie = result.tie;
    const winner = result.winner;
    if (typeof margin !== 'number' || !Number.isFinite(margin) || typeof tie !== 'boolean') {
      fail(HOST_ERRORS.MICROGLIA_EVALUATOR, 'compareCandidates returned a malformed comparison');
    }
    if (winner !== null && winner !== 'a' && winner !== 'b') {
      fail(HOST_ERRORS.MICROGLIA_EVALUATOR, `compareCandidates named an unknown winner ${String(winner)}`);
    }
    if ((tie && winner !== null) || (!tie && winner === null)) {
      fail(HOST_ERRORS.MICROGLIA_EVALUATOR, 'compareCandidates returned an inconsistent tie and winner');
    }
    return Object.freeze({ winner, margin, tie });
  }

  return Object.freeze({ adapter: MICROGLIA_EVALUATOR_ADAPTER, tieTolerance, evaluate, compare });
}
