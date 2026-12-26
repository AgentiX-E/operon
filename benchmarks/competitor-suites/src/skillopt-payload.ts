// SkillOpt non-gated payload binding (SearchQA).
//
// SkillOpt ships split id lists only; the SearchQA rows live in the public
// `lucadiliello/searchqa` dataset (HF). This binder joins one pinned SkillOpt
// split against materialized rows keyed by `key` and refuses any coverage
// drift: every split id must appear exactly once, rows outside the split are
// rejected, and question/answers must be well formed. The result is a frozen,
// digest-bound payload that a benchmark arm can consume without re-deriving
// which row belongs to which held-out id.
//
// Nothing here is imported by a product package.

import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  digestOf,
  isPlainObject,
  requireString,
  requireStringArray,
} from './contract.js';
import type { SkillOptSplitPool } from './skillopt.js';

export const SKILLOPT_SEARCHQA_PAYLOAD_SCHEMA = 'operon.competitor-suites.skillopt-payload/v1';

export interface SkillOptSearchQaRow {
  readonly id: string;
  readonly question: string;
  readonly answers: readonly string[];
}

export interface SkillOptSearchQaPayload {
  readonly schema: typeof SKILLOPT_SEARCHQA_PAYLOAD_SCHEMA;
  readonly dataset: 'searchqa';
  readonly split: string;
  readonly count: number;
  readonly ids: readonly string[];
  readonly rows: readonly SkillOptSearchQaRow[];
  readonly digest: string;
}

function parseRow(raw: unknown, index: number): SkillOptSearchQaRow {
  if (!isPlainObject(raw)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `SearchQA row ${index} must be an object`,
      { index },
    );
  }
  const id = requireString(raw.key, `SearchQA row ${index} key`);
  const question = requireString(raw.question, `SearchQA row ${index} question`);
  const answers = requireStringArray(raw.answers, `SearchQA row ${index} answers`);
  if (answers.length === 0) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `SearchQA row ${index} answers must not be empty`,
      { index },
    );
  }
  return Object.freeze({ id, question, answers: Object.freeze([...answers]) });
}

/**
 * Bind a SkillOpt `searchqa` split id pool to materialized SearchQA rows.
 *
 * The row keys must cover the split ids one-for-one: duplicates, missing ids
 * and rows outside the split are all refused, so a held-out evaluation can
 * never silently score a row that belongs to another split.
 */
export function bindSkillOptSearchQaPayload(
  pool: SkillOptSplitPool,
  rawRows: unknown,
): SkillOptSearchQaPayload {
  if (pool.suite !== 'skillopt' || pool.dataset !== 'searchqa') {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'the SearchQA payload binder needs the SkillOpt searchqa split pool',
      { dataset: pool.dataset },
    );
  }
  if (!Array.isArray(rawRows)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'SearchQA rows must be an array',
      { split: pool.split },
    );
  }
  const entries: unknown[] = rawRows;
  const rows = entries.map((row, index) => parseRow(row, index));
  if (rows.length !== pool.count) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.COUNT,
      `SearchQA rows count drifted from the SkillOpt split (got ${rows.length}, expected ${pool.count})`,
      { actual: rows.length, expected: pool.count },
    );
  }
  const expected = new Set(pool.ids);
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id)) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.DUPLICATE,
        `SearchQA rows repeat key ${row.id}`,
        { id: row.id },
      );
    }
    if (!expected.has(row.id)) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.OVERLAP,
        `SearchQA row ${row.id} is outside the SkillOpt ${pool.split} split`,
        { id: row.id, split: pool.split },
      );
    }
    seen.add(row.id);
  }
  const ordered = pool.ids.map((id) => rows.find((row) => row.id === id)!);
  return Object.freeze({
    schema: SKILLOPT_SEARCHQA_PAYLOAD_SCHEMA,
    dataset: 'searchqa' as const,
    split: pool.split,
    count: ordered.length,
    ids: pool.ids,
    rows: Object.freeze(ordered),
    digest: digestOf({
      schema: SKILLOPT_SEARCHQA_PAYLOAD_SCHEMA,
      dataset: 'searchqa',
      split: pool.split,
      rows: ordered.map((row) => ({ id: row.id, question: row.question, answers: row.answers })),
    }),
  });
}
