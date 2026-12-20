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

const JUDGE_SYSTEM = 'You are a strict benchmark judge for API-planning tasks. '
  + 'Decide whether the predicted API call path would achieve the same goal as the reference path for the user instruction. '
  + 'Reply with one JSON object only: {"verdict":"correct"|"incorrect","reason":"short explanation"}. '
  + 'Do not judge wording; judge whether the outcome and side effects of the predicted path match the reference.';

function pathLines(solution) {
  return normalizeRestBenchSolution(solution).map((entry) => `${entry.method} ${entry.path}`);
}

/** Build the chat messages sent to the judge for one task. */
export function buildJudgeMessages(task, prediction) {
  if (!isObject(task) || typeof task.instruction !== 'string' || task.instruction.trim() === '') {
    throw inputError('judge task needs a non-empty instruction');
  }
  if (prediction === undefined || prediction === null) {
    throw inputError('judge needs a prediction');
  }
  const payload = {
    instruction: task.instruction,
    referencePath: pathLines(task.solution),
    predictedPath: pathLines(prediction),
  };
  return deepFreeze([
    { role: 'system', content: JUDGE_SYSTEM },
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

/**
 * Judge every task's predicted path against its gold path. Options: `chat`
 * (client from `createChatClient`), `tasks`, `predictions`. Tasks without a
 * prediction are scored incorrect without a model call.
 */
export async function evaluateRestBenchWithJudge(options = {}) {
  if (!isObject(options)) throw inputError('evaluateRestBenchWithJudge needs an options object');
  const { chat, tasks } = options;
  const predictions = options.predictions === undefined ? {} : options.predictions;
  if (!isObject(chat) || typeof chat.chat !== 'function') {
    throw inputError('evaluateRestBenchWithJudge needs a chat client');
  }
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw inputError('evaluateRestBenchWithJudge needs at least one task');
  }
  if (!isObject(predictions)) {
    throw inputError('evaluateRestBenchWithJudge predictions must be an object');
  }
  const seen = new Set();
  const validated = tasks.map((task) => {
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
  const records = [];
  let judged = 0;
  let correct = 0;
  for (const { id, task } of validated) {
    const prediction = predictionOf(predictions, id);
    if (prediction === null) {
      records.push({ id, verdict: 'incorrect', correct: false, reason: 'no prediction', judged: false });
      continue;
    }
    const messages = buildJudgeMessages(task, prediction);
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
    total,
    judged,
    correct,
    rate: correct / total,
    judgedRate: judged / total,
    tasks: records,
  });
}
