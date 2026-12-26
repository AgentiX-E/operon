import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITOR_SUITE_ERRORS, SPREADSHEETBENCH_INSTRUCTION_TYPES,
  SPREADSHEETBENCH_PAYLOAD_SCHEMA, SPREADSHEETBENCH_SOURCE,
  bindSkillOptSpreadsheetBenchPayload, normalizeSpreadsheetBenchItem,
} from '../dist/index.js';

const pool = (overrides: Record<string, unknown> = {}) => ({
  suite: 'skillopt' as const,
  dataset: 'spreadsheetbench' as const,
  split: 'test' as const,
  count: 2,
  ids: ['13-1', '49237'],
  digest: 'pool-digest',
  ...overrides,
});

const ROW_DASHED = {
  id: '13-1',
  instruction: 'Combine the two sheets and sum the ranges.',
  spreadsheet_path: 'spreadsheet/13-1',
  instruction_type: 'Sheet-Level Manipulation',
  answer_position: "'RANGES'!A2:D20",
  answer_sheet: 'LISTS',
  data_position: 'A1:D20',
  exclude: null,
};

const ROW_NUMERIC = {
  id: 49237,
  instruction: 'Fill the total column.',
  spreadsheet_path: 'spreadsheet/49237',
  instruction_type: 'Cell-Level Manipulation',
  answer_position: 'F2:F295',
  answer_sheet: null,
  data_position: null,
};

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

test('SPREADSHEETBENCH constants pin the official payload source and instruction types', () => {
  assert.equal(SPREADSHEETBENCH_PAYLOAD_SCHEMA, 'operon.competitor-suites.spreadsheetbench-payload/v1');
  assert.deepEqual([...SPREADSHEETBENCH_INSTRUCTION_TYPES], [
    'Cell-Level Manipulation',
    'Sheet-Level Manipulation',
  ]);
  assert.equal(SPREADSHEETBENCH_SOURCE.dataset, 'KAKA22/SpreadsheetBench');
  assert.equal(SPREADSHEETBENCH_SOURCE.archive, 'spreadsheetbench_verified_400.tar.gz');
  assert.equal(SPREADSHEETBENCH_SOURCE.items, 400);
  assert.match(SPREADSHEETBENCH_SOURCE.archiveSha256, /^[0-9a-f]{64}$/);
  assert.match(SPREADSHEETBENCH_SOURCE.datasetJsonSha256, /^[0-9a-f]{64}$/);
});

test('normalizeSpreadsheetBenchItem normalizes numeric and dashed ids and optional fields', () => {
  const dashed = normalizeSpreadsheetBenchItem(ROW_DASHED, 0);
  assert.deepEqual({ ...dashed }, {
    id: '13-1',
    instruction: 'Combine the two sheets and sum the ranges.',
    spreadsheetPath: 'spreadsheet/13-1',
    instructionType: 'Sheet-Level Manipulation',
    answerPosition: "'RANGES'!A2:D20",
    answerSheet: 'LISTS',
    dataPosition: 'A1:D20',
    exclude: null,
  });
  assert.equal(Object.isFrozen(dashed), true);

  const numeric = normalizeSpreadsheetBenchItem(ROW_NUMERIC, 1);
  assert.equal(numeric.id, '49237');
  assert.equal(numeric.spreadsheetPath, 'spreadsheet/49237');
  assert.equal(numeric.answerSheet, null);
  assert.equal(numeric.dataPosition, null);
  assert.equal(numeric.exclude, null);

  const withNote = normalizeSpreadsheetBenchItem({
    ...ROW_NUMERIC,
    answer_sheet: '   ',
    exclude: 'ignore, initial file already passes verification',
  }, 2);
  assert.equal(withNote.answerSheet, null);
  assert.equal(withNote.exclude, 'ignore, initial file already passes verification');
});

test('normalizeSpreadsheetBenchItem refuses malformed rows and drifted paths', () => {
  const cases: readonly [unknown, string][] = [
    [null, 'object'],
    [{ ...ROW_NUMERIC, id: -1 }, 'negative id'],
    [{ ...ROW_NUMERIC, id: 1.5 }, 'fractional id'],
    [{ ...ROW_NUMERIC, id: '   ' }, 'blank id'],
    [{ ...ROW_NUMERIC, id: true }, 'boolean id'],
    [{ ...ROW_NUMERIC, instruction: '' }, 'blank instruction'],
    [{ ...ROW_NUMERIC, instruction: 7 }, 'non-string instruction'],
    [{ ...ROW_NUMERIC, spreadsheet_path: 'spreadsheet/1' }, 'path mismatch'],
    [{ ...ROW_NUMERIC, instruction_type: 'Pivot Table' }, 'unknown instruction type'],
    [{ ...ROW_NUMERIC, answer_position: '   ' }, 'blank answer position'],
    [{ ...ROW_NUMERIC, answer_position: 12 }, 'non-string answer position'],
    [{ ...ROW_NUMERIC, answer_sheet: 5 }, 'non-string answer sheet'],
    [{ ...ROW_NUMERIC, data_position: {} }, 'non-string data position'],
    [{ ...ROW_NUMERIC, exclude: [] }, 'non-string exclude'],
  ];
  for (const [row, label] of cases) {
    assert.equal(codeOf(rejection(() => normalizeSpreadsheetBenchItem(row, 0))), COMPETITOR_SUITE_ERRORS.INPUT, label);
  }
});

test('bindSkillOptSpreadsheetBenchPayload joins the split in pool order and reports excludes', () => {
  const payload = bindSkillOptSpreadsheetBenchPayload(pool(), [ROW_NUMERIC, {
    ...ROW_DASHED,
    exclude: 'golden has data validation dropdown set to a completely different value',
  }]);
  assert.equal(payload.schema, SPREADSHEETBENCH_PAYLOAD_SCHEMA);
  assert.equal(payload.dataset, 'spreadsheetbench');
  assert.equal(payload.split, 'test');
  assert.equal(payload.count, 2);
  assert.equal(payload.tableCount, 2);
  assert.deepEqual(payload.ids, ['13-1', '49237']);
  assert.deepEqual(payload.items.map((item) => item.id), ['13-1', '49237']);
  assert.deepEqual(payload.excludedIds, ['13-1']);
  assert.equal(Object.isFrozen(payload), true);
  assert.equal(Object.isFrozen(payload.items), true);
  assert.equal(Object.isFrozen(payload.excludedIds), true);
  assert.match(payload.digest, /^[0-9a-f]{64}$/);

  const reordered = bindSkillOptSpreadsheetBenchPayload(pool(), [{
    ...ROW_DASHED,
    exclude: 'golden has data validation dropdown set to a completely different value',
  }, ROW_NUMERIC]);
  assert.equal(reordered.digest, payload.digest);

  const changed = bindSkillOptSpreadsheetBenchPayload(pool(), [
    { ...ROW_DASHED, instruction: 'changed' },
    ROW_NUMERIC,
  ]);
  assert.notEqual(changed.digest, payload.digest);
  assert.deepEqual(changed.excludedIds, []);

  const withSibling = bindSkillOptSpreadsheetBenchPayload(pool(), [ROW_NUMERIC, {
    ...ROW_DASHED,
    exclude: 'golden has data validation dropdown set to a completely different value',
  }, {
    ...ROW_DASHED,
    id: '99999',
    spreadsheet_path: 'spreadsheet/99999',
    exclude: 'sibling split row',
  }]);
  assert.equal(withSibling.count, 2);
  assert.equal(withSibling.tableCount, 3);
  assert.equal(withSibling.digest, payload.digest);
  assert.deepEqual(withSibling.excludedIds, ['13-1']);

  const empty = bindSkillOptSpreadsheetBenchPayload(pool({ count: 0, ids: [] }), []);
  assert.equal(empty.count, 0);
  assert.equal(empty.tableCount, 0);
  assert.deepEqual(empty.excludedIds, []);
  assert.match(empty.digest, /^[0-9a-f]{64}$/);
});

test('bindSkillOptSpreadsheetBenchPayload refuses drifted coverage and wrong pools', () => {
  assert.equal(
    codeOf(rejection(() => bindSkillOptSpreadsheetBenchPayload(pool({ dataset: 'searchqa' }), [ROW_DASHED, ROW_NUMERIC]))),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.equal(
    codeOf(rejection(() => bindSkillOptSpreadsheetBenchPayload(
      { ...pool(), suite: 'skilllens' } as unknown as Parameters<typeof bindSkillOptSpreadsheetBenchPayload>[0],
      [ROW_DASHED, ROW_NUMERIC],
    ))),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.equal(
    codeOf(rejection(() => bindSkillOptSpreadsheetBenchPayload(pool(), [ROW_DASHED]))),
    COMPETITOR_SUITE_ERRORS.COUNT,
  );
  assert.equal(
    codeOf(rejection(() => bindSkillOptSpreadsheetBenchPayload(pool(), { 0: ROW_DASHED }))),
    COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.equal(
    codeOf(rejection(() => bindSkillOptSpreadsheetBenchPayload(pool(), [ROW_DASHED, { ...ROW_DASHED }]))),
    COMPETITOR_SUITE_ERRORS.DUPLICATE,
  );
  assert.equal(
    codeOf(rejection(() => bindSkillOptSpreadsheetBenchPayload(pool(), [
      ROW_DASHED,
      ROW_NUMERIC,
      { ...ROW_NUMERIC },
    ]))),
    COMPETITOR_SUITE_ERRORS.DUPLICATE,
  );
});
