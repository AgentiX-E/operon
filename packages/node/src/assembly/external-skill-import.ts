// Host-side external-skill import: an uploaded skill directory is reviewed by
// the nine-stage directory importer, its declared dependencies are installed
// by the host package managers, and the accepted skill is projected into one
// usable bundle: a SkillWiki node, a frozen OaK ontology kernel over the
// accepted steps, and a deterministic memory note proposed through the host's
// injected memory runtime.
//
// Stages and their refusal codes:
//   ingest..evidence  delegated to createSkillImport (nine audited stages)
//   install           host package plane resolve + mount, SBOM digest  E_NODE_PACKAGE_*
//   ontology          derive + compile the step ontology kernel        E_OAK_*
//   memory            propose the deterministic note to the memory port degraded codes refuse
//
// Every stage before `install` is side-effect free up to projection, and the
// package plane never installs before the review approved the exact manifest
// that declared the dependencies. Projection is content addressed, so a
// refusal at `install`, `ontology` or `memory` can be retried without
// duplicating wiki nodes. Evaluation logic never lives here.

import { oak as __oak } from '@agentix-e/operon-runtime';
import { NodeError, NODE_ERRORS } from '../errors.js';
import { detectSkillPackage } from './package-plane.js';
import type { PackageDetection, PackageSbomEntry } from './package-plane.js';
import { createEnvironmentStore } from '../env-store.js';
import type { EnvironmentStore } from '../env-store.js';
import { createSkillImport } from './skill-import.js';
import type { SkillImportInput, SkillImportOptions } from './skill-import.js';

export const EXTERNAL_SKILL_IMPORT_STAGES = Object.freeze([
  'ingest', 'declare', 'manifest', 'normalize', 'gates', 'review', 'project', 'index', 'evidence',
  'install', 'ontology', 'memory',
] as const);

export type ExternalSkillImportStage = (typeof EXTERNAL_SKILL_IMPORT_STAGES)[number];

const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const MEMORY_NOTE_MAX_CHARS = 2000;
const MEMORY_NOTE_MAX_STEPS = 12;
const MEMORY_NOTE_MAX_PACKAGES = 12;

export interface ExternalSkillImportMemoryPort {
  propose(input: unknown): unknown;
}

export interface ExternalSkillImportOptions {
  readonly wiki: {
    put(skill: unknown): unknown;
    get(digest: string): unknown;
  };
  /** Optional memory runtime; when present a deterministic note is proposed. */
  readonly memory?: ExternalSkillImportMemoryPort;
  /** Environment store that materializes declared dependencies; defaults to OPERON_ENV_ROOT when set. */
  readonly environment?: EnvironmentStore;
  /** Dispatcher used by the index stage; defaults to one over the same wiki. */
  readonly dispatcher?: SkillImportOptions['dispatcher'];
  /** Author recorded on the review; defaults to `operon-external-import`. */
  readonly author?: string;
  /** Offline override forwarded to `plane.resolve`; unset keeps the plane default. */
  readonly offline?: boolean;
}

export interface ExternalSkillImportStageRecord {
  readonly stage: ExternalSkillImportStage;
  readonly ok: boolean;
  readonly code: string | null;
  readonly detail: string | null;
}

export interface ExternalSkillImportPackages {
  readonly sources: readonly string[];
  readonly sbom: readonly PackageSbomEntry[];
  readonly sbomDigest: string | null;
  readonly environment: { readonly key: string; readonly layout: string } | null;
}

export interface ExternalSkillImportOntology {
  readonly id: string;
  readonly fingerprint: string;
  readonly records: number;
  readonly frozen: boolean;
}

export interface ExternalSkillImportMemory {
  readonly admitted: boolean;
  readonly id: string | null;
  readonly code: string | null;
}

export interface ExternalSkillImportResult {
  readonly ok: boolean;
  readonly stage: ExternalSkillImportStage;
  readonly code: string | null;
  readonly detail: string | null;
  readonly stages: readonly ExternalSkillImportStageRecord[];
  readonly digest: string | null;
  readonly path: readonly string[] | null;
  readonly name: string | null;
  readonly reviewId: string | null;
  readonly manifestDigest: string | null;
  readonly skillDigest: string | null;
  readonly securityFlags: readonly string[];
  readonly retrievalRank: number | null;
  readonly packages: ExternalSkillImportPackages | null;
  readonly ontology: ExternalSkillImportOntology | null;
  readonly memory: ExternalSkillImportMemory | null;
}

export interface ExternalSkillImporter {
  readonly stages: readonly ExternalSkillImportStage[];
  importSkill(input: SkillImportInput): Promise<ExternalSkillImportResult>;
}

export interface ExternalSkillStepLike {
  readonly op: string;
  readonly description: string;
}

interface SkillNodeLike {
  readonly name: string;
  readonly description: string;
  readonly steps: readonly ExternalSkillStepLike[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const codeOf = (error: unknown, fallback: string): string => {
  const code = isObject(error) ? error.code : undefined;
  return typeof code === 'string' ? code : fallback;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const emptyResult = (stages: readonly ExternalSkillImportStageRecord[], stage: ExternalSkillImportStage,
  code: string, detail: string, extras: Partial<ExternalSkillImportResult> = {}): ExternalSkillImportResult =>
  Object.freeze({
    ok: false,
    stage,
    code,
    detail,
    stages: Object.freeze([...stages]),
    digest: null,
    path: null,
    name: null,
    reviewId: null,
    manifestDigest: null,
    skillDigest: null,
    securityFlags: Object.freeze([]),
    retrievalRank: null,
    packages: null,
    ontology: null,
    memory: null,
    ...extras,
  });

/** Deterministic ontology over accepted skill steps (one class, three string properties). */
export function deriveExternalSkillOntology(
  skill: { readonly steps: readonly ExternalSkillStepLike[] },
  id: string,
): {
  readonly ontology: Record<string, unknown>;
  readonly records: ReadonlyArray<Record<string, string>>;
} {
  const ontology = {
    id: `urn:operon:externalskill:${id}`,
    classes: [{ id: 'SkillAction', label: 'Skill action' }],
    properties: [
      { id: 'step', kind: 'datatype', domain: 'SkillAction', range: XSD_STRING, required: true, primaryKey: true },
      { id: 'op', kind: 'datatype', domain: 'SkillAction', range: XSD_STRING, required: true },
      { id: 'description', kind: 'datatype', domain: 'SkillAction', range: XSD_STRING, required: true },
    ],
    restrictions: [],
  };
  const records = skill.steps.map((step, index) => ({
    __type: 'SkillAction',
    step: String(index + 1),
    op: step.op,
    description: step.description,
  }));
  return { ontology, records };
}

/** Deterministic memory note summarizing the installed external skill. */
export function externalSkillMemoryNote(input: {
  readonly name: string;
  readonly description: string;
  readonly steps: readonly ExternalSkillStepLike[];
  readonly packages: ExternalSkillImportPackages;
  readonly digest: string;
}): string {
  const shownSteps = input.steps.slice(0, MEMORY_NOTE_MAX_STEPS)
    .map((step) => `${step.op}: ${step.description}`);
  const hiddenSteps = input.steps.length - shownSteps.length;
  const packages = input.packages.sbom.map((entry) => `${entry.name}@${entry.version}`);
  const shownPackages = packages.slice(0, MEMORY_NOTE_MAX_PACKAGES);
  const hiddenPackages = packages.length - shownPackages.length;
  const header = `External skill "${input.name}" (${input.steps.length} steps, digest ${input.digest.slice(0, 12)}): ${input.description}`;
  const steps = `Steps: ${shownSteps.join('; ')}${hiddenSteps > 0 ? `; and ${hiddenSteps} more` : ''}.`;
  const deps = packages.length === 0
    ? ''
    : ` Dependencies: ${shownPackages.join(', ')}${hiddenPackages > 0 ? `, and ${hiddenPackages} more` : ''}.`;
  return `${header}. ${steps}${deps}`.slice(0, MEMORY_NOTE_MAX_CHARS);
}

export function createExternalSkillImport(options: ExternalSkillImportOptions): ExternalSkillImporter {
  if (!isObject(options) || !isObject(options.wiki)
    || typeof options.wiki.put !== 'function' || typeof options.wiki.get !== 'function') {
    throw new NodeError(NODE_ERRORS.SKILL_IMPORT_INPUT, 'createExternalSkillImport requires a wiki with put() and get()');
  }
  if (options.memory !== undefined && (!isObject(options.memory) || typeof options.memory.propose !== 'function')) {
    throw new NodeError(NODE_ERRORS.SKILL_IMPORT_INPUT, 'memory must expose a propose function');
  }
  if (options.environment !== undefined && (!isObject(options.environment)
    || typeof options.environment.materialize !== 'function')) {
    throw new NodeError(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'environment must expose materialize()');
  }
  if (options.offline !== undefined && typeof options.offline !== 'boolean') {
    throw new NodeError(NODE_ERRORS.SKILL_IMPORT_INPUT, 'offline must be a boolean');
  }
  const wiki = options.wiki;
  const memory = options.memory;
  const author = options.author === undefined ? 'operon-external-import' : options.author;
  const offline = options.offline;
  const innerOptions: SkillImportOptions = {
    wiki: wiki as unknown as SkillImportOptions['wiki'],
    author,
    ...(options.dispatcher === undefined ? {} : { dispatcher: options.dispatcher }),
  };
  const environmentFor = (): EnvironmentStore | null => {
    if (options.environment !== undefined) return options.environment;
    const root = process.env.OPERON_ENV_ROOT;
    if (root === undefined || root.length === 0) return null;
    return createEnvironmentStore({ root, ...(offline === undefined ? {} : { policy: { offline } }) });
  };
  const inner = createSkillImport(innerOptions);

  const importSkill = async (input: SkillImportInput): Promise<ExternalSkillImportResult> => {
    const stages: ExternalSkillImportStageRecord[] = [];
    const record = (stage: ExternalSkillImportStage, ok: boolean, code: string | null, detail: string | null): void => {
      stages.push(Object.freeze({ stage, ok, code, detail }));
    };
    const refusal = (stage: ExternalSkillImportStage, code: string, detail: string,
      extras: Partial<ExternalSkillImportResult> = {}): ExternalSkillImportResult => {
      record(stage, false, code, detail);
      return emptyResult(stages, stage, code, detail, extras);
    };

    // 1..9: the nine-stage directory importer owns ingest..evidence.
    const base = inner.importSkill(input);
    for (const step of base.stages) {
      stages.push(Object.freeze({
        stage: step.stage as ExternalSkillImportStage,
        ok: step.ok,
        code: step.code,
        detail: step.detail,
      }));
    }
    const carried: Partial<ExternalSkillImportResult> = {
      digest: base.digest,
      path: base.path,
      name: base.name,
      reviewId: base.reviewId,
      manifestDigest: base.manifestDigest,
      skillDigest: base.skillDigest,
      securityFlags: base.securityFlags,
      retrievalRank: base.retrievalRank,
    };
    if (!base.ok) {
      // The directory importer always names the refusing stage and code.
      return emptyResult(stages, base.stage as ExternalSkillImportStage,
        base.code as string, base.detail as string, carried);
    }
    const digest = base.digest as string;
    const path = base.path as readonly string[];

    // 10. install: the host materializes declared dependencies into an immutable environment.
    let packages: ExternalSkillImportPackages;
    try {
      const detection: PackageDetection = detectSkillPackage(input.dir);
      if (detection.declarations.length === 0) {
        packages = Object.freeze({
          sources: Object.freeze([...detection.sources]),
          sbom: Object.freeze([]),
          sbomDigest: null,
          environment: null,
        });
        record('install', true, null, 'no declared dependencies');
      } else {
        const environment = environmentFor();
        if (environment === null) {
          return refusal('install', NODE_ERRORS.CONFIG,
            'declared dependencies need an environment store (set OPERON_ENV_ROOT or inject environment)', carried);
        }
        const resolution = environment.materialize({
          skillDir: input.dir,
          skillDigest: digest,
          scriptsDir: detection.scriptsDir,
          declarations: detection.declarations,
          pep723: detection.pep723.map((entry) => ({ script: entry.script, dependencies: entry.dependencies })),
          ...(offline === undefined ? {} : { offline }),
        });
        if (!resolution.ok) {
          return refusal('install', resolution.code ?? NODE_ERRORS.PACKAGE_RESOLVE,
            resolution.problems.join('; ') || 'package resolution failed', carried);
        }
        packages = Object.freeze({
          sources: Object.freeze([...detection.sources]),
          sbom: Object.freeze(resolution.sbom.map((entry) => Object.freeze({ ...entry }))),
          sbomDigest: resolution.sbomDigest,
          environment: resolution.key === null || resolution.layout === null
            ? null
            : Object.freeze({ key: resolution.key, layout: resolution.layout }),
        });
        record('install', true, null, `${resolution.steps.length} step(s), ${packages.sbom.length} sbom entries`);
      }
    } catch (error) {
      return refusal('install', codeOf(error, NODE_ERRORS.PACKAGE_PLANE_INVALID), messageOf(error), carried);
    }
    const extras: Partial<ExternalSkillImportResult> = { ...carried, packages };

    // 11. ontology: derive and compile the step ontology kernel over the accepted node.
    const node = wiki.get(digest) as SkillNodeLike;
    const id = path[3] as string;
    const derived = deriveExternalSkillOntology(node, id);
    const fingerprint = `sha256:${base.manifestDigest as string}`;
    const kernel = __oak.ontologyKernel({
      ontology: derived.ontology,
      records: derived.records,
      fingerprint,
    }) as { frozen?: boolean };
    const ontology: ExternalSkillImportOntology = Object.freeze({
      id: `urn:operon:externalskill:${id}`,
      fingerprint,
      records: derived.records.length,
      frozen: kernel.frozen === true,
    });
    record('ontology', true, null, `${ontology.id} over ${ontology.records} records`);
    const projectedExtras: Partial<ExternalSkillImportResult> = { ...extras, ontology };

    // 12. memory: deterministic note proposed through the injected memory runtime.
    let memoryOutcome: ExternalSkillImportMemory | null = null;
    if (memory !== undefined) {
      const note = externalSkillMemoryNote({
        name: node.name,
        description: node.description,
        steps: node.steps,
        packages,
        digest,
      });
      let raw: unknown;
      try {
        raw = await memory.propose({
          text: note,
          id: `external-skill:${digest.slice(0, 16)}`,
          context: { digest, manifest: base.manifestDigest },
        });
      } catch (error) {
        return refusal('memory', codeOf(error, NODE_ERRORS.MEMORY_FAILED), messageOf(error), projectedExtras);
      }
      if (!isObject(raw)) {
        return refusal('memory', NODE_ERRORS.MEMORY_FAILED, 'memory propose returned a non-object', projectedExtras);
      }
      if (raw.ok !== true) {
        const code = typeof raw.code === 'string' ? raw.code : NODE_ERRORS.MEMORY_FAILED;
        const cause = typeof raw.cause === 'string' ? raw.cause : '';
        return refusal('memory', code, cause.length > 0 ? cause : 'memory propose degraded', projectedExtras);
      }
      if (typeof raw.admitted !== 'boolean') {
        return refusal('memory', NODE_ERRORS.MEMORY_FAILED, 'memory propose result needs a boolean admitted', projectedExtras);
      }
      memoryOutcome = Object.freeze({
        admitted: raw.admitted,
        id: typeof raw.id === 'string' ? raw.id : null,
        code: null,
      });
      record('memory', true, null, raw.admitted ? 'memory note admitted' : 'memory note not admitted');
    } else {
      record('memory', true, null, 'no memory port configured');
    }

    return Object.freeze({
      ok: true,
      stage: 'memory',
      code: null,
      detail: null,
      stages: Object.freeze([...stages]),
      digest,
      path,
      name: base.name,
      reviewId: base.reviewId,
      manifestDigest: base.manifestDigest,
      skillDigest: base.skillDigest,
      securityFlags: base.securityFlags,
      retrievalRank: base.retrievalRank,
      packages,
      ontology,
      memory: memoryOutcome,
    });
  };

  return Object.freeze({ stages: EXTERNAL_SKILL_IMPORT_STAGES, importSkill });
}
