import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITOR_SUITE_ERRORS, buildSkillLensManifest, isSkillLensBenchmark, normalizeSkillLensPool,
  skillLensPoolPath,
} from '../dist/index.js';

// Fixtures mirror the exact shapes published in microsoft/SkillLens
// data/test_pool/<benchmark>/testset_v1.json (retrieved 2026-12-25):
//   bfcl:            { ids: [...], count: 300 }
//   seal0:           { ids: [...], indices: [...], count: 54 }
//   alfworld:        { benchmark, split, source, count, items: [{ id, relative_gamefile, task_type }] }
//   spreadsheetbench:{ benchmark, split, source, description, count, items: [{ id, instruction }] }
//   swebench:        { benchmark, subset, split, source, seed, split_ratio, stratified_by, count, instance_ids }
const BFCL = {
  ids: ['multi_turn_long_context_1', 'multi_turn_long_context_107'],
  count: 2,
};
const SEAL0 = {
  ids: ['cdfc9ddabdf7', '0997e9e0fbe1'],
  indices: [0, 1],
  count: 2,
};
const ALFWORLD = {
  benchmark: 'alfworld',
  split: 'test',
  source: 'SkillReflection/ablation_splits/alfworld/2-1-7_seed42 (seed=42, ratio=2:1:7)',
  count: 2,
  items: [
    {
      id: 'test-0000',
      relative_gamefile: 'valid_unseen/look_at_obj_in_light-AlarmClock-None-DeskLamp-308/trial_T20190908_222917_366542',
      task_type: 'look_at_obj_in_light',
    },
    { id: 'test-0001', relative_gamefile: 'valid_unseen/pick-clean', task_type: 'pick_and_place' },
  ],
};
const SPREADSHEETBENCH = {
  benchmark: 'spreadsheetbench',
  split: 'test',
  source: 'spreadsheet-bench-skill-distill/data/spreadsheetbench_verified_400/dataset_test_subset_200_v2.json',
  description: 'Canonical 1:1 train/test split. 200 held-out test IDs.',
  count: 2,
  items: [{
    id: '13-1',
    instruction: "How can I combine data from a 'RANGES' sheet to a 'LISTS' sheet?",
  }, {
    id: 12307,
    instruction: 'Summarise the answer position column.',
  }],
};
const SWEBENCH = {
  benchmark: 'swebench',
  subset: 'verified',
  split: 'test',
  source: 'verified_split.json (SkillDistillBench)',
  seed: 42,
  split_ratio: '250:250',
  stratified_by: 'repo',
  count: 2,
  instance_ids: ['astropy__astropy-12907', 'astropy__astropy-13033'],
};

test('normalizes all five official SkillLens test pools with a content digest', () => {
  const bfcl = normalizeSkillLensPool('bfcl', BFCL);
  assert.equal(bfcl.suite, 'skilllens');
  assert.equal(bfcl.benchmark, 'bfcl');
  assert.equal(bfcl.split, 'test');
  assert.equal(bfcl.count, 2);
  assert.deepEqual([...bfcl.ids], BFCL.ids);
  assert.equal(bfcl.source, null);
  assert.equal(Object.isFrozen(bfcl), true);

  const seal0 = normalizeSkillLensPool('seal0', SEAL0);
  assert.equal(seal0.count, 2);
  assert.deepEqual([...seal0.ids], SEAL0.ids);

  const alfworld = normalizeSkillLensPool('alfworld', ALFWORLD);
  assert.equal(alfworld.split, 'test');
  assert.equal(alfworld.source, ALFWORLD.source);
  assert.deepEqual([...alfworld.ids], ['test-0000', 'test-0001']);

  const sheet = normalizeSkillLensPool('spreadsheetbench', SPREADSHEETBENCH);
  assert.deepEqual([...sheet.ids], ['13-1', '12307']);

  const swe = normalizeSkillLensPool('swebench', SWEBENCH);
  assert.equal(swe.split, 'test');
  assert.equal(swe.source, SWEBENCH.source);
  assert.deepEqual([...swe.ids], SWEBENCH.instance_ids);

  // The digest is a pure function of the normalized id set and split.
  const first = normalizeSkillLensPool('bfcl', BFCL).digest;
  const second = normalizeSkillLensPool('bfcl', { count: 2, ids: [...BFCL.ids] }).digest;
  assert.equal(first, second);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.notEqual(first, normalizeSkillLensPool('bfcl', { ids: ['other'], count: 1 }).digest);
  assert.equal(isSkillLensBenchmark('bfcl'), true);
  assert.equal(isSkillLensBenchmark('swe-bench'), false);
  assert.equal(isSkillLensBenchmark(7), false);
  assert.equal(skillLensPoolPath('alfworld'), 'data/test_pool/alfworld/testset_v1.json');
});

test('SkillLens adapters refuse unknown benchmarks and malformed payloads', () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return (error as { code?: string }).code;
    }
    return null;
  };
  const INPUT = COMPETITOR_SUITE_ERRORS.INPUT;
  const COUNT = COMPETITOR_SUITE_ERRORS.COUNT;
  const DUPLICATE = COMPETITOR_SUITE_ERRORS.DUPLICATE;

  assert.equal(code(() => normalizeSkillLensPool('humaneval', BFCL)), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('bfcl', null)), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('bfcl', { ids: 'not-a-list', count: 1 })), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('bfcl', { ids: ['a', '  '], count: 2 })), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('bfcl', { ids: ['a'], count: 2 })), COUNT);
  assert.equal(code(() => normalizeSkillLensPool('bfcl', { ids: [], count: 0 })), COUNT);
  assert.equal(code(() => normalizeSkillLensPool('bfcl', { ids: ['a'], count: -1 })), COUNT);
  assert.equal(code(() => normalizeSkillLensPool('bfcl', { ids: ['a', 'a'], count: 2 })), DUPLICATE);
  assert.equal(code(() => normalizeSkillLensPool('bfcl', { ids: ['a'], count: 1, split: '' })), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('bfcl', { ids: ['a'], count: 1, source: 7 })), INPUT);

  assert.equal(code(() => normalizeSkillLensPool('seal0', { ids: ['a'], count: 1 })), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('seal0', { ids: ['a'], indices: [0, 1], count: 1 })), COUNT);
  assert.equal(code(() => normalizeSkillLensPool('seal0', { ids: ['a'], indices: [-1], count: 1 })), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('seal0', { ids: ['a'], indices: [0.5], count: 1 })), INPUT);

  assert.equal(code(() => normalizeSkillLensPool('swebench', { count: 1 })), INPUT);

  assert.equal(code(() => normalizeSkillLensPool('alfworld', { count: 1, items: 'nope' })), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('alfworld', { count: 1, items: [null] })), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('alfworld', {
    count: 1, items: [{ id: 'a', task_type: 'look' }],
  })), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('alfworld', {
    count: 1, items: [{ id: 'a', relative_gamefile: 'g' }],
  })), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('spreadsheetbench', {
    count: 1, items: [{ id: '13-1' }],
  })), INPUT);
  assert.equal(code(() => normalizeSkillLensPool('spreadsheetbench', {
    count: 2, items: [{ id: '13-1', instruction: 'do it' }],
  })), COUNT);
});

test('buildSkillLensManifest requires exactly the five benchmarks and sums counts', () => {
  const manifest = buildSkillLensManifest({
    alfworld: ALFWORLD,
    bfcl: BFCL,
    seal0: SEAL0,
    spreadsheetbench: SPREADSHEETBENCH,
    swebench: SWEBENCH,
  });
  assert.equal(manifest.suite, 'skilllens');
  assert.equal(manifest.total, 2 + 2 + 2 + 2 + 2);
  assert.equal(manifest.benchmarks.bfcl.count, 2);
  assert.match(manifest.digest, /^[0-9a-f]{64}$/);
  const again = buildSkillLensManifest({
    swebench: SWEBENCH,
    spreadsheetbench: SPREADSHEETBENCH,
    seal0: SEAL0,
    bfcl: BFCL,
    alfworld: ALFWORLD,
  });
  assert.equal(again.digest, manifest.digest);

  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return (error as { code?: string }).code;
    }
    return null;
  };
  assert.equal(code(() => buildSkillLensManifest(null)), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(code(() => buildSkillLensManifest({
    alfworld: ALFWORLD, bfcl: BFCL, seal0: SEAL0, spreadsheetbench: SPREADSHEETBENCH,
  })), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(code(() => buildSkillLensManifest({
    alfworld: ALFWORLD, bfcl: BFCL, seal0: SEAL0, spreadsheetbench: SPREADSHEETBENCH, swebench: SWEBENCH,
    extra: BFCL,
  })), COMPETITOR_SUITE_ERRORS.INPUT);
});
