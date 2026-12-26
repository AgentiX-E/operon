// SpreadsheetBench JSON-edit candidate arm (budgeted model arm).
//
// The deterministic batch arm (`spreadsheetbench-arm.ts`) grades workbooks that
// already exist. This module adds the model half over the same pinned Verified
// 400 release: ask a chat model to fill the answer cells through a closed JSON
// protocol (`{"cells":{"<sheet>!<A1>":<number|string|boolean|null>}}`, or
// `"<sheet>!<A1>:<A1>": [[...]]` for a rectangular range), apply the parsed
// edits to the parsed initial workbook view and grade the result with the
// same strict workbook grader (`spreadsheetbench-grade.ts`).
//
// The prompt shows the instruction, the instruction type, the answer position
// and the first rows of every sheet -- the worksheet evidence the official
// single-turn prompt exposes -- and never the golden workbook. Grading,
// statistics and budgets reuse the shared contract (`wilsonInterval`,
// `digestOf`, the competitor report conventions). A budget error stops the arm
// and leaves unattempted items in `notRun`; any other failure is recorded on
// that item so one transport or parse fault cannot silently drop it.
//
// Nothing here is imported by a product package.

import fs from 'node:fs';
import path from 'node:path';
import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  digestOf,
  isPlainObject,
  requireString,
} from './contract.js';
import { wilsonInterval } from './report.js';
import { COMPETITOR_DEFAULT_PRICE_CNY_PER_MILLION_TOKENS } from './runner.js';
import {
  SPREADSHEETBENCH_INSTRUCTION_TYPES,
} from './spreadsheetbench-payload.js';
import type { SpreadsheetBenchInstructionType, SpreadsheetBenchItem } from './spreadsheetbench-payload.js';
import { loadSpreadsheetBenchDataset } from './spreadsheetbench-arm.js';
import type { SpreadsheetBenchArmRate } from './spreadsheetbench-arm.js';
import { gradeSpreadsheetBenchWorkbook } from './spreadsheetbench-grade.js';
import type { SpreadsheetBenchGradeReason } from './spreadsheetbench-grade.js';
import { readXlsxWorkbook, XLSX_EMPTY_CELL } from './spreadsheetbench-workbook.js';
import type { XlsxCell, XlsxWorkbook } from './spreadsheetbench-workbook.js';

export const SPREADSHEETBENCH_CANDIDATES_SCHEMA = 'operon.competitor-suites.spreadsheetbench-candidates/v1';
export const SPREADSHEETBENCH_CANDIDATE_ARM_SCHEMA = 'operon.competitor-suites.spreadsheetbench-candidate-arm/v1';

export const SPREADSHEETBENCH_CANDIDATE_PREVIEW_DEFAULTS = Object.freeze({
  previewRows: 5,
  previewCharsPerSheet: 4000,
});

export const SPREADSHEETBENCH_CANDIDATE_TEXT_LIMIT = 4096;

/** Upper bound on the number of cell edits one reply may expand to. */
export const SPREADSHEETBENCH_CANDIDATE_EDIT_LIMIT = 10_000;

/** Arm-level and protocol-level failures reported before or around grading. */
export const SPREADSHEETBENCH_CANDIDATE_REASONS = Object.freeze({
  INVALID_JSON: 'invalid-json',
  INVALID_SHAPE: 'invalid-shape',
  INVALID_CELL: 'invalid-cell',
  UNKNOWN_SHEET: 'unknown-sheet',
  AMBIGUOUS_SHEET: 'ambiguous-sheet',
  REQUEST_ERROR: 'request-error',
  MISSING_GOLDEN_WORKBOOK: 'missing-golden-workbook',
  UNREADABLE_GOLDEN_WORKBOOK: 'unreadable-golden-workbook',
  MISSING_INITIAL_WORKBOOK: 'missing-initial-workbook',
  UNREADABLE_INITIAL_WORKBOOK: 'unreadable-initial-workbook',
} as const);

export type SpreadsheetBenchCandidateReason =
  (typeof SPREADSHEETBENCH_CANDIDATE_REASONS)[keyof typeof SPREADSHEETBENCH_CANDIDATE_REASONS];

export type SpreadsheetBenchCandidateOutcomeReason =
  | SpreadsheetBenchGradeReason
  | SpreadsheetBenchCandidateReason;

export type SpreadsheetBenchCellValue = number | string | boolean | null;

export interface SpreadsheetBenchCellEdit {
  /** `null` when the reply used a bare A1 key (resolved only against a single-sheet workbook). */
  readonly sheet: string | null;
  readonly cell: string;
  readonly value: SpreadsheetBenchCellValue;
}

export type SpreadsheetBenchEditsResult =
  | { readonly ok: true; readonly edits: readonly SpreadsheetBenchCellEdit[] }
  | {
    readonly ok: false;
    readonly reason: 'invalid-json' | 'invalid-shape' | 'invalid-cell';
    readonly detail: string;
  };

export type SpreadsheetBenchApplyResult =
  | { readonly ok: true; readonly workbook: XlsxWorkbook }
  | { readonly ok: false; readonly reason: 'unknown-sheet'; readonly sheet: string }
  | { readonly ok: false; readonly reason: 'ambiguous-sheet' };

export interface SpreadsheetBenchCandidateMessage {
  readonly role: 'system' | 'user';
  readonly content: string;
}

export interface SpreadsheetBenchCandidateChat {
  chat(messages: readonly SpreadsheetBenchCandidateMessage[]): Promise<unknown>;
}

export interface SpreadsheetBenchCandidateRecord {
  readonly id: string;
  readonly instructionType: SpreadsheetBenchInstructionType;
  /** True when the official row carries an `exclude` note. */
  readonly excluded: boolean;
  readonly passed: boolean;
  readonly reason: SpreadsheetBenchCandidateOutcomeReason | null;
  readonly cellsChecked: number;
  readonly editsApplied: number;
  readonly tokens: number;
  readonly costCny: number;
  readonly error: string | null;
  readonly gradeDigest: string | null;
}

export interface SpreadsheetBenchCandidateSummary {
  /** `null` when a budget error stopped the arm before the first graded item. */
  readonly totals: SpreadsheetBenchArmRate | null;
  readonly excludingFlagged: SpreadsheetBenchArmRate | null;
  readonly excludedTotal: number;
  readonly excludedPassed: number;
  readonly cellsChecked: number;
  readonly editsApplied: number;
  readonly totalTokens: number;
  readonly totalCostCny: number;
  readonly reasons: Readonly<Record<string, number>>;
  readonly byInstructionType: Readonly<Record<string, SpreadsheetBenchArmRate>>;
}

export interface SpreadsheetBenchCandidateArmConfig {
  readonly datasetSha256: string;
  readonly datasetItems: number;
  readonly limit: number | null;
  readonly selected: number;
  readonly previewRows: number;
  readonly previewCharsPerSheet: number;
  readonly pricePerMillionTokensCny: number;
}

export interface SpreadsheetBenchCandidateArmReport {
  readonly schema: typeof SPREADSHEETBENCH_CANDIDATE_ARM_SCHEMA;
  readonly status: 'completed' | 'budget-exhausted';
  readonly config: SpreadsheetBenchCandidateArmConfig;
  readonly notRun: number;
  readonly budgetError: string | null;
  readonly records: readonly SpreadsheetBenchCandidateRecord[];
  readonly summary: SpreadsheetBenchCandidateSummary;
  readonly digest: string;
}

export const SPREADSHEETBENCH_CANDIDATE_SYSTEM = Object.freeze(
  'You are a spreadsheet expert. You are given a spreadsheet manipulation question, '
  + 'the answer position and the first rows of every worksheet. '
  + 'Reply with exactly one JSON object and no other text: '
  + '{"cells":{"<sheet>!<A1>":<number|string|boolean|null>}}.',
);

// The HTTP budget error code raised by the shared chat client; duplicated here
// as a literal so benchmark tooling does not import a product package.
const CHAT_BUDGET_ERROR_CODE = 'E_APISKILL_BUDGET';
const FENCED_JSON = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/;
const CELL_REF = /^([A-Z]{1,3})([1-9][0-9]*)$/;
const CANDIDATE_CELL_REF = /^([A-Z]{1,3})([1-9][0-9]*)$/;
const CANDIDATE_RANGE_REF = /^([A-Z]{1,3}[1-9][0-9]*):([A-Z]{1,3}[1-9][0-9]*)$/;

function inputError(message: string, details: Record<string, unknown> = {}): never {
  throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, message, details);
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    inputError(`${label} must be a positive integer`, { label });
  }
  return value;
}

interface PreviewOptions {
  readonly previewRows: number;
  readonly previewCharsPerSheet: number;
}

function normalizePreviewOptions(raw: unknown): PreviewOptions {
  if (raw === undefined) return SPREADSHEETBENCH_CANDIDATE_PREVIEW_DEFAULTS;
  if (!isPlainObject(raw)) inputError('preview options must be an object');
  return Object.freeze({
    previewRows: raw.previewRows === undefined
      ? SPREADSHEETBENCH_CANDIDATE_PREVIEW_DEFAULTS.previewRows
      : positiveInteger(raw.previewRows, 'previewRows'),
    previewCharsPerSheet: raw.previewCharsPerSheet === undefined
      ? SPREADSHEETBENCH_CANDIDATE_PREVIEW_DEFAULTS.previewCharsPerSheet
      : positiveInteger(raw.previewCharsPerSheet, 'previewCharsPerSheet'),
  });
}

function columnLetters(index: number): string {
  let remaining = index;
  let letters = '';
  while (remaining > 0) {
    const offset = (remaining - 1) % 26;
    letters = String.fromCharCode(65 + offset) + letters;
    remaining = Math.floor((remaining - 1) / 26);
  }
  return letters;
}

function columnNumber(letters: string): number {
  let total = 0;
  for (const letter of letters) total = total * 26 + (letter.charCodeAt(0) - 64);
  return total;
}

function parseCellRef(ref: string): { readonly row: number; readonly column: number } | null {
  const match = CELL_REF.exec(ref);
  if (match === null) return null;
  return { row: Number(match[2]), column: columnNumber(match[1]!) };
}

function formatPreviewValue(cell: XlsxCell): string {
  switch (cell.kind) {
    case 'empty':
      return '';
    case 'number':
      return String(cell.value);
    case 'string':
      return cell.value.replace(/\s+/g, ' ').trim();
    case 'boolean':
      return cell.value ? 'TRUE' : 'FALSE';
    case 'date':
    case 'time':
      return String(cell.serial);
  }
}

/**
 * Render the first `previewRows` rows of every sheet as a TSV block (column
 * header from A, one numbered line per row). A sheet with no cells renders
 * `(empty)`; a block longer than `previewCharsPerSheet` is truncated with a
 * marker so the prompt stays bounded.
 */
export function previewXlsxWorkbook(workbook: XlsxWorkbook, rawOptions: unknown = undefined): string {
  const options = normalizePreviewOptions(rawOptions);
  const sections: string[] = [];
  for (const sheetName of workbook.sheetNames) {
    const cells = workbook.sheets.get(sheetName) ?? new Map<string, XlsxCell>();
    sections.push(renderSheetPreview(sheetName, cells, options));
  }
  return sections.join('\n\n');
}

function renderSheetPreview(
  sheetName: string,
  cells: ReadonlyMap<string, XlsxCell>,
  options: PreviewOptions,
): string {
  const rows = new Map<number, Map<number, string>>();
  let maxColumn = 0;
  for (const [ref, cell] of cells) {
    const parsed = parseCellRef(ref);
    if (parsed === null || parsed.row > options.previewRows) continue;
    let row = rows.get(parsed.row);
    if (row === undefined) {
      row = new Map<number, string>();
      rows.set(parsed.row, row);
    }
    row.set(parsed.column, formatPreviewValue(cell));
    if (parsed.column > maxColumn) maxColumn = parsed.column;
  }
  if (rows.size === 0) return `Sheet: ${sheetName}\n(empty)`;
  const header = ['', ...Array.from({ length: maxColumn }, (_, index) => columnLetters(index + 1))].join('\t');
  const lines = [`Sheet: ${sheetName}`, header];
  const ordered = [...rows.keys()].sort((left, right) => left - right);
  for (const rowNumber of ordered) {
    const row = rows.get(rowNumber)!;
    const values: string[] = [String(rowNumber)];
    for (let column = 1; column <= maxColumn; column += 1) values.push(row.get(column) ?? '');
    lines.push(values.join('\t'));
  }
  const text = lines.join('\n');
  if (text.length <= options.previewCharsPerSheet) return text;
  return `${text.slice(0, options.previewCharsPerSheet)}\n...[truncated]`;
}

/**
 * Build the two-message prompt for one SpreadsheetBench item. The answer
 * position is exposed exactly as the official single-turn prompt does; the
 * golden workbook is never shown.
 */
export function buildSpreadsheetBenchCandidateMessages(
  item: SpreadsheetBenchItem,
  workbook: XlsxWorkbook,
  rawOptions: unknown = undefined,
): readonly SpreadsheetBenchCandidateMessage[] {
  const preview = previewXlsxWorkbook(workbook, rawOptions);
  const lines = [
    'Solve the spreadsheet manipulation question below.',
    '',
    '### instruction',
    item.instruction,
    '',
    '### instruction_type',
    item.instructionType,
    '',
  ];
  if (item.answerSheet !== null) {
    lines.push('### answer_sheet', item.answerSheet, '');
  }
  lines.push(
    '### answer_position',
    item.answerPosition,
    '',
    '### spreadsheet_content',
    preview,
    '',
    '### output',
    'Reply with exactly one JSON object and no other text: {"cells":{"<sheet>!<A1>":<value>}}.',
    'A key is "<sheet>!<A1>" with one scalar value, or "<sheet>!<A1>:<A1>" whose value is a '
      + 'rectangular two-dimensional array anchored at the top-left of the range. '
      + 'A value is a number, a string, a boolean or null (null clears the cell). '
      + 'Write only the cells the question asks you to fill or modify, keep the JSON compact, '
      + 'and omit unchanged cells.',
  );
  return Object.freeze([
    Object.freeze({ role: 'system' as const, content: SPREADSHEETBENCH_CANDIDATE_SYSTEM }),
    Object.freeze({ role: 'user' as const, content: lines.join('\n') }),
  ]);
}

function isCandidateCellValue(value: unknown): value is SpreadsheetBenchCellValue {
  if (value === null) return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  return typeof value === 'string' && value.length <= SPREADSHEETBENCH_CANDIDATE_TEXT_LIMIT;
}

interface CellCoordinate {
  readonly row: number;
  readonly column: number;
}

type ParsedCandidateKey =
  | { readonly kind: 'cell'; readonly sheet: string | null; readonly cell: string }
  | {
    readonly kind: 'range';
    readonly sheet: string | null;
    readonly from: CellCoordinate;
    readonly to: CellCoordinate;
  };

function stripSheetQuotes(raw: string): string {
  return raw.replace(/^'+|'+$/g, '').trim();
}

function parseCandidateKey(key: string): ParsedCandidateKey | null {
  const bang = key.lastIndexOf('!');
  let sheet: string | null;
  let body: string;
  if (bang === -1) {
    sheet = null;
    body = key.trim();
  } else {
    const parsedSheet = stripSheetQuotes(key.slice(0, bang).trim());
    if (parsedSheet.length === 0) return null;
    sheet = parsedSheet;
    body = key.slice(bang + 1).trim();
  }
  const upper = body.toUpperCase();
  const range = CANDIDATE_RANGE_REF.exec(upper);
  if (range !== null) {
    return {
      kind: 'range',
      sheet,
      from: parseCellRef(range[1]!)!,
      to: parseCellRef(range[2]!)!,
    };
  }
  if (!CANDIDATE_CELL_REF.test(upper)) return null;
  return { kind: 'cell', sheet, cell: upper };
}

type RangeExpansion =
  | { readonly ok: true; readonly edits: readonly SpreadsheetBenchCellEdit[] }
  | { readonly ok: false; readonly detail: string };

/**
 * Expand a range key into cell edits. The key names the top-left anchor of
 * the range, and the value's own shape defines the written block from that
 * anchor: a scalar writes the anchor cell, a one-dimensional array writes a
 * column (for a single-column range) or a row, and a rectangular
 * two-dimensional array writes as many rows and columns as it carries.
 */
function expandRangeEdits(
  sheet: string | null,
  key: string,
  from: CellCoordinate,
  to: CellCoordinate,
  value: unknown,
): RangeExpansion {
  const top = Math.min(from.row, to.row);
  const left = Math.min(from.column, to.column);
  const rangeHeight = Math.abs(from.row - to.row) + 1;
  const rangeWidth = Math.abs(from.column - to.column) + 1;
  let rows: readonly (readonly unknown[])[];
  if (!Array.isArray(value)) {
    rows = [[value]];
  } else if (value.length === 0) {
    return { ok: false, detail: `range "${key}" value must not be empty` };
  } else if (value.every((entry) => !Array.isArray(entry))) {
    rows = rangeHeight > 1 && rangeWidth === 1
      ? value.map((entry) => [entry])
      : [value];
  } else {
    const candidateRows: unknown[][] = [];
    let expectedWidth = -1;
    for (let index = 0; index < value.length; index += 1) {
      const row: unknown = value[index];
      if (!Array.isArray(row)) {
        return { ok: false, detail: `range "${key}" row ${index + 1} must be an array` };
      }
      if (expectedWidth === -1) {
        expectedWidth = row.length;
        if (expectedWidth === 0) {
          return { ok: false, detail: `range "${key}" row 1 must not be empty` };
        }
      }
      if (row.length !== expectedWidth) {
        return {
          ok: false,
          detail: `range "${key}" row ${index + 1} expects ${expectedWidth} columns but got ${row.length}`,
        };
      }
      candidateRows.push(row);
    }
    rows = candidateRows;
  }
  const edits: SpreadsheetBenchCellEdit[] = [];
  for (let rowOffset = 0; rowOffset < rows.length; rowOffset += 1) {
    const row = rows[rowOffset]!;
    for (let columnOffset = 0; columnOffset < row.length; columnOffset += 1) {
      const cellValue: unknown = row[columnOffset];
      if (!isCandidateCellValue(cellValue)) {
        return {
          ok: false,
          detail: `range "${key}" cell ${columnLetters(left + columnOffset)}${top + rowOffset} `
            + 'value must be a number, string, boolean or null',
        };
      }
      edits.push(Object.freeze({
        sheet,
        cell: `${columnLetters(left + columnOffset)}${top + rowOffset}`,
        value: cellValue,
      }));
    }
  }
  return { ok: true, edits };
}

/**
 * Parse one model reply into a closed edit list. The reply is one JSON object
 * with a `cells` object; every key is `<sheet>!<A1>`, `<sheet>!<A1>:<A1>` or a
 * bare `<A1>` (single-sheet workbooks only). Single-quote noise around a sheet
 * name is stripped and the key is upper-cased. A scalar value must be a finite
 * number, a bounded string, a boolean or null; a range value may be a scalar,
 * a one-dimensional array or a rectangular two-dimensional array and is
 * anchored at the top-left of the range. Unknown top-level keys are ignored
 * and the expanded edit set is capped at the edit limit.
 */
export function parseSpreadsheetBenchCandidateEdits(content: unknown): SpreadsheetBenchEditsResult {
  if (typeof content !== 'string') {
    return { ok: false, reason: 'invalid-json', detail: 'reply content is not a string' };
  }
  const trimmed = content.replace(/^\uFEFF/, '').trim();
  let parsed: unknown;
  try {
    const fenced = FENCED_JSON.exec(trimmed);
    parsed = JSON.parse(fenced === null ? trimmed : fenced[1]!);
  } catch {
    return { ok: false, reason: 'invalid-json', detail: `reply is not valid JSON (${trimmed.length} chars)` };
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.cells)) {
    return { ok: false, reason: 'invalid-shape', detail: 'reply must be an object with a cells object' };
  }
  const edits: SpreadsheetBenchCellEdit[] = [];
  for (const [key, value] of Object.entries(parsed.cells)) {
    const candidate = parseCandidateKey(key);
    if (candidate === null) {
      return {
        ok: false,
        reason: 'invalid-cell',
        detail: `cell key "${key}" must be "<sheet>!<A1>", "<sheet>!<A1>:<A1>" or a bare "<A1>"`,
      };
    }
    if (candidate.kind === 'range') {
      const expanded = expandRangeEdits(candidate.sheet, key, candidate.from, candidate.to, value);
      if (!expanded.ok) return { ok: false, reason: 'invalid-cell', detail: expanded.detail };
      edits.push(...expanded.edits);
    } else {
      if (!isCandidateCellValue(value)) {
        return {
          ok: false,
          reason: 'invalid-cell',
          detail: `cell "${key}" value must be a number, string, boolean or null`,
        };
      }
      edits.push(Object.freeze({ sheet: candidate.sheet, cell: candidate.cell, value }));
    }
    if (edits.length > SPREADSHEETBENCH_CANDIDATE_EDIT_LIMIT) {
      return {
        ok: false,
        reason: 'invalid-cell',
        detail: `reply exceeds the ${SPREADSHEETBENCH_CANDIDATE_EDIT_LIMIT}-cell edit limit`,
      };
    }
  }
  return { ok: true, edits: Object.freeze(edits) };
}

function cellOfCandidateValue(value: SpreadsheetBenchCellValue): XlsxCell {
  if (value === null) return XLSX_EMPTY_CELL;
  if (typeof value === 'number') return Object.freeze({ kind: 'number' as const, value });
  if (typeof value === 'boolean') return Object.freeze({ kind: 'boolean' as const, value });
  return Object.freeze({ kind: 'string' as const, value });
}

function resolveCandidateSheet(workbook: XlsxWorkbook, sheet: string | null): string | null {
  if (sheet === null) return workbook.sheetNames.length === 1 ? workbook.sheetNames[0]! : null;
  if (workbook.sheetNames.includes(sheet)) return sheet;
  const lowered = sheet.toLowerCase();
  const matches = workbook.sheetNames.filter((name) => name.toLowerCase() === lowered);
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Apply parsed edits to a copy of the workbook view. The input workbook and
 * its cell maps are never mutated; a sheet name is matched exactly first and
 * then case-insensitively when that match is unique; a bare cell key resolves
 * only against a single-sheet workbook. Any unresolved sheet refuses the
 * whole application.
 */
export function applySpreadsheetBenchCandidateEdits(
  workbook: XlsxWorkbook,
  edits: readonly SpreadsheetBenchCellEdit[],
): SpreadsheetBenchApplyResult {
  const sheets = new Map<string, Map<string, XlsxCell>>();
  for (const sheetName of workbook.sheetNames) {
    sheets.set(sheetName, new Map(workbook.sheets.get(sheetName) ?? []));
  }
  for (const edit of edits) {
    const sheetName = resolveCandidateSheet(workbook, edit.sheet);
    if (sheetName === null) {
      return edit.sheet === null
        ? { ok: false, reason: 'ambiguous-sheet' }
        : { ok: false, reason: 'unknown-sheet', sheet: edit.sheet };
    }
    sheets.get(sheetName)!.set(edit.cell, cellOfCandidateValue(edit.value));
  }
  return {
    ok: true,
    workbook: Object.freeze({
      sheetNames: Object.freeze([...workbook.sheetNames]),
      sheets,
    }),
  };
}

function pickWorkbookPath(itemDir: string, suffix: string, fallback: string): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(itemDir).sort();
  } catch {
    return null;
  }
  const matched = names.find((name) => name.endsWith(suffix));
  if (matched !== undefined) return path.join(itemDir, matched);
  const fallbackPath = path.join(itemDir, fallback);
  return fs.existsSync(fallbackPath) ? fallbackPath : null;
}

function loadWorkbookFile(filePath: string): XlsxWorkbook | null {
  try {
    return readXlsxWorkbook(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

function isBudgetError(error: unknown): error is Error {
  return error instanceof Error
    && 'code' in error
    && (error as { code?: unknown }).code === CHAT_BUDGET_ERROR_CODE;
}

function tokenCountOf(reply: unknown): number {
  if (!isPlainObject(reply) || !isPlainObject(reply.usage)) return 0;
  const total = reply.usage.totalTokens;
  return typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : 0;
}

function candidateRecord(
  item: SpreadsheetBenchItem,
  reason: SpreadsheetBenchCandidateOutcomeReason,
  error: string | null,
  tokens: number,
  costCny: number,
): SpreadsheetBenchCandidateRecord {
  return Object.freeze({
    id: item.id,
    instructionType: item.instructionType,
    excluded: item.exclude !== null,
    passed: false,
    reason,
    cellsChecked: 0,
    editsApplied: 0,
    tokens,
    costCny,
    error,
    gradeDigest: null,
  });
}

function rateOf(records: readonly SpreadsheetBenchCandidateRecord[]): SpreadsheetBenchArmRate {
  const total = records.length;
  const passed = records.filter((record) => record.passed).length;
  const interval = wilsonInterval(passed, total);
  return Object.freeze({
    total,
    passed,
    passRate: passed / total,
    wilsonLower: interval.lower,
    wilsonUpper: interval.upper,
  });
}

function buildCandidateSummary(
  records: readonly SpreadsheetBenchCandidateRecord[],
): SpreadsheetBenchCandidateSummary {
  const flagged = records.filter((record) => record.excluded);
  const unflagged = records.filter((record) => !record.excluded);
  const reasons = new Map<string, number>();
  const byType = new Map<SpreadsheetBenchInstructionType, SpreadsheetBenchCandidateRecord[]>();
  let cellsChecked = 0;
  let editsApplied = 0;
  let totalTokens = 0;
  let totalCostCny = 0;
  for (const record of records) {
    cellsChecked += record.cellsChecked;
    editsApplied += record.editsApplied;
    totalTokens += record.tokens;
    totalCostCny += record.costCny;
    if (record.reason !== null) reasons.set(record.reason, (reasons.get(record.reason) ?? 0) + 1);
    const group = byType.get(record.instructionType);
    if (group === undefined) byType.set(record.instructionType, [record]);
    else group.push(record);
  }
  const sortedReasons: Record<string, number> = {};
  for (const key of [...reasons.keys()].sort()) sortedReasons[key] = reasons.get(key)!;
  const instructionTypes: Record<string, SpreadsheetBenchArmRate> = {};
  for (const type of SPREADSHEETBENCH_INSTRUCTION_TYPES) {
    const group = byType.get(type);
    if (group !== undefined) instructionTypes[type] = rateOf(group);
  }
  return Object.freeze({
    totals: records.length === 0 ? null : rateOf(records),
    excludingFlagged: unflagged.length === 0 ? null : rateOf(unflagged),
    excludedTotal: flagged.length,
    excludedPassed: flagged.filter((record) => record.passed).length,
    cellsChecked,
    editsApplied,
    totalTokens,
    totalCostCny,
    reasons: Object.freeze(sortedReasons),
    byInstructionType: Object.freeze(instructionTypes),
  });
}

/**
 * Run the JSON-edit candidate arm over the pinned Verified 400 release.
 *
 * Every selected item costs at most one chat request; a budget error stops the
 * arm (`status: 'budget-exhausted'`, unattempted items counted in `notRun`)
 * and any other error becomes a record on that item. The returned report is
 * frozen and deterministic apart from the model replies themselves.
 */
export async function runSpreadsheetBenchCandidateArm(rawOptions: unknown): Promise<SpreadsheetBenchCandidateArmReport> {
  if (!isPlainObject(rawOptions)) inputError('candidate arm options must be an object');
  const datasetRoot = requireString(rawOptions.datasetRoot, 'datasetRoot');
  const chatRaw = rawOptions.chat;
  if (!isPlainObject(chatRaw) || typeof chatRaw.chat !== 'function') {
    inputError('chat must expose a chat(messages) function');
  }
  const chat = chatRaw as unknown as SpreadsheetBenchCandidateChat;
  const rawLimit = rawOptions.limit;
  let limit: number | null;
  if (rawLimit === undefined || rawLimit === null) {
    limit = null;
  } else if (typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit >= 1) {
    limit = rawLimit;
  } else {
    inputError('limit must be a positive integer or null', { limit: rawLimit });
  }
  const rawPrice = rawOptions.pricePerMillionTokensCny;
  const price = rawPrice === undefined ? COMPETITOR_DEFAULT_PRICE_CNY_PER_MILLION_TOKENS : rawPrice;
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) {
    inputError('pricePerMillionTokensCny must be a non-negative finite number');
  }
  const previewOptions = normalizePreviewOptions(rawOptions);
  const dataset = loadSpreadsheetBenchDataset(datasetRoot);
  const selected = limit === null ? dataset.items : dataset.items.slice(0, limit);
  if (selected.length === 0) inputError('the SpreadsheetBench selection is empty');
  const records: SpreadsheetBenchCandidateRecord[] = [];
  let budgetError: string | null = null;
  for (const item of selected) {
    const itemDir = path.join(datasetRoot, item.spreadsheetPath);
    const goldenPath = pickWorkbookPath(itemDir, '_golden.xlsx', 'golden.xlsx');
    if (goldenPath === null) {
      records.push(candidateRecord(item, SPREADSHEETBENCH_CANDIDATE_REASONS.MISSING_GOLDEN_WORKBOOK, null, 0, 0));
      continue;
    }
    const golden = loadWorkbookFile(goldenPath);
    if (golden === null) {
      records.push(candidateRecord(item, SPREADSHEETBENCH_CANDIDATE_REASONS.UNREADABLE_GOLDEN_WORKBOOK, null, 0, 0));
      continue;
    }
    const initialPath = pickWorkbookPath(itemDir, '_init.xlsx', 'initial.xlsx');
    if (initialPath === null) {
      records.push(candidateRecord(item, SPREADSHEETBENCH_CANDIDATE_REASONS.MISSING_INITIAL_WORKBOOK, null, 0, 0));
      continue;
    }
    const initial = loadWorkbookFile(initialPath);
    if (initial === null) {
      records.push(candidateRecord(item, SPREADSHEETBENCH_CANDIDATE_REASONS.UNREADABLE_INITIAL_WORKBOOK, null, 0, 0));
      continue;
    }
    const messages = buildSpreadsheetBenchCandidateMessages(item, initial, previewOptions);
    let reply: unknown;
    try {
      reply = await chat.chat(messages);
    } catch (error) {
      if (isBudgetError(error)) {
        budgetError = error.message;
        break;
      }
      records.push(candidateRecord(
        item,
        SPREADSHEETBENCH_CANDIDATE_REASONS.REQUEST_ERROR,
        error instanceof Error ? error.message : String(error),
        0,
        0,
      ));
      continue;
    }
    const tokens = tokenCountOf(reply);
    const costCny = (tokens * price) / 1_000_000;
    const content = isPlainObject(reply) && typeof reply.content === 'string' ? reply.content : null;
    const parsed = parseSpreadsheetBenchCandidateEdits(content);
    if (!parsed.ok) {
      records.push(candidateRecord(item, parsed.reason, parsed.detail, tokens, costCny));
      continue;
    }
    const applied = applySpreadsheetBenchCandidateEdits(initial, parsed.edits);
    if (!applied.ok) {
      records.push(candidateRecord(
        item,
        applied.reason === 'ambiguous-sheet'
          ? SPREADSHEETBENCH_CANDIDATE_REASONS.AMBIGUOUS_SHEET
          : SPREADSHEETBENCH_CANDIDATE_REASONS.UNKNOWN_SHEET,
        applied.reason === 'ambiguous-sheet'
          ? 'a bare cell key needs a single-sheet workbook'
          : `sheet "${applied.sheet}" is not in the workbook`,
        tokens,
        costCny,
      ));
      continue;
    }
    const grade = gradeSpreadsheetBenchWorkbook({
      id: item.id,
      answerPosition: item.answerPosition,
      golden,
      candidate: applied.workbook,
    });
    records.push(Object.freeze({
      id: item.id,
      instructionType: item.instructionType,
      excluded: item.exclude !== null,
      passed: grade.passed,
      reason: grade.reason,
      cellsChecked: grade.cellsChecked,
      editsApplied: parsed.edits.length,
      tokens,
      costCny,
      error: null,
      gradeDigest: grade.digest,
    }));
  }
  const config: SpreadsheetBenchCandidateArmConfig = Object.freeze({
    datasetSha256: dataset.sha256,
    datasetItems: dataset.items.length,
    limit,
    selected: selected.length,
    previewRows: previewOptions.previewRows,
    previewCharsPerSheet: previewOptions.previewCharsPerSheet,
    pricePerMillionTokensCny: price,
  });
  const frozenRecords = Object.freeze(records);
  const summary = buildCandidateSummary(frozenRecords);
  const digest = digestOf({ schema: SPREADSHEETBENCH_CANDIDATE_ARM_SCHEMA, config, records: frozenRecords });
  return Object.freeze({
    schema: SPREADSHEETBENCH_CANDIDATE_ARM_SCHEMA,
    status: budgetError === null ? 'completed' as const : 'budget-exhausted' as const,
    config,
    notRun: selected.length - frozenRecords.length,
    budgetError,
    records: frozenRecords,
    summary,
    digest,
  });
}
