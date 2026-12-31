#!/usr/bin/env node
// Preregistered paired judge experiment (issue #7 G11).
//
// Compares the default binary RESTBench judge port against a host-injected
// declarative evaluator program (microglia.evaluator-program/1) on the same
// items and the same model. The program's rules are scored deterministically
// by the host adapter; the model only extracts observations for both sides.
// Ground truth is Operon's deterministic exactShape comparator. The primary
// endpoint is the task-clustered paired accuracy delta with a 10,000-resample
// bootstrap CI; an unresolved verdict counts as incorrect and its rate is
// reported separately. The API key is read from the environment only and is
// never written to the report.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { evaluatorProgramDigest, judgePortFromMicrogliaProgram } from './evaluator-adapter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const outputPath = option('--out', path.resolve(HERE, 'report.json'));
const datasetRoot = option('--dataset', process.env.RESTBENCH_ROOT ?? '/tmp/restbench');
const preregPath = path.resolve(HERE, 'preregistration.json');
const programPath = path.resolve(HERE, 'evaluator-program.json');

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function resolveOperonRoot() {
  const candidates = [process.env.OPERON_ROOT, REPO_ROOT].filter(Boolean);
  return candidates.find((root) => {
    try {
      return fs.statSync(path.join(root, 'packages', 'runtime', 'dist', 'skills', 'index.js')).isFile();
    } catch {
      return false;
    }
  }) ?? null;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeReport(report) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
}

function mcnemarExact(b, c) {
  const n = b + c;
  if (n === 0) return 1;
  const kMax = Math.min(b, c);
  let cumulative = 0;
  let comb = 1;
  for (let k = 0; k <= kMax; k += 1) {
    if (k > 0) comb = (comb * (n - k + 1)) / k;
    cumulative += comb;
  }
  return Math.min(1, (2 * cumulative) / (2 ** n));
}

async function main() {
  const prereg = readJson(preregPath);
  if (prereg.schema !== 'operon.benchmark.judge-paired-preregistration/1') {
    throw new Error('preregistration schema mismatch');
  }
  const program = readJson(programPath);
  const programDigest = evaluatorProgramDigest(program);
  if (programDigest !== prereg.program.digest) {
    throw new Error(`program digest ${programDigest} does not match preregistered ${prereg.program.digest}`);
  }
  const operonRoot = resolveOperonRoot();
  if (operonRoot === null) throw new Error('no Operon package checkout found; set OPERON_ROOT');
  const pkg = await import(pathToFileURL(path.join(operonRoot, 'packages', 'runtime', 'dist', 'skills', 'index.js')).href);
  const bench = await import(pathToFileURL(path.join(operonRoot, 'benchmarks', 'restbench', 'dist', 'index.js')).href);

  // Verify pinned dataset bytes before selecting tasks.
  const datasets = {};
  for (const [name, spec] of Object.entries(prereg.datasets)) {
    for (const [file, expected] of [[spec.tasksFile, spec.tasksSha256], [spec.oasFile, spec.oasSha256]]) {
      const bytes = fs.readFileSync(path.join(datasetRoot, file));
      const actual = sha256(bytes);
      if (actual !== expected) {
        throw new Error(`${name}/${file} sha256 ${actual} does not match preregistered ${expected}`);
      }
    }
    datasets[name] = {
      spec,
      tasks: bench.restBenchRecordsToTasks(readJson(path.join(datasetRoot, spec.tasksFile))),
    };
  }

  // Build two items per sampled task: the gold path (truth true) and a
  // preregistered negative mutation (truth false), each on its own task id so
  // the evaluator runs one decision per item.
  const items = [];
  const evalTasks = [];
  const predictions = {};
  const swapTaskIds = new Set();
  const swapPerDataset = prereg.swapSubset.expectedItems / 2 / Object.keys(prereg.datasets).length;
  for (const [name, data] of Object.entries(datasets)) {
    const slice = data.tasks.slice(0, data.spec.sampleTasks);
    if (slice.length !== data.spec.sampleTasks) throw new Error(`${name}: fewer tasks than preregistered`);
    slice.forEach((task, index) => {
      const baseId = `${name}:${task.id}`;
      if (index < swapPerDataset) swapTaskIds.add(baseId);
      const gold = bench.normalizeRestBenchSolution(task.solution).map((entry) => `${entry.method} ${entry.path}`);
      const negative = gold.length >= 2
        ? gold.slice(0, -1)
        : [`${gold[0].split(' ')[0]} /__unrelated`];
      if (!bench.scoreRestBenchTask({ solution: task.solution, prediction: gold }).exactShape) {
        throw new Error(`${baseId}: gold prediction is not exactShape`);
      }
      if (bench.scoreRestBenchTask({ solution: task.solution, prediction: negative }).exactShape) {
        throw new Error(`${baseId}: negative prediction unexpectedly exactShape`);
      }
      for (const [suffix, prediction, truth] of [['pos', gold, true], ['neg', negative, false]]) {
        const itemId = `${baseId}#${suffix}`;
        evalTasks.push({ id: itemId, instruction: task.instruction, solution: task.solution });
        predictions[itemId] = prediction;
        items.push({ id: itemId, taskId: baseId, dataset: name, truth, prediction });
      }
    });
  }
  const expectedItems = Object.values(prereg.datasets)
    .reduce((sum, spec) => sum + spec.sampleTasks * prereg.items.perTask, 0);
  if (items.length !== expectedItems) throw new Error(`built ${items.length} items, expected ${expectedItems}`);

  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    const report = {
      schema: 'operon.benchmark.judge-paired-report/1',
      status: 'not-run',
      reason: 'DEEPSEEK_API_KEY is not set in this process',
      programDigest,
      preregistration: { schema: prereg.schema, sha256: sha256(fs.readFileSync(preregPath)) },
      items: items.length,
    };
    writeReport(report);
    console.log(JSON.stringify({ status: report.status, reason: report.reason }));
    return;
  }

  const baseUrl = process.env.OPERON_LLM_BASE_URL ?? 'https://api.deepseek.com/v1';
  const timeoutMs = 45000;
  const seedSpec = prereg.arms.seed;
  const candidateSpec = prereg.arms.candidate;
  const retry = {
    maxRetries: Number(process.env.OPERON_LLM_MAX_RETRIES ?? '4'),
    baseDelayMs: Number(process.env.OPERON_LLM_BASE_DELAY_MS ?? '250'),
    maxDelayMs: Number(process.env.OPERON_LLM_MAX_DELAY_MS ?? '8000'),
  };
  const clientOptions = (spec) => ({
    ...retry,
    provider: 'deepseek',
    model: spec.model,
    baseUrl,
    apiKey,
    timeoutMs,
    maxTokens: spec.maxTokensPerCall,
    temperature: spec.temperature,
    responseFormat: spec.responseFormat,
    maxRequests: spec.maxRequests,
    maxTotalTokens: spec.maxTotalTokens,
  });
  const seedClient = pkg.createChatClient(clientOptions(seedSpec));
  const candidateClient = pkg.createChatClient(clientOptions(candidateSpec));
  const seedPort = bench.createHeuristicJudgePort({ chat: seedClient });
  const candidatePort = judgePortFromMicrogliaProgram(program, {
    chat: candidateClient,
    expectedDigest: prereg.program.digest,
    tieTolerance: candidateSpec.tieTolerance,
  });

  const seedReport = await bench.evaluateRestBenchWithJudgePort({
    port: seedPort, tasks: evalTasks, predictions, mode: 'path', prefilter: seedSpec.prefilter,
  });
  const candidateReport = await bench.evaluateRestBenchWithJudgePort({
    port: candidatePort, tasks: evalTasks, predictions, mode: 'path', prefilter: candidateSpec.prefilter,
  });

  const swapTasks = evalTasks.filter((task) => swapTaskIds.has(task.id.split('#')[0]));
  const swapPredictions = Object.fromEntries(swapTasks.map((task) => [task.id, predictions[task.id]]));
  const swapReport = await bench.evaluateRestBenchWithJudgePort({
    port: candidatePort, tasks: swapTasks, predictions: swapPredictions, mode: 'path',
    prefilter: candidateSpec.prefilter, swapCheck: true,
  });

  const summaryOf = (report, truthById) => {
    let hits = 0;
    const recordById = new Map();
    for (const record of report.tasks) {
      if (!recordById.has(record.id)) recordById.set(record.id, record);
    }
    if (recordById.size !== items.length) {
      throw new Error(`report has ${recordById.size} item records, expected ${items.length}`);
    }
    for (const item of items) {
      const record = recordById.get(item.id);
      const hit = record.verdict === 'correct'
        ? item.truth === true
        : record.verdict === 'incorrect'
          ? item.truth === false
          : false;
      if (hit) hits += 1;
      item[`${truthById}Verdict`] = record.verdict;
      item[`${truthById}Hit`] = hit ? 1 : 0;
    }
    return {
      total: report.total,
      predictedCorrect: report.correct,
      predictedIncorrect: report.incorrect,
      unresolved: report.unresolved,
      hits,
      accuracy: hits / report.total,
      abstainRate: report.unresolved / report.total,
      judgedRate: report.judgedRate,
    };
  };
  const seedSummary = summaryOf(seedReport, 'seed');
  const candidateSummary = summaryOf(candidateReport, 'candidate');

  const taskMap = new Map();
  for (const item of items) {
    if (!taskMap.has(item.taskId)) taskMap.set(item.taskId, []);
    taskMap.get(item.taskId).push(item);
  }
  const taskDeltas = [...taskMap.entries()].map(([taskId, taskItems]) => {
    const seedHits = taskItems.reduce((sum, item) => sum + item.seedHit, 0) / taskItems.length;
    const candidateHits = taskItems.reduce((sum, item) => sum + item.candidateHit, 0) / taskItems.length;
    return { taskId, delta: candidateHits - seedHits };
  });
  const delta = bench.bootstrapPairedDelta(taskDeltas.map((entry) => entry.delta), {
    resamples: 10000, seed: 'judge-paired-20261221', alpha: prereg.endpoints.alpha,
  });

  let b = 0;
  let c = 0;
  for (const item of items) {
    if (item.seedHit === 1 && item.candidateHit === 0) b += 1;
    if (item.seedHit === 0 && item.candidateHit === 1) c += 1;
  }
  const mcnemar = { seedOnlyCorrect: b, candidateOnlyCorrect: c, p: mcnemarExact(b, c) };

  const seedStats = seedClient.stats();
  const candidateStats = candidateClient.stats();
  const swapItems = swapReport.total;
  const swap = {
    items: swapItems,
    checked: swapReport.swap.checked,
    flips: swapReport.swap.flips,
    flipRate: swapReport.swap.flipRate,
    bias: swapReport.swap.bias,
    correct: swapReport.correct,
    incorrect: swapReport.incorrect,
    unresolved: swapReport.unresolved,
  };
  const qualifies = delta.ci[0] > 0
    && candidateSummary.abstainRate <= 0.10
    && seedStats.remainingRequests > 0
    && candidateStats.remainingRequests > 0;
  const report = {
    schema: 'operon.benchmark.judge-paired-report/1',
    status: 'measured',
    preregistration: {
      schema: prereg.schema,
      sha256: sha256(fs.readFileSync(preregPath)),
      mde: prereg.endpoints.mde,
      alpha: prereg.endpoints.alpha,
    },
    program: {
      schema: program.schema,
      id: program.id,
      digest: programDigest,
      note: prereg.program.note,
    },
    model: seedSpec.model,
    baseUrl,
    datasets: Object.fromEntries(Object.entries(prereg.datasets).map(([name, spec]) => [name, {
      sampleTasks: spec.sampleTasks,
      tasksSha256: spec.tasksSha256,
      oasSha256: spec.oasSha256,
    }])),
    n: { tasks: taskMap.size, items: items.length, swapItems },
    ports: { seed: seedPort.digest, candidate: candidatePort.digest },
    arms: {
      seed: { summary: seedSummary, stats: seedStats },
      candidate: { summary: candidateSummary, stats: candidateStats },
    },
    delta: {
      accuracy: candidateSummary.accuracy - seedSummary.accuracy,
      ci95: delta.ci,
      mean: delta.mean,
      resamples: delta.resamples,
      seed: delta.seed,
      alpha: delta.alpha,
      taskClustered: true,
    },
    mcnemar,
    swap,
    decision: qualifies ? 'candidate-qualified-for-calibration-audit' : 'keep-legacy-default',
    notes: [
      'unresolved verdicts count as incorrect for accuracy and are also reported as abstainRate',
      'the host-injected candidate is a declarative program scored deterministically over model-extracted observations, not the output of a finished microglia evolution loop',
      'ground truth is Operon exactShape on the same prediction items',
    ],
    items: items.map((item) => ({
      id: item.id,
      taskId: item.taskId,
      truth: item.truth,
      seedVerdict: item.seedVerdict,
      candidateVerdict: item.candidateVerdict,
    })),
  };
  if (JSON.stringify(report).includes(apiKey)) {
    throw new Error('refusing to write a report containing the API key');
  }
  writeReport(report);
  console.log(JSON.stringify({
    status: report.status,
    items: report.n.items,
    seedAccuracy: seedSummary.accuracy,
    candidateAccuracy: candidateSummary.accuracy,
    delta: report.delta.accuracy,
    ci95: report.delta.ci95,
    abstain: { seed: seedSummary.abstainRate, candidate: candidateSummary.abstainRate },
    swap,
    requests: { seed: seedStats.requests, candidate: candidateStats.requests },
    decision: report.decision,
  }));
}

main().catch((error) => {
  writeReport({
    schema: 'operon.benchmark.judge-paired-report/1',
    status: 'error',
    error: { name: error?.name ?? 'Error', code: error?.code ?? null, message: String(error?.message ?? error) },
  });
  console.error(`judge-paired failed: ${error?.name ?? 'Error'} ${error?.code ?? ''} ${error?.message ?? error}`);
  process.exit(1);
});
