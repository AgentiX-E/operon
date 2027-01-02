// Resource2Skill front-end, stage 2 (distill) and the four-stage pipeline.
//
// A distill provider is a host-injected seam: the deterministic provider is
// zero-model and fully reproducible, and an OpenAI-compatible provider lives
// in the node assembly. Whatever a provider returns passes through
// `normalizeSkillDistillCandidate` before the deterministic gates see it; a
// provider failure, a timeout and a malformed candidate carry different codes.

import {
  RESOURCE2SKILL_ERRORS, SKILL_DISTILL_LIMITS, SKILL_DISTILL_SCHEMA, normalizeSkillDistillCandidate,
  normalizeVisionAnnotation,
} from '@agentix-e/operon-specs';
import type { SkillDistillCandidate, SkillDistillCodeBlock, SkillDistillStep } from '@agentix-e/operon-specs';
import {
  RESOURCE2SKILL_DEFAULTS, Resource2SkillError, extractResourceEvidence,
} from './evidence.js';
import type { ResourceEvidence } from './evidence.js';
import { evaluateResourceAcceptance } from './acceptance.js';
import type { ResourceAcceptanceOutcome, ResourceWikiListing } from './acceptance.js';
import { buildResourceWikiPackage } from './package.js';
import type { ResourceWikiFile, ResourceWikiManifest, ResourceWikiMeta } from './package.js';

export const RESOURCE2SKILL_STAGES = Object.freeze([
  'evidence', 'distill', 'accept', 'package',
] as const);

export type Resource2SkillStage = (typeof RESOURCE2SKILL_STAGES)[number];

export interface SkillDistillImageRef {
  readonly locator: string;
  readonly annotation: string;
}

export interface SkillDistillRequest {
  readonly resourceKind: string;
  readonly evidence: ResourceEvidence;
  readonly domainTree?: readonly string[];
  readonly constraints: { readonly maxChars: number; readonly maxSteps: number };
  readonly images?: readonly SkillDistillImageRef[];
}

export interface SkillDistillProvider {
  readonly id: string;
  readonly contract?: typeof SKILL_DISTILL_SCHEMA;
  readonly modelId?: string;
  readonly capabilities?: readonly ('text' | 'image')[];
  distill(request: SkillDistillRequest): unknown;
}

export interface SkillDistillRegistry {
  list(): readonly SkillDistillProvider[];
  register(provider: unknown): SkillDistillProvider;
  resolve(id?: unknown): SkillDistillProvider | null;
}

export interface VisionProviderLike {
  readonly id?: string;
  annotate(input: unknown, request?: unknown): unknown;
}

export interface Resource2SkillOptions {
  readonly provider?: SkillDistillProvider | null;
  readonly providerId?: string;
  readonly registry?: SkillDistillRegistry | null;
  readonly wiki?: ResourceWikiListing | null;
  readonly visionProvider?: VisionProviderLike | null;
  readonly timeoutMs?: number;
  readonly maxChars?: number;
  readonly maxSteps?: number;
  readonly requireExecutable?: boolean;
}

export interface Resource2SkillRunInput {
  readonly resource: unknown;
  readonly domainTree?: readonly string[];
}

export interface Resource2SkillStageRecord {
  readonly stage: Resource2SkillStage;
  readonly ok: boolean;
  readonly code: string | null;
  readonly detail: string | null;
}

export interface Resource2SkillResult {
  readonly ok: boolean;
  readonly stage: Resource2SkillStage;
  readonly code: string | null;
  readonly detail: string | null;
  readonly stages: readonly Resource2SkillStageRecord[];
  readonly evidence: ResourceEvidence | null;
  readonly candidate: SkillDistillCandidate | null;
  readonly acceptance: ResourceAcceptanceOutcome | null;
  readonly files: readonly ResourceWikiFile[];
  readonly extras: readonly ResourceWikiFile[];
  readonly meta: ResourceWikiMeta | null;
  readonly manifest: ResourceWikiManifest | null;
  readonly providerId: string | null;
  readonly visionUsed: boolean;
  readonly packageDigest: string | null;
}

export interface Resource2Skill {
  readonly stages: readonly Resource2SkillStage[];
  run(input: unknown): Promise<Resource2SkillResult>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function providerFail(message: string): never {
  throw new Resource2SkillError(RESOURCE2SKILL_ERRORS.PROVIDER, message);
}

function candidateFail(message: string): never {
  throw new Resource2SkillError(RESOURCE2SKILL_ERRORS.CANDIDATE, message);
}

const OPERATION_ID_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

function checkProviderShape(raw: unknown): SkillDistillProvider {
  if (!isRecord(raw)) providerFail('distill provider must be an object');
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id.trim().length === 0 || record.id.length > 128) {
    providerFail('distill provider id must be a non-empty string');
  }
  if (typeof record.distill !== 'function') {
    providerFail('distill provider must expose distill(request)');
  }
  if (record.contract !== undefined && record.contract !== SKILL_DISTILL_SCHEMA) {
    providerFail(`distill provider contract must be ${SKILL_DISTILL_SCHEMA}`);
  }
  return raw as unknown as SkillDistillProvider;
}

/** Registry of distill providers: unique ids, frozen listing, explicit resolve. */
export function createSkillDistillRegistry(providers: unknown = []): SkillDistillRegistry {
  if (!Array.isArray(providers)) providerFail('distill registry providers must be an array');
  const map = new Map<string, SkillDistillProvider>();
  const register = (raw: unknown): SkillDistillProvider => {
    const provider = checkProviderShape(raw);
    if (map.has(provider.id)) providerFail(`distill provider ${provider.id} is already registered`);
    map.set(provider.id, provider);
    return provider;
  };
  for (const raw of providers) register(raw);
  return Object.freeze({
    list: (): readonly SkillDistillProvider[] => Object.freeze([...map.values()]),
    register,
    resolve: (id?: unknown): SkillDistillProvider | null => {
      if (id === undefined) return map.values().next().value ?? null;
      if (typeof id !== 'string' || id.length === 0) {
        providerFail('distill provider id must be a non-empty string');
      }
      return map.get(id as string) ?? null;
    },
  });
}

function slugOf(title: string): string {
  let out = '';
  for (const ch of title.toLowerCase()) {
    const alnum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
    if (alnum) out += ch;
    else if (out.length > 0 && !out.endsWith('-')) out += '-';
  }
  let slug = out.endsWith('-') ? out.slice(0, -1) : out;
  if (slug.length > SKILL_DISTILL_LIMITS.nameChars) {
    slug = slug.slice(0, SKILL_DISTILL_LIMITS.nameChars).replace(/-+$/, '');
  }
  return slug.length > 0 ? slug : 'resource-skill';
}

function snippet(text: string, max: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= max) return single;
  return `${single.slice(0, max - 3)}...`;
}

function deterministicDomainPath(domainTree: unknown): string[] {
  if (!Array.isArray(domainTree)) return [];
  const out: string[] = [];
  for (const raw of domainTree) {
    if (typeof raw !== 'string') continue;
    const segment = raw.trim();
    if (segment.length === 0 || segment.length > SKILL_DISTILL_LIMITS.domainSegmentChars) continue;
    if (!SEGMENT_PATTERN.test(segment)) continue;
    if (out.includes(segment)) continue;
    out.push(segment);
    if (out.length === SKILL_DISTILL_LIMITS.domainSegments) break;
  }
  return out;
}

function deterministicCandidate(request: SkillDistillRequest): SkillDistillCandidate {
  const evidence = request.evidence;
  const segments = evidence.segments;
  if (segments.length === 0) providerFail('deterministic distill needs at least one evidence segment');
  const maxSteps = Math.max(2, Math.min(SKILL_DISTILL_LIMITS.steps, request.constraints.maxSteps));
  const maxChars = Math.max(64, request.constraints.maxChars);
  const title = snippet(evidence.title, 120);
  const first = segments[0]!;
  const steps: SkillDistillStep[] = [{
    description: `Fetch ${snippet(first.text, RESOURCE2SKILL_DEFAULTS.maxSnippetChars)}`,
    evidence: [first.locator],
  }];
  let usedChars = (steps[0]!.description).length;
  const report: SkillDistillStep = {
    description: `Report ${title} findings`,
    evidence: [first.locator],
  };
  const reserve = report.description.length;
  for (let index = 1; index < segments.length && steps.length < maxSteps - 1; index += 1) {
    const segment = segments[index]!;
    const description = `Read ${snippet(segment.text, RESOURCE2SKILL_DEFAULTS.maxSnippetChars)}`;
    if (usedChars + description.length + reserve > maxChars) break;
    steps.push({ description, evidence: [segment.locator] });
    usedChars += description.length;
  }
  steps.push(report);
  const executableFiles = evidence.files.filter((file) => file.executable);
  const kind: SkillDistillCandidate['kind'] = evidence.kind === 'api'
    || (evidence.kind === 'repository' && executableFiles.length > 0)
    ? 'executable'
    : 'reference';
  const fileText = new Map<string, string>();
  for (const segment of segments) {
    if (segment.kind === 'file') fileText.set(segment.locator, segment.text);
  }
  const blocks: SkillDistillCodeBlock[] = [];
  for (const file of executableFiles) {
    if (blocks.length >= SKILL_DISTILL_LIMITS.codeBlocks) break;
    const source = fileText.get(file.locator);
    if (source === undefined || source.length > SKILL_DISTILL_LIMITS.codeChars) continue;
    blocks.push({ language: file.language, source, evidence: [file.locator] });
  }
  const operations = evidence.kind === 'api'
    ? evidence.operations
      .map((operation) => operation.id)
      .filter((id) => id.length <= SKILL_DISTILL_LIMITS.operationIdChars && OPERATION_ID_PATTERN.test(id))
      .slice(0, SKILL_DISTILL_LIMITS.operations)
    : undefined;
  const visual = evidence.frames.length > 0 || evidence.annotations.length > 0;
  const draft: Record<string, unknown> = {
    schema: SKILL_DISTILL_SCHEMA,
    name: slugOf(evidence.title),
    description: `Derived from the ${evidence.kind} resource "${title}".`,
    whenToUse: `Use when the task needs the knowledge captured in the ${evidence.kind} resource "${snippet(title, 100)}".`,
    kind,
    tags: [evidence.kind],
    steps,
  };
  const domainPath = deterministicDomainPath(request.domainTree);
  if (domainPath.length > 0) draft.domainPath = domainPath;
  if (blocks.length > 0) draft.codeBlocks = blocks;
  if (operations !== undefined) draft.operations = operations;
  if (visual) draft.visual = true;
  return normalizeSkillDistillCandidate(draft);
}

/** Deterministic zero-model distill provider: same evidence, same candidate. */
export function createDeterministicDistillProvider(): SkillDistillProvider {
  return Object.freeze({
    id: 'deterministic-distill',
    contract: SKILL_DISTILL_SCHEMA,
    capabilities: Object.freeze(['text'] as const),
    distill: (request: SkillDistillRequest): SkillDistillCandidate => deterministicCandidate(request),
  });
}

async function applyVision(
  resource: unknown,
  visionProvider: VisionProviderLike | null,
): Promise<{ readonly resource: unknown; readonly used: boolean }> {
  if (visionProvider === null) return { resource, used: false };
  if (!isRecord(resource) || resource.kind !== 'video' || !Array.isArray(resource.frames)) {
    return { resource, used: false };
  }
  let used = false;
  const frames: unknown[] = [];
  for (let index = 0; index < resource.frames.length; index += 1) {
    const frame: unknown = resource.frames[index];
    if (isRecord(frame) && typeof frame.path === 'string'
      && frame.text === undefined && frame.annotation === undefined) {
      used = true;
      let annotated: unknown;
      try {
        annotated = await visionProvider.annotate(
          { kind: 'image', source: { path: frame.path } }, { tasks: ['caption', 'ocr'] },
        );
      } catch (error) {
        throw new Resource2SkillError(RESOURCE2SKILL_ERRORS.SOURCE,
          `vision provider failed on frame ${String(index)}: ${messageOf(error)}`);
      }
      let annotation: unknown;
      try {
        annotation = normalizeVisionAnnotation(annotated);
      } catch (error) {
        throw new Resource2SkillError(RESOURCE2SKILL_ERRORS.SOURCE,
          `vision provider returned an invalid annotation for frame ${String(index)}: ${messageOf(error)}`);
      }
      const stamped: Record<string, unknown> = { annotation };
      if (frame.timestamp !== undefined) stamped.timestamp = frame.timestamp;
      frames.push(stamped);
    } else {
      frames.push(frame);
    }
  }
  return { resource: { ...resource, frames }, used };
}

interface ParsedOptions {
  readonly provider: SkillDistillProvider | null;
  readonly providerId: string | undefined;
  readonly registry: SkillDistillRegistry | null;
  readonly wiki: ResourceWikiListing | null;
  readonly visionProvider: VisionProviderLike | null;
  readonly timeoutMs: number;
  readonly maxChars: number;
  readonly maxSteps: number;
  readonly requireExecutable: boolean;
}

function parseOptions(options: unknown): ParsedOptions {
  if (!isRecord(options)) candidateFail('createResource2Skill options must be an object');
  for (const key of Object.keys(options)) {
    if (!['provider', 'providerId', 'registry', 'wiki', 'visionProvider', 'timeoutMs',
      'maxChars', 'maxSteps', 'requireExecutable'].includes(key)) {
      candidateFail(`createResource2Skill options carry unknown field ${key}`);
    }
  }
  let provider: SkillDistillProvider | null = null;
  if (options.provider !== undefined && options.provider !== null) {
    provider = checkProviderShape(options.provider);
  }
  let providerId: string | undefined;
  if (options.providerId !== undefined) {
    if (typeof options.providerId !== 'string' || options.providerId.trim().length === 0
      || options.providerId.length > 128) {
      providerFail('distill providerId must be a non-empty string');
    }
    providerId = options.providerId;
  }
  let registry: SkillDistillRegistry | null = null;
  if (options.registry !== undefined && options.registry !== null) {
    if (!isRecord(options.registry) || typeof options.registry.resolve !== 'function') {
      providerFail('distill registry must expose resolve()');
    }
    registry = options.registry as unknown as SkillDistillRegistry;
  }
  let wiki: ResourceWikiListing | null = null;
  if (options.wiki !== undefined && options.wiki !== null) {
    if (!isRecord(options.wiki) || typeof options.wiki.list !== 'function') {
      candidateFail('resource2skill wiki must expose list()');
    }
    wiki = options.wiki as unknown as ResourceWikiListing;
  }
  let visionProvider: VisionProviderLike | null = null;
  if (options.visionProvider !== undefined && options.visionProvider !== null) {
    if (!isRecord(options.visionProvider) || typeof options.visionProvider.annotate !== 'function') {
      providerFail('visionProvider must expose annotate()');
    }
    visionProvider = options.visionProvider as unknown as VisionProviderLike;
  }
  let timeoutMs: number = RESOURCE2SKILL_DEFAULTS.timeoutMs;
  if (options.timeoutMs !== undefined) {
    if (typeof options.timeoutMs !== 'number' || !Number.isInteger(options.timeoutMs)
      || options.timeoutMs < 1 || options.timeoutMs > 600000) {
      candidateFail('timeoutMs must be a positive integer');
    }
    timeoutMs = options.timeoutMs;
  }
  let maxChars: number = RESOURCE2SKILL_DEFAULTS.maxChars;
  if (options.maxChars !== undefined) {
    if (typeof options.maxChars !== 'number' || !Number.isInteger(options.maxChars)
      || options.maxChars < 64 || options.maxChars > SKILL_DISTILL_LIMITS.codeChars) {
      candidateFail('maxChars must be an integer in [64, 32768]');
    }
    maxChars = options.maxChars;
  }
  let maxSteps: number = RESOURCE2SKILL_DEFAULTS.maxSteps;
  if (options.maxSteps !== undefined) {
    if (typeof options.maxSteps !== 'number' || !Number.isInteger(options.maxSteps)
      || options.maxSteps < 1 || options.maxSteps > SKILL_DISTILL_LIMITS.steps) {
      candidateFail(`maxSteps must be an integer in [1, ${String(SKILL_DISTILL_LIMITS.steps)}]`);
    }
    maxSteps = options.maxSteps;
  }
  return {
    provider,
    providerId,
    registry,
    wiki,
    visionProvider,
    timeoutMs,
    maxChars,
    maxSteps,
    requireExecutable: options.requireExecutable === true,
  };
}

/** Build the four-stage Resource2Skill pipeline: evidence -> distill -> accept -> package. */
export function createResource2Skill(options: unknown = {}): Resource2Skill {
  const parsed = parseOptions(options);
  const deterministic = createDeterministicDistillProvider();

  const resolveProvider = (): SkillDistillProvider => {
    if (parsed.provider !== null) return parsed.provider;
    if (parsed.providerId !== undefined) {
      if (parsed.registry === null) providerFail(`providerId ${parsed.providerId} requires a registry`);
      const found = parsed.registry.resolve(parsed.providerId);
      if (found === null) providerFail(`no distill provider registered for ${parsed.providerId}`);
      return checkProviderShape(found);
    }
    if (parsed.registry !== null) {
      const first = parsed.registry.resolve();
      if (first === null) providerFail('distill registry is empty');
      return checkProviderShape(first);
    }
    return deterministic;
  };

  const run = async (input: unknown): Promise<Resource2SkillResult> => {
    const stages: Resource2SkillStageRecord[] = [];
    const record = (stage: Resource2SkillStage, ok: boolean, code: string | null, detail: string | null): void => {
      stages.push(Object.freeze({ stage, ok, code, detail }));
    };
    const failure = (
      stage: Resource2SkillStage, code: string, detail: string,
      extras: Partial<Resource2SkillResult> = {},
    ): Resource2SkillResult => Object.freeze({
      ok: false,
      stage,
      code,
      detail,
      stages: Object.freeze([...stages]),
      evidence: null,
      candidate: null,
      acceptance: null,
      files: Object.freeze([]),
      extras: Object.freeze([]),
      meta: null,
      manifest: null,
      providerId: null,
      visionUsed: false,
      packageDigest: null,
      ...extras,
    });

    if (!isRecord(input)) {
      record('evidence', false, RESOURCE2SKILL_ERRORS.SOURCE, 'resource2skill input must be an object');
      return failure('evidence', RESOURCE2SKILL_ERRORS.SOURCE, 'resource2skill input must be an object');
    }
    for (const key of Object.keys(input)) {
      if (key !== 'resource' && key !== 'domainTree') {
        record('evidence', false, RESOURCE2SKILL_ERRORS.SOURCE,
          `resource2skill input carries unknown field ${key}`);
        return failure('evidence', RESOURCE2SKILL_ERRORS.SOURCE,
          `resource2skill input carries unknown field ${key}`);
      }
    }
    let domainTree: string[] | undefined;
    if (input.domainTree !== undefined) {
      if (!Array.isArray(input.domainTree)
        || input.domainTree.some((entry) => typeof entry !== 'string')) {
        record('evidence', false, RESOURCE2SKILL_ERRORS.SOURCE, 'domainTree must be an array of strings');
        return failure('evidence', RESOURCE2SKILL_ERRORS.SOURCE, 'domainTree must be an array of strings');
      }
      domainTree = (input.domainTree as readonly string[]).map((entry) => entry);
    }

    // Stage 1: evidence (with optional vision annotation of path frames).
    let evidence: ResourceEvidence;
    let visionUsed = false;
    try {
      const enriched = await applyVision(input.resource, parsed.visionProvider);
      visionUsed = enriched.used;
      evidence = extractResourceEvidence(enriched.resource);
    } catch (error) {
      const code = error instanceof Resource2SkillError ? error.code : RESOURCE2SKILL_ERRORS.SOURCE;
      const detail = messageOf(error);
      record('evidence', false, code, detail);
      return failure('evidence', code, detail, { visionUsed });
    }
    record('evidence', true, null, `${evidence.kind} evidence ${evidence.digest.slice(0, 12)}`);

    // Stage 2: distill through the resolved provider with one timeout bound.
    let provider: SkillDistillProvider;
    try {
      provider = resolveProvider();
    } catch (error) {
      const code = error instanceof Resource2SkillError ? error.code : RESOURCE2SKILL_ERRORS.PROVIDER;
      const detail = messageOf(error);
      record('distill', false, code, detail);
      return failure('distill', code, detail, { visionUsed, evidence });
    }
    const images: SkillDistillImageRef[] = [
      ...evidence.frames.map((frame) => ({ locator: frame.locator, annotation: frame.text })),
      ...evidence.annotations.map((annotation) => ({ locator: annotation.locator, annotation: annotation.text })),
    ];
    const request: SkillDistillRequest = {
      resourceKind: evidence.kind,
      evidence,
      ...(domainTree === undefined ? {} : { domainTree }),
      constraints: Object.freeze({ maxChars: parsed.maxChars, maxSteps: parsed.maxSteps }),
      ...(images.length === 0 ? {} : { images: Object.freeze(images) }),
    };
    let raw: unknown;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Resource2SkillError(RESOURCE2SKILL_ERRORS.TIMEOUT,
            `distill provider timed out after ${String(parsed.timeoutMs)}ms`));
        }, parsed.timeoutMs);
      });
      const invoking = (async () => await provider.distill(request))();
      raw = await Promise.race([invoking, timeout]);
    } catch (error) {
      const code = error instanceof Resource2SkillError ? error.code : RESOURCE2SKILL_ERRORS.PROVIDER;
      const detail = messageOf(error);
      record('distill', false, code, detail);
      return failure('distill', code, detail, { evidence, providerId: provider.id, visionUsed });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    let candidate: SkillDistillCandidate;
    try {
      candidate = normalizeSkillDistillCandidate(raw);
    } catch (error) {
      const detail = messageOf(error);
      record('distill', false, RESOURCE2SKILL_ERRORS.CANDIDATE, detail);
      return failure('distill', RESOURCE2SKILL_ERRORS.CANDIDATE, detail, {
        evidence, providerId: provider.id, visionUsed,
      });
    }
    record('distill', true, null, `candidate ${candidate.name} from ${provider.id}`);

    // Stage 3: the five acceptance gates.
    const acceptance = evaluateResourceAcceptance({
      candidate,
      evidence,
      ...(parsed.wiki === null ? {} : { wiki: parsed.wiki }),
      requireExecutable: parsed.requireExecutable,
    });
    if (!acceptance.ok) {
      const code = acceptance.code ?? RESOURCE2SKILL_ERRORS.CANDIDATE;
      const detail = acceptance.detail ?? 'acceptance refused the candidate';
      record('accept', false, code, detail);
      return failure('accept', code, detail, {
        evidence, candidate, acceptance, providerId: provider.id, visionUsed,
      });
    }
    record('accept', true, null, `gates ${acceptance.gates.map((gate) => gate.gate).join('>')}`);

    // Stage 4: build the wiki directory in memory.
    const pkg = buildResourceWikiPackage({ evidence, acceptance, providerId: provider.id });
    record('package', true, null, `${String(pkg.files.length)} file(s)`);
    return Object.freeze({
      ok: true,
      stage: 'package',
      code: null,
      detail: null,
      stages: Object.freeze([...stages]),
      evidence,
      candidate: acceptance.candidate,
      acceptance,
      files: pkg.files,
      extras: pkg.extras,
      meta: pkg.meta,
      manifest: pkg.manifest,
      providerId: provider.id,
      visionUsed,
      packageDigest: pkg.digest,
    });
  };

  return Object.freeze({ stages: RESOURCE2SKILL_STAGES, run });
}
