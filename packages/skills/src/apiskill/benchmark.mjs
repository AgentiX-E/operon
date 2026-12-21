// RESTBench shape scoring, stratified summaries and paired bootstrap intervals.
//
// RESTBench gold solutions are `METHOD /path` sequences. These helpers measure
// three deterministic views of a prediction against the gold path: exact
// template equality, exact shape equality (path parameters collapsed to `{}`)
// and sequence F1 over shapes, then stratify by gold length so a planner that
// only handles one-step tasks cannot hide behind an average. `bootstrapPairedDelta`
// resamples per-task deltas with a seeded generator so a reported interval is
// recomputable from the published seed.

import { inputError, isObject, deepFreeze } from './internal.mjs';
import { normalizeRestBenchSolution } from './restbench.mjs';
import { positiveIntOption } from './chat.mjs';

export const RESTBENCH_BENCHMARK_SCHEMA = 'operon.apiskill.benchmark/v1';

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function collapseBraces(text) {
  let out = '';
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf('{', at);
    if (open === -1) {
      out += text.slice(at);
      break;
    }
    const close = text.indexOf('}', open + 1);
    if (close === -1) {
      out += text.slice(at);
      break;
    }
    out += text.slice(at, open) + '{}';
    at = close + 1;
  }
  return out;
}

const BENCH_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

function cleanBenchPath(value, collapse) {
  if (typeof value !== 'string') throw inputError('RESTBench path must be a string');
  let text = value.trim();
  const query = text.indexOf('?');
  if (query !== -1) text = text.slice(0, query);
  if (collapse) text = collapseBraces(text);
  while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1);
  if (text === '' || !text.startsWith('/')) throw inputError('RESTBench path must start with /');
  return text;
}

function benchEntries(solution, collapse) {
  const raw = typeof solution === 'string'
    ? solution.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
    : (Array.isArray(solution) ? solution : null);
  if (raw === null) throw inputError('RESTBench solution must be a string or an array');
  if (raw.length === 0) throw inputError('RESTBench solution is empty');
  return raw.map((entry) => {
    if (typeof entry === 'string') {
      const text = entry.trim().replace(/^\d+\.\s*/, '');
      const gap = text.indexOf(' ');
      if (gap === -1) throw inputError('RESTBench path entry needs a method and a path');
      const method = text.slice(0, gap).toUpperCase();
      if (!BENCH_METHODS.has(method)) throw inputError(`unsupported RESTBench method ${method}`);
      return `${method} ${cleanBenchPath(text.slice(gap + 1), collapse)}`;
    }
    if (isObject(entry)) {
      const method = typeof entry.method === 'string' ? entry.method.toUpperCase() : '';
      if (!BENCH_METHODS.has(method)) throw inputError(`unsupported RESTBench method ${entry.method}`);
      return `${method} ${cleanBenchPath(entry.path, collapse)}`;
    }
    throw inputError('RESTBench path entry must be a string or an object');
  });
}

function lcsLength(left, right) {
  const rows = left.length;
  const cols = right.length;
  let previous = new Array(cols + 1).fill(0);
  for (let row = 1; row <= rows; row += 1) {
    const current = new Array(cols + 1).fill(0);
    for (let col = 1; col <= cols; col += 1) {
      current[col] = left[row - 1] === right[col - 1]
        ? previous[col - 1] + 1
        : Math.max(previous[col], current[col - 1]);
    }
    previous = current;
  }
  return previous[cols];
}

function emptyPrediction(value) {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim() === '';
  return Array.isArray(value) && value.length === 0;
}

/**
 * Score one prediction against one gold solution. `prediction` may be omitted
 * (zero predicted steps). Returns template/shape equality and sequence F1.
 */
export function scoreRestBenchTask(options = {}) {
  if (!isObject(options)) throw inputError('scoreRestBenchTask needs an options object');
  const { solution, prediction } = options;
  const gold = benchEntries(solution, false);
  const predicted = emptyPrediction(prediction) ? [] : benchEntries(prediction, false);
  const goldShapes = benchEntries(solution, true);
  const predictedShapes = emptyPrediction(prediction) ? [] : benchEntries(prediction, true);
  const exactTemplate = gold.length === predicted.length
    && gold.every((entry, index) => entry === predicted[index]);
  const exactShape = goldShapes.length === predictedShapes.length
    && goldShapes.every((entry, index) => entry === predictedShapes[index]);
  const lcs = lcsLength(goldShapes, predictedShapes);
  const denominator = goldShapes.length + predictedShapes.length;
  const sequenceF1 = (2 * lcs) / denominator;
  return deepFreeze({
    goldSteps: gold.length,
    predictedSteps: predicted.length,
    exactTemplate,
    exactShape,
    sequenceF1,
    goldShapes,
    predictedShapes,
  });
}

/**
 * Normalize raw RESTBench records (`{ query, solution, idx? }`) into the task
 * shape the rest of the layer consumes (`{ id, instruction, solution }`).
 */
export function restBenchRecordsToTasks(records) {
  if (!Array.isArray(records) || records.length === 0) {
    throw inputError('restBenchRecordsToTasks needs at least one record');
  }
  const seen = new Set();
  const tasks = records.map((record, index) => {
    if (!isObject(record)) throw inputError(`RESTBench record ${index} must be an object`);
    const instruction = typeof record.query === 'string' ? record.query : record.instruction;
    if (typeof instruction !== 'string' || instruction.trim() === '') {
      throw inputError(`RESTBench record ${index} needs a non-empty query`);
    }
    const id = record.idx === undefined ? String(index + 1) : String(record.idx);
    if (id === '' || seen.has(id)) throw inputError(`duplicate or empty RESTBench task id ${id}`);
    seen.add(id);
    normalizeRestBenchSolution(record.solution);
    return { id, instruction, solution: record.solution };
  });
  return deepFreeze(tasks);
}

function lengthBucket(goldSteps) {
  return goldSteps >= 4 ? '4+' : String(goldSteps);
}

function aggregate(bucket) {
  const rate = bucket.exactShape / bucket.n;
  return {
    n: bucket.n,
    exactTemplate: bucket.exactTemplate,
    exactShape: bucket.exactShape,
    exactShapeRate: rate,
    meanSequenceF1: bucket.f1Sum / bucket.n,
  };
}

/**
 * Summarize predictions over RESTBench-style tasks (`{ id, instruction,
 * solution }`) with exact template/shape rates, mean sequence F1 and a
 * `byGoldLength` stratification. Predictions are `{ [id]: solution }` and a
 * missing or empty prediction counts as zero steps.
 */
export function summarizeRestBench(options = {}) {
  if (!isObject(options)) throw inputError('summarizeRestBench needs an options object');
  const { tasks } = options;
  const predictions = options.predictions === undefined ? {} : options.predictions;
  const sources = options.sources === undefined ? {} : options.sources;
  const judgeDigest = options.judgeDigest === undefined ? null : options.judgeDigest;
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw inputError('summarizeRestBench needs at least one task');
  }
  if (!isObject(predictions)) throw inputError('summarizeRestBench predictions must be an object');
  if (!isObject(sources)) throw inputError('summarizeRestBench sources must be an object');
  if (judgeDigest !== null && (typeof judgeDigest !== 'string' || judgeDigest.trim() === '')) {
    throw inputError('summarizeRestBench judgeDigest must be a non-empty string');
  }
  const seen = new Set();
  const records = [];
  const strata = new Map();
  const sourceCounts = { deterministic: 0, judge: 0, none: 0, unspecified: 0 };
  let exactTemplate = 0;
  let exactShape = 0;
  let f1Sum = 0;
  let predictedSum = 0;
  let goldSum = 0;
  for (const task of tasks) {
    if (!isObject(task) || (typeof task.id !== 'string' && typeof task.id !== 'number')) {
      throw inputError('RESTBench task needs an id');
    }
    const id = String(task.id);
    if (id === '' || seen.has(id)) throw inputError(`duplicate or empty RESTBench task id ${id}`);
    seen.add(id);
    if (typeof task.instruction !== 'string' || task.instruction.trim() === '') {
      throw inputError(`RESTBench task ${id} needs a non-empty instruction`);
    }
    const prediction = Object.prototype.hasOwnProperty.call(predictions, id)
      ? predictions[id] : undefined;
    const score = scoreRestBenchTask({ solution: task.solution, prediction });
    if (score.exactTemplate) exactTemplate += 1;
    if (score.exactShape) exactShape += 1;
    const source = hasOwn(sources, id) ? sources[id] : 'unspecified';
    if (!hasOwn(sourceCounts, source)) {
      throw inputError(`summarizeRestBench source ${String(source)} is not a known provenance`);
    }
    sourceCounts[source] += 1;
    f1Sum += score.sequenceF1;
    predictedSum += score.predictedSteps;
    goldSum += score.goldSteps;
    const key = lengthBucket(score.goldSteps);
    const bucket = strata.get(key) ?? { n: 0, exactTemplate: 0, exactShape: 0, f1Sum: 0 };
    bucket.n += 1;
    if (score.exactTemplate) bucket.exactTemplate += 1;
    if (score.exactShape) bucket.exactShape += 1;
    bucket.f1Sum += score.sequenceF1;
    strata.set(key, bucket);
    records.push({
      id,
      goldSteps: score.goldSteps,
      predictedSteps: score.predictedSteps,
      exactTemplate: score.exactTemplate,
      exactShape: score.exactShape,
      sequenceF1: score.sequenceF1,
    });
  }
  const byGoldLength = {};
  for (const key of ['1', '2', '3', '4+']) {
    const bucket = strata.get(key);
    if (bucket !== undefined) byGoldLength[key] = aggregate(bucket);
  }
  const total = tasks.length;
  return deepFreeze({
    schema: RESTBENCH_BENCHMARK_SCHEMA,
    total,
    exactTemplate,
    exactTemplateRate: exactTemplate / total,
    exactShape,
    exactShapeRate: exactShape / total,
    meanSequenceF1: f1Sum / total,
    avgPredictedSteps: predictedSum / total,
    avgGoldSteps: goldSum / total,
    judgeDigest,
    sourceCounts,
    byGoldLength,
    tasks: records,
  });
}

/** Map a skill's steps to `METHOD /pathTemplate` strings via its catalog. */
export function skillSolutionPaths(skill, catalog) {
  if (!isObject(skill) || !Array.isArray(skill.steps) || skill.steps.length === 0) {
    throw inputError('skillSolutionPaths needs a skill with at least one step');
  }
  if (!isObject(catalog) || !Array.isArray(catalog.operations)) {
    throw inputError('skillSolutionPaths needs an API catalog');
  }
  const byId = new Map();
  for (const operation of catalog.operations) {
    if (isObject(operation) && typeof operation.operationId === 'string'
      && typeof operation.method === 'string' && typeof operation.pathTemplate === 'string') {
      byId.set(operation.operationId, `${operation.method.toUpperCase()} ${operation.pathTemplate}`);
    }
  }
  const paths = skill.steps.map((step) => {
    const id = isObject(step) ? step.operationId : undefined;
    if (typeof id !== 'string' || !byId.has(id)) {
      throw inputError(`skill step operationId ${String(id)} is not in the catalog`);
    }
    return byId.get(id);
  });
  return deepFreeze(paths);
}

function seedState(seed) {
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

function nextRandom(state) {
  const next = (state + 0x6D2B79F5) >>> 0;
  let mixed = next;
  mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
  mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
  return { value: ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296, state: next };
}

function quantile(sorted, fraction) {
  if (sorted.length === 1) return sorted[0];
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/**
 * Seeded paired bootstrap over per-task deltas. Returns the mean, a percentile
 * CI at `1 - alpha` and a two-sided p-value from the resampled mass at or
 * beyond zero. The same inputs and seed always return the same interval.
 */
export function bootstrapPairedDelta(values, options = {}) {
  if (!Array.isArray(values) || values.length === 0
    || !values.every((value) => typeof value === 'number' && Number.isFinite(value))) {
    throw inputError('bootstrapPairedDelta needs a non-empty array of finite numbers');
  }
  if (!isObject(options)) throw inputError('bootstrapPairedDelta options must be an object');
  const resamples = positiveIntOption(options.resamples === undefined ? 2000 : options.resamples, 'resamples');
  const seed = options.seed === undefined ? 'restbench' : options.seed;
  if (typeof seed !== 'string' || seed.trim() === '') throw inputError('seed must be a non-empty string');
  const alpha = options.alpha === undefined ? 0.05 : options.alpha;
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw inputError('alpha must be a number in (0, 1)');
  }
  const n = values.length;
  const mean = values.reduce((sum, value) => sum + value, 0) / n;
  let state = seedState(seed);
  const means = [];
  let atOrBelow = 0;
  let atOrAbove = 0;
  for (let sample = 0; sample < resamples; sample += 1) {
    let sum = 0;
    for (let pick = 0; pick < n; pick += 1) {
      const next = nextRandom(state);
      state = next.state;
      sum += values[Math.floor(next.value * n)];
    }
    const resampled = sum / n;
    means.push(resampled);
    if (resampled <= 0) atOrBelow += 1;
    if (resampled >= 0) atOrAbove += 1;
  }
  means.sort((left, right) => left - right);
  const p = Math.min(1, 2 * Math.min(atOrBelow / resamples, atOrAbove / resamples));
  return deepFreeze({
    schema: RESTBENCH_BENCHMARK_SCHEMA,
    n,
    mean,
    resamples,
    seed,
    alpha,
    ci: [quantile(means, alpha / 2), quantile(means, 1 - alpha / 2)],
    p,
  });
}
