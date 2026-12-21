// Provider-agnostic solution-path judge for RESTBench-style tasks.
//
// RESTBench's original protocol judges whether the produced answer satisfies the
// user instruction; without live upstream APIs this layer cannot score a final
// answer, so this judge measures the narrower, explicitly labelled question:
// does the predicted API path achieve the same goal as the gold path? The judge
// is an ordinary chat client behind the same budget as the planner, and tasks
// with no prediction are scored incorrect without spending a model call.

import { API_SKILL_ERRORS, PlannerError, inputError, isObject, deepFreeze } from './internal.mjs';
import { normalizeRestBenchSolution } from './restbench.mjs';
import { extractJsonObject } from './chat.mjs';

export const API_SKILL_JUDGE_SCHEMA = 'operon.apiskill.judge/v1';
export const JUDGE_VERDICTS = Object.freeze(['correct', 'incorrect']);
export const JUDGE_MODES = Object.freeze(['path', 'answer']);

const JUDGE_SYSTEM = 'You are a strict benchmark judge for API-planning tasks. '
  + 'Decide whether the predicted API call path would achieve the same goal as the reference path for the user instruction. '
  + 'Reply with one JSON object only: {"verdict":"correct"|"incorrect","reason":"short explanation"}. '
  + 'Do not judge wording; judge whether the outcome and side effects of the predicted path match the reference.';

const ANSWER_JUDGE_SYSTEM = 'You are a strict benchmark judge for API-using tasks. '
  + 'Decide whether the final answer produced by an agent satisfies the user instruction. '
  + 'Reply with one JSON object only: {"verdict":"correct"|"incorrect","reason":"short explanation"}. '
  + 'Judge the outcome the answer states, not its wording; an answer that is evasive, contradicts itself '
  + 'or ignores a stated constraint is incorrect.';

/** The fixed system prompts a judge descriptor hashes. */
export const JUDGE_PROMPTS = Object.freeze({ path: JUDGE_SYSTEM, answer: ANSWER_JUDGE_SYSTEM });

/** Resolve a judge mode; the only modes are `path` (default) and `answer`. */
export function resolveJudgeMode(mode) {
  if (mode === undefined) return 'path';
  if (!JUDGE_MODES.includes(mode)) throw inputError(`judge mode ${String(mode)} is not path or answer`);
  return mode;
}

function resolveMode(options) {
  if (options === undefined) return 'path';
  if (!isObject(options)) throw inputError('judge options must be an object');
  return resolveJudgeMode(options.mode);
}

/** Validate judge tasks and return `{ id, task }` pairs with string ids. */
export function validateJudgeTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw inputError('evaluateRestBenchWithJudge needs at least one task');
  }
  const seen = new Set();
  return tasks.map((task) => {
    if (!isObject(task) || (typeof task.id !== 'string' && typeof task.id !== 'number')) {
      throw inputError('judge task needs an id');
    }
    const id = String(task.id);
    if (id === '' || seen.has(id)) throw inputError(`duplicate or empty judge task id ${id}`);
    seen.add(id);
    if (typeof task.instruction !== 'string' || task.instruction.trim() === '') {
      throw inputError(`judge task ${id} needs a non-empty instruction`);
    }
    return { id, task };
  });
}

/** Select the prediction for a task according to the judge mode. */
export function judgePredictionOf(predictions, id, mode) {
  return mode === 'answer' ? answerOf(predictions, id) : predictionOf(predictions, id);
}

function pathLines(solution) {
  return normalizeRestBenchSolution(solution).map((entry) => `${entry.method} ${entry.path}`);
}

/**
 * Build the chat messages sent to the judge for one task. `options.mode` is
 * `path` (default: does the predicted API path reach the reference goal?) or
 * `answer` (does the final answer satisfy the instruction?).
 */
export function buildJudgeMessages(task, prediction, options) {
  if (!isObject(task) || typeof task.instruction !== 'string' || task.instruction.trim() === '') {
    throw inputError('judge task needs a non-empty instruction');
  }
  const mode = resolveMode(options);
  if (prediction === undefined || prediction === null) {
    throw inputError('judge needs a prediction');
  }
  const payload = mode === 'answer'
    ? {
      instruction: task.instruction,
      finalAnswer: prediction,
      ...(task.answer === undefined ? {} : { referenceAnswer: task.answer }),
    }
    : {
      instruction: task.instruction,
      referencePath: pathLines(task.solution),
      predictedPath: pathLines(prediction),
    };
  return deepFreeze([
    { role: 'system', content: mode === 'answer' ? ANSWER_JUDGE_SYSTEM : JUDGE_SYSTEM },
    { role: 'user', content: JSON.stringify(payload) },
  ]);
}

/** Parse one judge reply into `{ verdict, correct, reason }`. */
export function parseJudgeVerdict(content) {
  const data = extractJsonObject(content);
  if (!isObject(data) || typeof data.verdict !== 'string') {
    throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, 'judge reply has no verdict');
  }
  const verdict = data.verdict.trim().toLowerCase();
  if (!JUDGE_VERDICTS.includes(verdict)) {
    throw new PlannerError(API_SKILL_ERRORS.PLANNER_RESPONSE, `judge verdict ${verdict} is not correct or incorrect`);
  }
  const reason = typeof data.reason === 'string' ? data.reason : '';
  return deepFreeze({ verdict, correct: verdict === 'correct', reason });
}

function predictionOf(predictions, id) {
  if (!Object.prototype.hasOwnProperty.call(predictions, id)) return null;
  const value = predictions[id];
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value.trim() === '' ? null : value;
  if (Array.isArray(value)) return value.length === 0 ? null : value;
  return value;
}

// A final answer may be any JSON value: a number, a boolean, a list or an
// object. Blank strings, non-finite numbers and non-JSON values (functions,
// symbols, bigints) count as no answer rather than consuming a model call.
function answerOf(predictions, id) {
  if (!Object.prototype.hasOwnProperty.call(predictions, id)) return null;
  const value = predictions[id];
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value.trim() === '' ? null : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean' || Array.isArray(value)) return value;
  if (typeof value === 'object') return value;
  return null;
}

/**
 * Judge every task's prediction. Options: `chat` (client from
 * `createChatClient`), `tasks`, `predictions`, `mode` (`path`, the default,
 * compares the predicted API path with the gold path; `answer` judges a final
 * answer against the instruction, the RESTBench success-rate question). Tasks
 * without a prediction are scored incorrect without a model call.
 */
export async function evaluateRestBenchWithJudge(options = {}) {
  if (!isObject(options)) throw inputError('evaluateRestBenchWithJudge needs an options object');
  const { chat } = options;
  const mode = resolveJudgeMode(options.mode);
  const predictions = options.predictions === undefined ? {} : options.predictions;
  if (!isObject(chat) || typeof chat.chat !== 'function') {
    throw inputError('evaluateRestBenchWithJudge needs a chat client');
  }
  if (!isObject(predictions)) {
    throw inputError('evaluateRestBenchWithJudge predictions must be an object');
  }
  const validated = validateJudgeTasks(options.tasks);
  const records = [];
  let judged = 0;
  let correct = 0;
  for (const { id, task } of validated) {
    const prediction = judgePredictionOf(predictions, id, mode);
    if (prediction === null) {
      records.push({ id, verdict: 'incorrect', correct: false, reason: 'no prediction', judged: false });
      continue;
    }
    const messages = buildJudgeMessages(task, prediction, { mode });
    const response = await chat.chat(messages);
    const verdict = parseJudgeVerdict(response.content);
    judged += 1;
    if (verdict.correct) correct += 1;
    records.push({
      id, verdict: verdict.verdict, correct: verdict.correct, reason: verdict.reason, judged: true,
    });
  }
  const total = records.length;
  return deepFreeze({
    schema: API_SKILL_JUDGE_SCHEMA,
    mode,
    total,
    judged,
    correct,
    rate: correct / total,
    judgedRate: judged / total,
    tasks: records,
  });
}
