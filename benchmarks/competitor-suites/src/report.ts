// Unified competitor-suite report shell.
//
// Every official suite (SkillLens, SkillOpt, Resource2Skill, RRSI, Oak) reports
// case-level outcomes in one closed schema so a cross-suite table is computed by
// one reducer instead of per-suite ad hoc arithmetic. The reducer is pure and
// deterministic: records are validated, duplicate (suite, taskId) pairs are
// refused, suites are ordered by name, and each suite reports its pass rate with
// a 95% Wilson interval, token spend and a cost-normalized pass rate. Paired
// deltas use an exact two-sided sign test, so small paired sets do not rely on
// a normal approximation.

import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  digestOf,
  isPlainObject,
  requireNonNegativeInteger,
  requireString,
} from './contract.js';

export const COMPETITOR_REPORT_SCHEMA = 'operon.competitor-suites.report/1';

export const WILSON_Z_95 = 1.959963984540054;

export interface CompetitorCaseRecord {
  readonly suite: string;
  readonly taskId: string;
  readonly passed: boolean;
  readonly score: number | null;
  readonly tokens: number | null;
  readonly costCny: number | null;
}

export interface CompetitorSuiteSummary {
  readonly suite: string;
  readonly total: number;
  readonly passed: number;
  readonly passRate: number;
  readonly wilsonLower: number;
  readonly wilsonUpper: number;
  readonly tokens: number;
  readonly costCny: number;
  readonly passRatePerKToken: number | null;
  readonly meanScore: number;
}

export interface CompetitorReport {
  readonly schema: 'operon.competitor-suites.report/1';
  readonly suites: readonly CompetitorSuiteSummary[];
  readonly total: number;
  readonly passed: number;
  readonly digest: string;
}

export interface PairedSuiteDelta {
  readonly schema: 'operon.competitor-suites.paired/1';
  readonly suite: string;
  readonly pairs: number;
  readonly armPassed: number;
  readonly baselinePassed: number;
  readonly delta: number;
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  readonly signTestP: number;
}

function recordError(message: string, details: Record<string, unknown> = {}): never {
  throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.REPORT, message, details);
}

export function normalizeCompetitorRecord(raw: unknown): CompetitorCaseRecord {
  if (!isPlainObject(raw)) recordError('a case record must be an object');
  const suite = requireString(raw.suite, 'suite', COMPETITOR_SUITE_ERRORS.REPORT);
  const taskId = requireString(raw.taskId, 'taskId', COMPETITOR_SUITE_ERRORS.REPORT);
  if (typeof raw.passed !== 'boolean') recordError('passed must be a boolean', { suite, taskId });
  let score: number | null = null;
  if (raw.score !== undefined) {
    if (typeof raw.score !== 'number' || !Number.isFinite(raw.score) || raw.score < 0 || raw.score > 1) {
      recordError('score must be a number in [0, 1]', { suite, taskId });
    }
    score = raw.score;
  }
  let tokens: number | null = null;
  if (raw.tokens !== undefined) {
    tokens = requireNonNegativeInteger(raw.tokens, 'tokens', COMPETITOR_SUITE_ERRORS.REPORT);
  }
  let costCny: number | null = null;
  if (raw.costCny !== undefined) {
    if (typeof raw.costCny !== 'number' || !Number.isFinite(raw.costCny) || raw.costCny < 0) {
      recordError('costCny must be a non-negative number', { suite, taskId });
    }
    costCny = raw.costCny;
  }
  return Object.freeze({ suite, taskId, passed: raw.passed, score, tokens, costCny });
}

export function wilsonInterval(passed: number, total: number, z: number = WILSON_Z_95): { lower: number; upper: number } {
  if (!Number.isInteger(total) || total <= 0 || !Number.isInteger(passed) || passed < 0 || passed > total) {
    recordError('wilsonInterval needs 0 <= passed <= total and total > 0', { passed, total });
  }
  const phat = passed / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (phat + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((phat * (1 - phat) + z2 / (4 * total)) / total)) / denom;
  return {
    lower: Math.max(0, center - margin),
    upper: Math.min(1, center + margin),
  };
}

function summarizeSuite(suite: string, records: readonly CompetitorCaseRecord[]): CompetitorSuiteSummary {
  const total = records.length;
  const passed = records.filter((record) => record.passed).length;
  const passRate = passed / total;
  const interval = wilsonInterval(passed, total);
  let tokens = 0;
  let costCny = 0;
  let scoreSum = 0;
  for (const record of records) {
    tokens += record.tokens ?? 0;
    costCny += record.costCny ?? 0;
    scoreSum += record.score ?? (record.passed ? 1 : 0);
  }
  return Object.freeze({
    suite,
    total,
    passed,
    passRate,
    wilsonLower: interval.lower,
    wilsonUpper: interval.upper,
    tokens,
    costCny,
    passRatePerKToken: tokens > 0 ? passRate / (tokens / 1000) : null,
    meanScore: scoreSum / total,
  });
}

/**
 * Reduce case records into one deterministic report. Duplicate (suite, taskId)
 * pairs are refused so a retried case cannot be counted twice.
 */
export function buildCompetitorReport(rawRecords: unknown): CompetitorReport {
  if (!Array.isArray(rawRecords)) recordError('records must be an array');
  if (rawRecords.length === 0) recordError('records must not be empty');
  const seen = new Set<string>();
  const bySuite = new Map<string, CompetitorCaseRecord[]>();
  let total = 0;
  let passed = 0;
  for (let index = 0; index < rawRecords.length; index += 1) {
    const record = normalizeCompetitorRecord(rawRecords[index]);
    const key = `${record.suite}\u0000${record.taskId}`;
    if (seen.has(key)) recordError('duplicate (suite, taskId) record', { suite: record.suite, taskId: record.taskId });
    seen.add(key);
    const bucket = bySuite.get(record.suite);
    if (bucket === undefined) bySuite.set(record.suite, [record]);
    else bucket.push(record);
    total += 1;
    if (record.passed) passed += 1;
  }
  const suites: CompetitorSuiteSummary[] = [];
  for (const suite of [...bySuite.keys()].sort()) {
    const records = bySuite.get(suite)!;
    records.sort((left, right) => (left.taskId < right.taskId ? -1 : 1));
    suites.push(summarizeSuite(suite, records));
  }
  const digest = digestOf({
    schema: COMPETITOR_REPORT_SCHEMA,
    suites: suites.map((suite) => ({
      suite: suite.suite,
      total: suite.total,
      passed: suite.passed,
      tokens: suite.tokens,
      costCny: suite.costCny,
    })),
  });
  return Object.freeze({
    schema: COMPETITOR_REPORT_SCHEMA as typeof COMPETITOR_REPORT_SCHEMA,
    suites: Object.freeze(suites),
    total,
    passed,
    digest,
  });
}

function choose(n: number, k: number): number {
  let result = 1;
  for (let i = 1; i <= k; i += 1) {
    result = (result * (n - k + i)) / i;
  }
  return result;
}

/** Exact two-sided binomial sign test over the discordant pairs. */
export function exactSignTest(wins: number, losses: number): number {
  const n = wins + losses;
  if (n === 0) return 1;
  const m = Math.min(wins, losses);
  let tail = 0;
  for (let k = 0; k <= m; k += 1) tail += choose(n, k);
  return Math.min(1, (2 * tail) / 2 ** n);
}

function indexByTask(records: readonly CompetitorCaseRecord[], label: string): Map<string, CompetitorCaseRecord> {
  const map = new Map<string, CompetitorCaseRecord>();
  for (const record of records) {
    if (map.has(record.taskId)) {
      recordError(`${label} repeats task ${record.taskId}`, { suite: record.suite, taskId: record.taskId });
    }
    map.set(record.taskId, record);
  }
  return map;
}

/**
 * Pair an arm with its baseline on the same suite and the same task set.
 * Both sides must declare the same suite; a missing or extra task is refused
 * instead of being dropped, because a dropped task silently changes the delta.
 */
export function pairedSuiteDelta(rawArm: unknown, rawBaseline: unknown): PairedSuiteDelta {
  if (!Array.isArray(rawArm) || !Array.isArray(rawBaseline)) {
    recordError('arm and baseline must both be arrays');
  }
  if (rawArm.length === 0) recordError('arm must not be empty');
  const arm = rawArm.map((entry) => normalizeCompetitorRecord(entry));
  const baseline = rawBaseline.map((entry) => normalizeCompetitorRecord(entry));
  const suite = arm[0]!.suite;
  for (const record of [...arm, ...baseline]) {
    if (record.suite !== suite) {
      recordError('paired records must share one suite', { suite, found: record.suite });
    }
  }
  const armIndex = indexByTask(arm, 'arm');
  const baseIndex = indexByTask(baseline, 'baseline');
  if (armIndex.size !== baseIndex.size) {
    recordError('arm and baseline must cover the same tasks', { arm: armIndex.size, baseline: baseIndex.size });
  }
  let armPassed = 0;
  let baselinePassed = 0;
  let wins = 0;
  let losses = 0;
  let ties = 0;
  for (const [taskId, armRecord] of armIndex) {
    const baseRecord = baseIndex.get(taskId);
    if (baseRecord === undefined) recordError('baseline is missing a paired task', { taskId });
    if (armRecord.passed) armPassed += 1;
    if (baseRecord.passed) baselinePassed += 1;
    if (armRecord.passed && !baseRecord.passed) wins += 1;
    else if (!armRecord.passed && baseRecord.passed) losses += 1;
    else ties += 1;
  }
  return Object.freeze({
    schema: 'operon.competitor-suites.paired/1' as const,
    suite,
    pairs: armIndex.size,
    armPassed,
    baselinePassed,
    delta: (armPassed - baselinePassed) / armIndex.size,
    wins,
    losses,
    ties,
    signTestP: exactSignTest(wins, losses),
  });
}

function formatNumber(value: number, digits: number): string {
  return value.toFixed(digits);
}

/** Render one report as a deterministic GitHub-flavored Markdown table. */
export function renderCompetitorReport(report: CompetitorReport): string {
  const lines = [
    '| suite | passed | total | pass rate | 95% Wilson | mean score | tokens | CNY | pass/kToken |',
    '|---|---:|---:|---:|---|---:|---:|---:|---:|',
  ];
  for (const suite of report.suites) {
    const perK = suite.passRatePerKToken === null ? 'n/a' : formatNumber(suite.passRatePerKToken, 4);
    lines.push(
      `| ${suite.suite} | ${suite.passed} | ${suite.total} | ${formatNumber(suite.passRate * 100, 2)}% `
      + `| [${formatNumber(suite.wilsonLower * 100, 2)}%, ${formatNumber(suite.wilsonUpper * 100, 2)}%] `
      + `| ${formatNumber(suite.meanScore, 4)} | ${suite.tokens} | ${formatNumber(suite.costCny, 2)} | ${perK} |`,
    );
  }
  return lines.join('\n');
}
