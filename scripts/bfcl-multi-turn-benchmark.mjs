#!/usr/bin/env node
// BFCL v4 multi-turn benchmark arm.
//
// Reads the pinned official BFCL v4 multi-turn JSONL files from `--dataset
// <dir>` (raw files at the root, possible answers under `possible_answer/`,
// tool documents under `multi_turn_func_doc/`), resolves each entry's tools
// exactly like upstream `populate_test_cases_with_predefined_functions`
// (holdout tools from `missed_function` are withheld until their turn), drives
// the provider-agnostic tool-call client with explicit request/token budgets,
// scores every episode with the official parity multi-turn checker and writes
// a JSON report. The API key is read from `DEEPSEEK_API_KEY`, passed only to
// the client, and never printed or written into the report.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const pkg = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'skills', 'index.js')).href);
const bfcl = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'bfcl', 'dist', 'index.js')).href);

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

const datasetRoot = option('--dataset', process.env.BFCL_ROOT ?? '/tmp/bfcl-multi-turn-data');
const outFile = option('--out', null);
const limit = positiveInt('--limit', option('--limit', process.env.BFCL_LIMIT ?? '10'));
const rawCategories = option('--categories', process.env.BFCL_CATEGORIES ?? bfcl.BFCL_MULTI_TURN_CATEGORIES.join(','));
const categories = rawCategories.split(',').map((name) => name.trim()).filter((name) => name !== '');
if (categories.length === 0) throw new Error('--categories needs at least one BFCL multi-turn category');
for (const category of categories) {
  if (!Object.prototype.hasOwnProperty.call(bfcl.BFCL_MULTI_TURN_DATASET_FILES, category)) {
    throw new Error(`unknown BFCL multi-turn category ${category}`);
  }
}
const uniqueCategories = [...new Set(categories)];
const dataset = bfcl.loadBfclMultiTurnDataset(datasetRoot);
const items = dataset.items;
const loaded = dataset.counts;
const docCounts = dataset.functionDocs;

const model = option('--model', process.env.OPERON_LLM_MODEL ?? 'deepseek-chat').trim();
const baseUrl = option('--base-url', process.env.OPERON_LLM_BASE_URL ?? 'https://api.deepseek.com/v1').trim();
const timeoutMs = positiveInt('timeoutMs', option('--timeout-ms', process.env.OPERON_LLM_TIMEOUT_MS ?? '45000'));
const maxTokens = positiveInt('maxTokens', option('--max-tokens', process.env.OPERON_LLM_MAX_TOKENS_PER_CALL ?? '512'));
const temperature = Number(option('--temperature', process.env.OPERON_LLM_TEMPERATURE ?? '0'));
if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
  console.error('--temperature must be a number in [0, 2]');
  process.exit(2);
}
const maxRequests = positiveInt('maxRequests', option('--max-requests', process.env.OPERON_LLM_MAX_REQUESTS ?? '160'));
const maxTotalTokens = positiveInt('maxTotalTokens', option('--max-total-tokens', process.env.OPERON_LLM_MAX_TOTAL_TOKENS ?? '800000'));
const rawSystemPrompt = option('--system-prompt', process.env.OPERON_BFCL_SYSTEM_PROMPT ?? '');
const systemPrompt = bfcl.resolveBfclMultiTurnSystemPrompt(rawSystemPrompt);
const rawToolChoice = option('--tool-choice', process.env.OPERON_BFCL_TOOL_CHOICE ?? '').trim();
if (rawToolChoice !== '' && !['auto', 'none', 'required'].includes(rawToolChoice)) {
  console.error('--tool-choice must be auto, none or required');
  process.exit(2);
}
const toolChoice = rawToolChoice === '' ? null : rawToolChoice;
const rawCompletionGuard = option('--completion-guard', process.env.OPERON_BFCL_COMPLETION_GUARD ?? 'off').trim() || 'off';
if (!bfcl.BFCL_MULTI_TURN_COMPLETION_GUARD_MODES.includes(rawCompletionGuard)) {
  console.error(`--completion-guard must be one of ${bfcl.BFCL_MULTI_TURN_COMPLETION_GUARD_MODES.join(', ')}`);
  process.exit(2);
}
const completionGuard = rawCompletionGuard;
const rawToolTurnGuard = option('--tool-turn-guard', process.env.OPERON_BFCL_TOOL_TURN_GUARD ?? 'off').trim() || 'off';
if (!bfcl.BFCL_MULTI_TURN_TOOL_TURN_GUARD_MODES.includes(rawToolTurnGuard)) {
  console.error(`--tool-turn-guard must be one of ${bfcl.BFCL_MULTI_TURN_TOOL_TURN_GUARD_MODES.join(', ')}`);
  process.exit(2);
}
const toolTurnGuard = rawToolTurnGuard;
const rawToolFidelity = option('--tool-fidelity', process.env.OPERON_BFCL_TOOL_FIDELITY ?? 'off').trim() || 'off';
if (!bfcl.BFCL_MULTI_TURN_TOOL_FIDELITY_MODES.includes(rawToolFidelity)) {
  console.error(`--tool-fidelity must be one of ${bfcl.BFCL_MULTI_TURN_TOOL_FIDELITY_MODES.join(', ')}`);
  process.exit(2);
}
const toolFidelity = rawToolFidelity;
const rawToolClaims = option('--tool-claims', process.env.OPERON_BFCL_TOOL_CLAIMS ?? 'off').trim() || 'off';
if (!bfcl.BFCL_MULTI_TURN_TOOL_CLAIMS_MODES.includes(rawToolClaims)) {
  console.error(`--tool-claims must be one of ${bfcl.BFCL_MULTI_TURN_TOOL_CLAIMS_MODES.join(', ')}`);
  process.exit(2);
}
const toolClaims = rawToolClaims;
const rawPreconditionRecovery = option('--precondition-recovery', process.env.OPERON_BFCL_PRECONDITION_RECOVERY ?? 'off').trim() || 'off';
if (!bfcl.BFCL_PRECONDITION_RECOVERY_MODES.includes(rawPreconditionRecovery)) {
  console.error(`--precondition-recovery must be one of ${bfcl.BFCL_PRECONDITION_RECOVERY_MODES.join(', ')}`);
  process.exit(2);
}
const preconditionRecovery = rawPreconditionRecovery;
const rawToolChoicePolicy = option('--tool-choice-policy', process.env.OPERON_BFCL_TOOL_CHOICE_POLICY ?? 'off').trim() || 'off';
if (!bfcl.BFCL_MULTI_TURN_TOOL_CHOICE_POLICIES.includes(rawToolChoicePolicy)) {
  console.error(`--tool-choice-policy must be one of ${bfcl.BFCL_MULTI_TURN_TOOL_CHOICE_POLICIES.join(', ')}`);
  process.exit(2);
}
const toolChoicePolicy = rawToolChoicePolicy;
const rawAbstainTool = option('--abstain-tool', process.env.OPERON_BFCL_ABSTAIN_TOOL ?? 'false').trim() || 'false';
if (rawAbstainTool !== 'true' && rawAbstainTool !== 'false') {
  console.error('--abstain-tool must be true or false');
  process.exit(2);
}
const abstainTool = rawAbstainTool === 'true';
const systemPromptHash = systemPrompt === null
  ? null : createHash('sha256').update(systemPrompt).digest('hex');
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

const config = {
  dataset: datasetRoot,
  categories: uniqueCategories,
  limitPerCategory: limit,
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
  completionGuard,
  toolTurnGuard,
  toolFidelity,
  toolClaims,
  toolChoicePolicy,
  abstainTool,
  preconditionRecovery,
  counts: loaded,
  functionDocs: docCounts,
};

let report;
if (apiKey.trim() === '') {
  report = {
    schema: 'operon.benchmark.bfcl-multi-turn/v1',
    status: 'not-run',
    reason: 'DEEPSEEK_API_KEY is not set',
    config,
    arm: null,
  };
} else {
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
  const arm = await bfcl.runBfclMultiTurnArm({
    client,
    items,
    categories: uniqueCategories,
    limitPerCategory: limit,
    systemPrompt,
    toolChoice,
    completionGuard,
    toolTurnGuard,
    toolFidelity,
    toolClaims,
    toolChoicePolicy,
    abstainTool,
    preconditionRecovery,
  });
  report = { schema: 'operon.benchmark.bfcl-multi-turn/v1', status: 'completed', config, arm };
}

const serialized = `${JSON.stringify(report, bfcl.bfclReportReplacer, 2)}\n`;
if (apiKey.trim() !== '' && serialized.includes(apiKey.trim())) {
  throw new Error('refusing to write report: API key appeared in serialized output');
}
if (outFile !== null) fs.writeFileSync(outFile, serialized);
process.stdout.write(serialized);
