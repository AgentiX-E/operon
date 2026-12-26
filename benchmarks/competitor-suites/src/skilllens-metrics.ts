// SkillLens staged metric calculation (Extraction Efficacy and Target
// Evolvability).
//
// Source: "From Raw Experience to Skill Consumption: A Systematic Study of
// Model-Generated Agent Skills" (SkillLens, arXiv:2605.23899), whose metric
// table is built from one atomic cell:
//
//   delta(extractor, target, domain) = score_with_skill - score_baseline
//
// scored on the held-out test pool with the same target model and tasks.
// The two published axes aggregate that cell over the other role:
//
//   Extraction Efficacy(extractor, domain) = mean over targets of delta
//   Target Evolvability(target, domain)   = mean over extractors of delta
//
// The calculator averages the cells it is given and refuses duplicate
// (domain, extractor, target) keys, blank names and non-finite deltas, so a
// malformed or double-counted grid can never be averaged into a published
// reading. Nothing here is imported by a product package.

import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  digestOf,
  isPlainObject,
  requireString,
} from './contract.js';

export const SKILL_LENS_STAGE_METRICS_SCHEMA = 'operon.competitor-suites.skilllens-stage-metrics/v1';

export interface SkillLensDeltaCell {
  readonly extractor: string;
  readonly target: string;
  readonly domain: string;
  readonly delta: number;
}

export interface SkillLensExtractionEfficacy {
  readonly domain: string;
  readonly extractor: string;
  readonly targets: number;
  readonly delta: number;
}

export interface SkillLensTargetEvolvability {
  readonly domain: string;
  readonly target: string;
  readonly extractors: number;
  readonly delta: number;
}

export interface SkillLensStageMetrics {
  readonly schema: typeof SKILL_LENS_STAGE_METRICS_SCHEMA;
  readonly cells: number;
  readonly domains: readonly string[];
  readonly extractionEfficacy: readonly SkillLensExtractionEfficacy[];
  readonly targetEvolvability: readonly SkillLensTargetEvolvability[];
  readonly digest: string;
}

function parseDeltaCell(raw: unknown, index: number): SkillLensDeltaCell {
  if (!isPlainObject(raw)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `delta cell ${index} must be an object`,
      { index },
    );
  }
  const keys = Object.keys(raw).sort();
  const expected = ['delta', 'domain', 'extractor', 'target'];
  if (keys.length !== expected.length || keys.some((key, at) => key !== expected[at])) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `delta cell ${index} must hold exactly extractor, target, domain and delta`,
      { index, keys },
    );
  }
  const extractor = requireString(raw.extractor, `delta cell ${index} extractor`);
  const target = requireString(raw.target, `delta cell ${index} target`);
  const domain = requireString(raw.domain, `delta cell ${index} domain`);
  const delta = raw.delta;
  if (typeof delta !== 'number' || !Number.isFinite(delta)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `delta cell ${index} delta must be a finite number`,
      { index },
    );
  }
  return Object.freeze({ extractor, target, domain, delta });
}

function mean(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Compute Extraction Efficacy and Target Evolvability from a full delta grid.
 *
 * Every `(domain, extractor, target)` triple must be unique. Both axes are
 * computed per domain exactly as published: EE averages delta over every
 * target recorded for that extractor in the domain, TE averages delta over
 * every extractor recorded for that target in the domain. The output is
 * deterministic (sorted by domain then name) and carries a content digest.
 */
export function computeSkillLensStageMetrics(rawCells: unknown): SkillLensStageMetrics {
  if (!Array.isArray(rawCells) || rawCells.length === 0) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'SkillLens stage metrics need a non-empty delta cell array',
    );
  }
  const entries: unknown[] = rawCells;
  const cells = entries
    .map((cell, index) => parseDeltaCell(cell, index))
    .sort((left, right) => compareText(left.domain, right.domain)
      || compareText(left.extractor, right.extractor)
      || compareText(left.target, right.target));
  const seen = new Set<string>();
  for (const cell of cells) {
    const key = `${cell.domain}\u0000${cell.extractor}\u0000${cell.target}`;
    if (seen.has(key)) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.DUPLICATE,
        `SkillLens delta grid repeats ${cell.domain} / ${cell.extractor} / ${cell.target}`,
        { domain: cell.domain, extractor: cell.extractor, target: cell.target },
      );
    }
    seen.add(key);
  }
  const domains = [...new Set(cells.map((cell) => cell.domain))].sort(compareText);
  const extractionEfficacy: SkillLensExtractionEfficacy[] = [];
  const targetEvolvability: SkillLensTargetEvolvability[] = [];
  for (const domain of domains) {
    const domainCells = cells.filter((cell) => cell.domain === domain);
    const extractors = [...new Set(domainCells.map((cell) => cell.extractor))].sort(compareText);
    const targets = [...new Set(domainCells.map((cell) => cell.target))].sort(compareText);
    for (const extractor of extractors) {
      const deltas = domainCells
        .filter((cell) => cell.extractor === extractor)
        .map((cell) => cell.delta);
      extractionEfficacy.push(Object.freeze({
        domain, extractor, targets: deltas.length, delta: mean(deltas),
      }));
    }
    for (const target of targets) {
      const deltas = domainCells
        .filter((cell) => cell.target === target)
        .map((cell) => cell.delta);
      targetEvolvability.push(Object.freeze({
        domain, target, extractors: deltas.length, delta: mean(deltas),
      }));
    }
  }
  return Object.freeze({
    schema: SKILL_LENS_STAGE_METRICS_SCHEMA,
    cells: cells.length,
    domains: Object.freeze(domains),
    extractionEfficacy: Object.freeze(extractionEfficacy),
    targetEvolvability: Object.freeze(targetEvolvability),
    digest: digestOf({
      schema: SKILL_LENS_STAGE_METRICS_SCHEMA,
      cells: cells.map((cell) => ({ ...cell })),
    }),
  });
}
