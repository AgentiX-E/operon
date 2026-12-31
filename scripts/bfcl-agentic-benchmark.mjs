#!/usr/bin/env node
// BFCL v4 agentic memory benchmark arm (recursive-summarization backend).
//
// Reads the pinned official BFCL v4 memory dataset, answer list, tool
// documents and per-scenario prerequisite conversations from `--dataset
// <dir>` (files at the pinned gorilla commit, verified by SHA-256 in the
// workflow), resolves the memory backend exactly like upstream
// `process_memory_test_case` (class `MemoryAPI_rec_sum`, prerequisite
// conversations first, `memory` ids rewritten to `memory_rec_sum`), drives
// the provider-agnostic tool-call client with explicit request/token budgets
// and writes a JSON report. The API key is read from `DEEPSEEK_API_KEY`,
// passed only to the client, and never printed or written into the report.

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

const SCENARIOS = ['student', 'customer', 'healthcare', 'finance', 'notetaker'];
const MEMORY_ROWS = 155;
const ANSWER_ROWS = 155;
const BACKENDS = {
  memory_rec_sum: {
    className: 'MemoryAPI_rec_sum',
    docFile: 'memory_rec_sum.json',
    funcNames: ['memory_append', 'memory_update', 'memory_clear', 'memory_replace', 'memory_retrieve'],
  },
  memory_vector: {
    className: 'MemoryAPI_vector',
    docFile: 'memory_vector.json',
    funcNames: [
      'archival_memory_add', 'archival_memory_clear', 'archival_memory_remove',
      'archival_memory_retrieve', 'archival_memory_retrieve_all', 'archival_memory_update',
      'core_memory_add', 'core_memory_clear', 'core_memory_remove',
      'core_memory_retrieve', 'core_memory_retrieve_all', 'core_memory_update',
    ],
  },
  memory_kv: {
    className: 'MemoryAPI_kv',
    docFile: 'memory_kv.json',
    funcNames: [
      'archival_memory_add', 'archival_memory_clear', 'archival_memory_key_search',
      'archival_memory_list_keys', 'archival_memory_remove', 'archival_memory_replace',
      'archival_memory_retrieve', 'core_memory_add', 'core_memory_clear', 'core_memory_key_search',
      'core_memory_list_keys', 'core_memory_remove', 'core_memory_replace', 'core_memory_retrieve',
      'core_memory_retrieve_all',
    ],
  },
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

function readScenarioRows(file, scenario, expectedTurns) {
  const rows = readJsonLines(file);
  if (rows.length === 0) throw new Error(`${file}: no rows for scenario ${scenario}`);
  if (!rows[0].id.endsWith('-0')) throw new Error(`${file}: first row id ${String(rows[0].id)} does not start a scenario`);
  for (const row of rows) {
    if (typeof row.id !== 'string' || !row.id.includes('prereq')) {
      throw new Error(`${file}: prereq row id ${String(row.id)} is not a prereq id`);
    }
    if (row.scenario !== scenario) {
      throw new Error(`${file}: row ${row.id} scenario ${String(row.scenario)} != ${scenario}`);
    }
    if (!Array.isArray(row.question) || row.question.length === 0) {
      throw new Error(`${file}:${row.id}: question has no turn list`);
    }
    if (expectedTurns !== undefined && row.question.length !== expectedTurns) {
      throw new Error(`${file}:${row.id}: expected ${expectedTurns} turns, got ${row.question.length}`);
    }
    for (const turn of row.question) {
      if (!Array.isArray(turn) || turn.length === 0) {
        throw new Error(`${file}:${row.id}: question turn is not a non-empty message list`);
      }
      for (const message of turn) {
        if (typeof message?.role !== 'string' || typeof message?.content !== 'string') {
          throw new Error(`${file}:${row.id}: question message needs string role and content`);
        }
      }
    }
  }
  return rows;
}

const backendName = option('--backend', process.env.BFCL_MEMORY_BACKEND ?? 'memory_rec_sum').trim();
const backend = BACKENDS[backendName];
if (backend === undefined) {
  throw new Error(`unknown BFCL memory backend ${backendName}`);
}
const CATEGORY = backendName;
const CLASS_NAME = backend.className;
const FUNC_DOCS = backend.funcNames.length;
const FUNC_NAMES = backend.funcNames;
const datasetRoot = option('--dataset', process.env.BFCL_ROOT ?? '/tmp/bfcl-agentic-data');
const outFile = option('--out', null);
const rawScenarios = option('--scenarios', process.env.BFCL_SCENARIOS ?? SCENARIOS.join(','));
const scenarios = [...new Set(rawScenarios.split(',').map((name) => name.trim()).filter((name) => name !== ''))];
if (scenarios.length === 0) throw new Error('--scenarios needs at least one BFCL memory scenario');
for (const scenario of scenarios) {
  if (!SCENARIOS.includes(scenario)) throw new Error(`unknown BFCL memory scenario ${scenario}`);
}
const limitPerScenario = positiveInt(
  'limitPerScenario', option('--limit-per-scenario', process.env.BFCL_LIMIT_PER_SCENARIO ?? '5'),
);

const docRows = readJsonLines(path.join(datasetRoot, 'multi_turn_func_doc', backend.docFile));
if (docRows.length !== FUNC_DOCS) {
  throw new Error(`${backend.docFile}: expected ${FUNC_DOCS} function docs, got ${docRows.length}`);
}
for (const doc of docRows) {
  if (typeof doc.name !== 'string' || !FUNC_NAMES.includes(doc.name)) {
    throw new Error(`${backend.docFile}: unexpected function doc ${String(doc.name)}`);
  }
}

const memoryRows = readJsonLines(path.join(datasetRoot, 'BFCL_v4_memory.json'));
if (memoryRows.length !== MEMORY_ROWS) {
  throw new Error(`BFCL_v4_memory.json: expected ${MEMORY_ROWS} rows, got ${memoryRows.length}`);
}
const answerRows = readJsonLines(path.join(datasetRoot, 'possible_answer', 'BFCL_v4_memory.json'));
if (answerRows.length !== ANSWER_ROWS) {
  throw new Error(`possible_answer/BFCL_v4_memory.json: expected ${ANSWER_ROWS} rows, got ${answerRows.length}`);
}
const answers = new Map();
for (const row of answerRows) {
  if (typeof row.id !== 'string' || !Array.isArray(row.ground_truth) || row.ground_truth.length === 0
    || !row.ground_truth.every((answer) => typeof answer === 'string')) {
    throw new Error(`possible_answer/BFCL_v4_memory.json:${String(row.id)}: ground_truth must be non-empty strings`);
  }
  answers.set(row.id, row.ground_truth);
}

const prereqItems = [];
const prereqCounts = {};
for (const scenario of scenarios) {
  const rows = readScenarioRows(
    path.join(datasetRoot, 'memory_prereq_conversation', `memory_${scenario}.json`), scenario,
  );
  prereqCounts[scenario] = rows.length;
  for (const row of rows) {
    prereqItems.push({
      id: row.id.replace('memory', CATEGORY),
      category: CATEGORY,
      scenario,
      isPrereq: true,
      question: row.question,
      involvedClasses: [CLASS_NAME],
      functions: docRows,
      possibleAnswers: [],
    });
  }
}

const testItems = [];
const testCounts = {};
for (const scenario of scenarios) {
  const seen = new Map();
  let selected = 0;
  for (const row of memoryRows) {
    if (row.scenario === undefined) throw new Error(`BFCL_v4_memory.json:${String(row.id)}: scenario is missing`);
    if (!SCENARIOS.includes(row.scenario)) {
      throw new Error(`BFCL_v4_memory.json:${String(row.id)}: unknown scenario ${String(row.scenario)}`);
    }
    if (row.scenario !== scenario) continue;
    seen.set(scenario, (seen.get(scenario) ?? 0) + 1);
    if (selected >= limitPerScenario) continue;
    if (typeof row.id !== 'string' || !row.id.startsWith('memory_')) {
      throw new Error(`BFCL_v4_memory.json: row id ${String(row.id)} does not belong to the memory dataset`);
    }
    if (!Array.isArray(row.question) || row.question.length !== 1) {
      throw new Error(`BFCL_v4_memory.json:${row.id}: expected exactly one question turn`);
    }
    const groundTruth = answers.get(row.id);
    if (groundTruth === undefined) throw new Error(`BFCL_v4_memory.json:${row.id}: no ground truth entry`);
    testItems.push({
      id: row.id.replace('memory', CATEGORY),
      category: CATEGORY,
      scenario,
      isPrereq: false,
      question: row.question,
      involvedClasses: [CLASS_NAME],
      functions: docRows,
      possibleAnswers: groundTruth,
    });
    selected += 1;
  }
  testCounts[scenario] = { total: seen.get(scenario) ?? 0, selected };
}
const items = [...prereqItems, ...testItems];

const model = option('--model', process.env.OPERON_LLM_MODEL ?? 'deepseek-chat').trim();
const baseUrl = option('--base-url', process.env.OPERON_LLM_BASE_URL ?? 'https://api.deepseek.com/v1').trim();
const timeoutMs = positiveInt('timeoutMs', option('--timeout-ms', process.env.OPERON_LLM_TIMEOUT_MS ?? '45000'));
const maxTokens = positiveInt('maxTokens', option('--max-tokens', process.env.OPERON_LLM_MAX_TOKENS_PER_CALL ?? '512'));
const temperature = Number(option('--temperature', process.env.OPERON_LLM_TEMPERATURE ?? '0'));
if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
  console.error('--temperature must be a number in [0, 2]');
  process.exit(2);
}
const maxRequests = positiveInt('maxRequests', option('--max-requests', process.env.OPERON_LLM_MAX_REQUESTS ?? '1500'));
const maxTotalTokens = positiveInt(
  'maxTotalTokens', option('--max-total-tokens', process.env.OPERON_LLM_MAX_TOTAL_TOKENS ?? '6000000'),
);
const rawSystemPrompt = option('--system-prompt', process.env.OPERON_BFCL_SYSTEM_PROMPT ?? '');
const systemPrompt = bfcl.resolveBfclSystemPrompt(rawSystemPrompt);
const rawVectorPacking = option('--vector-packing', process.env.OPERON_BFCL_VECTOR_PACKING ?? 'false').trim();
if (rawVectorPacking !== 'true' && rawVectorPacking !== 'false') {
  console.error('--vector-packing must be true or false');
  process.exit(2);
}
const vectorPacking = rawVectorPacking === 'true';
const managedPromptSelected = systemPrompt === bfcl.BFCL_MEMORY_VECTOR_MANAGED_PROMPT
  || systemPrompt === bfcl.BFCL_MEMORY_VECTOR_MANAGED_EXACT_PROMPT
  || systemPrompt === bfcl.BFCL_MEMORY_VECTOR_MANAGED_EXACT_FORMAT_PROMPT
  || systemPrompt === bfcl.BFCL_MEMORY_VECTOR_MANAGED_SCOPED_FORMAT_PROMPT;
if (vectorPacking !== managedPromptSelected) {
  console.error('vector packing must be enabled exactly when system_prompt is @memory_vector_managed, @memory_vector_managed_exact, @memory_vector_managed_exact_format or @memory_vector_managed_scoped_format');
  process.exit(2);
}
const rawKvPacking = option('--kv-packing', process.env.OPERON_BFCL_KV_PACKING ?? 'false').trim();
if (rawKvPacking !== 'true' && rawKvPacking !== 'false') {
  console.error('--kv-packing must be true or false');
  process.exit(2);
}
const kvPacking = rawKvPacking === 'true';
const rawRecSumPacking = option('--rec-sum-packing', process.env.OPERON_BFCL_REC_SUM_PACKING ?? 'false').trim();
if (rawRecSumPacking !== 'true' && rawRecSumPacking !== 'false') {
  console.error('--rec-sum-packing must be true or false');
  process.exit(2);
}
const recSumPacking = rawRecSumPacking === 'true';
const recSumManagedPromptSelected = systemPrompt === bfcl.BFCL_MEMORY_REC_SUM_MANAGED_PROMPT;
if (recSumPacking !== recSumManagedPromptSelected) {
  console.error('rec-sum packing must be enabled exactly when system_prompt is @memory_rec_sum_managed');
  process.exit(2);
}
if (recSumManagedPromptSelected && backendName !== 'memory_rec_sum') {
  console.error('system_prompt @memory_rec_sum_managed requires backend memory_rec_sum');
  process.exit(2);
}
const rawRecSumCortexLedger = option('--rec-sum-cortex-ledger', process.env.OPERON_BFCL_REC_SUM_CORTEX_LEDGER ?? 'false').trim();
if (rawRecSumCortexLedger !== 'true' && rawRecSumCortexLedger !== 'false') {
  console.error('--rec-sum-cortex-ledger must be true or false');
  process.exit(2);
}
const recSumCortexLedger = rawRecSumCortexLedger === 'true';
const recSumCortexLedgerPromptSelected = systemPrompt === bfcl.BFCL_MEMORY_REC_SUM_CORTEX_LEDGER_PROMPT;
if (recSumCortexLedger !== recSumCortexLedgerPromptSelected) {
  console.error('rec-sum cortex ledger must be enabled exactly when system_prompt is @memory_rec_sum_cortex_ledger');
  process.exit(2);
}
if (recSumCortexLedger && recSumPacking) {
  console.error('rec-sum cortex ledger and rec-sum packing are mutually exclusive');
  process.exit(2);
}
if (recSumCortexLedgerPromptSelected && backendName !== 'memory_rec_sum') {
  console.error('system_prompt @memory_rec_sum_cortex_ledger requires backend memory_rec_sum');
  process.exit(2);
}
let cortexAlgorithm = null;
let cortexAlgorithmSource = 'builtin';
const cortexCoreRoot = (process.env.OPERON_BFCL_CORTEX_CORE ?? '').trim();
if (recSumCortexLedger && cortexCoreRoot !== '') {
  const cortexModule = await import(
    pathToFileURL(path.join(cortexCoreRoot, 'packages', 'cortex-core', 'dist', 'index.js')).href,
  );
  cortexAlgorithm = bfcl.cortexLedgerAlgorithmFrom(cortexModule);
  cortexAlgorithmSource = 'cortex-core';
}
const rawKvSearchValues = option('--kv-search-values', process.env.OPERON_BFCL_KV_SEARCH_VALUES ?? 'false').trim();
if (rawKvSearchValues !== 'true' && rawKvSearchValues !== 'false') {
  console.error('--kv-search-values must be true or false');
  process.exit(2);
}
const kvSearchValues = rawKvSearchValues === 'true';
const rawKvSearchRank = option('--kv-search-rank', process.env.OPERON_BFCL_KV_SEARCH_RANK ?? 'key').trim();
if (rawKvSearchRank !== 'key' && rawKvSearchRank !== 'value') {
  console.error('--kv-search-rank must be key or value');
  process.exit(2);
}
const kvSearchRank = rawKvSearchRank;
if (kvSearchRank === 'value' && !kvSearchValues) {
  console.error('--kv-search-rank value requires --kv-search-values true');
  process.exit(2);
}
const kvSearchPromptSelected = systemPrompt === bfcl.BFCL_MEMORY_KV_MANAGED_SEARCH_PROMPT
  || systemPrompt === bfcl.BFCL_MEMORY_KV_MANAGED_SEARCH_EXACT_PROMPT;
const kvManagedPromptSelected = systemPrompt === bfcl.BFCL_MEMORY_KV_MANAGED_PROMPT
  || kvSearchPromptSelected;
if (kvPacking !== kvManagedPromptSelected) {
  console.error('kv packing must be enabled exactly when system_prompt is @memory_kv_managed, @memory_kv_managed_search or @memory_kv_managed_search_exact');
  process.exit(2);
}
if (kvSearchValues !== kvSearchPromptSelected) {
  console.error('kv search values must be enabled exactly when system_prompt is @memory_kv_managed_search or @memory_kv_managed_search_exact');
  process.exit(2);
}
if (kvManagedPromptSelected && backendName !== 'memory_kv') {
  console.error('system_prompt @memory_kv_managed, @memory_kv_managed_search or @memory_kv_managed_search_exact requires backend memory_kv');
  process.exit(2);
}
const rawReplayReasoning = option('--replay-reasoning', process.env.OPERON_BFCL_REPLAY_REASONING ?? 'never').trim();
if (rawReplayReasoning !== 'never' && rawReplayReasoning !== 'always') {
  console.error('--replay-reasoning must be never or always');
  process.exit(2);
}
const replayReasoning = rawReplayReasoning === 'always';
const rawLexicalRerank = option('--lexical-rerank', process.env.OPERON_BFCL_LEXICAL_RERANK ?? 'false').trim();
if (!['true', 'false', 'coverage', 'bm25-rrf'].includes(rawLexicalRerank)) {
  console.error('--lexical-rerank must be true, false, coverage or bm25-rrf');
  process.exit(2);
}
const lexicalRerank = rawLexicalRerank === 'true' ? 'coverage'
  : rawLexicalRerank === 'false' ? null : rawLexicalRerank;
const rawEmbedModel = option('--embed-model', process.env.OPERON_EMBED_MODEL ?? '').trim();
let embedModel = null;
let embedProvider = null;
let embedService = null;
let embedKey = '';
if (backendName === 'memory_vector') {
  embedModel = rawEmbedModel;
  if (embedModel === '' || embedModel === 'hashed') {
    embedModel = 'hashed-ngram';
    embedProvider = 'hashed';
    embedService = pkg.createHashedEmbedding();
  } else {
    embedKey = process.env.ZHIPU_API_KEY ?? process.env.OPERON_EMBED_API_KEY ?? '';
    embedProvider = 'zhipu';
    if (embedKey.trim() !== '') {
      const rawEmbedMax = option('--embed-max-total-tokens', process.env.OPERON_EMBED_MAX_TOTAL_TOKENS ?? '');
      const embedOptions = {
        model: embedModel,
        baseUrl: option('--embed-base-url', process.env.OPERON_EMBED_BASE_URL ?? 'https://open.bigmodel.cn/api/paas/v4'),
        apiKey: embedKey,
      };
      if (rawEmbedMax !== '') embedOptions.maxTotalTokens = positiveInt('embedMaxTotalTokens', rawEmbedMax);
      // Pace embedding calls below the provider's limit: one outstanding
      // request and 60 requests per minute, with additive-decrease cooldowns
      // on any 429 so retries do not amplify the throttle.
      embedOptions.rateLimiter = pkg.createRequestGovernor({
        maxRequests: 60, windowMs: 60000, maxConcurrent: 1,
      });
      embedService = pkg.createEmbeddingClient(embedOptions);
    }
  }
}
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
  backend: backendName,
  category: CATEGORY,
  scenarios,
  limitPerScenario,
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
  replayReasoning,
  vectorPacking,
  kvPacking,
  recSumPacking,
  recSumCortexLedger,
  cortexAlgorithmSource,
  kvSearchValues,
  kvSearchRank,
  lexicalRerank,
  toolChoice,
  embedModel,
  embedProvider,
  counts: { prereq: prereqItems.length, tests: testItems.length, scenarios: testCounts, prereqScenarios: prereqCounts },
  functionDocs: docRows.length,
};

let report;
if (apiKey.trim() === '') {
  report = {
    schema: 'operon.benchmark.bfcl-agentic/v1',
    status: 'not-run',
    reason: 'DEEPSEEK_API_KEY is not set',
    config,
    arm: null,
  };
} else if (backendName === 'memory_vector' && embedService === null) {
  report = {
    schema: 'operon.benchmark.bfcl-agentic/v1',
    status: 'not-run',
    reason: 'ZHIPU_API_KEY is not set for the memory_vector embedding model',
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
  const arm = await bfcl.runBfclAgenticArm({
    client,
    items,
    scenarios,
    limitPerScenario,
    systemPrompt,
    toolChoice,
    replayReasoning,
    vectorPacking,
    kvPacking,
    recSumPacking,
    recSumCortexLedger,
    ...(cortexAlgorithm === null ? {} : { cortexAlgorithm }),
    kvSearchValues,
    kvSearchRank,
    lexicalRerank,
    ...(embedService === null ? {} : { embed: embedService.embed }),
  });
  report = { schema: 'operon.benchmark.bfcl-agentic/v1', status: 'completed', config, arm };
}

const serialized = `${JSON.stringify(report, null, 2)}\n`;
if (apiKey.trim() !== '' && serialized.includes(apiKey.trim())) {
  throw new Error('refusing to write report: API key appeared in serialized output');
}
if (embedKey.trim() !== '' && serialized.includes(embedKey.trim())) {
  throw new Error('refusing to write report: embedding API key appeared in serialized output');
}
if (outFile !== null) fs.writeFileSync(outFile, serialized);
process.stdout.write(serialized);
