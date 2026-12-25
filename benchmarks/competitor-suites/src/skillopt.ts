// SkillOpt official dataset-split adapters.
//
// Source: https://github.com/microsoft/SkillOpt (MIT), `data/`.
// Every benchmark ships `<dataset>_id_split/` (ALFWorld uses
// `alfworld_path_split/`) with a `split_manifest.json` describing the split
// counts, the item fields and the upstream dataset revision, plus one
// `items.json` per split. The adapters check the manifest against the loaded
// splits so a test reading can never be reported on a drifted split, and the
// disjointness guard refuses any train/val/test overlap (the held-out gate the
// SkillOpt paper relies on).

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

export const SKILL_OPT_DATASETS = Object.freeze([
  'alfworld',
  'docvqa',
  'livemathematicianbench',
  'officeqa',
  'searchqa',
  'spreadsheetbench',
] as const);

export type SkillOptDataset = (typeof SKILL_OPT_DATASETS)[number];

export const SKILL_OPT_SPLITS = Object.freeze(['train', 'val', 'test'] as const);
export type SkillOptSplit = (typeof SKILL_OPT_SPLITS)[number];

// ALFWorld publishes `path_split` (splits by gamefile path); the five other
// benchmarks publish `id_split`. Both are closed values in the official data.
export const SKILL_OPT_MANIFEST_TYPES = Object.freeze(['id_split', 'path_split'] as const);
export type SkillOptManifestType = (typeof SKILL_OPT_MANIFEST_TYPES)[number];

export const SKILL_OPT_SPLIT_DIRECTORIES: Readonly<Record<SkillOptDataset, string>> = Object.freeze({
  alfworld: 'alfworld_path_split',
  docvqa: 'docvqa_id_split',
  livemathematicianbench: 'livemathematicianbench_id_split',
  officeqa: 'officeqa_id_split',
  searchqa: 'searchqa_id_split',
  spreadsheetbench: 'spreadsheetbench_id_split',
});

export const SKILL_OPT_SOURCE = Object.freeze({
  repository: 'microsoft/SkillOpt',
  license: 'MIT',
  dataDir: 'data',
  manifestFile: 'split_manifest.json',
  itemsFile: 'items.json',
});

export interface SkillOptManifest {
  readonly suite: 'skillopt';
  readonly dataset: SkillOptDataset;
  readonly benchmark: string;
  readonly manifestType: SkillOptManifestType;
  readonly sourceRepo: string;
  // ALFWorld and SearchQA manifests carry no upstream source_revision.
  readonly sourceRevision: string | null;
  readonly counts: Readonly<Record<SkillOptSplit, number>>;
  readonly itemFields: readonly string[];
  readonly digest: string;
}

export interface SkillOptSplitPool {
  readonly suite: 'skillopt';
  readonly dataset: SkillOptDataset;
  readonly split: SkillOptSplit;
  readonly count: number;
  readonly ids: readonly string[];
  readonly digest: string;
}

export function isSkillOptDataset(value: unknown): value is SkillOptDataset {
  return typeof value === 'string' && SKILL_OPT_DATASETS.some((known) => known === value);
}

export function isSkillOptSplit(value: unknown): value is SkillOptSplit {
  return typeof value === 'string' && SKILL_OPT_SPLITS.some((known) => known === value);
}

function parseCounts(raw: unknown): Record<SkillOptSplit, number> {
  const record = requirePlainObject(raw, 'counts', COMPETITOR_SUITE_ERRORS.COUNT);
  const keys = Object.keys(record).sort();
  const expected = [...SKILL_OPT_SPLITS].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'counts must declare exactly train, val and test',
      { keys },
    );
  }
  const counts = {
    train: requireNonNegativeInteger(record.train, 'counts.train', COMPETITOR_SUITE_ERRORS.COUNT),
    val: requireNonNegativeInteger(record.val, 'counts.val', COMPETITOR_SUITE_ERRORS.COUNT),
    test: requireNonNegativeInteger(record.test, 'counts.test', COMPETITOR_SUITE_ERRORS.COUNT),
  };
  if (counts.test === 0) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.COUNT,
      'counts.test must be at least 1',
      { counts },
    );
  }
  return counts;
}

function parseItemFields(raw: unknown): readonly string[] {
  const fields = requireUniqueIds(requireStringArray(raw, 'item_fields'), 'item_fields');
  if (!fields.includes('id')) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'item_fields must include id',
      { fields },
    );
  }
  return fields;
}

export function normalizeSkillOptManifest(dataset: unknown, raw: unknown): SkillOptManifest {
  if (!isSkillOptDataset(dataset)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'unknown SkillOpt dataset',
      { dataset },
    );
  }
  const record = requirePlainObject(raw, 'SkillOpt split manifest');
  const manifestType = requireString(record.manifest_type, 'manifest_type');
  if (manifestType !== 'id_split' && manifestType !== 'path_split') {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'manifest_type must be id_split or path_split',
      { manifestType },
    );
  }
  const benchmark = requireString(record.benchmark, 'benchmark');
  const sourceRepo = requireString(record.source_repo, 'source_repo');
  const sourceRevision = record.source_revision === undefined
    ? null
    : requireString(record.source_revision, 'source_revision');
  const counts = parseCounts(record.counts);
  const itemFields = parseItemFields(record.item_fields);
  return Object.freeze({
    suite: 'skillopt' as const,
    dataset,
    benchmark,
    manifestType: manifestType as SkillOptManifestType,
    sourceRepo,
    sourceRevision,
    counts: Object.freeze(counts),
    itemFields,
    digest: digestOf({
      suite: 'skillopt',
      dataset,
      benchmark,
      sourceRepo,
      sourceRevision,
      counts,
      itemFields,
    }),
  });
}

function requireFieldValue(value: unknown, label: string): void {
  if (typeof value === 'string') {
    if (value.trim().length === 0) {
      throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, `${label} must not be blank`, { label });
    }
    return;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value === 'boolean') return;
  throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, `${label} must be a scalar value`, { label });
}

export function normalizeSkillOptSplit(
  manifest: SkillOptManifest,
  split: unknown,
  raw: unknown,
): SkillOptSplitPool {
  if (!isSkillOptSplit(split)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'unknown SkillOpt split',
      { split },
    );
  }
  if (!Array.isArray(raw)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'SkillOpt items must be an array',
      { split },
    );
  }
  const expected = manifest.counts[split];
  if (raw.length !== expected) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.COUNT,
      `SkillOpt ${split} item count drifted from the manifest`,
      { actual: raw.length, expected, split },
    );
  }
  const ids: string[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = requirePlainObject(raw[index], `items[${index}]`);
    for (const field of manifest.itemFields) {
      requireFieldValue(item[field], `items[${index}].${field}`);
    }
    ids.push(requireString(item.id, `items[${index}].id`));
  }
  const unique = requireUniqueIds(ids, `SkillOpt ${manifest.dataset} ${split}`);
  return Object.freeze({
    suite: 'skillopt' as const,
    dataset: manifest.dataset,
    split,
    count: unique.length,
    ids: unique,
    digest: digestOf({
      suite: 'skillopt',
      dataset: manifest.dataset,
      split,
      manifestDigest: manifest.digest,
      ids: unique,
    }),
  });
}

/**
 * Refuse any overlap between two loaded splits of the same dataset. This is
 * the held-out invariant: a test id that already appeared in train or val
 * would leak the held-out gate.
 */
export function assertSkillOptDisjoint(pools: readonly SkillOptSplitPool[]): void {
  const ids = new Map<string, string>();
  const splitSeen = new Set<string>();
  for (const pool of pools) {
    const key = `${pool.dataset}/${pool.split}`;
    if (splitSeen.has(key)) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.INPUT,
        `duplicate split ${key}`,
        { key },
      );
    }
    splitSeen.add(key);
  }
  for (const pool of pools) {
    for (const id of pool.ids) {
      const owner = ids.get(id);
      if (owner !== undefined && owner !== pool.split) {
        throw new CompetitorSuiteError(
          COMPETITOR_SUITE_ERRORS.OVERLAP,
          `SkillOpt ${pool.dataset} id ${id} appears in both ${owner} and ${pool.split}`,
          { dataset: pool.dataset, id, splits: [owner, pool.split] },
        );
      }
      if (owner === undefined) ids.set(id, pool.split);
    }
  }
}

export function skillOptManifestPath(dataset: SkillOptDataset): string {
  return `${SKILL_OPT_SOURCE.dataDir}/${SKILL_OPT_SPLIT_DIRECTORIES[dataset]}/${SKILL_OPT_SOURCE.manifestFile}`;
}

export function skillOptItemsPath(dataset: SkillOptDataset, split: SkillOptSplit): string {
  return `${SKILL_OPT_SOURCE.dataDir}/${SKILL_OPT_SPLIT_DIRECTORIES[dataset]}/${split}/${SKILL_OPT_SOURCE.itemsFile}`;
}
