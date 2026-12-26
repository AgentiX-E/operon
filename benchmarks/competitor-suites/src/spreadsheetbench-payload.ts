// SpreadsheetBench payload binding for the SkillOpt id split.
//
// Source: https://huggingface.co/datasets/KAKA22/SpreadsheetBench (MIT-style
// research dataset). The official archive `spreadsheetbench_verified_400.tar.gz`
// carries `dataset.json` with 400 rows plus `spreadsheet/<id>/` directories
// holding the initial workbook, the golden workbook and `prompt.txt`. SkillOpt
// publishes ids only (`spreadsheetbench_id_split`: train 80 / val 40 / test
// 280), so this binder joins one split pool to materialized rows and refuses
// any coverage drift, mirroring `bindSkillOptSearchQaPayload`.
//
// Real-payload facts (verified 2026-12-26 against the pinned archive):
//   - ids are numeric for 275 rows and dashed strings for 125 rows, so both
//     are normalized to decimal/verbatim strings;
//   - `spreadsheet_path` always equals `spreadsheet/<id>`;
//   - `answer_position` mixes bare ranges, sheet-qualified prefixes, whole
//     column ranges and multi-range lists (`'OUT CAS'!A2:C1529,'OUT CAS'!E2:G586`),
//     so it is carried verbatim: grading must resolve it against the workbook
//     instead of re-parsing a tidy A1 grammar the data does not obey;
//   - two rows carry an `exclude` note and surface in `excludedIds`.
//
// Nothing here is imported by a product package.

import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  digestOf,
  isPlainObject,
  requireString,
} from './contract.js';
import type { SkillOptSplitPool } from './skillopt.js';

export const SPREADSHEETBENCH_PAYLOAD_SCHEMA = 'operon.competitor-suites.spreadsheetbench-payload/v1';

export const SPREADSHEETBENCH_INSTRUCTION_TYPES = Object.freeze([
  'Cell-Level Manipulation',
  'Sheet-Level Manipulation',
] as const);

export type SpreadsheetBenchInstructionType = (typeof SPREADSHEETBENCH_INSTRUCTION_TYPES)[number];

export const SPREADSHEETBENCH_SOURCE = Object.freeze({
  dataset: 'KAKA22/SpreadsheetBench',
  url: 'https://huggingface.co/datasets/KAKA22/SpreadsheetBench',
  archive: 'spreadsheetbench_verified_400.tar.gz',
  archiveSha256: '10ef893dd29cb13ab97143ea787e68cdc9574a13873ab9a54e50b31dc03fc949',
  datasetJsonSha256: 'bcecaa89a005bd4e3bbe98da150a86e8062c27f262e575d5e47bd9861b3525e7',
  items: 400,
});

export interface SpreadsheetBenchItem {
  readonly id: string;
  readonly instruction: string;
  readonly spreadsheetPath: string;
  readonly instructionType: SpreadsheetBenchInstructionType;
  readonly answerPosition: string;
  readonly answerSheet: string | null;
  readonly dataPosition: string | null;
  readonly exclude: string | null;
}

export interface SpreadsheetBenchPayload {
  readonly schema: typeof SPREADSHEETBENCH_PAYLOAD_SCHEMA;
  readonly dataset: 'spreadsheetbench';
  readonly split: string;
  readonly count: number;
  readonly tableCount: number;
  readonly ids: readonly string[];
  readonly items: readonly SpreadsheetBenchItem[];
  readonly excludedIds: readonly string[];
  readonly digest: string;
}

function normalizeId(raw: unknown, label: string): string {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.INPUT,
        `${label} must be a non-negative integer when numeric`,
        { label },
      );
    }
    return String(raw);
  }
  return requireString(raw, label);
}

function optionalText(raw: unknown, label: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, `${label} must be a string`, { label });
  }
  return raw.trim().length === 0 ? null : raw;
}

function isInstructionType(value: string): value is SpreadsheetBenchInstructionType {
  return SPREADSHEETBENCH_INSTRUCTION_TYPES.some((known) => known === value);
}

/**
 * Normalize one official `dataset.json` row.
 *
 * The id may be a JSON number or a dashed string; `spreadsheet_path` must name
 * the item directory under `spreadsheet/`, and the instruction type must be one
 * of the two published ones.
 */
export function normalizeSpreadsheetBenchItem(raw: unknown, index: number): SpreadsheetBenchItem {
  if (!isPlainObject(raw)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `SpreadsheetBench item ${index} must be an object`,
      { index },
    );
  }
  const id = normalizeId(raw.id, `SpreadsheetBench item ${index} id`);
  const instruction = requireString(raw.instruction, `SpreadsheetBench item ${index} instruction`);
  const spreadsheetPath = requireString(raw.spreadsheet_path, `SpreadsheetBench item ${index} spreadsheet_path`);
  if (spreadsheetPath !== `spreadsheet/${id}`) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `SpreadsheetBench item ${index} spreadsheet_path must be spreadsheet/${id}`,
      { id, spreadsheetPath },
    );
  }
  const instructionType = requireString(raw.instruction_type, `SpreadsheetBench item ${index} instruction_type`);
  if (!isInstructionType(instructionType)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `SpreadsheetBench item ${index} instruction_type is not a published type`,
      { instructionType },
    );
  }
  const answerPosition = requireString(raw.answer_position, `SpreadsheetBench item ${index} answer_position`);
  return Object.freeze({
    id,
    instruction,
    spreadsheetPath,
    instructionType,
    answerPosition,
    answerSheet: optionalText(raw.answer_sheet, `SpreadsheetBench item ${index} answer_sheet`),
    dataPosition: optionalText(raw.data_position, `SpreadsheetBench item ${index} data_position`),
    exclude: optionalText(raw.exclude, `SpreadsheetBench item ${index} exclude`),
  });
}

/**
 * Bind a SkillOpt `spreadsheetbench` split pool to the materialized official
 * table (`dataset.json`, 400 rows). The table may carry rows from the sibling
 * splits because SkillOpt publishes a partition of the same pool; every pool
 * id must appear exactly once, duplicate table ids are refused and the bound
 * items always come back in pool order, so the digest depends only on the
 * split and its rows and not on the table order.
 */
export function bindSkillOptSpreadsheetBenchPayload(
  pool: SkillOptSplitPool,
  rawItems: unknown,
): SpreadsheetBenchPayload {
  if (pool.suite !== 'skillopt' || pool.dataset !== 'spreadsheetbench') {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'the SpreadsheetBench payload binder needs the SkillOpt spreadsheetbench split pool',
      { dataset: pool.dataset },
    );
  }
  if (!Array.isArray(rawItems)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'SpreadsheetBench rows must be an array',
      { split: pool.split },
    );
  }
  const rows = rawItems.map((row, index) => normalizeSpreadsheetBenchItem(row, index));
  const byId = new Map<string, SpreadsheetBenchItem>();
  for (const row of rows) {
    if (byId.has(row.id)) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.DUPLICATE,
        `SpreadsheetBench rows repeat id ${row.id}`,
        { id: row.id },
      );
    }
    byId.set(row.id, row);
  }
  const missing = pool.ids.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.COUNT,
      `SpreadsheetBench table is missing ${missing.length} SkillOpt ${pool.split} ids`,
      { missing: missing.slice(0, 16), split: pool.split },
    );
  }
  const items = Object.freeze(pool.ids.map((id) => byId.get(id)!));
  const excludedIds = Object.freeze(
    items.filter((item) => item.exclude !== null).map((item) => item.id),
  );
  return Object.freeze({
    schema: SPREADSHEETBENCH_PAYLOAD_SCHEMA,
    dataset: 'spreadsheetbench' as const,
    split: pool.split,
    count: items.length,
    tableCount: rows.length,
    ids: pool.ids,
    items,
    excludedIds,
    digest: digestOf({
      schema: SPREADSHEETBENCH_PAYLOAD_SCHEMA,
      dataset: 'spreadsheetbench',
      split: pool.split,
      items: items.map((item) => ({
        id: item.id,
        instruction: item.instruction,
        spreadsheetPath: item.spreadsheetPath,
        instructionType: item.instructionType,
        answerPosition: item.answerPosition,
        answerSheet: item.answerSheet,
        dataPosition: item.dataPosition,
        exclude: item.exclude,
      })),
    }),
  });
}
