// RESTBench scoring utilities: normalize gold and predicted solution paths to
// `(METHOD, path shape)` pairs, test whether the gold path is a subsequence
// of the prediction (Correct Path Rate), test exact sequence equality, and
// aggregate the per-task delta against the gold solution length.

import { inputError, isObject } from './internal.mjs';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function requireMethod(value) {
  const method = typeof value === 'string' ? value.toUpperCase() : '';
  if (!HTTP_METHODS.has(method)) throw inputError(`unsupported RESTBench method ${value}`);
  return method;
}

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

function cleanPath(value) {
  if (typeof value !== 'string') throw inputError('RESTBench path must be a string');
  let text = value.trim();
  const query = text.indexOf('?');
  if (query !== -1) text = text.slice(0, query);
  text = collapseBraces(text);
  while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1);
  if (text === '' || !text.startsWith('/')) throw inputError('RESTBench path must start with /');
  return text;
}

/** Normalize one solution-path entry (string or `{method, path}`) to `{method, path}`. */
export function normalizeRestBenchPath(entry) {
  if (typeof entry === 'string') {
    const text = entry.trim().replace(/^\d+\.\s*/, '');
    const gap = text.indexOf(' ');
    if (gap === -1) throw inputError('RESTBench path entry needs a method and a path');
    return {
      method: requireMethod(text.slice(0, gap)),
      path: cleanPath(text.slice(gap + 1)),
    };
  }
  if (isObject(entry)) {
    return { method: requireMethod(entry.method), path: cleanPath(entry.path) };
  }
  throw inputError('RESTBench path entry must be a string or an object');
}

/** Normalize a solution (array of entries or newline-separated string). */
export function normalizeRestBenchSolution(solution) {
  if (typeof solution === 'string') {
    const lines = solution.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
    if (lines.length === 0) throw inputError('RESTBench solution is empty');
    return lines.map(normalizeRestBenchPath);
  }
  if (Array.isArray(solution)) {
    if (solution.length === 0) throw inputError('RESTBench solution is empty');
    return solution.map(normalizeRestBenchPath);
  }
  throw inputError('RESTBench solution must be a string or an array');
}

function samePath(left, right) {
  return left.method === right.method && left.path === right.path;
}

/** True when `gold` is a subsequence of `predicted` (order preserved, gaps allowed). */
export function isSubsequence(gold, predicted) {
  let at = 0;
  for (const entry of predicted) {
    if (at < gold.length && samePath(gold[at], entry)) at += 1;
  }
  return at === gold.length;
}

/**
 * Score predictions against RESTBench tasks. Options: tasks
 * (`[{ id, instruction?, solution }]`) and predictions (`{ [id]: solution }`).
 */
export function evaluateRestBench(options = {}) {
  if (!isObject(options)) throw inputError('evaluateRestBench expects an options object');
  const { tasks, predictions } = options;
  if (!Array.isArray(tasks) || tasks.length === 0) throw inputError('evaluateRestBench needs at least one task');
  if (!isObject(predictions)) throw inputError('evaluateRestBench needs predictions');
  const seen = new Set();
  const records = [];
  let correct = 0;
  let exact = 0;
  let deltaSum = 0;
  for (const task of tasks) {
    if (!isObject(task) || (typeof task.id !== 'string' && typeof task.id !== 'number')) {
      throw inputError('RESTBench task needs an id');
    }
    const id = String(task.id);
    if (id === '' || seen.has(id)) throw inputError(`duplicate or empty RESTBench task id ${id}`);
    seen.add(id);
    const gold = normalizeRestBenchSolution(task.solution);
    let predicted = [];
    if (hasOwn(predictions, id) && predictions[id] !== undefined) {
      const value = predictions[id];
      const empty = (Array.isArray(value) && value.length === 0)
        || (typeof value === 'string' && value.trim() === '');
      if (!empty) predicted = normalizeRestBenchSolution(value);
    }
    const correctPath = isSubsequence(gold, predicted);
    const isExact = gold.length === predicted.length
      && gold.every((entry, index) => samePath(entry, predicted[index]));
    const delta = predicted.length - gold.length;
    if (correctPath) correct += 1;
    if (isExact) exact += 1;
    deltaSum += delta;
    records.push({
      id, goldSteps: gold.length, predictedSteps: predicted.length, correctPath, exact: isExact, delta,
    });
  }
  const total = tasks.length;
  return {
    total,
    correctPath: correct,
    correctPathRate: correct / total,
    exactPath: exact,
    exactPathRate: exact / total,
    averageDelta: deltaSum / total,
    tasks: records,
  };
}
