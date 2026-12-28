// Injectable judge port for RESTBench-style evaluations.
//
// The port is a versioned, digest-addressed scoring interface. The default
// adapter keeps the original binary judge prompt byte-identical; a host may
// inject a calibrated evaluator adapter that can answer `unresolved` instead of
// forcing a binary guess. Operon gates never treat `unresolved` as a pass and
// never let a port become the release authority: the port returns a decision,
// and the audit gate in this module decides whether a release may cite it.

import { JUDGE_ERRORS } from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';
const { ApiSkillError, canonical, hash } = __skills;
import type {
  JudgeCalibrationReport, JudgeDecision, JudgePort, JudgePortEvaluationReport,
} from './types.js';
import { inputError, isObject, deepFreeze } from './support.js';
import {
  JUDGE_VERDICTS, JUDGE_MODES, JUDGE_PROMPTS, buildJudgeMessages, parseJudgeVerdict,
  resolveJudgeMode, validateJudgeTasks, judgePredictionOf,
} from './judge.js';
import { normalizeRestBenchSolution } from './restbench.js';
import { scoreRestBenchTask } from './benchmark.js';

export const JUDGE_PORT_VERSION = 'operon.apiskill.judge-port/1';
type JudgePortVerdict = JudgeDecision['verdict'];
export const JUDGE_PORT_VERDICTS: ReadonlyArray<JudgePortVerdict> = Object.freeze(['correct', 'incorrect', 'unresolved']);
export const JUDGE_PORT_EVAL_SCHEMA = 'operon.apiskill.judge-port-eval/v1';
export const JUDGE_AUDIT_DEFAULTS = Object.freeze({
  minKappa: 0.7,
  minAuditN: 30,
  maxPositionFlipRate: 0.1,
  maxFalseAcceptUpper: 0.1,
  requireSignificance: true,
});

type JudgeMode = 'path' | 'answer';

interface PortDescriptorShape {
  id: string;
  promptVersion: string;
  promptTemplateHash: string;
  modes: ReadonlyArray<unknown>;
  outputs: ReadonlyArray<unknown>;
}

interface JudgeChatClient {
  chat(messages: ReadonlyArray<{ role: string; content: string }>): Promise<{ content: unknown }>;
}

interface HeuristicJudgePortOptions {
  chat?: unknown;
  id?: unknown;
  promptVersion?: unknown;
}

interface JudgePortTaskSwap {
  checked: boolean;
  reason?: string;
  verdict?: JudgePortVerdict;
  correct?: boolean | null;
  flipped?: boolean;
}

interface JudgePortTaskRecord {
  id: string;
  verdict: JudgePortVerdict;
  correct: boolean | null;
  reason: string;
  source: 'deterministic' | 'judge' | 'none' | 'budget';
  judged: boolean;
  judgeCalls: number;
  score?: number;
  evidence?: JudgeDecision['evidence'];
  swap?: JudgePortTaskSwap;
  budgetExhausted?: boolean;
  [key: string]: unknown;
}

interface EvaluateRestBenchWithJudgePortOptions {
  port?: unknown;
  mode?: unknown;
  predictions?: unknown;
  prefilter?: unknown;
  swapCheck?: unknown;
  markFlipUnresolved?: unknown;
  strictBudget?: unknown;
  budget?: unknown;
  tasks?: unknown;
}

interface MeasureJudgeCalibrationOptions {
  items?: unknown;
}

interface JudgeAuditOptions {
  minKappa?: number;
  minAuditN?: number;
  maxPositionFlipRate?: number;
  maxFalseAcceptUpper?: number;
  requireSignificance?: boolean;
}

interface JudgeAuditResult {
  ok: boolean;
  code: string | null;
  checks: {
    identity: boolean;
    calibration: boolean;
    position: boolean;
    falseAccept: boolean;
    significance: boolean;
  };
  failures: string[];
  gate: {
    minKappa: number;
    minAuditN: number;
    maxPositionFlipRate: number;
    maxFalseAcceptUpper: number;
    requireSignificance: boolean;
  };
}

function isJudgeMode(value: unknown): value is JudgeMode {
  return typeof value === 'string' && JUDGE_MODES.some((mode) => mode === value);
}

function isPortVerdict(value: unknown): value is JudgePortVerdict {
  return typeof value === 'string' && JUDGE_PORT_VERDICTS.some((verdict) => verdict === value);
}

function isJudgeChatClient(value: unknown): value is JudgeChatClient {
  return isObject(value) && typeof value.chat === 'function';
}

function isDecideFunction(value: unknown): value is JudgePort['decide'] {
  return typeof value === 'function';
}

function invalidJudgePort(message: string): never {
  throw new JudgeError(JUDGE_ERRORS.E_JUDGE_PORT_INVALID, message);
}

/** Typed judge-port failure (`E_JUDGE_*` codes). */
export class JudgeError extends ApiSkillError {
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(code, message, details);
    this.name = 'JudgeError';
  }
}

function portDescriptor(source: PortDescriptorShape): Record<string, unknown> {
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
export function judgePortDigest(descriptor: unknown): string {
  if (!isObject(descriptor)) {
    throw new JudgeError(JUDGE_ERRORS.E_JUDGE_PORT_INVALID, 'judge descriptor must be an object');
  }
  return hash(descriptor);
}

/**
 * Validate an injected port and verify that its digest recomputes from its
 * public descriptor. Returns a frozen copy; the caller cannot mutate it later.
 */
export function adoptJudgePort(port: unknown): JudgePort {
  if (!isObject(port)) invalidJudgePort('judge port must be an object');
  const id = port.id;
  if (typeof id !== 'string' || id.trim() === '') invalidJudgePort('judge port needs a non-empty id');
  const promptVersion = port.promptVersion;
  if (typeof promptVersion !== 'string' || promptVersion.trim() === '') invalidJudgePort('judge port needs a promptVersion');
  const promptTemplateHash = port.promptTemplateHash;
  if (typeof promptTemplateHash !== 'string' || !/^[0-9a-f]{64}$/.test(promptTemplateHash)) {
    invalidJudgePort('judge port needs a sha256 promptTemplateHash');
  }
  const modes = port.modes;
  if (!Array.isArray(modes) || modes.length === 0
    || !modes.every((mode: unknown) => isJudgeMode(mode)) || new Set(modes).size !== modes.length) {
    invalidJudgePort('judge port modes must be a non-empty unique subset of path/answer');
  }
  const outputs = port.outputs;
  if (!Array.isArray(outputs) || outputs.length === 0
    || !outputs.every((output: unknown) => isPortVerdict(output))
    || new Set(outputs).size !== outputs.length) {
    invalidJudgePort('judge port outputs must be unique verdict names');
  }
  const decide = port.decide;
  if (!isDecideFunction(decide)) invalidJudgePort('judge port needs a decide function');
  const digest = port.digest;
  if (typeof digest !== 'string' || digest !== hash(portDescriptor({
    id,
    promptVersion,
    promptTemplateHash,
    modes,
    outputs,
  }))) {
    invalidJudgePort('judge port digest does not match its descriptor');
  }
  return Object.freeze({
    id,
    promptVersion,
    promptTemplateHash,
    modes: Object.freeze([...modes]),
    outputs: Object.freeze([...outputs]),
    digest,
    decide,
  });
}

/**
 * Default provider-agnostic judge port. It wraps the original binary judge
 * prompt and verdict parser; `decide(task, prediction, { mode, swap })`
 * optionally swaps the two compared sides for position-bias checks.
 */
export function createHeuristicJudgePort(options: HeuristicJudgePortOptions = {}): JudgePort {
  if (!isObject(options)) throw inputError('createHeuristicJudgePort needs an options object');
  const { chat } = options;
  if (!isJudgeChatClient(chat)) {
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
  const judge = Object.freeze({
    id: id as string,
    digest,
    promptVersion: promptVersion as string,
  });
  const port = {
    ...descriptor,
    digest,
    async decide(task: unknown, prediction: unknown, context: unknown = {}): Promise<JudgeDecision> {
      if (!isObject(context)) throw inputError('judge context must be an object');
      const mode = context.mode;
      const swap = context.swap === true;
      let judgedTask: unknown = task;
      let judgedPrediction: unknown = prediction;
      if (swap) {
        if (mode === 'answer') {
          const answerTask = isObject(task) ? task : null;
          if (answerTask !== null && answerTask.answer !== undefined && answerTask.answer !== null) {
            judgedTask = { instruction: answerTask.instruction, solution: answerTask.solution, answer: prediction };
            judgedPrediction = answerTask.answer;
          }
        } else {
          const pathTask = isObject(task) ? task : {};
          judgedTask = { ...pathTask, solution: normalizeRestBenchSolution(prediction) };
          judgedPrediction = pathTask.solution;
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

function normalizeDecision(decision: unknown): JudgeDecision {
  if (!isObject(decision)) invalidJudgePort('judge decision must be an object');
  const verdict = decision.verdict;
  if (!isPortVerdict(verdict)) {
    invalidJudgePort(`judge verdict ${String(verdict)} is not supported`);
  }
  const correct = decision.correct;
  const expected = verdict === 'correct' ? true : verdict === 'incorrect' ? false : null;
  if (correct !== expected) invalidJudgePort('judge decision correct field disagrees with verdict');
  const reason = decision.reason;
  if (typeof reason !== 'string') invalidJudgePort('judge decision needs a string reason');
  const score = decision.score;
  if (score !== undefined
    && (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1)) {
    invalidJudgePort('judge score must be a finite number in [0,1]');
  }
  const evidence = decision.evidence;
  if (evidence !== undefined && !Array.isArray(evidence)) {
    invalidJudgePort('judge evidence must be an array');
  }
  return {
    verdict,
    correct: expected,
    reason,
    ...(score === undefined ? {} : { score }),
    ...(evidence === undefined ? {} : { evidence: evidence as NonNullable<JudgeDecision['evidence']> }),
  };
}

function normalizedAnswer(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : canonical(value);
}

function deterministicMatch(mode: JudgeMode, task: Record<string, unknown>, prediction: unknown): boolean {
  if (mode === 'answer') {
    if (task.answer === undefined || task.answer === null) return false;
    return normalizedAnswer(prediction) === normalizedAnswer(task.answer);
  }
  if (typeof prediction !== 'string' && !Array.isArray(prediction)) return false;
  return scoreRestBenchTask({ solution: task.solution, prediction }).exactShape;
}

function budgetRecord(id: string, judgeCalls = 0): JudgePortTaskRecord {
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
export async function evaluateRestBenchWithJudgePort(
  options: EvaluateRestBenchWithJudgePortOptions = {},
): Promise<JudgePortEvaluationReport> {
  if (!isObject(options)) throw inputError('evaluateRestBenchWithJudgePort needs an options object');
  const port = adoptJudgePort(options.port);
  const mode = resolveJudgeMode(options.mode);
  const predictions = options.predictions === undefined ? {} : options.predictions;
  if (!isObject(predictions)) {
    throw inputError('evaluateRestBenchWithJudgePort predictions must be an object');
  }
  const predictionMap: Record<string, unknown> = predictions;
  const rawPrefilter = options.prefilter === undefined ? 'deterministic' : options.prefilter;
  if (rawPrefilter !== 'deterministic' && rawPrefilter !== 'none') {
    throw inputError('prefilter must be deterministic or none');
  }
  const prefilter = rawPrefilter;
  const rawSwapCheck = options.swapCheck === undefined ? false : options.swapCheck;
  const rawMarkFlipUnresolved = options.markFlipUnresolved === undefined ? false : options.markFlipUnresolved;
  if (typeof rawSwapCheck !== 'boolean' || typeof rawMarkFlipUnresolved !== 'boolean') {
    throw inputError('swapCheck and markFlipUnresolved must be booleans');
  }
  const swapCheck = rawSwapCheck;
  const markFlipUnresolved = rawMarkFlipUnresolved;
  const rawStrictBudget = options.strictBudget === undefined ? false : options.strictBudget;
  if (typeof rawStrictBudget !== 'boolean') throw inputError('strictBudget must be a boolean');
  const strictBudget = rawStrictBudget;
  let maxCalls = Infinity;
  if (options.budget !== undefined) {
    const budget = options.budget;
    if (!isObject(budget)) {
      throw inputError('budget.maxCalls must be a non-negative integer');
    }
    const requestedMaxCalls = budget.maxCalls;
    if (typeof requestedMaxCalls !== 'number' || !Number.isInteger(requestedMaxCalls) || requestedMaxCalls < 0) {
      throw inputError('budget.maxCalls must be a non-negative integer');
    }
    maxCalls = requestedMaxCalls;
  }
  const validated = validateJudgeTasks(options.tasks);
  const records: JudgePortTaskRecord[] = [];
  let calls = 0;
  let deterministicHits = 0;
  let exhausted = false;
  const exhaust = (): void => {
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
    const prediction = judgePredictionOf(predictionMap, id, mode);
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
    const record: JudgePortTaskRecord = { id, ...decision, source: 'judge', judged: true, judgeCalls: 1 };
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
  const sourceCounts: Record<JudgePortTaskRecord['source'], number> = { deterministic: 0, judge: 0, none: 0, budget: 0 };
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
    const swapInfo = record.swap!;
    if (swapInfo.flipped) flips += 1;
    if (record.verdict === 'correct') originalCorrect += 1;
    if (swapInfo.correct === true) swappedCorrect += 1;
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
export function wilsonUpper(successes: number, total: number, z = 1.96): number {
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
export function measureJudgeCalibration(
  options: MeasureJudgeCalibrationOptions = {},
): JudgeCalibrationReport {
  if (!isObject(options)) throw inputError('measureJudgeCalibration needs an options object');
  const items = options.items;
  if (!Array.isArray(items) || items.length === 0) {
    throw inputError('measureJudgeCalibration needs a non-empty items array');
  }
  const itemList: readonly unknown[] = items;
  let decided = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let checked = 0;
  let flips = 0;
  let originalCorrect = 0;
  let swappedCorrect = 0;
  for (const item of itemList) {
    if (!isObject(item)) throw inputError('a calibration item must be an object');
    if (typeof item.gold !== 'boolean') throw inputError('a calibration item needs a boolean gold label');
    const gold = item.gold;
    const verdict = item.verdict;
    if (!isPortVerdict(verdict)) {
      throw inputError('a calibration item needs a judge verdict');
    }
    const swappedVerdict = item.swappedVerdict;
    if (swappedVerdict !== undefined && !isPortVerdict(swappedVerdict)) {
      throw inputError('a calibration swapped verdict must be correct, incorrect or unresolved');
    }
    if (verdict !== 'unresolved') {
      decided += 1;
      const accepted = verdict === 'correct';
      if (gold) {
        if (accepted) tp += 1;
        else fn += 1;
      } else if (accepted) fp += 1;
      else tn += 1;
    }
    if (swappedVerdict !== undefined) {
      checked += 1;
      if (swappedVerdict !== verdict) flips += 1;
      if (verdict === 'correct') originalCorrect += 1;
      if (swappedVerdict === 'correct') swappedCorrect += 1;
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
export function auditJudgeEvaluation(evaluation: unknown, options: JudgeAuditOptions = {}): JudgeAuditResult {
  if (!isObject(options)) throw inputError('auditJudgeEvaluation options must be an object');
  const gate: JudgeAuditResult['gate'] = { ...JUDGE_AUDIT_DEFAULTS, ...options };
  const source: Record<string, unknown> = isObject(evaluation) ? evaluation : {};
  const judge = isObject(source.judge) ? source.judge : null;
  const calibration = judge !== null && isObject(judge.calibration) ? judge.calibration : null;
  const failures: string[] = [];
  let identity = false;
  if (judge !== null) {
    const judgeId = judge.id;
    const promptVersion = judge.promptVersion;
    const digest = judge.digest;
    const promptTemplateHash = judge.promptTemplateHash;
    const modes = judge.modes;
    const outputs = judge.outputs;
    if (typeof judgeId === 'string' && judgeId.trim() !== ''
      && typeof promptVersion === 'string' && promptVersion.trim() !== ''
      && typeof digest === 'string' && typeof promptTemplateHash === 'string'
      && Array.isArray(modes) && Array.isArray(outputs)) {
      identity = judgePortDigest({
        schema: JUDGE_PORT_VERSION,
        id: judgeId,
        promptVersion,
        promptTemplateHash,
        modes,
        outputs,
      }) === digest;
    }
  }
  if (!identity) failures.push('judge-identity');
  let calibrated = false;
  if (calibration !== null) {
    const kappa = calibration.kappa;
    const n = calibration.n;
    calibrated = typeof kappa === 'number' && Number.isFinite(kappa)
      && kappa >= gate.minKappa
      && typeof n === 'number' && Number.isInteger(n) && n >= gate.minAuditN;
  }
  if (!calibrated) failures.push('judge-calibration');
  let position = false;
  if (calibration !== null) {
    const positionFlipRate = calibration.positionFlipRate;
    position = typeof positionFlipRate === 'number' && Number.isFinite(positionFlipRate)
      && positionFlipRate >= 0 && positionFlipRate <= gate.maxPositionFlipRate;
  }
  if (!position) failures.push('judge-position');
  let falseAccept = false;
  if (calibration !== null) {
    const n = calibration.n;
    const falseAccepts = calibration.falseAccepts;
    falseAccept = typeof n === 'number' && Number.isInteger(n) && n >= gate.minAuditN
      && typeof falseAccepts === 'number' && Number.isInteger(falseAccepts) && falseAccepts >= 0
      && falseAccepts <= n
      && wilsonUpper(falseAccepts, n) < gate.maxFalseAcceptUpper;
  }
  if (!falseAccept) failures.push('judge-false-accept');
  const interval = isObject(source.interval) ? source.interval : null;
  let significance = !gate.requireSignificance;
  if (!significance && interval !== null) {
    const low = interval.low;
    significance = typeof low === 'number' && Number.isFinite(low) && low > 0;
  }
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
