// RRSI and Oak suites: competitor-replication registry and result adapters.
//
// RRSI (recursive refinement search / self-evolution acceptance) and Oak
// (ontology-as-kernel) are Operon's own capability suites. They are the
// competitor-replication evidence for the two mechanisms the SkillOpt /
// SkillLens papers rely on (held-out acceptance and a frozen typed kernel).
// This module keeps only the suite registry and the result adapter: a suite
// run exports `{ suite, cases: [{ id, passed }] }` and the adapter validates it
// into the same shape the report shell consumes. When no export exists the
// report marks the suite as unavailable instead of inventing a number.

import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  digestOf,
  requirePlainObject,
  requireString,
  requireUniqueIds,
} from './contract.js';

export const RRSI_LAB_SUITES = Object.freeze([
  'rrsi',
  'sacd',
  'evolve',
  'architecture',
] as const);

export const OAK_LAB_SUITES = Object.freeze(['oak'] as const);

export const COMPETITOR_SOURCE_REGISTRY = Object.freeze({
  skilllens: Object.freeze({
    repository: 'microsoft/SkillLens',
    license: 'MIT',
    reference: 'arXiv:2605.23899',
    path: 'data/test_pool',
  }),
  skillopt: Object.freeze({
    repository: 'microsoft/SkillOpt',
    license: 'MIT',
    reference: 'arXiv:2605.23904',
    path: 'data',
  }),
  resource2skill: Object.freeze({
    repository: 'microsoft/Resource2Skill',
    license: 'MIT',
    reference: 'arXiv:2606.29538',
    path: 'skills_library',
  }),
  rrsi: Object.freeze({
    repository: 'AgentiX-E/operon',
    license: 'MIT',
    reference: 'OPERON-TECHNICAL-PLAN §18',
    path: 'benchmarks/competitor-suites',
  }),
  oak: Object.freeze({
    repository: 'AgentiX-E/operon',
    license: 'MIT',
    reference: 'OPERON-TECHNICAL-PLAN §18',
    path: 'benchmarks/competitor-suites',
  }),
});

export type LabSuiteSource = 'rrsi' | 'oak';

export interface LabSuiteCase {
  readonly id: string;
  readonly passed: boolean;
}

export interface LabSuiteResult {
  readonly source: LabSuiteSource;
  readonly labSuite: string;
  readonly total: number;
  readonly passed: number;
  readonly cases: readonly LabSuiteCase[];
  readonly digest: string;
}

const LAB_SUITES: Readonly<Record<LabSuiteSource, readonly string[]>> = Object.freeze({
  rrsi: RRSI_LAB_SUITES,
  oak: OAK_LAB_SUITES,
});

export function labSuiteNames(source: LabSuiteSource): readonly string[] {
  return LAB_SUITES[source];
}

export function isLabSuiteSource(value: unknown): value is LabSuiteSource {
  return value === 'rrsi' || value === 'oak';
}

/**
 * Validate one competitor-suite export. `source` selects the permitted suite
 * names: the RRSI family accepts `rrsi|sacd|evolve|architecture`, the Oak
 * family accepts `oak`. An empty case list is refused because a suite that
 * ran nothing is not a pass.
 */
export function normalizeLabSuiteResult(source: unknown, raw: unknown): LabSuiteResult {
  if (!isLabSuiteSource(source)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'unknown lab suite family',
      { source },
    );
  }
  const record = requirePlainObject(raw, 'lab suite result');
  const labSuite = requireString(record.suite, 'suite');
  if (!LAB_SUITES[source].includes(labSuite)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `suite ${labSuite} is not part of the ${source} family`,
      { labSuite, source },
    );
  }
  if (!Array.isArray(record.cases)) {
    throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, 'cases must be an array');
  }
  if (record.cases.length === 0) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.COUNT,
      'a lab suite export must contain at least one case',
      { labSuite },
    );
  }
  const ids: string[] = [];
  const cases: LabSuiteCase[] = [];
  for (let index = 0; index < record.cases.length; index += 1) {
    const entry = requirePlainObject(record.cases[index], `cases[${index}]`);
    const id = requireString(entry.id, `cases[${index}].id`);
    if (typeof entry.passed !== 'boolean') {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.INPUT,
        `cases[${index}].passed must be a boolean`,
        { id },
      );
    }
    ids.push(id);
    cases.push(Object.freeze({ id, passed: entry.passed }));
  }
  const unique = requireUniqueIds(ids, `lab suite ${labSuite}`);
  const passed = cases.filter((entry) => entry.passed).length;
  return Object.freeze({
    source,
    labSuite,
    total: unique.length,
    passed,
    cases: Object.freeze(cases),
    digest: digestOf({ source, labSuite, cases: unique.map((id, index) => [id, cases[index]!.passed]) }),
  });
}
