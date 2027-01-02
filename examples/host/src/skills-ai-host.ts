// Example host wiring for the skills AI surfaces: visual frames become a
// `visual` Resource, dynamic model selection runs over a fixed candidate set,
// and the optional OpenAI-compatible advisor / vision provider are created
// only when the host supplies endpoint and credentials. Nothing here writes to
// disk or the network during assembly.

import { skills as __skills } from '@agentix-e/operon-runtime';
import {
  createNodeModelSelector, createNodeVisionRegistry, createOpenAICompatibleModelAdvisor,
  createOpenAICompatibleDistillProvider, createOpenAICompatibleVisionProvider,
  createResource2SkillImport, createSkill2Skills,
} from '@agentix-e/operon-node';
import type { Resource2SkillImporter, Skill2Skills } from '@agentix-e/operon-node';

const {
  frameText, visualText, visualResourceFromFrames, selectModelHeuristically,
  createModelSelector, selectModelBinding, resourceSelectionFeatures,
  MODEL_CANDIDATE_MODES, SkillWiki, createSkillDispatcher,
  createProactiveSkillSteward, resolveProactiveSkillsSwitch,
  createDeterministicSkillRewriter, createOpenAICompatibleSkillRewriter,
} = __skills;

export const SKILLS_AI_MODES = MODEL_CANDIDATE_MODES;

export interface DemoVisualSummary {
  readonly lines: readonly string[];
  readonly resource: unknown;
  readonly first: string;
}

/** Summarize visual frames with the product's deterministic extractor. */
export function describeVisualFrames(frames: unknown): DemoVisualSummary {
  const lines = visualText(frames);
  const resource = visualResourceFromFrames(frames, { title: 'demo visual' });
  const list = frames as readonly unknown[];
  const first = frameText(list[0]);
  return { lines, resource, first };
}

export interface DemoModelRouter {
  readonly selector: unknown;
  readonly heuristic: unknown;
  readonly binding: unknown;
  readonly features: unknown;
}

/** Build a selector plus its heuristic reference plan for the demo request. */
export async function createDemoModelRouter(
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<DemoModelRouter> {
  const candidates = [
    {
      id: 'local-vision',
      modelId: 'florence-2-base-ft',
      available: true,
      costTier: 0,
      qualityTier: 2,
      latencyMs: 120,
      capabilities: ['caption', 'ocr'],
      remote: false,
    },
    {
      id: 'remote-vision',
      modelId: 'qwen2.5-vl-3b',
      available: true,
      costTier: 2,
      qualityTier: 4,
      latencyMs: 800,
      capabilities: ['caption', 'ocr', 'grounding'],
      remote: true,
    },
  ];
  const features = resourceSelectionFeatures({ kind: 'artifact', text: 'demo', frames: [{}, {}] });
  const request = { kind: 'vision', candidates, constraints: { offline: true }, features };
  const heuristic = selectModelHeuristically(request);
  const advisor = env.OPERON_MODEL_BASE_URL !== undefined
    && env.OPERON_MODEL_API_KEY !== undefined
    && env.OPERON_MODEL !== undefined
    ? createOpenAICompatibleModelAdvisor({
      baseUrl: env.OPERON_MODEL_BASE_URL,
      apiKey: () => env.OPERON_MODEL_API_KEY,
      model: env.OPERON_MODEL,
    })
    : null;
  const selector = createNodeModelSelector(advisor === null ? {} : { advisor });
  const binding = await selectModelBinding(selector, { name: 'vision', request });
  return { selector, heuristic, binding, features };
}

/** Create a plain selector and a host-facing OpenAI-compatible vision provider. */
export function createDemoVisionHost(options: {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
}): { readonly provider: unknown; readonly registry: unknown; readonly selector: unknown } {
  const provider = createOpenAICompatibleVisionProvider({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    model: options.model,
  });
  const registry = createNodeVisionRegistry([provider]);
  const selector = createModelSelector({});
  return { provider, registry, selector };
}


/** Create the skills-management steward over a tiny demo wiki. */
export function createDemoSkillSteward(options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
} = {}): { readonly steward: unknown; readonly wiki: unknown; readonly dispatcher: unknown } {
  const enabled = resolveProactiveSkillsSwitch(options.env?.OPERON_PROACTIVE_SKILLS);
  const wiki = new SkillWiki();
  wiki.put({
    path: ['skills', 'demo', 'general', 'sample'],
    name: 'sample',
    steps: [{ op: 'read', description: 'read the sample' }],
  });
  const dispatcher = createSkillDispatcher(wiki);
  const steward = createProactiveSkillSteward({
    switch: enabled,
    dispatcher,
    wiki,
    ...(options.now === undefined ? {} : { now: options.now }),
    minScore: 0,
  });
  return { steward, wiki, dispatcher };
}

export interface DemoSkill2SkillsHost {
  readonly tools: Skill2Skills;
  readonly wiki: unknown;
  readonly rewriter: { readonly id: string };
}

/** Wire Skill2Skills over a demo wiki: deterministic by default, model-backed when credentials exist. */
export function createDemoSkill2Skills(options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
} = {}): DemoSkill2SkillsHost {
  const env = options.env ?? {};
  const rewriter = env.OPERON_MODEL_BASE_URL !== undefined
    && env.OPERON_MODEL_API_KEY !== undefined
    && env.OPERON_MODEL !== undefined
    ? createOpenAICompatibleSkillRewriter({
      baseUrl: env.OPERON_MODEL_BASE_URL,
      apiKey: () => env.OPERON_MODEL_API_KEY,
      model: env.OPERON_MODEL,
    })
    : createDeterministicSkillRewriter();
  const wiki = new SkillWiki();
  const tools = createSkill2Skills({ wiki, rewriter, author: 'demo-skill2skills' });
  return { tools, wiki, rewriter };
}

export interface DemoResource2SkillHost {
  readonly tools: Resource2SkillImporter;
  readonly wiki: unknown;
  readonly provider: { readonly id: string };
  readonly registry: unknown;
}

/** Wire Resource2Skill over a demo wiki: deterministic by default, model-backed when credentials exist. */
export function createDemoResource2Skill(options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: (url: string, init: Record<string, unknown>) => Promise<{ status: number; text(): Promise<string> }>;
} = {}): DemoResource2SkillHost {
  const env = options.env ?? {};
  const provider = env.OPERON_MODEL_BASE_URL !== undefined
    && env.OPERON_MODEL_API_KEY !== undefined
    && env.OPERON_MODEL !== undefined
    ? createOpenAICompatibleDistillProvider({
      baseUrl: env.OPERON_MODEL_BASE_URL,
      apiKey: () => env.OPERON_MODEL_API_KEY,
      model: env.OPERON_MODEL,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    })
    : __skills.createDeterministicDistillProvider();
  const registry = __skills.createSkillDistillRegistry([provider]);
  const wiki = new SkillWiki();
  const tools = createResource2SkillImport({
    wiki,
    providerId: provider.id,
    registry,
    author: 'demo-resource2skill',
  });
  return { tools, wiki, provider, registry };
}
