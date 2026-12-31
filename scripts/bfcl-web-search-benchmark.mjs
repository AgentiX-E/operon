#!/usr/bin/env node
// BFCL v4 agentic `web_search` benchmark arm (benchmark side only).
//
// Reads the pinned official BFCL v4 web-search files from `--dataset <dir>`
// (`BFCL_v4_web_search.json`, `possible_answer/BFCL_v4_web_search.json` and
// `multi_turn_func_doc/web_search.json`), builds one arm per category
// (`web_search_base` with snippets, `web_search_no_snippet` without), serves
// the two upstream tools through a SearXNG-backed executor and drives the
// provider-agnostic tool-call client with explicit request/token budgets.
// Every item is scored with the upstream agentic answer checker. The API key
// is read from `DEEPSEEK_API_KEY`, passed only to the client, and never
// printed or written into the report.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const pkg = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'skills', 'index.js')).href);
const bfcl = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'bfcl', 'dist', 'index.js')).href);
const bench = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'bfcl-web-search', 'dist', 'bfcl-web-search.js')).href);
const arm = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'bfcl-web-search', 'dist', 'bfcl-web-search-arm.js')).href);
const runtimeSandbox = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'sandbox', 'index.js')).href);

// Identifiable crawler User-Agent per Wikimedia's User-Agent policy; the
// harness uses it only when polite fetch is enabled.
const POLITE_USER_AGENT = 'OperonBenchmark/0.1 (https://github.com/AgentiX-E/operon; '
  + 'operon-benchmark@agentix-e.dev) node';

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const DATA_FILE = 'BFCL_v4_web_search.json';
const ANSWER_FILE = 'possible_answer/BFCL_v4_web_search.json';
const DOC_FILE = 'multi_turn_func_doc/web_search.json';
const EXPECTED_ROWS = 100;
const EXPECTED_DOCS = ['search_engine_query', 'fetch_url_content'];

function positiveInt(name, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    console.error(`${name} must be a positive integer`);
    process.exit(2);
  }
  return value;
}

function nonNegativeInt(name, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    console.error(`${name} must be a non-negative integer`);
    process.exit(2);
  }
  return value;
}

function readJsonLines(file, expected) {
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
  if (rows.length !== expected) throw new Error(`${path.basename(file)}: expected ${expected} rows, got ${rows.length}`);
  return rows;
}

const datasetRoot = option('--dataset', process.env.BFCL_ROOT ?? '/tmp/bfcl-web-search-data');
const outFile = option('--out', null);
const limit = positiveInt('--limit', option('--limit', process.env.BFCL_LIMIT ?? '10'));
const rawCategories = option('--categories', process.env.BFCL_CATEGORIES ?? arm.BFCL_WEB_SEARCH_CATEGORIES.join(','));
const categories = rawCategories.split(',').map((name) => name.trim()).filter((name) => name !== '');
if (categories.length === 0) throw new Error('--categories needs at least one BFCL web-search category');
for (const category of categories) {
  if (!arm.BFCL_WEB_SEARCH_CATEGORIES.includes(category)) throw new Error(`unknown BFCL web-search category ${category}`);
}
const uniqueCategories = [...new Set(categories)];

const model = option('--model', process.env.OPERON_LLM_MODEL ?? 'deepseek-chat').trim();
const baseUrl = option('--base-url', process.env.OPERON_LLM_BASE_URL ?? 'https://api.deepseek.com/v1').trim();
const timeoutMs = positiveInt('timeoutMs', option('--timeout-ms', process.env.OPERON_LLM_TIMEOUT_MS ?? '60000'));
const maxTokens = positiveInt('maxTokens', option('--max-tokens', process.env.OPERON_LLM_MAX_TOKENS_PER_CALL ?? '1024'));
const temperature = Number(option('--temperature', process.env.OPERON_LLM_TEMPERATURE ?? '0'));
if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
  console.error('--temperature must be a number in [0, 2]');
  process.exit(2);
}
const maxRequests = positiveInt('maxRequests', option('--max-requests', process.env.OPERON_LLM_MAX_REQUESTS ?? '2400'));
const maxTotalTokens = positiveInt('maxTotalTokens', option('--max-total-tokens', process.env.OPERON_LLM_MAX_TOTAL_TOKENS ?? '8000000'));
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
const maxSteps = positiveInt('maxSteps', option('--max-steps', process.env.OPERON_WEB_SEARCH_MAX_STEPS ?? String(arm.BFCL_WEB_SEARCH_MAX_STEPS)));
const searchRetries = retryOption('searchRetries', process.env.OPERON_SEARCH_MAX_RETRIES, 2, 0);
const searxngUrl = (option('--searxng-url', process.env.OPERON_SEARXNG_URL ?? '')).trim();
const searchEngine = (option('--search-engine', process.env.OPERON_SEARXNG_ENGINE ?? 'duckduckgo')).trim();
const maxContentChars = nonNegativeInt(
  'maxContentChars',
  option('--max-content-chars', process.env.OPERON_WEB_SEARCH_MAX_CONTENT_CHARS ?? '0'),
);
function boolFlag(name, raw) {
  const value = String(raw).trim().toLowerCase();
  if (!['0', '1', 'true', 'false'].includes(value)) {
    console.error(`${name} must be one of 0, 1, true, false`);
    process.exit(2);
  }
  return value === '1' || value === 'true';
}
const fetchCache = boolFlag('--fetch-cache', option('--fetch-cache', process.env.OPERON_WEB_SEARCH_FETCH_CACHE ?? '0'));
const fetchRetries = retryOption('fetchRetries', process.env.OPERON_WEB_SEARCH_FETCH_RETRIES, 0, 0);
const fetchRetryDelayMs = retryOption(
  'fetchRetryDelayMs',
  process.env.OPERON_WEB_SEARCH_FETCH_RETRY_DELAY_MS,
  500,
  0,
);
const fetchUrlNormalization = boolFlag(
  '--fetch-url-normalization',
  option('--fetch-url-normalization', process.env.OPERON_WEB_SEARCH_FETCH_URL_NORMALIZATION ?? '0'),
);
if (fetchUrlNormalization && !fetchCache) {
  console.error('--fetch-url-normalization requires --fetch-cache');
  process.exit(2);
}
const traceFailures = boolFlag(
  '--trace-failures',
  option('--trace-failures', process.env.OPERON_WEB_SEARCH_TRACE_FAILURES ?? '0'),
);
const fetchDiscipline = boolFlag(
  '--fetch-discipline',
  option('--fetch-discipline', process.env.OPERON_WEB_SEARCH_FETCH_DISCIPLINE ?? '0'),
);
const finalizeNudge = boolFlag(
  '--finalize-nudge',
  option('--finalize-nudge', process.env.OPERON_WEB_SEARCH_FINALIZE_NUDGE ?? '0'),
);
const budgetFinalize = boolFlag(
  '--budget-finalize',
  option('--budget-finalize', process.env.OPERON_WEB_SEARCH_BUDGET_FINALIZE ?? '0'),
);
const politeFetch = boolFlag(
  '--polite-fetch',
  option('--polite-fetch', process.env.OPERON_WEB_SEARCH_POLITE_FETCH ?? '0'),
);
const firstStepRequired = boolFlag(
  '--first-step-required',
  option('--first-step-required', process.env.OPERON_WEB_SEARCH_FIRST_STEP_REQUIRED ?? '0'),
);
const groundedFinalize = boolFlag(
  '--grounded-finalize',
  option('--grounded-finalize', process.env.OPERON_WEB_SEARCH_GROUNDED_FINALIZE ?? '0'),
);
const searchEngines = (option('--search-engines', process.env.OPERON_WEB_SEARCH_ENGINES ?? '') ?? '')
  .split(',').map((name) => name.trim()).filter((name) => name !== '');
const apiKey = process.env.DEEPSEEK_API_KEY ?? '';

const rows = readJsonLines(path.join(datasetRoot, DATA_FILE), EXPECTED_ROWS);
const answers = readJsonLines(path.join(datasetRoot, ANSWER_FILE), EXPECTED_ROWS);
const functions = readJsonLines(path.join(datasetRoot, DOC_FILE), EXPECTED_DOCS.length);
const names = functions.map((doc) => doc.name);
if (names.length !== EXPECTED_DOCS.length || !EXPECTED_DOCS.every((name) => names.includes(name))) {
  throw new Error(`unexpected web-search tool documents: ${names.join(', ')}`);
}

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
  maxSteps,
  searchRetries,
  searchEngine,
  searxngUrl,
  maxContentChars,
  fetchCache,
  fetchUrlNormalization,
  fetchRetries,
  fetchRetryDelayMs,
  traceFailures,
  fetchDiscipline,
  finalizeNudge,
  budgetFinalize,
  politeFetch,
  firstStepRequired,
  groundedFinalize,
  searchEngines: searchEngines.length === 0 ? null : searchEngines,
  fetchUserAgent: politeFetch ? POLITE_USER_AGENT : null,
  responseFormatPromptSha256: createHash('sha256').update(arm.BFCL_AGENTIC_RESPONSE_FORMAT_PROMPT).digest('hex'),
  groundedFinalizePromptSha256: createHash('sha256').update(arm.BFCL_WEB_SEARCH_GROUNDED_FINALIZE_PROMPT).digest('hex'),
  tools: names,
};

const missing = [];
if (apiKey.trim() === '') missing.push('DEEPSEEK_API_KEY');
if (searxngUrl === '') missing.push('OPERON_SEARXNG_URL or --searxng-url');
let report;
if (missing.length > 0) {
  report = {
    schema: 'operon.benchmark.bfcl-web-search/v1',
    status: 'not-run',
    reason: `${missing.join(' and ')} not set`,
    config,
    arms: null,
    totals: null,
  };
} else {
  const arms = {};
  let attempted = 0;
  let passed = 0;
  const hostPoliteness = politeFetch
    ? runtimeSandbox.createHostPoliteness({ minIntervalMs: 250, cooldownMs: 5000, maxCooldownMs: 60000 })
    : null;
  for (const category of uniqueCategories) {
    const items = arm.buildBfclWebSearchItems({ rows, answers, functions, category, fetchDiscipline }).slice(0, limit);
    const provider = bench.createBfclSearxngProvider({
      baseUrl: searxngUrl, engine: searchEngine, timeoutMs, maxRetries: searchRetries,
      ...(searchEngines.length > 0 ? { engines: searchEngines } : {}),
    });
    const executor = bench.createBfclWebSearchExecutor({
      provider,
      showSnippet: items[0].showSnippet,
      timeoutMs,
      maxContentChars,
      fetchRetries,
      fetchRetryDelayMs,
      ...(fetchCache ? { fetchCache: new Map(), fetchUrlNormalization } : {}),
      ...(hostPoliteness === null ? {} : { fetchUserAgent: POLITE_USER_AGENT, hostPoliteness }),
    });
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
    });
    const armReport = await arm.runBfclWebSearchArm({
      client, items, executor, maxSteps, traceFailures, finalizeNudge, budgetFinalize, firstStepRequired,
      groundedFinalize,
    });
    arms[category] = armReport;
    attempted += armReport.attempted;
    passed += armReport.passed;
  }
  report = {
    schema: 'operon.benchmark.bfcl-web-search/v1',
    status: 'completed',
    config,
    arms,
    totals: { attempted, passed, accuracy: attempted === 0 ? null : passed / attempted },
  };
}

const serialized = `${JSON.stringify(report, null, 2)}\n`;
if (apiKey.trim() !== '' && serialized.includes(apiKey.trim())) {
  throw new Error('refusing to write report: API key appeared in serialized output');
}
if (outFile !== null) fs.writeFileSync(outFile, serialized);
process.stdout.write(serialized);
