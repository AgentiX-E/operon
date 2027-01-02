// Host-side Skill2Skills assembly: the runtime document tools with a host
// code check, optional model selection and a validation-gated import that
// materializes the document and its extra files into a temporary skill
// directory before walking the baseline nine audited import stages. The
// temporary directory is removed on every path, and nothing is registered in
// the wiki until the document passed validation and every stage approved it.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { skills as __skills } from '@agentix-e/operon-runtime';
import { NodeError, NODE_ERRORS } from '../errors.js';
import { createSkillImport, SKILL_IMPORT_STAGES } from './skill-import.js';
import type {
  SkillImportLift, SkillImportOptions, SkillImportResult,
} from './skill-import.js';
import { createVmCodeCheck } from './code-check.js';

export const SKILL2SKILLS_IMPORT_STAGES = Object.freeze([
  'validate', ...SKILL_IMPORT_STAGES,
] as const);

export type Skill2SkillsImportStage = (typeof SKILL2SKILLS_IMPORT_STAGES)[number];

export type Skill2SkillsSelection = Awaited<ReturnType<typeof __skills.selectModelBinding>>;
export type Skill2SkillsOptimizeSyncResult = ReturnType<typeof __skills.optimizeSkillDocumentSync>;
export type Skill2SkillsOptimizeResult = __skills.SkillOptimizeResult & {
  readonly selection?: Skill2SkillsSelection;
};
export type Skill2SkillsExtendResult = __skills.SkillExtensionResult & {
  readonly selection?: Skill2SkillsSelection;
};
export type Skill2SkillsTraceResult = Awaited<ReturnType<typeof __skills.optimizeSkillFromTraces>>;

export interface Skill2SkillsImportStageRecord {
  readonly stage: Skill2SkillsImportStage;
  readonly ok: boolean;
  readonly code: string | null;
  readonly detail: string | null;
}

export interface Skill2SkillsImportResult {
  readonly ok: boolean;
  readonly stage: Skill2SkillsImportStage;
  readonly code: string | null;
  readonly detail: string | null;
  readonly stages: readonly Skill2SkillsImportStageRecord[];
  readonly validation: __skills.SkillValidation | null;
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
}

export interface Skill2SkillsOptions {
  readonly wiki: SkillImportOptions['wiki'];
  /** Default rewrite provider injected into optimize/extend when the call names none. */
  readonly rewriter?: __skills.SkillRewriteProvider | null;
  /** Host code check; omitted defaults to the `node:vm` compile-only check, null disables it. */
  readonly codeCheck?: __skills.CodeCheckPort | null;
  /** Author recorded on imported reviews; defaults to `operon-skill2skills`. */
  readonly author?: string;
  /** Dispatcher forwarded to the baseline directory importer. */
  readonly dispatcher?: SkillImportOptions['dispatcher'];
  /** Optional selector consulted when a rewrite actually ran. */
  readonly modelSelector?: { select(request: unknown): Promise<unknown> } | null;
  /** Closed candidate set for the `rewrite` selection kind; required with modelSelector. */
  readonly rewriteModels?: readonly unknown[];
}

export interface Skill2Skills {
  validate(input: unknown): __skills.SkillValidation;
  fix(input: unknown): __skills.SkillFixResult;
  optimizeSync(input: unknown): Skill2SkillsOptimizeSyncResult;
  optimize(input: unknown): Promise<Skill2SkillsOptimizeResult>;
  extend(input: unknown): Promise<Skill2SkillsExtendResult>;
  importDocument(input: unknown): Skill2SkillsImportResult;
  optimizeFromTraces(input: unknown): Promise<Skill2SkillsTraceResult>;
}

const OPTION_KEYS = ['wiki', 'rewriter', 'codeCheck', 'author', 'dispatcher', 'modelSelector', 'rewriteModels'];
const IMPORT_KEYS = ['text', 'files', 'platform', 'category', 'id', 'origin', 'approve', 'actor', 'note', 'lift', 'query'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const codeOf = (error: unknown, fallback: string): string => {
  if (isRecord(error) && typeof error.code === 'string' && error.code.length > 0) return error.code;
  return fallback;
};

function optionFail(message: string): never {
  throw new NodeError(NODE_ERRORS.SKILL2SKILLS_INPUT, message);
}

function parseOptions(options: unknown): {
  wiki: SkillImportOptions['wiki'];
  rewriter: __skills.SkillRewriteProvider | null;
  codeCheck: __skills.CodeCheckPort | null;
  author: string;
  dispatcher: SkillImportOptions['dispatcher'];
  selector: { select(request: unknown): Promise<unknown> } | null;
  rewriteModels: readonly unknown[];
} {
  if (!isRecord(options)) optionFail('createSkill2Skills options must be an object');
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.includes(key)) optionFail(`createSkill2Skills options carry unknown field ${key}`);
  }
  const wiki = options.wiki;
  if (!isRecord(wiki) || typeof wiki.put !== 'function' || typeof wiki.get !== 'function') {
    optionFail('createSkill2Skills requires a wiki with put() and get()');
  }
  let rewriter: __skills.SkillRewriteProvider | null = null;
  if (options.rewriter !== undefined && options.rewriter !== null) {
    if (!isRecord(options.rewriter) || typeof options.rewriter.rewrite !== 'function') {
      optionFail('skill2skills rewriter must expose rewrite(request)');
    }
    rewriter = options.rewriter as unknown as __skills.SkillRewriteProvider;
  }
  let codeCheck: __skills.CodeCheckPort | null;
  if (options.codeCheck === undefined) codeCheck = createVmCodeCheck();
  else if (options.codeCheck === null) codeCheck = null;
  else if (!isRecord(options.codeCheck) || typeof options.codeCheck.check !== 'function') {
    optionFail('skill2skills codeCheck must expose check(source, language)');
  } else {
    codeCheck = options.codeCheck as unknown as __skills.CodeCheckPort;
  }
  let author = 'operon-skill2skills';
  if (options.author !== undefined) {
    if (typeof options.author !== 'string' || options.author.trim().length === 0) {
      optionFail('skill2skills author must be a non-empty string');
    }
    author = options.author;
  }
  let selector: { select(request: unknown): Promise<unknown> } | null = null;
  if (options.modelSelector !== undefined && options.modelSelector !== null) {
    if (!isRecord(options.modelSelector) || typeof options.modelSelector.select !== 'function') {
      optionFail('skill2skills modelSelector must expose select(request)');
    }
    selector = options.modelSelector as { select(request: unknown): Promise<unknown> };
  }
  let rewriteModels: readonly unknown[] = [];
  if (selector === null) {
    if (options.rewriteModels !== undefined) optionFail('skill2skills rewriteModels requires modelSelector');
  } else {
    if (!Array.isArray(options.rewriteModels) || options.rewriteModels.length === 0) {
      optionFail('skill2skills rewriteModels must be a non-empty array with modelSelector');
    }
    rewriteModels = [...options.rewriteModels];
  }
  if (options.dispatcher !== undefined && (!isRecord(options.dispatcher)
    || typeof options.dispatcher.retrieve !== 'function')) {
    optionFail('skill2skills dispatcher must expose retrieve()');
  }
  return {
    wiki: wiki as unknown as SkillImportOptions['wiki'],
    rewriter,
    codeCheck,
    author,
    dispatcher: options.dispatcher as SkillImportOptions['dispatcher'],
    selector,
    rewriteModels,
  };
}

function emptyImport(
  ok: boolean,
  stage: Skill2SkillsImportStage,
  code: string | null,
  detail: string | null,
  validation: __skills.SkillValidation | null,
  stages: readonly Skill2SkillsImportStageRecord[],
  extras: Partial<Skill2SkillsImportResult> = {},
): Skill2SkillsImportResult {
  return Object.freeze({
    ok,
    stage,
    code,
    detail,
    stages: Object.freeze([...stages]),
    validation,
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
}

/** Build the host-side Skill2Skills surface over a wiki and optional rewrite/selection seams. */
export function createSkill2Skills(options: Skill2SkillsOptions): Skill2Skills {
  const parsed = parseOptions(options);
  const runtimeOptions = parsed.codeCheck === null ? undefined : { codeCheck: parsed.codeCheck };
  const inner = createSkillImport({
    wiki: parsed.wiki,
    author: parsed.author,
    ...(parsed.dispatcher === undefined ? {} : { dispatcher: parsed.dispatcher }),
  });

  const withRewriter = (input: unknown): unknown => {
    if (parsed.rewriter === null || !isRecord(input) || input.rewriter !== undefined) return input;
    return { ...input, rewriter: parsed.rewriter };
  };

  const selectModel = async (
    operation: 'optimize' | 'extend',
    result: __skills.SkillOptimizeResult,
  ): Promise<Skill2SkillsSelection> => __skills.selectModelBinding(parsed.selector, {
    name: 'skill-rewrite',
    request: {
      kind: 'rewrite',
      candidates: parsed.rewriteModels,
      features: { operation, textLength: result.text.length, files: result.files.length },
    },
  });

  const validate = (input: unknown): __skills.SkillValidation =>
    runtimeOptions === undefined
      ? __skills.validateSkillDocument(input)
      : __skills.validateSkillDocument(input, runtimeOptions);

  const fix = (input: unknown): __skills.SkillFixResult => __skills.fixSkillDocumentSync(input);

  const optimizeSync = (input: unknown): Skill2SkillsOptimizeSyncResult =>
    runtimeOptions === undefined
      ? __skills.optimizeSkillDocumentSync(input)
      : __skills.optimizeSkillDocumentSync(input, runtimeOptions);

  const optimize = async (input: unknown): Promise<Skill2SkillsOptimizeResult> => {
    const result = await __skills.optimizeSkillDocument(withRewriter(input), runtimeOptions);
    if (parsed.selector === null || !result.rewritten) return result;
    const selection = await selectModel('optimize', result);
    return Object.freeze({ ...result, selection });
  };

  const extend = async (input: unknown): Promise<Skill2SkillsExtendResult> => {
    const result = await __skills.extendSkillDocument(withRewriter(input), runtimeOptions);
    if (parsed.selector === null || !result.rewritten) return result;
    const selection = await selectModel('extend', result);
    return Object.freeze({ ...result, selection });
  };

  const optimizeFromTraces = (input: unknown): Promise<Skill2SkillsTraceResult> =>
    __skills.optimizeSkillFromTraces(input);

  const importDocument = (input: unknown): Skill2SkillsImportResult => {
    const stages: Skill2SkillsImportStageRecord[] = [];
    const push = (
      stage: Skill2SkillsImportStage, ok: boolean, code: string | null, detail: string | null,
    ): void => {
      stages.push(Object.freeze({ stage, ok, code, detail }));
    };

    if (!isRecord(input)) {
      const detail = 'skill import input must be an object';
      push('validate', false, NODE_ERRORS.SKILL2SKILLS_INPUT, detail);
      return emptyImport(false, 'validate', NODE_ERRORS.SKILL2SKILLS_INPUT, detail, null, stages);
    }
    for (const key of Object.keys(input)) {
      if (!IMPORT_KEYS.includes(key)) {
        const detail = `skill import input carries unknown field ${key}`;
        push('validate', false, NODE_ERRORS.SKILL2SKILLS_INPUT, detail);
        return emptyImport(false, 'validate', NODE_ERRORS.SKILL2SKILLS_INPUT, detail, null, stages);
      }
    }
    if (typeof input.text !== 'string') {
      const detail = 'skill document text must be a string';
      push('validate', false, NODE_ERRORS.SKILL2SKILLS_INPUT, detail);
      return emptyImport(false, 'validate', NODE_ERRORS.SKILL2SKILLS_INPUT, detail, null, stages);
    }
    if (input.files !== undefined && !Array.isArray(input.files)) {
      const detail = 'skill document files must be an array';
      push('validate', false, NODE_ERRORS.SKILL2SKILLS_INPUT, detail);
      return emptyImport(false, 'validate', NODE_ERRORS.SKILL2SKILLS_INPUT, detail, null, stages);
    }

    let validation: __skills.SkillValidation;
    try {
      validation = validate(input.files === undefined ? { text: input.text } : { text: input.text, files: input.files });
    } catch (error) {
      const code = codeOf(error, NODE_ERRORS.SKILL2SKILLS_INPUT);
      const detail = messageOf(error);
      push('validate', false, code, detail);
      return emptyImport(false, 'validate', code, detail, null, stages);
    }
    if (!validation.ok) {
      const failed = validation.diagnostics.find((diagnostic) => diagnostic.severity === 'error');
      const code = failed === undefined ? NODE_ERRORS.SKILL2SKILLS_INPUT : failed.code;
      const codes = [...new Set(validation.diagnostics
        .filter((diagnostic) => diagnostic.severity === 'error')
        .map((diagnostic) => diagnostic.code))];
      const detail = `skill document has ${validation.errors} error(s): ${codes.join(',')}`;
      push('validate', false, code, detail);
      return emptyImport(false, 'validate', code, detail, validation, stages);
    }
    const extras = (input.files === undefined ? [] : input.files) as readonly {
      readonly path: string;
      readonly content: string;
    }[];
    if (extras.some((file) => file.path === 'SKILL.md')) {
      const detail = 'skill document files must not include SKILL.md';
      push('validate', false, NODE_ERRORS.SKILL2SKILLS_INPUT, detail);
      return emptyImport(false, 'validate', NODE_ERRORS.SKILL2SKILLS_INPUT, detail, validation, stages);
    }

    const skillName = __skills.parseSkillBody(input.text).frontmatter.name as string;
    const root = mkdtempSync(join(tmpdir(), 'operon-s2s-'));
    const dir = join(root, skillName);
    let base: SkillImportResult | null = null;
    let failure: { code: string; detail: string } | null = null;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), input.text, 'utf8');
      for (const file of extras) {
        const target = join(dir, file.path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.content, 'utf8');
      }
      base = inner.importSkill({
        dir,
        platform: input.platform as string,
        category: input.category as string,
        ...(input.id === undefined ? {} : { id: input.id as string }),
        ...(input.origin === undefined ? {} : { origin: input.origin as string }),
        ...(input.approve === undefined ? {} : { approve: input.approve as boolean }),
        ...(input.actor === undefined ? {} : { actor: input.actor as string }),
        ...(input.note === undefined ? {} : { note: input.note as string }),
        ...(input.lift === undefined ? {} : { lift: input.lift as SkillImportLift }),
        ...(input.query === undefined ? {} : { query: input.query as string }),
      });
    } catch (error) {
      failure = { code: codeOf(error, NODE_ERRORS.SKILL2SKILLS_INPUT), detail: messageOf(error) };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    if (base === null) {
      const failureInfo = failure as { code: string; detail: string };
      push('validate', false, failureInfo.code, failureInfo.detail);
      return emptyImport(false, 'validate', failureInfo.code, failureInfo.detail, validation, stages);
    }
    push('validate', true, null, `${validation.errors} error(s), ${validation.warnings} warning(s)`);
    for (const step of base.stages) {
      push(step.stage as Skill2SkillsImportStage, step.ok, step.code, step.detail);
    }
    const carried: Partial<Skill2SkillsImportResult> = {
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
    if (!base.ok) {
      return emptyImport(false, base.stage as Skill2SkillsImportStage, base.code, base.detail,
        validation, stages, carried);
    }
    return emptyImport(true, 'evidence', null, null, validation, stages, carried);
  };

  return Object.freeze({
    validate, fix, optimizeSync, optimize, extend, importDocument, optimizeFromTraces,
  });
}
