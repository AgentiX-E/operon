import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMPETITOR_SUITE_ERRORS,
  SPREADSHEETBENCH_CANDIDATES_SCHEMA,
  SPREADSHEETBENCH_CANDIDATE_ARM_SCHEMA,
  SPREADSHEETBENCH_CANDIDATE_EDIT_LIMIT,
  SPREADSHEETBENCH_CANDIDATE_PREVIEW_DEFAULTS,
  SPREADSHEETBENCH_CANDIDATE_REASONS,
  SPREADSHEETBENCH_CANDIDATE_SYSTEM,
  SPREADSHEETBENCH_CANDIDATE_TEXT_LIMIT,
  applySpreadsheetBenchCandidateEdits,
  buildSpreadsheetBenchCandidateMessages,
  parseSpreadsheetBenchCandidateEdits,
  previewXlsxWorkbook,
  runSpreadsheetBenchCandidateArm,
} from '../dist/index.js';
import type { SpreadsheetBenchItem, XlsxCell, XlsxWorkbook } from '../dist/index.js';
import { buildWorkbook } from './xlsx-fixture.ts';

const roots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'operon-sb-candidates-'));
  roots.push(root);
  return root;
}

test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function sheetMap(cells: ReadonlyArray<readonly [string, XlsxCell]>): Map<string, XlsxCell> {
  return new Map(cells.map(([ref, cell]) => [ref, cell] as const));
}

function manualWorkbook(sheets: Record<string, ReadonlyArray<readonly [string, XlsxCell]>>): XlsxWorkbook {
  const names = Object.keys(sheets);
  return {
    sheetNames: names,
    sheets: new Map(names.map((name) => [name, sheetMap(sheets[name]!)] as const)),
  };
}

function xlsxBytes(cells: string): Uint8Array {
  return buildWorkbook({ sheets: [{ name: 'Sheet1', cells }] });
}

function datasetRow(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    instruction: 'Fill the total cell.',
    spreadsheet_path: `spreadsheet/${id}`,
    instruction_type: 'Cell-Level Manipulation',
    answer_position: 'B1',
    answer_sheet: null,
    data_position: null,
    exclude: null,
    ...overrides,
  };
}

function writeDataset(root: string, rows: readonly Record<string, unknown>[]): void {
  fs.writeFileSync(path.join(root, 'dataset.json'), `${JSON.stringify(rows)}\n`);
}

function itemDir(root: string, id: string): string {
  const dir = path.join(root, 'spreadsheet', id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function item(overrides: Partial<SpreadsheetBenchItem> = {}): SpreadsheetBenchItem {
  return {
    id: '13-1',
    instruction: 'Sum the two cells in column A into B1.',
    spreadsheetPath: 'spreadsheet/13-1',
    instructionType: 'Cell-Level Manipulation',
    answerPosition: 'B1',
    answerSheet: null,
    dataPosition: null,
    exclude: null,
    ...overrides,
  };
}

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

async function asyncRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

test('candidate module constants are pinned', () => {
  assert.equal(SPREADSHEETBENCH_CANDIDATES_SCHEMA, 'operon.competitor-suites.spreadsheetbench-candidates/v1');
  assert.equal(SPREADSHEETBENCH_CANDIDATE_ARM_SCHEMA, 'operon.competitor-suites.spreadsheetbench-candidate-arm/v1');
  assert.deepEqual(SPREADSHEETBENCH_CANDIDATE_PREVIEW_DEFAULTS, { previewRows: 5, previewCharsPerSheet: 4000 });
  assert.equal(SPREADSHEETBENCH_CANDIDATE_TEXT_LIMIT, 4096);
  assert.equal(SPREADSHEETBENCH_CANDIDATE_REASONS.INVALID_JSON, 'invalid-json');
  assert.equal(SPREADSHEETBENCH_CANDIDATE_REASONS.INVALID_SHAPE, 'invalid-shape');
  assert.equal(SPREADSHEETBENCH_CANDIDATE_REASONS.INVALID_CELL, 'invalid-cell');
  assert.equal(SPREADSHEETBENCH_CANDIDATE_REASONS.UNKNOWN_SHEET, 'unknown-sheet');
  assert.equal(SPREADSHEETBENCH_CANDIDATE_REASONS.REQUEST_ERROR, 'request-error');
  assert.equal(SPREADSHEETBENCH_CANDIDATE_SYSTEM, SPREADSHEETBENCH_CANDIDATE_SYSTEM.trim());
  assert.match(SPREADSHEETBENCH_CANDIDATE_SYSTEM, /Reply with exactly one JSON object/);
  assert.equal(SPREADSHEETBENCH_CANDIDATE_EDIT_LIMIT, 10_000);
  assert.equal(SPREADSHEETBENCH_CANDIDATE_REASONS.AMBIGUOUS_SHEET, 'ambiguous-sheet');
});

test('previewXlsxWorkbook renders the first rows of every sheet with column headers', () => {
  const workbook = manualWorkbook({
    Data: [
      ['A1', { kind: 'number', value: 3 }],
      ['B1', { kind: 'string', value: '  hello  \n world ' }],
      ['C1', { kind: 'empty' }],
      ['A2', { kind: 'boolean', value: true }],
      ['C2', { kind: 'date', serial: 45000 }],
      ['D2', { kind: 'time', serial: 0.5 }],
      ['A3', { kind: 'boolean', value: false }],
      ['bad', { kind: 'number', value: 1 }],
      ['A9', { kind: 'string', value: 'late' }],
    ],
    Empty: [],
    Wide: [['AA1', { kind: 'string', value: 'far' }]],
  });
  const text = previewXlsxWorkbook(workbook);
  const blocks = text.split('\n\n');
  assert.equal(blocks.length, 3);

  const dataLines = blocks[0]!.split('\n');
  assert.equal(dataLines[0], 'Sheet: Data');
  assert.equal(dataLines[1], '\tA\tB\tC\tD');
  assert.equal(dataLines[2], '1\t3\thello world\t\t');
  assert.equal(dataLines[3], '2\tTRUE\t\t45000\t0.5');
  assert.equal(dataLines[4], '3\tFALSE\t\t\t');
  assert.equal(dataLines.length, 5);
  assert.equal(blocks[1], 'Sheet: Empty\n(empty)');
  assert.equal(blocks[2]!.split('\n')[1], '\tA\tB\tC\tD\tE\tF\tG\tH\tI\tJ\tK\tL\tM\tN\tO\tP\tQ\tR\tS\tT\tU\tV\tW\tX\tY\tZ\tAA');
  assert.ok(blocks[2]!.split('\n')[2]!.endsWith('\tfar'));
});

test('previewXlsxWorkbook caps rows, truncates long sheets and refuses bad options', () => {
  const workbook = manualWorkbook({
    Data: [
      ['A1', { kind: 'string', value: 'first row is long enough to be cut' }],
      ['A2', { kind: 'string', value: 'second' }],
      ['A3', { kind: 'string', value: 'third' }],
    ],
  });
  const limited = previewXlsxWorkbook(workbook, { previewRows: 1 });
  assert.equal(limited, 'Sheet: Data\n\tA\n1\tfirst row is long enough to be cut');

  const truncated = previewXlsxWorkbook(workbook, { previewCharsPerSheet: 12 });
  assert.equal(truncated, 'Sheet: Data\n\n...[truncated]');
  assert.equal(previewXlsxWorkbook(workbook, { previewCharsPerSheet: 4000 }).includes('second'), true);

  // A sheet named without a cell map still renders as empty.
  assert.equal(previewXlsxWorkbook({ sheetNames: ['Ghost'], sheets: new Map() }), 'Sheet: Ghost\n(empty)');

  for (const bad of ['nope', 4, [], { previewRows: 0 }, { previewRows: 1.5 }, { previewCharsPerSheet: 0 }]) {
    const error = rejection(() => previewXlsxWorkbook(workbook, bad));
    assert.equal(codeOf(error), COMPETITOR_SUITE_ERRORS.INPUT);
  }
});

test('buildSpreadsheetBenchCandidateMessages embeds the instruction, answer position and preview', () => {
  const workbook = manualWorkbook({
    Sheet1: [['A1', { kind: 'number', value: 1 }], ['B1', { kind: 'number', value: 2 }]],
    Lists: [['A1', { kind: 'string', value: 'stage' }]],
  });
  const plain = buildSpreadsheetBenchCandidateMessages(item(), workbook);
  assert.equal(plain.length, 2);
  assert.equal(plain[0]!.role, 'system');
  assert.equal(plain[0]!.content, SPREADSHEETBENCH_CANDIDATE_SYSTEM);
  assert.equal(plain[1]!.role, 'user');
  assert.match(plain[1]!.content, /### instruction\nSum the two cells in column A into B1\./);
  assert.match(plain[1]!.content, /### instruction_type\nCell-Level Manipulation/);
  assert.match(plain[1]!.content, /### answer_position\nB1/);
  assert.match(plain[1]!.content, /### spreadsheet_content\nSheet: Sheet1/);
  assert.doesNotMatch(plain[1]!.content, /### answer_sheet/);
  assert.match(plain[1]!.content, /Reply with exactly one JSON object/);

  const sheeted = buildSpreadsheetBenchCandidateMessages(
    item({ answerSheet: 'Lists', answerPosition: 'A1:B2', instructionType: 'Sheet-Level Manipulation' }),
    workbook,
    { previewRows: 1 },
  );
  assert.match(sheeted[1]!.content, /### instruction_type\nSheet-Level Manipulation/);
  assert.match(sheeted[1]!.content, /### answer_sheet\nLists/);
  assert.match(sheeted[1]!.content, /### answer_position\nA1:B2/);
  assert.match(sheeted[1]!.content, /Sheet: Lists/);
});

test('parseSpreadsheetBenchCandidateEdits accepts fenced and plain JSON edits', () => {
  const fenced = parseSpreadsheetBenchCandidateEdits(
    '```json\n{"cells":{"Sheet1!B1":42,"\'OUT CAS\'!a2":true,"Sheet1!C3":"txt","Sheet1!D4":null,"Sheet1! E5 ":1.5}}\n```',
  );
  assert.equal(fenced.ok, true);
  if (!fenced.ok) return;
  assert.deepEqual(fenced.edits, [
    { sheet: 'Sheet1', cell: 'B1', value: 42 },
    { sheet: 'OUT CAS', cell: 'A2', value: true },
    { sheet: 'Sheet1', cell: 'C3', value: 'txt' },
    { sheet: 'Sheet1', cell: 'D4', value: null },
    { sheet: 'Sheet1', cell: 'E5', value: 1.5 },
  ]);

  const plain = parseSpreadsheetBenchCandidateEdits('{"cells":{},"note":"ignored"}');
  assert.deepEqual(plain, { ok: true, edits: [] });
  // Stray quote characters around a sheet name are stripped on both ends.
  assert.deepEqual(parseSpreadsheetBenchCandidateEdits('{"cells":{"Sh\'!A1":1}}'), {
    ok: true,
    edits: [{ sheet: "Sh", cell: 'A1', value: 1 }],
  });
  assert.deepEqual(parseSpreadsheetBenchCandidateEdits('{"cells":{"\'Sheet1!A1":1}}'), {
    ok: true,
    edits: [{ sheet: 'Sheet1', cell: 'A1', value: 1 }],
  });
  assert.deepEqual(parseSpreadsheetBenchCandidateEdits('{"cells":{"Daily Numbers\'!B2":2}}'), {
    ok: true,
    edits: [{ sheet: 'Daily Numbers', cell: 'B2', value: 2 }],
  });
  // A bare A1 key carries no sheet and is resolved against a single-sheet workbook.
  assert.deepEqual(parseSpreadsheetBenchCandidateEdits('{"cells":{"E2":3,"u4":"x"}}'), {
    ok: true,
    edits: [
      { sheet: null, cell: 'E2', value: 3 },
      { sheet: null, cell: 'U4', value: 'x' },
    ],
  });
});

test('parseSpreadsheetBenchCandidateEdits refuses non-json, bad shapes and bad cell keys', () => {
  for (const [content, reason] of [
    [42, 'invalid-json'],
    ['not json', 'invalid-json'],
    ['[]', 'invalid-shape'],
    ['{"cells":null}', 'invalid-shape'],
    ['{"cells":{"!A1":1}}', 'invalid-cell'],
    ['{"cells":{"\'!A1":1}}', 'invalid-cell'],
    ['{"cells":{"Sheet1!":1}}', 'invalid-cell'],
    ['{"cells":{"  !A1":1}}', 'invalid-cell'],
    ['{"cells":{"Sheet1!A1:B2:C3":1}}', 'invalid-cell'],
    ['{"cells":{"Sheet1!A0":1}}', 'invalid-cell'],
    ['{"cells":{"Sheet1!abc":1}}', 'invalid-cell'],
    ['{"cells":{"E0":1}}', 'invalid-cell'],
  ] as const) {
    const result = parseSpreadsheetBenchCandidateEdits(content);
    assert.equal(result.ok, false, `${String(content)} must be refused`);
    if (result.ok) continue;
    assert.equal(result.reason, reason);
    assert.equal(typeof result.detail, 'string');
  }
});

test('parseSpreadsheetBenchCandidateEdits refuses non-finite, oversized and non-scalar values', () => {
  for (const content of [
    '{"cells":{"Sheet1!B1":1e999}}',
    '{"cells":{"Sheet1!B1":[1]}}',
    '{"cells":{"Sheet1!B1":{"v":1}}}',
    `{"cells":{"Sheet1!B1":"${'x'.repeat(SPREADSHEETBENCH_CANDIDATE_TEXT_LIMIT + 1)}"}}`,
  ]) {
    const result = parseSpreadsheetBenchCandidateEdits(content);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'invalid-cell');
  }
  const atLimit = parseSpreadsheetBenchCandidateEdits(
    `{"cells":{"Sheet1!B1":"${'x'.repeat(SPREADSHEETBENCH_CANDIDATE_TEXT_LIMIT)}"}}`,
  );
  assert.equal(atLimit.ok, true);
});

test('parseSpreadsheetBenchCandidateEdits expands range keys into rectangular cell edits', () => {
  const parsed = parseSpreadsheetBenchCandidateEdits(JSON.stringify({
    cells: {
      "'Sheet 1'!B2:C3": [[1, 'x'], [true, null]],
      'Data!A1:A1': [[7]],
      'Data!B2:A1': [[1, 2], [3, 4]],
    },
  }));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.edits, [
    { sheet: 'Sheet 1', cell: 'B2', value: 1 },
    { sheet: 'Sheet 1', cell: 'C2', value: 'x' },
    { sheet: 'Sheet 1', cell: 'B3', value: true },
    { sheet: 'Sheet 1', cell: 'C3', value: null },
    { sheet: 'Data', cell: 'A1', value: 7 },
    { sheet: 'Data', cell: 'A1', value: 1 },
    { sheet: 'Data', cell: 'B1', value: 2 },
    { sheet: 'Data', cell: 'A2', value: 3 },
    { sheet: 'Data', cell: 'B2', value: 4 },
  ]);
});

test('parseSpreadsheetBenchCandidateEdits anchors range shapes at the declared corner', () => {
  const parsed = parseSpreadsheetBenchCandidateEdits(JSON.stringify({
    cells: {
      'Data!D4:F6': 9,
      'Data!A1:B1': [4, 5],
      'Data!C1:C3': [1, 2, 3],
      'Data!H2:H4': [[7, 8]],
      'Data!E5:F6': [[1, 2], [3, 4]],
      'Data!A10:B12': [[1, 2, 3]],
    },
  }));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.edits, [
    { sheet: 'Data', cell: 'D4', value: 9 },
    { sheet: 'Data', cell: 'A1', value: 4 },
    { sheet: 'Data', cell: 'B1', value: 5 },
    { sheet: 'Data', cell: 'C1', value: 1 },
    { sheet: 'Data', cell: 'C2', value: 2 },
    { sheet: 'Data', cell: 'C3', value: 3 },
    { sheet: 'Data', cell: 'H2', value: 7 },
    { sheet: 'Data', cell: 'I2', value: 8 },
    { sheet: 'Data', cell: 'E5', value: 1 },
    { sheet: 'Data', cell: 'F5', value: 2 },
    { sheet: 'Data', cell: 'E6', value: 3 },
    { sheet: 'Data', cell: 'F6', value: 4 },
    { sheet: 'Data', cell: 'A10', value: 1 },
    { sheet: 'Data', cell: 'B10', value: 2 },
    { sheet: 'Data', cell: 'C10', value: 3 },
  ]);
});

test('parseSpreadsheetBenchCandidateEdits refuses malformed ranges and oversized edit sets', () => {
  for (const content of [
    '{"cells":{"Sheet1!A1:B2":[]}}',
    '{"cells":{"Sheet1!A1:B2":[[]]}}',
    '{"cells":{"Sheet1!A1:B2":[1,[2]]}}',
    '{"cells":{"Sheet1!A1:B2":[[1,2],[3]]}}',
    '{"cells":{"Sheet1!A1:B2":[[1,{}],[3,4]]}}',
    '{"cells":{"Sheet1!A1":[[1]]}}',
  ]) {
    const result = parseSpreadsheetBenchCandidateEdits(content);
    assert.equal(result.ok, false, content);
    if (!result.ok) assert.equal(result.reason, 'invalid-cell');
  }

  // A single range larger than the edit limit is refused after expansion.
  const wide = JSON.stringify({
    cells: { 'Sheet1!A1:Z401': Array.from({ length: 401 }, () => Array.from({ length: 26 }, () => 1)) },
  });
  const tooWide = parseSpreadsheetBenchCandidateEdits(wide);
  assert.equal(tooWide.ok, false);
  if (!tooWide.ok) {
    assert.equal(tooWide.reason, 'invalid-cell');
    assert.match(tooWide.detail, /edit limit/);
  }

  // The limit counts all edits, not one key at a time.
  const column = (): number[] => Array.from({ length: 6000 }, () => 1);
  const twoColumns = JSON.stringify({
    cells: { 'Sheet1!A1:A6000': column().map((value) => [value]), 'Sheet1!B1:B6000': column().map((value) => [value]) },
  });
  const tooMany = parseSpreadsheetBenchCandidateEdits(twoColumns);
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.match(tooMany.detail, /edit limit/);
});

test('applySpreadsheetBenchCandidateEdits copies the workbook, applies values and refuses unknown sheets', () => {
  const initial = manualWorkbook({
    Sheet1: [['A1', { kind: 'number', value: 1 }]],
  });
  const applied = applySpreadsheetBenchCandidateEdits(initial, [
    { sheet: 'Sheet1', cell: 'A1', value: 5 },
    { sheet: 'Sheet1', cell: 'B2', value: 'text' },
    { sheet: 'Sheet1', cell: 'C3', value: true },
    { sheet: 'Sheet1', cell: 'D4', value: null },
  ]);
  assert.equal(applied.ok, true);
  if (!applied.ok) return;
  const sheet = applied.workbook.sheets.get('Sheet1')!;
  assert.deepEqual(sheet.get('A1'), { kind: 'number', value: 5 });
  assert.deepEqual(sheet.get('B2'), { kind: 'string', value: 'text' });
  assert.deepEqual(sheet.get('C3'), { kind: 'boolean', value: true });
  assert.deepEqual(sheet.get('D4'), { kind: 'empty' });
  // The input workbook is never mutated.
  assert.deepEqual(initial.sheets.get('Sheet1')!.get('A1'), { kind: 'number', value: 1 });
  assert.equal(initial.sheets.get('Sheet1')!.size, 1);

  // A sheet listed without a cell map still accepts edits.
  const ghost = applySpreadsheetBenchCandidateEdits({
    sheetNames: ['Ghost'],
    sheets: new Map(),
  }, [{ sheet: 'Ghost', cell: 'A1', value: 1 }]);
  assert.equal(ghost.ok, true);
  if (ghost.ok) assert.deepEqual(ghost.workbook.sheets.get('Ghost')!.get('A1'), { kind: 'number', value: 1 });

  assert.deepEqual(applySpreadsheetBenchCandidateEdits(initial, [
    { sheet: 'Nope', cell: 'A1', value: 1 },
  ]), { ok: false, reason: 'unknown-sheet', sheet: 'Nope' });
});

test('applySpreadsheetBenchCandidateEdits resolves sheet names and bare keys conservatively', () => {
  const twoSheets = manualWorkbook({
    Sheet1: [['A1', { kind: 'number', value: 1 }]],
    Summary: [],
  });
  const cased = applySpreadsheetBenchCandidateEdits(twoSheets, [
    { sheet: 'sheet1', cell: 'A1', value: 2 },
    { sheet: 'SUMMARY', cell: 'B1', value: 'done' },
  ]);
  assert.equal(cased.ok, true);
  if (cased.ok) {
    assert.deepEqual(cased.workbook.sheets.get('Sheet1')!.get('A1'), { kind: 'number', value: 2 });
    assert.deepEqual(cased.workbook.sheets.get('Summary')!.get('B1'), { kind: 'string', value: 'done' });
  }

  // Exact case wins when two sheets differ only by case; a name matching both is refused.
  const duplicates = manualWorkbook({ Data: [], DATA: [] });
  const exact = applySpreadsheetBenchCandidateEdits(duplicates, [{ sheet: 'DATA', cell: 'A1', value: 1 }]);
  assert.equal(exact.ok, true);
  if (exact.ok) {
    assert.equal(exact.workbook.sheets.get('DATA')!.has('A1'), true);
    assert.equal(exact.workbook.sheets.get('Data')!.has('A1'), false);
  }
  const ambiguousCase = applySpreadsheetBenchCandidateEdits(
    manualWorkbook({ data: [], DATA: [] }),
    [{ sheet: 'Data', cell: 'A1', value: 1 }],
  );
  assert.deepEqual(ambiguousCase, { ok: false, reason: 'unknown-sheet', sheet: 'Data' });

  // A bare key resolves only when the workbook has exactly one sheet.
  const sole = applySpreadsheetBenchCandidateEdits(
    manualWorkbook({ Only: [['A1', { kind: 'number', value: 1 }]] }),
    [{ sheet: null, cell: 'E2', value: 9 }],
  );
  assert.equal(sole.ok, true);
  if (sole.ok) assert.deepEqual(sole.workbook.sheets.get('Only')!.get('E2'), { kind: 'number', value: 9 });
  assert.deepEqual(applySpreadsheetBenchCandidateEdits(twoSheets, [
    { sheet: null, cell: 'A1', value: 1 },
  ]), { ok: false, reason: 'ambiguous-sheet' });
});

function chatOf(replies: ReadonlyArray<unknown | (() => never)>): {
  chat(messages: readonly unknown[]): Promise<unknown>;
  calls: unknown[];
} {
  const state = {
    calls: [] as unknown[],
    async chat(messages: readonly unknown[]): Promise<unknown> {
      const reply = replies[state.calls.length];
      state.calls.push(messages);
      if (typeof reply === 'function') (reply as () => never)();
      return reply;
    },
  };
  return state;
}

test('runSpreadsheetBenchCandidateArm grades chat edits and accounts token cost', async () => {
  const root = tempRoot();
  writeDataset(root, [
    datasetRow('13-1'),
    datasetRow('2-2', {
      instruction_type: 'Sheet-Level Manipulation',
      answer_position: 'A1',
      answer_sheet: 'Lists',
    }),
  ]);
  const first = itemDir(root, '13-1');
  fs.writeFileSync(path.join(first, '1_13-1_golden.xlsx'), xlsxBytes('<c r="B1"><v>42</v></c>'));
  fs.writeFileSync(path.join(first, '1_13-1_init.xlsx'), xlsxBytes('<c r="B1"><v>1</v></c>'));
  const second = itemDir(root, '2-2');
  fs.writeFileSync(path.join(second, 'golden.xlsx'), xlsxBytes('<c r="A1"><v>7</v></c>'));
  fs.writeFileSync(path.join(second, 'initial.xlsx'), xlsxBytes('<c r="A1"><v>7</v></c>'));

  const replyFor = (call: number): unknown => (call === 0
    ? { content: '```json\n{"cells":{"Sheet1!B1":42}}\n```', usage: { totalTokens: 500 } }
    : { content: '{"cells":{"Sheet1!A1":8}}', usage: { totalTokens: 300 } });
  let call = 0;
  const chat = { async chat(): Promise<unknown> { return replyFor(call++); } };
  const report = await runSpreadsheetBenchCandidateArm({
    datasetRoot: root,
    chat,
    pricePerMillionTokensCny: 2,
  });
  assert.equal(report.schema, SPREADSHEETBENCH_CANDIDATE_ARM_SCHEMA);
  assert.equal(report.status, 'completed');
  assert.equal(report.budgetError, null);
  assert.equal(report.notRun, 0);
  assert.equal(report.records.length, 2);
  assert.equal(report.records[0]!.passed, true);
  assert.equal(report.records[0]!.reason, null);
  assert.equal(report.records[0]!.cellsChecked, 1);
  assert.equal(report.records[0]!.editsApplied, 1);
  assert.equal(report.records[0]!.tokens, 500);
  assert.equal(report.records[0]!.costCny, 0.001);
  assert.match(report.records[0]!.gradeDigest!, /^[0-9a-f]{64}$/);
  assert.equal(report.records[1]!.passed, false);
  assert.equal(report.records[1]!.reason, 'value-mismatch');
  assert.equal(report.records[1]!.tokens, 300);
  assert.equal(report.records[1]!.costCny, 0.0006);

  const summary = report.summary;
  assert.equal(summary.totals!.total, 2);
  assert.equal(summary.totals!.passed, 1);
  assert.equal(summary.totals!.passRate, 0.5);
  assert.equal(summary.excludingFlagged!.total, 2);
  assert.equal(summary.cellsChecked, 2);
  assert.equal(summary.editsApplied, 2);
  assert.equal(summary.totalTokens, 800);
  assert.ok(Math.abs(summary.totalCostCny - 0.0016) < 1e-12);
  assert.deepEqual(summary.reasons, { 'value-mismatch': 1 });
  assert.deepEqual(Object.keys(summary.byInstructionType), [
    'Cell-Level Manipulation', 'Sheet-Level Manipulation',
  ]);
  assert.equal(summary.byInstructionType['Cell-Level Manipulation']!.passed, 1);
  assert.equal(summary.byInstructionType['Sheet-Level Manipulation']!.passed, 0);
  assert.equal(report.config.datasetItems, 2);
  assert.equal(report.config.limit, null);
  assert.equal(report.config.selected, 2);
  assert.equal(report.config.pricePerMillionTokensCny, 2);
  assert.match(report.config.datasetSha256, /^[0-9a-f]{64}$/);

  // Deterministic: a second identical run reproduces the digest.
  let again = 0;
  const secondRun = await runSpreadsheetBenchCandidateArm({
    datasetRoot: root,
    chat: { async chat(): Promise<unknown> { return replyFor(again++); } },
    pricePerMillionTokensCny: 2,
  });
  assert.equal(secondRun.digest, report.digest);

  // `limit` selects dataset order and narrows the slice table.
  const limited = await runSpreadsheetBenchCandidateArm({
    datasetRoot: root,
    chat: { async chat(): Promise<unknown> { return replyFor(0); } },
    limit: 1,
  });
  assert.equal(limited.config.limit, 1);
  assert.equal(limited.config.selected, 1);
  assert.equal(limited.records.length, 1);
  assert.deepEqual(Object.keys(limited.summary.byInstructionType), ['Cell-Level Manipulation']);
  assert.notEqual(limited.digest, report.digest);
});

test('runSpreadsheetBenchCandidateArm stops on a budget error and keeps unattempted items out', async () => {
  const root = tempRoot();
  writeDataset(root, [datasetRow('a'), datasetRow('b'), datasetRow('c')]);
  for (const id of ['a', 'b', 'c']) {
    const dir = itemDir(root, id);
    fs.writeFileSync(path.join(dir, 'golden.xlsx'), xlsxBytes('<c r="B1"><v>1</v></c>'));
    fs.writeFileSync(path.join(dir, 'initial.xlsx'), xlsxBytes('<c r="B1"><v>1</v></c>'));
  }
  const budget = (): never => {
    const error = new Error('chat request budget of 1 is exhausted') as Error & { code?: string };
    error.code = 'E_APISKILL_BUDGET';
    throw error;
  };
  const chat = chatOf([
    { content: '{"cells":{"Sheet1!B1":1}}', usage: { totalTokens: 10 } },
    budget,
  ]);
  const report = await runSpreadsheetBenchCandidateArm({ datasetRoot: root, chat });
  assert.equal(report.status, 'budget-exhausted');
  assert.equal(report.budgetError, 'chat request budget of 1 is exhausted');
  assert.equal(report.records.length, 1);
  assert.equal(report.notRun, 2);
  assert.equal(chat.calls.length, 2);

  const immediate = chatOf([budget]);
  const exhausted = await runSpreadsheetBenchCandidateArm({ datasetRoot: root, chat: immediate });
  assert.equal(exhausted.records.length, 0);
  assert.equal(exhausted.notRun, 3);
  assert.equal(exhausted.summary.totals, null);
  assert.equal(exhausted.summary.excludingFlagged, null);
  assert.deepEqual(exhausted.summary.byInstructionType, {});
  assert.deepEqual(exhausted.summary.reasons, {});
});

test('runSpreadsheetBenchCandidateArm records transport, parse and unknown-sheet failures', async () => {
  const root = tempRoot();
  writeDataset(root, [datasetRow('badjson'), datasetRow('nope'), datasetRow('blank'), datasetRow('err')]);
  for (const id of ['badjson', 'nope', 'blank', 'err']) {
    const dir = itemDir(root, id);
    fs.writeFileSync(path.join(dir, 'golden.xlsx'), xlsxBytes('<c r="B1"><v>1</v></c>'));
    fs.writeFileSync(path.join(dir, 'initial.xlsx'), xlsxBytes('<c r="B1"><v>1</v></c>'));
  }
  const chat = chatOf([
    { content: 'I cannot do that', usage: { totalTokens: 12 } },
    { content: '{"cells":{"Nope!B1":1}}', usage: { totalTokens: 13 } },
    null,
    () => { throw new Error('connection reset'); },
  ]);
  const report = await runSpreadsheetBenchCandidateArm({ datasetRoot: root, chat, pricePerMillionTokensCny: 1 });
  assert.equal(report.status, 'completed');
  assert.deepEqual(report.records.map((record) => record.reason), [
    'invalid-json', 'unknown-sheet', 'invalid-json', 'request-error',
  ]);
  assert.equal(report.records[0]!.tokens, 12);
  assert.equal(report.records[0]!.error, 'reply is not valid JSON (16 chars)');
  assert.equal(report.records[1]!.error, 'sheet "Nope" is not in the workbook');
  assert.equal(report.records[2]!.tokens, 0);
  assert.equal(report.records[3]!.error, 'connection reset');
  assert.equal(report.records[3]!.tokens, 0);
  assert.deepEqual(report.summary.reasons, {
    'invalid-json': 2, 'request-error': 1, 'unknown-sheet': 1,
  });
  // All records failed, so the excluding-flagged denominator is still 4 items.
  assert.equal(report.summary.excludingFlagged!.passed, 0);
  assert.equal(report.summary.excludingFlagged!.total, 4);

  // Non-Error throwables and malformed usage objects degrade defensively.
  const weird = chatOf([
    { content: '{"cells":{}}', usage: { totalTokens: 'many' } },
    { content: '{"cells":{}}', usage: null },
    { content: '{"cells":{}}' },
    () => { throw 'plain string'; },
  ]);
  const degraded = await runSpreadsheetBenchCandidateArm({ datasetRoot: root, chat: weird });
  assert.equal(degraded.records.every((record) => record.tokens === 0 && record.costCny === 0), true);
  assert.equal(degraded.records[3]!.reason, 'request-error');
  assert.equal(degraded.records[3]!.error, 'plain string');
});

test('runSpreadsheetBenchCandidateArm reports missing and unreadable workbooks without calling chat', async () => {
  const root = tempRoot();
  writeDataset(root, [
    datasetRow('missing-golden'),
    datasetRow('ugly-golden'),
    datasetRow('missing-init'),
    datasetRow('ugly-init'),
  ]);
  // missing-golden: no item directory at all.
  const uglyGolden = itemDir(root, 'ugly-golden');
  fs.writeFileSync(path.join(uglyGolden, '1_ugly-golden_golden.xlsx'), 'not a zip');
  const missingInit = itemDir(root, 'missing-init');
  fs.writeFileSync(path.join(missingInit, 'golden.xlsx'), xlsxBytes('<c r="B1"><v>1</v></c>'));
  const uglyInit = itemDir(root, 'ugly-init');
  fs.writeFileSync(path.join(uglyInit, 'golden.xlsx'), xlsxBytes('<c r="B1"><v>1</v></c>'));
  fs.writeFileSync(path.join(uglyInit, '1_ugly-init_init.xlsx'), 'not a zip');

  const chat = chatOf([]);
  const report = await runSpreadsheetBenchCandidateArm({ datasetRoot: root, chat });
  assert.equal(chat.calls.length, 0);
  assert.deepEqual(report.records.map((record) => record.reason), [
    'missing-golden-workbook',
    'unreadable-golden-workbook',
    'missing-initial-workbook',
    'unreadable-initial-workbook',
  ]);
  assert.equal(report.records.every((record) => record.error === null && record.tokens === 0), true);
  assert.equal(report.summary.totalTokens, 0);
  assert.equal(report.summary.totals!.passed, 0);
});

test('runSpreadsheetBenchCandidateArm reports both denominators for flagged items', async () => {
  const root = tempRoot();
  writeDataset(root, [
    datasetRow('flag', { exclude: 'initial file already passes verification' }),
    datasetRow('plain'),
  ]);
  for (const id of ['flag', 'plain']) {
    const dir = itemDir(root, id);
    fs.writeFileSync(path.join(dir, 'golden.xlsx'), xlsxBytes('<c r="B1"><v>4</v></c>'));
    fs.writeFileSync(path.join(dir, 'initial.xlsx'), xlsxBytes('<c r="B1"><v>1</v></c>'));
  }
  const chat = chatOf([
    { content: '{"cells":{"Sheet1!B1":4}}', usage: { totalTokens: 10 } },
    { content: '{"cells":{}}', usage: { totalTokens: 10 } },
  ]);
  const report = await runSpreadsheetBenchCandidateArm({ datasetRoot: root, chat });
  assert.equal(report.summary.excludedTotal, 1);
  assert.equal(report.summary.excludedPassed, 1);
  assert.equal(report.summary.totals!.passed, 1);
  assert.equal(report.summary.totals!.total, 2);
  assert.equal(report.summary.excludingFlagged!.passed, 0);
  assert.equal(report.summary.excludingFlagged!.total, 1);
  assert.equal(report.records[0]!.excluded, true);
  assert.equal(report.records[1]!.excluded, false);
});

test('runSpreadsheetBenchCandidateArm grades range edits, bare keys and ambiguous sheets', async () => {
  const root = tempRoot();
  writeDataset(root, [
    datasetRow('range'),
    datasetRow('bare'),
    datasetRow('multi'),
    datasetRow('cased'),
  ]);
  const rangeDir = itemDir(root, 'range');
  fs.writeFileSync(path.join(rangeDir, 'golden.xlsx'), xlsxBytes('<c r="B1"><v>42</v></c>'));
  fs.writeFileSync(path.join(rangeDir, 'initial.xlsx'), xlsxBytes('<c r="B1"><v>1</v></c>'));
  const bareDir = itemDir(root, 'bare');
  fs.writeFileSync(path.join(bareDir, 'golden.xlsx'), xlsxBytes('<c r="B1"><v>7</v></c>'));
  fs.writeFileSync(path.join(bareDir, 'initial.xlsx'), xlsxBytes('<c r="B1"><v>1</v></c>'));
  const multiDir = itemDir(root, 'multi');
  const twoSheets = buildWorkbook({
    sheets: [
      { name: 'Sheet1', cells: '<c r="B1"><v>1</v></c>' },
      { name: 'Other', cells: '<c r="A1"><v>2</v></c>' },
    ],
  });
  fs.writeFileSync(path.join(multiDir, 'golden.xlsx'), twoSheets);
  fs.writeFileSync(path.join(multiDir, 'initial.xlsx'), twoSheets);
  const casedDir = itemDir(root, 'cased');
  fs.writeFileSync(path.join(casedDir, 'golden.xlsx'), xlsxBytes('<c r="B1"><v>5</v></c>'));
  fs.writeFileSync(path.join(casedDir, 'initial.xlsx'), xlsxBytes('<c r="B1"><v>1</v></c>'));

  const chat = chatOf([
    { content: '{"cells":{"Sheet1!A1:B1":[[0,42]]}}', usage: { totalTokens: 10 } },
    { content: '{"cells":{"B1":7}}', usage: { totalTokens: 11 } },
    { content: '{"cells":{"B1":1}}', usage: { totalTokens: 12 } },
    { content: '{"cells":{"sheet1!B1":5}}', usage: { totalTokens: 13 } },
  ]);
  const report = await runSpreadsheetBenchCandidateArm({ datasetRoot: root, chat, pricePerMillionTokensCny: 1 });
  assert.deepEqual(report.records.map((record) => record.passed), [true, true, false, true]);
  assert.deepEqual(report.records.map((record) => record.reason), [null, null, 'ambiguous-sheet', null]);
  assert.equal(report.records[0]!.editsApplied, 2);
  assert.equal(report.records[2]!.error, 'a bare cell key needs a single-sheet workbook');
  assert.equal(report.records[2]!.editsApplied, 0);
  assert.deepEqual(report.summary.reasons, { 'ambiguous-sheet': 1 });
});

test('runSpreadsheetBenchCandidateArm validates options and refuses an empty selection', async () => {
  const root = tempRoot();
  writeDataset(root, []);
  const chat = chatOf([]);
  const bad = (options: unknown): Promise<unknown> =>
    asyncRejection(runSpreadsheetBenchCandidateArm(options));

  for (const options of [
    null,
    'nope',
    {},
    { datasetRoot: root },
    { datasetRoot: root, chat: {} },
    { datasetRoot: root, chat: { chat: 'no' } },
    { datasetRoot: root, chat, limit: 0 },
    { datasetRoot: root, chat, limit: 1.5 },
    { datasetRoot: root, chat, limit: '1' },
    { datasetRoot: root, chat, pricePerMillionTokensCny: -1 },
    { datasetRoot: root, chat, pricePerMillionTokensCny: '2' },
    { datasetRoot: root, chat, previewRows: 0 },
  ]) {
    const error = await bad(options);
    assert.equal(codeOf(error), COMPETITOR_SUITE_ERRORS.INPUT, `${JSON.stringify(options)} should be refused`);
  }

  // An empty dataset has no selection to grade.
  const emptySelection = await bad({ datasetRoot: root, chat, limit: null });
  assert.equal(codeOf(emptySelection), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.match(String((emptySelection as Error).message), /selection is empty/);
});
