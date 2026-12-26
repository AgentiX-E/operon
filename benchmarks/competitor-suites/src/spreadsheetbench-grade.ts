// SpreadsheetBench workbook-level grader (deterministic, zero LLM calls).
//
// Reproduces the official evaluation semantics of
// `RUCKBReasoning/SpreadsheetBench` `evaluation/evaluation.py`:
//   * `answer_position` is split on commas; each part may carry a
//     `sheet!range` prefix (surrounding single quotes are stripped) and a
//     part without a sheet is graded against the workbook's first sheet;
//   * every cell in the range is compared after `transform_value`:
//       - numbers are rounded to two decimals (banker's rounding);
//       - numeric strings are parsed and rounded the same way;
//       - date-formatted numbers become `round(excel_serial, 0)`;
//       - time-only cells become `str(time)[:-3]` (second precision dropped);
//       - booleans become 1 / 0 (Python `isinstance(True, int)`);
//       - `""` and a missing cell compare equal, otherwise types must match;
//   * the item passes only when every cell of every range matches; one item is
//     one test case in the Verified 400 release, so soft == hard == passed.
//
// Deliberate, documented deviation: the upstream parser silently passes a
// reversed range (start after end) because it expands to zero cells, and
// crashes on whole-column ranges (`A:G`). This grader refuses both as an
// explicit `invalid-range` failure instead of turning either into a pass.
//
// Nothing here is imported by a product package.

import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  digestOf,
} from './contract.js';
import { XLSX_EMPTY_CELL } from './spreadsheetbench-workbook.js';
import type { XlsxCell, XlsxWorkbook } from './spreadsheetbench-workbook.js';

export const SPREADSHEETBENCH_GRADE_SCHEMA = 'operon.competitor-suites.spreadsheetbench-grade/v1';

export const SPREADSHEETBENCH_GRADER_SOURCE = Object.freeze({
  repository: 'RUCKBReasoning/SpreadsheetBench',
  path: 'evaluation/evaluation.py',
  epoch: '1899-12-30',
  valueDigits: 2,
  softRestriction: 'passed test cases / total test cases',
  hardRestriction: '1 when every test case passes',
});

export const SPREADSHEETBENCH_MAX_RANGE_CELLS = 1_000_000;

export const SPREADSHEETBENCH_GRADE_REASONS = Object.freeze({
  INVALID_POSITION: 'invalid-answer-position',
  INVALID_RANGE: 'invalid-range',
  RANGE_TOO_LARGE: 'range-too-large',
  MISSING_GOLDEN_SHEET: 'missing-golden-sheet',
  MISSING_CANDIDATE_SHEET: 'missing-candidate-sheet',
  VALUE_MISMATCH: 'value-mismatch',
} as const);

export type SpreadsheetBenchGradeReason =
  (typeof SPREADSHEETBENCH_GRADE_REASONS)[keyof typeof SPREADSHEETBENCH_GRADE_REASONS];

/** A cell value after the official `transform_value` normalization. */
export type SpreadsheetBenchGradedValue = string | number | null;

export interface SpreadsheetBenchAnswerPart {
  readonly sheet: string | null;
  readonly cellRange: string;
}

export interface SpreadsheetBenchCellMismatch {
  readonly sheet: string;
  readonly cell: string;
  readonly expected: SpreadsheetBenchGradedValue;
  readonly actual: SpreadsheetBenchGradedValue;
}

export interface SpreadsheetBenchCaseGrade {
  readonly schema: typeof SPREADSHEETBENCH_GRADE_SCHEMA;
  readonly id: string;
  readonly passed: boolean;
  readonly softRestriction: 0 | 1;
  readonly hardRestriction: 0 | 1;
  readonly cellsChecked: number;
  readonly mismatch: SpreadsheetBenchCellMismatch | null;
  readonly reason: SpreadsheetBenchGradeReason | null;
  readonly digest: string;
}

export interface SpreadsheetBenchGradeInput {
  readonly id: string;
  readonly answerPosition: string;
  readonly golden: XlsxWorkbook;
  readonly candidate: XlsxWorkbook;
}

/**
 * Round a finite double to `digits` decimals exactly the way Python's
 * `round(float, ndigits)` does: round-half-even over the exact binary value.
 * The mantissa is decomposed to an integer times a power of two so no decimal
 * string conversion can introduce a second rounding.
 */
export function roundHalfEven(value: number, digits: number): number {
  if (!Number.isFinite(value)) return value;
  if (value === 0) return value;
  const negative = value < 0;
  const abs = Math.abs(value);
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, abs);
  const high = view.getUint32(0);
  const low = view.getUint32(4);
  const exponentBits = (high >>> 20) & 0x7ff;
  let mantissa = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
  let exponent: number;
  if (exponentBits === 0) {
    exponent = -1074;
  } else {
    mantissa |= 1n << 52n;
    exponent = exponentBits - 1075;
  }
  const scale = 10n ** BigInt(digits);
  const numerator = mantissa * scale;
  let quotient: bigint;
  if (exponent >= 0) {
    quotient = numerator << BigInt(exponent);
  } else {
    const denominator = 1n << BigInt(-exponent);
    quotient = numerator / denominator;
    const remainder = numerator % denominator;
    const twice = remainder * 2n;
    if (twice > denominator || (twice === denominator && (quotient & 1n) === 1n)) {
      quotient += 1n;
    }
  }
  const rounded = Number(quotient) / 10 ** digits;
  return negative ? -rounded : rounded;
}

/**
 * Python `float(text)` parsing: surrounding whitespace, signed infinities,
 * NaN and underscore digit separators are accepted; everything else fails.
 */
export function parsePythonFloat(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  if (!/^[+-]?(?:(?:inf(?:inity)?|nan)|(?:(?:\d(?:_?\d)*)(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?)$/i.test(trimmed)) {
    return null;
  }
  const cleaned = trimmed.replace(/_/g, '');
  const lower = cleaned.toLowerCase();
  if (lower.endsWith('nan')) return Number.NaN;
  if (lower.endsWith('infinity')) return lower.startsWith('-') ? -Infinity : Infinity;
  if (lower.endsWith('inf')) return lower.startsWith('-') ? -Infinity : Infinity;
  return Number(cleaned);
}

/**
 * openpyxl's 1900 epoch adjustment: date serials in (0, 60) are shifted by one
 * day before the round-trip through `datetime_to_float`.
 */
export function excelDateSerial(serial: number): number {
  return serial > 0 && serial < 60 ? serial + 1 : serial;
}

/**
 * `str(datetime.time)[:-3]` for a time-only cell: derive milliseconds the way
 * openpyxl's `from_excel` does (round to the nearest millisecond), render
 * `HH:MM:SS` or `HH:MM:SS.ffffff`, then drop the trailing three characters.
 */
export function excelTimeString(serial: number): string {
  const fraction = serial - Math.floor(serial);
  const milliseconds = roundHalfEven(fraction * 86_400_000, 0) % 86_400_000;
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const micros = (milliseconds % 1000) * 1000;
  const pad = (n: number): string => String(n).padStart(2, '0');
  const base = `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  const text = micros === 0 ? base : `${base}.${String(micros).padStart(6, '0')}`;
  return text.slice(0, -3);
}

/** The official `transform_value` applied to one parsed spreadsheet cell. */
export function transformSpreadsheetBenchCell(cell: XlsxCell): SpreadsheetBenchGradedValue {
  switch (cell.kind) {
    case 'empty':
      return null;
    case 'number':
      return roundHalfEven(cell.value, 2);
    case 'date':
      return roundHalfEven(excelDateSerial(cell.serial), 0);
    case 'time':
      return excelTimeString(cell.serial);
    case 'boolean':
      return cell.value ? 1 : 0;
    case 'string': {
      const parsed = parsePythonFloat(cell.value);
      return parsed === null ? cell.value : roundHalfEven(parsed, 2);
    }
  }
}

/** The official `compare_cell_value` over two transformed cell values. */
export function compareSpreadsheetBenchCellValues(
  expected: SpreadsheetBenchGradedValue,
  actual: SpreadsheetBenchGradedValue,
): boolean {
  if (expected === null && actual === null) return true;
  if (expected === '' && actual === null) return true;
  if (expected === null && actual === '') return true;
  if (typeof expected !== typeof actual) return false;
  return expected === actual;
}

function rangeError(reason: SpreadsheetBenchGradeReason, message: string): never {
  throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, message, { reason });
}

/**
 * Split `answer_position` into sheet/range parts following the official
 * `answer_position.split(',')` loop; a range without a sheet keeps `null` and
 * is resolved against the workbook's first sheet at grading time.
 */
export function parseSpreadsheetBenchAnswerPosition(
  answerPosition: string,
): readonly SpreadsheetBenchAnswerPart[] {
  if (answerPosition.trim().length === 0) {
    rangeError(SPREADSHEETBENCH_GRADE_REASONS.INVALID_POSITION, 'answer_position must not be blank');
  }
  const parts: SpreadsheetBenchAnswerPart[] = [];
  for (const rawPart of answerPosition.split(',')) {
    let sheet: string | null = null;
    let cellRange = rawPart;
    if (rawPart.includes('!')) {
      const pieces = rawPart.split('!');
      if (pieces.length !== 2) {
        rangeError(
          SPREADSHEETBENCH_GRADE_REASONS.INVALID_POSITION,
          `answer_position part ${rawPart} must contain at most one sheet separator`,
        );
      }
      sheet = pieces[0]!.replace(/^'+|'+$/g, '');
      if (sheet.length === 0) {
        rangeError(
          SPREADSHEETBENCH_GRADE_REASONS.INVALID_POSITION,
          `answer_position part ${rawPart} names an empty sheet`,
        );
      }
      cellRange = pieces[1]!;
    }
    parts.push(Object.freeze({ sheet, cellRange: cellRange.replace(/^'+|'+$/g, '') }));
  }
  return Object.freeze(parts);
}

function columnNumber(name: string): number {
  let total = 0;
  for (const char of name.toUpperCase()) {
    total = total * 26 + (char.charCodeAt(0) - 64);
  }
  return total;
}

function columnName(index: number): string {
  let n = index;
  let name = '';
  while (n > 0) {
    const remainder = (n - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

/**
 * Expand one A1 cell range into its cell references in column-major order
 * (the order the official `generate_cell_names` walks). Whole-column and
 * reversed ranges are refused explicitly instead of passing with zero cells.
 */
export function expandSpreadsheetBenchRange(cellRange: string): readonly string[] {
  if (!cellRange.includes(':')) {
    if (!/^[A-Za-z]+[0-9]+$/.test(cellRange)) {
      rangeError(SPREADSHEETBENCH_GRADE_REASONS.INVALID_RANGE, `cell range ${cellRange} is not an A1 reference`);
    }
    return Object.freeze([cellRange.toUpperCase()]);
  }
  const match = /^([A-Za-z]+)([0-9]+):([A-Za-z]+)([0-9]+)$/.exec(cellRange);
  if (match === null) {
    rangeError(SPREADSHEETBENCH_GRADE_REASONS.INVALID_RANGE, `cell range ${cellRange} is not an A1:B2 range`);
  }
  const startColumn = columnNumber(match[1]!);
  const startRow = Number(match[2]);
  const endColumn = columnNumber(match[3]!);
  const endRow = Number(match[4]);
  if (startRow < 1 || endRow < 1) {
    rangeError(SPREADSHEETBENCH_GRADE_REASONS.INVALID_RANGE, `cell range ${cellRange} has a row below 1`);
  }
  if (startColumn > endColumn || startRow > endRow) {
    rangeError(SPREADSHEETBENCH_GRADE_REASONS.INVALID_RANGE, `cell range ${cellRange} is reversed`);
  }
  const cells = (endColumn - startColumn + 1) * (endRow - startRow + 1);
  if (cells > SPREADSHEETBENCH_MAX_RANGE_CELLS) {
    rangeError(SPREADSHEETBENCH_GRADE_REASONS.RANGE_TOO_LARGE, `cell range ${cellRange} expands to ${cells} cells`);
  }
  const refs: string[] = [];
  for (let column = startColumn; column <= endColumn; column += 1) {
    const letters = columnName(column);
    for (let row = startRow; row <= endRow; row += 1) {
      refs.push(`${letters}${row}`);
    }
  }
  return Object.freeze(refs);
}

// Only the two range parsers throw here, and both tag `details.reason` with a
// grade reason, so the catch sites read that tag without re-classifying.
function failureReason(error: unknown): SpreadsheetBenchGradeReason {
  return (error as CompetitorSuiteError).details.reason as SpreadsheetBenchGradeReason;
}

function buildGrade(
  id: string,
  passed: boolean,
  cellsChecked: number,
  mismatch: SpreadsheetBenchCellMismatch | null,
  reason: SpreadsheetBenchGradeReason | null,
): SpreadsheetBenchCaseGrade {
  const core: Omit<SpreadsheetBenchCaseGrade, 'digest'> = {
    schema: SPREADSHEETBENCH_GRADE_SCHEMA,
    id,
    passed,
    softRestriction: (passed ? 1 : 0) as 0 | 1,
    hardRestriction: (passed ? 1 : 0) as 0 | 1,
    cellsChecked,
    mismatch,
    reason,
  };
  return Object.freeze({ ...core, digest: digestOf(core) });
}

/**
 * Grade one candidate workbook against its golden workbook over the item's
 * `answer_position`. Every range is checked in order, the first mismatched
 * cell is returned for inspection, and any structural gap fails closed with a
 * named reason instead of a silent zero.
 */
export function gradeSpreadsheetBenchWorkbook(input: SpreadsheetBenchGradeInput): SpreadsheetBenchCaseGrade {
  let parts: readonly SpreadsheetBenchAnswerPart[];
  try {
    parts = parseSpreadsheetBenchAnswerPosition(input.answerPosition);
  } catch (error) {
    return buildGrade(input.id, false, 0, null, failureReason(error));
  }
  let cellsChecked = 0;
  const firstGoldenSheet = input.golden.sheetNames[0];
  for (const part of parts) {
    const sheetName = part.sheet ?? firstGoldenSheet;
    if (sheetName === undefined) {
      return buildGrade(input.id, false, cellsChecked, null, SPREADSHEETBENCH_GRADE_REASONS.MISSING_GOLDEN_SHEET);
    }
    const goldenSheet = input.golden.sheets.get(sheetName);
    if (goldenSheet === undefined) {
      return buildGrade(input.id, false, cellsChecked, null, SPREADSHEETBENCH_GRADE_REASONS.MISSING_GOLDEN_SHEET);
    }
    const candidateSheet = input.candidate.sheets.get(sheetName);
    if (candidateSheet === undefined) {
      return buildGrade(input.id, false, cellsChecked, null, SPREADSHEETBENCH_GRADE_REASONS.MISSING_CANDIDATE_SHEET);
    }
    let refs: readonly string[];
    try {
      refs = expandSpreadsheetBenchRange(part.cellRange);
    } catch (error) {
      return buildGrade(input.id, false, cellsChecked, null, failureReason(error));
    }
    for (const ref of refs) {
      const expected = transformSpreadsheetBenchCell(goldenSheet.get(ref) ?? XLSX_EMPTY_CELL);
      const actual = transformSpreadsheetBenchCell(candidateSheet.get(ref) ?? XLSX_EMPTY_CELL);
      cellsChecked += 1;
      if (!compareSpreadsheetBenchCellValues(expected, actual)) {
        const mismatch = Object.freeze({ sheet: sheetName, cell: ref, expected, actual });
        return buildGrade(input.id, false, cellsChecked, mismatch, SPREADSHEETBENCH_GRADE_REASONS.VALUE_MISMATCH);
      }
    }
  }
  return buildGrade(input.id, true, cellsChecked, null, null);
}
