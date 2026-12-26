import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SPREADSHEETBENCH_GRADE_REASONS, SPREADSHEETBENCH_GRADE_SCHEMA, SPREADSHEETBENCH_GRADER_SOURCE,
  SPREADSHEETBENCH_MAX_RANGE_CELLS, compareSpreadsheetBenchCellValues, excelDateSerial, excelTimeString,
  expandSpreadsheetBenchRange, gradeSpreadsheetBenchWorkbook, parsePythonFloat,
  parseSpreadsheetBenchAnswerPosition, readXlsxWorkbook, roundHalfEven,
  transformSpreadsheetBenchCell,
} from '../dist/index.js';
import type { XlsxWorkbook } from '../dist/index.js';
import { buildWorkbook } from './xlsx-fixture.ts';

const codeOf = (error: unknown): string | null =>
  error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : null;

const rejection = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
};

interface SheetInput {
  readonly name: string;
  readonly cells: string;
}

function workbookOf(sheets: readonly SheetInput[]): XlsxWorkbook {
  return readXlsxWorkbook(buildWorkbook({ sheets: [...sheets], sharedStrings: null, xfIds: null }));
}

function styledWorkbookOf(
  sheets: readonly SheetInput[],
  xfIds: readonly number[],
  numFmts: Readonly<Record<number, string>> = {},
): XlsxWorkbook {
  return readXlsxWorkbook(buildWorkbook({
    sheets: [...sheets],
    sharedStrings: null,
    xfIds: [...xfIds],
    numFmts,
  }));
}

test('roundHalfEven reproduces Python banker rounding over exact doubles', () => {
  assert.equal(roundHalfEven(2.675, 2), 2.67);
  assert.equal(roundHalfEven(1.005, 2), 1);
  assert.equal(roundHalfEven(0.125, 2), 0.12);
  assert.equal(roundHalfEven(0.135, 2), 0.14);
  assert.equal(roundHalfEven(-0.125, 2), -0.12);
  assert.equal(roundHalfEven(12.345, 2), 12.35);
  assert.equal(roundHalfEven(45000.5, 0), 45000);
  assert.equal(roundHalfEven(45001.5, 0), 45002);
  assert.equal(roundHalfEven(1e20, 2), 1e20);
  assert.equal(roundHalfEven(1e-10, 2), 0);
  assert.equal(roundHalfEven(5e-324, 2), 0);
  assert.equal(roundHalfEven(Number.POSITIVE_INFINITY, 2), Number.POSITIVE_INFINITY);
  assert.equal(roundHalfEven(Number.NEGATIVE_INFINITY, 2), Number.NEGATIVE_INFINITY);
  assert.equal(Number.isNaN(roundHalfEven(Number.NaN, 2)), true);
  assert.equal(Object.is(roundHalfEven(0, 2), 0), true);
  assert.equal(roundHalfEven(7.005, 2), 7.0);
});

test('parsePythonFloat mirrors Python float() literal grammar', () => {
  assert.equal(parsePythonFloat('1'), 1);
  assert.equal(parsePythonFloat('1.5'), 1.5);
  assert.equal(parsePythonFloat(' 2 '), 2);
  assert.equal(parsePythonFloat('1_000'), 1000);
  assert.equal(parsePythonFloat('.5'), 0.5);
  assert.equal(parsePythonFloat('5.'), 5);
  assert.equal(parsePythonFloat('1e3'), 1000);
  assert.equal(parsePythonFloat('1e+3'), 1000);
  assert.equal(parsePythonFloat('-0.0'), -0);
  assert.equal(parsePythonFloat('inf'), Number.POSITIVE_INFINITY);
  assert.equal(parsePythonFloat('-inf'), Number.NEGATIVE_INFINITY);
  assert.equal(parsePythonFloat('Infinity'), Number.POSITIVE_INFINITY);
  assert.equal(parsePythonFloat('-Infinity'), Number.NEGATIVE_INFINITY);
  assert.equal(Number.isNaN(parsePythonFloat('+nan')), true);
  assert.equal(Number.isNaN(parsePythonFloat('NaN')), true);
  assert.equal(parsePythonFloat('abc'), null);
  assert.equal(parsePythonFloat(''), null);
  assert.equal(parsePythonFloat('   '), null);
  assert.equal(parsePythonFloat('1.2.3'), null);
  assert.equal(parsePythonFloat('1e'), null);
  assert.equal(parsePythonFloat('_1'), null);
  assert.equal(parsePythonFloat('1__0'), null);
  assert.equal(parsePythonFloat('.'), null);
});

test('excelDateSerial keeps the 1900 epoch shift for the first two months', () => {
  assert.equal(excelDateSerial(0), 0);
  assert.equal(excelDateSerial(1), 2);
  assert.equal(excelDateSerial(59), 60);
  assert.equal(excelDateSerial(60), 60);
  assert.equal(excelDateSerial(61), 61);
  assert.equal(excelDateSerial(45000), 45000);
});

test('excelTimeString drops the trailing three characters of str(time)', () => {
  assert.equal(excelTimeString(0.5), '12:00');
  assert.equal(excelTimeString(0.75), '18:00');
  assert.equal(excelTimeString((12 * 3600 + 30 * 60 + 45) / 86400), '12:30');
  assert.equal(excelTimeString((12 * 3600 + 30 * 60 + 45.123) / 86400), '12:30:45.123');
  assert.equal(excelTimeString(1.5), '12:00');
  assert.equal(excelTimeString(1e-9), '00:00');
});

test('transformSpreadsheetBenchCell applies the official value transformation', () => {
  assert.equal(transformSpreadsheetBenchCell({ kind: 'empty' }), null);
  assert.equal(transformSpreadsheetBenchCell({ kind: 'number', value: 1.005 }), 1);
  assert.equal(transformSpreadsheetBenchCell({ kind: 'date', serial: 59 }), 60);
  assert.equal(transformSpreadsheetBenchCell({ kind: 'date', serial: 45000.5 }), 45000);
  assert.equal(transformSpreadsheetBenchCell({ kind: 'time', serial: 0.5 }), '12:00');
  assert.equal(transformSpreadsheetBenchCell({ kind: 'boolean', value: true }), 1);
  assert.equal(transformSpreadsheetBenchCell({ kind: 'boolean', value: false }), 0);
  assert.equal(transformSpreadsheetBenchCell({ kind: 'string', value: '12.345' }), 12.35);
  assert.equal(transformSpreadsheetBenchCell({ kind: 'string', value: 'abc' }), 'abc');
  assert.equal(transformSpreadsheetBenchCell({ kind: 'string', value: '' }), '');
  assert.equal(Number.isNaN(transformSpreadsheetBenchCell({ kind: 'string', value: 'NaN' })), true);
});

test('compareSpreadsheetBenchCellValues follows the None/empty-string equivalence', () => {
  assert.equal(compareSpreadsheetBenchCellValues(null, null), true);
  assert.equal(compareSpreadsheetBenchCellValues('', null), true);
  assert.equal(compareSpreadsheetBenchCellValues(null, ''), true);
  assert.equal(compareSpreadsheetBenchCellValues('', ''), true);
  assert.equal(compareSpreadsheetBenchCellValues('a', 'a'), true);
  assert.equal(compareSpreadsheetBenchCellValues('a', 'b'), false);
  assert.equal(compareSpreadsheetBenchCellValues(1, 1), true);
  assert.equal(compareSpreadsheetBenchCellValues(1, '1'), false);
  assert.equal(compareSpreadsheetBenchCellValues('1', 1), false);
  assert.equal(compareSpreadsheetBenchCellValues(Number.NaN, Number.NaN), false);
});

test('parseSpreadsheetBenchAnswerPosition splits comma parts and strips sheet quotes', () => {
  assert.deepEqual(parseSpreadsheetBenchAnswerPosition('A1:B2'), [{ sheet: null, cellRange: 'A1:B2' }]);
  assert.deepEqual(parseSpreadsheetBenchAnswerPosition("'My Sheet'!A1:C3"), [{ sheet: 'My Sheet', cellRange: 'A1:C3' }]);
  assert.deepEqual(parseSpreadsheetBenchAnswerPosition("OUT CAS'!A2:C3"), [{ sheet: 'OUT CAS', cellRange: 'A2:C3' }]);
  assert.deepEqual(
    parseSpreadsheetBenchAnswerPosition("'OUT CAS'!A2:C3,'OUT CAS'!E2:G3"),
    [
      { sheet: 'OUT CAS', cellRange: 'A2:C3' },
      { sheet: 'OUT CAS', cellRange: 'E2:G3' },
    ],
  );
  assert.deepEqual(parseSpreadsheetBenchAnswerPosition("'Sheet1'!'A1:B2'"), [{ sheet: 'Sheet1', cellRange: 'A1:B2' }]);
  assert.equal(codeOf(rejection(() => parseSpreadsheetBenchAnswerPosition(''))), 'E_COMPETITOR_SUITE_INPUT');
  assert.equal(codeOf(rejection(() => parseSpreadsheetBenchAnswerPosition('   '))), 'E_COMPETITOR_SUITE_INPUT');
  assert.equal(codeOf(rejection(() => parseSpreadsheetBenchAnswerPosition('A!B!C'))), 'E_COMPETITOR_SUITE_INPUT');
  assert.equal(codeOf(rejection(() => parseSpreadsheetBenchAnswerPosition('!A1'))), 'E_COMPETITOR_SUITE_INPUT');
  const error = rejection(() => parseSpreadsheetBenchAnswerPosition('')) as { details: { reason: string } };
  assert.equal(error.details.reason, SPREADSHEETBENCH_GRADE_REASONS.INVALID_POSITION);
  assert.equal(Object.isFrozen(parseSpreadsheetBenchAnswerPosition('A1')), true);
});

test('expandSpreadsheetBenchRange walks cells column-major and refuses malformed ranges', () => {
  assert.equal(SPREADSHEETBENCH_MAX_RANGE_CELLS, 1_000_000);
  assert.deepEqual(expandSpreadsheetBenchRange('A1'), ['A1']);
  assert.deepEqual(expandSpreadsheetBenchRange('a1'), ['A1']);
  assert.deepEqual(expandSpreadsheetBenchRange('A1:B2'), ['A1', 'A2', 'B1', 'B2']);
  assert.deepEqual(expandSpreadsheetBenchRange('C3:C5'), ['C3', 'C4', 'C5']);
  assert.deepEqual(expandSpreadsheetBenchRange('AA1:AB2'), ['AA1', 'AA2', 'AB1', 'AB2']);
  for (const bad of ['A:B', 'A1:B', '1:2', '$A$1:$B$2', 'B2:A1', 'A5:A1', 'A0:B2', 'A1:B0', 'abc', 'A1 B2', '']) {
    assert.equal(codeOf(rejection(() => expandSpreadsheetBenchRange(bad))), 'E_COMPETITOR_SUITE_INPUT', bad);
  }
  const error = rejection(() => expandSpreadsheetBenchRange('A1:ZZ1000000')) as { details: { reason: string } };
  assert.equal(error.details.reason, SPREADSHEETBENCH_GRADE_REASONS.RANGE_TOO_LARGE);
  const reversed = rejection(() => expandSpreadsheetBenchRange('B2:A1')) as { details: { reason: string } };
  assert.equal(reversed.details.reason, SPREADSHEETBENCH_GRADE_REASONS.INVALID_RANGE);
});

test('gradeSpreadsheetBenchWorkbook passes equivalent values after normalization', () => {
  const golden = workbookOf([{
    name: 'Sheet1',
    cells: '<c r="A1"><v>12.345</v></c><c r="A2" t="inlineStr"><is><t>hello</t></is></c>'
      + '<c r="B1"><v>5</v></c>',
  }]);
  const candidate = workbookOf([{
    name: 'Sheet1',
    cells: '<c r="A1"><v>12.35</v></c><c r="A2" t="inlineStr"><is><t>hello</t></is></c>'
      + '<c r="B1"><v>5.000</v></c>',
  }]);
  const grade = gradeSpreadsheetBenchWorkbook({
    id: 'case-1',
    answerPosition: 'A1:B1',
    golden,
    candidate,
  });
  assert.equal(grade.schema, SPREADSHEETBENCH_GRADE_SCHEMA);
  assert.equal(grade.id, 'case-1');
  assert.equal(grade.passed, true);
  assert.equal(grade.softRestriction, 1);
  assert.equal(grade.hardRestriction, 1);
  assert.equal(grade.cellsChecked, 2);
  assert.equal(grade.mismatch, null);
  assert.equal(grade.reason, null);
  assert.match(grade.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(grade), true);
});

test('gradeSpreadsheetBenchWorkbook passes dates, times, booleans and empty-string equivalence', () => {
  const golden = styledWorkbookOf([{
    name: 'D',
    cells: '<c r="A1" s="1"><v>45000</v></c><c r="A2" s="2"><v>0.5</v></c>'
      + '<c r="A3" t="b"><v>1</v></c><c r="A4" t="str"><v></v></c>',
  }], [0, 14, 18]);
  const candidate = styledWorkbookOf([{
    name: 'D',
    cells: '<c r="A1" s="1"><v>45000</v></c><c r="A2" s="2"><v>0.5</v></c>'
      + '<c r="A3"><v>1</v></c>',
  }], [0, 14, 18]);
  const grade = gradeSpreadsheetBenchWorkbook({
    id: 'styled',
    answerPosition: 'A1:A4',
    golden,
    candidate,
  });
  assert.equal(grade.passed, true);
  assert.equal(grade.cellsChecked, 4);
  assert.equal(SPREADSHEETBENCH_GRADER_SOURCE.epoch, '1899-12-30');
  assert.equal(SPREADSHEETBENCH_GRADER_SOURCE.valueDigits, 2);
});

test('gradeSpreadsheetBenchWorkbook reports the first mismatched cell and counts checked cells', () => {
  const golden = workbookOf([{
    name: 'Sheet1',
    cells: '<c r="A1"><v>1</v></c><c r="A2"><v>2</v></c><c r="B1"><v>3</v></c>',
  }]);
  const candidate = workbookOf([{
    name: 'Sheet1',
    cells: '<c r="A1"><v>1</v></c><c r="A2"><v>5</v></c><c r="B1"><v>3</v></c>',
  }]);
  const grade = gradeSpreadsheetBenchWorkbook({ id: 'mismatch', answerPosition: 'A1:B2', golden, candidate });
  assert.equal(grade.passed, false);
  assert.equal(grade.softRestriction, 0);
  assert.equal(grade.hardRestriction, 0);
  assert.equal(grade.cellsChecked, 2);
  assert.deepEqual(grade.mismatch, { sheet: 'Sheet1', cell: 'A2', expected: 2, actual: 5 });
  assert.equal(grade.reason, SPREADSHEETBENCH_GRADE_REASONS.VALUE_MISMATCH);

  const missingCell = gradeSpreadsheetBenchWorkbook({
    id: 'missing-cell',
    answerPosition: 'A1',
    golden: workbookOf([{ name: 'Sheet1', cells: '<c r="A1"><v>7</v></c>' }]),
    candidate: workbookOf([{ name: 'Sheet1', cells: '' }]),
  });
  assert.equal(missingCell.passed, false);
  assert.deepEqual(missingCell.mismatch, { sheet: 'Sheet1', cell: 'A1', expected: 7, actual: null });

  const bothMissing = gradeSpreadsheetBenchWorkbook({
    id: 'both-missing',
    answerPosition: 'A1:A2',
    golden: workbookOf([{ name: 'Sheet1', cells: '' }]),
    candidate: workbookOf([{ name: 'Sheet1', cells: '' }]),
  });
  assert.equal(bothMissing.passed, true);
  assert.equal(bothMissing.cellsChecked, 2);
});

test('gradeSpreadsheetBenchWorkbook resolves quoted sheets and multi-part positions', () => {
  const golden = workbookOf([
    { name: 'First', cells: '<c r="A1"><v>1</v></c>' },
    { name: 'OUT CAS', cells: '<c r="A1"><v>10</v></c><c r="A2"><v>20</v></c>' },
  ]);
  const candidate = workbookOf([
    { name: 'First', cells: '<c r="A1"><v>1</v></c>' },
    { name: 'OUT CAS', cells: '<c r="A1"><v>10</v></c><c r="A2"><v>99</v></c>' },
  ]);
  const pass = gradeSpreadsheetBenchWorkbook({
    id: 'multi',
    answerPosition: "'OUT CAS'!A1:A1,'OUT CAS'!A2:A2",
    golden: workbookOf([
      { name: 'First', cells: '<c r="A1"><v>1</v></c>' },
      { name: 'OUT CAS', cells: '<c r="A1"><v>10</v></c><c r="A2"><v>20</v></c>' },
    ]),
    candidate,
  });
  assert.equal(pass.passed, false);
  assert.equal(pass.cellsChecked, 2);
  assert.deepEqual(pass.mismatch, { sheet: 'OUT CAS', cell: 'A2', expected: 20, actual: 99 });

  const defaultSheet = gradeSpreadsheetBenchWorkbook({ id: 'first', answerPosition: 'A1', golden, candidate });
  assert.equal(defaultSheet.passed, true);
  assert.equal(defaultSheet.mismatch, null);
});

test('gradeSpreadsheetBenchWorkbook fails closed on structural gaps', () => {
  const golden = workbookOf([
    { name: 'First', cells: '<c r="A1"><v>1</v></c>' },
    { name: 'Second', cells: '<c r="A1"><v>2</v></c>' },
  ]);
  const candidate = workbookOf([{ name: 'First', cells: '<c r="A1"><v>1</v></c>' }]);

  const missingGoldenSheet = gradeSpreadsheetBenchWorkbook({
    id: 'gs', answerPosition: 'Missing!A1', golden, candidate,
  });
  assert.equal(missingGoldenSheet.reason, SPREADSHEETBENCH_GRADE_REASONS.MISSING_GOLDEN_SHEET);
  assert.equal(missingGoldenSheet.cellsChecked, 0);

  const missingCandidateSheet = gradeSpreadsheetBenchWorkbook({
    id: 'cs', answerPosition: 'Second!A1', golden, candidate,
  });
  assert.equal(missingCandidateSheet.reason, SPREADSHEETBENCH_GRADE_REASONS.MISSING_CANDIDATE_SHEET);

  const noFirstSheet = gradeSpreadsheetBenchWorkbook({
    id: 'empty', answerPosition: 'A1',
    golden: { sheetNames: [], sheets: new Map() },
    candidate,
  });
  assert.equal(noFirstSheet.reason, SPREADSHEETBENCH_GRADE_REASONS.MISSING_GOLDEN_SHEET);

  const unknownFirstSheet = gradeSpreadsheetBenchWorkbook({
    id: 'ghost', answerPosition: 'A1',
    golden: { sheetNames: ['Ghost'], sheets: new Map() },
    candidate,
  });
  assert.equal(unknownFirstSheet.reason, SPREADSHEETBENCH_GRADE_REASONS.MISSING_GOLDEN_SHEET);

  const invalidPosition = gradeSpreadsheetBenchWorkbook({
    id: 'ip', answerPosition: '!A1', golden, candidate,
  });
  assert.equal(invalidPosition.reason, SPREADSHEETBENCH_GRADE_REASONS.INVALID_POSITION);

  const invalidRange = gradeSpreadsheetBenchWorkbook({
    id: 'ir', answerPosition: 'A:B', golden, candidate,
  });
  assert.equal(invalidRange.reason, SPREADSHEETBENCH_GRADE_REASONS.INVALID_RANGE);

  const tooLarge = gradeSpreadsheetBenchWorkbook({
    id: 'tl', answerPosition: 'A1:ZZ1000000', golden, candidate,
  });
  assert.equal(tooLarge.reason, SPREADSHEETBENCH_GRADE_REASONS.RANGE_TOO_LARGE);
});

test('gradeSpreadsheetBenchWorkbook digests are deterministic and input-sensitive', () => {
  const golden = workbookOf([{ name: 'S', cells: '<c r="A1"><v>1</v></c>' }]);
  const good = workbookOf([{ name: 'S', cells: '<c r="A1"><v>1</v></c>' }]);
  const bad = workbookOf([{ name: 'S', cells: '<c r="A1"><v>2</v></c>' }]);
  const first = gradeSpreadsheetBenchWorkbook({ id: 'x', answerPosition: 'A1', golden, candidate: good });
  const second = gradeSpreadsheetBenchWorkbook({ id: 'x', answerPosition: 'A1', golden, candidate: good });
  const failed = gradeSpreadsheetBenchWorkbook({ id: 'x', answerPosition: 'A1', golden, candidate: bad });
  assert.equal(first.digest, second.digest);
  assert.notEqual(first.digest, failed.digest);
  assert.equal(failed.cellsChecked, 1);
});
