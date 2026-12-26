// Resource2Skill capability-list-to-tasks binding and budgeted plan arm.
//
// Source: https://github.com/microsoft/Resource2Skill (MIT) at pinned commit
// 1d562f932f65a7fe7ecfc40f946ad97b4b4dc866. Every domain publishes
// `domains/<domain>/capabilities.json` (declared verbs and the per-tier verb
// map) and the repository ships one official task prompt per domain in
// `examples/case_prompts.json`. This module joins the capability list to those
// prompts: each tier that declares at least one executable verb becomes one
// task carrying the domain prompt, the allowed verb set and the verbs the tier
// requires, while empty tiers stay recorded as reference-only when the domain
// supports reference-only skills (T1/T2 everywhere in the official library).
// A budgeted chat arm can therefore be scored against the published capability
// grammar instead of a free-form rubric, and a drifted capability file is
// refused before any model call is spent.
//
// Nothing here is imported by a product package.

import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
  digestOf,
  isPlainObject,
  requirePlainObject,
  requireString,
  requireStringArray,
  sha256Hex,
} from './contract.js';
import { buildCompetitorReport } from './report.js';
import type { CompetitorCaseRecord, CompetitorReport } from './report.js';
import { COMPETITOR_DEFAULT_PRICE_CNY_PER_MILLION_TOKENS } from './runner.js';
import {
  RESOURCE2SKILL_DOMAINS,
  RESOURCE2SKILL_TIERS,
  isResource2SkillDomain,
  normalizeResource2SkillCapabilities,
} from './resource2skill.js';
import type {
  Resource2SkillCapabilities,
  Resource2SkillDomain,
  Resource2SkillTier,
} from './resource2skill.js';

export const RESOURCE2SKILL_TASKS_SCHEMA = 'operon.competitor-suites.resource2skill-tasks/v1';
export const RESOURCE2SKILL_ARM_SCHEMA = 'operon.competitor-suites.resource2skill-arm/v1';
export const RESOURCE2SKILL_ARM_SUITE = 'resource2skill-capabilities';

// The HTTP budget error code raised by the shared chat client; duplicated here
// as a literal so benchmark tooling does not import a product package.
const CHAT_BUDGET_ERROR_CODE = 'E_APISKILL_BUDGET';

export const RESOURCE2SKILL_TASKS_SOURCE = Object.freeze({
  repository: 'microsoft/Resource2Skill',
  license: 'MIT',
  commit: '1d562f932f65a7fe7ecfc40f946ad97b4b4dc866',
  casePromptsPath: 'examples/case_prompts.json',
  capabilitiesPath: 'domains/<domain>/capabilities.json',
});

// SHA-256 of every official input at the pinned commit, verified against
// raw.githubusercontent.com on 2026-12-26; the workflow checks the downloads.
export const RESOURCE2SKILL_SOURCE_SHA256 = Object.freeze({
  casePrompts: 'eae69bd7e983f6cf6da694fccda48d86dab88911444a30505f42142e52bf4ca8',
  capabilities: Object.freeze({
    blender: 'f1be49f818d634089b5c8aa2a0df5179a374c2d5194c28327fd7d0c534c49413',
    excel: 'e1c480a73c656ebdee88a0ac67efc40ab15f2578f97b182402f5cda2c27dfe02',
    ppt: '662a68736839fa334c3a54a200ef312b4b1f899772f4337ea670b02da17a8d4e',
    reaper: '8a11984203440d50d499a519c4df12b6f5c74f63f4604a63cc0da258c10b461c',
    web: '975046a4a75302a979a274cc6518fa6cd9f6ac7ebcc347101cb35c4511bf89f0',
  }),
});

export const RESOURCE2SKILL_PLAN_REASONS = Object.freeze([
  'ok',
  'invalid-json',
  'invalid-shape',
  'unknown-verb',
  'missing-verb',
] as const);

export type Resource2SkillPlanReason = (typeof RESOURCE2SKILL_PLAN_REASONS)[number];
export type Resource2SkillOutcomeReason = Resource2SkillPlanReason | 'request-error';

export interface Resource2SkillCapabilityTask {
  readonly taskId: string;
  readonly domain: Resource2SkillDomain;
  readonly tier: Resource2SkillTier;
  readonly prompt: string;
  readonly promptDigest: string;
  readonly notes: string | null;
  readonly allowedVerbs: readonly string[];
  readonly requiredVerbs: readonly string[];
}

export interface Resource2SkillReferenceOnlyTier {
  readonly domain: Resource2SkillDomain;
  readonly tier: Resource2SkillTier;
}

export interface Resource2SkillCapabilityBinding {
  readonly schema: typeof RESOURCE2SKILL_TASKS_SCHEMA;
  readonly repository: string;
  readonly commit: string;
  readonly tasks: readonly Resource2SkillCapabilityTask[];
  readonly referenceOnly: readonly Resource2SkillReferenceOnlyTier[];
  readonly digest: string;
  readonly sourceDigest: string;
}

export interface Resource2SkillPlanStep {
  readonly verb: string;
  readonly purpose: string | null;
}

export interface Resource2SkillPlanVerdict {
  readonly passed: boolean;
  readonly reason: Resource2SkillPlanReason;
  readonly steps: readonly Resource2SkillPlanStep[];
  readonly unknownVerbs: readonly string[];
  readonly missingVerbs: readonly string[];
}

export interface Resource2SkillPlanMessage {
  readonly role: 'system' | 'user';
  readonly content: string;
}

export interface Resource2SkillPlanReply {
  readonly content: unknown;
  readonly usage: { readonly totalTokens: number };
}

export interface Resource2SkillPlanChat {
  chat(messages: readonly Resource2SkillPlanMessage[]): Promise<Resource2SkillPlanReply>;
}

export interface Resource2SkillTaskOutcome {
  readonly taskId: string;
  readonly domain: Resource2SkillDomain;
  readonly tier: Resource2SkillTier;
  readonly passed: boolean;
  readonly reason: Resource2SkillOutcomeReason;
  readonly verbs: readonly string[];
  readonly unknownVerbs: readonly string[];
  readonly missingVerbs: readonly string[];
  readonly stepCount: number;
  readonly tokens: number;
  readonly costCny: number;
  readonly error: string | null;
}

export interface Resource2SkillArmSlice {
  readonly tasks: number;
  readonly attempted: number;
  readonly passed: number;
  readonly passRate: number | null;
}

export interface Resource2SkillCapabilityArmReport {
  readonly schema: typeof RESOURCE2SKILL_ARM_SCHEMA;
  readonly status: 'completed' | 'budget-exhausted';
  readonly tasks: number;
  readonly attempted: number;
  readonly notRun: number;
  readonly budgetError: string | null;
  readonly outcomes: readonly Resource2SkillTaskOutcome[];
  readonly report: CompetitorReport | null;
  readonly byDomain: Readonly<Record<Resource2SkillDomain, Resource2SkillArmSlice>>;
  readonly byTier: Readonly<Record<Resource2SkillTier, Resource2SkillArmSlice>>;
  readonly digest: string;
}

export const RESOURCE2SKILL_PLAN_SYSTEM = Object.freeze(
  'You plan how a software-workspace task is carried out with the capability verbs declared for its domain. '
  + 'Use only verbs from the allowed list and never invent a verb. '
  + 'The plan must cover the capability verbs the requested tier requires. '
  + 'Reply with exactly one JSON object and no other text: '
  + '{"steps":[{"verb":"<allowed verb>","purpose":"<short reason>"}]}.',
);

const EMPTY_STEPS: readonly Resource2SkillPlanStep[] = Object.freeze([]);
const EMPTY_VERBS: readonly string[] = Object.freeze([]);
const FENCED_JSON = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/;
const TASK_ID_PATTERN = /^resource2skill:(blender|excel|ppt|reaper|web):T[1-5]$/;

function inputError(message: string, details: Record<string, unknown> = {}): never {
  throw new CompetitorSuiteError(COMPETITOR_SUITE_ERRORS.INPUT, message, details);
}

/**
 * Join the five official capability lists to the five official case prompts.
 *
 * Every executable tier becomes one frozen task; empty tiers are accepted only
 * when the domain declares `reference_only_supported` and are recorded in
 * `referenceOnly`, so an empty tier on a domain without reference-only support
 * is refused instead of silently dropped.
 */
export function bindResource2SkillCapabilityTasks(raw: unknown): Resource2SkillCapabilityBinding {
  const input = requirePlainObject(raw, 'Resource2Skill capability inputs');
  const casePrompts = requirePlainObject(input.casePrompts, 'casePrompts');
  const capabilitiesRaw = requirePlainObject(input.capabilities, 'capabilities');
  if (Object.keys(casePrompts).length !== RESOURCE2SKILL_DOMAINS.length) {
    inputError('casePrompts must declare exactly the five Resource2Skill domains', {
      keys: Object.keys(casePrompts),
    });
  }
  if (Object.keys(capabilitiesRaw).length !== RESOURCE2SKILL_DOMAINS.length) {
    inputError('capabilities must declare exactly the five Resource2Skill domains', {
      keys: Object.keys(capabilitiesRaw),
    });
  }

  const prompts = {} as Record<Resource2SkillDomain, string>;
  const notes = {} as Record<Resource2SkillDomain, string | null>;
  const capabilities = {} as Record<Resource2SkillDomain, Resource2SkillCapabilities>;
  const capabilityDigests: Record<string, string> = {};
  for (const domain of RESOURCE2SKILL_DOMAINS) {
    prompts[domain] = requireString(casePrompts[domain], `casePrompts.${domain}`);
    const rawCapabilities = requirePlainObject(capabilitiesRaw[domain], `capabilities.${domain}`);
    capabilities[domain] = normalizeResource2SkillCapabilities(domain, rawCapabilities);
    capabilityDigests[domain] = capabilities[domain].digest;
    notes[domain] = rawCapabilities.notes === undefined
      ? null
      : requireString(rawCapabilities.notes, `capabilities.${domain}.notes`);
  }

  const tasks: Resource2SkillCapabilityTask[] = [];
  const referenceOnly: Resource2SkillReferenceOnlyTier[] = [];
  for (const domain of RESOURCE2SKILL_DOMAINS) {
    for (const tier of RESOURCE2SKILL_TIERS) {
      const requiredVerbs = capabilities[domain].tierToVerbs[tier];
      if (requiredVerbs.length === 0) {
        if (!capabilities[domain].referenceOnlySupported) {
          inputError(
            `tier ${tier} of ${domain} has no executable verbs and reference-only is not supported`,
            { domain, tier },
          );
        }
        referenceOnly.push(Object.freeze({ domain, tier }));
        continue;
      }
      tasks.push(Object.freeze({
        taskId: `resource2skill:${domain}:${tier}`,
        domain,
        tier,
        prompt: prompts[domain],
        promptDigest: sha256Hex(prompts[domain]),
        notes: notes[domain],
        allowedVerbs: Object.freeze([...capabilities[domain].verbs]),
        requiredVerbs: Object.freeze([...requiredVerbs]),
      }));
    }
  }

  const sourceDigest = digestOf({
    casePrompts: prompts,
    capabilities: capabilityDigests,
  });
  const digest = digestOf({
    schema: RESOURCE2SKILL_TASKS_SCHEMA,
    commit: RESOURCE2SKILL_TASKS_SOURCE.commit,
    tasks: tasks.map((task) => ({
      taskId: task.taskId,
      promptDigest: task.promptDigest,
      notes: task.notes,
      allowedVerbs: task.allowedVerbs,
      requiredVerbs: task.requiredVerbs,
    })),
    referenceOnly,
  });
  return Object.freeze({
    schema: RESOURCE2SKILL_TASKS_SCHEMA,
    repository: RESOURCE2SKILL_TASKS_SOURCE.repository,
    commit: RESOURCE2SKILL_TASKS_SOURCE.commit,
    tasks: Object.freeze(tasks),
    referenceOnly: Object.freeze(referenceOnly),
    digest,
    sourceDigest,
  });
}

/**
 * Pick the first `limit` bound tasks round-robin across domains (tier order
 * inside a domain), so a small budget still covers every domain before it
 * repeats one.
 */
export function selectResource2SkillTasks(
  tasks: readonly Resource2SkillCapabilityTask[],
  limit: number | null,
): readonly Resource2SkillCapabilityTask[] {
  if (limit === null) return Object.freeze([...tasks]);
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
    inputError('limit must be a positive integer or null', { limit });
  }
  if (limit > tasks.length) {
    inputError(`limit ${limit} exceeds the ${tasks.length} bound capability tasks`, { limit });
  }
  const byDomain = new Map<Resource2SkillDomain, Resource2SkillCapabilityTask[]>();
  for (const domain of RESOURCE2SKILL_DOMAINS) byDomain.set(domain, []);
  for (const task of tasks) byDomain.get(task.domain)!.push(task);
  const selected: Resource2SkillCapabilityTask[] = [];
  let index = 0;
  while (selected.length < limit) {
    for (const domain of RESOURCE2SKILL_DOMAINS) {
      const bucket = byDomain.get(domain)!;
      if (index < bucket.length) {
        selected.push(bucket[index]!);
        if (selected.length === limit) break;
      }
    }
    index += 1;
  }
  return Object.freeze(selected);
}

export function buildResource2SkillPlanMessages(
  task: Resource2SkillCapabilityTask,
): readonly Resource2SkillPlanMessage[] {
  const lines = [`Domain: ${task.domain}`, `Tier: ${task.tier}`];
  if (task.notes !== null) lines.push(`Capability notes: ${task.notes}`);
  lines.push(`Allowed verbs: ${task.allowedVerbs.join(', ')}`);
  lines.push(`Task: ${task.prompt}`);
  return Object.freeze([
    Object.freeze({ role: 'system' as const, content: RESOURCE2SKILL_PLAN_SYSTEM }),
    Object.freeze({ role: 'user' as const, content: lines.join('\n') }),
  ]);
}

function makeVerdict(
  reason: Resource2SkillPlanReason,
  steps: readonly Resource2SkillPlanStep[],
  unknownVerbs: readonly string[],
  missingVerbs: readonly string[],
): Resource2SkillPlanVerdict {
  return Object.freeze({
    passed: reason === 'ok',
    reason,
    steps,
    unknownVerbs,
    missingVerbs,
  });
}

function unfence(text: string): string {
  const match = FENCED_JSON.exec(text);
  return match === null ? text : match[1]!;
}

/**
 * Score one plan reply against a bound task.
 *
 * The reply must be a JSON object with a non-empty `steps` array. Unknown
 * verbs are reported first (an invented verb can never pass), then missing
 * required verbs; extra steps drawn from the allowed list are not penalized.
 */
export function scoreResource2SkillPlan(
  task: Resource2SkillCapabilityTask,
  content: unknown,
): Resource2SkillPlanVerdict {
  if (typeof content !== 'string') {
    return makeVerdict('invalid-json', EMPTY_STEPS, EMPTY_VERBS, EMPTY_VERBS);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfence(content.trim()));
  } catch {
    return makeVerdict('invalid-json', EMPTY_STEPS, EMPTY_VERBS, EMPTY_VERBS);
  }
  const stepsRaw = isPlainObject(parsed) ? parsed.steps : undefined;
  if (!Array.isArray(stepsRaw) || stepsRaw.length === 0) {
    return makeVerdict('invalid-shape', EMPTY_STEPS, EMPTY_VERBS, EMPTY_VERBS);
  }
  const steps: Resource2SkillPlanStep[] = [];
  for (const rawStep of stepsRaw) {
    if (!isPlainObject(rawStep) || typeof rawStep.verb !== 'string' || rawStep.verb.trim() === '') {
      return makeVerdict('invalid-shape', EMPTY_STEPS, EMPTY_VERBS, EMPTY_VERBS);
    }
    if (rawStep.purpose !== undefined && typeof rawStep.purpose !== 'string') {
      return makeVerdict('invalid-shape', EMPTY_STEPS, EMPTY_VERBS, EMPTY_VERBS);
    }
    steps.push(Object.freeze({ verb: rawStep.verb, purpose: rawStep.purpose ?? null }));
  }
  const verbs = steps.map((step) => step.verb);
  const unknownVerbs: string[] = [];
  for (const verb of verbs) {
    if (!task.allowedVerbs.includes(verb) && !unknownVerbs.includes(verb)) unknownVerbs.push(verb);
  }
  const missingVerbs = task.requiredVerbs.filter((verb) => !verbs.includes(verb));
  const reason: Resource2SkillPlanReason = unknownVerbs.length > 0
    ? 'unknown-verb'
    : missingVerbs.length > 0 ? 'missing-verb' : 'ok';
  return makeVerdict(reason, Object.freeze(steps), Object.freeze(unknownVerbs), Object.freeze(missingVerbs));
}

function normalizeArmTask(raw: unknown, index: number): Resource2SkillCapabilityTask {
  if (!isPlainObject(raw)) inputError(`tasks[${index}] must be an object`);
  const taskId = requireString(raw.taskId, `tasks[${index}].taskId`);
  if (!TASK_ID_PATTERN.test(taskId)) {
    inputError(`tasks[${index}].taskId is not a Resource2Skill capability task id`, { taskId });
  }
  const domain = raw.domain;
  if (!isResource2SkillDomain(domain)) {
    inputError(`tasks[${index}].domain must be a Resource2Skill domain`);
  }
  const tier = raw.tier;
  if (typeof tier !== 'string' || !(RESOURCE2SKILL_TIERS as readonly string[]).includes(tier)) {
    inputError(`tasks[${index}].tier must be one of ${RESOURCE2SKILL_TIERS.join(', ')}`);
  }
  const expectedId = `resource2skill:${domain}:${tier}`;
  if (taskId !== expectedId) inputError(`tasks[${index}].taskId must be ${expectedId}`, { taskId });
  const prompt = requireString(raw.prompt, `tasks[${index}].prompt`);
  const promptDigest = requireString(raw.promptDigest, `tasks[${index}].promptDigest`);
  if (sha256Hex(prompt) !== promptDigest) {
    inputError(`tasks[${index}].promptDigest does not match its prompt`);
  }
  const notes = raw.notes === null ? null : requireString(raw.notes, `tasks[${index}].notes`);
  const allowedVerbs = requireStringArray(raw.allowedVerbs, `tasks[${index}].allowedVerbs`);
  if (allowedVerbs.length === 0) inputError(`tasks[${index}].allowedVerbs must not be empty`);
  const requiredVerbs = requireStringArray(raw.requiredVerbs, `tasks[${index}].requiredVerbs`);
  if (requiredVerbs.length === 0) inputError(`tasks[${index}].requiredVerbs must not be empty`);
  for (const verb of requiredVerbs) {
    if (!allowedVerbs.includes(verb)) {
      inputError(`tasks[${index}].requiredVerbs must be drawn from allowedVerbs`, { verb });
    }
  }
  return Object.freeze({
    taskId,
    domain,
    tier: tier as Resource2SkillTier,
    prompt,
    promptDigest,
    notes,
    allowedVerbs: Object.freeze([...allowedVerbs]),
    requiredVerbs: Object.freeze([...requiredVerbs]),
  });
}

function isBudgetError(error: unknown): error is Error {
  return error instanceof Error
    && 'code' in error
    && (error as { code?: unknown }).code === CHAT_BUDGET_ERROR_CODE;
}

function summarizeSlice(
  taskCount: number,
  outcomes: readonly Resource2SkillTaskOutcome[],
): Resource2SkillArmSlice {
  const attempted = outcomes.length;
  const passed = outcomes.filter((outcome) => outcome.passed).length;
  return Object.freeze({
    tasks: taskCount,
    attempted,
    passed,
    passRate: attempted === 0 ? null : passed / attempted,
  });
}

/**
 * Run one budgeted chat arm over bound capability tasks.
 *
 * A budget error stops the arm and leaves unattempted tasks out of the
 * report (counted in `notRun`); any other request error is recorded on that
 * outcome so one transport failure cannot silently drop a task.
 */
export async function runResource2SkillCapabilityArm(
  rawOptions: unknown,
): Promise<Resource2SkillCapabilityArmReport> {
  const options = requirePlainObject(rawOptions, 'Resource2Skill arm options');
  if (!Array.isArray(options.tasks) || options.tasks.length === 0) {
    inputError('tasks must be a non-empty array');
  }
  const tasks = Object.freeze(
    options.tasks.map((entry, index) => normalizeArmTask(entry, index)),
  );
  const chat = options.chat;
  if (!isPlainObject(chat) || typeof chat.chat !== 'function') {
    inputError('chat must expose a chat(messages) function');
  }
  const rawPrice = options.pricePerMillionTokensCny;
  const price = rawPrice === undefined ? COMPETITOR_DEFAULT_PRICE_CNY_PER_MILLION_TOKENS : rawPrice;
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) {
    inputError('pricePerMillionTokensCny must be a non-negative finite number');
  }

  const outcomes: Resource2SkillTaskOutcome[] = [];
  let budgetError: string | null = null;
  for (const task of tasks) {
    const messages = buildResource2SkillPlanMessages(task);
    let verdict: {
      readonly passed: boolean;
      readonly reason: Resource2SkillOutcomeReason;
      readonly steps: readonly Resource2SkillPlanStep[];
      readonly unknownVerbs: readonly string[];
      readonly missingVerbs: readonly string[];
    };
    let tokens = 0;
    let errorMessage: string | null = null;
    try {
      const reply = await (chat as unknown as Resource2SkillPlanChat).chat(messages);
      tokens = reply.usage.totalTokens;
      verdict = scoreResource2SkillPlan(task, reply.content);
    } catch (error) {
      if (isBudgetError(error)) {
        budgetError = error.message;
        break;
      }
      errorMessage = error instanceof Error ? error.message : String(error);
      verdict = {
        passed: false,
        reason: 'request-error',
        steps: EMPTY_STEPS,
        unknownVerbs: EMPTY_VERBS,
        missingVerbs: EMPTY_VERBS,
      };
    }
    outcomes.push(Object.freeze({
      taskId: task.taskId,
      domain: task.domain,
      tier: task.tier,
      passed: verdict.passed,
      reason: verdict.reason,
      verbs: Object.freeze(verdict.steps.map((step) => step.verb)),
      unknownVerbs: verdict.unknownVerbs,
      missingVerbs: verdict.missingVerbs,
      stepCount: verdict.steps.length,
      tokens,
      costCny: (tokens * price) / 1_000_000,
      error: errorMessage,
    }));
  }

  const attempted = outcomes.length;
  const records: CompetitorCaseRecord[] = outcomes.map((outcome) => ({
    suite: RESOURCE2SKILL_ARM_SUITE,
    taskId: outcome.taskId,
    passed: outcome.passed,
    score: outcome.passed ? 1 : 0,
    tokens: outcome.tokens,
    costCny: outcome.costCny,
  }));
  const report = attempted === 0 ? null : buildCompetitorReport(records);
  const byDomain = {} as Record<Resource2SkillDomain, Resource2SkillArmSlice>;
  for (const domain of RESOURCE2SKILL_DOMAINS) {
    byDomain[domain] = summarizeSlice(
      tasks.filter((task) => task.domain === domain).length,
      outcomes.filter((outcome) => outcome.domain === domain),
    );
  }
  const byTier = {} as Record<Resource2SkillTier, Resource2SkillArmSlice>;
  for (const tier of RESOURCE2SKILL_TIERS) {
    byTier[tier] = summarizeSlice(
      tasks.filter((task) => task.tier === tier).length,
      outcomes.filter((outcome) => outcome.tier === tier),
    );
  }
  const digest = digestOf({
    schema: RESOURCE2SKILL_ARM_SCHEMA,
    outcomes: outcomes.map((outcome) => ({
      taskId: outcome.taskId,
      passed: outcome.passed,
      reason: outcome.reason,
      tokens: outcome.tokens,
    })),
  });
  return Object.freeze({
    schema: RESOURCE2SKILL_ARM_SCHEMA,
    status: budgetError === null ? 'completed' : 'budget-exhausted',
    tasks: tasks.length,
    attempted,
    notRun: tasks.length - attempted,
    budgetError,
    outcomes: Object.freeze(outcomes),
    report,
    byDomain: Object.freeze(byDomain),
    byTier: Object.freeze(byTier),
    digest,
  });
}
