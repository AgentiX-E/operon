// SpreadsheetBench batch grading arm (deterministic, zero LLM calls).
//
// Grading arm over the pinned `spreadsheetbench_verified_400` archive: reads
// `dataset.json`, resolves each item's golden workbook and candidate workbook
// inside `spreadsheet/<id>/`, runs the strict workbook grader
// (`spreadsheetbench-grade.ts`) and reduces the case grades into one report
// carrying the dataset digest, the selection, per-item records, both pass-rate
// denominators (all items and items without an upstream `exclude` note), the
// failure reason histogram, per-instruction-type rates, Wilson intervals and a
// content digest.
//
// Candidate sources:
//   * `golden`    -- each item graded against its own golden workbook (the
//                    ceiling sanity check: every item must pass);
//   * `initial`   -- each item graded with its initial workbook as candidate
//                    (the deterministic floor for that release);
//   * `directory` -- `<candidatesDir>/<id>.xlsx` as the candidate workbook
//                    (model arm output; every candidate file is hashed into
//                    `candidatesDigest` so a report traces to exact bytes).
//
// Workbooks are resolved the way the archive lays them out: a file ending
// `_golden.xlsx` / `_init.xlsx` when present, otherwise the fallback names
// `golden.xlsx` / `initial.xlsx` used by the handful of items that omit the
// id prefix. Nothing here is imported by a product package.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  digestOf,
  requireUniqueIds,
  sha256Hex,
} from './contract.js';
import { wilsonInterval } from './report.js';
import {
  SPREADSHEETBENCH_INSTRUCTION_TYPES,
  normalizeSpreadsheetBenchItem,
} from './spreadsheetbench-payload.js';
import type { SpreadsheetBenchInstructionType, SpreadsheetBenchItem } from './spreadsheetbench-payload.js';
import { gradeSpreadsheetBenchWorkbook } from './spreadsheetbench-grade.js';
import type { SpreadsheetBenchCellMismatch, SpreadsheetBenchGradeReason } from './spreadsheetbench-grade.js';
import { readXlsxWorkbook } from './spreadsheetbench-workbook.js';
import type { XlsxWorkbook } from './spreadsheetbench-workbook.js';

export const SPREADSHEETBENCH_ARM_SCHEMA = 'operon.competitor-suites.spreadsheetbench-arm/v1';

export const SPREADSHEETBENCH_CANDIDATE_SOURCES = Object.freeze([
  'golden',
  'initial',
  'directory',
] as const);

export type SpreadsheetBenchCandidateSource = (typeof SPREADSHEETBENCH_CANDIDATE_SOURCES)[number];

/** Arm-level failures reported before the workbook grader can run. */
export const SPREADSHEETBENCH_ARM_REASONS = Object.freeze({
  MISSING_GOLDEN_WORKBOOK: 'missing-golden-workbook',
  UNREADABLE_GOLDEN_WORKBOOK: 'unreadable-golden-workbook',
  MISSING_CANDIDATE_WORKBOOK: 'missing-candidate-workbook',
  UNREADABLE_CANDIDATE_WORKBOOK: 'unreadable-candidate-workbook',
} as const);

export type SpreadsheetBenchArmReason =
  | SpreadsheetBenchGradeReason
  | (typeof SPREADSHEETBENCH_ARM_REASONS)[keyof typeof SPREADSHEETBENCH_ARM_REASONS];

export interface SpreadsheetBenchDataset {
  readonly items: readonly SpreadsheetBenchItem[];
  /** SHA-256 of the exact `dataset.json` bytes that were parsed. */
  readonly sha256: string;
}

export interface SpreadsheetBenchArmOptions {
  readonly datasetRoot: string;
  readonly candidateSource: SpreadsheetBenchCandidateSource;
  /** Required for `directory`; ignored for `golden` and `initial`. */
  readonly candidatesDir?: string | null;
  /** Grade the first `limit` items in dataset order; `null` grades all. */
  readonly limit?: number | null;
}

export interface SpreadsheetBenchArmConfig {
  readonly datasetSha256: string;
  readonly datasetItems: number;
  readonly candidateSource: SpreadsheetBenchCandidateSource;
  readonly limit: number | null;
  readonly selected: number;
}

export interface SpreadsheetBenchArmRecord {
  readonly id: string;
  readonly instructionType: SpreadsheetBenchInstructionType;
  /** True when the official row carries an `exclude` note. */
  readonly excluded: boolean;
  readonly passed: boolean;
  readonly reason: SpreadsheetBenchArmReason | null;
  readonly cellsChecked: number;
  readonly mismatch: SpreadsheetBenchCellMismatch | null;
  /** Digest of the workbook grade; `null` when the arm refused before grading. */
  readonly gradeDigest: string | null;
}

export interface SpreadsheetBenchArmRate {
  readonly total: number;
  readonly passed: number;
  readonly passRate: number;
  readonly wilsonLower: number;
  readonly wilsonUpper: number;
}

export interface SpreadsheetBenchArmSummary {
  readonly totals: SpreadsheetBenchArmRate;
  /** Rate over items without an `exclude` note; `null` when all are flagged. */
  readonly excludingFlagged: SpreadsheetBenchArmRate | null;
  readonly excludedTotal: number;
  readonly excludedPassed: number;
  readonly cellsChecked: number;
  readonly reasons: Readonly<Record<string, number>>;
  readonly byInstructionType: Readonly<Record<string, SpreadsheetBenchArmRate>>;
}

export interface SpreadsheetBenchArmResult {
  readonly records: readonly SpreadsheetBenchArmRecord[];
  readonly summary: SpreadsheetBenchArmSummary;
  /** SHA-256 over `id:fileSha256` lines in selection order (directory source only). */
  readonly candidatesDigest: string | null;
}

export interface SpreadsheetBenchArmReport {
  readonly schema: typeof SPREADSHEETBENCH_ARM_SCHEMA;
  readonly status: 'completed';
  readonly config: SpreadsheetBenchArmConfig;
  readonly result: SpreadsheetBenchArmResult;
  readonly digest: string;
}

type CandidatePlan =
  | { readonly source: 'golden' }
  | { readonly source: 'initial' }
  | { readonly source: 'directory'; readonly dir: string };

interface LoadedWorkbook {
  readonly bytes: Uint8Array;
  readonly book: XlsxWorkbook;
}

interface ItemOutcome {
  readonly record: SpreadsheetBenchArmRecord;
  readonly candidateSha: string | null;
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isSpreadsheetBenchCandidateSource(value: unknown): value is SpreadsheetBenchCandidateSource {
  return typeof value === 'string'
    && (SPREADSHEETBENCH_CANDIDATE_SOURCES as readonly string[]).includes(value);
}

/**
 * Read and normalize the official `dataset.json` table. Ids must be unique and
 * every row must satisfy the published payload shape; the raw bytes are hashed
 * so a report pins the exact table it graded against.
 */
export function loadSpreadsheetBenchDataset(datasetRoot: string): SpreadsheetBenchDataset {
  const datasetPath = path.join(datasetRoot, 'dataset.json');
  let raw: string;
  try {
    raw = fs.readFileSync(datasetPath, 'utf8');
  } catch {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `SpreadsheetBench dataset root has no readable dataset.json`,
      { datasetRoot },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'SpreadsheetBench dataset.json is not valid JSON',
      {},
    );
  }
  if (!Array.isArray(parsed)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'SpreadsheetBench dataset.json must be an array of items',
      {},
    );
  }
  const items = Object.freeze(parsed.map((row, index) => normalizeSpreadsheetBenchItem(row, index)));
  requireUniqueIds(items.map((item) => item.id), 'SpreadsheetBench dataset');
  return Object.freeze({ items, sha256: sha256Hex(raw) });
}

function pickWorkbook(itemDir: string, suffix: string, fallback: string): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(itemDir).sort();
  } catch {
    return null;
  }
  const matched = names.find((name) => name.endsWith(suffix));
  if (matched !== undefined) return path.join(itemDir, matched);
  const fallbackPath = path.join(itemDir, fallback);
  return fs.existsSync(fallbackPath) ? fallbackPath : null;
}

function directoryCandidatePath(candidatesDir: string, id: string): string | null {
  const candidatePath = path.join(candidatesDir, `${id}.xlsx`);
  return fs.existsSync(candidatePath) ? candidatePath : null;
}

/** Read one workbook file; any read or OOXML parse failure becomes `null`. */
function loadWorkbookFile(filePath: string): LoadedWorkbook | null {
  try {
    const bytes = fs.readFileSync(filePath);
    return { bytes, book: readXlsxWorkbook(bytes) };
  } catch {
    return null;
  }
}

function failureRecord(item: SpreadsheetBenchItem, reason: SpreadsheetBenchArmReason): SpreadsheetBenchArmRecord {
  return Object.freeze({
    id: item.id,
    instructionType: item.instructionType,
    excluded: item.exclude !== null,
    passed: false,
    reason,
    cellsChecked: 0,
    mismatch: null,
    gradeDigest: null,
  });
}

function gradeItem(
  item: SpreadsheetBenchItem,
  datasetRoot: string,
  plan: CandidatePlan,
): ItemOutcome {
  const itemDir = path.join(datasetRoot, item.spreadsheetPath);
  const goldenPath = pickWorkbook(itemDir, '_golden.xlsx', 'golden.xlsx');
  if (goldenPath === null) {
    return {
      record: failureRecord(item, SPREADSHEETBENCH_ARM_REASONS.MISSING_GOLDEN_WORKBOOK),
      candidateSha: null,
    };
  }
  const goldenFile = loadWorkbookFile(goldenPath);
  if (goldenFile === null) {
    return {
      record: failureRecord(item, SPREADSHEETBENCH_ARM_REASONS.UNREADABLE_GOLDEN_WORKBOOK),
      candidateSha: null,
    };
  }
  let candidateFile: LoadedWorkbook | null;
  if (plan.source === 'golden') {
    candidateFile = goldenFile;
  } else {
    const candidatePath = plan.source === 'initial'
      ? pickWorkbook(itemDir, '_init.xlsx', 'initial.xlsx')
      : directoryCandidatePath(plan.dir, item.id);
    if (candidatePath === null) {
      return {
        record: failureRecord(item, SPREADSHEETBENCH_ARM_REASONS.MISSING_CANDIDATE_WORKBOOK),
        candidateSha: null,
      };
    }
    candidateFile = loadWorkbookFile(candidatePath);
  }
  if (candidateFile === null) {
    return {
      record: failureRecord(item, SPREADSHEETBENCH_ARM_REASONS.UNREADABLE_CANDIDATE_WORKBOOK),
      candidateSha: null,
    };
  }
  const grade = gradeSpreadsheetBenchWorkbook({
    id: item.id,
    answerPosition: item.answerPosition,
    golden: goldenFile.book,
    candidate: candidateFile.book,
  });
  const candidateSha = plan.source === 'directory' ? sha256Bytes(candidateFile.bytes) : null;
  return {
    record: Object.freeze({
      id: item.id,
      instructionType: item.instructionType,
      excluded: item.exclude !== null,
      passed: grade.passed,
      reason: grade.reason,
      cellsChecked: grade.cellsChecked,
      mismatch: grade.mismatch,
      gradeDigest: grade.digest,
    }),
    candidateSha,
  };
}

function rateOf(records: readonly SpreadsheetBenchArmRecord[]): SpreadsheetBenchArmRate {
  const total = records.length;
  const passed = records.filter((record) => record.passed).length;
  const interval = wilsonInterval(passed, total);
  return Object.freeze({
    total,
    passed,
    passRate: passed / total,
    wilsonLower: interval.lower,
    wilsonUpper: interval.upper,
  });
}

function buildSummary(records: readonly SpreadsheetBenchArmRecord[]): SpreadsheetBenchArmSummary {
  const flagged = records.filter((record) => record.excluded);
  const unflagged = records.filter((record) => !record.excluded);
  const reasons = new Map<string, number>();
  const byType = new Map<SpreadsheetBenchInstructionType, SpreadsheetBenchArmRecord[]>();
  let cellsChecked = 0;
  for (const record of records) {
    cellsChecked += record.cellsChecked;
    if (record.reason !== null) {
      reasons.set(record.reason, (reasons.get(record.reason) ?? 0) + 1);
    }
    const group = byType.get(record.instructionType);
    if (group === undefined) byType.set(record.instructionType, [record]);
    else group.push(record);
  }
  const sortedReasons: Record<string, number> = {};
  for (const key of [...reasons.keys()].sort()) {
    sortedReasons[key] = reasons.get(key)!;
  }
  const instructionTypes: Record<string, SpreadsheetBenchArmRate> = {};
  for (const type of SPREADSHEETBENCH_INSTRUCTION_TYPES) {
    const group = byType.get(type);
    if (group !== undefined) instructionTypes[type] = rateOf(group);
  }
  return Object.freeze({
    totals: rateOf(records),
    excludingFlagged: unflagged.length === 0 ? null : rateOf(unflagged),
    excludedTotal: flagged.length,
    excludedPassed: flagged.filter((record) => record.passed).length,
    cellsChecked,
    reasons: Object.freeze(sortedReasons),
    byInstructionType: Object.freeze(instructionTypes),
  });
}

/**
 * Grade the selected SpreadsheetBench items with the chosen candidate source
 * and return one frozen report. Deterministic: identical inputs produce an
 * identical `digest`.
 */
export function runSpreadsheetBenchArm(options: SpreadsheetBenchArmOptions): SpreadsheetBenchArmReport {
  const rawSource: unknown = options.candidateSource;
  if (!isSpreadsheetBenchCandidateSource(rawSource)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `candidateSource must be one of ${SPREADSHEETBENCH_CANDIDATE_SOURCES.join(', ')}`,
      { candidateSource: rawSource },
    );
  }
  const rawCandidatesDir = typeof options.candidatesDir === 'string' && options.candidatesDir.trim() !== ''
    ? options.candidatesDir
    : null;
  let plan: CandidatePlan;
  if (rawSource === 'golden') {
    plan = { source: 'golden' };
  } else if (rawSource === 'initial') {
    plan = { source: 'initial' };
  } else {
    if (rawCandidatesDir === null) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.INPUT,
        'candidateSource directory requires candidatesDir',
        {},
      );
    }
    plan = { source: 'directory', dir: rawCandidatesDir };
  }
  const limit = options.limit ?? null;
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'limit must be a positive integer or null',
      { limit },
    );
  }
  const dataset = loadSpreadsheetBenchDataset(options.datasetRoot);
  const selected = limit === null ? dataset.items : dataset.items.slice(0, limit);
  if (selected.length === 0) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'the SpreadsheetBench selection is empty',
      {},
    );
  }
  const records: SpreadsheetBenchArmRecord[] = [];
  const candidateLines: string[] = [];
  for (const item of selected) {
    const outcome = gradeItem(item, options.datasetRoot, plan);
    records.push(outcome.record);
    if (plan.source === 'directory') {
      candidateLines.push(`${item.id}:${outcome.candidateSha ?? 'missing'}`);
    }
  }
  const summary = buildSummary(records);
  const candidatesDigest = plan.source === 'directory' ? sha256Hex(candidateLines.join('\n')) : null;
  const config: SpreadsheetBenchArmConfig = Object.freeze({
    datasetSha256: dataset.sha256,
    datasetItems: dataset.items.length,
    candidateSource: plan.source,
    limit,
    selected: selected.length,
  });
  const result: SpreadsheetBenchArmResult = Object.freeze({
    records: Object.freeze(records),
    summary,
    candidatesDigest,
  });
  const digest = digestOf({ schema: SPREADSHEETBENCH_ARM_SCHEMA, config, result });
  return Object.freeze({
    schema: SPREADSHEETBENCH_ARM_SCHEMA,
    status: 'completed' as const,
    config,
    result,
    digest,
  });
}
