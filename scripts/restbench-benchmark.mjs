#!/usr/bin/env node
// RESTBench baseline and budgeted model arm.
//
// Reads the public tmdb/spotify OpenAPI documents and gold tasks from
// `--dataset <dir>` (or `RESTBENCH_ROOT`), runs the deterministic composer over
// every task, and optionally runs a provider-agnostic chat planner plus a
// semantic judge when `--llm` / `OPERON_BENCH_LLM=1` and `DEEPSEEK_API_KEY`
// are present. Request and token budgets are explicit and enforced by the chat
// client; the API key is never printed or written to the report.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const pkg = await import(pathToFileURL(path.join(ROOT, 'packages', 'runtime', 'dist', 'skills', 'index.js')).href);
const bench = await import(pathToFileURL(path.join(ROOT, 'benchmarks', 'restbench', 'dist', 'index.js')).href);

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const datasetRoot = option('--dataset', process.env.RESTBENCH_ROOT ?? '/tmp/restbench');
const outFile = option('--out', null);
const runLlm = flag('--llm') || process.env.OPERON_BENCH_LLM === '1';
const runEmbed = flag('--embed') || process.env.OPERON_BENCH_EMBED === '1';
const runAnswer = flag('--answer') || process.env.OPERON_BENCH_ANSWER === '1';
const judgePrefilter = flag('--judge-prefilter') || envBool('OPERON_JUDGE_PREFILTER', false);
const limit = Number(option('--llm-limit', process.env.OPERON_BENCH_LLM_LIMIT ?? '4'));
if (!Number.isInteger(limit) || limit < 1) {
  console.error('--llm-limit must be a positive integer');
  process.exit(2);
}
const answerLimit = Number(option('--answer-limit', process.env.OPERON_ANSWER_LIMIT ?? '5'));
if (!Number.isInteger(answerLimit) || answerLimit < 1) {
  console.error('--answer-limit must be a positive integer');
  process.exit(2);
}

const DATASETS = {
  tmdb: { oas: 'tmdb_oas.json', tasks: 'tmdb.json', expectedOperations: 54, expectedTasks: 100 },
  spotify: { oas: 'spotify_oas.json', tasks: 'spotify.json', expectedOperations: 40, expectedTasks: 57 },
};
const round6 = (value) => Number(Number(value).toFixed(6));

// `--datasets spotify` exists so a diagnostic run can pay for one dataset
// instead of both; the default stays the full benchmark.
function selectDatasets(raw) {
  const names = raw === 'all'
    ? Object.keys(DATASETS)
    : raw.split(',').map((name) => name.trim()).filter((name) => name !== '');
  if (names.length === 0) throw new Error('--datasets needs at least one dataset name');
  for (const name of names) {
    if (!DATASETS[name]) {
      throw new Error(`unknown dataset ${name}; expected ${Object.keys(DATASETS).join(', ')} or all`);
    }
  }
  return [...new Set(names)];
}

const selected = selectDatasets(option('--datasets', process.env.OPERON_BENCH_DATASETS ?? 'all'));

function load(name) {
  const files = DATASETS[name];
  const oas = JSON.parse(fs.readFileSync(path.join(datasetRoot, files.oas), 'utf8'));
  const records = JSON.parse(fs.readFileSync(path.join(datasetRoot, files.tasks), 'utf8'));
  const catalog = pkg.ingestApiSkill({ openapi: [oas] });
  const tasks = bench.restBenchRecordsToTasks(records);
  if (catalog.operations.length !== files.expectedOperations || tasks.length !== files.expectedTasks) {
    throw new Error(`${name}: expected ${files.expectedOperations} operations and ${files.expectedTasks} tasks, got ${catalog.operations.length} and ${tasks.length}`);
  }
  return { catalog, tasks };
}

function deterministic(catalog, tasks) {
  const predictions = {};
  let errors = 0;
  for (const task of tasks) {
    try {
      predictions[task.id] = bench.skillSolutionPaths(pkg.composeSkill({ catalog, task: task.instruction }), catalog);
    } catch {
      errors += 1;
      predictions[task.id] = [];
    }
  }
  return { predictions, errors };
}

function singleOperation(catalog, tasks) {
  const predictions = {};
  for (const task of tasks) {
    const ranked = bench.rankCatalogOperations(catalog, task.instruction);
    const top = ranked[0]?.operationId;
    const op = catalog.operations.find((candidate) => candidate.operationId === top);
    predictions[task.id] = op ? [`${op.method.toUpperCase()} ${op.pathTemplate}`] : [];
  }
  return predictions;
}

function retrievalRecall(catalog, tasks, scoring) {
  const recall = {};
  for (const k of [5, 10, 20]) {
    const r = bench.evaluateRestBenchRecall({ catalog, tasks, topK: k, scoring });
    recall[k] = { meanRecallAtK: round6(r.meanRecallAtK), allGoldAtKRate: round6(r.allGoldAtKRate), mrr: round6(r.mrr) };
  }
  return recall;
}

function summarize(catalog, tasks, predictions) {
  const summary = bench.summarizeRestBench({ tasks, predictions });
  const retrieval = {
    lexical: retrievalRecall(catalog, tasks, 'lexical'),
    bm25: retrievalRecall(catalog, tasks, 'bm25'),
  };
  return {
    total: summary.total,
    exactTemplate: summary.exactTemplate,
    exactShape: summary.exactShape,
    exactShapeRate: round6(summary.exactShapeRate),
    correctPath: summary.correctPath,
    correctPathRate: round6(summary.correctPathRate),
    meanSequenceF1: round6(summary.meanSequenceF1),
    avgPredictedSteps: round6(summary.avgPredictedSteps),
    byGoldLength: summary.byGoldLength,
    recall: retrieval.lexical,
    retrieval,
    predictions,
  };
}

// Rate-limit-aware retry settings, shared by the planner, judge, answer and
// embedding arms. HTTP 429 is a rate limit, not an exhausted account.
function retryConfig(prefix, overrides = {}) {
  const read = (suffix, fallback) => {
    const raw = overrides[suffix] ?? process.env[`OPERON_${prefix}_${suffix}`];
    if (raw === undefined || raw === '') return fallback;
    return Number(raw);
  };
  const maxRetries = read('MAX_RETRIES', 4);
  const baseDelayMs = read('BASE_DELAY_MS', 250);
  const maxDelayMs = read('MAX_DELAY_MS', 8000);
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new Error(`OPERON_${prefix}_MAX_RETRIES must be a non-negative integer`);
  }
  if (!Number.isInteger(baseDelayMs) || baseDelayMs < 0) {
    throw new Error(`OPERON_${prefix}_BASE_DELAY_MS must be a non-negative integer`);
  }
  if (!Number.isInteger(maxDelayMs) || maxDelayMs < 1) {
    throw new Error(`OPERON_${prefix}_MAX_DELAY_MS must be a positive integer`);
  }
  return { maxRetries, baseDelayMs, maxDelayMs };
}

function envBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const normalized = raw.toLowerCase();
  if (['1', 'true', 'yes'].includes(normalized)) return true;
  if (['0', 'false', 'no'].includes(normalized)) return false;
  throw new Error(`${name} must be a boolean`);
}

function armSummary(catalog, tasks, predictions) {
  const summary = bench.summarizeRestBench({ tasks, predictions });
  return {
    total: summary.total,
    exactTemplate: summary.exactTemplate,
    exactShape: summary.exactShape,
    exactShapeRate: round6(summary.exactShapeRate),
    correctPath: summary.correctPath,
    correctPathRate: round6(summary.correctPathRate),
    meanSequenceF1: round6(summary.meanSequenceF1),
    avgPredictedSteps: round6(summary.avgPredictedSteps),
    byGoldLength: summary.byGoldLength,
    scores: summary.tasks,
  };
}

// Judge a slice through either the legacy binary judge or the injectable port
// with a deterministic prefilter. The port path settles exact-shape path
// matches or normalized answer equality without a model call and reports how
// many calls the prefilter saved alongside the judge descriptor digest.
async function judgeSlice(client, tasks, predictions, mode) {
  if (!judgePrefilter) {
    const verdicts = mode === null
      ? await bench.evaluateRestBenchWithJudge({ chat: client, tasks, predictions })
      : await bench.evaluateRestBenchWithJudge({ chat: client, tasks, predictions, mode });
    return {
      verdicts,
      judge: {
        total: verdicts.total, judged: verdicts.judged, correct: verdicts.correct,
        rate: round6(verdicts.rate), judgedRate: round6(verdicts.judgedRate),
      },
    };
  }
  const port = bench.createHeuristicJudgePort({ chat: client });
  const report = await bench.evaluateRestBenchWithJudgePort({
    port,
    tasks,
    predictions,
    prefilter: 'deterministic',
    ...(mode === null ? {} : { mode }),
  });
  return {
    verdicts: report,
    judge: {
      total: report.total, judged: report.judged, correct: report.correct,
      rate: round6(report.rate), judgedRate: round6(report.judgedRate),
      unresolved: report.unresolved, unresolvedRate: round6(report.unresolvedRate),
      prefilter: report.prefilter, sourceCounts: report.sourceCounts, judgeDigest: report.judge.digest,
    },
  };
}

function publicArm(summary) {
  return {
    exactTemplate: summary.exactTemplate,
    exactShape: summary.exactShape,
    exactShapeRate: summary.exactShapeRate,
    correctPath: summary.correctPath,
    correctPathRate: summary.correctPathRate,
    meanSequenceF1: summary.meanSequenceF1,
    avgPredictedSteps: summary.avgPredictedSteps,
    byGoldLength: summary.byGoldLength,
  };
}

async function llmArm(datasets) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) return { status: 'not-run', reason: 'DEEPSEEK_API_KEY is not set' };
  const maxRequests = Number(option('--max-requests', process.env.OPERON_LLM_MAX_REQUESTS ?? String(limit * 4 + 2)));
  const maxTotalTokens = Number(option('--max-total-tokens', process.env.OPERON_LLM_MAX_TOTAL_TOKENS ?? '160000'));
  const perCallTokens = Number(process.env.OPERON_LLM_MAX_TOKENS_PER_CALL ?? '900');
  const temperature = Number(process.env.OPERON_LLM_TEMPERATURE ?? '0');
  const responseFormat = envBool('OPERON_LLM_RESPONSE_FORMAT', true);
  const timeoutMs = Number(process.env.OPERON_LLM_TIMEOUT_MS ?? '45000');
  const maxRepairRounds = Number(option('--max-repair-rounds', process.env.OPERON_LLM_MAX_REPAIR_ROUNDS ?? '0'));
  const repairLimit = pkg.API_SKILL_PLANNER_MAX_REPAIR_ROUNDS;
  if (!Number.isInteger(maxRepairRounds) || maxRepairRounds < 0 || maxRepairRounds > repairLimit) {
    throw new Error(`OPERON_LLM_MAX_REPAIR_ROUNDS must be an integer in [0, ${repairLimit}]`);
  }
  const retry = retryConfig('LLM');
  const client = pkg.createChatClient({
    provider: process.env.OPERON_LLM_PROVIDER ?? 'deepseek',
    model: process.env.OPERON_LLM_MODEL ?? 'deepseek-chat',
    baseUrl: process.env.OPERON_LLM_BASE_URL ?? 'https://api.deepseek.com/v1',
    apiKey,
    timeoutMs,
    maxTokens: perCallTokens,
    temperature,
    responseFormat,
    maxRequests,
    maxTotalTokens,
    ...retry,
  });
  const planner = pkg.createChatPlanner(client, {
    provider: client.provider,
    maxTokens: perCallTokens,
  });
  // Keep the structural part of the last rejected proposal (method, path and
  // operationId per step) so a validation failure can be classified later
  // without guessing; nothing outside those fields is recorded.
  const proposalSummary = (value) => {
    try {
      if (value && typeof value === 'object' && Array.isArray(value.steps)) {
        return {
          steps: value.steps.slice(0, 12).map((step) => (step && typeof step === 'object'
            ? {
              stepId: step.stepId ?? null, operationId: step.operationId ?? null,
              method: step.method ?? null, path: step.path ?? null,
            }
            : { value: String(step).slice(0, 80) })),
        };
      }
      return { raw: String(JSON.stringify(value)).slice(0, 300) };
    } catch {
      return { raw: String(value).slice(0, 300) };
    }
  };
  let lastProposal = null;
  const capturedPlanner = {
    provider: planner.provider,
    model: planner.model ?? null,
    propose: async (request) => {
      const candidate = await planner.propose(request);
      lastProposal = candidate;
      return candidate;
    },
    repair: async (input) => {
      const candidate = await planner.repair(input);
      lastProposal = candidate;
      return candidate;
    },
  };
  const arms = {};
  for (const [name, data] of Object.entries(datasets)) {
    const slice = data.tasks.slice(0, limit);
    const base = deterministic(data.catalog, slice);
    // Three arms from one planner pass (no extra model calls):
    //   deterministic: the lexical composer for every task;
    //   llmOnly: planner documents only, an invalid proposal predicts nothing;
    //   hybrid: an invalid proposal falls back to the deterministic composer.
    const llmPredictions = {};
    const hybridPredictions = {};
    const acceptedIds = new Set();
    let plannerAccepted = 0;
    let plannerFallback = 0;
    let plannerRepaired = 0;
    let plannerReflected = 0;
    let plannerRepairRounds = 0;
    const errorCodes = [];
    const errorMessages = [];
    const taskErrors = new Map();
    const rejectedProposals = new Map();
    const rejectProposal = (task, code, message) => {
      plannerFallback += 1;
      errorCodes.push(code);
      errorMessages.push(String(message ?? '').slice(0, 300));
      taskErrors.set(String(task.id), { code, message: String(message ?? '').slice(0, 300) });
      rejectedProposals.set(String(task.id), proposalSummary(lastProposal));
      llmPredictions[task.id] = [];
      hybridPredictions[task.id] = base.predictions[task.id] ?? [];
    };
    for (const task of slice) {
      lastProposal = null;
      const result = await pkg.planSkill({
        catalog: data.catalog, task: task.instruction, planner: capturedPlanner, maxRepairRounds,
      });
      plannerRepairRounds += result.repairRounds;
      if (result.source === 'planner') {
        try {
          const paths = bench.skillSolutionPaths(result.skill, data.catalog);
          plannerAccepted += 1;
          plannerRepaired += result.repairs.length;
          if (result.repairRounds > 0) plannerReflected += 1;
          acceptedIds.add(String(task.id));
          llmPredictions[task.id] = paths;
          hybridPredictions[task.id] = paths;
        } catch (error) {
          rejectProposal(task, error?.code ?? 'E_APISKILL_INPUT', error?.message ?? error);
        }
      } else {
        rejectProposal(task, result.errors?.[0]?.code ?? 'E_UNKNOWN', result.errors?.[0]?.message);
      }
    }
    const llmOnlySummary = armSummary(data.catalog, slice, llmPredictions);
    const hybridSummary = armSummary(data.catalog, slice, hybridPredictions);
    const baseSummary = armSummary(data.catalog, slice, base.predictions);
    const deltaOf = (summary) => {
      const result = bench.bootstrapPairedDelta(
        summary.scores.map((taskScore, index) => taskScore.sequenceF1 - baseSummary.scores[index].sequenceF1),
        { resamples: 1000, seed: `apibench-llm:${name}` },
      );
      return { mean: round6(result.mean), ci95: result.ci.map(round6), p: round6(result.p), raw: result };
    };
    const llmOnlyDelta = deltaOf(llmOnlySummary);
    const hybridDelta = deltaOf(hybridSummary);
    let judge = null;
    let judgeLlmOnly = null;
    let verdicts = null;
    try {
      const judged = await judgeSlice(client, slice, hybridPredictions, null);
      verdicts = judged.verdicts;
      judge = judged.judge;
      // A rejected proposal has no prediction in the LLM-only arm, so it is
      // incorrect without another judge call; accepted tasks reuse the verdict.
      const acceptedVerdicts = verdicts.tasks.filter((record) => acceptedIds.has(String(record.id)));
      const judgedAccepted = acceptedVerdicts.filter((record) => record.judged).length;
      const correctAccepted = acceptedVerdicts.filter((record) => record.correct).length;
      judgeLlmOnly = {
        total: verdicts.total,
        judged: judgedAccepted,
        correct: correctAccepted,
        rate: round6(verdicts.total === 0 ? 0 : correctAccepted / verdicts.total),
        judgedRate: round6(verdicts.total === 0 ? 0 : judgedAccepted / verdicts.total),
      };
    } catch (error) {
      const failure = { error: error?.code ?? String(error).slice(0, 120) };
      judge = failure;
      judgeLlmOnly = failure;
    }
    // Per-task evidence: the aggregate numbers say an arm lost, these rows say
    // on which task and why (gold and predicted paths, validation error, judge
    // verdict and reason). No prompts, credentials or chain-of-thought.
    const pathsOf = (value) => {
      if (!Array.isArray(value) || value.length === 0) return [];
      try {
        return bench.normalizeRestBenchSolution(value);
      } catch {
        return value.map(String);
      }
    };
    const taskDetails = slice.map((task, index) => {
      const id = String(task.id);
      const verdict = verdicts?.tasks?.[index] ?? null;
      return {
        id,
        gold: pathsOf(task.solution),
        accepted: acceptedIds.has(id),
        prediction: pathsOf(llmPredictions[id]),
        deterministic: pathsOf(base.predictions[id]),
        error: taskErrors.get(id) ?? null,
        proposal: rejectedProposals.get(id) ?? null,
        judge: verdict === null ? null : {
          judged: verdict.judged === true,
          verdict: verdict.verdict,
          correct: verdict.correct === true,
          reason: String(verdict.reason ?? '').slice(0, 200),
        },
      };
    });
    arms[name] = {
      n: slice.length,
      plannerAccepted,
      plannerFallback,
      plannerRepaired,
      plannerReflected,
      plannerRepairRounds,
      errorCodes: [...new Set(errorCodes)].sort(),
      errorMessages: [...new Set(errorMessages)].slice(0, 3),
      deterministic: publicArm(baseSummary),
      llmOnly: publicArm(llmOnlySummary),
      hybrid: publicArm(hybridSummary),
      llm: publicArm(hybridSummary),
      deltaMean: hybridDelta.mean,
      deltaCi: hybridDelta.ci95,
      p: hybridDelta.p,
      hybridDelta: { mean: hybridDelta.mean, ci95: hybridDelta.ci95, p: hybridDelta.p },
      llmOnlyDelta: { mean: llmOnlyDelta.mean, ci95: llmOnlyDelta.ci95, p: llmOnlyDelta.p },
      judge,
      judgeLlmOnly,
      taskDetails,
    };
  }
  return {
    status: 'measured', limit, maxRequests, maxTotalTokens,
    budget: { maxTokensPerCall: perCallTokens, timeoutMs, temperature, responseFormat, maxRepairRounds, ...retry },
    stats: client.stats(), arms,
  };
}

async function embedArm(datasets) {
  const apiKey = process.env.OPERON_EMBED_API_KEY ?? process.env.ZHIPU_API_KEY;
  if (!apiKey) return { status: 'not-run', reason: 'ZHIPU_API_KEY is not set' };
  const baseUrl = process.env.OPERON_EMBED_BASE_URL ?? 'https://open.bigmodel.cn/api/paas/v4';
  const model = process.env.OPERON_EMBED_MODEL ?? 'embedding-3';
  const rawBudget = process.env.OPERON_EMBED_MAX_TOTAL_TOKENS;
  const maxTotalTokens = rawBudget === undefined || rawBudget === '' ? undefined : Number(rawBudget);
  const timeoutMs = Number(process.env.OPERON_EMBED_TIMEOUT_MS ?? '30000');
  const retry = retryConfig('EMBED');
  // Pace embedding calls below the provider's limit: one outstanding request
  // and 60 requests per minute, with additive-decrease cooldowns on any 429.
  const governor = pkg.createRequestGovernor({
    maxRequests: 60, windowMs: 60000, maxConcurrent: 1,
  });
  const client = pkg.createEmbeddingClient({
    baseUrl, model, apiKey, maxBatch: 64, timeoutMs,
    ...retry,
    rateLimiter: governor,
    ...(maxTotalTokens === undefined ? {} : { maxTotalTokens }),
  });
  // The provider client is called only for texts not yet embedded, so the
  // catalog documents and instructions are paid for once even though three
  // top-k evaluations replay the same ranking.
  const vectorsByText = new Map();
  const embed = async (texts) => {
    const missing = [...new Set(texts.filter((text) => !vectorsByText.has(text)))];
    if (missing.length > 0) {
      const fresh = await client.embed(missing);
      for (let at = 0; at < missing.length; at += 1) vectorsByText.set(missing[at], fresh[at]);
    }
    return texts.map((text) => vectorsByText.get(text));
  };
  const arms = {};
  for (const [name, data] of Object.entries(datasets)) {
    const { catalog, tasks } = data;
    const scores = { lexical: {}, bm25: {}, hybrid: {} };
    let taskDetails = null;
    for (const topK of [5, 10, 20]) {
      for (const scoring of ['lexical', 'bm25']) {
        scores[scoring][topK] = bench.evaluateRestBenchRecall({ catalog, tasks, topK, scoring });
      }
      const report = await bench.evaluateRestBenchHybridRecall({ catalog, tasks, embed, topK });
      scores.hybrid[topK] = report;
      if (topK === 20) {
        taskDetails = report.tasks.map((task) => ({ ...task, ranked: task.ranked.slice(0, 5) }));
      }
    }
    const retrieval = Object.fromEntries(Object.entries(scores).map(([scoring, byK]) => [scoring,
      Object.fromEntries(Object.entries(byK).map(([topK, report]) => [topK, {
        meanRecallAtK: round6(report.meanRecallAtK),
        allGoldAtKRate: round6(report.allGoldAtKRate),
        mrr: round6(report.mrr),
      }]))]));
    arms[name] = {
      tasks: tasks.length,
      model,
      retrieval,
      hybridDeltaAt20: {
        vsBm25: round6(scores.hybrid[20].meanRecallAtK - scores.bm25[20].meanRecallAtK),
        vsLexical: round6(scores.hybrid[20].meanRecallAtK - scores.lexical[20].meanRecallAtK),
      },
      taskDetails,
    };
  }
  return {
    status: 'measured',
    model,
    budget: { maxTotalTokens: maxTotalTokens ?? null, timeoutMs, ...retry },
    governor: governor.stats(),
    stats: client.stats(),
    arms,
  };
}

async function answerArm(datasets) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) return { status: 'not-run', reason: 'DEEPSEEK_API_KEY is not set' };
  const baseFor = (name) => {
    const specific = process.env[`OPERON_ANSWER_BASE_URL_${name.toUpperCase()}`];
    if (specific !== undefined && specific !== '') return specific;
    const shared = process.env.OPERON_ANSWER_BASE_URL;
    return shared === undefined || shared === '' ? null : shared;
  };
  if (Object.keys(datasets).every((name) => baseFor(name) === null)) {
    return { status: 'not-run', reason: 'OPERON_ANSWER_BASE_URL is not set' };
  }
  const positive = (value, label) => {
    if (!Number.isInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
    return value;
  };
  const maxSteps = positive(Number(process.env.OPERON_ANSWER_MAX_STEPS ?? '6'), 'OPERON_ANSWER_MAX_STEPS');
  const perCallTokens = positive(Number(process.env.OPERON_ANSWER_MAX_TOKENS_PER_CALL ?? '700'), 'OPERON_ANSWER_MAX_TOKENS_PER_CALL');
  const temperature = Number(process.env.OPERON_LLM_TEMPERATURE ?? '0');
  const responseFormat = envBool('OPERON_LLM_RESPONSE_FORMAT', true);
  const timeoutMs = positive(Number(process.env.OPERON_LLM_TIMEOUT_MS ?? '45000'), 'OPERON_LLM_TIMEOUT_MS');
  const maxRequests = positive(Number(option('--answer-max-requests',
    process.env.OPERON_ANSWER_MAX_REQUESTS ?? String(answerLimit * (maxSteps + 1)))), 'OPERON_ANSWER_MAX_REQUESTS');
  const maxTotalTokens = positive(Number(process.env.OPERON_ANSWER_MAX_TOTAL_TOKENS ?? '120000'), 'OPERON_ANSWER_MAX_TOTAL_TOKENS');
  const maxObservationChars = positive(Number(process.env.OPERON_ANSWER_MAX_OBSERVATION_CHARS ?? '4000'), 'OPERON_ANSWER_MAX_OBSERVATION_CHARS');
  const executorTimeoutMs = positive(Number(process.env.OPERON_ANSWER_TIMEOUT_MS ?? '15000'), 'OPERON_ANSWER_TIMEOUT_MS');
  const maxResponseBytes = positive(Number(process.env.OPERON_ANSWER_MAX_RESPONSE_BYTES ?? '65536'), 'OPERON_ANSWER_MAX_RESPONSE_BYTES');
  const retry = retryConfig('LLM');
  const client = pkg.createChatClient({
    provider: process.env.OPERON_LLM_PROVIDER ?? 'deepseek',
    model: process.env.OPERON_LLM_MODEL ?? 'deepseek-chat',
    baseUrl: process.env.OPERON_LLM_BASE_URL ?? 'https://api.deepseek.com/v1',
    apiKey,
    timeoutMs,
    maxTokens: perCallTokens,
    temperature,
    responseFormat,
    maxRequests,
    maxTotalTokens,
    ...retry,
  });
  const answerKey = process.env.OPERON_ANSWER_API_KEY;
  const authHeaders = {};
  let defaultQuery = null;
  if (answerKey !== undefined && answerKey !== '') {
    const queryParam = process.env.OPERON_ANSWER_QUERY_PARAM;
    if (queryParam !== undefined && queryParam !== '') {
      defaultQuery = { [queryParam]: answerKey };
    } else {
      const headerName = process.env.OPERON_ANSWER_AUTH_HEADER ?? 'Authorization';
      const scheme = process.env.OPERON_ANSWER_AUTH_SCHEME ?? 'Bearer';
      authHeaders[headerName] = scheme === '' ? answerKey : `${scheme} ${answerKey}`;
    }
  }
  const arms = {};
  for (const [name, data] of Object.entries(datasets)) {
    const baseUrl = baseFor(name);
    if (baseUrl === null) {
      arms[name] = { status: 'not-run', reason: `OPERON_ANSWER_BASE_URL is not set for ${name}` };
      continue;
    }
    const slice = data.tasks.slice(0, answerLimit);
    const executor = bench.createCatalogHttpExecutor({
      catalog: data.catalog,
      baseUrl,
      ...(Object.keys(authHeaders).length > 0 ? { headers: authHeaders } : {}),
      ...(defaultQuery === null ? {} : { defaultQuery }),
      timeoutMs: executorTimeoutMs,
      maxResponseBytes,
    });
    const predictions = {};
    const taskDetails = [];
    let abort = null;
    for (const task of slice) {
      try {
        const episode = await bench.runRestBenchAnswerEpisode({
          client,
          catalog: data.catalog,
          task,
          execute: executor.execute,
          maxSteps,
          maxObservationChars,
        });
        if (episode.answered) predictions[task.id] = episode.answer;
        taskDetails.push({
          id: String(task.id),
          answered: episode.answered,
          stopReason: episode.stopReason,
          modelCalls: episode.modelCalls,
          toolCalls: episode.toolCalls,
          toolErrors: episode.toolErrors,
          invalidActions: episode.invalidActions,
          steps: episode.steps,
          answerPreview: episode.answered ? JSON.stringify(episode.answer).slice(0, 240) : null,
        });
      } catch (error) {
        abort = { code: error?.code ?? 'E_UNKNOWN', message: String(error?.message ?? error).slice(0, 300) };
        taskDetails.push({ id: String(task.id), answered: false, stopReason: 'error', error: abort });
        break;
      }
    }
    let judge = null;
    if (taskDetails.some((detail) => detail.answered)) {
      try {
        const judged = await judgeSlice(client, slice, predictions, 'answer');
        const verdicts = judged.verdicts;
        for (let index = 0; index < slice.length; index += 1) {
          const detail = taskDetails[index];
          if (detail !== undefined) {
            const verdict = verdicts.tasks[index];
            detail.judge = verdict === undefined ? null : {
              judged: verdict.judged === true,
              verdict: verdict.verdict,
              correct: verdict.correct === true,
              reason: String(verdict.reason ?? '').slice(0, 200),
            };
          }
        }
        judge = judged.judge;
      } catch (error) {
        judge = { error: error?.code ?? String(error).slice(0, 120) };
      }
    } else if (abort === null) {
      judge = { total: slice.length, judged: 0, correct: 0, rate: 0, judgedRate: 0 };
    }
    const answered = taskDetails.filter((detail) => detail.answered === true).length;
    const correct = taskDetails.filter((detail) => detail.judge?.correct === true).length;
    arms[name] = {
      tasks: slice.length,
      attempted: taskDetails.length,
      answered,
      answeredRate: round6(answered / slice.length),
      correct,
      successRate: round6(correct / slice.length),
      abort,
      judge,
      taskDetails,
    };
  }
  return {
    status: 'measured',
    limit: answerLimit,
    maxSteps,
    budget: {
      maxRequests, maxTotalTokens, maxTokensPerCall: perCallTokens, temperature,
      responseFormat, timeoutMs, maxObservationChars, executorTimeoutMs, maxResponseBytes, ...retry,
    },
    stats: client.stats(),
    arms,
  };
}

if (!fs.existsSync(datasetRoot)) {
  console.error(`dataset directory not found: ${datasetRoot}`);
  process.exit(2);
}

const datasets = Object.fromEntries(selected.map((name) => [name, load(name)]));
const report = {
  schema: 'operon.restbench.benchmark/v1',
  datasetRoot,
  deterministic: {},
};
for (const [name, data] of Object.entries(datasets)) {
  const base = deterministic(data.catalog, data.tasks);
  const full = summarize(data.catalog, data.tasks, base.predictions);
  const singlePredictions = singleOperation(data.catalog, data.tasks);
  const single = summarize(data.catalog, data.tasks, singlePredictions);
  const baseScores = bench.summarizeRestBench({ tasks: data.tasks, predictions: base.predictions }).tasks;
  const singleScores = bench.summarizeRestBench({ tasks: data.tasks, predictions: singlePredictions }).tasks;
  const sequenceDelta = bench.bootstrapPairedDelta(
    baseScores.map((taskScore, index) => taskScore.sequenceF1 - singleScores[index].sequenceF1),
    { resamples: 2000, seed: `apibench-sequence:${name}` },
  );
  report.deterministic[name] = {
    operations: data.catalog.operations.length,
    tasks: data.tasks.length,
    compositionErrors: base.errors,
    exactTemplate: full.exactTemplate,
    exactShape: full.exactShape,
    exactShapeRate: full.exactShapeRate,
    correctPath: full.correctPath,
    correctPathRate: full.correctPathRate,
    meanSequenceF1: full.meanSequenceF1,
    avgPredictedSteps: full.avgPredictedSteps,
    byGoldLength: full.byGoldLength,
    recall: full.recall,
    retrieval: full.retrieval,
    singleOperation: {
      exactShape: single.exactShape,
      meanSequenceF1: single.meanSequenceF1,
    },
    sequenceF1Delta: { mean: round6(sequenceDelta.mean), ci95: sequenceDelta.ci.map(round6), p: round6(sequenceDelta.p) },
  };
}
if (runLlm) {
  report.llm = await llmArm(datasets);
}
if (runEmbed) {
  try {
    report.embed = await embedArm(datasets);
  } catch (error) {
    report.embed = {
      status: 'error',
      error: error?.code ?? 'E_UNKNOWN',
      message: String(error?.message ?? error).slice(0, 300),
    };
  }
}
if (runAnswer) {
  try {
    report.answer = await answerArm(datasets);
  } catch (error) {
    report.answer = {
      status: 'error',
      error: error?.code ?? 'E_UNKNOWN',
      message: String(error?.message ?? error).slice(0, 300),
    };
  }
}

const text = `${JSON.stringify(report, null, 2)}\n`;
if (outFile !== null) {
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  fs.writeFileSync(outFile, text);
}
const compact = Object.fromEntries(Object.entries(report.deterministic).map(([name, d]) => [name, {
  operations: d.operations,
  tasks: d.tasks,
  exactShape: d.exactShape,
  meanSequenceF1: d.meanSequenceF1,
  recallAt20: d.recall[20].meanRecallAtK,
  retrievalAt20: {
    lexical: d.retrieval.lexical[20].meanRecallAtK,
    bm25: d.retrieval.bm25[20].meanRecallAtK,
  },
  sequenceF1Delta: d.sequenceF1Delta,
}]));
console.log(JSON.stringify({ deterministic: compact, llm: report.llm ? {
  status: report.llm.status,
  stats: report.llm.stats ?? null,
  arms: report.llm.arms ? Object.fromEntries(Object.entries(report.llm.arms).map(([name, arm]) => {
    const { taskDetails, ...summary } = arm;
    return [name, summary];
  })) : null,
} : null, embed: report.embed ? {
  status: report.embed.status,
  reason: report.embed.reason ?? null,
  error: report.embed.error ?? null,
  message: report.embed.message ?? null,
  stats: report.embed.stats ?? null,
  budget: report.embed.budget ?? null,
  arms: report.embed.arms ? Object.fromEntries(Object.entries(report.embed.arms).map(([name, arm]) => {
    const { taskDetails, ...summary } = arm;
    return [name, summary];
  })) : null,
} : null, answer: report.answer ? {
  status: report.answer.status,
  reason: report.answer.reason ?? null,
  error: report.answer.error ?? null,
  message: report.answer.message ?? null,
  stats: report.answer.stats ?? null,
  budget: report.answer.budget ?? null,
  arms: report.answer.arms ? Object.fromEntries(Object.entries(report.answer.arms).map(([name, arm]) => {
    if (arm.status === 'not-run') return [name, arm];
    const { taskDetails, ...summary } = arm;
    return [name, summary];
  })) : null,
} : null }, null, 2));
if (report.embed?.status === 'error') {
  console.error(`embedding arm failed: ${report.embed.error}: ${report.embed.message}`);
  process.exitCode = 1;
}
if (report.answer?.status === 'error') {
  console.error(`answer arm failed: ${report.answer.error}: ${report.answer.message}`);
  process.exitCode = 1;
}
