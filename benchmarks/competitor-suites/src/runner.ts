// Executable protocol for competitor official suites.
//
// An official pool (SkillLens `test_pool/bfcl/testset_v1.json`: 300 BFCL
// multi-turn ids) only names held-out items. Running a baseline means binding
// that pool to the pinned official task payloads and to one executable arm,
// refusing any drift on either side:
//
//   1. the pool is normalized by `normalizeSkillLensPool` (count, unique ids,
//      content digest) and every id must derive a BFCL multi-turn category;
//   2. a deterministic selection picks either the whole pool or a stratified
//      round-robin prefix (balanced across categories, pool order within one);
//   3. the selected ids are joined by id against the official BFCL multi-turn
//      items; a missing id, a duplicate dataset id or a category mismatch is a
//      refusal, and extra dataset entries outside the pool are never scored;
//   4. the shared BFCL multi-turn arm runs the joined items under its own
//      request/token budgets and per-item token accounting;
//   5. attempted items become one case record each (passed, score, tokens,
//      estimated CNY cost) and are reduced by `buildCompetitorReport` into the
//      pass rate, Wilson interval and cost-normalized score. Items left not-run
//      by an exhausted budget stay out of the records and are counted in
//      `notRun`, so a partial run can never be read as a full-pool pass rate.
//
// Nothing here is imported by a product package.

import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  isPlainObject,
} from './contract.js';
import { normalizeSkillLensPool } from './skilllens.js';
import type { SkillLensPool } from './skilllens.js';
import { buildCompetitorReport, normalizeCompetitorRecord } from './report.js';
import type { CompetitorCaseRecord, CompetitorReport } from './report.js';
import { runBfclMultiTurnArm } from '../../bfcl/dist/index.js';
import type { BfclMultiTurnArmReport, BfclMultiTurnRunItem } from '../../bfcl/dist/index.js';

export const COMPETITOR_RUN_SCHEMA = 'operon.competitor-suites.run/v1';

export const COMPETITOR_EXECUTABLE_SUITES = Object.freeze(['skilllens-bfcl'] as const);

export type CompetitorExecutableSuite = (typeof COMPETITOR_EXECUTABLE_SUITES)[number];

type SkillLensBfclCategory = (typeof SKILLLENS_BFCL_CATEGORIES)[number];

/** The three BFCL multi-turn categories the SkillLens bfcl pool draws from. */
export const SKILLLENS_BFCL_CATEGORIES = Object.freeze([
  'multi_turn_long_context',
  'multi_turn_miss_func',
  'multi_turn_miss_param',
] as const);

/** Blended DeepSeek list price used for the per-record CNY estimate. */
export const COMPETITOR_DEFAULT_PRICE_CNY_PER_MILLION_TOKENS = 2;

export interface SkillLensBfclSelection {
  readonly suite: 'skilllens-bfcl';
  readonly benchmark: 'bfcl';
  readonly poolCount: number;
  readonly poolDigest: string;
  readonly rule: 'pool-order' | 'stratified-round-robin';
  readonly limit: number | null;
  readonly ids: readonly string[];
  readonly categoryCounts: Readonly<Record<string, number>>;
}

export interface SkillLensBfclRunReport {
  readonly schema: typeof COMPETITOR_RUN_SCHEMA;
  readonly suite: 'skilllens-bfcl';
  readonly status: BfclMultiTurnArmReport['status'];
  readonly selection: SkillLensBfclSelection;
  readonly arm: BfclMultiTurnArmReport;
  readonly records: readonly CompetitorCaseRecord[];
  readonly report: CompetitorReport | null;
}

const RUN_OPTION_KEYS = new Set([
  'suite', 'pool', 'items', 'client', 'limit', 'systemPrompt', 'toolChoice',
  'maxTokens', 'temperature', 'maxStepsPerTurn', 'holdoutPrompt', 'completionGuard',
  'pricePerMillionTokensCny',
]);

function selectionError(message: string, details: Record<string, unknown> = {}): never {
  throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.SELECTION, message, details);
}

function joinError(message: string, details: Record<string, unknown> = {}): never {
  throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.JOIN, message, details);
}

function categoryOfId(id: string): SkillLensBfclCategory | null {
  for (const category of SKILLLENS_BFCL_CATEGORIES) {
    if (id.startsWith(`${category}_`)) return category;
  }
  return null;
}

function parseLimit(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    selectionError('limit must be a positive integer or omitted', { limit: raw });
  }
  return raw;
}

function parsePrice(raw: unknown): number {
  if (raw === undefined) return COMPETITOR_DEFAULT_PRICE_CNY_PER_MILLION_TOKENS;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'pricePerMillionTokensCny must be a non-negative finite number',
      { price: raw },
    );
  }
  return raw;
}

/**
 * Plan which pool ids one run selects.
 *
 * Without a limit the whole pool is selected in pool order. With a limit the
 * first `limit` ids are drawn round-robin across the three BFCL categories
 * (each category's own queue keeps pool order), so a prefix never lands inside
 * a single category. Unknown ids, limits outside `1..pool.count` and a pool
 * that is not the normalized SkillLens bfcl pool are refused.
 */
export function planSkillLensBfcl(pool: SkillLensPool, limit?: unknown): SkillLensBfclSelection {
  if (pool.suite !== 'skilllens' || pool.benchmark !== 'bfcl') {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'skilllens-bfcl needs the normalized SkillLens bfcl pool',
      { suite: pool.suite, benchmark: pool.benchmark },
    );
  }
  const parsedLimit = parseLimit(limit);
  if (parsedLimit !== null && parsedLimit > pool.count) {
    selectionError('limit exceeds the pool size', { limit: parsedLimit, count: pool.count });
  }
  const queues = new Map<string, string[]>();
  for (const category of SKILLLENS_BFCL_CATEGORIES) queues.set(category, []);
  for (const id of pool.ids) {
    const category = categoryOfId(id);
    if (category === null) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.INPUT,
        `SkillLens bfcl id ${id} does not belong to a BFCL multi-turn category`,
        { id },
      );
    }
    queues.get(category)!.push(id);
  }
  const categoryCounts = {} as Record<SkillLensBfclCategory, number>;
  for (const category of SKILLLENS_BFCL_CATEGORIES) categoryCounts[category] = 0;
  let ids: string[];
  let rule: SkillLensBfclSelection['rule'];
  if (parsedLimit === null) {
    rule = 'pool-order';
    ids = [...pool.ids];
    for (const id of ids) categoryCounts[categoryOfId(id)!] += 1;
  } else {
    rule = 'stratified-round-robin';
    ids = [];
    while (ids.length < parsedLimit) {
      for (const category of SKILLLENS_BFCL_CATEGORIES) {
        if (ids.length >= parsedLimit) break;
        const next = queues.get(category)!.shift();
        if (next !== undefined) {
          ids.push(next);
          categoryCounts[category] += 1;
        }
      }
    }
  }
  return Object.freeze({
    suite: 'skilllens-bfcl' as const,
    benchmark: 'bfcl' as const,
    poolCount: pool.count,
    poolDigest: pool.digest,
    rule,
    limit: parsedLimit,
    ids: Object.freeze(ids),
    categoryCounts: Object.freeze(categoryCounts),
  });
}

/**
 * Join a selection against official BFCL multi-turn items by id.
 *
 * Returns the matched items in selection order. Dataset duplicates, entries
 * without an id, missing selected ids and category mismatches are refused.
 */
export function joinSkillLensBfclItems(
  selection: SkillLensBfclSelection,
  rawItems: unknown,
): readonly BfclMultiTurnRunItem[] {
  if (!Array.isArray(rawItems)) {
    throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, 'BFCL multi-turn items must be an array');
  }
  const byId = new Map<string, Record<string, unknown>>();
  for (let index = 0; index < rawItems.length; index += 1) {
    const item: unknown = rawItems[index];
    if (!isPlainObject(item) || typeof item.id !== 'string' || item.id === '') {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.INPUT,
        `BFCL multi-turn items[${index}] needs a non-empty id`,
        { index },
      );
    }
    if (byId.has(item.id)) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.DUPLICATE,
        `BFCL multi-turn dataset repeats id ${item.id}`,
        { id: item.id },
      );
    }
    byId.set(item.id, item);
  }
  const joined: unknown[] = [];
  const missing: string[] = [];
  for (const id of selection.ids) {
    const item = byId.get(id);
    if (item === undefined) {
      missing.push(id);
      continue;
    }
    const expected = categoryOfId(id);
    if (item.category !== expected) {
      joinError(`BFCL item ${id} has category ${String(item.category)}, expected ${String(expected)}`, {
        id, expected, actual: item.category,
      });
    }
    joined.push(item);
  }
  if (missing.length > 0) {
    joinError(`SkillLens bfcl pool ids missing from the BFCL dataset: ${missing.join(', ')}`, {
      count: missing.length,
    });
  }
  return Object.freeze(joined as BfclMultiTurnRunItem[]);
}

function parseRunOptions(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, 'competitor suite run needs an options object');
  }
  for (const key of Object.keys(raw)) {
    if (!RUN_OPTION_KEYS.has(key)) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.INPUT,
        `unknown competitor suite option ${key}`,
        { key },
      );
    }
  }
  const suite = raw.suite;
  if (typeof suite !== 'string' || !COMPETITOR_EXECUTABLE_SUITES.some((known) => known === suite)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.UNSUPPORTED,
      `unsupported executable competitor suite ${String(suite)}`,
      { suite },
    );
  }
  return raw;
}

/**
 * Run one executable competitor suite slice end to end.
 *
 * `pool` is the raw official SkillLens `testset_v1.json` payload for `bfcl`
 * and `items` are parsed official BFCL multi-turn items (for example from
 * `loadBfclMultiTurnDataset`). The arm options are forwarded verbatim so the
 * shared BFCL arm validates them; `pricePerMillionTokensCny` defaults to
 * `COMPETITOR_DEFAULT_PRICE_CNY_PER_MILLION_TOKENS`.
 */
export async function runCompetitorSuiteArm(rawOptions: unknown): Promise<SkillLensBfclRunReport> {
  const options = parseRunOptions(rawOptions);
  const price = parsePrice(options.pricePerMillionTokensCny);
  const pool = normalizeSkillLensPool('bfcl', options.pool);
  const selection = planSkillLensBfcl(pool, options.limit);
  const joined = joinSkillLensBfclItems(selection, options.items);
  const arm = await runBfclMultiTurnArm({
    client: options.client,
    items: joined,
    systemPrompt: options.systemPrompt,
    toolChoice: options.toolChoice,
    maxTokens: options.maxTokens,
    temperature: options.temperature,
    maxStepsPerTurn: options.maxStepsPerTurn,
    holdoutPrompt: options.holdoutPrompt,
    completionGuard: options.completionGuard,
  });
  const records: CompetitorCaseRecord[] = [];
  for (const outcome of arm.items) {
    if (outcome.status === 'not-run') continue;
    const passed = outcome.status === 'passed';
    records.push(normalizeCompetitorRecord({
      suite: 'skilllens-bfcl',
      taskId: outcome.id,
      passed,
      score: passed ? 1 : 0,
      tokens: outcome.tokens,
      costCny: (outcome.tokens * price) / 1_000_000,
    }));
  }
  const report = records.length === 0 ? null : buildCompetitorReport(records);
  return Object.freeze({
    schema: COMPETITOR_RUN_SCHEMA,
    suite: 'skilllens-bfcl' as const,
    status: arm.status,
    selection,
    arm,
    records: Object.freeze(records),
    report,
  });
}
