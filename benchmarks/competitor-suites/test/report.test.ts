import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITOR_REPORT_SCHEMA, COMPETITOR_SUITE_ERRORS, WILSON_Z_95, buildCompetitorReport,
  exactSignTest, normalizeCompetitorRecord, pairedSuiteDelta, renderCompetitorReport, wilsonInterval,
} from '../dist/index.js';
import type { CompetitorReport } from '../dist/index.js';

const RECORDS = [
  { suite: 'skilllens', taskId: 'alfworld/test-0000', passed: true, tokens: 1000, costCny: 0.2, score: 0.8 },
  { suite: 'skilllens', taskId: 'alfworld/test-0001', passed: false, tokens: 500, costCny: 0.1 },
  { suite: 'skillopt', taskId: '18312', passed: true },
];

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return null;
};

test('buildCompetitorReport aggregates per-suite pass rates, Wilson intervals, tokens and cost', () => {
  const report = buildCompetitorReport(RECORDS);
  assert.equal(report.schema, COMPETITOR_REPORT_SCHEMA);
  assert.equal(report.total, 3);
  assert.equal(report.passed, 2);
  assert.match(report.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(report.suites.map((suite) => suite.suite), ['skilllens', 'skillopt']);

  const lens = report.suites[0]!;
  assert.equal(lens.total, 2);
  assert.equal(lens.passed, 1);
  assert.equal(lens.passRate, 0.5);
  assert.ok(Math.abs(lens.wilsonLower - 0.0945) < 0.001);
  assert.ok(Math.abs(lens.wilsonUpper - 0.9055) < 0.001);
  assert.equal(lens.tokens, 1500);
  assert.ok(Math.abs(lens.costCny - 0.3) < 1e-9);
  assert.ok(Math.abs(lens.passRatePerKToken! - 0.5 / 1.5) < 1e-12);
  assert.ok(Math.abs(lens.meanScore - 0.4) < 1e-12);

  const opt = report.suites[1]!;
  assert.equal(opt.passRate, 1);
  assert.equal(opt.tokens, 0);
  assert.equal(opt.costCny, 0);
  assert.equal(opt.passRatePerKToken, null);
  assert.equal(opt.meanScore, 1);

  // Deterministic across input order.
  assert.equal(buildCompetitorReport([...RECORDS].reverse()).digest, report.digest);

  // Normalizing a record fills absent optional metrics with null.
  const bare = normalizeCompetitorRecord({ suite: 'rrsi', taskId: 'RRSI_a', passed: false });
  assert.equal(bare.score, null);
  assert.equal(bare.tokens, null);
  assert.equal(bare.costCny, null);
  assert.equal(Object.isFrozen(bare), true);
  const zero = normalizeCompetitorRecord({
    suite: 'rrsi', taskId: 'RRSI_b', passed: true, score: 0, tokens: 0, costCny: 0,
  });
  assert.equal(zero.score, 0);
  assert.equal(zero.tokens, 0);
  assert.equal(zero.costCny, 0);
});

test('report records and paired deltas refuse malformed, duplicate and unpaired inputs', () => {
  const REPORT = COMPETITOR_SUITE_ERRORS.REPORT;

  assert.equal(codeOf(() => buildCompetitorReport('nope')), REPORT);
  assert.equal(codeOf(() => buildCompetitorReport([])), REPORT);
  assert.equal(codeOf(() => buildCompetitorReport([null])), REPORT);
  assert.equal(codeOf(() => buildCompetitorReport([{ suite: '', taskId: 't', passed: true }])), REPORT);
  assert.equal(codeOf(() => buildCompetitorReport([{ suite: 's', passed: true }])), REPORT);
  assert.equal(codeOf(() => buildCompetitorReport([{ suite: 's', taskId: 't', passed: 'yes' }])), REPORT);
  assert.equal(codeOf(() => normalizeCompetitorRecord({ suite: 's', taskId: 't', passed: true, score: 'x' })), REPORT);
  assert.equal(codeOf(() => normalizeCompetitorRecord({ suite: 's', taskId: 't', passed: true, score: Number.NaN })), REPORT);
  assert.equal(codeOf(() => normalizeCompetitorRecord({ suite: 's', taskId: 't', passed: true, score: -0.1 })), REPORT);
  assert.equal(codeOf(() => normalizeCompetitorRecord({ suite: 's', taskId: 't', passed: true, score: 1.2 })), REPORT);
  assert.equal(codeOf(() => normalizeCompetitorRecord({ suite: 's', taskId: 't', passed: true, tokens: -1 })), REPORT);
  assert.equal(codeOf(() => normalizeCompetitorRecord({ suite: 's', taskId: 't', passed: true, tokens: 1.5 })), REPORT);
  assert.equal(codeOf(() => normalizeCompetitorRecord({ suite: 's', taskId: 't', passed: true, tokens: 'x' })), REPORT);
  assert.equal(codeOf(() => normalizeCompetitorRecord({ suite: 's', taskId: 't', passed: true, costCny: 'x' })), REPORT);
  assert.equal(codeOf(() => normalizeCompetitorRecord({ suite: 's', taskId: 't', passed: true, costCny: Number.NaN })), REPORT);
  assert.equal(codeOf(() => normalizeCompetitorRecord({ suite: 's', taskId: 't', passed: true, costCny: -1 })), REPORT);
  assert.equal(codeOf(() => buildCompetitorReport([
    { suite: 's', taskId: 't', passed: true },
    { suite: 's', taskId: 't', passed: false },
  ])), REPORT);

  assert.equal(codeOf(() => wilsonInterval(1, 1.5)), REPORT);
  assert.equal(codeOf(() => wilsonInterval(1, 0)), REPORT);
  assert.equal(codeOf(() => wilsonInterval(1.5, 2)), REPORT);
  assert.equal(codeOf(() => wilsonInterval(-1, 2)), REPORT);
  assert.equal(codeOf(() => wilsonInterval(3, 2)), REPORT);
  const boundedLow = wilsonInterval(0, 1);
  const boundedHigh = wilsonInterval(1, 1);
  assert.equal(boundedLow.lower, 0);
  assert.equal(boundedHigh.upper, 1);
  assert.ok(WILSON_Z_95 > 1.95 && WILSON_Z_95 < 1.97);

  assert.equal(exactSignTest(0, 0), 1);
  assert.equal(exactSignTest(2, 0), 0.5);
  assert.equal(exactSignTest(3, 0), 0.25);
  assert.equal(exactSignTest(1, 1), 1);
  assert.equal(exactSignTest(5, 1), 0.21875);

  const arm = [
    { suite: 'skillopt', taskId: 'a', passed: true },
    { suite: 'skillopt', taskId: 'b', passed: false },
    { suite: 'skillopt', taskId: 'c', passed: true },
  ];
  const base = [
    { suite: 'skillopt', taskId: 'a', passed: false },
    { suite: 'skillopt', taskId: 'b', passed: true },
    { suite: 'skillopt', taskId: 'c', passed: true },
  ];
  const paired = pairedSuiteDelta(arm, base);
  assert.equal(paired.schema, 'operon.competitor-suites.paired/1');
  assert.equal(paired.suite, 'skillopt');
  assert.equal(paired.pairs, 3);
  assert.equal(paired.armPassed, 2);
  assert.equal(paired.baselinePassed, 2);
  assert.equal(paired.delta, 0);
  assert.equal(paired.wins, 1);
  assert.equal(paired.losses, 1);
  assert.equal(paired.ties, 1);
  assert.equal(paired.signTestP, 1);

  const allWin = pairedSuiteDelta(
    [{ suite: 'oak', taskId: 'k', passed: true }, { suite: 'oak', taskId: 'j', passed: true }],
    [{ suite: 'oak', taskId: 'j', passed: false }, { suite: 'oak', taskId: 'k', passed: false }],
  );
  assert.equal(allWin.delta, 1);
  assert.equal(allWin.wins, 2);
  assert.equal(allWin.signTestP, 0.5);

  assert.equal(codeOf(() => pairedSuiteDelta('nope', base)), REPORT);
  assert.equal(codeOf(() => pairedSuiteDelta(arm, 'nope')), REPORT);
  assert.equal(codeOf(() => pairedSuiteDelta([], base)), REPORT);
  assert.equal(codeOf(() => pairedSuiteDelta(arm, [
    { suite: 'oak', taskId: 'a', passed: false },
    { suite: 'oak', taskId: 'b', passed: true },
    { suite: 'oak', taskId: 'c', passed: true },
  ])), REPORT);
  assert.equal(codeOf(() => pairedSuiteDelta([arm[0]!, arm[0]!], base)), REPORT);
  assert.equal(codeOf(() => pairedSuiteDelta(arm, [base[0]!, base[0]!, base[1]!])), REPORT);
  assert.equal(codeOf(() => pairedSuiteDelta(arm.slice(0, 2), base)), REPORT);
  assert.equal(codeOf(() => pairedSuiteDelta(
    [{ suite: 'skillopt', taskId: 'a', passed: true }, { suite: 'skillopt', taskId: 'b', passed: true }],
    [{ suite: 'skillopt', taskId: 'a', passed: true }, { suite: 'skillopt', taskId: 'c', passed: true }],
  )), REPORT);
});

test('renderCompetitorReport prints one deterministic Markdown row per suite', () => {
  const report = buildCompetitorReport(RECORDS);
  const table = renderCompetitorReport(report);
  const lines = table.split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[0], '| suite | passed | total | pass rate | 95% Wilson | mean score | tokens | CNY | pass/kToken |');
  assert.match(lines[2]!, /^\| skilllens \| 1 \| 2 \| 50\.00% \| \[9\.45%, 90\.55%\] \| 0\.4000 \| 1500 \| 0\.30 \| 0\.3333 \|$/);
  assert.match(lines[3]!, /^\| skillopt \| 1 \| 1 \| 100\.00% \| \[20\.65%, 100\.00%\] \| 1\.0000 \| 0 \| 0\.00 \| n\/a \|$/);
  const empty: CompetitorReport = buildCompetitorReport([{ suite: 'rrsi', taskId: 'a', passed: false }]);
  assert.match(renderCompetitorReport(empty), /\| rrsi \|/);
  assert.match(renderCompetitorReport(empty), /n\/a \|$/);
});
