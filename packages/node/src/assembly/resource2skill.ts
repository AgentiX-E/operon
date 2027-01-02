// Host-side Resource2Skill import: the four resource pre-stages
// (evidence -> distill -> accept -> package) followed by the baseline nine
// audited import stages. The packaged wiki directory is materialized into a
// temporary directory, imported through `createSkillImport`, and removed on
// every path; nothing reaches the wiki unless every stage approved.
//
// Model selection is an explicit opt-in: when a selector is configured the
// `distill` slot is recorded for every successful package, and the `vision`
// slot only when the vision provider actually annotated a frame. Offline
// online-acquisition is disabled by default; an enabled run never inherits an
// automatic approval from the importer options.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RESOURCE2SKILL_ERRORS } from '@agentix-e/operon-specs';
import type { SkillDistillCandidate } from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';
import { NodeError, NODE_ERRORS } from '../errors.js';
import { createSkillImport, SKILL_IMPORT_STAGES } from './skill-import.js';
import type {
  SkillImportLift, SkillImportOptions, SkillImportResult,
} from './skill-import.js';

export const RESOURCE2SKILL_IMPORT_STAGES = Object.freeze([
  ...__skills.RESOURCE2SKILL_STAGES, ...SKILL_IMPORT_STAGES,
] as const);

export type Resource2SkillImportStage = (typeof RESOURCE2SKILL_IMPORT_STAGES)[number];
export type Resource2SkillModelSelection = __skills.ModelSelectionBinding;

export interface Resource2SkillSelection {
  readonly distill?: Resource2SkillModelSelection;
  readonly vision?: Resource2SkillModelSelection;
}

export interface Resource2SkillImportStageRecord {
  readonly stage: Resource2SkillImportStage;
  readonly ok: boolean;
  readonly code: string | null;
  readonly detail: string | null;
}

export interface Resource2SkillImportResult {
  readonly ok: boolean;
  readonly stage: Resource2SkillImportStage;
  readonly code: string | null;
  readonly detail: string | null;
  readonly stages: readonly Resource2SkillImportStageRecord[];
  readonly evidence: __skills.ResourceEvidence | null;
  readonly candidate: SkillDistillCandidate | null;
  readonly acceptance: __skills.ResourceAcceptanceOutcome | null;
  readonly meta: __skills.ResourceWikiMeta | null;
  readonly manifest: __skills.ResourceWikiManifest | null;
  readonly packageDigest: string | null;
  readonly providerId: string | null;
  readonly visionUsed: boolean;
  readonly files: readonly __skills.ResourceWikiFile[];
  readonly digest: string | null;
  readonly skillDigest: string | null;
  readonly manifestDigest: string | null;
  readonly path: readonly string[] | null;
  readonly name: string | null;
  readonly reviewId: string | null;
  readonly frontmatterOk: boolean;
  readonly frontmatterIssues: readonly unknown[];
  readonly securityFlags: readonly string[];
  readonly normalization: SkillImportResult['normalization'];
  readonly retrievalRank: number | null;
  readonly onlineAcquire: boolean;
  readonly selection?: Resource2SkillSelection;
}

export interface Resource2SkillImportOptions {
  readonly wiki: SkillImportOptions['wiki'];
  /** Explicit distill provider; takes precedence over providerId/registry. */
  readonly provider?: __skills.SkillDistillProvider | null;
  /** Registered provider id; requires a registry unless provider is given. */
  readonly providerId?: string;
  readonly registry?: __skills.SkillDistillRegistry | null;
  /** Optional vision provider used to annotate path-only video frames. */
  readonly visionProvider?: __skills.VisionProviderLike | null;
  /** Optional selector consulted once per successful package. */
  readonly modelSelector?: { select(request: unknown): Promise<unknown> } | null;
  /** Closed candidate set for the `distill` slot; required with modelSelector. */
  readonly distillModels?: readonly unknown[];
  /** Closed candidate set for the `vision` slot; required with modelSelector and visionProvider. */
  readonly visionModels?: readonly unknown[];
  /** Default approval forwarded to the baseline review stage. */
  readonly approve?: boolean;
  /** Default measured holdout pair forwarded to the baseline gates stage. */
  readonly lift?: SkillImportLift;
  /** Author recorded on the baseline review; defaults to `operon-resource2skill`. */
  readonly author?: string;
  /** Host switch for online acquisition; defaults to false. */
  readonly onlineAcquire?: boolean;
}

export interface Resource2SkillImportInput {
  readonly resource: unknown;
  readonly domainTree?: readonly string[];
  readonly platform: string;
  readonly category: string;
  readonly id?: string;
  readonly origin?: string;
  readonly approve?: boolean;
  readonly actor?: string;
  readonly note?: string;
  readonly lift?: SkillImportLift;
  readonly query?: string;
  readonly onlineAcquire?: boolean;
}

export interface Resource2SkillImporter {
  readonly stages: readonly Resource2SkillImportStage[];
  importResource(input: unknown): Promise<Resource2SkillImportResult>;
}

const OPTION_KEYS = [
  'wiki', 'provider', 'providerId', 'registry', 'visionProvider', 'modelSelector',
  'distillModels', 'visionModels', 'approve', 'lift', 'author', 'onlineAcquire',
];
const INPUT_KEYS = [
  'resource', 'domainTree', 'platform', 'category', 'id', 'origin',
  'approve', 'actor', 'note', 'lift', 'query', 'onlineAcquire',
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const codeOf = (error: unknown, fallback: string): string => {
  if (isRecord(error) && typeof error.code === 'string' && error.code.length > 0) return error.code;
  return fallback;
};

function optionFail(message: string): never {
  throw new NodeError(NODE_ERRORS.RESOURCE2SKILL_INPUT, message);
}

function parseLift(raw: unknown, what: string): SkillImportLift {
  if (!isRecord(raw)) optionFail(`${what} must be an object with withSkill and without`);
  if (typeof raw.withSkill !== 'number' || !Number.isFinite(raw.withSkill)
    || typeof raw.without !== 'number' || !Number.isFinite(raw.without)) {
    optionFail(`${what} must provide finite withSkill and without numbers`);
  }
  return Object.freeze({ withSkill: raw.withSkill, without: raw.without });
}

interface ParsedOptions {
  readonly wiki: SkillImportOptions['wiki'];
  readonly provider: __skills.SkillDistillProvider | undefined;
  readonly providerId: string | undefined;
  readonly registry: __skills.SkillDistillRegistry | null;
  readonly visionProvider: __skills.VisionProviderLike | null;
  readonly selector: { select(request: unknown): Promise<unknown> } | null;
  readonly distillModels: readonly unknown[];
  readonly visionModels: readonly unknown[];
  readonly approve: boolean;
  readonly lift: SkillImportLift | undefined;
  readonly author: string;
  readonly onlineAcquire: boolean;
}

function parseOptions(options: unknown): ParsedOptions {
  if (!isRecord(options)) optionFail('createResource2SkillImport options must be an object');
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.includes(key)) optionFail(`createResource2SkillImport options carry unknown field ${key}`);
  }
  const wiki = options.wiki;
  if (!isRecord(wiki) || typeof wiki.put !== 'function' || typeof wiki.get !== 'function'
    || typeof wiki.list !== 'function') {
    optionFail('createResource2SkillImport requires a wiki with put(), get() and list()');
  }
  let provider: __skills.SkillDistillProvider | undefined;
  if (options.provider !== undefined && options.provider !== null) {
    if (!isRecord(options.provider) || typeof options.provider.id !== 'string'
      || options.provider.id.trim().length === 0 || typeof options.provider.distill !== 'function') {
      optionFail('resource2skill provider must expose id and distill(request)');
    }
    provider = options.provider as unknown as __skills.SkillDistillProvider;
  }
  let providerId: string | undefined;
  if (options.providerId !== undefined) {
    if (typeof options.providerId !== 'string' || options.providerId.trim().length === 0
      || options.providerId.length > 128) {
      optionFail('resource2skill providerId must be a non-empty string');
    }
    providerId = options.providerId;
  }
  let registry: __skills.SkillDistillRegistry | null = null;
  if (options.registry !== undefined && options.registry !== null) {
    if (!isRecord(options.registry) || typeof options.registry.resolve !== 'function') {
      optionFail('resource2skill registry must expose resolve()');
    }
    registry = options.registry as unknown as __skills.SkillDistillRegistry;
  }
  if (provider === undefined && providerId !== undefined && registry === null) {
    optionFail('resource2skill providerId requires a registry');
  }
  let visionProvider: __skills.VisionProviderLike | null = null;
  if (options.visionProvider !== undefined && options.visionProvider !== null) {
    if (!isRecord(options.visionProvider) || typeof options.visionProvider.annotate !== 'function') {
      optionFail('resource2skill visionProvider must expose annotate()');
    }
    visionProvider = options.visionProvider as unknown as __skills.VisionProviderLike;
  }
  let selector: { select(request: unknown): Promise<unknown> } | null = null;
  if (options.modelSelector !== undefined && options.modelSelector !== null) {
    if (!isRecord(options.modelSelector) || typeof options.modelSelector.select !== 'function') {
      optionFail('resource2skill modelSelector must expose select(request)');
    }
    selector = options.modelSelector as { select(request: unknown): Promise<unknown> };
  }
  let distillModels: readonly unknown[] = [];
  let visionModels: readonly unknown[] = [];
  if (selector === null) {
    if (options.distillModels !== undefined) optionFail('resource2skill distillModels requires modelSelector');
    if (options.visionModels !== undefined) optionFail('resource2skill visionModels requires modelSelector');
  } else {
    if (!Array.isArray(options.distillModels) || options.distillModels.length === 0) {
      optionFail('resource2skill distillModels must be a non-empty array with modelSelector');
    }
    distillModels = Object.freeze([...options.distillModels]);
    if (options.visionModels !== undefined) {
      if (!Array.isArray(options.visionModels) || options.visionModels.length === 0) {
        optionFail('resource2skill visionModels must be a non-empty array');
      }
      visionModels = Object.freeze([...options.visionModels]);
    } else if (visionProvider !== null) {
      optionFail('resource2skill visionModels must be a non-empty array with modelSelector and visionProvider');
    }
  }
  let approve = false;
  if (options.approve !== undefined) {
    if (typeof options.approve !== 'boolean') optionFail('resource2skill approve must be a boolean');
    approve = options.approve;
  }
  const lift = options.lift === undefined ? undefined : parseLift(options.lift, 'resource2skill lift');
  let author = 'operon-resource2skill';
  if (options.author !== undefined) {
    if (typeof options.author !== 'string' || options.author.trim().length === 0) {
      optionFail('resource2skill author must be a non-empty string');
    }
    author = options.author;
  }
  let onlineAcquire = false;
  if (options.onlineAcquire !== undefined) {
    if (typeof options.onlineAcquire !== 'boolean') optionFail('resource2skill onlineAcquire must be a boolean');
    onlineAcquire = options.onlineAcquire;
  }
  return {
    wiki: wiki as unknown as SkillImportOptions['wiki'],
    provider,
    providerId,
    registry,
    visionProvider,
    selector,
    distillModels,
    visionModels,
    approve,
    lift,
    author,
    onlineAcquire,
  };
}

interface ParsedInput {
  readonly resource: unknown;
  readonly domainTree: readonly string[] | undefined;
  readonly platform: string;
  readonly category: string;
  readonly id: string | undefined;
  readonly origin: string | undefined;
  readonly approve: boolean | undefined;
  readonly actor: string | undefined;
  readonly note: string | undefined;
  readonly lift: SkillImportLift | undefined;
  readonly query: string | undefined;
  readonly onlineAcquire: boolean;
}

function parseInput(input: unknown): ParsedInput | string {
  if (!isRecord(input)) return 'resource2skill input must be an object';
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.includes(key)) return `resource2skill input carries unknown field ${key}`;
  }
  for (const key of ['platform', 'category', 'id', 'origin', 'actor', 'note', 'query'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'string') {
      return `resource2skill input ${key} must be a string`;
    }
  }
  if (input.domainTree !== undefined
    && (!Array.isArray(input.domainTree) || input.domainTree.some((entry) => typeof entry !== 'string'))) {
    return 'resource2skill input domainTree must be an array of strings';
  }
  if (input.approve !== undefined && typeof input.approve !== 'boolean') {
    return 'resource2skill input approve must be a boolean';
  }
  if (input.onlineAcquire !== undefined && typeof input.onlineAcquire !== 'boolean') {
    return 'resource2skill input onlineAcquire must be a boolean';
  }
  let lift: SkillImportLift | undefined;
  if (input.lift !== undefined) {
    if (!isRecord(input.lift)) return 'resource2skill input lift must be an object with withSkill and without';
    if (typeof input.lift.withSkill !== 'number' || !Number.isFinite(input.lift.withSkill)
      || typeof input.lift.without !== 'number' || !Number.isFinite(input.lift.without)) {
      return 'resource2skill input lift must provide finite withSkill and without numbers';
    }
    lift = Object.freeze({ withSkill: input.lift.withSkill, without: input.lift.without });
  }
  return {
    resource: input.resource,
    domainTree: input.domainTree as readonly string[] | undefined,
    platform: input.platform as string,
    category: input.category as string,
    id: input.id as string | undefined,
    origin: input.origin as string | undefined,
    approve: input.approve as boolean | undefined,
    actor: input.actor as string | undefined,
    note: input.note as string | undefined,
    lift,
    query: input.query as string | undefined,
    onlineAcquire: input.onlineAcquire === true,
  };
}

function emptyResult(
  ok: boolean,
  stage: Resource2SkillImportStage,
  code: string | null,
  detail: string | null,
  stages: readonly Resource2SkillImportStageRecord[],
  extras: Partial<Resource2SkillImportResult> = {},
): Resource2SkillImportResult {
  return Object.freeze({
    ok,
    stage,
    code,
    detail,
    stages: Object.freeze([...stages]),
    evidence: null,
    candidate: null,
    acceptance: null,
    meta: null,
    manifest: null,
    packageDigest: null,
    providerId: null,
    visionUsed: false,
    files: Object.freeze([]),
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
    onlineAcquire: false,
    ...extras,
  });
}

function carriedBase(base: SkillImportResult): Partial<Resource2SkillImportResult> {
  return {
    digest: base.digest,
    skillDigest: base.skillDigest,
    manifestDigest: base.manifestDigest,
    path: base.path,
    name: base.name,
    reviewId: base.reviewId,
    frontmatterOk: base.frontmatterOk,
    frontmatterIssues: base.frontmatterIssues,
    securityFlags: base.securityFlags,
    normalization: base.normalization,
    retrievalRank: base.retrievalRank,
  };
}

function carriedResource(raw: __skills.Resource2SkillResult): Partial<Resource2SkillImportResult> {
  return {
    evidence: raw.evidence,
    candidate: raw.candidate,
    acceptance: raw.acceptance,
    meta: raw.meta,
    manifest: raw.manifest,
    packageDigest: raw.packageDigest,
    providerId: raw.providerId,
    visionUsed: raw.visionUsed,
    files: raw.files,
  };
}

/** Build the host Resource2Skill importer over one wiki and injectable providers. */
export function createResource2SkillImport(
  options: Resource2SkillImportOptions,
): Resource2SkillImporter {
  const parsed = parseOptions(options);
  const pipeline = __skills.createResource2Skill({
    ...(parsed.provider === undefined ? {} : { provider: parsed.provider }),
    ...(parsed.providerId === undefined ? {} : { providerId: parsed.providerId }),
    ...(parsed.registry === null ? {} : { registry: parsed.registry }),
    ...(parsed.visionProvider === null ? {} : { visionProvider: parsed.visionProvider }),
    wiki: parsed.wiki,
  });
  const importer = createSkillImport({ wiki: parsed.wiki, author: parsed.author });

  const importResource = async (input: unknown): Promise<Resource2SkillImportResult> => {
    const stages: Resource2SkillImportStageRecord[] = [];
    const push = (
      stage: Resource2SkillImportStage, ok: boolean, code: string | null, detail: string | null,
    ): void => {
      stages.push(Object.freeze({ stage, ok, code, detail }));
    };

    const parsedInput = parseInput(input);
    if (typeof parsedInput === 'string') {
      push('evidence', false, NODE_ERRORS.RESOURCE2SKILL_INPUT, parsedInput);
      return emptyResult(false, 'evidence', NODE_ERRORS.RESOURCE2SKILL_INPUT, parsedInput, stages);
    }
    const onlineAcquire = parsedInput.onlineAcquire;
    if (onlineAcquire && !parsed.onlineAcquire) {
      const detail = 'online acquisition is disabled; enable onlineAcquire on the importer';
      push('evidence', false, RESOURCE2SKILL_ERRORS.SOURCE, detail);
      return emptyResult(false, 'evidence', RESOURCE2SKILL_ERRORS.SOURCE, detail, stages, { onlineAcquire });
    }
    const approve = onlineAcquire
      ? parsedInput.approve === true
      : (parsedInput.approve === undefined ? parsed.approve : parsedInput.approve);
    const lift = parsedInput.lift === undefined ? parsed.lift : parsedInput.lift;

    const raw = await pipeline.run({
      resource: parsedInput.resource,
      ...(parsedInput.domainTree === undefined ? {} : { domainTree: parsedInput.domainTree }),
    });
    for (const record of raw.stages) {
      push(record.stage, record.ok, record.code, record.detail);
    }
    if (!raw.ok) {
      const code = raw.code ?? RESOURCE2SKILL_ERRORS.CANDIDATE;
      const detail = raw.detail ?? 'resource2skill pipeline refused the resource';
      return emptyResult(false, raw.stage, code, detail, stages, {
        ...carriedResource(raw),
        onlineAcquire,
      });
    }

    const evidence = raw.evidence as __skills.ResourceEvidence;
    let selection: Resource2SkillSelection | null = null;
    if (parsed.selector !== null) {
      const features = __skills.resourceSelectionFeatures({
        kind: evidence.kind,
        text: evidence.text,
        chunks: evidence.segments,
        frames: evidence.frames,
      });
      const distill = await __skills.selectModelBinding(parsed.selector, {
        name: 'distill',
        request: { kind: 'distill', candidates: parsed.distillModels, features },
      });
      if (raw.visionUsed) {
        const vision = await __skills.selectModelBinding(parsed.selector, {
          name: 'vision',
          request: { kind: 'vision', candidates: parsed.visionModels, features },
        });
        selection = Object.freeze({ distill, vision });
      } else {
        selection = Object.freeze({ distill });
      }
    }

    const candidate = raw.candidate as SkillDistillCandidate;
    const root = mkdtempSync(join(tmpdir(), 'operon-r2s-'));
    const dir = join(root, candidate.name);
    let base: SkillImportResult | null = null;
    let failure: { code: string; detail: string } | null = null;
    try {
      mkdirSync(dir, { recursive: true });
      for (const file of raw.files) {
        const target = join(dir, file.path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.content, 'utf8');
      }
      base = importer.importSkill({
        dir,
        platform: parsedInput.platform,
        category: parsedInput.category,
        ...(parsedInput.id === undefined ? {} : { id: parsedInput.id }),
        origin: parsedInput.origin ?? `resource:${evidence.kind}`,
        approve,
        ...(parsedInput.actor === undefined ? {} : { actor: parsedInput.actor }),
        ...(parsedInput.note === undefined ? {} : { note: parsedInput.note }),
        ...(lift === undefined ? {} : { lift }),
        ...(parsedInput.query === undefined ? {} : { query: parsedInput.query }),
      });
    } catch (error) {
      failure = { code: codeOf(error, NODE_ERRORS.SKILL_IMPORT_INPUT), detail: messageOf(error) };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const extras: Partial<Resource2SkillImportResult> = {
      ...carriedResource(raw),
      onlineAcquire,
      ...(selection === null ? {} : { selection }),
    };
    if (base === null) {
      const failed = failure as { code: string; detail: string };
      push('ingest', false, failed.code, failed.detail);
      return emptyResult(false, 'ingest', failed.code, failed.detail, stages, extras);
    }
    for (const record of base.stages) {
      push(record.stage as Resource2SkillImportStage, record.ok, record.code, record.detail);
    }
    const carried = { ...extras, ...carriedBase(base) };
    if (!base.ok) {
      return emptyResult(false, base.stage as Resource2SkillImportStage, base.code, base.detail,
        stages, carried);
    }
    return emptyResult(true, 'evidence', null, null, stages, carried);
  };

  return Object.freeze({ stages: RESOURCE2SKILL_IMPORT_STAGES, importResource });
}
