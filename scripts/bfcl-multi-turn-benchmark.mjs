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
const pkg = await import(pathToFileURL(path.join(ROOT, 'packages', 'skills', 'dist', 'index.js')).href);
const bfcl = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'bfcl', 'dist', 'index.js')).href);

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const DATASET = {
  multi_turn_base: { file: 'BFCL_v4_multi_turn_base.json', count: 200 },
  multi_turn_long_context: { file: 'BFCL_v4_multi_turn_long_context.json', count: 200 },
  multi_turn_miss_func: { file: 'BFCL_v4_multi_turn_miss_func.json', count: 200 },
  multi_turn_miss_param: { file: 'BFCL_v4_multi_turn_miss_param.json', count: 200 },
};

const CLASS_DOCS = {
  GorillaFileSystem: { file: 'gorilla_file_system.json', count: 18 },
  MathAPI: { file: 'math_api.json', count: 17 },
  MessageAPI: { file: 'message_api.json', count: 10 },
  TwitterAPI: { file: 'posting_api.json', count: 14 },
  TicketAPI: { file: 'ticket_api.json', count: 9 },
  TradingBot: { file: 'trading_bot.json', count: 20 },
  TravelAPI: { file: 'travel_booking.json', count: 18 },
  VehicleControlAPI: { file: 'vehicle_control.json', count: 22 },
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

const datasetRoot = option('--dataset', process.env.BFCL_ROOT ?? '/tmp/bfcl-multi-turn-data');
const outFile = option('--out', null);
const limit = positiveInt('--limit', option('--limit', process.env.BFCL_LIMIT ?? '10'));
const rawCategories = option('--categories', process.env.BFCL_CATEGORIES ?? Object.keys(DATASET).join(','));
const categories = rawCategories.split(',').map((name) => name.trim()).filter((name) => name !== '');
if (categories.length === 0) throw new Error('--categories needs at least one BFCL multi-turn category');
for (const category of categories) {
  if (!DATASET[category]) throw new Error(`unknown BFCL multi-turn category ${category}`);
}
const uniqueCategories = [...new Set(categories)];

function loadFunctionDocs() {
  const docs = {};
  const counts = {};
  for (const [className, spec] of Object.entries(CLASS_DOCS)) {
    const rows = readJsonLines(path.join(datasetRoot, 'multi_turn_func_doc', spec.file));
    if (rows.length !== spec.count) {
      throw new Error(`${spec.file}: expected ${spec.count} function docs, got ${rows.length}`);
    }
    for (const row of rows) {
      if (typeof row.name !== 'string' || row.name === '') {
        throw new Error(`${spec.file}: function doc without a name`);
      }
    }
    docs[className] = rows;
    counts[className] = rows.length;
  }
  return { docs, counts };
}

function loadCategory(category, docs) {
  const spec = DATASET[category];
  const rows = readJsonLines(path.join(datasetRoot, spec.file));
  if (rows.length !== spec.count) {
    throw new Error(`${category}: expected ${spec.count} rows, got ${rows.length}`);
  }
  const answerRows = readJsonLines(path.join(datasetRoot, 'possible_answer', spec.file));
  if (answerRows.length !== spec.count) {
    throw new Error(`${category}: expected ${spec.count} answers, got ${answerRows.length}`);
  }
  const answers = new Map();
  for (const row of answerRows) {
    if (!Array.isArray(row.ground_truth)) {
      throw new Error(`${category}:${row.id}: answer has no ground_truth array`);
    }
    answers.set(row.id, row.ground_truth);
  }
  const items = rows.map((row) => {
    if (typeof row.id !== 'string' || !row.id.startsWith(`${category}_`)) {
      throw new Error(`${category}: row id ${String(row.id)} does not belong to the category`);
    }
    if (!Array.isArray(row.question) || row.question.length === 0) {
      throw new Error(`${category}:${row.id}: question has no turn list`);
    }
    if (!Array.isArray(row.involved_classes) || row.involved_classes.length === 0) {
      throw new Error(`${category}:${row.id}: involved_classes is missing`);
    }
    const functions = [];
    for (const className of row.involved_classes) {
      if (!Object.prototype.hasOwnProperty.call(docs, className)) {
        throw new Error(`${category}:${row.id}: unknown class ${String(className)}`);
      }
      functions.push(...docs[className]);
    }
    let missedFunction;
    if (row.missed_function !== undefined) {
      missedFunction = {};
      for (const [turn, names] of Object.entries(row.missed_function)) {
        missedFunction[turn] = [];
        for (const name of names) {
          const index = functions.findIndex((doc) => doc.name === name);
          if (index === -1) {
            throw new Error(`${category}:${row.id}: holdout function ${name} is not in the tool list`);
          }
          const [doc] = functions.splice(index, 1);
          missedFunction[turn].push(doc);
        }
      }
    }
    const groundTruth = answers.get(row.id);
    if (groundTruth === undefined || groundTruth.length !== row.question.length) {
      throw new Error(`${category}:${row.id}: ground truth has ${groundTruth?.length ?? 0} turns for ${row.question.length} question turns`);
    }
    const item = {
      id: row.id,
      category,
      question: row.question,
      involvedClasses: row.involved_classes,
      initialConfig: row.initial_config ?? {},
      functions,
      groundTruth,
    };
    if (missedFunction !== undefined) item.missedFunction = missedFunction;
    return item;
  });
  return { count: rows.length, items };
}

const { docs, counts: docCounts } = loadFunctionDocs();
const loaded = {};
const items = [];
for (const category of uniqueCategories) {
  const entry = loadCategory(category, docs);
  loaded[category] = entry.count;
  items.push(...entry.items);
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
const maxRequests = positiveInt('maxRequests', option('--max-requests', process.env.OPERON_LLM_MAX_REQUESTS ?? '160'));
const maxTotalTokens = positiveInt('maxTotalTokens', option('--max-total-tokens', process.env.OPERON_LLM_MAX_TOTAL_TOKENS ?? '800000'));
const rawSystemPrompt = option('--system-prompt', process.env.OPERON_BFCL_SYSTEM_PROMPT ?? '');
const systemPrompt = rawSystemPrompt === '@tool_discipline'
  ? bfcl.BFCL_TOOL_DISCIPLINE_PROMPT
  : rawSystemPrompt.trim() === '' ? null : rawSystemPrompt;
const rawToolChoice = option('--tool-choice', process.env.OPERON_BFCL_TOOL_CHOICE ?? '').trim();
if (rawToolChoice !== '' && !['auto', 'none', 'required'].includes(rawToolChoice)) {
  console.error('--tool-choice must be auto, none or required');
  process.exit(2);
}
const toolChoice = rawToolChoice === '' ? null : rawToolChoice;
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
  });
  report = { schema: 'operon.benchmark.bfcl-multi-turn/v1', status: 'completed', config, arm };
}

const serialized = `${JSON.stringify(report, null, 2)}\n`;
if (apiKey.trim() !== '' && serialized.includes(apiKey.trim())) {
  throw new Error('refusing to write report: API key appeared in serialized output');
}
if (outFile !== null) fs.writeFileSync(outFile, serialized);
process.stdout.write(serialized);
