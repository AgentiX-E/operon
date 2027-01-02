#!/usr/bin/env node
// Memory-qa calibration runner (benchmark side, GitHub-hosted runner only).
//
// Reads pinned LoCoMo and/or LongMemEval oracle files, verifies their exact
// bytes, drives the product federation memory facade through `runMemoryQa`
// with a budgeted provider-agnostic DeepSeek chat client, and writes the JSON
// report. The API key is read from the environment only and never appears in
// the report or in printed output.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createChatClient, createEmbeddingClient, createRequestGovernor,
} from '../../packages/runtime/dist/skills/index.js';
import {
  MEMORY_QA_JUDGE_AUDIT_PROBES, MEMORY_QA_SOURCES, createMemoryQaEmbeddingCache, parseJsonText,
  parseLocomo, parseLongMemEval, runMemoryQa, verifySourceBytes,
} from './dist/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const intOption = (name, fallback, min, max) => {
  const raw = option(name, String(fallback));
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
};
const boolOption = (name, fallback) => {
  const raw = option(name, fallback ? 'true' : 'false');
  if (raw !== 'true' && raw !== 'false') throw new Error(`${name} must be true or false`);
  return raw === 'true';
};
const envInt = (name, fallback, min) => {
  const raw = process.env[name];
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`${name} must be an integer >= ${min}`);
  return value;
};

const locomoPath = option('--locomo', null);
const longmemevalPath = option('--longmemeval', null);
if (locomoPath === null && longmemevalPath === null) {
  throw new Error('memory-qa needs --locomo and/or --longmemeval dataset paths');
}
const apiKey = process.env.DEEPSEEK_API_KEY;
if (typeof apiKey !== 'string' || apiKey.trim() === '') {
  throw new Error('DEEPSEEK_API_KEY is required on the runner');
}
const model = option('--model', process.env.OPERON_LLM_MODEL ?? 'deepseek-chat');
const baseUrl = option('--base-url', process.env.OPERON_LLM_BASE_URL ?? 'https://api.deepseek.com/v1');
const temperature = Number(option('--temperature', '0'));
const maxRequests = intOption('--max-requests', 320, 1, 100000);
const maxTotalTokens = intOption('--max-total-tokens', 800000, 1, 100000000);
const outputPath = path.resolve(option('--out', path.join(HERE, 'memory-qa-report.json')));

const chatGovernor = createRequestGovernor({
  maxRequests: envInt('OPERON_LLM_MAX_RPM', 120, 1),
  windowMs: 60000,
  maxConcurrent: envInt('OPERON_LLM_MAX_CONCURRENCY', 2, 1),
});
const chat = createChatClient({
  provider: 'deepseek',
  model,
  baseUrl,
  apiKey,
  temperature,
  responseFormat: false,
  timeoutMs: 60000,
  maxTokens: 256,
  maxRequests,
  maxTotalTokens,
  maxRetries: envInt('OPERON_LLM_MAX_RETRIES', 4, 0),
  baseDelayMs: envInt('OPERON_LLM_BASE_DELAY_MS', 250, 0),
  maxDelayMs: envInt('OPERON_LLM_MAX_DELAY_MS', 8000, 1),
  rateLimiter: chatGovernor,
});

function loadPinned(filePath, sourceName) {
  const bytes = fs.readFileSync(path.resolve(filePath));
  const digest = verifySourceBytes(sourceName, bytes);
  const parsed = parseJsonText(bytes.toString('utf8'), sourceName);
  return { digest, parsed };
}

const readerPrompt = option('--reader-prompt', 'default');
if (readerPrompt !== 'default' && readerPrompt !== 'strict' && readerPrompt !== 'temporal'
  && readerPrompt !== 'cot') {
  throw new Error('--reader-prompt must be default, strict, temporal or cot');
}
const retrievalMode = option('--retrieval-mode', 'lexical');
if (retrievalMode !== 'lexical' && retrievalMode !== 'hybrid') {
  throw new Error('--retrieval-mode must be lexical or hybrid');
}
const retrievalAblation = boolOption('--retrieval-ablation', false);
const rawMemoryBackend = option('--memory-backend', 'federation');
if (rawMemoryBackend !== 'federation' && rawMemoryBackend !== 'cortex-federation'
  && rawMemoryBackend !== 'both') {
  throw new Error('--memory-backend must be federation, cortex-federation or both');
}
const memoryBackend = rawMemoryBackend === 'both' ? 'federation' : rawMemoryBackend;
const memoryBackendAblation = boolOption('--memory-backend-ablation', false)
  || rawMemoryBackend === 'both';
if (memoryBackend === 'cortex-federation' && (retrievalMode === 'hybrid' || retrievalAblation)) {
  throw new Error('--memory-backend cortex-federation does not take --retrieval-mode hybrid or --retrieval-ablation');
}
if (memoryBackendAblation && (retrievalMode === 'hybrid' || retrievalAblation)) {
  throw new Error('--memory-backend-ablation pairs both backends on lexical retrieval and does not take --retrieval-mode hybrid or --retrieval-ablation');
}
const CORTEX_SESSION_NOW = 1_700_000_000_000;
let cortexSessions = null;
if (memoryBackend === 'cortex-federation' || memoryBackendAblation) {
  let cortexMemory;
  try {
    cortexMemory = await import('@agentix-e/cortex-memory');
  } catch (error) {
    throw new Error(`--memory-backend cortex-federation needs @agentix-e/cortex-memory linked: ${String(error)}`);
  }
  const { CortexSessionProvider } = cortexMemory;
  if (typeof CortexSessionProvider !== 'function') {
    throw new Error('@agentix-e/cortex-memory does not export CortexSessionProvider');
  }
  cortexSessions = (owner) => new CortexSessionProvider({
    now: CORTEX_SESSION_NOW,
    label: `cortex-${owner}`,
  });
}
let embedder = null;
let embeddingClient = null;
let embeddingCache = null;
const embeddingModel = option('--embedding-model', process.env.OPERON_EMBED_MODEL ?? 'embedding-3');
if (retrievalMode === 'hybrid' || retrievalAblation) {
  const zhipuKey = process.env.ZHIPU_API_KEY;
  if (typeof zhipuKey !== 'string' || zhipuKey.trim() === '') {
    throw new Error('ZHIPU_API_KEY is required for hybrid retrieval on the runner');
  }
  embeddingClient = createEmbeddingClient({
    model: embeddingModel,
    baseUrl: option('--embedding-base-url', process.env.OPERON_EMBED_BASE_URL ?? 'https://open.bigmodel.cn/api/paas/v4'),
    apiKey: zhipuKey,
    maxBatch: intOption('--embedding-max-batch', 64, 1, 2048),
    maxRetries: envInt('OPERON_EMBED_MAX_RETRIES', 4, 0),
    baseDelayMs: envInt('OPERON_EMBED_BASE_DELAY_MS', 250, 0),
    maxDelayMs: envInt('OPERON_EMBED_MAX_DELAY_MS', 8000, 1),
    timeoutMs: envInt('OPERON_EMBED_TIMEOUT_MS', 30000, 1),
    rateLimiter: createRequestGovernor({
      maxRequests: envInt('OPERON_EMBED_MAX_RPM', 60, 1),
      windowMs: 60000,
      maxConcurrent: envInt('OPERON_EMBED_MAX_CONCURRENCY', 1, 1),
    }),
    maxTotalTokens: intOption('--embedding-max-total-tokens', 1000000, 1, 100000000),
    maxResponseBytes: 8388608,
  });
  const providerEmbedder = { embed: async (texts) => await embeddingClient.embed([...texts]) };
  const embeddingStorePath = option('--embedding-cache', null);
  if (embeddingStorePath === null) {
    embedder = providerEmbedder;
  } else {
    embeddingCache = createMemoryQaEmbeddingCache({
      embedder: providerEmbedder,
      storePath: path.resolve(embeddingStorePath),
      model: embeddingModel,
    });
    embedder = embeddingCache.embedder;
  }
}
const options = {
  chat,
  model,
  maxTextChars: 2000,
  retrievalLimit: intOption('--retrieval-limit', 8, 1, 64),
  readerMaxTokens: intOption('--reader-max-tokens', 96, 1, 2048),
  judgeMaxTokens: intOption('--judge-max-tokens', 8, 1, 128),
  readerPrompt,
  readerPromptAblation: boolOption('--reader-prompt-ablation', false),
  judgeGoldProbe: boolOption('--judge-gold-probe', false),
  retrievalMode,
  retrievalAblation,
  memoryBackend,
  memoryBackendAblation,
  ...(cortexSessions === null ? {} : { cortexSessions }),
  ...(embedder === null ? {} : { embedder }),
};
const baseline = boolOption('--baseline', true);

if (locomoPath !== null) {
  const { parsed } = loadPinned(locomoPath, 'locomo');
  const locomoCategories = option('--locomo-categories', '1,2,3,4,5')
    .split(',')
    .map((piece) => Number(piece.trim()));
  options.locomo = {
    conversations: parseLocomo(parsed),
    limit: intOption('--locomo-limit', 20, 1, 1000),
    categories: locomoCategories,
    baseline,
  };
}
if (longmemevalPath !== null) {
  const { parsed } = loadPinned(longmemevalPath, 'longmemevalOracle');
  options.longmemeval = {
    cases: parseLongMemEval(parsed),
    kuLimit: intOption('--ku-limit', 15, 0, 500),
    absLimit: intOption('--abs-limit', 15, 0, 500),
    // Per-category limits for the remaining four LongMemEval categories (default 0).
    singleSessionUserLimit: intOption('--ssu-limit', 0, 0, 500),
    singleSessionAssistantLimit: intOption('--ssa-limit', 0, 0, 500),
    multiSessionLimit: intOption('--ms-limit', 0, 0, 500),
    temporalReasoningLimit: intOption('--tr-limit', 0, 0, 500),
    baseline,
  };
}

const report = await runMemoryQa(options);
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
const embeddingCacheStats = embeddingCache === null ? null : embeddingCache.stats();
const embeddingCacheFlush = embeddingCache === null ? null : embeddingCache.flush();
const summary = {
  schema: report.schema,
  memory: {
    backend: memoryBackend,
    backendAblation: memoryBackendAblation,
    alternateBackend: memoryBackendAblation
      ? (memoryBackend === 'federation' ? 'cortex-federation' : 'federation')
      : null,
    cortexSessionNow: memoryBackend === 'cortex-federation' || memoryBackendAblation ? CORTEX_SESSION_NOW : null,
  },
  retrieval: {
    mode: retrievalMode,
    ablation: retrievalAblation,
    embedding: embeddingClient === null ? null : embeddingClient.stats(),
  },
  embeddingCache: embeddingCacheStats === null ? null : {
    stats: embeddingCacheStats,
    flush: embeddingCacheFlush,
  },
  datasetPins: {
    locomo: MEMORY_QA_SOURCES.locomo.sha256,
    longmemevalOracle: MEMORY_QA_SOURCES.longmemevalOracle.sha256,
  },
  judgeAuditProbes: MEMORY_QA_JUDGE_AUDIT_PROBES.length,
  locomo: report.locomo === null ? null : {
    sampleN: report.locomo.sampleN,
    meanF1: report.locomo.meanF1,
    exactRate: report.locomo.exact.rate,
    exactWilson95: report.locomo.exact.wilson95,
    meanEvidenceRecall: report.locomo.meanEvidenceRecall,
    abstention: report.locomo.abstention,
    answerableAbstained: report.locomo.answerableAbstained,
    unanswerableAnswered: report.locomo.unanswerableAnswered,
    readerPromptAblation: report.locomo.readerPromptAblation,
    retrievalAblation: report.locomo.retrievalAblation,
    backendAblation: report.locomo.backendAblation,
    baseline: report.locomo.baseline,
    paired: report.locomo.paired,
  },
  longmemeval: report.longmemeval === null ? null : {
    sampleN: report.longmemeval.sampleN,
    overall: report.longmemeval.overall,
    categories: report.longmemeval.categories,
    knowledgeUpdate: report.longmemeval.knowledgeUpdate,
    abstention: report.longmemeval.abstention,
    meanSessionRecall: report.longmemeval.meanSessionRecall,
    judgeAudit: report.longmemeval.judgeAudit,
    judgeInvalid: report.longmemeval.judgeInvalid,
    judgeDisagreements: report.longmemeval.judgeDisagreements,
    judgeAcceptedTokenMismatch: report.longmemeval.judgeAcceptedTokenMismatch,
    judgeRejectedTokenMatch: report.longmemeval.judgeRejectedTokenMatch,
    answerableFalseAbstention: report.longmemeval.answerableFalseAbstention,
    abstentionOverAnswered: report.longmemeval.abstentionOverAnswered,
    judgeGoldAcceptance: report.longmemeval.judgeGoldAcceptance,
    readerPromptAblation: report.longmemeval.readerPromptAblation,
    retrievalAblation: report.longmemeval.retrievalAblation,
    backendAblation: report.longmemeval.backendAblation,
    baseline: report.longmemeval.baseline,
    paired: report.longmemeval.paired,
  },
  usage: report.usage,
  reportPath: outputPath,
};
console.log(JSON.stringify(summary, null, 2));
