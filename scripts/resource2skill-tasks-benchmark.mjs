#!/usr/bin/env node
// Resource2Skill capability-list-to-tasks benchmark arm.
//
// Reads the official Resource2Skill inputs at the pinned commit
// (`examples/case_prompts.json` plus one `domains/<domain>/capabilities.json`
// per domain), refuses any SHA-256 drift against the pinned hashes, binds one
// capability task per executable tier, selects them round-robin across domains
// and runs one budgeted chat plan per task. A plan passes when its JSON step
// list covers the tier's required verbs and draws every verb from the
// domain's allowed list. The API key is read from `DEEPSEEK_API_KEY`, passed
// only to the client and never printed or written into the report.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const pkg = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'skills', 'index.js')).href);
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

function retryOption(name, raw, fallback, minimum) {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) {
    console.error(`${name} must be an integer >= ${minimum}`);
    process.exit(2);
  }
  return value;
}

const casePromptsFile = option('--case-prompts', process.env.RESOURCE2SKILL_CASE_PROMPTS ?? '').trim();
if (casePromptsFile === '') {
  console.error('--case-prompts must name the official examples/case_prompts.json file');
  process.exit(2);
}
const capabilitiesRoot = option('--capabilities-root', process.env.RESOURCE2SKILL_CAPABILITIES_ROOT ?? '').trim();
if (capabilitiesRoot === '') {
  console.error('--capabilities-root must name the directory holding <domain>/capabilities.json');
  process.exit(2);
}
const outFile = option('--out', null);
const rawLimit = option('--limit', process.env.RESOURCE2SKILL_LIMIT ?? 'all').trim();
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
const maxRequests = positiveInt('maxRequests', option('--max-requests', process.env.OPERON_LLM_MAX_REQUESTS ?? '60'));
const maxTotalTokens = positiveInt('maxTotalTokens', option('--max-total-tokens', process.env.OPERON_LLM_MAX_TOTAL_TOKENS ?? '200000'));
const maxRetries = retryOption('maxRetries', process.env.OPERON_LLM_MAX_RETRIES, 4, 0);
const baseDelayMs = retryOption('baseDelayMs', process.env.OPERON_LLM_BASE_DELAY_MS, 250, 0);
const maxDelayMs = retryOption('maxDelayMs', process.env.OPERON_LLM_MAX_DELAY_MS, 8000, 1);
const apiKey = process.env.DEEPSEEK_API_KEY ?? '';

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

const casePromptsRaw = fs.readFileSync(casePromptsFile, 'utf8');
const casePromptsSha256 = sha256(casePromptsRaw);
if (casePromptsSha256 !== suites.RESOURCE2SKILL_SOURCE_SHA256.casePrompts) {
  console.error(`case_prompts.json drifted from the pinned sha256: got ${casePromptsSha256}`);
  process.exit(2);
}
const capabilities = {};
const capabilitiesSha256 = {};
for (const domain of suites.RESOURCE2SKILL_DOMAINS) {
  const raw = fs.readFileSync(path.join(capabilitiesRoot, domain, 'capabilities.json'), 'utf8');
  const actual = sha256(raw);
  if (actual !== suites.RESOURCE2SKILL_SOURCE_SHA256.capabilities[domain]) {
    console.error(`capabilities.json for ${domain} drifted from the pinned sha256: got ${actual}`);
    process.exit(2);
  }
  capabilitiesSha256[domain] = actual;
  capabilities[domain] = JSON.parse(raw);
}
const binding = suites.bindResource2SkillCapabilityTasks({
  casePrompts: JSON.parse(casePromptsRaw),
  capabilities,
});
const tasks = suites.selectResource2SkillTasks(binding.tasks, limit);

const config = {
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
  pricePerMillionTokensCny,
  limit,
  source: suites.RESOURCE2SKILL_TASKS_SOURCE,
  casePromptsSha256,
  capabilitiesSha256,
  bindingDigest: binding.digest,
  sourceDigest: binding.sourceDigest,
  boundTasks: binding.tasks.length,
  referenceOnly: binding.referenceOnly.length,
  selectedTasks: tasks.length,
  selectedTaskIds: tasks.map((task) => task.taskId),
  planSystemPromptSha256: sha256(suites.RESOURCE2SKILL_PLAN_SYSTEM),
};

let report;
if (apiKey.trim() === '') {
  report = {
    schema: 'operon.benchmark.resource2skill-tasks/v1',
    status: 'not-run',
    reason: 'DEEPSEEK_API_KEY is not set',
    config,
    result: null,
  };
} else {
  const chat = pkg.createChatClient({
    provider: 'deepseek',
    model,
    baseUrl,
    apiKey,
    timeoutMs,
    maxTokens,
    temperature,
    responseFormat: false,
    maxRequests,
    maxTotalTokens,
    maxRetries,
    baseDelayMs,
    maxDelayMs,
  });
  const result = await suites.runResource2SkillCapabilityArm({ tasks, chat, pricePerMillionTokensCny });
  report = {
    schema: 'operon.benchmark.resource2skill-tasks/v1',
    status: 'completed',
    config,
    result,
  };
}

const serialized = `${JSON.stringify(report, null, 2)}\n`;
if (apiKey.trim() !== '' && serialized.includes(apiKey.trim())) {
  throw new Error('refusing to write report: API key appeared in serialized output');
}
if (outFile !== null) fs.writeFileSync(outFile, serialized);
process.stdout.write(serialized);
