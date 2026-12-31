#!/usr/bin/env node
// BFCL v4 single-turn benchmark arm.
//
// Reads the pinned official BFCL v4 JSONL files from `--dataset <dir>` (raw
// files at the root, possible answers under `possible_answer/`), builds the
// deterministic item set for `--categories` with `--limit <n>` items per
// category, drives the provider-agnostic tool-call client with explicit
// request/token budgets, scores every reply with the official parity evaluator
// and writes a JSON report. The API key is read from `DEEPSEEK_API_KEY`, passed
// only to the client, and never printed or written into the report.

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

const DATASET = {
  simple_python: { file: 'BFCL_v4_simple_python.json', answers: 'possible_answer/BFCL_v4_simple_python.json', count: 400 },
  simple_java: { file: 'BFCL_v4_simple_java.json', answers: 'possible_answer/BFCL_v4_simple_java.json', count: 100 },
  simple_javascript: { file: 'BFCL_v4_simple_javascript.json', answers: 'possible_answer/BFCL_v4_simple_javascript.json', count: 50 },
  multiple: { file: 'BFCL_v4_multiple.json', answers: 'possible_answer/BFCL_v4_multiple.json', count: 200 },
  parallel: { file: 'BFCL_v4_parallel.json', answers: 'possible_answer/BFCL_v4_parallel.json', count: 200 },
  parallel_multiple: { file: 'BFCL_v4_parallel_multiple.json', answers: 'possible_answer/BFCL_v4_parallel_multiple.json', count: 200 },
  irrelevance: { file: 'BFCL_v4_irrelevance.json', count: 240 },
  live_simple: { file: 'BFCL_v4_live_simple.json', answers: 'possible_answer/BFCL_v4_live_simple.json', count: 258 },
  live_multiple: { file: 'BFCL_v4_live_multiple.json', answers: 'possible_answer/BFCL_v4_live_multiple.json', count: 1053 },
  live_parallel: { file: 'BFCL_v4_live_parallel.json', answers: 'possible_answer/BFCL_v4_live_parallel.json', count: 16 },
  live_parallel_multiple: { file: 'BFCL_v4_live_parallel_multiple.json', answers: 'possible_answer/BFCL_v4_live_parallel_multiple.json', count: 24 },
  live_relevance: { file: 'BFCL_v4_live_relevance.json', count: 16 },
  live_irrelevance: { file: 'BFCL_v4_live_irrelevance.json', count: 884 },
};

function positiveInt(name, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    console.error(`${name} must be a positive integer`);
    process.exit(2);
  }
  return value;
}

function readJsonLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
}

const datasetRoot = option('--dataset', process.env.BFCL_ROOT ?? '/tmp/bfcl-data');
const outFile = option('--out', null);
const limit = positiveInt('--limit', option('--limit', process.env.BFCL_LIMIT ?? '10'));
const rawCategories = option('--categories', process.env.BFCL_CATEGORIES ?? Object.keys(DATASET).join(','));
const categories = rawCategories.split(',').map((name) => name.trim()).filter((name) => name !== '');
if (categories.length === 0) throw new Error('--categories needs at least one BFCL category');
for (const category of categories) {
  if (!DATASET[category]) throw new Error(`unknown BFCL category ${category}`);
}
const uniqueCategories = [...new Set(categories)];

function loadCategory(category) {
  const spec = DATASET[category];
  const rows = readJsonLines(path.join(datasetRoot, spec.file));
  if (rows.length !== spec.count) {
    throw new Error(`${category}: expected ${spec.count} rows, got ${rows.length}`);
  }
  const answers = new Map();
  if (spec.answers !== undefined) {
    const answerRows = readJsonLines(path.join(datasetRoot, spec.answers));
    if (answerRows.length !== spec.count) {
      throw new Error(`${category}: expected ${spec.count} answers, got ${answerRows.length}`);
    }
    for (const row of answerRows) answers.set(row.id, row.ground_truth);
  }
  const items = rows.map((row) => {
    const question = row.question;
    if (!Array.isArray(question) || question.length === 0 || !Array.isArray(question[0])) {
      throw new Error(`${category}:${row.id}: question has no turn list`);
    }
    const item = {
      id: row.id,
      category,
      messages: question[0],
      functions: row.function,
    };
    if (spec.answers !== undefined) item.groundTruth = answers.get(row.id);
    return item;
  });
  return { count: rows.length, items };
}

const loaded = {};
let items = [];
for (const category of uniqueCategories) {
  const entry = loadCategory(category);
  loaded[category] = entry.count;
  items.push(...entry.items);
}

// Optional non-scoring format-sensitivity slice: the official JSON file maps
// each single-turn category to the item ids evaluated under both protocols.
const formatSensitivityPath = option('--format-sensitivity', process.env.OPERON_BFCL_FORMAT_SENSITIVITY ?? '').trim();
let formatSensitivity = null;
if (formatSensitivityPath !== '') {
  const raw = JSON.parse(fs.readFileSync(formatSensitivityPath, 'utf8'));
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('--format-sensitivity must name a JSON object of category id lists');
  }
  const lists = new Map();
  for (const [category, ids] of Object.entries(raw)) {
    if (!DATASET[category]) throw new Error(`format-sensitivity names unknown category ${category}`);
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
      throw new Error(`format-sensitivity category ${category} must be an array of item ids`);
    }
    lists.set(category, new Set(ids));
  }
  const before = items.length;
  items = items.filter((entry) => lists.get(entry.category)?.has(entry.id) === true);
  formatSensitivity = { file: path.basename(formatSensitivityPath), selected: items.length, available: before };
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
const maxRequests = positiveInt('maxRequests', option('--max-requests', process.env.OPERON_LLM_MAX_REQUESTS ?? '120'));
const maxTotalTokens = positiveInt('maxTotalTokens', option('--max-total-tokens', process.env.OPERON_LLM_MAX_TOTAL_TOKENS ?? '500000'));
const rawSystemPrompt = option('--system-prompt', process.env.OPERON_BFCL_SYSTEM_PROMPT ?? '');
const systemPrompt = rawSystemPrompt === '@tool_discipline'
  ? bfcl.BFCL_TOOL_DISCIPLINE_PROMPT
  : rawSystemPrompt === '@value_fidelity'
    ? bfcl.BFCL_VALUE_FIDELITY_PROMPT
    : rawSystemPrompt === '@tool_commitment'
      ? bfcl.BFCL_TOOL_COMMITMENT_PROMPT
      : rawSystemPrompt.trim() === '' ? null : rawSystemPrompt;
const rawToolChoice = option('--tool-choice', process.env.OPERON_BFCL_TOOL_CHOICE ?? '').trim();
if (rawToolChoice !== '' && !['auto', 'none', 'required'].includes(rawToolChoice)) {
  console.error('--tool-choice must be auto, none or required');
  process.exit(2);
}
const toolChoice = rawToolChoice === '' ? null : rawToolChoice;
const rawSchemaRepair = option('--schema-repair', process.env.OPERON_BFCL_SCHEMA_REPAIR ?? '0').trim().toLowerCase();
if (!['0', '1', 'true', 'false'].includes(rawSchemaRepair)) {
  console.error('--schema-repair must be one of 0, 1, true, false');
  process.exit(2);
}
const schemaRepair = rawSchemaRepair === '1' || rawSchemaRepair === 'true';
const rawAbstentionReview = option('--abstention-review', process.env.OPERON_BFCL_ABSTENTION_REVIEW ?? '0').trim().toLowerCase();
if (!['0', '1', 'true', 'false'].includes(rawAbstentionReview)) {
  console.error('--abstention-review must be one of 0, 1, true, false');
  process.exit(2);
}
const abstentionReview = rawAbstentionReview === '1' || rawAbstentionReview === 'true';
const rawLiteralArgs = option('--literal-args', process.env.OPERON_BFCL_LITERAL_ARGS ?? 'off').trim().toLowerCase();
if (!['off', 'string'].includes(rawLiteralArgs)) {
  console.error('--literal-args must be off or string');
  process.exit(2);
}
const literalArgs = rawLiteralArgs;
const rawProtocol = option('--protocol', process.env.OPERON_BFCL_PROTOCOL ?? 'tool_calls').trim();
if (!['tool_calls', 'prompt_json', 'both'].includes(rawProtocol)) {
  console.error('--protocol must be tool_calls, prompt_json or both');
  process.exit(2);
}
const protocol = rawProtocol;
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

function exactMcNemarP(discordantA, discordantB) {
  const n = discordantA + discordantB;
  if (n === 0) return 1;
  const smaller = Math.min(discordantA, discordantB);
  let probability = 2 ** -n;
  let total = 0;
  for (let k = 0; k <= smaller; k += 1) {
    total += probability;
    probability = (probability * (n - k)) / (k + 1);
  }
  return Math.min(1, total * 2);
}

/**
 * Paired comparison of the tool-call arm and the prompt-mode arm over the
 * same selected ids. Returns null unless both arms finished every selected
 * item, so a budget-truncated run never reports a format-sensitivity delta.
 */
function pairedSummary(toolCalls, promptMode, selectedIds) {
  if (toolCalls.status !== 'completed' || promptMode.status !== 'completed') return null;
  if (toolCalls.attempted !== selectedIds.length || promptMode.attempted !== selectedIds.length) return null;
  const toolFailed = new Set(toolCalls.failures.map((failure) => failure.id));
  const promptFailed = new Set(promptMode.failures.map((failure) => failure.id));
  let bothPass = 0;
  let toolCallsOnly = 0;
  let promptModeOnly = 0;
  let neither = 0;
  for (const id of selectedIds) {
    const toolPass = !toolFailed.has(id);
    const promptPass = !promptFailed.has(id);
    if (toolPass && promptPass) bothPass += 1;
    else if (toolPass) toolCallsOnly += 1;
    else if (promptPass) promptModeOnly += 1;
    else neither += 1;
  }
  return {
    selected: selectedIds.length,
    bothPass,
    toolCallsOnly,
    promptModeOnly,
    neither,
    delta: (promptModeOnly - toolCallsOnly) / selectedIds.length,
    mcnemarExactP: exactMcNemarP(promptModeOnly, toolCallsOnly),
  };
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
  schemaRepair,
  abstentionReview,
  literalArgs,
  abstentionReviewPromptSha256: createHash('sha256').update(bfcl.BFCL_ABSTENTION_REVIEW_MESSAGE).digest('hex'),
  schemaRepairPromptSha256: createHash('sha256').update(bfcl.BFCL_SCHEMA_REPAIR_PROMPT).digest('hex'),
  protocol,
  formatSensitivity,
  counts: loaded,
};

let report;
if (apiKey.trim() === '') {
  report = {
    schema: 'operon.benchmark.bfcl/v1',
    status: 'not-run',
    reason: 'DEEPSEEK_API_KEY is not set',
    config,
    arm: null,
  };
} else {
  const budget = {
    provider: 'deepseek', model, baseUrl, apiKey, timeoutMs, maxTokens, temperature,
    maxRequests, maxTotalTokens, maxRetries, baseDelayMs, maxDelayMs,
  };
  const toolArm = async () => {
    const client = pkg.createToolCallClient({
      ...budget,
      ...(toolChoice === null ? {} : { toolChoice }),
    });
    return bfcl.runBfclArm({
      client, items, categories: uniqueCategories, limitPerCategory: limit, systemPrompt, toolChoice, schemaRepair, abstentionReview, literalArgs,
    });
  };
  const promptArm = async () => {
    const client = pkg.createChatClient({ ...budget, responseFormat: false });
    return bfcl.runBfclPromptArm({
      client, items, categories: uniqueCategories, limitPerCategory: limit, systemPrompt,
    });
  };
  if (protocol === 'tool_calls') {
    report = { schema: 'operon.benchmark.bfcl/v1', status: 'completed', config, arm: await toolArm() };
  } else if (protocol === 'prompt_json') {
    report = { schema: 'operon.benchmark.bfcl/v1', status: 'completed', config, arm: await promptArm() };
  } else {
    const toolCalls = await toolArm();
    const promptMode = await promptArm();
    const selectedIds = [];
    const seen = new Map();
    for (const entry of items) {
      if (!uniqueCategories.includes(entry.category)) continue;
      const count = seen.get(entry.category) ?? 0;
      if (count >= limit) continue;
      seen.set(entry.category, count + 1);
      selectedIds.push(entry.id);
    }
    const paired = pairedSummary(toolCalls, promptMode, selectedIds);
    report = {
      schema: 'operon.benchmark.bfcl/v1', status: 'completed', config,
      arms: { toolCalls, promptMode }, paired,
    };
  }
}

const serialized = `${JSON.stringify(report, null, 2)}\n`;
if (apiKey.trim() !== '' && serialized.includes(apiKey.trim())) {
  throw new Error('refusing to write report: API key appeared in serialized output');
}
if (outFile !== null) fs.writeFileSync(outFile, serialized);
process.stdout.write(serialized);
