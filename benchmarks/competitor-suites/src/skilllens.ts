// SkillLens official test-pool adapters.
//
// Source: https://github.com/microsoft/SkillLens (MIT), `data/test_pool/`.
// Each benchmark stores its held-out split in `testset_v1.json` under one of
// three shapes:
//   - `{ ids, count }`                          (bfcl)
//   - `{ ids, indices, count }`                 (seal0)
//   - `{ count, items: [{ id, ... }] }`         (alfworld, spreadsheetbench)
//   - `{ count, instance_ids: [...] }`          (swebench)
// The adapters normalize each shape to a single id list with a content digest
// and refuse count drift, duplicate ids and malformed entries.

import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  digestOf,
  requireNonNegativeInteger,
  requirePlainObject,
  requireString,
  requireStringArray,
  requireUniqueIds,
} from './contract.js';

export const SKILL_LENS_BENCHMARKS = Object.freeze([
  'alfworld',
  'bfcl',
  'seal0',
  'spreadsheetbench',
  'swebench',
] as const);

export type SkillLensBenchmark = (typeof SKILL_LENS_BENCHMARKS)[number];

export const SKILL_LENS_SOURCE = Object.freeze({
  repository: 'microsoft/SkillLens',
  license: 'MIT',
  testPoolDir: 'data/test_pool',
  fileName: 'testset_v1.json',
});

export const SKILL_LENS_METRICS = Object.freeze({
  EXTRACTION_EFFICACY: 'extraction_efficacy',
  TARGET_EVOLVABILITY: 'target_evolvability',
});

export interface SkillLensPool {
  readonly suite: 'skilllens';
  readonly benchmark: SkillLensBenchmark;
  readonly split: string;
  readonly count: number;
  readonly ids: readonly string[];
  readonly source: string | null;
  readonly digest: string;
}

export interface SkillLensManifest {
  readonly suite: 'skilllens';
  readonly benchmarks: Readonly<Record<SkillLensBenchmark, SkillLensPool>>;
  readonly total: number;
  readonly digest: string;
}

export function isSkillLensBenchmark(value: unknown): value is SkillLensBenchmark {
  return typeof value === 'string' && SKILL_LENS_BENCHMARKS.some((known) => known === value);
}

function parseCount(record: Record<string, unknown>): number {
  return requireNonNegativeInteger(record.count, 'count', COMPETITOR_SUITE_ERRORS.COUNT);
}

function requireCount(actual: number, expected: number, label: string): void {
  if (actual === 0 || actual !== expected) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.COUNT,
      `${label} count must match the id list (got ${actual}, expected ${expected})`,
      { actual, expected },
    );
  }
}

function parseIdList(record: Record<string, unknown>, key: string): string[] {
  return [...requireStringArray(record[key], key, COMPETITOR_SUITE_ERRORS.INPUT)];
}

function parseSeal0Indices(record: Record<string, unknown>, expected: number): void {
  const indices = record.indices;
  if (!Array.isArray(indices)) {
    throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, 'indices must be an array');
  }
  if (indices.length !== expected) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.COUNT,
      'indices must cover every seal0 id',
      { actual: indices.length, expected },
    );
  }
  for (let index = 0; index < indices.length; index += 1) {
    requireNonNegativeInteger(indices[index], `indices[${index}]`);
  }
}

// SpreadsheetBench publishes numeric item ids (`"id": 12307`); every other
// SkillLens pool publishes string ids. Numeric ids are kept as their decimal
// string form so the id set and its digest stay comparable, and duplicates
// across the two encodings are still caught by the unique-id guard.
function parseItemId(raw: unknown, label: string): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return requireString(raw, label);
}

function parseItemIds(record: Record<string, unknown>, benchmark: SkillLensBenchmark): string[] {
  const items = record.items;
  if (!Array.isArray(items)) {
    throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, 'items must be an array');
  }
  const ids: string[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = requirePlainObject(items[index], `items[${index}]`);
    ids.push(parseItemId(item.id, `items[${index}].id`));
    if (benchmark === 'alfworld') {
      requireString(item.relative_gamefile, `items[${index}].relative_gamefile`);
      requireString(item.task_type, `items[${index}].task_type`);
    } else {
      requireString(item.instruction, `items[${index}].instruction`);
    }
  }
  return ids;
}

function parseIds(benchmark: SkillLensBenchmark, record: Record<string, unknown>): string[] {
  if (benchmark === 'bfcl') {
    return parseIdList(record, 'ids');
  }
  if (benchmark === 'seal0') {
    const ids = parseIdList(record, 'ids');
    parseSeal0Indices(record, ids.length);
    return ids;
  }
  if (benchmark === 'swebench') {
    return parseIdList(record, 'instance_ids');
  }
  return parseItemIds(record, benchmark);
}

/**
 * Normalize one official `test_pool/<benchmark>/testset_v1.json` payload.
 * The split defaults to `test` because bfcl and seal0 omit the field; when a
 * payload declares one it must be a non-empty string.
 */
export function normalizeSkillLensPool(benchmark: unknown, raw: unknown): SkillLensPool {
  if (!isSkillLensBenchmark(benchmark)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'unknown SkillLens benchmark',
      { benchmark },
    );
  }
  const record = requirePlainObject(raw, 'SkillLens testset');
  const ids = requireUniqueIds(parseIds(benchmark, record), `SkillLens ${benchmark}`);
  requireCount(parseCount(record), ids.length, `SkillLens ${benchmark}`);
  const split = record.split === undefined ? 'test' : requireString(record.split, 'split');
  const source = record.source === undefined ? null : requireString(record.source, 'source');
  const digest = digestOf({ suite: 'skilllens', benchmark, split, ids });
  return Object.freeze({
    suite: 'skilllens' as const,
    benchmark,
    split,
    count: ids.length,
    ids,
    source,
    digest,
  });
}

/**
 * Normalize the five official pools at once. The input must hold exactly the
 * five benchmark keys so a missing or renamed pool cannot silently shrink the
 * suite.
 */
export function buildSkillLensManifest(rawByBenchmark: unknown): SkillLensManifest {
  const record = requirePlainObject(rawByBenchmark, 'SkillLens pools');
  const keys = Object.keys(record).sort();
  const expected = [...SKILL_LENS_BENCHMARKS].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'SkillLens pools must declare exactly the five benchmark keys',
      { keys, expected },
    );
  }
  const pools = {} as Record<SkillLensBenchmark, SkillLensPool>;
  let total = 0;
  const digests: Record<string, string> = {};
  for (const benchmark of SKILL_LENS_BENCHMARKS) {
    const pool = normalizeSkillLensPool(benchmark, record[benchmark]);
    pools[benchmark] = pool;
    total += pool.count;
    digests[benchmark] = pool.digest;
  }
  return Object.freeze({
    suite: 'skilllens' as const,
    benchmarks: Object.freeze(pools),
    total,
    digest: digestOf({ suite: 'skilllens', pools: digests }),
  });
}

export function skillLensPoolPath(benchmark: SkillLensBenchmark): string {
  return `${SKILL_LENS_SOURCE.testPoolDir}/${benchmark}/${SKILL_LENS_SOURCE.fileName}`;
}
