// Shared contract for the competitor official-suite adapters.
//
// Every official suite file (SkillLens, SkillOpt, Resource2Skill, RRSI, Oak)
// is normalized into a closed record with a content digest so a benchmark
// number can be traced back to the exact ids it was measured on. Nothing here
// is imported by a product package; the dependency gate in
// scripts/check-imports.mjs keeps benchmark tooling on the benchmark side.

import { createHash } from 'node:crypto';

export const COMPETITOR_SUITE_ERRORS = Object.freeze({
  INPUT: 'E_COMPETITOR_SUITE_INPUT',
  COUNT: 'E_COMPETITOR_SUITE_COUNT',
  DUPLICATE: 'E_COMPETITOR_SUITE_DUPLICATE',
  OVERLAP: 'E_COMPETITOR_SUITE_OVERLAP',
  REPORT: 'E_COMPETITOR_SUITE_REPORT',
  UNSUPPORTED: 'E_COMPETITOR_SUITE_UNSUPPORTED',
  SELECTION: 'E_COMPETITOR_SUITE_SELECTION',
  JOIN: 'E_COMPETITOR_SUITE_JOIN',
});

export class CompetitorSuiteError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CompetitorSuiteError';
    this.code = code;
    this.details = details;
  }
}

export type CompetitorJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly CompetitorJsonValue[]
  | { readonly [key: string]: CompetitorJsonValue };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function requirePlainObject(
  value: unknown,
  label: string,
  code: string = COMPETITOR_SUITE_ERRORS.INPUT,
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new CompetitorSuiteError(code, `${label} must be an object`, { label });
  }
  return value;
}

export function requireString(
  value: unknown,
  label: string,
  code: string = COMPETITOR_SUITE_ERRORS.INPUT,
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CompetitorSuiteError(code, `${label} must be a non-empty string`, { label });
  }
  return value;
}

export function requireNonNegativeInteger(
  value: unknown,
  label: string,
  code: string = COMPETITOR_SUITE_ERRORS.INPUT,
): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new CompetitorSuiteError(code, `${label} must be a non-negative integer`, { label });
  }
  return value;
}

export function requirePositiveNumber(
  value: unknown,
  label: string,
  code: string = COMPETITOR_SUITE_ERRORS.INPUT,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new CompetitorSuiteError(code, `${label} must be a positive number`, { label });
  }
  return value;
}

export function requireStringArray(
  value: unknown,
  label: string,
  code: string = COMPETITOR_SUITE_ERRORS.INPUT,
): readonly string[] {
  if (!Array.isArray(value)) {
    throw new CompetitorSuiteError(code, `${label} must be an array`, { label });
  }
  const out: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    out.push(requireString(value[index], `${label}[${index}]`, code));
  }
  return Object.freeze(out);
}

/**
 * Assert that an id list has no duplicates and return it frozen.
 */
export function requireUniqueIds(
  ids: readonly string[],
  label: string,
): readonly string[] {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.DUPLICATE,
        `${label} contains duplicate id ${id}`,
        { label, id },
      );
    }
    seen.add(id);
  }
  return Object.freeze([...ids]);
}

/** Canonical JSON: object keys sorted, arrays kept in declaration order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Content digest over the canonical JSON of a normalized record. */
export function digestOf(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
