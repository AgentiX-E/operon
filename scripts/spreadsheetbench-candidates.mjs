#!/usr/bin/env node
// SpreadsheetBench JSON-edit candidate arm CLI.
//
// Reads the pinned `spreadsheetbench_verified_400` directory (verifies the
// `dataset.json` SHA-256), then asks the DeepSeek chat model for one JSON edit
// object per selected item and grades the applied edits with the strict
// workbook grader. `--limit` caps the selected items, `--max-requests` and
// `--max-total-tokens` hard-cap the spend. The API key is read from
// `DEEPSEEK_API_KEY`, passed only to the client and never printed or written
// into the report.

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

const datasetRoot = option('--dataset-root', process.env.SPREADSHEETBENCH_ROOT ?? '').trim();
if (datasetRoot === '') {
  console.error('--dataset-root must name the extracted spreadsheetbench_verified_400 directory');
  process.exit(2);
}
const outFile = option('--out', null);
const rawLimit = option('--limit', process.env.SPREADSHEETBENCH_LIMIT ?? 'all').trim();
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
const maxTokens = positiveInt('maxTokens', option('--max-tokens', process.env.OPERON_LLM_MAX_TOKENS_PER_CALL ?? '1024'));
const temperature = Number(option('--temperature', process.env.OPERON_LLM_TEMPERATURE ?? '0'));
if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
  console.error('--temperature must be a number in [0, 2]');
  process.exit(2);
}
const maxRequests = positiveInt('maxRequests', option('--max-requests', process.env.OPERON_LLM_MAX_REQUESTS ?? '80'));
const maxTotalTokens = positiveInt('maxTotalTokens', option('--max-total-tokens', process.env.OPERON_LLM_MAX_TOTAL_TOKENS ?? '600000'));
const maxRetries = retryOption('maxRetries', process.env.OPERON_LLM_MAX_RETRIES, 4, 0);
const baseDelayMs = retryOption('baseDelayMs', process.env.OPERON_LLM_BASE_DELAY_MS, 250, 0);
const maxDelayMs = retryOption('maxDelayMs', process.env.OPERON_LLM_MAX_DELAY_MS, 8000, 1);
const previewRows = positiveInt('previewRows', option('--preview-rows', String(suites.SPREADSHEETBENCH_CANDIDATE_PREVIEW_DEFAULTS.previewRows)));
const apiKey = process.env.DEEPSEEK_API_KEY ?? '';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const datasetJsonPath = path.join(datasetRoot, 'dataset.json');
let datasetSha256;
try {
  datasetSha256 = sha256(fs.readFileSync(datasetJsonPath));
} catch {
  console.error(`no readable dataset.json under dataset root ${datasetRoot}`);
  process.exit(2);
}
if (datasetSha256 !== suites.SPREADSHEETBENCH_SOURCE.datasetJsonSha256) {
  console.error(`dataset.json drifted from the pinned sha256: got ${datasetSha256}`);
  process.exit(2);
}

const config = {
  datasetRoot,
  datasetSha256,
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
  previewRows,
};

let report;
if (apiKey.trim() === '') {
  report = {
    schema: 'operon.benchmark.spreadsheetbench-candidates/v1',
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
  const result = await suites.runSpreadsheetBenchCandidateArm({
    datasetRoot,
    chat,
    limit,
    pricePerMillionTokensCny,
    previewRows,
  });
  report = {
    schema: 'operon.benchmark.spreadsheetbench-candidates/v1',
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
