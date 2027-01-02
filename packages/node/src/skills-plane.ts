// Node skills plane: one host-side composition root that wires the SkillWiki,
// the Resource2Skill import pipeline, the Skill2Skills document tools, vision
// annotation and model selection behind one frozen surface. The HTTP adapter
// and the `operon-node` job driver both delegate to this surface; options are
// normalised once here, every failure is wrapped into the closed node skills
// vocabulary (`E_NODE_SKILLS_INPUT` for caller mistakes, `E_NODE_SKILLS_FAILED`
// for engine failures carrying `"${code}: ${message}"`), and nothing here
// performs network I/O at construction time.

import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  normalizeVisionInput, normalizeVisionRequest,
} from '@agentix-e/operon-specs';
import type {
  ModelSelectionPlan, VisionInput, VisionRequest,
} from '@agentix-e/operon-specs';
import { createVisionProviderRegistry } from '@agentix-e/operon-runtime';
import type { VisionOutcome, VisionProviderRegistry } from '@agentix-e/operon-runtime';
import { skills as __skills } from '@agentix-e/operon-runtime';
import { NodeError, NODE_ERRORS } from './errors.js';
import { createOpenAICompatibleDistillProvider } from './assembly/distill-provider.js';
import { createOpenAICompatibleModelAdvisor, createNodeModelSelector } from './assembly/model-advisor.js';
import { createResource2SkillImport } from './assembly/resource2skill.js';
import type {
  Resource2SkillImportResult, Resource2SkillImporter,
} from './assembly/resource2skill.js';
import { createSkill2Skills } from './assembly/skill2skills.js';
import type {
  Skill2Skills, Skill2SkillsExtendResult, Skill2SkillsImportResult, Skill2SkillsOptimizeResult,
  Skill2SkillsSelection,
} from './assembly/skill2skills.js';
import { createOpenAICompatibleVisionProvider } from './assembly/vision-provider.js';
import { createVmCodeCheck } from './assembly/code-check.js';
import { detectSkillPackage } from './assembly/package-plane.js';
import type { PackageDetection } from './assembly/package-plane.js';
import { listSkillFiles } from './assembly/skill-import.js';
import { createEnvironmentStore } from './env-store.js';
import type {
  EnvironmentGcReport, EnvironmentVerifyResult, MaterializeResult,
} from './env-store.js';
import { hash } from './hash.js';

export const NODE_SKILLS_PLANE_DEFAULTS = Object.freeze({
  platform: 'operon-node',
  category: 'general',
  author: 'operon-node',
  wikiTopK: 5,
  wikiTopKMax: 50,
  advisorTimeoutMs: 30000,
  advisorCacheSize: 16,
  remoteTimeoutMs: 120000,
  remoteMaxTokens: 16000,
  visionMaxTokens: 512,
  advisorMaxTokens: 300,
  packagePolicy: 'strict',
  condaBackend: 'auto',
  condaChannels: 'conda-forge',
  packageTimeoutMs: 600000,
});

export const NODE_SKILLS_ENV = Object.freeze({
  baseUrl: 'OPERON_MODEL_BASE_URL',
  apiKey: 'OPERON_MODEL_API_KEY',
  model: 'OPERON_MODEL',
  distillModel: 'OPERON_SKILLS_DISTILL_MODEL',
  rewriteModel: 'OPERON_SKILLS_REWRITE_MODEL',
  visionModel: 'OPERON_SKILLS_VISION_MODEL',
  advisorModel: 'OPERON_SKILLS_ADVISOR_MODEL',
  timeoutMs: 'OPERON_MODEL_TIMEOUT_MS',
  maxTokens: 'OPERON_MODEL_MAX_TOKENS',
  offline: 'OPERON_SKILLS_OFFLINE',
  envRoot: 'OPERON_ENV_ROOT',
  skillsRoot: 'OPERON_SKILLS_ROOT',
  pkgPolicy: 'OPERON_PKG_POLICY',
  pkgOffline: 'OPERON_PKG_OFFLINE',
  pkgWheelhouse: 'OPERON_PKG_WHEELHOUSE',
  pkgCondaChannels: 'OPERON_PKG_CONDA_CHANNELS',
  pkgCondaBackend: 'OPERON_PKG_CONDA_BACKEND',
  pkgTimeoutMs: 'OPERON_PKG_TIMEOUT_MS',
});

export interface NodeSkillsFetchResponse {
  readonly status: number;
  text(): Promise<string>;
}

export type NodeSkillsFetch = (
  url: string, init: Record<string, unknown>,
) => Promise<NodeSkillsFetchResponse>;

export interface NodeSkillsWikiHit {
  readonly digest: string;
  readonly path: readonly string[];
  readonly name: string;
  readonly score: number;
}

export interface NodeSkillsWikiSearch {
  readonly query: string;
  readonly topK: number;
  readonly hits: readonly NodeSkillsWikiHit[];
}

export interface NodeSkillsVisionResult {
  readonly vision: VisionOutcome['annotation'];
  readonly providerId: string | null;
  readonly status: VisionOutcome['status'];
  readonly fallback: string | null;
}

export interface NodeSkillsPlane {
  importResource(input: unknown): Promise<Resource2SkillImportResult>;
  validateSkill(input: unknown): __skills.SkillValidation;
  optimizeSkill(input: unknown): Promise<Skill2SkillsOptimizeResult>;
  extendSkill(input: unknown): Promise<Skill2SkillsExtendResult>;
  importSkillDocument(input: unknown): Skill2SkillsImportResult;
  searchWiki(input: unknown): NodeSkillsWikiSearch;
  annotateVision(input: unknown): Promise<NodeSkillsVisionResult>;
  selectModel(input: unknown): Promise<ModelSelectionPlan>;
  materializeEnvironment(input: unknown): MaterializeResult;
  verifyEnvironment(input: unknown): EnvironmentVerifyResult;
  gcEnvironments(input: unknown): EnvironmentGcReport;
}

/** Structural view of the host environment store the plane delegates to. */
export interface NodeSkillsEnvironment {
  readonly root?: unknown;
  readonly policy?: unknown;
  materialize(input: unknown): MaterializeResult;
  verify(key: string): EnvironmentVerifyResult;
  gc(options?: { readonly keep?: readonly string[]; readonly graceMs?: number }): EnvironmentGcReport;
}

export interface NodeSkillsPlaneOptions {
  readonly wiki: unknown;
  readonly platform?: string;
  readonly category?: string;
  readonly author?: string;
  readonly wikiTopK?: number;
  readonly wikiTopKMax?: number;
  readonly advisorTimeoutMs?: number;
  readonly advisorCacheSize?: number;
  readonly distillProvider?: unknown;
  readonly providerId?: string;
  readonly registry?: unknown;
  readonly visionProvider?: unknown;
  readonly visionProviders?: readonly unknown[];
  readonly rewriter?: unknown;
  readonly codeCheck?: unknown;
  readonly modelSelector?: unknown;
  readonly advisor?: unknown;
  readonly distillModels?: readonly unknown[];
  readonly visionModels?: readonly unknown[];
  readonly rewriteModels?: readonly unknown[];
  readonly approve?: boolean;
  readonly lift?: unknown;
  readonly onlineAcquire?: boolean;
  readonly environment?: unknown;
  readonly skillsRoot?: string;
}

export interface NodeSkillsPlaneEnvDeps extends Partial<Omit<NodeSkillsPlaneOptions, 'wiki'>> {
  readonly wiki?: unknown;
  readonly fetchImpl?: NodeSkillsFetch;
}

const OPTION_KEYS = Object.freeze([
  'wiki', 'platform', 'category', 'author', 'wikiTopK', 'wikiTopKMax', 'advisorTimeoutMs',
  'advisorCacheSize', 'distillProvider', 'providerId', 'registry', 'visionProvider',
  'visionProviders', 'rewriter', 'codeCheck', 'modelSelector', 'advisor', 'distillModels',
  'visionModels', 'rewriteModels', 'approve', 'lift', 'onlineAcquire', 'environment', 'skillsRoot',
]);
const ENV_DEP_KEYS = Object.freeze([...OPTION_KEYS, 'fetchImpl']);

const R2S_INPUT_KEYS = Object.freeze([
  'resource', 'domainTree', 'platform', 'category', 'id', 'origin',
  'approve', 'actor', 'note', 'lift', 'query', 'onlineAcquire',
]);
const DOCUMENT_INPUT_KEYS = Object.freeze([
  'text', 'files', 'extras', 'platform', 'category', 'id', 'origin',
  'approve', 'actor', 'note', 'lift', 'query',
]);

const INPUT_ERROR_CODES = Object.freeze(new Set([
  'E_SKILL_REWRITE_INPUT', 'E_NODE_SKILL2SKILLS_INPUT', 'E_NODE_RESOURCE2SKILL_INPUT',
  'E_VISION_PROVIDER_CONFIG', 'E_MODEL_SELECT_REQUEST',
]));

type Selector = { select(request: unknown): Promise<unknown> };
type WikiLike = Record<string, unknown>;

interface ParsedOptions {
  readonly wiki: WikiLike;
  readonly canStore: boolean;
  readonly platform: string;
  readonly category: string;
  readonly author: string;
  readonly wikiTopK: number;
  readonly wikiTopKMax: number;
  readonly advisorTimeoutMs: number;
  readonly advisorCacheSize: number;
  readonly codeCheck: __skills.CodeCheckPort | null;
  readonly rewriter: __skills.SkillRewriteProvider | null;
  readonly rewriteModels: readonly unknown[] | null;
  readonly distillProvider: __skills.SkillDistillProvider | null;
  readonly providerId: string | null;
  readonly registry: unknown;
  readonly visionProvider: __skills.VisionProviderLike | null;
  readonly visionRegistry: VisionProviderRegistry | null;
  readonly selector: Selector;
  readonly distillModels: readonly unknown[] | null;
  readonly visionModels: readonly unknown[] | null;
  readonly approve: boolean | null;
  readonly lift: unknown;
  readonly onlineAcquire: boolean | null;
  readonly environment: NodeSkillsEnvironment | null;
  readonly skillsRoot: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const codeOf = (error: unknown): string | null => (
  isRecord(error) && typeof error.code === 'string' && error.code.length > 0 ? error.code : null
);

const inputError = (message: string): NodeError => new NodeError(NODE_ERRORS.SKILLS_INPUT, message);
const configError = (message: string): NodeError => new NodeError(NODE_ERRORS.CONFIG, message);

/** Wrap engine failures into the closed skills vocabulary. */
function wrapFailure(error: unknown): NodeError {
  if (error instanceof NodeError && (error.code === NODE_ERRORS.SKILLS_INPUT
    || error.code === NODE_ERRORS.SKILLS_FAILED || error.code === NODE_ERRORS.SKILLS_UNWIRED)) return error;
  const code = codeOf(error) ?? NODE_ERRORS.SKILLS_FAILED;
  if (INPUT_ERROR_CODES.has(code)) return new NodeError(NODE_ERRORS.SKILLS_INPUT, `${code}: ${messageOf(error)}`);
  return new NodeError(NODE_ERRORS.SKILLS_FAILED, `${code}: ${messageOf(error)}`);
}

function stringOption(value: unknown, fallback: string, name: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw inputError(`${name} must be a non-empty string`);
  }
  return value;
}

function intOption(value: unknown, fallback: number, name: string, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw inputError(`${name} must be an integer in [${min}, ${max}]`);
  }
  return value as number;
}

function providerOption(value: unknown, name: string): Record<string, unknown> | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw inputError(`${name} must be an object`);
  return value;
}

function visionProviderOption(value: unknown, name: string): __skills.VisionProviderLike | null {
  const provider = providerOption(value, name);
  if (provider === null) return null;
  if (typeof provider.annotate !== 'function') {
    throw inputError(`${name} must expose annotate(input, request)`);
  }
  return provider as unknown as __skills.VisionProviderLike;
}

function modelsOption(value: unknown, name: string): readonly unknown[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0) {
    throw inputError(`${name} must be a non-empty array`);
  }
  return Object.freeze([...value]);
}

function parseOptions(options: unknown): ParsedOptions {
  if (!isRecord(options)) throw inputError('createNodeSkillsPlane options must be an object');
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.includes(key)) throw inputError(`skills plane options carry unknown field ${key}`);
  }
  const wiki = options.wiki;
  if (!isRecord(wiki)) throw inputError('skills plane requires a wiki object');
  const canStore = typeof wiki.put === 'function' && typeof wiki.get === 'function'
    && typeof wiki.list === 'function';
  if (!canStore && typeof wiki.retrieve !== 'function') {
    throw inputError('skills plane wiki must expose retrieve() or put(), get() and list()');
  }
  const platform = stringOption(options.platform, NODE_SKILLS_PLANE_DEFAULTS.platform, 'platform');
  const category = stringOption(options.category, NODE_SKILLS_PLANE_DEFAULTS.category, 'category');
  const author = stringOption(options.author, NODE_SKILLS_PLANE_DEFAULTS.author, 'author');
  const wikiTopKMax = intOption(options.wikiTopKMax, NODE_SKILLS_PLANE_DEFAULTS.wikiTopKMax, 'wikiTopKMax', 1, 1000);
  const wikiTopK = intOption(options.wikiTopK, NODE_SKILLS_PLANE_DEFAULTS.wikiTopK, 'wikiTopK', 1, wikiTopKMax);
  const advisorTimeoutMs = intOption(
    options.advisorTimeoutMs, NODE_SKILLS_PLANE_DEFAULTS.advisorTimeoutMs, 'advisorTimeoutMs', 1, 600000,
  );
  const advisorCacheSize = intOption(
    options.advisorCacheSize, NODE_SKILLS_PLANE_DEFAULTS.advisorCacheSize, 'advisorCacheSize', 0, 1024,
  );
  let codeCheck: __skills.CodeCheckPort | null;
  if (options.codeCheck === undefined) codeCheck = createVmCodeCheck();
  else if (options.codeCheck === null) codeCheck = null;
  else if (isRecord(options.codeCheck) && typeof options.codeCheck.check === 'function') {
    codeCheck = options.codeCheck as unknown as __skills.CodeCheckPort;
  } else throw inputError('skills plane codeCheck must expose check(source, language)');

  let rewriter: __skills.SkillRewriteProvider | null = null;
  const rawRewriter = providerOption(options.rewriter, 'skills plane rewriter');
  if (rawRewriter !== null) {
    if (typeof rawRewriter.rewrite !== 'function') {
      throw inputError('skills plane rewriter must expose rewrite(request)');
    }
    rewriter = rawRewriter as unknown as __skills.SkillRewriteProvider;
  }
  let distillProvider: __skills.SkillDistillProvider | null = null;
  const rawDistill = providerOption(options.distillProvider, 'skills plane distillProvider');
  if (rawDistill !== null) {
    if (typeof rawDistill.id !== 'string' || rawDistill.id.trim().length === 0
      || typeof rawDistill.distill !== 'function') {
      throw inputError('skills plane distillProvider must expose id and distill(request)');
    }
    distillProvider = rawDistill as unknown as __skills.SkillDistillProvider;
  }
  let providerId: string | null = null;
  if (options.providerId !== undefined) {
    if (typeof options.providerId !== 'string' || options.providerId.trim().length === 0) {
      throw inputError('skills plane providerId must be a non-empty string');
    }
    providerId = options.providerId;
  }
  let registry: unknown = null;
  const rawRegistry = providerOption(options.registry, 'skills plane registry');
  if (rawRegistry !== null) {
    if (typeof rawRegistry.resolve !== 'function') {
      throw inputError('skills plane registry must expose resolve()');
    }
    registry = rawRegistry;
  }
  const visionProvider = visionProviderOption(options.visionProvider, 'skills plane visionProvider');
  let visionProviders: __skills.VisionProviderLike[] = [];
  if (options.visionProviders !== undefined) {
    if (!Array.isArray(options.visionProviders)) {
      throw inputError('skills plane visionProviders must be an array');
    }
    visionProviders = options.visionProviders.map((entry) => visionProviderOption(
      entry, 'skills plane visionProviders entry',
    ) as __skills.VisionProviderLike);
  }
  let visionRegistry: VisionProviderRegistry | null = null;
  const registered = [...visionProviders, ...(visionProvider === null ? [] : [visionProvider])];
  if (registered.length > 0) {
    try {
      visionRegistry = createVisionProviderRegistry(registered);
    } catch (error) {
      throw inputError(`invalid skills plane vision providers: ${messageOf(error)}`);
    }
  }
  const distillModels = modelsOption(options.distillModels, 'skills plane distillModels');
  const visionModels = modelsOption(options.visionModels, 'skills plane visionModels');
  if (visionModels !== null && distillModels === null) {
    throw inputError('skills plane visionModels requires distillModels');
  }
  const rewriteModels = modelsOption(options.rewriteModels, 'skills plane rewriteModels');
  let selector: Selector;
  if (options.modelSelector !== undefined && options.modelSelector !== null) {
    if (!isRecord(options.modelSelector) || typeof options.modelSelector.select !== 'function') {
      throw inputError('skills plane modelSelector must expose select(request)');
    }
    selector = options.modelSelector as unknown as Selector;
  } else {
    try {
      selector = createNodeModelSelector({
        ...(options.advisor === undefined || options.advisor === null ? {} : { advisor: options.advisor }),
        advisorTimeoutMs,
        cacheSize: advisorCacheSize,
      });
    } catch (error) {
      throw inputError(`invalid skills plane model selector: ${messageOf(error)}`);
    }
  }
  let approve: boolean | null = null;
  if (options.approve !== undefined) {
    if (typeof options.approve !== 'boolean') throw inputError('skills plane approve must be a boolean');
    approve = options.approve;
  }
  let onlineAcquire: boolean | null = null;
  if (options.onlineAcquire !== undefined) {
    if (typeof options.onlineAcquire !== 'boolean') {
      throw inputError('skills plane onlineAcquire must be a boolean');
    }
    onlineAcquire = options.onlineAcquire;
  }
  let lift: unknown = null;
  if (options.lift !== undefined && options.lift !== null) {
    const candidate = options.lift;
    if (!isRecord(candidate) || typeof candidate.withSkill !== 'number' || !Number.isFinite(candidate.withSkill)
      || typeof candidate.without !== 'number' || !Number.isFinite(candidate.without)) {
      throw inputError('skills plane lift must provide finite withSkill and without numbers');
    }
    lift = Object.freeze({ withSkill: candidate.withSkill, without: candidate.without });
  }
  let environment: NodeSkillsEnvironment | null = null;
  if (options.environment !== undefined && options.environment !== null) {
    const candidate = options.environment;
    if (!isRecord(candidate) || typeof candidate.materialize !== 'function'
      || typeof candidate.verify !== 'function' || typeof candidate.gc !== 'function') {
      throw inputError('skills plane environment must expose materialize(), verify() and gc()');
    }
    environment = candidate as unknown as NodeSkillsEnvironment;
  }
  let skillsRoot: string | null = null;
  if (options.skillsRoot !== undefined) {
    if (typeof options.skillsRoot !== 'string' || options.skillsRoot.trim().length === 0
      || !isAbsolute(options.skillsRoot)) {
      throw inputError('skills plane skillsRoot must be an absolute path');
    }
    skillsRoot = options.skillsRoot;
  }
  return {
    wiki, canStore, platform, category, author, wikiTopK, wikiTopKMax, advisorTimeoutMs,
    advisorCacheSize, codeCheck, rewriter, rewriteModels, distillProvider, providerId,
    registry, visionProvider, visionRegistry, selector, distillModels, visionModels,
    approve, lift, onlineAcquire, environment, skillsRoot,
  };
}

function normalizeResourceInput(input: unknown, parsed: ParsedOptions): Record<string, unknown> {
  if (!isRecord(input)) throw inputError('skills resource import input must be an object');
  for (const key of Object.keys(input)) {
    if (!R2S_INPUT_KEYS.includes(key)) {
      throw inputError(`skills resource import input carries unknown field ${key}`);
    }
  }
  if (input.resource === undefined) throw inputError('skills resource import needs a resource');
  for (const key of ['id', 'origin', 'actor', 'note', 'query'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'string') {
      throw inputError(`skills resource import ${key} must be a string`);
    }
  }
  const platform = input.platform === undefined ? parsed.platform : input.platform;
  const category = input.category === undefined ? parsed.category : input.category;
  if (typeof platform !== 'string' || platform.trim().length === 0) {
    throw inputError('skills resource import platform must be a non-empty string');
  }
  if (typeof category !== 'string' || category.trim().length === 0) {
    throw inputError('skills resource import category must be a non-empty string');
  }
  if (input.domainTree !== undefined
    && (!Array.isArray(input.domainTree) || input.domainTree.some((entry) => typeof entry !== 'string'))) {
    throw inputError('skills resource import domainTree must be an array of strings');
  }
  if (input.approve !== undefined && typeof input.approve !== 'boolean') {
    throw inputError('skills resource import approve must be a boolean');
  }
  if (input.onlineAcquire !== undefined && typeof input.onlineAcquire !== 'boolean') {
    throw inputError('skills resource import onlineAcquire must be a boolean');
  }
  if (input.lift !== undefined) {
    const lift = input.lift;
    if (!isRecord(lift) || typeof lift.withSkill !== 'number' || !Number.isFinite(lift.withSkill)
      || typeof lift.without !== 'number' || !Number.isFinite(lift.without)) {
      throw inputError('skills resource import lift must provide finite withSkill and without numbers');
    }
  }
  return { ...input, platform, category };
}

function normalizeDocumentInput(input: unknown, parsed: ParsedOptions): Record<string, unknown> {
  if (!isRecord(input)) throw inputError('skills document import input must be an object');
  for (const key of Object.keys(input)) {
    if (!DOCUMENT_INPUT_KEYS.includes(key)) {
      throw inputError(`skills document import input carries unknown field ${key}`);
    }
  }
  if (typeof input.text !== 'string') throw inputError('skills document import needs a string text');
  const platform = input.platform === undefined ? parsed.platform : input.platform;
  const category = input.category === undefined ? parsed.category : input.category;
  if (typeof platform !== 'string' || platform.trim().length === 0) {
    throw inputError('skills document import platform must be a non-empty string');
  }
  if (typeof category !== 'string' || category.trim().length === 0) {
    throw inputError('skills document import category must be a non-empty string');
  }
  if (input.files !== undefined && !Array.isArray(input.files)) {
    throw inputError('skills document files must be an array');
  }
  let files: unknown = input.files;
  if (input.extras !== undefined) {
    if (!isRecord(input.extras)) throw inputError('skills document extras must be an object');
    const extraFiles = Object.entries(input.extras).map(([path, content]) => {
      if (typeof content !== 'string') {
        throw inputError(`skills document extras entry ${path} must be a string`);
      }
      return { path, content };
    });
    files = [...((files as unknown[] | undefined) ?? []), ...extraFiles];
  }
  const approve = input.approve === undefined && parsed.approve !== null ? parsed.approve : input.approve;
  const lift = input.lift === undefined && parsed.lift !== null ? parsed.lift : input.lift;
  const { extras: _extras, ...rest } = input;
  return {
    ...rest,
    platform,
    category,
    ...(approve === undefined ? {} : { approve }),
    ...(lift === undefined ? {} : { lift }),
    ...(files === undefined ? {} : { files }),
  };
}

/**
 * Build the frozen skills plane over one wiki and injectable provider seams.
 * Import pipelines are wired only when the wiki exposes `put`, `get` and
 * `list`; a retrieve-only wiki still serves search, validation, document
 * tools, vision annotation and model selection.
 */
export function createNodeSkillsPlane(options: NodeSkillsPlaneOptions): NodeSkillsPlane {
  const parsed = parseOptions(options);
  let r2s: Resource2SkillImporter | null = null;
  let s2s: Skill2Skills | null = null;
  if (parsed.canStore) {
    try {
      r2s = createResource2SkillImport({
        wiki: parsed.wiki as never,
        author: parsed.author,
        ...(parsed.distillProvider === null ? {} : { provider: parsed.distillProvider }),
        ...(parsed.providerId === null ? {} : { providerId: parsed.providerId }),
        ...(parsed.registry === null ? {} : { registry: parsed.registry }),
        ...(parsed.visionProvider === null ? {} : { visionProvider: parsed.visionProvider }),
        ...(parsed.distillModels === null ? {} : {
          modelSelector: parsed.selector,
          distillModels: parsed.distillModels,
          ...(parsed.visionModels === null ? {} : { visionModels: parsed.visionModels }),
        }),
        ...(parsed.approve === null ? {} : { approve: parsed.approve }),
        ...(parsed.lift === null ? {} : { lift: parsed.lift }),
        ...(parsed.onlineAcquire === null ? {} : { onlineAcquire: parsed.onlineAcquire }),
      } as never);
      s2s = createSkill2Skills({
        wiki: parsed.wiki as never,
        author: parsed.author,
        codeCheck: parsed.codeCheck,
        ...(parsed.rewriter === null ? {} : { rewriter: parsed.rewriter }),
        ...(parsed.rewriteModels === null ? {} : {
          modelSelector: parsed.selector, rewriteModels: parsed.rewriteModels,
        }),
      } as never);
    } catch (error) {
      throw inputError(messageOf(error));
    }
  }
  const runtimeOptions = parsed.codeCheck === null ? undefined : { codeCheck: parsed.codeCheck };
  const withRewriter = (input: unknown): unknown => (
    parsed.rewriter === null || !isRecord(input) || input.rewriter !== undefined
      ? input : { ...input, rewriter: parsed.rewriter }
  );

  const importResource = async (input: unknown): Promise<Resource2SkillImportResult> => {
    if (r2s === null) throw inputError('skills imports require a wiki with put(), get() and list()');
    const normalized = normalizeResourceInput(input, parsed);
    try {
      return await r2s.importResource(normalized);
    } catch (error) {
      throw wrapFailure(error);
    }
  };

  const validateSkill = (input: unknown): __skills.SkillValidation => {
    try {
      return __skills.validateSkillDocument(input, runtimeOptions);
    } catch (error) {
      throw wrapFailure(error);
    }
  };

  const selectRewrite = async (
    operation: 'optimize' | 'extend', result: { text: string; files: readonly unknown[] },
  ): Promise<Skill2SkillsSelection> => __skills.selectModelBinding(parsed.selector, {
    name: 'skill-rewrite',
    request: {
      kind: 'rewrite',
      candidates: parsed.rewriteModels,
      features: { operation, textLength: result.text.length, files: result.files.length },
    },
  });

  const optimizeSkill = async (input: unknown): Promise<Skill2SkillsOptimizeResult> => {
    try {
      const result = await __skills.optimizeSkillDocument(withRewriter(input), runtimeOptions);
      if (parsed.rewriteModels === null || !result.rewritten) return result;
      const selection = await selectRewrite('optimize', result);
      return Object.freeze({ ...result, selection });
    } catch (error) {
      throw wrapFailure(error);
    }
  };

  const extendSkill = async (input: unknown): Promise<Skill2SkillsExtendResult> => {
    try {
      const result = await __skills.extendSkillDocument(withRewriter(input), runtimeOptions);
      if (parsed.rewriteModels === null || !result.rewritten) return result;
      const selection = await selectRewrite('extend', result);
      return Object.freeze({ ...result, selection });
    } catch (error) {
      throw wrapFailure(error);
    }
  };

  const importSkillDocument = (input: unknown): Skill2SkillsImportResult => {
    if (s2s === null) throw inputError('skills document imports require a wiki with put(), get() and list()');
    const normalized = normalizeDocumentInput(input, parsed);
    try {
      return s2s.importDocument(normalized);
    } catch (error) {
      throw wrapFailure(error);
    }
  };

  const searchWiki = (input: unknown): NodeSkillsWikiSearch => {
    let rawQuery: unknown;
    let topK: unknown = parsed.wikiTopK;
    if (typeof input === 'string') rawQuery = input;
    else if (isRecord(input)) {
      for (const key of Object.keys(input)) {
        if (key !== 'q' && key !== 'topK') {
          throw inputError(`wiki search input carries unknown field ${key}`);
        }
      }
      rawQuery = input.q;
      if (input.topK !== undefined) topK = input.topK;
    } else throw inputError('wiki search input must be a string or an object');
    if (typeof rawQuery !== 'string' || rawQuery.trim().length === 0) {
      throw inputError('wiki search requires a non-empty q');
    }
    if (!Number.isInteger(topK) || (topK as number) < 1 || (topK as number) > parsed.wikiTopKMax) {
      throw inputError(`wiki search topK must be an integer in [1, ${parsed.wikiTopKMax}]`);
    }
    const limit = topK as number;
    try {
      const rawHits = typeof parsed.wiki.retrieve === 'function'
        ? (parsed.wiki.retrieve as (query: string, options: { topK: number }) => unknown)(rawQuery, { topK: limit })
        : __skills.createSkillDispatcher(
          parsed.wiki as unknown as InstanceType<typeof __skills.SkillWiki>,
        ).retrieve(rawQuery, { topK: limit });
      const hits = (rawHits as readonly NodeSkillsWikiHit[]).map((hit) => Object.freeze({
        digest: hit.digest,
        path: Object.freeze([...hit.path]),
        name: hit.name,
        score: hit.score,
      }));
      return Object.freeze({ query: rawQuery, topK: limit, hits: Object.freeze(hits) });
    } catch (error) {
      throw wrapFailure(error);
    }
  };

  const annotateVision = async (input: unknown): Promise<NodeSkillsVisionResult> => {
    if (!isRecord(input)) throw inputError('vision annotate input must be an object');
    for (const key of Object.keys(input)) {
      if (key !== 'image' && key !== 'tasks' && key !== 'providerId') {
        throw inputError(`vision annotate input carries unknown field ${key}`);
      }
    }
    let image: VisionInput;
    let request: VisionRequest;
    try {
      image = normalizeVisionInput(input.image);
      request = normalizeVisionRequest(input.tasks === undefined ? undefined : { tasks: input.tasks });
    } catch (error) {
      throw inputError(`invalid vision annotate input: ${messageOf(error)}`);
    }
    let providerId: string | undefined;
    if (input.providerId !== undefined) {
      if (typeof input.providerId !== 'string' || input.providerId.trim().length === 0) {
        throw inputError('vision annotate providerId must be a non-empty string');
      }
      providerId = input.providerId;
    }
    if (parsed.visionRegistry === null) {
      return Object.freeze({ vision: null, providerId: null, status: 'absent', fallback: 'no-provider' });
    }
    try {
      const outcome = await parsed.visionRegistry.annotate(
        image, request, providerId === undefined ? undefined : { providerId },
      );
      return Object.freeze({
        vision: outcome.annotation,
        providerId: outcome.providerId,
        status: outcome.status,
        fallback: outcome.status === 'ready' ? null : outcome.reason,
      });
    } catch (error) {
      throw wrapFailure(error);
    }
  };

  const selectModel = async (input: unknown): Promise<ModelSelectionPlan> => {
    let request = input;
    if (isRecord(input) && 'select' in input) {
      for (const key of Object.keys(input)) {
        if (key !== 'select') throw inputError(`model select input carries unknown field ${key}`);
      }
      request = input.select;
    }
    try {
      return await parsed.selector.select(request) as ModelSelectionPlan;
    } catch (error) {
      throw wrapFailure(error);
    }
  };

  const requireEnvironment = (): NodeSkillsEnvironment => {
    if (parsed.environment === null) {
      throw configError('OPERON_ENV_ROOT is required for environment operations');
    }
    return parsed.environment;
  };

  const resolveEnvironmentSkillDir = (skillDir: string): string => {
    if (parsed.skillsRoot === null) return skillDir;
    let rootReal: string;
    try {
      rootReal = realpathSync(parsed.skillsRoot);
    } catch {
      throw inputError('skillsRoot is not accessible');
    }
    let target = resolve(skillDir);
    try {
      target = realpathSync(skillDir);
    } catch {
      // A missing directory falls through so the detector names it.
    }
    if (!target.startsWith(`${rootReal}${sep}`)) {
      throw inputError('skillDir is outside skillsRoot');
    }
    return target;
  };

  const materializeEnvironment = (input: unknown): MaterializeResult => {
    const environment = requireEnvironment();
    if (!isRecord(input)) throw inputError('skills environment materialize input must be an object');
    for (const key of Object.keys(input)) {
      if (key !== 'skillDir' && key !== 'offline' && key !== 'skillDigest') {
        throw inputError(`skills environment materialize input carries unknown field ${key}`);
      }
    }
    if (typeof input.skillDir !== 'string' || input.skillDir.trim().length === 0) {
      throw inputError('skills environment materialize needs a string skillDir');
    }
    if (input.offline !== undefined && typeof input.offline !== 'boolean') {
      throw inputError('skills environment materialize offline must be a boolean');
    }
    if (input.skillDigest !== undefined
      && (typeof input.skillDigest !== 'string' || input.skillDigest.length === 0)) {
      throw inputError('skills environment materialize skillDigest must be a non-empty string');
    }
    const skillDir = resolveEnvironmentSkillDir(input.skillDir);
    let detection: PackageDetection;
    try {
      detection = detectSkillPackage(skillDir, environment.policy);
    } catch (error) {
      throw wrapEnvironmentFailure(error);
    }
    const skillDigest = typeof input.skillDigest === 'string'
      ? input.skillDigest
      : digestSkillDirectory(skillDir);
    let result: MaterializeResult;
    try {
      result = environment.materialize({
        skillDir,
        skillDigest,
        scriptsDir: detection.scriptsDir,
        declarations: detection.declarations,
        pep723: detection.pep723.map((entry) => ({ script: entry.script, dependencies: [...entry.dependencies] })),
        ...(input.offline === undefined ? {} : { offline: input.offline }),
      });
    } catch (error) {
      throw wrapEnvironmentFailure(error);
    }
    if (!result.ok) {
      const code = result.code ?? NODE_ERRORS.PACKAGE_RESOLVE;
      const reason = result.problems.length > 0
        ? result.problems.join('; ')
        : 'environment materialization failed';
      throw new NodeError(NODE_ERRORS.SKILLS_FAILED, `${code}: ${reason}`);
    }
    return result;
  };

  const verifyEnvironment = (input: unknown): EnvironmentVerifyResult => {
    const environment = requireEnvironment();
    if (!isRecord(input)) throw inputError('skills environment verify input must be an object');
    for (const key of Object.keys(input)) {
      if (key !== 'key') throw inputError(`skills environment verify input carries unknown field ${key}`);
    }
    if (typeof input.key !== 'string' || input.key.length === 0) {
      throw inputError('skills environment verify needs a string key');
    }
    try {
      return environment.verify(input.key);
    } catch (error) {
      throw wrapEnvironmentFailure(error);
    }
  };

  const gcEnvironments = (input: unknown): EnvironmentGcReport => {
    const environment = requireEnvironment();
    if (!isRecord(input)) throw inputError('skills environment gc input must be an object');
    for (const key of Object.keys(input)) {
      if (key !== 'keep' && key !== 'graceMs') {
        throw inputError(`skills environment gc input carries unknown field ${key}`);
      }
    }
    let keep: string[] | undefined;
    if (input.keep !== undefined) {
      if (!Array.isArray(input.keep) || input.keep.some((entry) => typeof entry !== 'string')) {
        throw inputError('skills environment gc keep must be an array of strings');
      }
      keep = [...input.keep] as string[];
    }
    let graceMs: number | undefined;
    if (input.graceMs !== undefined) {
      if (typeof input.graceMs !== 'number' || !Number.isFinite(input.graceMs) || input.graceMs < 0) {
        throw inputError('skills environment gc graceMs must be a non-negative number');
      }
      graceMs = input.graceMs;
    }
    try {
      return environment.gc({
        ...(keep === undefined ? {} : { keep }),
        ...(graceMs === undefined ? {} : { graceMs }),
      });
    } catch (error) {
      throw wrapEnvironmentFailure(error);
    }
  };

  return Object.freeze({
    importResource, validateSkill, optimizeSkill, extendSkill, importSkillDocument,
    searchWiki, annotateVision, selectModel, materializeEnvironment, verifyEnvironment, gcEnvironments,
  });
}

function wrapEnvironmentFailure(error: unknown): NodeError {
  if (codeOf(error) === NODE_ERRORS.CONFIG) {
    return error instanceof NodeError ? error : new NodeError(NODE_ERRORS.CONFIG, messageOf(error));
  }
  return wrapFailure(error);
}

/** Content digest of every skill file, independent of its absolute location. */
function digestSkillDirectory(skillDir: string): string {
  const files = listSkillFiles(skillDir).map((file) => ({
    path: relative(skillDir, file).split('\\').join('/'),
    sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
  }));
  return hash({ skillFiles: files });
}

function envText(env: Record<string, unknown>, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw configError(`${name} must be a string`);
  const value = raw.trim();
  return value.length === 0 ? undefined : value;
}

function envInteger(
  env: Record<string, unknown>, name: string, min: number, max: number, fallback: number,
): number {
  const raw = envText(env, name);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw configError(`${name} must be an integer in [${min}, ${max}]`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw configError(`${name} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function envSwitch(env: Record<string, unknown>, name: string): boolean {
  const raw = env[name];
  if (raw === undefined) return false;
  if (typeof raw !== 'string') throw configError(`${name} must be a boolean flag`);
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) return false;
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw configError(`${name} must be a boolean flag`);
}

/**
 * Build the skills plane from the `OPERON_MODEL_*` / `OPERON_SKILLS_*`
 * environment. A remote endpoint requires the base URL, API key and default
 * model together; when offline the remote model providers and advisor are not
 * injected, so distill and rewrite stay deterministic and no fetch happens.
 */
export function createNodeSkillsPlaneFromEnv(
  env: Readonly<Record<string, unknown>> = {},
  deps: NodeSkillsPlaneEnvDeps = {},
): NodeSkillsPlane {
  if (!isRecord(env)) throw configError('skills plane env must be an object');
  if (!isRecord(deps)) throw configError('skills plane deps must be an object');
  for (const key of Object.keys(deps)) {
    if (!ENV_DEP_KEYS.includes(key)) throw configError(`skills plane deps carry unknown field ${key}`);
  }
  if (deps.fetchImpl !== undefined && typeof deps.fetchImpl !== 'function') {
    throw configError('skills plane fetchImpl must be a function');
  }
  const baseUrl = envText(env, NODE_SKILLS_ENV.baseUrl);
  const apiKey = envText(env, NODE_SKILLS_ENV.apiKey);
  if ((baseUrl === undefined) !== (apiKey === undefined)) {
    throw configError('OPERON_MODEL_BASE_URL and OPERON_MODEL_API_KEY must be set together');
  }
  const remote = baseUrl !== undefined && apiKey !== undefined;
  const baseModel = envText(env, NODE_SKILLS_ENV.model);
  if (remote && baseModel === undefined) {
    throw configError('OPERON_MODEL is required when remote models are configured');
  }
  const timeoutMs = envInteger(
    env, NODE_SKILLS_ENV.timeoutMs, 1, 600000, NODE_SKILLS_PLANE_DEFAULTS.remoteTimeoutMs,
  );
  const maxTokens = envInteger(
    env, NODE_SKILLS_ENV.maxTokens, 1, 32768, NODE_SKILLS_PLANE_DEFAULTS.remoteMaxTokens,
  );
  const offline = envSwitch(env, NODE_SKILLS_ENV.offline);
  const envRoot = envText(env, NODE_SKILLS_ENV.envRoot);
  const skillsRoot = envText(env, NODE_SKILLS_ENV.skillsRoot);
  if (skillsRoot !== undefined && !isAbsolute(skillsRoot)) {
    throw configError('OPERON_SKILLS_ROOT must be an absolute path');
  }
  const pkgPolicy = envText(env, NODE_SKILLS_ENV.pkgPolicy);
  if (pkgPolicy !== undefined && pkgPolicy !== 'strict' && pkgPolicy !== 'compat') {
    throw configError('OPERON_PKG_POLICY must be strict or compat');
  }
  const pkgOffline = envSwitch(env, NODE_SKILLS_ENV.pkgOffline);
  const wheelhouse = envText(env, NODE_SKILLS_ENV.pkgWheelhouse);
  if (wheelhouse !== undefined && !isAbsolute(wheelhouse)) {
    throw configError('OPERON_PKG_WHEELHOUSE must be an absolute path');
  }
  const rawChannels = envText(env, NODE_SKILLS_ENV.pkgCondaChannels);
  let condaChannels: string[] | undefined;
  if (rawChannels !== undefined) {
    condaChannels = rawChannels.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    if (condaChannels.length === 0
      || condaChannels.some((entry) => !/^[a-z0-9][a-z0-9._-]*$/.test(entry))) {
      throw configError('OPERON_PKG_CONDA_CHANNELS must be a comma-separated list of channel names');
    }
  }
  const condaBackend = envText(env, NODE_SKILLS_ENV.pkgCondaBackend);
  if (condaBackend !== undefined && !['auto', 'micromamba', 'mamba', 'conda'].includes(condaBackend)) {
    throw configError('OPERON_PKG_CONDA_BACKEND must be auto, micromamba, mamba or conda');
  }
  const pkgTimeoutMs = envInteger(
    env, NODE_SKILLS_ENV.pkgTimeoutMs, 1, 3600000, NODE_SKILLS_PLANE_DEFAULTS.packageTimeoutMs,
  );

  const options: Record<string, unknown> = { ...deps };
  delete options.fetchImpl;
  if (options.wiki === undefined) options.wiki = new __skills.SkillWiki();
  if (remote && !offline) {
    const fetchImpl = deps.fetchImpl;
    const modelFor = (name: string): string => envText(env, name) ?? (baseModel as string);
    try {
      if (options.distillProvider === undefined) {
        options.distillProvider = createOpenAICompatibleDistillProvider({
          baseUrl: baseUrl as string,
          apiKey: apiKey as string,
          model: modelFor(NODE_SKILLS_ENV.distillModel),
          timeoutMs,
          maxTokens,
          ...(fetchImpl === undefined ? {} : { fetchImpl }),
        });
      }
      if (options.rewriter === undefined) {
        options.rewriter = __skills.createOpenAICompatibleSkillRewriter({
          baseUrl: baseUrl as string,
          apiKey: apiKey as string,
          model: modelFor(NODE_SKILLS_ENV.rewriteModel),
          timeoutMs,
          maxTokens,
          ...(fetchImpl === undefined ? {} : { fetchImpl }),
        });
      }
      if (options.visionProvider === undefined && options.visionProviders === undefined) {
        options.visionProvider = createOpenAICompatibleVisionProvider({
          baseUrl: baseUrl as string,
          apiKey: apiKey as string,
          model: modelFor(NODE_SKILLS_ENV.visionModel),
          timeoutMs,
          maxTokens: NODE_SKILLS_PLANE_DEFAULTS.visionMaxTokens,
          ...(fetchImpl === undefined ? {} : { fetchImpl }),
        });
      }
      if (options.advisor === undefined && options.modelSelector === undefined) {
        options.advisor = createOpenAICompatibleModelAdvisor({
          baseUrl: baseUrl as string,
          apiKey: apiKey as string,
          model: modelFor(NODE_SKILLS_ENV.advisorModel),
          timeoutMs,
          maxTokens: NODE_SKILLS_PLANE_DEFAULTS.advisorMaxTokens,
          ...(fetchImpl === undefined ? {} : { fetchImpl }),
        });
      }
    } catch (error) {
      throw configError(`skills plane model configuration is invalid: ${messageOf(error)}`);
    }
  }
  if (options.skillsRoot === undefined && skillsRoot !== undefined) options.skillsRoot = skillsRoot;
  if (options.environment === undefined && envRoot !== undefined) {
    const policy: Record<string, unknown> = {
      mode: pkgPolicy ?? NODE_SKILLS_PLANE_DEFAULTS.packagePolicy,
    };
    if (pkgOffline) policy.offline = true;
    if (wheelhouse !== undefined) policy.wheelhouse = wheelhouse;
    if (condaChannels !== undefined || condaBackend !== undefined) {
      policy.conda = {
        ...(condaBackend === undefined ? {} : { backend: condaBackend }),
        ...(condaChannels === undefined ? {} : { channels: condaChannels }),
      };
    }
    policy.timeoutMs = pkgTimeoutMs;
    try {
      options.environment = createEnvironmentStore({ root: envRoot, policy });
    } catch (error) {
      throw configError(`skills plane environment configuration is invalid: ${messageOf(error)}`);
    }
  }
  return createNodeSkillsPlane(options as unknown as NodeSkillsPlaneOptions);
}
