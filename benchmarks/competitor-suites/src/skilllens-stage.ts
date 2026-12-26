// SkillLens stage ablation: extractor prompts, skill normalization and the
// delta grid that feeds `computeSkillLensStageMetrics`.
//
// SkillLens (arXiv:2605.23899) measures two stages over a grid of
// (domain, extractor, target) cells: Extraction Efficacy
// `EE(extractor, domain) = mean_target delta` and Target Evolvability
// `TE(target, domain) = mean_extractor delta`, where
// `delta = score_with_skill - score_baseline` on the same target model, the
// same held-out pool and the same tasks.
//
// This module pins the extraction side of that grid: two pre-registered
// extractor procedures that turn one public domain brief (the BFCL v4
// multi-turn category semantics, no test items) into a skill text, the
// normalization and length bounds applied to whatever the extractor returns,
// and the pure reduction from paired accuracies to cell deltas. The extractor
// call itself happens only in the GitHub Runner script; nothing here calls a
// network and nothing here is imported by a product package.

import {
  COMPETITOR_SUITE_ERRORS, CompetitorSuiteError, digestOf, isPlainObject, requireString,
} from './contract.js';
import { SKILL_LENS_STAGE_METRICS_SCHEMA, computeSkillLensStageMetrics } from './skilllens-metrics.js';
import type { SkillLensDeltaCell, SkillLensStageMetrics } from './skilllens-metrics.js';

export const SKILLLENS_STAGE_SCHEMA = 'operon.competitor-suites.skilllens-stage/v1';

/** The SkillLens bfcl pool draws from exactly these three BFCL multi-turn categories. */
export const SKILLLENS_STAGE_DOMAIN = 'bfcl-multi-turn';

export const SKILLLENS_STAGE_EXTRACTORS = Object.freeze(['e1-procedure', 'e2-checklist'] as const);

export type SkillLensStageExtractor = (typeof SKILLLENS_STAGE_EXTRACTORS)[number];

/**
 * What the extractor reads besides its pinned instruction: the public brief
 * alone (`brief`), or the brief plus a digest of the target model's own
 * rollout outcomes (`rollout-summary`, no task ids). The second mode is the
 * first step from a domain description to observed experience.
 */
export const SKILLLENS_STAGE_EXPERIENCE_MODES = Object.freeze(['brief', 'rollout-summary'] as const);

export type SkillLensStageExperience = (typeof SKILLLENS_STAGE_EXPERIENCE_MODES)[number];

/** Upper bound on an extractor model id; provider ids are much shorter. */
export const SKILLLENS_EXTRACTOR_MODEL_MAX_CHARS = 128;

/** An extracted skill shorter than this carries no usable procedure. */
export const SKILLLENS_SKILL_MIN_CHARS = 60;

/** Upper bound keeps the injected skill from crowding the tool schemas and turn history. */
export const SKILLLENS_SKILL_MAX_CHARS = 2400;

/**
 * Public domain brief handed to every extractor as its only input. It states
 * the BFCL v4 multi-turn category semantics and what the official checker
 * verifies (per-turn state after each call); it contains no pool ids, no test
 * tasks and no measured failure statistics.
 */
export const SKILLLENS_STAGE_BRIEF = Object.freeze([
  'Domain: BFCL v4 multi-turn function calling.',
  'A conversation has several user turns and a set of available functions. The model may call',
  'functions in one turn, then the environment returns results and the next user turn arrives.',
  'Three categories exist. In multi_turn_long_context the function set and history are long, and',
  'early instructions still bind later turns. In multi_turn_miss_func some later turn needs a',
  'function that was not offered in the previous turn, so the model must use the function list of',
  'the current turn instead of guessing from memory. In multi_turn_miss_param a user turn omits a',
  'parameter that an earlier turn supplied or that must be read from earlier tool results, so the',
  'model must carry values forward across turns.',
  'The official checker replays the conversation: after every turn it compares the executed',
  'function calls, their argument values and the resulting instance state with the reference',
  'trajectory. Skipping a required call, calling one extra time, or reusing a stale value changes',
  'that state and fails the item. Replies without a call are allowed only when the task is finished.',
].join(' '));

const EXTRACTOR_INSTRUCTIONS: Readonly<Record<SkillLensStageExtractor, string>> = Object.freeze({
  'e1-procedure': [
    'You are a skill extractor. Read the domain brief and write an operational procedure a',
    'tool-calling assistant can follow on every turn of such a conversation: how to read the',
    'current function list, which values must be carried forward from earlier turns and tool',
    'results, when to call again before answering, and how to check that the whole request is',
    'finished. Plain text only, no markdown fences, no bullet characters, at most 180 words.',
  ].join(' '),
  'e2-checklist': [
    'You are a skill extractor. Read the domain brief and write a numbered pre-reply checklist',
    'of 10 to 16 items a tool-calling assistant runs before it sends any answer or stops calling',
    'tools. Every item must be a concrete check about arguments, state carried across turns,',
    'newly available functions or whether the full request has been executed. Plain text only,',
    'no markdown fences, at most 200 words.',
  ].join(' '),
});

export interface SkillLensExtractionMessage {
  readonly role: 'system' | 'user';
  readonly content: string;
}

export interface SkillLensRolloutSummary {
  readonly text: string;
  readonly digest: string;
  readonly failureTypes: Readonly<Record<string, number>>;
}

export interface SkillLensExperienceInput {
  readonly mode: unknown;
  readonly summary?: unknown;
}

export interface ExtractedSkill {
  readonly text: string;
  readonly chars: number;
  readonly digest: string;
}

export interface SkillLensStageCellInput {
  readonly target: string;
  readonly extractor: string;
  readonly domain?: string;
  readonly withSkillAccuracy: number;
  readonly baselineAccuracy: number;
}

export interface SkillLensStageReport {
  readonly schema: typeof SKILLLENS_STAGE_SCHEMA;
  readonly metricsSchema: typeof SKILL_LENS_STAGE_METRICS_SCHEMA;
  readonly cells: readonly SkillLensDeltaCell[];
  readonly metrics: SkillLensStageMetrics;
}

function inputError(message: string, details: Record<string, unknown> = {}): CompetitorSuiteError {
  return new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, message, details);
}

/** Normalize a dispatch/CLI extractor value: `none` means no skill stage. */
export function normalizeSkillLensStageExtractor(raw: unknown): SkillLensStageExtractor | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw inputError('skill extractor must be a string');
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'none') return null;
  if (!(SKILLLENS_STAGE_EXTRACTORS as readonly string[]).includes(trimmed)) {
    throw inputError(`unknown skill extractor ${trimmed}`, { extractors: [...SKILLLENS_STAGE_EXTRACTORS] });
  }
  return trimmed as SkillLensStageExtractor;
}

/**
 * Normalize a dispatch/CLI extractor model id: blank, null or undefined means
 * the extractor shares the target model (the coupled setting); any other
 * value must be a short non-empty string and is kept verbatim after trimming.
 */
export function normalizeSkillLensExtractorModel(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw inputError('skill extractor model must be a string');
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (trimmed.length > SKILLLENS_EXTRACTOR_MODEL_MAX_CHARS) {
    throw inputError('skill extractor model is too long', {
      chars: trimmed.length, maximum: SKILLLENS_EXTRACTOR_MODEL_MAX_CHARS,
    });
  }
  return trimmed;
}

/** Normalize the extraction-input mode; blank or missing means `brief`. */
export function normalizeSkillLensStageExperience(raw: unknown): SkillLensStageExperience {
  if (raw === undefined || raw === null) return 'brief';
  if (typeof raw !== 'string') throw inputError('skill experience mode must be a string');
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'brief') return 'brief';
  if (!(SKILLLENS_STAGE_EXPERIENCE_MODES as readonly string[]).includes(trimmed)) {
    throw inputError(`unknown skill experience mode ${trimmed}`, {
      modes: [...SKILLLENS_STAGE_EXPERIENCE_MODES],
    });
  }
  return trimmed as SkillLensStageExperience;
}

function countOf(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw inputError(`${label} must be a non-negative integer`, { label });
  }
  return value;
}

const ROLLOUT_FAILURE_EXAMPLE_MAX_CHARS = 200;

/**
 * Reduce one completed competitor-suite report (or its `result`) to a
 * deterministic digest of what the target model actually did: pass/fail
 * counts per category, failure-type counts and one truncated error example
 * per failure type. Task ids, tokens and raw states are omitted on purpose:
 * the digest is an experience summary the extractor may read, not a copy of
 * the held-out items. A malformed report is refused instead of summarised.
 */
export function buildSkillLensRolloutSummary(raw: unknown): SkillLensRolloutSummary {
  if (!isPlainObject(raw)) throw inputError('rollout summary report must be an object');
  const result = isPlainObject(raw.result) ? raw.result : raw;
  const arm = result.arm;
  if (!isPlainObject(arm)) throw inputError('rollout summary report needs a result.arm object');
  const categories = arm.categories;
  if (!isPlainObject(categories)) throw inputError('rollout summary arm needs a categories object');
  const failures = arm.failures;
  if (!Array.isArray(failures)) throw inputError('rollout summary arm needs a failures array');

  const attempted = countOf(arm.attempted, 'arm.attempted');
  const passed = countOf(arm.passed, 'arm.passed');
  const failed = countOf(arm.failed, 'arm.failed');
  const notRun = countOf(arm.notRun, 'arm.notRun');
  const accuracy = arm.accuracy;
  if (accuracy !== null && (typeof accuracy !== 'number' || !Number.isFinite(accuracy))) {
    throw inputError('arm.accuracy must be a finite number or null');
  }
  const accuracyText = accuracy === null ? 'n/a' : accuracy.toFixed(4);

  const lines: string[] = [
    'Rollout outcome summary of the target model on the same domain (no task ids):',
    `attempted ${attempted}, passed ${passed}, failed ${failed}, notRun ${notRun}, accuracy ${accuracyText}.`,
  ];
  for (const name of Object.keys(categories).sort()) {
    const entry = categories[name];
    if (!isPlainObject(entry)) throw inputError(`category ${name} must be an object`);
    const total = countOf(entry.total, `categories.${name}.total`);
    const categoryPassed = countOf(entry.passed, `categories.${name}.passed`);
    const categoryFailed = countOf(entry.failed, `categories.${name}.failed`);
    lines.push(`category ${name}: ${categoryPassed}/${total} passed, ${categoryFailed} failed.`);
  }

  const counts = new Map<string, number>();
  const examples = new Map<string, string>();
  for (let index = 0; index < failures.length; index += 1) {
    const failure = failures[index];
    if (!isPlainObject(failure)) throw inputError(`failures[${index}] must be an object`);
    const type = requireString(failure.errorType, `failures[${index}].errorType`);
    counts.set(type, (counts.get(type) ?? 0) + 1);
    if (!examples.has(type) && Array.isArray(failure.errors) && typeof failure.errors[0] === 'string') {
      examples.set(type, failure.errors[0].slice(0, ROLLOUT_FAILURE_EXAMPLE_MAX_CHARS));
    }
  }
  const orderedTypes = [...counts.keys()]
    .map((type) => `${String(9_999_999 - counts.get(type)!).padStart(7, '0')}\u0000${type}`)
    .sort()
    .map((key) => key.slice(8));
  lines.push(orderedTypes.length === 0
    ? 'failure types: none.'
    : `failure types: ${orderedTypes.map((type) => `${type} x${counts.get(type)!}`).join(', ')}.`);
  const exampleTypes = [...examples.keys()].sort();
  if (exampleTypes.length > 0) {
    lines.push('failure examples:');
    for (const type of exampleTypes) lines.push(`- ${type}: ${examples.get(type)!}`);
  }
  const text = lines.join('\n');
  const failureTypes: Record<string, number> = {};
  for (const type of orderedTypes) failureTypes[type] = counts.get(type)!;
  return Object.freeze({
    text,
    digest: digestOf({ schema: SKILLLENS_STAGE_SCHEMA, summary: text }),
    failureTypes: Object.freeze(failureTypes),
  });
}

/**
 * The two messages sent to the extractor model: pinned instruction plus the
 * public brief, or the brief followed by an observed rollout summary when
 * the caller selects `rollout-summary`.
 */
export function buildSkillLensExtractionMessages(
  raw: unknown,
  experience?: unknown,
): readonly SkillLensExtractionMessage[] {
  const extractor = normalizeSkillLensStageExtractor(raw);
  if (extractor === null) throw inputError('buildSkillLensExtractionMessages needs an extractor name');
  const requested = isPlainObject(experience) ? experience.mode : experience;
  const mode = normalizeSkillLensStageExperience(requested);
  const summary = isPlainObject(experience) ? experience.summary : undefined;
  let content = SKILLLENS_STAGE_BRIEF;
  if (mode === 'rollout-summary') {
    if (typeof summary !== 'string' || summary.trim() === '') {
      throw inputError('rollout-summary experience needs a non-empty summary string');
    }
    content = `${SKILLLENS_STAGE_BRIEF}\n\nObserved rollout summary:\n${summary.trim()}`;
  } else if (summary !== undefined && summary !== null && summary !== '') {
    throw inputError('brief experience does not accept a rollout summary');
  }
  return Object.freeze([
    Object.freeze({ role: 'system' as const, content: EXTRACTOR_INSTRUCTIONS[extractor] }),
    Object.freeze({ role: 'user' as const, content }),
  ]);
}

/** SHA-256 over the canonical extraction request, so two skills are attributable to one prompt. */
export function skillLensExtractionDigest(raw: unknown, experience?: unknown): string {
  const extractor = normalizeSkillLensStageExtractor(raw);
  if (extractor === null) throw inputError('skillLensExtractionDigest needs an extractor name');
  return digestOf({
    schema: SKILLLENS_STAGE_SCHEMA,
    extractor,
    messages: buildSkillLensExtractionMessages(extractor, experience),
  });
}

const FENCED_BLOCK = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/;

function stripFence(text: string): string {
  if (!FENCED_BLOCK.test(text)) return text;
  return text.replace(FENCED_BLOCK, (_whole: string, inner: string) => inner.trim());
}

/**
 * Normalize the extractor output into a skill text: trim, drop one wrapping
 * markdown fence, refuse blank or out-of-range lengths, and hash the text.
 */
export function normalizeExtractedSkill(raw: unknown): ExtractedSkill {
  if (typeof raw !== 'string') throw inputError('extracted skill must be a string');
  const text = stripFence(raw.trim()).trim();
  if (text.length < SKILLLENS_SKILL_MIN_CHARS) {
    throw inputError('extracted skill is too short', { chars: text.length, minimum: SKILLLENS_SKILL_MIN_CHARS });
  }
  if (text.length > SKILLLENS_SKILL_MAX_CHARS) {
    throw inputError('extracted skill is too long', { chars: text.length, maximum: SKILLLENS_SKILL_MAX_CHARS });
  }
  return Object.freeze({ text, chars: text.length, digest: digestOf({ skill: text }) });
}

/**
 * Compose the measured system prompt: the baseline prompt text followed by
 * one blank line and the skill, so the only variable against the no-skill
 * baseline is the appended skill.
 */
export function composeSkillSystemPrompt(basePrompt: unknown, skill: unknown): string {
  if (basePrompt !== null && basePrompt !== undefined && typeof basePrompt !== 'string') {
    throw inputError('base system prompt must be a string or null');
  }
  const base = typeof basePrompt === 'string' ? basePrompt.trim() : '';
  const text = normalizeExtractedSkill(skill).text;
  return base === '' ? text : `${base}\n\n${text}`;
}

function accuracy(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw inputError(`${label} must be a finite number in [0, 1]`, { label });
  }
  return value;
}

/**
 * Reduce paired run accuracies to SkillLens delta cells:
 * `delta = withSkillAccuracy - baselineAccuracy` for each
 * `(domain, extractor, target)`. Duplicate cells are refused.
 */
export function buildSkillLensStageCells(runs: unknown): readonly SkillLensDeltaCell[] {
  if (!Array.isArray(runs) || runs.length === 0) throw inputError('stage runs must be a non-empty array');
  const cells: SkillLensDeltaCell[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index];
    if (!isPlainObject(run)) throw inputError(`stage run ${index} must be an object`);
    const target = requireString(run.target, `runs[${index}].target`);
    const extractor = normalizeSkillLensStageExtractor(run.extractor);
    if (extractor === null) throw inputError(`runs[${index}].extractor must name an extractor`);
    const domain = run.domain === undefined
      ? SKILLLENS_STAGE_DOMAIN : requireString(run.domain, `runs[${index}].domain`);
    const key = `${domain}\u0000${extractor}\u0000${target}`;
    if (seen.has(key)) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.DUPLICATE,
        `duplicate stage cell ${domain}/${extractor}/${target}`,
        { domain, extractor, target },
      );
    }
    seen.add(key);
    const withSkill = accuracy(run.withSkillAccuracy, `runs[${index}].withSkillAccuracy`);
    const baseline = accuracy(run.baselineAccuracy, `runs[${index}].baselineAccuracy`);
    cells.push(Object.freeze({
      domain,
      extractor,
      target,
      delta: Number((withSkill - baseline).toFixed(6)),
    }));
  }
  return Object.freeze(cells);
}

/** Build the stage report: delta cells plus the EE/TE stage metrics computed from them. */
export function buildSkillLensStageReport(runs: unknown): SkillLensStageReport {
  const cells = buildSkillLensStageCells(runs);
  return Object.freeze({
    schema: SKILLLENS_STAGE_SCHEMA,
    metricsSchema: SKILL_LENS_STAGE_METRICS_SCHEMA,
    cells,
    metrics: computeSkillLensStageMetrics(cells),
  });
}
