import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITOR_SOURCE_REGISTRY, COMPETITOR_SUITE_ERRORS, OAK_LAB_SUITES, RRSI_LAB_SUITES,
  isLabSuiteSource, labSuiteNames, normalizeLabSuiteResult,
} from '../dist/index.js';

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return null;
};

// Case ids follow the suite assertion naming convention (`RRSI_...`,
// `OAK_...`); the exports below are the shapes a lab run produces.
const RRSI_EXPORT = {
  suite: 'rrsi',
  cases: [
    { id: 'RRSI_the_budget_table_is_four4_five3_seven2_and_the_last_round_is_two', passed: true },
    { id: 'RRSI_candidate_whose_edits_are_all_accused_is_rejected', passed: false },
  ],
};
const OAK_EXPORT = {
  suite: 'oak',
  cases: [{ id: 'OAK_frozen_kernel_has_one_kernel_id_across_three_ledgers', passed: true }],
};

test('the competitor registry pins repositories, licences and references', () => {
  assert.deepEqual([...RRSI_LAB_SUITES], ['rrsi', 'sacd', 'evolve', 'architecture']);
  assert.deepEqual([...OAK_LAB_SUITES], ['oak']);
  assert.equal(COMPETITOR_SOURCE_REGISTRY.skilllens.repository, 'microsoft/SkillLens');
  assert.equal(COMPETITOR_SOURCE_REGISTRY.skilllens.license, 'MIT');
  assert.equal(COMPETITOR_SOURCE_REGISTRY.skillopt.license, 'MIT');
  assert.equal(COMPETITOR_SOURCE_REGISTRY.resource2skill.repository, 'microsoft/Resource2Skill');
  assert.equal(COMPETITOR_SOURCE_REGISTRY.rrsi.repository, 'AgentiX-E/operon');
  assert.equal(COMPETITOR_SOURCE_REGISTRY.oak.repository, 'AgentiX-E/operon');
  assert.equal(labSuiteNames('rrsi').includes('sacd'), true);
  assert.equal(labSuiteNames('oak').includes('oak'), true);
  assert.equal(isLabSuiteSource('rrsi'), true);
  assert.equal(isLabSuiteSource('oak'), true);
  assert.equal(isLabSuiteSource('skilllens'), false);
  assert.equal(isLabSuiteSource(1), false);
});

test('normalizes lab suite exports and refuses drifted or empty evidence', () => {
  const rrsi = normalizeLabSuiteResult('rrsi', RRSI_EXPORT);
  assert.equal(rrsi.source, 'rrsi');
  assert.equal(rrsi.labSuite, 'rrsi');
  assert.equal(rrsi.total, 2);
  assert.equal(rrsi.passed, 1);
  assert.equal(rrsi.cases.length, 2);
  assert.equal(Object.isFrozen(rrsi.cases[0]), true);
  assert.match(rrsi.digest, /^[0-9a-f]{64}$/);
  assert.equal(normalizeLabSuiteResult('rrsi', RRSI_EXPORT).digest, rrsi.digest);
  assert.notEqual(normalizeLabSuiteResult('rrsi', {
    suite: 'rrsi',
    cases: [{ ...RRSI_EXPORT.cases[0], passed: false }, RRSI_EXPORT.cases[1]],
  }).digest, rrsi.digest);

  const sacd = normalizeLabSuiteResult('rrsi', { suite: 'sacd', cases: [{ id: 'SACD_a', passed: true }] });
  assert.equal(sacd.labSuite, 'sacd');
  const oak = normalizeLabSuiteResult('oak', OAK_EXPORT);
  assert.equal(oak.source, 'oak');
  assert.equal(oak.passed, 1);

  const INPUT = COMPETITOR_SUITE_ERRORS.INPUT;
  const COUNT = COMPETITOR_SUITE_ERRORS.COUNT;
  const DUPLICATE = COMPETITOR_SUITE_ERRORS.DUPLICATE;

  assert.equal(codeOf(() => normalizeLabSuiteResult('skilllens', RRSI_EXPORT)), INPUT);
  assert.equal(codeOf(() => normalizeLabSuiteResult('rrsi', null)), INPUT);
  assert.equal(codeOf(() => normalizeLabSuiteResult('rrsi', { cases: [] })), INPUT);
  assert.equal(codeOf(() => normalizeLabSuiteResult('rrsi', OAK_EXPORT)), INPUT);
  assert.equal(codeOf(() => normalizeLabSuiteResult('rrsi', { suite: 'rrsi', cases: {} })), INPUT);
  assert.equal(codeOf(() => normalizeLabSuiteResult('rrsi', { suite: 'rrsi', cases: [] })), COUNT);
  assert.equal(codeOf(() => normalizeLabSuiteResult('rrsi', { suite: 'rrsi', cases: [null] })), INPUT);
  assert.equal(codeOf(() => normalizeLabSuiteResult('rrsi', {
    suite: 'rrsi', cases: [{ id: ' ', passed: true }],
  })), INPUT);
  assert.equal(codeOf(() => normalizeLabSuiteResult('rrsi', {
    suite: 'rrsi', cases: [{ id: 'RRSI_x', passed: 1 }],
  })), INPUT);
  assert.equal(codeOf(() => normalizeLabSuiteResult('rrsi', {
    suite: 'rrsi', cases: [{ id: 'RRSI_x', passed: true }, { id: 'RRSI_x', passed: false }],
  })), DUPLICATE);
});
