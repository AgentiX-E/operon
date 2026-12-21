// Injectable judge port for RESTBench-style evaluations.
//
// The port is a versioned, digest-addressed scoring interface. The default
// adapter keeps the original binary judge prompt byte-identical; a host may
// inject a calibrated evaluator adapter that can answer `unresolved` instead of
// forcing a binary guess. Operon gates never treat `unresolved` as a pass and
// never let a port become the release authority: the port returns a decision,
// and the audit gate in this module decides whether a release may cite it.

import { JUDGE_ERRORS } from '@agentix-e/operon-specs';
import { ApiSkillError, inputError, isObject, deepFreeze } from './internal.mjs';
import { canonical, hash } from '../hash.mjs';
import {
  JUDGE_VERDICTS, JUDGE_MODES, JUDGE_PROMPTS, buildJudgeMessages, parseJudgeVerdict,
  resolveJudgeMode, validateJudgeTasks, judgePredictionOf,
} from './judge.mjs';
import { normalizeRestBenchSolution } from './restbench.mjs';
import { scoreRestBenchTask } from './benchmark.mjs';

export const JUDGE_PORT_VERSION = 'operon.apiskill.judge-port/1';
export const JUDGE_PORT_VERDICTS = Object.freeze(['correct', 'incorrect', 'unresolved']);
export const JUDGE_PORT_EVAL_SCHEMA = 'operon.apiskill.judge-port-eval/v1';
export const JUDGE_AUDIT_DEFAULTS = Object.freeze({
  minKappa: 0.7,
  minAuditN: 30,
  maxPositionFlipRate: 0.1,
  maxFalseAcceptUpper: 0.1,
  requireSignificance: true,
});

/** Typed judge-port failure (`E_JUDGE_*` codes). */
export class JudgeError extends ApiSkillError {
  constructor(code, message, details = {}) {
    super(code, message, details);
    this.name = 'JudgeError';
  }
}

function portDescriptor(source) {
  return {
    schema: JUDGE_PORT_VERSION,
    id: source.id,
    promptVersion: source.promptVersion,
    promptTemplateHash: source.promptTemplateHash,
    modes: [...source.modes],
    outputs: [...source.outputs],
  };
}

/** SHA-256 of the canonical port descriptor. */
export function judgePortDigest(descriptor) {
  if (!isObject(descriptor)) {
    throw new JudgeError(JUDGE_ERRORS.E_JUDGE_PORT_INVALID, 'judge descriptor must be an object');
  }
  return hash(descriptor);
}

/**
 * Validate an injected port and verify that its digest recomputes from its
 * public descriptor. Returns a frozen copy; the caller cannot mutate it later.
 */
export function adoptJudgePort(port) {
  const fail = (message) => { throw new JudgeError(JUDGE_ERRORS.E_JUDGE_PORT_INVALID, message); };
  if (!isObject(port)) fail('judge port must be an object');
  if (typeof port.id !== 'string' || port.id.trim() === '') fail('judge port needs a non-empty id');
  if (typeof port.promptVersion !== 'string' || port.promptVersion.trim() === '') fail('judge port needs a promptVersion');
  if (typeof port.promptTemplateHash !== 'string' || !/^[0-9a-f]{64}$/.test(port.promptTemplateHash)) {
    fail('judge port needs a sha256 promptTemplateHash');
  }
  if (!Array.isArray(port.modes) || port.modes.length === 0
    || !port.modes.every((mode) => JUDGE_MODES.includes(mode)) || new Set(port.modes).size !== port.modes.length) {
    fail('judge port modes must be a non-empty unique subset of path/answer');
  }
  if (!Array.isArray(port.outputs) || port.outputs.length === 0
    || !port.outputs.every((output) => JUDGE_PORT_VERDICTS.includes(output))
    || new Set(port.outputs).size !== port.outputs.length) {
    fail('judge port outputs must be unique verdict names');
  }
  if (typeof port.decide !== 'function') fail('judge port needs a decide function');
  if (typeof port.digest !== 'string' || port.digest !== hash(portDescriptor(port))) {
    fail('judge port digest does not match its descriptor');
  }
  return Object.freeze({
    id: port.id,
    promptVersion: port.promptVersion,
    promptTemplateHash: port.promptTemplateHash,
    modes: Object.freeze([...port.modes]),
    outputs: Object.freeze([...port.outputs]),
    digest: port.digest,
    decide: port.decide,
  });
}

/**
 * Default provider-agnostic judge port. It wraps the original binary judge
 * prompt and verdict parser; `decide(task, prediction, { mode, swap })`
 * optionally swaps the two compared sides for position-bias checks.
 */
export function createHeuristicJudgePort(options = {}) {
  if (!isObject(options)) throw inputError('createHeuristicJudgePort needs an options object');
  const { chat } = options;
  if (!isObject(chat) || typeof chat.chat !== 'function') {
    throw inputError('heuristic judge port needs a chat client');
  }
  const id = options.id === undefined ? 'operon.apiskill.heuristic' : options.id;
  const promptVersion = options.promptVersion === undefined ? 'v1' : options.promptVersion;
  const descriptor = {
    schema: JUDGE_PORT_VERSION,
    id,
    promptVersion,
    promptTemplateHash: hash(JUDGE_PROMPTS),
    modes: [...JUDGE_MODES],
    outputs: [...JUDGE_VERDICTS],
  };
  const digest = judgePortDigest(descriptor);
  const judge = Object.freeze({ id, digest, promptVersion });
  const port = {
    ...descriptor,
    digest,
    async decide(task, prediction, context = {}) {
      if (!isObject(context)) throw inputError('judge context must be an object');
      const mode = context.mode;
      const swap = context.swap === true;
      let judgedTask = task;
      let judgedPrediction = prediction;
      if (swap) {
        if (mode === 'answer') {
          if (task?.answer !== undefined && task?.answer !== null) {
            judgedTask = { instruction: task.instruction, solution: task.solution, answer: prediction };
            judgedPrediction = task.answer;
          }
        } else {
          judgedTask = { ...task, solution: normalizeRestBenchSolution(prediction) };
          judgedPrediction = task.solution;
        }
      }
      const messages = buildJudgeMessages(judgedTask, judgedPrediction, { mode });
      const response = await chat.chat(messages);
      const verdict = parseJudgeVerdict(response.content);
      return deepFreeze({ verdict: verdict.verdict, correct: verdict.correct, reason: verdict.reason, judge });
    },
  };
  return adoptJudgePort(port);
}

function normalizeDecision(decision) {
  const fail = (message) => { throw new JudgeError(JUDGE_ERRORS.E_JUDGE_PORT_INVALID, message); };
  if (!isObject(decision)) fail('judge decision must be an object');
  if (!JUDGE_PORT_VERDICTS.includes(decision.verdict)) {
    fail(`judge verdict ${String(decision.verdict)} is not supported`);
  }
  const expected = decision.verdict === 'correct' ? true : decision.verdict === 'incorrect' ? false : null;
  if (decision.correct !== expected) fail('judge decision correct field disagrees with verdict');
  if (typeof decision.reason !== 'string') fail('judge decision needs a string reason');
  if (decision.score !== undefined
    && (typeof decision.score !== 'number' || !Number.isFinite(decision.score)
      || decision.score < 0 || decision.score > 1)) {
    fail('judge score must be a finite number in [0,1]');
  }
  if (decision.evidence !== undefined && !Array.isArray(decision.evidence)) {
    fail('judge evidence must be an array');
  }
  return {
    verdict: decision.verdict,
    correct: decision.correct,
    reason: decision.reason,
    ...(decision.score === undefined ? {} : { score: decision.score }),
    ...(decision.evidence === undefined ? {} : { evidence: decision.evidence }),
  };
}

function normalizedAnswer(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : canonical(value);
}

function deterministicMatch(mode, task, prediction) {
  if (mode === 'answer') {
    if (task.answer === undefined || task.answer === null) return false;
    return normalizedAnswer(prediction) === normalizedAnswer(task.answer);
  }
  if (typeof prediction !== 'string' && !Array.isArray(prediction)) return false;
  return scoreRestBenchTask({ solution: task.solution, prediction }).exactShape;
}

function budgetRecord(id, judgeCalls = 0) {
  return {
    id,
    verdict: 'unresolved',
    correct: null,
    reason: 'budget exhausted',
    source: 'budget',
    judged: judgeCalls > 0,
    judgeCalls,
    budgetExhausted: true,
  };
}

/**
 * Evaluate RESTBench tasks through an injected judge port. A deterministic
 * prefilter settles exact-shape path matches (or normalized answer equality)
 * without a model call; swapCheck runs each judged item a second time with the
 * compared sides reversed; budget exhaustion marks unresolved items rather than
 * counting them as incorrect, unless `strictBudget` asks for a thrown error.
 */
export async function evaluateRestBenchWithJudgePort(options = {}) {
  if (!isObject(options)) throw inputError('evaluateRestBenchWithJudgePort needs an options object');
  const port = adoptJudgePort(options.port);
  const mode = resolveJudgeMode(options.mode);
  const predictions = options.predictions === undefined ? {} : options.predictions;
  if (!isObject(predictions)) {
    throw inputError('evaluateRestBenchWithJudgePort predictions must be an object');
  }
  const prefilter = options.prefilter === undefined ? 'deterministic' : options.prefilter;
  if (prefilter !== 'deterministic' && prefilter !== 'none') {
    throw inputError('prefilter must be deterministic or none');
  }
  const swapCheck = options.swapCheck === undefined ? false : options.swapCheck;
  const markFlipUnresolved = options.markFlipUnresolved === undefined ? false : options.markFlipUnresolved;
  if (typeof swapCheck !== 'boolean' || typeof markFlipUnresolved !== 'boolean') {
    throw inputError('swapCheck and markFlipUnresolved must be booleans');
  }
  const strictBudget = options.strictBudget === undefined ? false : options.strictBudget;
  if (typeof strictBudget !== 'boolean') throw inputError('strictBudget must be a boolean');
  let maxCalls = Infinity;
  if (options.budget !== undefined) {
    if (!isObject(options.budget) || !Number.isInteger(options.budget.maxCalls) || options.budget.maxCalls < 0) {
      throw inputError('budget.maxCalls must be a non-negative integer');
    }
    maxCalls = options.budget.maxCalls;
  }
  const validated = validateJudgeTasks(options.tasks);
  const records = [];
  let calls = 0;
  let deterministicHits = 0;
  let exhausted = false;
  const exhaust = () => {
    if (strictBudget) {
      throw new JudgeError(JUDGE_ERRORS.E_JUDGE_BUDGET_EXHAUSTED, 'judge call budget exhausted', { maxCalls, calls });
    }
    exhausted = true;
  };

  for (const { id, task } of validated) {
    if (exhausted) {
      records.push(budgetRecord(id));
      continue;
    }
    const prediction = judgePredictionOf(predictions, id, mode);
    if (prediction === null) {
      records.push({
        id, verdict: 'incorrect', correct: false, reason: 'no prediction',
        source: 'none', judged: false, judgeCalls: 0,
      });
      continue;
    }
    if (prefilter === 'deterministic' && deterministicMatch(mode, task, prediction)) {
      deterministicHits += 1;
      records.push({
        id, verdict: 'correct', correct: true, reason: 'deterministic match',
        source: 'deterministic', judged: false, judgeCalls: 0,
      });
      continue;
    }
    if (calls >= maxCalls) {
      exhaust();
      records.push(budgetRecord(id));
      continue;
    }
    calls += 1;
    const decision = normalizeDecision(await port.decide(task, prediction, { mode, swap: false }));
    const record = { id, ...decision, source: 'judge', judged: true, judgeCalls: 1 };
    if (swapCheck) {
      if (calls >= maxCalls) {
        exhaust();
        records.push({ ...budgetRecord(id, 1), swap: { checked: false, reason: 'budget' } });
        continue;
      }
      calls += 1;
      const swapped = normalizeDecision(await port.decide(task, prediction, { mode, swap: true }));
      const flipped = swapped.verdict !== record.verdict;
      record.judgeCalls = 2;
      record.swap = { checked: true, verdict: swapped.verdict, correct: swapped.correct, flipped };
      if (flipped && markFlipUnresolved) {
        record.verdict = 'unresolved';
        record.correct = null;
        record.reason = 'position-flip';
      }
    }
    records.push(record);
  }

  const total = records.length;
  let correct = 0;
  let incorrect = 0;
  let unresolved = 0;
  let judged = 0;
  const sourceCounts = { deterministic: 0, judge: 0, none: 0, budget: 0 };
  for (const record of records) {
    sourceCounts[record.source] += 1;
    if (record.source === 'judge' && record.judged) judged += 1;
    if (record.verdict === 'correct') correct += 1;
    else if (record.verdict === 'incorrect') incorrect += 1;
    else unresolved += 1;
  }
  const swapRecords = records.filter((record) => record.swap?.checked === true);
  let flips = 0;
  let originalCorrect = 0;
  let swappedCorrect = 0;
  for (const record of swapRecords) {
    if (record.swap.flipped) flips += 1;
    if (record.verdict === 'correct') originalCorrect += 1;
    if (record.swap.correct === true) swappedCorrect += 1;
  }
  const swap = {
    enabled: swapCheck,
    checked: swapRecords.length,
    flips,
    flipRate: swapRecords.length === 0 ? 0 : flips / swapRecords.length,
    bias: swapRecords.length === 0 ? 0 : Math.abs(originalCorrect - swappedCorrect) / swapRecords.length,
  };
  return deepFreeze({
    schema: JUDGE_PORT_EVAL_SCHEMA,
    mode,
    total,
    judged,
    correct,
    incorrect,
    unresolved,
    rate: correct / total,
    judgedRate: judged / total,
    unresolvedRate: unresolved / total,
    sourceCounts,
    prefilter: {
      mode: prefilter,
      hits: deterministicHits,
      hitRate: deterministicHits / total,
    },
    budget: { maxCalls: maxCalls === Infinity ? null : maxCalls, calls, exhausted },
    swap,
    judge: { id: port.id, digest: port.digest, promptVersion: port.promptVersion },
    tasks: records,
  });
}

/** Upper bound of the 95% Wilson interval for a binomial proportion. */
export function wilsonUpper(successes, total, z = 1.96) {
  if (!Number.isInteger(successes) || !Number.isInteger(total) || total <= 0
    || successes < 0 || successes > total) {
    throw inputError('wilsonUpper needs integer counts 0 <= successes <= total');
  }
  const p = successes / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const centre = (p + z2 / (2 * total)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denominator;
  return centre + margin;
}

export const JUDGE_CALIBRATION_SCHEMA = 'operon.apiskill.judge-calibration/v1';

/**
 * Measure judge calibration from paired audit items. Each item pairs a gold
 * label with the judge verdict and, optionally, the verdict from a position
 * swap. Unresolved verdicts are reported as abstentions and excluded from
 * agreement and kappa; a single-class sample has undefined kappa and reports
 * zero so the audit gate fails closed. False accepts count human-incorrect
 * items the judge accepted, with a 95% Wilson upper bound over the full
 * audit sample. The returned `calibration` object is directly injectable into
 * `evaluation.judge.calibration` for `auditJudgeEvaluation`.
 */
export function measureJudgeCalibration(options = {}) {
  if (!isObject(options)) throw inputError('measureJudgeCalibration needs an options object');
  const items = options.items;
  if (!Array.isArray(items) || items.length === 0) {
    throw inputError('measureJudgeCalibration needs a non-empty items array');
  }
  let decided = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let checked = 0;
  let flips = 0;
  let originalCorrect = 0;
  let swappedCorrect = 0;
  for (const item of items) {
    if (!isObject(item)) throw inputError('a calibration item must be an object');
    if (typeof item.gold !== 'boolean') throw inputError('a calibration item needs a boolean gold label');
    if (!JUDGE_PORT_VERDICTS.includes(item.verdict)) {
      throw inputError('a calibration item needs a judge verdict');
    }
    if (item.swappedVerdict !== undefined && !JUDGE_PORT_VERDICTS.includes(item.swappedVerdict)) {
      throw inputError('a calibration swapped verdict must be correct, incorrect or unresolved');
    }
    if (item.verdict !== 'unresolved') {
      decided += 1;
      const accepted = item.verdict === 'correct';
      if (item.gold) {
        if (accepted) tp += 1;
        else fn += 1;
      } else if (accepted) fp += 1;
      else tn += 1;
    }
    if (item.swappedVerdict !== undefined) {
      checked += 1;
      if (item.swappedVerdict !== item.verdict) flips += 1;
      if (item.verdict === 'correct') originalCorrect += 1;
      if (item.swappedVerdict === 'correct') swappedCorrect += 1;
    }
  }
  const n = items.length;
  const agreement = decided === 0 ? 0 : (tp + tn) / decided;
  let kappa = 0;
  if (decided > 0) {
    const expected = ((tp + fp) * (tp + fn) + (fn + tn) * (fp + tn)) / (decided * decided);
    if (expected < 1) kappa = (agreement - expected) / (1 - expected);
  }
  const flipRate = checked === 0 ? 0 : flips / checked;
  const bias = checked === 0 ? 0 : Math.abs(originalCorrect - swappedCorrect) / checked;
  return deepFreeze({
    schema: JUDGE_CALIBRATION_SCHEMA,
    n,
    decided,
    abstainRate: (n - decided) / n,
    agreement,
    kappa,
    falseAccepts: fp,
    falseAcceptUpper: wilsonUpper(fp, n),
    position: { checked, flips, flipRate, bias },
    calibration: { kappa, n, falseAccepts: fp, positionFlipRate: flipRate },
  });
}

/**
 * Fail-closed judge audit gate. It checks the identity digest, calibration
 * agreement and sample size, position-flip rate, false-accept upper bound and
 * (when required) a positive lower confidence bound on the acceptance delta.
 * Missing audit evidence fails closed; the returned `failures` names each gap.
 */
export function auditJudgeEvaluation(evaluation, options = {}) {
  if (!isObject(options)) throw inputError('auditJudgeEvaluation options must be an object');
  const gate = { ...JUDGE_AUDIT_DEFAULTS, ...options };
  const source = isObject(evaluation) ? evaluation : {};
  const judge = isObject(source.judge) ? source.judge : null;
  const calibration = judge && isObject(judge.calibration) ? judge.calibration : null;
  const failures = [];
  let identity = false;
  if (judge !== null && typeof judge.id === 'string' && judge.id.trim() !== ''
    && typeof judge.promptVersion === 'string' && judge.promptVersion.trim() !== ''
    && typeof judge.digest === 'string' && typeof judge.promptTemplateHash === 'string'
    && Array.isArray(judge.modes) && Array.isArray(judge.outputs)) {
    identity = judgePortDigest({
      schema: JUDGE_PORT_VERSION,
      id: judge.id,
      promptVersion: judge.promptVersion,
      promptTemplateHash: judge.promptTemplateHash,
      modes: judge.modes,
      outputs: judge.outputs,
    }) === judge.digest;
  }
  if (!identity) failures.push('judge-identity');
  const calibrated = calibration !== null
    && typeof calibration.kappa === 'number' && Number.isFinite(calibration.kappa)
    && calibration.kappa >= gate.minKappa
    && Number.isInteger(calibration.n) && calibration.n >= gate.minAuditN;
  if (!calibrated) failures.push('judge-calibration');
  const position = calibration !== null
    && typeof calibration.positionFlipRate === 'number' && Number.isFinite(calibration.positionFlipRate)
    && calibration.positionFlipRate >= 0 && calibration.positionFlipRate <= gate.maxPositionFlipRate;
  if (!position) failures.push('judge-position');
  const falseAccept = calibration !== null && Number.isInteger(calibration.n) && calibration.n >= gate.minAuditN
    && Number.isInteger(calibration.falseAccepts) && calibration.falseAccepts >= 0
    && calibration.falseAccepts <= calibration.n
    && wilsonUpper(calibration.falseAccepts, calibration.n) < gate.maxFalseAcceptUpper;
  if (!falseAccept) failures.push('judge-false-accept');
  const interval = isObject(source.interval) ? source.interval : null;
  const significance = !gate.requireSignificance
    || (interval !== null && typeof interval.low === 'number' && Number.isFinite(interval.low) && interval.low > 0);
  if (!significance) failures.push('judge-significance');
  const ok = failures.length === 0;
  return deepFreeze({
    ok,
    code: ok ? null : JUDGE_ERRORS.E_JUDGE_AUDIT_FAILED,
    checks: { identity, calibration: calibrated, position, falseAccept, significance },
    failures,
    gate,
  });
}
