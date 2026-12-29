// Host-side Skill2Skills import pipeline: one skill directory walks nine
// audited stages and stops at the first refusal with that stage's named code.
//
// Stages and their refusal codes:
//   ingest    read SKILL.md, parse frontmatter and body       E_SKILL_NO_STEPS at normalize
//   declare   supply-chain scan + dependency declarations    record only, never auto-decide
//   manifest  content-addressed file manifest                  E_SKILL_MANIFEST_INPUT
//   normalize five-rule normalization to the closed gate vocabulary  E_SKILL_NO_STEPS
//   gates     evaluateGates in SKILL_GATE_ORDER               E_SKILL_UNSAFE / UNEXECUTABLE / INCOMPLETE / NO_LIFT
//   review    ReviewStore approval by a non-author actor      E_SKILL_REVIEW_REQUIRED
//   project   digest-bound register into SkillWiki            E_SKILL_REVIEW_REQUIRED
//   index     dispatcher retrieves the projected node         diagnostic rank only
//   evidence  manifest reconciles against the directory       E_SKILL_MANIFEST_DIGEST
//
// Nothing here fabricates missing evidence: an absent holdout stays
// E_SKILL_NO_LIFT, an absent approval stays E_SKILL_REVIEW_REQUIRED, and a
// supply-chain hit stays a recorded `compatibility.securityScan` that needs a
// human review note before projection. Evaluation logic never lives here; the
// caller supplies the measured holdout pair and the retrieval query.

import { readFileSync, readdirSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { agent as __agent, skills as __skills } from '@agentix-e/operon-runtime';
import { SKILL_ERRORS } from '@agentix-e/operon-specs';
import { NodeError, NODE_ERRORS } from '../errors.js';
import { createPackagePlane } from './package-plane.js';
import type { PackagePlane } from './package-plane.js';
import { scanSkillDirectory, toSecurityScanRecord } from './supply-chain-scan.js';

export const SKILL_IMPORT_STAGES = Object.freeze([
  'ingest', 'declare', 'manifest', 'normalize', 'gates', 'review', 'project', 'index', 'evidence',
] as const);

export type SkillImportStage = (typeof SKILL_IMPORT_STAGES)[number];

const SKIP_DIRS = new Set(['.git', 'node_modules', '.operon']);
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const CONTENT_ID = /^[0-9a-f]{6,64}$/;

export interface SkillImportLift {
  readonly withSkill: number;
  readonly without: number;
}

export interface SkillImportInput {
  readonly dir: string;
  readonly platform: string;
  readonly category: string;
  readonly id?: string;
  readonly origin?: string;
  readonly approve?: boolean;
  readonly actor?: string;
  readonly note?: string;
  readonly lift?: SkillImportLift;
  readonly query?: string;
}

export interface SkillImportStageRecord {
  readonly stage: SkillImportStage;
  readonly ok: boolean;
  readonly code: string | null;
  readonly detail: string | null;
}

export interface SkillImportResult {
  readonly ok: boolean;
  readonly stage: SkillImportStage;
  readonly code: string | null;
  readonly detail: string | null;
  readonly stages: readonly SkillImportStageRecord[];
  readonly digest: string | null;
  readonly skillDigest: string | null;
  readonly manifestDigest: string | null;
  readonly path: readonly string[] | null;
  readonly name: string | null;
  readonly reviewId: string | null;
  readonly frontmatterOk: boolean;
  readonly frontmatterIssues: readonly unknown[];
  readonly securityFlags: readonly string[];
  readonly normalization: {
    readonly rules: readonly string[];
    readonly evidence: readonly unknown[];
    readonly referenceOnly: boolean;
  } | null;
  readonly retrievalRank: number | null;
}

export interface SkillImportOptions {
  readonly wiki: InstanceType<typeof __skills.SkillWiki>;
  /** Closed tool registry for the executability gate; defaults to the gate vocabulary. */
  readonly registry?: unknown;
  /** Package plane used for declaration detection; defaults to the host plane. */
  readonly plane?: PackagePlane;
  /** Dispatcher used for the index stage; defaults to one over the same wiki. */
  readonly dispatcher?: ReturnType<typeof __skills.createSkillDispatcher>;
  /** Author recorded on the review; defaults to `operon-import`. */
  readonly author?: string;
  /** File reader seam: lets a host (or test) supply the directory snapshot. */
  readonly readFiles?: (dir: string) => ReadonlyArray<{ readonly path: string; readonly content: string }>;
}

export interface SkillImporter {
  readonly stages: readonly SkillImportStage[];
  importSkill(input: SkillImportInput): SkillImportResult;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const codeOf = (error: unknown, fallback: string): string => {
  const code = isObject(error) ? error.code : undefined;
  return typeof code === 'string' ? code : fallback;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** List every regular skill file (skipping VCS, cache and package caches), sorted. */
export function listSkillFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(current, entry.name));
      } else if (entry.isFile()) {
        out.push(join(current, entry.name));
      }
    }
  };
  walk(dir);
  return out;
}

/** Read every regular skill file as UTF-8 text with POSIX relative paths. */
function collectSkillFiles(dir: string): Array<{ path: string; content: string }> {
  return listSkillFiles(dir).map((file) => ({
    path: relative(dir, file).split('\\').join('/'),
    content: readFileSync(file, 'utf8'),
  }));
}

/** Validate importer options and return the staged importer. */
export function createSkillImport(options: SkillImportOptions): SkillImporter {
  if (!isObject(options) || !isObject(options.wiki)
    || typeof options.wiki.put !== 'function' || typeof options.wiki.get !== 'function') {
    throw new NodeError(NODE_ERRORS.SKILL_IMPORT_INPUT, 'createSkillImport requires a wiki with put() and get()');
  }
  const wiki = options.wiki;
  const registry = options.registry === undefined ? __skills.NORMALIZE_OPS : options.registry;
  const plane = options.plane === undefined ? createPackagePlane() : options.plane;
  const dispatcher = options.dispatcher === undefined
    ? __skills.createSkillDispatcher(wiki)
    : options.dispatcher;
  const author = options.author === undefined ? 'operon-import' : options.author;
  const readFiles = options.readFiles === undefined ? collectSkillFiles : options.readFiles;

  const importSkill = (input: SkillImportInput): SkillImportResult => {
    const stages: SkillImportStageRecord[] = [];
    const record = (
      stage: SkillImportStage, ok: boolean, code: string | null, detail: string | null,
    ): void => {
      stages.push(Object.freeze({ stage, ok, code, detail }));
    };
    const refusal = (
      stage: SkillImportStage, code: string, detail: string, extras: Partial<SkillImportResult> = {},
    ): SkillImportResult => {
      record(stage, false, code, detail);
      return Object.freeze({
        ok: false,
        stage,
        code,
        detail,
        stages: Object.freeze([...stages]),
        digest: null,
        skillDigest: null,
        manifestDigest: null,
        path: null,
        name: null,
        reviewId: null,
        frontmatterOk: false,
        frontmatterIssues: Object.freeze([]),
        securityFlags: Object.freeze([]),
        normalization: null,
        retrievalRank: null,
        ...extras,
      });
    };

    if (!isObject(input)) {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_INPUT, 'import input must be an object');
    }
    const { dir, platform, category } = input;
    if (typeof dir !== 'string' || dir.length === 0) {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_INPUT, 'dir must be a non-empty path');
    }
    if (typeof platform !== 'string' || !SEGMENT.test(platform)) {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_INPUT, 'platform must be a single namespace segment');
    }
    if (typeof category !== 'string' || !SEGMENT.test(category)) {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_INPUT, 'category must be a single namespace segment');
    }
    if (input.id !== undefined && (typeof input.id !== 'string' || !CONTENT_ID.test(input.id))) {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_INPUT, 'id must be a lowercase hex content id');
    }

    // 1. ingest: SKILL.md text, frontmatter compliance, ordered action lines.
    let skillText: string;
    try {
      skillText = readFileSync(join(dir, 'SKILL.md'), 'utf8');
    } catch {
      return refusal('ingest', NODE_ERRORS.SKILL_IMPORT_SOURCE, `SKILL.md not found in ${dir}`);
    }
    const body = __skills.parseSkillBody(skillText);
    const frontmatter = __skills.validateFrontmatter(body.frontmatter, { directoryName: basename(dir) });
    record('ingest', true, null, frontmatter.ok
      ? 'frontmatter compliant'
      : `frontmatter issues: ${frontmatter.issues.map((issue) => issue.code).join(',')}`);

    // 2. declare: supply-chain scan and dependency declarations (recorded, never decided).
    let securityScan: Record<string, unknown>;
    let declaration: Record<string, unknown>;
    try {
      const scan = scanSkillDirectory(dir);
      securityScan = toSecurityScanRecord(scan);
      const detection = plane.detect(dir);
      declaration = {
        present: { ...detection.present },
        sources: [...detection.sources],
        scriptsFiles: [...detection.scriptsFiles],
      };
    } catch (error) {
      return refusal('declare', codeOf(error, NODE_ERRORS.SKILL_IMPORT_INPUT), messageOf(error));
    }
    const flagged = securityScan.flagged === true;
    const securityFlags = flagPatterns(securityScan);
    record('declare', true, null, flagged
      ? `security scan flagged ${securityFlags.length} patterns for human review`
      : 'security scan clean');

    // 3. manifest: one digest binds the whole file set.
    let files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
    let manifest: ReturnType<typeof __skills.buildSkillManifest>;
    try {
      files = readFiles(dir);
      manifest = __skills.buildSkillManifest(files as Array<{ path: string; content: string }>);
    } catch (error) {
      return refusal('manifest', codeOf(error, __skills.SKILL_MANIFEST_ERRORS.INPUT), messageOf(error));
    }
    const manifestDigest = manifest.digest;
    record('manifest', true, null, `manifest ${manifestDigest.slice(0, 12)} over ${manifest.files.length} files`);

    // 4. normalize: natural-language steps to the closed gate vocabulary.
    const normalized = __skills.normalizeToGateVocabulary(skillText);
    if (!normalized.ok) {
      return refusal('normalize', normalized.code as string, 'no extractable action step in SKILL.md', {
        frontmatterOk: frontmatter.ok,
        frontmatterIssues: frontmatter.issues,
        securityFlags,
      });
    }
    const normalization = Object.freeze({
      rules: normalized.rules,
      evidence: normalized.evidence,
      referenceOnly: normalized.referenceOnly,
    });
    record('normalize', true, null, `${normalized.steps.length} steps over ${normalized.rules.length} rules`);

    // 5. gates: safety -> executability -> completeness -> lift, first refusal wins.
    const name = typeof body.frontmatter.name === 'string' && body.frontmatter.name.length > 0
      ? body.frontmatter.name
      : basename(dir);
    const description = body.frontmatter.description ?? '';
    const gateSteps = normalized.steps.map((step) => ({
      op: step.op,
      description: step.description as string,
      origin: step.origin,
    }));
    const gateInput = { steps: gateSteps };
    const gates = __skills.evaluateGates(gateInput, input.lift === undefined
      ? { registry }
      : { registry, holdout: { withSkill: input.lift.withSkill, without: input.lift.without } });
    if (!gates.ok) {
      return refusal('gates', gates.code, gates.reason, {
        frontmatterOk: frontmatter.ok,
        frontmatterIssues: frontmatter.issues,
        securityFlags,
        normalization,
        name,
      });
    }
    record('gates', true, null, gates.gates.map((gate) => gate.gate).join('>'));

    // 6. review: an approval by an actor other than the author, digest bound.
    const id = input.id === undefined ? manifestDigest.slice(0, 16) : input.id;
    const path = Object.freeze(['skills', platform, category, id]);
    const skill = {
      path: [...path],
      name,
      description,
      steps: gateSteps,
      version: 1,
      compatibility: Object.freeze({
        spec: 'agent-skills/1',
        frontmatter: { ok: frontmatter.ok, issues: [...frontmatter.issues] },
        securityScan,
        declaration,
        normalization,
        manifestDigest,
      }),
      provenance: Object.freeze({
        origin: typeof input.origin === 'string' && input.origin.length > 0 ? input.origin : 'import',
        platform,
        category,
        manifestDigest,
        author,
      }),
    };
    const store = new __agent.ReviewStore();
    const review = __skills.createSkillReview({ store });
    const submitted = review.submit(skill, { revision: 1, author });
    const reviewExtras: Partial<SkillImportResult> = {
      frontmatterOk: frontmatter.ok,
      frontmatterIssues: frontmatter.issues,
      securityFlags,
      normalization,
      name,
      manifestDigest,
      path,
      reviewId: submitted.reviewId,
    };
    try {
      if (input.approve !== true) {
        throw new NodeError(SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED, 'approval is required before projection');
      }
      // A supply-chain hit is never auto-approved: it needs a human note.
      if (flagged && (typeof input.note !== 'string' || input.note.trim().length === 0)) {
        throw new NodeError(SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED,
          'security scan flagged this skill; a human review note is required to approve');
      }
      review.decide({
        decision: 'approve',
        actor: input.actor === undefined ? 'operon-reviewer' : input.actor,
        note: input.note ?? '',
        expectedRevision: submitted.revision,
        expectedDigest: submitted.digest,
      });
    } catch (error) {
      return refusal('review', codeOf(error, SKILL_ERRORS.E_SKILL_REVIEW_REQUIRED), messageOf(error), reviewExtras);
    }
    record('review', true, null, `approved by ${input.actor === undefined ? 'operon-reviewer' : input.actor}`);

    // 7. project: digest-bound registration into the wiki.
    const registered = review.register({ wiki });
    if (!registered.ok) {
      return refusal('project', registered.code, 'wiki registration was refused', reviewExtras);
    }
    const node = registered.node as { readonly digest: string };
    record('project', true, null, `projected at ${path.join('/')}`);

    // 8. index: the dispatcher must be able to retrieve the projected node.
    const query = input.query !== undefined && input.query.length > 0
      ? input.query
      : `${name} ${description}`;
    const hits = dispatcher.retrieve(query, { topK: 5 });
    const rankIndex = hits.findIndex((hit) => hit.digest === node.digest);
    const retrievalRank = rankIndex < 0 ? null : rankIndex + 1;
    record('index', rankIndex >= 0, null,
      rankIndex >= 0 ? `rank:${String(rankIndex + 1)}` : 'not returned by the dispatcher');

    // 9. evidence: the directory still reconciles to the manifest that was reviewed.
    let verified = false;
    try {
      const fresh = readFiles(dir);
      verified = __skills.verifySkillManifestFiles(manifest, fresh as Array<{ path: string; content: string }>);
    } catch {
      verified = false;
    }
    if (!verified) {
      return refusal('evidence', __skills.SKILL_MANIFEST_ERRORS.DIGEST,
        'manifest no longer reconciles with the skill directory', reviewExtras);
    }
    record('evidence', true, null, `manifest ${manifestDigest.slice(0, 12)} verified`);

    return Object.freeze({
      ok: true,
      stage: 'evidence',
      code: null,
      detail: null,
      stages: Object.freeze([...stages]),
      digest: node.digest,
      skillDigest: __skills.hash(skill),
      manifestDigest,
      path,
      name,
      reviewId: submitted.reviewId,
      frontmatterOk: frontmatter.ok,
      frontmatterIssues: frontmatter.issues,
      securityFlags,
      normalization,
      retrievalRank,
    });
  };

  return Object.freeze({ stages: SKILL_IMPORT_STAGES, importSkill });
}

function flagPatterns(securityScan: Record<string, unknown>): readonly string[] {
  const matches = securityScan.matches as ReadonlyArray<{ readonly patternId: string }>;
  return Object.freeze([...new Set(matches.map((match) => match.patternId))].sort());
}
