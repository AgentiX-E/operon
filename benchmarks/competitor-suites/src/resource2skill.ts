// Resource2Skill official library adapters.
//
// Source: https://github.com/microsoft/Resource2Skill (MIT).
// Five software domains (blender, excel, ppt, reaper, web) each ship
// `skills_library/<domain>/index.json` with the distilled skill catalog,
// `domains/<domain>/capabilities.json` with the typed verb surface every MCP
// server exposes, and `domains/<domain>/smoke_fixtures/_default.json` with the
// callable-entrypoint smoke contract. The adapters enforce the published
// relationships (total == skills.length, detail_path under its category,
// tier verbs drawn from the declared verbs) so a run over a drifted library is
// refused before it is scored.

import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  canonicalJson,
  digestOf,
  isPlainObject,
  requireNonNegativeInteger,
  requirePlainObject,
  requirePositiveNumber,
  requireString,
  requireStringArray,
  requireUniqueIds,
} from './contract.js';
import type { CompetitorJsonValue } from './contract.js';

export const RESOURCE2SKILL_DOMAINS = Object.freeze([
  'blender',
  'excel',
  'ppt',
  'reaper',
  'web',
] as const);

export type Resource2SkillDomain = (typeof RESOURCE2SKILL_DOMAINS)[number];

export const RESOURCE2SKILL_TIERS = Object.freeze(['T1', 'T2', 'T3', 'T4', 'T5'] as const);

export type Resource2SkillTier = (typeof RESOURCE2SKILL_TIERS)[number];

export const RESOURCE2SKILL_SOURCE = Object.freeze({
  repository: 'microsoft/Resource2Skill',
  license: 'MIT',
  skillsLibraryDir: 'skills_library',
  domainsDir: 'domains',
  indexFile: 'index.json',
  capabilitiesFile: 'capabilities.json',
  smokeFixtureFile: 'smoke_fixtures/_default.json',
});

export interface Resource2SkillSkill {
  readonly skillId: string;
  readonly skillName: string;
  readonly category: string;
  // Excel catalogue rows may be reference-only (`detail_path: null`); web,
  // ppt, blender and reaper always carry a detail path under their category.
  readonly detailPath: string | null;
  readonly sourceVideo: string | null;
  // Excel and ppt publish a tier label (`component`, `token`, ...); the other
  // domains omit it.
  readonly tier: string | null;
}

export interface Resource2SkillIndex {
  readonly suite: 'resource2skill';
  readonly domain: Resource2SkillDomain;
  readonly total: number;
  // The reaper catalogue ships a bare array with no updated_at stamp.
  readonly updatedAt: string | null;
  readonly skills: readonly Resource2SkillSkill[];
  readonly digest: string;
}

export interface Resource2SkillCapabilities {
  readonly suite: 'resource2skill';
  readonly domain: Resource2SkillDomain;
  readonly verbs: readonly string[];
  readonly tierToVerbs: Readonly<Record<Resource2SkillTier, readonly string[]>>;
  readonly referenceOnlySupported: boolean;
  readonly digest: string;
}

export interface Resource2SkillSmokeFixture {
  readonly suite: 'resource2skill';
  readonly domain: Resource2SkillDomain;
  readonly timeoutSec: number;
  readonly kwargs: Readonly<Record<string, CompetitorJsonValue>>;
  readonly expectedArtifacts: readonly string[];
  readonly digest: string;
}

export function isResource2SkillDomain(value: unknown): value is Resource2SkillDomain {
  return typeof value === 'string' && RESOURCE2SKILL_DOMAINS.some((known) => known === value);
}

function requireDomain(domain: unknown): Resource2SkillDomain {
  if (!isResource2SkillDomain(domain)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'unknown Resource2Skill domain',
      { domain },
    );
  }
  return domain;
}

// Optional catalogue strings: null, an omitted key and a blank string all mean
// "absent" (18 reaper rows publish `source_video: ""`), while a non-string is
// still refused.
function optionalString(raw: unknown, label: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, `${label} must be a string`, { label });
  }
  return raw.trim().length === 0 ? null : raw;
}

function parseSkill(raw: unknown, index: number): Resource2SkillSkill {
  const record = requirePlainObject(raw, `skills[${index}]`);
  const skillId = requireString(record.skill_id, `skills[${index}].skill_id`);
  const skillName = requireString(record.skill_name, `skills[${index}].skill_name`);
  const category = requireString(record.category, `skills[${index}].category`);
  const detailPath = optionalString(record.detail_path, `skills[${index}].detail_path`);
  if (detailPath !== null && !detailPath.startsWith(`${category}/`)) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      `skills[${index}].detail_path must live under its category`,
      { category, detailPath },
    );
  }
  const sourceVideo = optionalString(record.source_video, `skills[${index}].source_video`);
  const tier = optionalString(record.tier, `skills[${index}].tier`);
  return Object.freeze({ skillId, skillName, category, detailPath, sourceVideo, tier });
}

export function normalizeResource2SkillIndex(domain: unknown, raw: unknown): Resource2SkillIndex {
  const known = requireDomain(domain);
  let updatedAt: string | null = null;
  let total: number;
  let rawSkills: readonly unknown[];
  if (Array.isArray(raw)) {
    total = raw.length;
    if (total === 0) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.COUNT,
        'a bare-array index must not be empty',
        { domain: known },
      );
    }
    rawSkills = raw;
  } else {
    const record = requirePlainObject(raw, 'Resource2Skill index');
    updatedAt = requireString(record.updated_at, 'updated_at');
    total = requireNonNegativeInteger(record.total, 'total', COMPETITOR_SUITE_ERRORS.COUNT);
    if (!Array.isArray(record.skills)) {
      throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, 'skills must be an array');
    }
    if (total === 0 || record.skills.length !== total) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.COUNT,
        'index total must match the skill list',
        { actual: record.skills.length, total },
      );
    }
    rawSkills = record.skills;
  }
  const skills: Resource2SkillSkill[] = [];
  for (let index = 0; index < rawSkills.length; index += 1) {
    skills.push(parseSkill(rawSkills[index], index));
  }
  const ids = requireUniqueIds(skills.map((skill) => skill.skillId), `Resource2Skill ${known}`);
  return Object.freeze({
    suite: 'resource2skill' as const,
    domain: known,
    total,
    updatedAt,
    skills: Object.freeze(skills),
    digest: digestOf({ suite: 'resource2skill', domain: known, updatedAt, ids }),
  });
}

function parseVerbs(raw: unknown, label: string): readonly string[] {
  const verbs = requireUniqueIds(requireStringArray(raw, label), label);
  if (verbs.length === 0) {
    throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, `${label} must not be empty`, { label });
  }
  return verbs;
}

function parseTierToVerbs(raw: unknown, verbs: readonly string[]): Record<Resource2SkillTier, readonly string[]> {
  const record = requirePlainObject(raw, 'tier_to_verbs');
  const keys = Object.keys(record).sort();
  const expected = [...RESOURCE2SKILL_TIERS].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'tier_to_verbs must declare exactly T1 through T5',
      { keys },
    );
  }
  const tiers = {} as Record<Resource2SkillTier, readonly string[]>;
  for (const tier of RESOURCE2SKILL_TIERS) {
    const tierVerbs = requireStringArray(record[tier], `tier_to_verbs.${tier}`);
    for (const verb of tierVerbs) {
      if (!verbs.includes(verb)) {
        throw new CompetitorSuiteError(
          COMPETITOR_SUITE_ERRORS.INPUT,
          `tier ${tier} lists undeclared verb ${verb}`,
          { tier, verb },
        );
      }
    }
    tiers[tier] = Object.freeze(tierVerbs);
  }
  return tiers;
}

export function normalizeResource2SkillCapabilities(
  domain: unknown,
  raw: unknown,
): Resource2SkillCapabilities {
  const known = requireDomain(domain);
  const record = requirePlainObject(raw, 'Resource2Skill capabilities');
  const declared = requireString(record.domain, 'domain');
  if (declared !== known) {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'capabilities domain must match the requested domain',
      { declared, domain: known },
    );
  }
  const verbs = parseVerbs(record.verbs, 'verbs');
  const tierToVerbs = parseTierToVerbs(record.tier_to_verbs, verbs);
  const referenceOnlySupported = record.reference_only_supported;
  if (typeof referenceOnlySupported !== 'boolean') {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'reference_only_supported must be a boolean',
    );
  }
  return Object.freeze({
    suite: 'resource2skill' as const,
    domain: known,
    verbs,
    tierToVerbs: Object.freeze(tierToVerbs),
    referenceOnlySupported,
    digest: digestOf({ suite: 'resource2skill', domain: known, verbs, tierToVerbs }),
  });
}

function assertJsonValue(value: unknown, label: string): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return;
  if (typeof value === 'string') return;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertJsonValue(value[index], `${label}[${index}]`);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      assertJsonValue(entry, `${label}.${key}`);
    }
    return;
  }
  throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, `${label} must be a JSON value`, { label });
}

export function normalizeResource2SkillSmokeFixture(
  domain: unknown,
  raw: unknown,
): Resource2SkillSmokeFixture {
  const known = requireDomain(domain);
  const record = requirePlainObject(raw, 'Resource2Skill smoke fixture');
  const kwargs = requirePlainObject(record.kwargs, 'kwargs');
  assertJsonValue(kwargs, 'kwargs');
  const expectedArtifacts = requireStringArray(record.expected_artifacts, 'expected_artifacts');
  const timeoutSec = requirePositiveNumber(record.timeout_sec, 'timeout_sec');
  return Object.freeze({
    suite: 'resource2skill' as const,
    domain: known,
    timeoutSec,
    kwargs: Object.freeze(JSON.parse(canonicalJson(kwargs)) as Record<string, CompetitorJsonValue>),
    expectedArtifacts,
    digest: digestOf({ suite: 'resource2skill', domain: known, kwargs, expectedArtifacts, timeoutSec }),
  });
}

export function resource2SkillIndexPath(domain: Resource2SkillDomain): string {
  return `${RESOURCE2SKILL_SOURCE.skillsLibraryDir}/${domain}/${RESOURCE2SKILL_SOURCE.indexFile}`;
}

export function resource2SkillCapabilitiesPath(domain: Resource2SkillDomain): string {
  return `${RESOURCE2SKILL_SOURCE.domainsDir}/${domain}/${RESOURCE2SKILL_SOURCE.capabilitiesFile}`;
}

export function resource2SkillSmokeFixturePath(domain: Resource2SkillDomain): string {
  return `${RESOURCE2SKILL_SOURCE.domainsDir}/${domain}/${RESOURCE2SKILL_SOURCE.smokeFixtureFile}`;
}
