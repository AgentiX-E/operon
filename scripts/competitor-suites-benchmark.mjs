#!/usr/bin/env node
// Competitor official-suite benchmark arm.
//
// Binds the pinned SkillLens `bfcl` official test pool (`data/test_pool/bfcl/
// testset_v1.json`: 300 BFCL multi-turn ids) to the pinned official BFCL v4
// multi-turn payloads (`--dataset <dir>`, same layout as the bfcl-multi-turn
// workflow), runs the selected ids through the shared BFCL multi-turn arm with
// the provider-agnostic tool-call client and explicit request/token budgets,
// and writes one JSON report carrying the pool digest, the selected ids, the
// arm report, per-task case records and the competitor report shell summary.
// The API key is read from `DEEPSEEK_API_KEY`, passed only to the client and
// never printed or written into the report.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const pkg = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'skills', 'index.js')).href);
const bfcl = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'bfcl', 'dist', 'index.js')).href);
const suites = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'competitor-suites', 'dist', 'index.js')).href);

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

function positiveInt(name, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    console.error(`${name} must be a positive integer`);
    process.exit(2);
  }
  return value;
}

const suite = option('--suite', process.env.OPERON_COMPETITOR_SUITE ?? 'skilllens-bfcl').trim();
if (!suites.COMPETITOR_EXECUTABLE_SUITES.includes(suite)) {
  console.error(`--suite must be one of ${suites.COMPETITOR_EXECUTABLE_SUITES.join(', ')}`);
  process.exit(2);
}
const poolFile = option('--pool', process.env.COMPETITOR_POOL ?? null);
if (poolFile === null || poolFile === '') {
  console.error('--pool must name the official SkillLens bfcl testset_v1.json file');
  process.exit(2);
}
const datasetRoot = option('--dataset', process.env.BFCL_ROOT ?? '/tmp/bfcl-multi-turn');
const outFile = option('--out', null);
const rawLimit = option('--limit', process.env.COMPETITOR_LIMIT ?? '30').trim();
const limit = rawLimit === 'all' ? null : positiveInt('--limit', rawLimit);
const pricePerMillionTokensCny = Number(option(
  '--price-per-million-tokens',
  process.env.OPERON_COMPETITOR_PRICE_CNY_PER_M ?? String(suites.COMPETITOR_DEFAULT_PRICE_CNY_PER_MILLION_TOKENS),
));
if (!Number.isFinite(pricePerMillionTokensCny) || pricePerMillionTokensCny < 0) {
  console.error('--price-per-million-tokens must be a non-negative number');
  process.exit(2);
}
const model = option('--model', process.env.OPERON_LLM_MODEL ?? 'deepseek-chat').trim();
const baseUrl = option('--base-url', process.env.OPERON_LLM_BASE_URL ?? 'https://api.deepseek.com/v1').trim();
const timeoutMs = positiveInt('timeoutMs', option('--timeout-ms', process.env.OPERON_LLM_TIMEOUT_MS ?? '45000'));
const maxTokens = positiveInt('maxTokens', option('--max-tokens', process.env.OPERON_LLM_MAX_TOKENS_PER_CALL ?? '512'));
const temperature = Number(option('--temperature', process.env.OPERON_LLM_TEMPERATURE ?? '0'));
if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
  console.error('--temperature must be a number in [0, 2]');
  process.exit(2);
}
const maxRequests = positiveInt('maxRequests', option('--max-requests', process.env.OPERON_LLM_MAX_REQUESTS ?? '900'));
const maxTotalTokens = positiveInt('maxTotalTokens', option('--max-total-tokens', process.env.OPERON_LLM_MAX_TOTAL_TOKENS ?? '5000000'));
const baseSystemPrompt = suites.resolveCompetitorSystemPrompt(
  option('--system-prompt', process.env.OPERON_BFCL_SYSTEM_PROMPT ?? ''),
);
let skillExtractor;
let extractorModel;
let skillExperience;
let skillExperienceReport;
try {
  skillExtractor = suites.normalizeSkillLensStageExtractor(
    option('--skill-extractor', process.env.OPERON_SKILL_EXTRACTOR ?? 'none'),
  );
  extractorModel = suites.normalizeSkillLensExtractorModel(
    option('--skill-extractor-model', process.env.OPERON_SKILL_EXTRACTOR_MODEL ?? ''),
  );
  skillExperience = suites.normalizeSkillLensStageExperience(
    option('--skill-experience', process.env.OPERON_SKILL_EXPERIENCE ?? 'brief'),
  );
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
skillExperienceReport = option(
  '--skill-experience-report', process.env.OPERON_SKILL_EXPERIENCE_REPORT ?? '',
).trim();
if (skillExtractor === null && (extractorModel !== null || skillExperience !== 'brief' || skillExperienceReport !== '')) {
  console.error('--skill-extractor-model and --skill-experience require --skill-extractor');
  process.exit(2);
}
if (skillExperience === 'rollout-summary' && skillExperienceReport === '') {
  console.error('--skill-experience rollout-summary needs --skill-experience-report <baseline report json>');
  process.exit(2);
}
if (skillExperience === 'brief' && skillExperienceReport !== '') {
  console.error('--skill-experience-report only applies to --skill-experience rollout-summary');
  process.exit(2);
}
let systemPrompt = baseSystemPrompt;
let skillStage = null;
const rawToolChoice = option('--tool-choice', process.env.OPERON_BFCL_TOOL_CHOICE ?? '').trim();
if (rawToolChoice !== '' && !['auto', 'none', 'required'].includes(rawToolChoice)) {
  console.error('--tool-choice must be auto, none or required');
  process.exit(2);
}
const toolChoice = rawToolChoice === '' ? null : rawToolChoice;
const holdoutPrompt = option('--holdout-prompt', process.env.OPERON_BFCL_HOLDOUT_PROMPT ?? 'upstream').trim();
if (!['upstream', 'describe'].includes(holdoutPrompt)) {
  console.error('--holdout-prompt must be upstream or describe');
  process.exit(2);
}
const completionGuard = option('--completion-guard', process.env.OPERON_BFCL_COMPLETION_GUARD ?? 'off').trim();
if (!['off', 'nudge'].includes(completionGuard)) {
  console.error('--completion-guard must be off or nudge');
  process.exit(2);
}

function retryOption(name, raw, fallback, minimum) {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) {
    console.error(`${name} must be an integer >= ${minimum}`);
    process.exit(2);
  }
  return value;
}

const maxRetries = retryOption('maxRetries', process.env.OPERON_LLM_MAX_RETRIES, 4, 0);
const baseDelayMs = retryOption('baseDelayMs', process.env.OPERON_LLM_BASE_DELAY_MS, 250, 0);
const maxDelayMs = retryOption('maxDelayMs', process.env.OPERON_LLM_MAX_DELAY_MS, 8000, 1);
const apiKey = process.env.DEEPSEEK_API_KEY ?? '';

const poolRaw = fs.readFileSync(poolFile, 'utf8');
const pool = JSON.parse(poolRaw);
const poolSha256 = createHash('sha256').update(poolRaw).digest('hex');
const dataset = bfcl.loadBfclMultiTurnDataset(datasetRoot);

const buildConfig = () => {
  const systemPromptHash = systemPrompt === null
    ? null : createHash('sha256').update(systemPrompt).digest('hex');
  return {
    suite,
    pool: poolFile,
    poolSha256,
    dataset: datasetRoot,
    limit,
    pricePerMillionTokensCny,
    model,
    baseUrl,
    timeoutMs,
    maxTokensPerCall: maxTokens,
    temperature,
    maxRequests,
    maxTotalTokens,
    maxRetries,
    baseDelayMs,
    maxDelayMs,
    systemPrompt,
    systemPromptHash,
    toolChoice,
    holdoutPrompt,
    completionGuard,
    skillExtractor: skillExtractor ?? 'none',
    skillExtractorModel: extractorModel,
    skillExperience,
    skillStage,
    counts: dataset.counts,
    functionDocs: dataset.functionDocs,
  };
};

let report;
if (apiKey.trim() === '') {
  report = {
    schema: 'operon.benchmark.competitor-suites/v1',
    status: 'not-run',
    reason: 'DEEPSEEK_API_KEY is not set',
    config: buildConfig(),
    result: null,
  };
} else {
  if (skillExtractor !== null) {
    // One extraction call under its own tiny budget: the extractor reads the
    // public domain brief (plus an optional rollout summary of the target's
    // own outcomes) and returns the skill text that is appended to the
    // baseline system prompt for every arm request. The extractor model is
    // decoupled from the target model when `--skill-extractor-model` is set.
    let experience = { mode: skillExperience };
    let experienceDigest = null;
    if (skillExperience === 'rollout-summary') {
      const summary = suites.buildSkillLensRolloutSummary(
        JSON.parse(fs.readFileSync(skillExperienceReport, 'utf8')),
      );
      experience = { mode: skillExperience, summary: summary.text };
      experienceDigest = summary.digest;
    }
    const extractionMessages = suites.buildSkillLensExtractionMessages(skillExtractor, experience);
    const extractorChat = pkg.createChatClient({
      provider: 'deepseek',
      model: extractorModel ?? model,
      baseUrl,
      apiKey,
      timeoutMs,
      maxTokens: 1024,
      temperature: 0,
      responseFormat: false,
      maxRequests: 4,
      maxTotalTokens: 60000,
      maxRetries,
      baseDelayMs,
      maxDelayMs,
    });
    const reply = await extractorChat.chat(
      extractionMessages.map((message) => ({ role: message.role, content: message.content })),
      { maxTokens: 1024, temperature: 0, responseFormat: false },
    );
    const skill = suites.normalizeExtractedSkill(reply.content);
    systemPrompt = suites.composeSkillSystemPrompt(baseSystemPrompt, skill.text);
    const stats = extractorChat.stats();
    skillStage = {
      schema: suites.SKILLLENS_STAGE_SCHEMA,
      extractor: skillExtractor,
      extractorModel: extractorModel ?? model,
      extractorModelDecoupled: extractorModel !== null,
      experience: skillExperience,
      experienceDigest,
      extractionDigest: suites.skillLensExtractionDigest(skillExtractor, experience),
      skill: skill.text,
      skillChars: skill.chars,
      skillDigest: skill.digest,
      extractionRequests: stats.requests,
      extractionTokens: stats.totalTokens,
    };
  }
  const config = buildConfig();
  const client = pkg.createToolCallClient({
    provider: 'deepseek',
    model,
    baseUrl,
    apiKey,
    timeoutMs,
    maxTokens,
    temperature,
    maxRequests,
    maxTotalTokens,
    maxRetries,
    baseDelayMs,
    maxDelayMs,
    ...(toolChoice === null ? {} : { toolChoice }),
  });
  const result = await suites.runCompetitorSuiteArm({
    suite,
    pool,
    items: dataset.items,
    client,
    ...(limit === null ? {} : { limit }),
    pricePerMillionTokensCny,
    systemPrompt,
    toolChoice,
    holdoutPrompt,
    completionGuard,
  });
  report = { schema: 'operon.benchmark.competitor-suites/v1', status: 'completed', config, result };
}

const serialized = `${JSON.stringify(report, bfcl.bfclReportReplacer, 2)}\n`;
if (apiKey.trim() !== '' && serialized.includes(apiKey.trim())) {
  throw new Error('refusing to write report: API key appeared in serialized output');
}
if (outFile !== null) fs.writeFileSync(outFile, serialized);
process.stdout.write(serialized);
