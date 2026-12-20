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
const pkg = await import(pathToFileURL(path.join(ROOT, 'packages', 'skills', 'src', 'index.mjs')).href);

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const datasetRoot = option('--dataset', process.env.RESTBENCH_ROOT ?? '/tmp/restbench');
const outFile = option('--out', null);
const runLlm = flag('--llm') || process.env.OPERON_BENCH_LLM === '1';
const limit = Number(option('--llm-limit', process.env.OPERON_BENCH_LLM_LIMIT ?? '4'));
if (!Number.isInteger(limit) || limit < 1) {
  console.error('--llm-limit must be a positive integer');
  process.exit(2);
}

const DATASETS = {
  tmdb: { oas: 'tmdb_oas.json', tasks: 'tmdb.json', expectedOperations: 54, expectedTasks: 100 },
  spotify: { oas: 'spotify_oas.json', tasks: 'spotify.json', expectedOperations: 40, expectedTasks: 57 },
};
const round6 = (value) => Number(Number(value).toFixed(6));

function load(name) {
  const files = DATASETS[name];
  const oas = JSON.parse(fs.readFileSync(path.join(datasetRoot, files.oas), 'utf8'));
  const records = JSON.parse(fs.readFileSync(path.join(datasetRoot, files.tasks), 'utf8'));
  const catalog = pkg.ingestApiSkill({ openapi: [oas] });
  const tasks = pkg.restBenchRecordsToTasks(records);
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
      predictions[task.id] = pkg.skillSolutionPaths(pkg.composeSkill({ catalog, task: task.instruction }), catalog);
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
    const ranked = pkg.rankCatalogOperations(catalog, task.instruction);
    const top = ranked[0]?.operationId;
    const op = catalog.operations.find((candidate) => candidate.operationId === top);
    predictions[task.id] = op ? [`${op.method.toUpperCase()} ${op.pathTemplate}`] : [];
  }
  return predictions;
}

function summarize(catalog, tasks, predictions) {
  const summary = pkg.summarizeRestBench({ tasks, predictions });
  const recall = {};
  for (const k of [5, 10, 20]) {
    const r = pkg.evaluateRestBenchRecall({ catalog, tasks, topK: k });
    recall[k] = { meanRecallAtK: round6(r.meanRecallAtK), allGoldAtKRate: round6(r.allGoldAtKRate), mrr: round6(r.mrr) };
  }
  return {
    total: summary.total,
    exactTemplate: summary.exactTemplate,
    exactShape: summary.exactShape,
    exactShapeRate: round6(summary.exactShapeRate),
    meanSequenceF1: round6(summary.meanSequenceF1),
    avgPredictedSteps: round6(summary.avgPredictedSteps),
    byGoldLength: summary.byGoldLength,
    recall,
    predictions,
  };
}

async function llmArm(datasets) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) return { status: 'not-run', reason: 'DEEPSEEK_API_KEY is not set' };
  const maxRequests = Number(option('--max-requests', process.env.OPERON_LLM_MAX_REQUESTS ?? String(limit * 4 + 2)));
  const maxTotalTokens = Number(option('--max-total-tokens', process.env.OPERON_LLM_MAX_TOTAL_TOKENS ?? '160000'));
  const perCallTokens = Number(process.env.OPERON_LLM_MAX_TOKENS_PER_CALL ?? '900');
  const client = pkg.createChatClient({
    provider: process.env.OPERON_LLM_PROVIDER ?? 'deepseek',
    model: process.env.OPERON_LLM_MODEL ?? 'deepseek-chat',
    baseUrl: process.env.OPERON_LLM_BASE_URL ?? 'https://api.deepseek.com/v1',
    apiKey,
    timeoutMs: Number(process.env.OPERON_LLM_TIMEOUT_MS ?? '45000'),
    maxTokens: perCallTokens,
    maxRequests,
    maxTotalTokens,
  });
  const planner = pkg.createChatPlanner(client, {
    provider: client.provider,
    systemPrompt: 'You are an API skill planner. Return one JSON object matching the requested skill schema. Use only operationIds from the catalog, bind inputs and earlier step outputs with template expressions, and never write inline code, credentials or literal secrets.',
    maxTokens: perCallTokens,
  });
  const arms = {};
  for (const [name, data] of Object.entries(datasets)) {
    const slice = data.tasks.slice(0, limit);
    const base = deterministic(data.catalog, slice);
    const predictions = {};
    let plannerAccepted = 0;
    let plannerFallback = 0;
    const errorCodes = [];
    for (const task of slice) {
      const result = await pkg.planSkill({ catalog: data.catalog, task: task.instruction, planner });
      if (result.source === 'planner') {
        try {
          predictions[task.id] = pkg.skillSolutionPaths(result.skill, data.catalog);
          plannerAccepted += 1;
        } catch (error) {
          plannerFallback += 1;
          errorCodes.push(error?.code ?? 'E_APISKILL_INPUT');
          predictions[task.id] = base.predictions[task.id] ?? [];
        }
      } else {
        plannerFallback += 1;
        errorCodes.push(result.errors?.[0]?.code ?? 'E_UNKNOWN');
        predictions[task.id] = base.predictions[task.id] ?? [];
      }
    }
    const llmSummary = summarize(data.catalog, slice, predictions);
    const baseSummary = summarize(data.catalog, slice, base.predictions);
    const llmScores = pkg.summarizeRestBench({ tasks: slice, predictions }).tasks;
    const baseScores = pkg.summarizeRestBench({ tasks: slice, predictions: base.predictions }).tasks;
    const delta = pkg.bootstrapPairedDelta(
      llmScores.map((taskScore, index) => taskScore.sequenceF1 - baseScores[index].sequenceF1),
      { resamples: 1000, seed: `apibench-llm:${name}` },
    );
    let judge = null;
    try {
      const verdicts = await pkg.evaluateRestBenchWithJudge({ chat: client, tasks: slice, predictions });
      judge = {
        total: verdicts.total, judged: verdicts.judged, correct: verdicts.correct,
        rate: round6(verdicts.rate), judgedRate: round6(verdicts.judgedRate),
      };
    } catch (error) {
      judge = { error: error?.code ?? String(error).slice(0, 120) };
    }
    arms[name] = {
      n: slice.length,
      plannerAccepted,
      plannerFallback,
      errorCodes: [...new Set(errorCodes)].sort(),
      llm: {
        exactShape: llmSummary.exactShape,
        meanSequenceF1: llmSummary.meanSequenceF1,
        avgPredictedSteps: llmSummary.avgPredictedSteps,
      },
      deterministic: {
        exactShape: baseSummary.exactShape,
        meanSequenceF1: baseSummary.meanSequenceF1,
        avgPredictedSteps: baseSummary.avgPredictedSteps,
      },
      deltaMean: round6(delta.mean),
      deltaCi: delta.ci.map(round6),
      p: round6(delta.p),
      judge,
    };
  }
  return { status: 'measured', limit, maxRequests, maxTotalTokens, stats: client.stats(), arms };
}

if (!fs.existsSync(datasetRoot)) {
  console.error(`dataset directory not found: ${datasetRoot}`);
  process.exit(2);
}

const datasets = Object.fromEntries(Object.keys(DATASETS).map((name) => [name, load(name)]));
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
  const baseScores = pkg.summarizeRestBench({ tasks: data.tasks, predictions: base.predictions }).tasks;
  const singleScores = pkg.summarizeRestBench({ tasks: data.tasks, predictions: singlePredictions }).tasks;
  const sequenceDelta = pkg.bootstrapPairedDelta(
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
    meanSequenceF1: full.meanSequenceF1,
    avgPredictedSteps: full.avgPredictedSteps,
    byGoldLength: full.byGoldLength,
    recall: full.recall,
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
  sequenceF1Delta: d.sequenceF1Delta,
}]));
console.log(JSON.stringify({ deterministic: compact, llm: report.llm ? {
  status: report.llm.status,
  stats: report.llm.stats ?? null,
  arms: report.llm.arms ?? null,
} : null }, null, 2));
