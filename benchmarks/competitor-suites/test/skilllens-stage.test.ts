import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITOR_SUITE_ERRORS, CompetitorSuiteError, SKILLLENS_STAGE_BRIEF, SKILLLENS_STAGE_DOMAIN,
  SKILLLENS_STAGE_EXPERIENCE_MODES, SKILLLENS_STAGE_EXTRACTORS, SKILLLENS_STAGE_SCHEMA,
  SKILLLENS_EXTRACTOR_MODEL_MAX_CHARS, SKILLLENS_SKILL_MAX_CHARS,
  buildSkillLensExtractionMessages, buildSkillLensRolloutSummary, buildSkillLensStageCells,
  buildSkillLensStageReport, composeSkillSystemPrompt, normalizeExtractedSkill,
  normalizeSkillLensExtractorModel, normalizeSkillLensStageExperience, normalizeSkillLensStageExtractor,
  skillLensExtractionDigest,
} from '../dist/index.js';

const codeOf = (error: unknown): string | null =>
  error instanceof CompetitorSuiteError ? error.code : null;

const SKILL = 'Before answering, list every call the user request needs, carry earlier values '
  + 'forward and execute each remaining call.';

test('normalizeSkillLensStageExtractor treats none as off and rejects unknown names', () => {
  assert.equal(normalizeSkillLensStageExtractor(undefined), null);
  assert.equal(normalizeSkillLensStageExtractor(null), null);
  assert.equal(normalizeSkillLensStageExtractor('  none '), null);
  assert.equal(normalizeSkillLensStageExtractor(''), null);
  assert.deepEqual([...SKILLLENS_STAGE_EXTRACTORS], ['e1-procedure', 'e2-checklist']);
  assert.equal(normalizeSkillLensStageExtractor(' e1-procedure '), 'e1-procedure');
  assert.equal(normalizeSkillLensStageExtractor('e2-checklist'), 'e2-checklist');
  assert.equal(codeOf((() => { try { normalizeSkillLensStageExtractor(7); } catch (e) { return e; } })()),
    COMPETITOR_SUITE_ERRORS.INPUT);
  assert.throws(
    () => normalizeSkillLensStageExtractor('e3-unknown'),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
});

test('extraction messages pin one instruction plus the public brief and digest deterministically', () => {
  const e1 = buildSkillLensExtractionMessages('e1-procedure');
  const e2 = buildSkillLensExtractionMessages('e2-checklist');
  assert.equal(e1.length, 2);
  assert.deepEqual(e1.map((message) => message.role), ['system', 'user']);
  assert.match(e1[0]!.content, /skill extractor/);
  assert.match(e2[0]!.content, /numbered pre-reply checklist/);
  assert.equal(e1[1]!.content, SKILLLENS_STAGE_BRIEF);
  assert.equal(e2[1]!.content, SKILLLENS_STAGE_BRIEF);
  assert.match(SKILLLENS_STAGE_BRIEF, /multi_turn_miss_param/);
  assert.equal(Object.isFrozen(e1), true);
  assert.equal(Object.isFrozen(e1[0]), true);
  const d1 = skillLensExtractionDigest('e1-procedure');
  const d2 = skillLensExtractionDigest('e2-checklist');
  assert.match(d1, /^[0-9a-f]{64}$/);
  assert.notEqual(d1, d2);
  assert.equal(skillLensExtractionDigest(' e1-procedure '), d1);
  assert.throws(
    () => buildSkillLensExtractionMessages('none'),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.throws(
    () => skillLensExtractionDigest('none'),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
});

test('normalizeExtractedSkill trims, strips one fence and bounds the length', () => {
  const fenced = `\`\`\`text\n  ${SKILL}  \n\`\`\``;
  const skill = normalizeExtractedSkill(fenced);
  assert.equal(skill.text, SKILL);
  assert.equal(skill.chars, SKILL.length);
  assert.match(skill.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(skill), true);
  assert.equal(normalizeExtractedSkill(`  ${SKILL}\n`).digest, skill.digest);
  assert.equal(codeOf((() => { try { normalizeExtractedSkill(42); } catch (e) { return e; } })()),
    COMPETITOR_SUITE_ERRORS.INPUT);
  assert.throws(
    () => normalizeExtractedSkill('too short'),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.throws(
    () => normalizeExtractedSkill('a'.repeat(SKILLLENS_SKILL_MAX_CHARS + 1)),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
});

test('composeSkillSystemPrompt appends the skill to the baseline prompt only', () => {
  assert.equal(composeSkillSystemPrompt('  BASE RULES \n', SKILL), `BASE RULES\n\n${SKILL}`);
  assert.equal(composeSkillSystemPrompt(null, SKILL), SKILL);
  assert.equal(composeSkillSystemPrompt(undefined, SKILL), SKILL);
  assert.equal(composeSkillSystemPrompt('   ', SKILL), SKILL);
  assert.throws(
    () => composeSkillSystemPrompt(11, SKILL),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.throws(
    () => composeSkillSystemPrompt('BASE', 'short'),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
});

test('buildSkillLensStageCells maps paired accuracies to rounded deltas and refuses bad grids', () => {
  const cells = buildSkillLensStageCells([
    { target: 'deepseek-chat', extractor: 'e1-procedure', withSkillAccuracy: 0.9, baselineAccuracy: 0.8 },
    { target: 'deepseek-reasoner', extractor: 'e2-checklist', domain: 'other', withSkillAccuracy: 0.5, baselineAccuracy: 0.75 },
  ]);
  assert.deepEqual(cells.map((cell) => ({ ...cell })), [
    { domain: SKILLLENS_STAGE_DOMAIN, extractor: 'e1-procedure', target: 'deepseek-chat', delta: 0.1 },
    { domain: 'other', extractor: 'e2-checklist', target: 'deepseek-reasoner', delta: -0.25 },
  ]);
  assert.equal(Object.isFrozen(cells), true);
  assert.equal(Object.isFrozen(cells[0]), true);

  const rejectsInput = (runs: unknown, code: string = COMPETITOR_SUITE_ERRORS.INPUT) => {
    assert.throws(() => buildSkillLensStageCells(runs), (error: unknown) => codeOf(error) === code);
  };
  rejectsInput([]);
  rejectsInput('nope');
  rejectsInput([null]);
  rejectsInput([{ extractor: 'e1-procedure', withSkillAccuracy: 0.5, baselineAccuracy: 0.5 }]);
  rejectsInput([{ target: 't', extractor: 'none', withSkillAccuracy: 0.5, baselineAccuracy: 0.5 }]);
  rejectsInput([{ target: 't', extractor: 'e1-procedure', domain: '', withSkillAccuracy: 0.5, baselineAccuracy: 0.5 }]);
  rejectsInput([{ target: 't', extractor: 'e1-procedure', withSkillAccuracy: '0.5', baselineAccuracy: 0.5 }]);
  rejectsInput([{ target: 't', extractor: 'e1-procedure', withSkillAccuracy: 1.5, baselineAccuracy: 0.5 }]);
  rejectsInput([{ target: 't', extractor: 'e1-procedure', withSkillAccuracy: 0.5, baselineAccuracy: -0.1 }]);
  rejectsInput([{ target: 't', extractor: 'e1-procedure', withSkillAccuracy: Number.NaN, baselineAccuracy: 0.5 }]);
  rejectsInput([
    { target: 't', extractor: 'e1-procedure', withSkillAccuracy: 0.5, baselineAccuracy: 0.5 },
    { target: 't', extractor: 'e1-procedure', withSkillAccuracy: 0.6, baselineAccuracy: 0.5 },
  ], COMPETITOR_SUITE_ERRORS.DUPLICATE);
});

test('buildSkillLensStageReport yields EE and TE over the delta grid', () => {
  const report = buildSkillLensStageReport([
    { target: 't1', extractor: 'e1-procedure', withSkillAccuracy: 0.875, baselineAccuracy: 0.75 },
    { target: 't2', extractor: 'e1-procedure', withSkillAccuracy: 0.625, baselineAccuracy: 0.375 },
    { target: 't1', extractor: 'e2-checklist', withSkillAccuracy: 0.5, baselineAccuracy: 0.75 },
    { target: 't2', extractor: 'e2-checklist', withSkillAccuracy: 0.375, baselineAccuracy: 0.375 },
  ]);
  assert.equal(report.schema, SKILLLENS_STAGE_SCHEMA);
  assert.equal(report.metricsSchema, 'operon.competitor-suites.skilllens-stage-metrics/v1');
  assert.equal(report.cells.length, 4);
  assert.deepEqual(report.metrics.domains, [SKILLLENS_STAGE_DOMAIN]);
  assert.equal(report.metrics.cells, 4);
  const ee = report.metrics.extractionEfficacy.map((entry) => [entry.extractor, entry.targets, entry.delta]);
  assert.deepEqual(ee, [
    ['e1-procedure', 2, 0.1875],
    ['e2-checklist', 2, -0.125],
  ]);
  const te = report.metrics.targetEvolvability.map((entry) => [entry.target, entry.extractors, entry.delta]);
  assert.deepEqual(te, [
    ['t1', 2, -0.0625],
    ['t2', 2, 0.125],
  ]);
  assert.equal(Object.isFrozen(report), true);
  assert.match(report.metrics.digest, /^[0-9a-f]{64}$/);
  assert.throws(
    () => buildSkillLensStageReport([]),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
});

const ROLLOUT_REPORT = {
  schema: 'operon.benchmark.competitor-suites/v1',
  status: 'completed',
  result: {
    arm: {
      attempted: 5,
      passed: 2,
      failed: 3,
      notRun: 0,
      accuracy: 0.4,
      categories: {
        multi_turn_miss_param: { total: 2, passed: 1, failed: 1 },
        multi_turn_long_context: { total: 3, passed: 1, failed: 2 },
      },
      failures: [
        {
          id: 'multi_turn_long_context_1',
          errorType: 'multi_turn:instance_state_mismatch',
          errors: ['Model instance for TradingBot does not match the state with ground truth instance.'],
        },
        { id: 'multi_turn_miss_param_1', errorType: 'multi_turn:empty_turn_model_response', errors: [42] },
        { id: 'multi_turn_long_context_2', errorType: 'multi_turn:instance_state_mismatch' },
      ],
    },
  },
};

test('normalizeSkillLensExtractorModel treats blank as coupled and bounds the id', () => {
  assert.equal(normalizeSkillLensExtractorModel(undefined), null);
  assert.equal(normalizeSkillLensExtractorModel(null), null);
  assert.equal(normalizeSkillLensExtractorModel('   '), null);
  assert.equal(normalizeSkillLensExtractorModel(' deepseek-chat '), 'deepseek-chat');
  assert.equal(
    normalizeSkillLensExtractorModel('m'.repeat(SKILLLENS_EXTRACTOR_MODEL_MAX_CHARS)),
    'm'.repeat(SKILLLENS_EXTRACTOR_MODEL_MAX_CHARS),
  );
  assert.throws(
    () => normalizeSkillLensExtractorModel(7),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.throws(
    () => normalizeSkillLensExtractorModel('m'.repeat(SKILLLENS_EXTRACTOR_MODEL_MAX_CHARS + 1)),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
});

test('normalizeSkillLensStageExperience defaults to brief and accepts rollout-summary', () => {
  assert.deepEqual([...SKILLLENS_STAGE_EXPERIENCE_MODES], ['brief', 'rollout-summary']);
  assert.equal(normalizeSkillLensStageExperience(undefined), 'brief');
  assert.equal(normalizeSkillLensStageExperience(null), 'brief');
  assert.equal(normalizeSkillLensStageExperience(''), 'brief');
  assert.equal(normalizeSkillLensStageExperience('  brief '), 'brief');
  assert.equal(normalizeSkillLensStageExperience(' rollout-summary '), 'rollout-summary');
  assert.throws(
    () => normalizeSkillLensStageExperience('traces'),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
  assert.throws(
    () => normalizeSkillLensStageExperience(12),
    (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
  );
});

test('buildSkillLensRolloutSummary digests counts and failure types without task ids', () => {
  const summary = buildSkillLensRolloutSummary(ROLLOUT_REPORT);
  assert.match(summary.digest, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(summary), true);
  assert.equal(Object.isFrozen(summary.failureTypes), true);
  assert.deepEqual({ ...summary.failureTypes }, {
    'multi_turn:instance_state_mismatch': 2,
    'multi_turn:empty_turn_model_response': 1,
  });
  assert.match(summary.text, /attempted 5, passed 2, failed 3, notRun 0, accuracy 0\.4000\./);
  assert.match(summary.text, /category multi_turn_long_context: 1\/3 passed, 2 failed\./);
  assert.match(summary.text, /category multi_turn_miss_param: 1\/2 passed, 1 failed\./);
  assert.match(summary.text, /failure types: multi_turn:instance_state_mismatch x2, multi_turn:empty_turn_model_response x1\./);
  assert.match(summary.text, /- multi_turn:instance_state_mismatch: Model instance for TradingBot/);
  assert.doesNotMatch(summary.text, /multi_turn_long_context_1/);
  assert.equal(buildSkillLensRolloutSummary(ROLLOUT_REPORT.result).digest, summary.digest);

  const empty = buildSkillLensRolloutSummary({
    arm: { attempted: 0, passed: 0, failed: 0, notRun: 0, accuracy: null, categories: { x: { total: 0, passed: 0, failed: 0 } }, failures: [] },
  });
  assert.match(empty.text, /accuracy n\/a\./);
  assert.match(empty.text, /failure types: none\./);
  assert.doesNotMatch(empty.text, /failure examples/);

  const noErrors = buildSkillLensRolloutSummary({
    arm: {
      attempted: 1, passed: 0, failed: 1, notRun: 0, accuracy: 0,
      categories: { x: { total: 1, passed: 0, failed: 1 } },
      failures: [{ errorType: 'z' }, { errorType: 'a' }],
    },
  });
  assert.match(noErrors.text, /failure types: a x1, z x1\./);
  assert.doesNotMatch(noErrors.text, /failure examples/);

  const rejects = (report: unknown) => {
    assert.throws(
      () => buildSkillLensRolloutSummary(report),
      (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT,
    );
  };
  rejects(null);
  rejects({});
  rejects({ arm: 'x' });
  rejects({ arm: {} });
  rejects({ arm: { categories: {}, failures: [] } });
  rejects({ arm: { attempted: 1, passed: 1, failed: 0, notRun: 0, accuracy: 1, categories: {}, failures: 'x' } });
  rejects({ arm: { attempted: 1, passed: 1, failed: 0, notRun: 0, accuracy: '1', categories: {}, failures: [] } });
  rejects({ arm: { attempted: 1, passed: 1, failed: 0, notRun: 0, accuracy: 1, categories: { x: 5 }, failures: [] } });
  rejects({ arm: { attempted: 1, passed: 1, failed: 0, notRun: 0, accuracy: 1, categories: { x: { total: -1, passed: 1, failed: 0 } }, failures: [] } });
  rejects({ arm: { attempted: 1, passed: 1, failed: 0, notRun: 0, accuracy: 1, categories: {}, failures: [5] } });
  rejects({ arm: { attempted: 1, passed: 1, failed: 0, notRun: 0, accuracy: 1, categories: {}, failures: [{ errors: [] }] } });
});

test('rollout-summary experience appends the digest to the brief and changes the extraction digest', () => {
  const summary = buildSkillLensRolloutSummary(ROLLOUT_REPORT);
  const brief = buildSkillLensExtractionMessages('e1-procedure');
  const briefDigest = skillLensExtractionDigest('e1-procedure');
  assert.equal(skillLensExtractionDigest('e1-procedure', 'brief'), briefDigest);
  assert.equal(skillLensExtractionDigest('e1-procedure', { mode: 'brief', summary: null }), briefDigest);
  assert.equal(skillLensExtractionDigest('e1-procedure', { mode: 'brief', summary: '' }), briefDigest);

  const withSummary = buildSkillLensExtractionMessages('e1-procedure', {
    mode: 'rollout-summary',
    summary: `  ${summary.text}  `,
  });
  assert.equal(withSummary[1]!.content, `${SKILLLENS_STAGE_BRIEF}\n\nObserved rollout summary:\n${summary.text}`);
  assert.notDeepEqual(withSummary, brief);
  const summaryDigest = skillLensExtractionDigest('e1-procedure', {
    mode: 'rollout-summary',
    summary: summary.text,
  });
  assert.notEqual(summaryDigest, briefDigest);
  assert.equal(
    skillLensExtractionDigest('e1-procedure', { mode: 'rollout-summary', summary: summary.text }),
    summaryDigest,
  );

  const rejects = (fn: () => unknown) => {
    assert.throws(fn, (error: unknown) => codeOf(error) === COMPETITOR_SUITE_ERRORS.INPUT);
  };
  rejects(() => buildSkillLensExtractionMessages('e1-procedure', { mode: 'rollout-summary' }));
  rejects(() => buildSkillLensExtractionMessages('e1-procedure', { mode: 'rollout-summary', summary: '  ' }));
  rejects(() => buildSkillLensExtractionMessages('e1-procedure', { mode: 'rollout-summary', summary: 42 }));
  rejects(() => buildSkillLensExtractionMessages('e1-procedure', { mode: 'brief', summary: 'extra' }));
  rejects(() => buildSkillLensExtractionMessages('e1-procedure', 'rollout-summary'));
  rejects(() => buildSkillLensExtractionMessages('e1-procedure', 'unknown-mode'));
  rejects(() => skillLensExtractionDigest('e1-procedure', 5));
});
