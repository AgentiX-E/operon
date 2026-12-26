import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMPETITOR_SUITE_ERRORS,
  SPREADSHEETBENCH_ARM_REASONS,
  SPREADSHEETBENCH_ARM_SCHEMA,
  SPREADSHEETBENCH_CANDIDATE_SOURCES,
  isSpreadsheetBenchCandidateSource,
  loadSpreadsheetBenchDataset,
  runSpreadsheetBenchArm,
} from '../dist/index.js';
import { buildWorkbook } from './xlsx-fixture.ts';

const roots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'operon-sb-arm-'));
  roots.push(root);
  return root;
}

test.after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function workbook(cells: string): Uint8Array {
  return buildWorkbook({ sheets: [{ name: 'Sheet1', cells }] });
}

function writeDataset(root: string, rows: readonly Record<string, unknown>[]): void {
  fs.writeFileSync(path.join(root, 'dataset.json'), `${JSON.stringify(rows)}\n`);
}

function row(id: string | number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    instruction: 'Fill the total column.',
    spreadsheet_path: `spreadsheet/${id}`,
    instruction_type: 'Cell-Level Manipulation',
    answer_position: 'A1',
    answer_sheet: null,
    data_position: null,
    exclude: null,
    ...overrides,
  };
}

function itemDir(root: string, id: string | number): string {
  const dir = path.join(root, 'spreadsheet', String(id));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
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

test('candidate source guard accepts only the three pinned sources', () => {
  assert.equal(SPREADSHEETBENCH_ARM_SCHEMA, 'operon.competitor-suites.spreadsheetbench-arm/v1');
  assert.deepEqual([...SPREADSHEETBENCH_CANDIDATE_SOURCES], ['golden', 'initial', 'directory']);
  assert.equal(isSpreadsheetBenchCandidateSource('golden'), true);
  assert.equal(isSpreadsheetBenchCandidateSource('initial'), true);
  assert.equal(isSpreadsheetBenchCandidateSource('directory'), true);
  assert.equal(isSpreadsheetBenchCandidateSource('magic'), false);
  assert.equal(isSpreadsheetBenchCandidateSource(7), false);
  assert.equal(SPREADSHEETBENCH_ARM_REASONS.MISSING_GOLDEN_WORKBOOK, 'missing-golden-workbook');
  assert.equal(SPREADSHEETBENCH_ARM_REASONS.UNREADABLE_GOLDEN_WORKBOOK, 'unreadable-golden-workbook');
  assert.equal(SPREADSHEETBENCH_ARM_REASONS.MISSING_CANDIDATE_WORKBOOK, 'missing-candidate-workbook');
  assert.equal(SPREADSHEETBENCH_ARM_REASONS.UNREADABLE_CANDIDATE_WORKBOOK, 'unreadable-candidate-workbook');
});

test('loadSpreadsheetBenchDataset hashes the raw table and normalizes rows', () => {
  const root = tempRoot();
  writeDataset(root, [
    row('13-1', { instruction_type: 'Sheet-Level Manipulation', answer_position: "'OUT CAS'!A2:C1529" }),
    row(49237),
  ]);
  const raw = fs.readFileSync(path.join(root, 'dataset.json'));
  const dataset = loadSpreadsheetBenchDataset(root);
  assert.equal(dataset.items.length, 2);
  assert.deepEqual(dataset.items.map((item) => item.id), ['13-1', '49237']);
  assert.equal(dataset.items[0]!.instructionType, 'Sheet-Level Manipulation');
  assert.equal(dataset.items[0]!.answerPosition, "'OUT CAS'!A2:C1529");
  assert.equal(dataset.items[1]!.id, '49237');
  assert.equal(dataset.sha256, createHash('sha256').update(raw).digest('hex'));
  assert.equal(Object.isFrozen(dataset), true);
  assert.equal(Object.isFrozen(dataset.items), true);
});

test('loadSpreadsheetBenchDataset refuses missing, malformed, non-array and duplicate tables', () => {
  const root = tempRoot();
  assert.equal(codeOf(rejection(() => loadSpreadsheetBenchDataset(root))), COMPETITOR_SUITE_ERRORS.INPUT);
  fs.writeFileSync(path.join(root, 'dataset.json'), '{not json');
  assert.equal(codeOf(rejection(() => loadSpreadsheetBenchDataset(root))), COMPETITOR_SUITE_ERRORS.INPUT);
  fs.writeFileSync(path.join(root, 'dataset.json'), JSON.stringify({ rows: [] }));
  assert.equal(codeOf(rejection(() => loadSpreadsheetBenchDataset(root))), COMPETITOR_SUITE_ERRORS.INPUT);
  writeDataset(root, [row('1'), row('1')]);
  assert.equal(codeOf(rejection(() => loadSpreadsheetBenchDataset(root))), COMPETITOR_SUITE_ERRORS.DUPLICATE);
  writeDataset(root, [row('1', { instruction_type: 'Pivot' })]);
  assert.equal(codeOf(rejection(() => loadSpreadsheetBenchDataset(root))), COMPETITOR_SUITE_ERRORS.INPUT);
});

test('runSpreadsheetBenchArm grades golden candidates to a perfect score on both instruction types', () => {
  const root = tempRoot();
  writeDataset(root, [
    row('13-1', { answer_position: 'A1:B2' }),
    row(49237, { instruction_type: 'Sheet-Level Manipulation', answer_position: 'A1' }),
  ]);
  fs.writeFileSync(
    path.join(itemDir(root, '13-1'), '1_13-1_golden.xlsx'),
    workbook('<c r="A1"><v>10</v></c><c r="A2"><v>2.5</v></c><c r="B1"><v>1</v></c><c r="B2"><v>9</v></c>'),
  );
  fs.writeFileSync(path.join(itemDir(root, '49237'), 'golden.xlsx'), workbook('<c r="A1"><v>5</v></c>'));

  const report = runSpreadsheetBenchArm({ datasetRoot: root, candidateSource: 'golden' });
  assert.equal(report.schema, SPREADSHEETBENCH_ARM_SCHEMA);
  assert.equal(report.status, 'completed');
  assert.match(report.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(report), true);
  assert.equal(Object.isFrozen(report.config), true);
  assert.equal(Object.isFrozen(report.result), true);
  assert.equal(Object.isFrozen(report.result.records), true);

  assert.equal(report.config.datasetItems, 2);
  assert.equal(report.config.selected, 2);
  assert.equal(report.config.limit, null);
  assert.equal(report.config.candidateSource, 'golden');
  assert.equal(report.config.datasetSha256, loadSpreadsheetBenchDataset(root).sha256);

  const { summary, records, candidatesDigest } = report.result;
  assert.equal(candidatesDigest, null);
  assert.equal(summary.totals.total, 2);
  assert.equal(summary.totals.passed, 2);
  assert.equal(summary.totals.passRate, 1);
  assert.ok(summary.totals.wilsonLower > 0 && summary.totals.wilsonLower < 1);
  assert.equal(summary.totals.wilsonUpper, 1);
  assert.deepEqual(summary.excludingFlagged, {
    total: 2, passed: 2, passRate: 1,
    wilsonLower: summary.totals.wilsonLower, wilsonUpper: 1,
  });
  assert.equal(summary.excludedTotal, 0);
  assert.equal(summary.excludedPassed, 0);
  assert.equal(summary.cellsChecked, 5);
  assert.deepEqual(summary.reasons, {});
  assert.deepEqual(Object.keys(summary.byInstructionType), [
    'Cell-Level Manipulation', 'Sheet-Level Manipulation',
  ]);
  assert.equal(summary.byInstructionType['Cell-Level Manipulation']!.passRate, 1);
  assert.equal(summary.byInstructionType['Sheet-Level Manipulation']!.total, 1);

  assert.equal(records.length, 2);
  assert.deepEqual({ ...records[0] }, {
    id: '13-1',
    instructionType: 'Cell-Level Manipulation',
    excluded: false,
    passed: true,
    reason: null,
    cellsChecked: 4,
    mismatch: null,
    gradeDigest: records[0]!.gradeDigest,
  });
  assert.match(records[0]!.gradeDigest!, /^[0-9a-f]{64}$/);
  assert.equal(records[1]!.cellsChecked, 1);

  const again = runSpreadsheetBenchArm({ datasetRoot: root, candidateSource: 'golden' });
  assert.equal(again.digest, report.digest);
});

test('runSpreadsheetBenchArm grades initial candidates and surfaces the first mismatch', () => {
  const root = tempRoot();
  writeDataset(root, [
    row('13-1'),
    row('2-2', { instruction_type: 'Sheet-Level Manipulation' }),
  ]);
  const first = itemDir(root, '13-1');
  fs.writeFileSync(path.join(first, '1_13-1_golden.xlsx'), workbook('<c r="A1"><v>10</v></c>'));
  fs.writeFileSync(path.join(first, '1_13-1_init.xlsx'), workbook('<c r="A1"><v>11</v></c>'));
  const second = itemDir(root, '2-2');
  fs.writeFileSync(path.join(second, 'golden.xlsx'), workbook('<c r="A1"><v>5</v></c>'));
  fs.writeFileSync(path.join(second, 'initial.xlsx'), workbook('<c r="A1"><v>5</v></c>'));

  const report = runSpreadsheetBenchArm({ datasetRoot: root, candidateSource: 'initial' });
  const { summary, records } = report.result;
  assert.equal(summary.totals.total, 2);
  assert.equal(summary.totals.passed, 1);
  assert.equal(summary.totals.passRate, 0.5);
  assert.deepEqual(summary.reasons, { 'value-mismatch': 1 });
  assert.equal(summary.cellsChecked, 2);
  assert.deepEqual(records[0]!.mismatch, { sheet: 'Sheet1', cell: 'A1', expected: 10, actual: 11 });
  assert.equal(records[0]!.passed, false);
  assert.equal(records[0]!.reason, 'value-mismatch');
  assert.equal(records[0]!.cellsChecked, 1);
  assert.match(records[0]!.gradeDigest!, /^[0-9a-f]{64}$/);
  assert.equal(records[1]!.passed, true);
  assert.equal(records[1]!.mismatch, null);
  assert.deepEqual(Object.keys(summary.byInstructionType), [
    'Cell-Level Manipulation', 'Sheet-Level Manipulation',
  ]);
  assert.equal(summary.byInstructionType['Cell-Level Manipulation']!.passed, 0);
  assert.equal(summary.byInstructionType['Sheet-Level Manipulation']!.passed, 1);

  const limited = runSpreadsheetBenchArm({ datasetRoot: root, candidateSource: 'initial', limit: 1 });
  assert.equal(limited.config.limit, 1);
  assert.equal(limited.config.selected, 1);
  assert.equal(limited.result.records.length, 1);
  assert.deepEqual(Object.keys(limited.result.summary.byInstructionType), ['Cell-Level Manipulation']);
  assert.notEqual(limited.digest, report.digest);
});

test('runSpreadsheetBenchArm reports both denominators for flagged items', () => {
  const root = tempRoot();
  writeDataset(root, [
    row('flagged', { exclude: 'initial file already passes verification' }),
    row('plain'),
  ]);
  for (const id of ['flagged', 'plain']) {
    fs.writeFileSync(path.join(itemDir(root, id), `${id}_golden.xlsx`), workbook('<c r="A1"><v>4</v></c>'));
  }
  fs.writeFileSync(
    path.join(itemDir(root, 'flagged'), 'flagged_init.xlsx'),
    workbook('<c r="A1"><v>9</v></c>'),
  );
  fs.writeFileSync(
    path.join(itemDir(root, 'plain'), 'plain_init.xlsx'),
    workbook('<c r="A1"><v>4</v></c>'),
  );

  const golden = runSpreadsheetBenchArm({ datasetRoot: root, candidateSource: 'golden' });
  assert.equal(golden.result.summary.totals.total, 2);
  assert.equal(golden.result.summary.excludedTotal, 1);
  assert.equal(golden.result.summary.excludedPassed, 1);
  assert.equal(golden.result.summary.excludingFlagged!.total, 1);
  assert.equal(golden.result.summary.excludingFlagged!.passRate, 1);
  assert.equal(golden.result.records[0]!.excluded, true);
  assert.equal(golden.result.records[1]!.excluded, false);

  const initial = runSpreadsheetBenchArm({ datasetRoot: root, candidateSource: 'initial' });
  assert.equal(initial.result.summary.excludedTotal, 1);
  assert.equal(initial.result.summary.excludedPassed, 0);
  assert.equal(initial.result.summary.excludingFlagged!.passed, 1);
  assert.deepEqual(initial.result.summary.reasons, { 'value-mismatch': 1 });

  const onlyFlagged = runSpreadsheetBenchArm({ datasetRoot: root, candidateSource: 'golden', limit: 1 });
  assert.equal(onlyFlagged.result.summary.excludingFlagged, null);
  assert.equal(onlyFlagged.result.summary.excludedTotal, 1);
  assert.equal(onlyFlagged.result.summary.excludedPassed, 1);
});

test('runSpreadsheetBenchArm names missing and unreadable workbooks per item', () => {
  const root = tempRoot();
  const ids = [
    'no-dir', 'no-golden', 'dir-golden', 'garbage-golden',
    'no-init', 'dir-init', 'garbage-init', 'good',
  ];
  writeDataset(root, ids.map((id) => row(id)));

  fs.mkdirSync(path.join(itemDir(root, 'no-golden'), 'unused'));
  // A directory named like the golden workbook still resolves as the golden path,
  // but reading it fails, which is an unreadable golden rather than a missing one.
  fs.mkdirSync(path.join(itemDir(root, 'dir-golden'), '1_dir-golden_golden.xlsx'));
  fs.writeFileSync(path.join(itemDir(root, 'garbage-golden'), '1_garbage-golden_golden.xlsx'), 'not a zip');

  const noInit = itemDir(root, 'no-init');
  fs.writeFileSync(path.join(noInit, 'golden.xlsx'), workbook('<c r="A1"><v>1</v></c>'));
  const dirInit = itemDir(root, 'dir-init');
  fs.writeFileSync(path.join(dirInit, 'golden.xlsx'), workbook('<c r="A1"><v>1</v></c>'));
  fs.mkdirSync(path.join(dirInit, 'initial.xlsx'));
  const garbageInit = itemDir(root, 'garbage-init');
  fs.writeFileSync(path.join(garbageInit, 'golden.xlsx'), workbook('<c r="A1"><v>1</v></c>'));
  fs.writeFileSync(path.join(garbageInit, '1_garbage-init_init.xlsx'), 'not a zip');
  const good = itemDir(root, 'good');
  fs.writeFileSync(path.join(good, '1_good_golden.xlsx'), workbook('<c r="A1"><v>1</v></c>'));
  fs.writeFileSync(path.join(good, '1_good_init.xlsx'), workbook('<c r="A1"><v>1</v></c>'));

  const report = runSpreadsheetBenchArm({ datasetRoot: root, candidateSource: 'initial' });
  const { summary, records } = report.result;
  assert.equal(summary.totals.total, 8);
  assert.equal(summary.totals.passed, 1);
  assert.equal(summary.cellsChecked, 1);
  assert.deepEqual(summary.reasons, {
    'missing-golden-workbook': 2,
    'unreadable-golden-workbook': 2,
    'missing-candidate-workbook': 1,
    'unreadable-candidate-workbook': 2,
  });
  assert.equal(summary.excludingFlagged!.total, 8);
  assert.deepEqual(Object.keys(summary.byInstructionType), ['Cell-Level Manipulation']);
  assert.deepEqual(
    records.map((record) => [record.id, record.reason, record.passed, record.cellsChecked, record.gradeDigest]),
    [
      ['no-dir', 'missing-golden-workbook', false, 0, null],
      ['no-golden', 'missing-golden-workbook', false, 0, null],
      ['dir-golden', 'unreadable-golden-workbook', false, 0, null],
      ['garbage-golden', 'unreadable-golden-workbook', false, 0, null],
      ['no-init', 'missing-candidate-workbook', false, 0, null],
      ['dir-init', 'unreadable-candidate-workbook', false, 0, null],
      ['garbage-init', 'unreadable-candidate-workbook', false, 0, null],
      ['good', null, true, 1, records[7]!.gradeDigest],
    ],
  );
  assert.equal(records[0]!.mismatch, null);
});

test('runSpreadsheetBenchArm grades directory candidates by id and digests their bytes', () => {
  const root = tempRoot();
  writeDataset(root, [row('a'), row('b')]);
  for (const id of ['a', 'b']) {
    fs.writeFileSync(path.join(itemDir(root, id), `${id}_golden.xlsx`), workbook('<c r="A1"><v>7</v></c>'));
  }
  const candidates = tempRoot();
  fs.writeFileSync(path.join(candidates, 'a.xlsx'), workbook('<c r="A1"><v>7</v></c>'));

  const report = runSpreadsheetBenchArm({
    datasetRoot: root,
    candidateSource: 'directory',
    candidatesDir: candidates,
  });
  assert.equal(report.config.candidateSource, 'directory');
  assert.equal(report.result.summary.totals.total, 2);
  assert.equal(report.result.summary.totals.passed, 1);
  assert.deepEqual(report.result.summary.reasons, { 'missing-candidate-workbook': 1 });
  assert.match(report.result.candidatesDigest!, /^[0-9a-f]{64}$/);
  assert.equal(report.result.records[0]!.passed, true);
  assert.equal(report.result.records[1]!.reason, SPREADSHEETBENCH_ARM_REASONS.MISSING_CANDIDATE_WORKBOOK);

  const again = runSpreadsheetBenchArm({
    datasetRoot: root,
    candidateSource: 'directory',
    candidatesDir: candidates,
  });
  assert.equal(again.digest, report.digest);
  assert.equal(again.result.candidatesDigest, report.result.candidatesDigest);

  fs.writeFileSync(path.join(candidates, 'a.xlsx'), workbook('<c r="A1"><v>8</v></c>'));
  const changed = runSpreadsheetBenchArm({
    datasetRoot: root,
    candidateSource: 'directory',
    candidatesDir: candidates,
  });
  assert.notEqual(changed.result.candidatesDigest, report.result.candidatesDigest);
  assert.notEqual(changed.digest, report.digest);
  assert.equal(changed.result.summary.totals.passed, 0);
  assert.deepEqual(changed.result.summary.reasons, {
    'missing-candidate-workbook': 1,
    'value-mismatch': 1,
  });
});

test('runSpreadsheetBenchArm validates candidate sources, candidate directories and limits', () => {
  const root = tempRoot();
  writeDataset(root, [row('a')]);
  const base = { datasetRoot: root, candidateSource: 'golden' as const };
  assert.equal(
    codeOf(rejection(() => runSpreadsheetBenchArm({ ...base, candidateSource: 'magic' as unknown as 'golden' }))),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.equal(
    codeOf(rejection(() => runSpreadsheetBenchArm({ datasetRoot: root, candidateSource: 'directory' }))),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.equal(
    codeOf(rejection(() => runSpreadsheetBenchArm({
      datasetRoot: root,
      candidateSource: 'directory',
      candidatesDir: '   ',
    }))),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.equal(
    codeOf(rejection(() => runSpreadsheetBenchArm({ ...base, limit: 0 }))),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.equal(
    codeOf(rejection(() => runSpreadsheetBenchArm({ ...base, limit: 1.5 }))),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
  writeDataset(root, []);
  assert.equal(codeOf(rejection(() => runSpreadsheetBenchArm(base))), COMPETITOR_SUITE_ERRORS.INPUT);
});
