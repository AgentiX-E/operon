import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITOR_SUITE_ERRORS, assertSkillOptDisjoint, isSkillOptDataset, isSkillOptSplit,
  normalizeSkillOptManifest, normalizeSkillOptSplit, skillOptItemsPath, skillOptManifestPath,
} from '../dist/index.js';

// Fixtures mirror the official microsoft/SkillOpt data layout:
//   data/spreadsheetbench_id_split/split_manifest.json (retrieved 2026-12-25)
//   data/spreadsheetbench_id_split/<split>/items.json
const MANIFEST = {
  benchmark: 'SpreadsheetBench',
  manifest_type: 'id_split',
  source_repo: 'KAKA22/SpreadsheetBench',
  source_repo_type: 'dataset',
  source_url: 'https://huggingface.co/datasets/KAKA22/SpreadsheetBench',
  source_revision: 'ab0b742b0fc95b946f212d80ac7771b5531272e4',
  source_file: 'spreadsheetbench_verified_400.tar.gz',
  source_split_name: 'spreadsheetbench_split',
  counts: { train: 80, val: 40, test: 280 },
  item_fields: ['id', 'spreadsheet_path', 'instruction_type'],
  notes: ['This is a split manifest, not the full SpreadsheetBench payload.'],
};
const MINI_MANIFEST = {
  ...MANIFEST,
  counts: { train: 1, val: 1, test: 1 },
};
const TRAIN = [{
  id: '52532',
  spreadsheet_path: 'spreadsheet/52532',
  instruction_type: 'Cell-Level Manipulation',
}];
const VAL = [{
  id: '10655',
  spreadsheet_path: 'spreadsheet/10655',
  instruction_type: 'Cell-Level Manipulation',
}];
const TEST = [{
  id: '18312',
  spreadsheet_path: 'spreadsheet/18312',
  instruction_type: 'Sheet-Level Manipulation',
}];

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return null;
};

test('normalizes the official SkillOpt manifest and split item lists', () => {
  const manifest = normalizeSkillOptManifest('spreadsheetbench', MANIFEST);
  assert.equal(manifest.suite, 'skillopt');
  assert.equal(manifest.dataset, 'spreadsheetbench');
  assert.equal(manifest.benchmark, 'SpreadsheetBench');
  assert.equal(manifest.manifestType, 'id_split');
  assert.equal(manifest.sourceRepo, 'KAKA22/SpreadsheetBench');
  assert.equal(manifest.sourceRevision, 'ab0b742b0fc95b946f212d80ac7771b5531272e4');
  const pathSplit = normalizeSkillOptManifest('alfworld', {
    benchmark: 'ALFWorld',
    manifest_type: 'path_split',
    source_repo: 'alfworld/alfworld',
    counts: { train: 39, val: 18, test: 134 },
    item_fields: ['id', 'gamefile', 'task_type'],
    path_root: 'json_2.1.1',
  });
  assert.equal(pathSplit.manifestType, 'path_split');
  assert.equal(pathSplit.sourceRevision, null);
  assert.equal(pathSplit.counts.test, 134);
  assert.match(pathSplit.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(manifest.counts, { train: 80, val: 40, test: 280 });
  assert.deepEqual([...manifest.itemFields], ['id', 'spreadsheet_path', 'instruction_type']);
  assert.match(manifest.digest, /^[0-9a-f]{64}$/);

  const mini = normalizeSkillOptManifest('spreadsheetbench', MINI_MANIFEST);
  const train = normalizeSkillOptSplit(mini, 'train', TRAIN);
  const val = normalizeSkillOptSplit(mini, 'val', VAL);
  const test = normalizeSkillOptSplit(mini, 'test', TEST);
  assert.equal(train.suite, 'skillopt');
  assert.equal(train.dataset, 'spreadsheetbench');
  assert.equal(train.split, 'train');
  assert.equal(train.count, 1);
  assert.deepEqual([...test.ids], ['18312']);
  assert.match(test.digest, /^[0-9a-f]{64}$/);
  // Split digests bind to the manifest digest, so a changed manifest changes them.
  assert.notEqual(train.digest, normalizeSkillOptSplit(
    normalizeSkillOptManifest('spreadsheetbench', { ...MINI_MANIFEST, source_revision: 'other' }),
    'train',
    TRAIN,
  ).digest);

  // Scalar item fields accept numbers and booleans as well as strings.
  const typed = normalizeSkillOptManifest('spreadsheetbench', {
    ...MINI_MANIFEST,
    item_fields: ['id', 'spreadsheet_path', 'instruction_type', 'turns', 'pinned'],
  });
  const withTyped = normalizeSkillOptSplit(typed, 'train', [{
    id: '52532',
    spreadsheet_path: 'spreadsheet/52532',
    instruction_type: 'Cell-Level Manipulation',
    turns: 2,
    pinned: true,
  }]);
  assert.equal(withTyped.count, 1);

  assertSkillOptDisjoint([train, val, test]);

  assert.equal(isSkillOptDataset('spreadsheetbench'), true);
  assert.equal(isSkillOptDataset('humaneval'), false);
  assert.equal(isSkillOptSplit('test'), true);
  assert.equal(isSkillOptSplit('holdout'), false);
  assert.equal(
    skillOptManifestPath('spreadsheetbench'),
    'data/spreadsheetbench_id_split/split_manifest.json',
  );
  assert.equal(skillOptItemsPath('alfworld', 'val'), 'data/alfworld_path_split/val/items.json');
});

test('SkillOpt manifest validation refuses drift, malformed counts and unknown fields', () => {
  const INPUT = COMPETITOR_SUITE_ERRORS.INPUT;
  const COUNT = COMPETITOR_SUITE_ERRORS.COUNT;
  const DUPLICATE = COMPETITOR_SUITE_ERRORS.DUPLICATE;

  assert.equal(codeOf(() => normalizeSkillOptManifest('humaneval', MANIFEST)), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', null)), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, manifest_type: 'random_split',
  })), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, manifest_type: undefined,
  })), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, benchmark: '',
  })), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, source_repo: 7,
  })), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, source_revision: '   ',
  })), INPUT);

  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, counts: { train: 80, val: 40 },
  })), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, counts: { train: 80, val: 40, test: 280, extra: 1 },
  })), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, counts: { train: -1, val: 40, test: 280 },
  })), COUNT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, counts: { train: 80, val: 40, test: 0 },
  })), COUNT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, counts: null,
  })), COUNT);

  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, item_fields: 'id',
  })), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, item_fields: ['spreadsheet_path'],
  })), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptManifest('spreadsheetbench', {
    ...MANIFEST, item_fields: ['id', 'id'],
  })), DUPLICATE);
});

test('SkillOpt split validation refuses count drift, malformed items and overlap', () => {
  const mini = normalizeSkillOptManifest('spreadsheetbench', MINI_MANIFEST);
  const INPUT = COMPETITOR_SUITE_ERRORS.INPUT;
  const COUNT = COMPETITOR_SUITE_ERRORS.COUNT;
  const DUPLICATE = COMPETITOR_SUITE_ERRORS.DUPLICATE;
  const OVERLAP = COMPETITOR_SUITE_ERRORS.OVERLAP;

  assert.equal(codeOf(() => normalizeSkillOptSplit(mini, 'holdout', TRAIN)), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptSplit(mini, 'train', {})), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptSplit(mini, 'train', [...TRAIN, ...TRAIN])), COUNT);
  assert.equal(codeOf(() => normalizeSkillOptSplit(mini, 'train', [null])), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptSplit(mini, 'train', [{
    id: '52532', spreadsheet_path: '', instruction_type: 'Cell-Level Manipulation',
  }])), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptSplit(mini, 'train', [{
    id: '52532', spreadsheet_path: 'spreadsheet/52532',
  }])), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptSplit(mini, 'train', [{
    id: '52532', spreadsheet_path: 'spreadsheet/52532', instruction_type: { nested: true },
  }])), INPUT);
  assert.equal(codeOf(() => normalizeSkillOptSplit(mini, 'train', [{
    id: '', spreadsheet_path: 'spreadsheet/52532', instruction_type: 'Cell-Level Manipulation',
  }])), INPUT);

  const typed = normalizeSkillOptManifest('spreadsheetbench', {
    ...MINI_MANIFEST,
    counts: { train: 1, val: 1, test: 2 },
    item_fields: ['id', 'spreadsheet_path', 'instruction_type', 'turns'],
  });
  assert.equal(codeOf(() => normalizeSkillOptSplit(typed, 'train', [{
    id: '1', spreadsheet_path: 's', instruction_type: 'i', turns: Number.NaN,
  }])), INPUT);

  assert.equal(codeOf(() => normalizeSkillOptSplit(typed, 'test', [{
    id: 'a', spreadsheet_path: 's', instruction_type: 'i', turns: 1,
  }, {
    id: 'a', spreadsheet_path: 's', instruction_type: 'i', turns: 1,
  }])), DUPLICATE);

  const train = normalizeSkillOptSplit(mini, 'train', TRAIN);
  const clash = { ...VAL[0], id: '52532' };
  const val = normalizeSkillOptSplit(mini, 'val', [clash]);
  assert.equal(codeOf(() => assertSkillOptDisjoint([train, val])), OVERLAP);
  assert.equal(codeOf(() => assertSkillOptDisjoint([train, train])), INPUT);

  // A duplicate id inside one split does not look like a cross-split overlap.
  const dupA = { suite: 'skillopt' as const, dataset: 'spreadsheetbench' as const, split: 'train' as const,
    count: 2, ids: ['x', 'x'], digest: 'd' };
  assert.equal(codeOf(() => assertSkillOptDisjoint([dupA])), null);
});
