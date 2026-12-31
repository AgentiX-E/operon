// Host-side learning scenarios over the product learning runtime.
//
// Four places close the feedback loop without adding product coupling:
//
//   M1 repair rounds: hints are recalled only before a repair attempt (never
//      before the first answer), and `outcome` feedback is derived from a gate
//      refusal, a verdict rejection or a non-zero sandbox exit;
//   M2 Q&A edits: edits, ratings, clarifications and abstentions from HITL,
//      AskUser and the playground;
//   M3 skill evolution: the score seats, preference sink and review feedback
//      for `operon.skill.refine`;
//   M4 workflow node edits: payload diffs scoped by node operation and type.
//
// Every scenario is off unless a learning runtime is injected; when off the
// methods report `disabled` without calling the runtime. All recording goes
// through the learning runtime so hooks (`learning.feedback.before`), metrics
// and degradation stay the product's. Free text is clipped before it reaches
// the contract and attributes are clipped to the telemetry attribute ceiling,
// because the contract validates both.

import { LEARNING_LIMITS } from '@agentix-e/operon-specs';
import { skills as __skills } from '@agentix-e/operon-runtime';
import { HOST_ERRORS, fail } from './errors.js';
import { MICROGLIA_LEARNING_KEYS } from './adapters/microglia-learning.js';

export const LEARNING_SCENARIO_CONTRACT = 'operon.host.learning-scenarios/1' as const;

export const LEARNING_SCENARIO_NAMES = Object.freeze({
  repair: 'm1.repair',
  feedback: 'm2.feedback',
  skillRefine: 'm3.skill.refine',
  nodeEdit: 'm4.node.edit',
} as const);

export const LEARNING_SCENARIO_KEYS = Object.freeze({
  scenario: 'operon.learning.scenario',
  source: 'operon.learning.source',
  code: 'operon.learning.code',
  attempt: 'operon.learning.attempt',
  nodeOp: 'operon.learning.node_op',
  nodeType: 'operon.learning.node_type',
  proposal: 'operon.learning.proposal',
} as const);

export const LEARNING_SCENARIO_LIMITS = Object.freeze({
  maxHints: 5,
  maxHintChars: 240,
  maxBlockChars: 1200,
  maxSummaryChars: 400,
  maxDiffPaths: 12,
  maxDiffDepth: 6,
  maxAttributeChars: 64,
} as const);

export const FEEDBACK_SOURCES = Object.freeze(['hitl', 'askuser', 'playground'] as const);
export type FeedbackSource = (typeof FEEDBACK_SOURCES)[number];

/** Structural slice of the learning runtime the scenarios call. */
export interface LearningRuntimeLike {
  recall(query: unknown): unknown | Promise<unknown>;
  record(input: unknown): unknown | Promise<unknown>;
}

export interface ScenarioWriteResult {
  readonly applied: boolean;
  readonly code: string | null;
  readonly reason: string | null;
}

export interface ScenarioHintResult {
  readonly block: string | null;
  readonly items: number;
  readonly code: string | null;
  readonly reason: string | null;
}

const CONTROL = /[\u0000-\u001f\u007f]/;
const DISABLED_WRITE: ScenarioWriteResult = Object.freeze({ applied: false, code: null, reason: 'disabled' });
const UNCHANGED_WRITE: ScenarioWriteResult = Object.freeze({ applied: false, code: null, reason: 'unchanged' });
const DISABLED_HINT: ScenarioHintResult = Object.freeze({ block: null, items: 0, code: null, reason: 'disabled' });

const isObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}\u2026`;
}

function assertText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(HOST_ERRORS.LEARNING_SCENARIO, `${field} must be a non-empty string`);
  }
  return value.trim();
}

function assertTaskId(value: unknown, field = 'taskId'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(HOST_ERRORS.LEARNING_SCENARIO, `${field} must be a non-empty string`);
  }
  if (value.length > LEARNING_LIMITS.taskIdMaxChars) {
    fail(HOST_ERRORS.LEARNING_SCENARIO, `${field} exceeds ${LEARNING_LIMITS.taskIdMaxChars} characters`);
  }
  if (CONTROL.test(value)) {
    fail(HOST_ERRORS.LEARNING_SCENARIO, `${field} contains a control character`);
  }
  return value;
}

function assertLimit(value: unknown): number {
  if (value === undefined) return LEARNING_LIMITS.recallLimitDefault;
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > LEARNING_LIMITS.recallLimitMax) {
    fail(HOST_ERRORS.LEARNING_SCENARIO, `limit must be an integer in 1..${LEARNING_LIMITS.recallLimitMax}`);
  }
  return value as number;
}

function learningOf(value: unknown): LearningRuntimeLike | null {
  if (value === undefined || value === null) return null;
  if (!isObject(value) || typeof value.recall !== 'function' || typeof value.record !== 'function') {
    fail(HOST_ERRORS.LEARNING_SCENARIO, 'learning must be a learning runtime with recall() and record()');
  }
  return value as unknown as LearningRuntimeLike;
}

/** Build telemetry attributes, clipping strings to the attribute ceiling. */
function attrs(entries: Record<string, string | number | undefined>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) continue;
    out[key] = typeof value === 'string' ? clip(value, LEARNING_SCENARIO_LIMITS.maxAttributeChars) : value;
  }
  return out;
}

function writeResult(outcome: unknown): ScenarioWriteResult {
  if (!isObject(outcome)) return Object.freeze({ applied: false, code: null, reason: 'degraded' });
  if (outcome.ok === true) return Object.freeze({ applied: true, code: null, reason: null });
  return Object.freeze({
    applied: false,
    code: typeof outcome.code === 'string' ? outcome.code : null,
    reason: typeof outcome.reason === 'string' ? outcome.reason : 'degraded',
  });
}

function renderHints(items: readonly unknown[]): string | null {
  const lines: string[] = [];
  let total = 0;
  for (const raw of items) {
    if (lines.length >= LEARNING_SCENARIO_LIMITS.maxHints) break;
    if (!isObject(raw) || typeof raw.text !== 'string') continue;
    const text = raw.text.trim();
    if (text.length === 0) continue;
    const line = `- ${clip(text, LEARNING_SCENARIO_LIMITS.maxHintChars)}`;
    const next = total === 0 ? line.length : total + 1 + line.length;
    if (next > LEARNING_SCENARIO_LIMITS.maxBlockChars) break;
    lines.push(line);
    total = next;
  }
  return lines.length === 0 ? null : lines.join('\n');
}

interface RecallRequest {
  readonly query: string;
  readonly taskId: string;
  readonly limit: number;
  readonly attributes: Record<string, string | number>;
}

async function recallHints(learning: LearningRuntimeLike, request: RecallRequest): Promise<ScenarioHintResult> {
  const outcome = await learning.recall({
    query: request.query,
    taskId: request.taskId,
    limit: request.limit,
    attributes: request.attributes,
  });
  if (!isObject(outcome)) {
    return Object.freeze({ block: null, items: 0, code: null, reason: 'degraded' });
  }
  if (outcome.ok !== true) {
    return Object.freeze({
      block: null,
      items: 0,
      code: typeof outcome.code === 'string' ? outcome.code : null,
      reason: typeof outcome.reason === 'string' ? outcome.reason : 'degraded',
    });
  }
  const items = Array.isArray(outcome.items) ? outcome.items : [];
  const block = renderHints(items);
  return Object.freeze({ block, items: items.length, code: null, reason: block === null ? 'no-items' : null });
}

// ── M1: agent repair rounds ──────────────────────────────────────────────

const OUTCOME_UNKNOWN = 'E_REPAIR_OUTCOME_UNKNOWN';

export interface RepairOutcome {
  readonly passed: boolean;
  readonly code: string | null;
}

function codeOf(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

/**
 * Derive a repair outcome from agent facts: a non-zero sandbox exit, a
 * rejected verdict or a refused/failed agent status is a failure; a completed
 * agent without any of those is a pass. Anything else fails closed.
 */
export function deriveRepairOutcome(facts: unknown): RepairOutcome {
  if (!isObject(facts)) return Object.freeze({ passed: false, code: OUTCOME_UNKNOWN });
  const exitCode = facts.exitCode;
  if (typeof exitCode === 'number' && Number.isFinite(exitCode) && exitCode !== 0) {
    return Object.freeze({ passed: false, code: codeOf(facts.code, 'E_SANDBOX_NONZERO') });
  }
  if (facts.verdict === 'reject' || facts.verdict === 'rejected') {
    return Object.freeze({ passed: false, code: codeOf(facts.code, 'E_VERDICT_REJECTED') });
  }
  if (facts.status === 'refused') {
    return Object.freeze({ passed: false, code: codeOf(facts.code, 'E_GATE_REFUSED') });
  }
  if (facts.status === 'failed') {
    return Object.freeze({ passed: false, code: codeOf(facts.code, 'E_AGENT_FAILED') });
  }
  if (facts.status === 'completed') return Object.freeze({ passed: true, code: null });
  if (typeof facts.code === 'string' && facts.code.trim().length > 0) {
    return Object.freeze({ passed: false, code: facts.code.trim() });
  }
  return Object.freeze({ passed: false, code: OUTCOME_UNKNOWN });
}

export interface RepairLearningOptions {
  readonly learning?: unknown;
  readonly taskId: unknown;
  readonly limit?: unknown;
}

export interface RepairOutcomeWriteResult extends ScenarioWriteResult {
  readonly passed: boolean;
  readonly outcomeCode: string | null;
}

export interface RepairLearning {
  readonly contract: typeof LEARNING_SCENARIO_CONTRACT;
  readonly scenario: typeof LEARNING_SCENARIO_NAMES.repair;
  readonly taskId: string;
  readonly enabled: boolean;
  /** Recall hints for a repair round; round 0 always refuses injection. */
  hint(round: unknown, code?: unknown): Promise<ScenarioHintResult>;
  /** Derive and record one outcome feedback for the attempt facts. */
  outcome(facts: unknown): Promise<RepairOutcomeWriteResult>;
}

export function createRepairLearning(options: RepairLearningOptions): RepairLearning {
  if (!isObject(options)) {
    fail(HOST_ERRORS.LEARNING_SCENARIO, 'repair learning needs an options object');
  }
  const learning = learningOf(options.learning);
  const taskId = assertTaskId(options.taskId);
  const limit = assertLimit(options.limit);

  async function hint(round: unknown, code?: unknown): Promise<ScenarioHintResult> {
    if (!Number.isSafeInteger(round) || (round as number) < 0) {
      fail(HOST_ERRORS.LEARNING_SCENARIO, 'round must be a non-negative integer');
    }
    const roundNumber = round as number;
    if (learning === null) return DISABLED_HINT;
    if (roundNumber === 0) {
      return Object.freeze({ block: null, items: 0, code: null, reason: 'initial-turn' });
    }
    const failure = typeof code === 'string' && code.trim().length > 0 ? ` after ${clip(code.trim(), 64)}` : '';
    return recallHints(learning, {
      query: `repair round ${roundNumber}${failure}`,
      taskId,
      limit,
      attributes: attrs({
        [LEARNING_SCENARIO_KEYS.scenario]: LEARNING_SCENARIO_NAMES.repair,
        [LEARNING_SCENARIO_KEYS.attempt]: roundNumber,
      }),
    });
  }

  async function outcome(facts: unknown): Promise<RepairOutcomeWriteResult> {
    const derived = deriveRepairOutcome(facts);
    if (learning === null) {
      return Object.freeze({ ...DISABLED_WRITE, passed: derived.passed, outcomeCode: derived.code });
    }
    const input: Record<string, unknown> = {
      kind: 'outcome',
      taskId,
      value: derived.passed ? 1 : -1,
      attributes: attrs({
        [LEARNING_SCENARIO_KEYS.scenario]: LEARNING_SCENARIO_NAMES.repair,
        [LEARNING_SCENARIO_KEYS.code]: derived.code ?? 'ok',
      }),
    };
    if (!derived.passed) input.text = clip(derived.code ?? OUTCOME_UNKNOWN, LEARNING_LIMITS.textMaxChars);
    const written = writeResult(await learning.record(input));
    return Object.freeze({ ...written, passed: derived.passed, outcomeCode: derived.code });
  }

  return Object.freeze({
    contract: LEARNING_SCENARIO_CONTRACT,
    scenario: LEARNING_SCENARIO_NAMES.repair,
    taskId,
    enabled: learning !== null,
    hint,
    outcome,
  });
}

export interface RepairRoundInput {
  readonly round: number;
  readonly hint: string | null;
}

export interface RepairRoundRecord {
  readonly round: number;
  readonly hint: string | null;
  readonly passed: boolean;
  readonly code: string | null;
}

export interface RepairLoopResult {
  readonly passed: boolean;
  readonly rounds: number;
  readonly history: readonly RepairRoundRecord[];
}

export interface RepairLoopOptions {
  /** The repair learning instance; null/undefined runs without learning. */
  readonly repair?: Pick<RepairLearning, 'hint' | 'outcome'> | null;
  /** Total attempts including the first one. */
  readonly attempts: unknown;
  readonly run: (input: RepairRoundInput) => unknown;
}

/**
 * Run an attempt, and while it fails run bounded repair rounds: recall hints
 * before each repair round (never the first), derive the outcome after every
 * attempt and record it through the repair learning instance.
 */
export async function runRepairRounds(options: RepairLoopOptions): Promise<RepairLoopResult> {
  if (!isObject(options)) fail(HOST_ERRORS.LEARNING_SCENARIO, 'repair loop needs an options object');
  const attempts = options.attempts;
  if (!Number.isSafeInteger(attempts) || (attempts as number) < 1) {
    fail(HOST_ERRORS.LEARNING_SCENARIO, 'attempts must be a positive integer');
  }
  if (typeof options.run !== 'function') fail(HOST_ERRORS.LEARNING_SCENARIO, 'run must be a function');
  const repair = options.repair ?? null;
  if (repair !== null && (typeof repair.hint !== 'function' || typeof repair.outcome !== 'function')) {
    fail(HOST_ERRORS.LEARNING_SCENARIO, 'repair must be a repair learning instance or null');
  }
  const run = options.run as (input: RepairRoundInput) => unknown;
  const history: RepairRoundRecord[] = [];
  let passed = false;
  for (let round = 0; round < (attempts as number); round += 1) {
    let hint: string | null = null;
    if (round > 0 && repair !== null) {
      hint = (await repair.hint(round)).block;
    }
    const facts = await run({ round, hint });
    const derived = deriveRepairOutcome(facts);
    if (repair !== null) await repair.outcome(facts);
    history.push(Object.freeze({ round, hint, passed: derived.passed, code: derived.code }));
    if (derived.passed) {
      passed = true;
      break;
    }
  }
  return Object.freeze({ passed, rounds: history.length, history: Object.freeze(history) });
}

// ── M2: Q&A, edit and abstention feedback ────────────────────────────────

export interface FeedbackLearningOptions {
  readonly learning?: unknown;
  readonly taskId: unknown;
}

export interface FeedbackLearning {
  readonly contract: typeof LEARNING_SCENARIO_CONTRACT;
  readonly scenario: typeof LEARNING_SCENARIO_NAMES.feedback;
  readonly taskId: string;
  readonly enabled: boolean;
  edit(input: unknown): Promise<ScenarioWriteResult>;
  rate(input: unknown): Promise<ScenarioWriteResult>;
  clarify(input: unknown): Promise<ScenarioWriteResult>;
  abstain(input?: unknown): Promise<ScenarioWriteResult>;
}

export function createFeedbackLearning(options: FeedbackLearningOptions): FeedbackLearning {
  if (!isObject(options)) fail(HOST_ERRORS.LEARNING_SCENARIO, 'feedback learning needs an options object');
  const learning = learningOf(options.learning);
  const taskId = assertTaskId(options.taskId);

  async function edit(input: unknown): Promise<ScenarioWriteResult> {
    if (!isObject(input)) fail(HOST_ERRORS.LEARNING_SCENARIO, 'edit feedback needs an object');
    const source = input.source === undefined ? 'hitl' : input.source;
    if (typeof source !== 'string' || !(FEEDBACK_SOURCES as readonly string[]).includes(source)) {
      fail(HOST_ERRORS.LEARNING_SCENARIO, `source must be one of ${FEEDBACK_SOURCES.join(', ')}`);
    }
    if (learning === null) return DISABLED_WRITE;
    const diff = diffJson(input.before, input.after);
    if (diff.changed.length === 0) return UNCHANGED_WRITE;
    return writeResult(await learning.record({
      kind: 'edit',
      taskId,
      text: clip(diff.summary, LEARNING_LIMITS.textMaxChars),
      attributes: attrs({
        [LEARNING_SCENARIO_KEYS.scenario]: LEARNING_SCENARIO_NAMES.feedback,
        [LEARNING_SCENARIO_KEYS.source]: source,
      }),
    }));
  }

  async function rate(input: unknown): Promise<ScenarioWriteResult> {
    if (!isObject(input)) fail(HOST_ERRORS.LEARNING_SCENARIO, 'rating feedback needs an object');
    const direction = input.direction;
    if (direction !== 'up' && direction !== 'down') {
      fail(HOST_ERRORS.LEARNING_SCENARIO, 'direction must be up or down');
    }
    if (input.reason !== undefined && typeof input.reason !== 'string') {
      fail(HOST_ERRORS.LEARNING_SCENARIO, 'reason must be a string when provided');
    }
    if (learning === null) return DISABLED_WRITE;
    const reason = typeof input.reason === 'string' && input.reason.trim().length > 0
      ? clip(input.reason.trim(), LEARNING_LIMITS.textMaxChars)
      : undefined;
    const recordInput: Record<string, unknown> = {
      kind: 'rating',
      taskId,
      value: direction === 'down' ? -1 : 1,
      attributes: attrs({ [LEARNING_SCENARIO_KEYS.scenario]: LEARNING_SCENARIO_NAMES.feedback }),
    };
    if (reason !== undefined) recordInput.text = reason;
    return writeResult(await learning.record(recordInput));
  }

  async function clarify(input: unknown): Promise<ScenarioWriteResult> {
    if (!isObject(input)) fail(HOST_ERRORS.LEARNING_SCENARIO, 'clarify feedback needs an object');
    const question = assertText(input.question, 'question');
    const answer = assertText(input.answer, 'answer');
    if (learning === null) return DISABLED_WRITE;
    return writeResult(await learning.record({
      kind: 'clarify',
      taskId,
      text: clip(answer, LEARNING_LIMITS.textMaxChars),
      attributes: attrs({
        [LEARNING_SCENARIO_KEYS.scenario]: LEARNING_SCENARIO_NAMES.feedback,
        [MICROGLIA_LEARNING_KEYS.question]: question,
      }),
    }));
  }

  async function abstain(input?: unknown): Promise<ScenarioWriteResult> {
    if (input !== undefined && !isObject(input)) {
      fail(HOST_ERRORS.LEARNING_SCENARIO, 'abstain feedback needs an object when provided');
    }
    const reason = isObject(input) ? input.reason : undefined;
    if (reason !== undefined && typeof reason !== 'string') {
      fail(HOST_ERRORS.LEARNING_SCENARIO, 'reason must be a string when provided');
    }
    if (learning === null) return DISABLED_WRITE;
    const recordInput: Record<string, unknown> = {
      kind: 'abstain',
      taskId,
      attributes: attrs({ [LEARNING_SCENARIO_KEYS.scenario]: LEARNING_SCENARIO_NAMES.feedback }),
    };
    if (typeof reason === 'string' && reason.trim().length > 0) {
      recordInput.text = clip(reason.trim(), LEARNING_LIMITS.textMaxChars);
    }
    return writeResult(await learning.record(recordInput));
  }

  return Object.freeze({
    contract: LEARNING_SCENARIO_CONTRACT,
    scenario: LEARNING_SCENARIO_NAMES.feedback,
    taskId,
    enabled: learning !== null,
    edit,
    rate,
    clarify,
    abstain,
  });
}

// ── M4: workflow node edit feedback (payload diffs) ──────────────────────

export interface JsonDiff {
  readonly changed: readonly string[];
  readonly truncated: boolean;
  readonly summary: string;
}

const kindOf = (value: unknown): string => (
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
);

interface DiffState {
  readonly paths: string[];
  truncated: boolean;
}

function collectDiff(before: unknown, after: unknown, path: string, depth: number, state: DiffState): void {
  if (Object.is(before, after)) return;
  if (state.paths.length >= LEARNING_SCENARIO_LIMITS.maxDiffPaths) {
    state.truncated = true;
    return;
  }
  const beforeKind = kindOf(before);
  const afterKind = kindOf(after);
  if (beforeKind === 'array' && afterKind === 'array') {
    if (depth >= LEARNING_SCENARIO_LIMITS.maxDiffDepth) {
      state.paths.push(path);
      state.truncated = true;
      return;
    }
    const left = before as readonly unknown[];
    const right = after as readonly unknown[];
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const itemPath = `${path}[${index}]`;
      if (index >= left.length || index >= right.length) {
        if (state.paths.length >= LEARNING_SCENARIO_LIMITS.maxDiffPaths) {
          state.truncated = true;
          return;
        }
        state.paths.push(itemPath);
      } else {
        collectDiff(left[index], right[index], itemPath, depth + 1, state);
      }
    }
    return;
  }
  if (beforeKind === 'object' && afterKind === 'object') {
    if (depth >= LEARNING_SCENARIO_LIMITS.maxDiffDepth) {
      state.paths.push(path);
      state.truncated = true;
      return;
    }
    const left = before as Record<string, unknown>;
    const right = after as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
    for (const key of keys) {
      const keyPath = `${path}.${key}`;
      if (!(key in left) || !(key in right)) {
        if (state.paths.length >= LEARNING_SCENARIO_LIMITS.maxDiffPaths) {
          state.truncated = true;
          return;
        }
        state.paths.push(keyPath);
      } else {
        collectDiff(left[key], right[key], keyPath, depth + 1, state);
      }
    }
    return;
  }
  state.paths.push(path);
}

/** Deterministic structural diff of two JSON payloads as sorted paths. */
export function diffJson(before: unknown, after: unknown): JsonDiff {
  const state: DiffState = { paths: [], truncated: false };
  collectDiff(before, after, '$', 0, state);
  const sorted = [...state.paths].sort();
  const base = sorted.length === 0
    ? 'no changes'
    : `${sorted.length} change${sorted.length === 1 ? '' : 's'}: ${sorted.join(', ')}${
      state.truncated ? ' (truncated)' : ''
    }`;
  const summary = clip(base, LEARNING_SCENARIO_LIMITS.maxSummaryChars);
  return Object.freeze({ changed: Object.freeze(sorted), truncated: state.truncated, summary });
}

export interface NodeEditLearningOptions {
  readonly learning?: unknown;
  readonly taskId: unknown;
  readonly op: unknown;
  readonly nodeType: unknown;
}

export interface NodeEditLearning {
  readonly contract: typeof LEARNING_SCENARIO_CONTRACT;
  readonly scenario: typeof LEARNING_SCENARIO_NAMES.nodeEdit;
  readonly taskId: string;
  readonly op: string;
  readonly nodeType: string;
  readonly enabled: boolean;
  record(input: unknown): Promise<ScenarioWriteResult>;
}

export function createNodeEditLearning(options: NodeEditLearningOptions): NodeEditLearning {
  if (!isObject(options)) fail(HOST_ERRORS.LEARNING_SCENARIO, 'node edit learning needs an options object');
  const learning = learningOf(options.learning);
  const taskId = assertTaskId(options.taskId);
  const op = assertText(options.op, 'op');
  const nodeType = assertText(options.nodeType, 'nodeType');

  async function record(input: unknown): Promise<ScenarioWriteResult> {
    if (!isObject(input)) fail(HOST_ERRORS.LEARNING_SCENARIO, 'node edit feedback needs an object');
    if (learning === null) return DISABLED_WRITE;
    const diff = diffJson(input.before, input.after);
    if (diff.changed.length === 0) return UNCHANGED_WRITE;
    return writeResult(await learning.record({
      kind: 'edit',
      taskId,
      text: clip(diff.summary, LEARNING_LIMITS.textMaxChars),
      attributes: attrs({
        [LEARNING_SCENARIO_KEYS.scenario]: LEARNING_SCENARIO_NAMES.nodeEdit,
        [LEARNING_SCENARIO_KEYS.nodeOp]: op,
        [LEARNING_SCENARIO_KEYS.nodeType]: nodeType,
      }),
    }));
  }

  return Object.freeze({
    contract: LEARNING_SCENARIO_CONTRACT,
    scenario: LEARNING_SCENARIO_NAMES.nodeEdit,
    taskId,
    op,
    nodeType,
    enabled: learning !== null,
    record,
  });
}

// ── M3: skill evolution seats, preference sink and review feedback ───────

export interface SkillEvolutionLearningOptions {
  readonly learning?: unknown;
  readonly taskId: unknown;
  /** Evaluator returning a finite score or `{ score, criterion? }`; null/undefined abstains. */
  readonly evaluate: unknown;
}

export interface SkillEvolutionStats {
  readonly accepted: number;
  readonly skipped: number;
  readonly invalid: number;
  readonly degraded: number;
  readonly pending: number;
}

export interface SkillScoreDetail {
  readonly score: number;
  readonly criterion?: string;
}

export interface SkillEvolutionLearning {
  readonly contract: typeof LEARNING_SCENARIO_CONTRACT;
  readonly scenario: typeof LEARNING_SCENARIO_NAMES.skillRefine;
  readonly taskId: string;
  readonly enabled: boolean;
  evaluate(skill: unknown): number;
  evaluateDetail(skill: unknown): SkillScoreDetail | null;
  preferenceSink(record: unknown): void;
  recordReview(input: unknown): Promise<ScenarioWriteResult>;
  recall(query: unknown, limit?: unknown): Promise<ScenarioHintResult>;
  flush(): Promise<void>;
  stats(): Readonly<SkillEvolutionStats>;
}

function normalizeEvaluation(value: unknown): SkillScoreDetail | null {
  if (typeof value === 'number' && Number.isFinite(value)) return { score: value };
  if (!isObject(value) || typeof value.score !== 'number' || !Number.isFinite(value.score)) return null;
  const criterion = typeof value.criterion === 'string' && value.criterion.trim().length > 0
    ? value.criterion.trim()
    : undefined;
  return criterion === undefined ? { score: value.score } : { score: value.score, criterion };
}

export function createSkillEvolutionLearning(options: SkillEvolutionLearningOptions): SkillEvolutionLearning {
  if (!isObject(options)) fail(HOST_ERRORS.LEARNING_SCENARIO, 'skill evolution learning needs an options object');
  const learning = learningOf(options.learning);
  const taskId = assertTaskId(options.taskId);
  if (typeof options.evaluate !== 'function') {
    fail(HOST_ERRORS.LEARNING_SCENARIO, 'evaluate must be a function');
  }
  const evaluator = options.evaluate as (skill: unknown) => unknown;
  const pendingSet = new Set<Promise<void>>();
  let accepted = 0;
  let skipped = 0;
  let invalid = 0;
  let degraded = 0;

  function evaluate(skill: unknown): number {
    const detail = normalizeEvaluation(evaluator(skill));
    if (detail === null) {
      fail(HOST_ERRORS.LEARNING_SCENARIO, 'skill evaluator must return a finite score');
    }
    return detail.score;
  }

  function evaluateDetail(skill: unknown): SkillScoreDetail | null {
    const detail = normalizeEvaluation(evaluator(skill));
    return detail === null ? null : Object.freeze(detail);
  }

  function preferenceSink(raw: unknown): void {
    if (learning === null) return;
    const outcome = isObject(raw) ? raw.outcome : undefined;
    if (!isObject(raw) || raw.schema !== __skills.SKILL_PREFERENCE_SCHEMA
      || typeof raw.aDigest !== 'string' || raw.aDigest.length === 0
      || typeof raw.bDigest !== 'string' || raw.bDigest.length === 0
      || (outcome !== 'a' && outcome !== 'b' && outcome !== 'tie' && outcome !== 'abstain')) {
      invalid += 1;
      return;
    }
    if (outcome === 'tie' || outcome === 'abstain') {
      skipped += 1;
      return;
    }
    const criterion = typeof raw.criterion === 'string' && raw.criterion.trim().length > 0
      ? clip(raw.criterion.trim(), LEARNING_LIMITS.textMaxChars)
      : undefined;
    const input: Record<string, unknown> = {
      kind: 'preference',
      taskId,
      attributes: attrs({
        [LEARNING_SCENARIO_KEYS.scenario]: LEARNING_SCENARIO_NAMES.skillRefine,
        [MICROGLIA_LEARNING_KEYS.chosenRun]: outcome === 'a' ? raw.aDigest : raw.bDigest,
        [MICROGLIA_LEARNING_KEYS.rejectedRun]: outcome === 'a' ? raw.bDigest : raw.aDigest,
      }),
    };
    if (criterion !== undefined) input.text = criterion;
    const tracked = (async () => {
      try {
        const result = await learning.record(input);
        if (isObject(result) && result.ok === true) accepted += 1;
        else degraded += 1;
      } catch {
        degraded += 1;
      }
    })();
    pendingSet.add(tracked);
    void tracked.then(() => { pendingSet.delete(tracked); });
  }

  async function recordReview(input: unknown): Promise<ScenarioWriteResult> {
    if (!isObject(input)) fail(HOST_ERRORS.LEARNING_SCENARIO, 'review feedback needs an object');
    const decision = input.decision;
    if (decision !== 'approved' && decision !== 'rejected') {
      fail(HOST_ERRORS.LEARNING_SCENARIO, 'decision must be approved or rejected');
    }
    if (input.note !== undefined && typeof input.note !== 'string') {
      fail(HOST_ERRORS.LEARNING_SCENARIO, 'note must be a string when provided');
    }
    if (input.proposalId !== undefined && typeof input.proposalId !== 'string') {
      fail(HOST_ERRORS.LEARNING_SCENARIO, 'proposalId must be a string when provided');
    }
    if (learning === null) return DISABLED_WRITE;
    const note = typeof input.note === 'string' && input.note.trim().length > 0
      ? clip(input.note.trim(), LEARNING_LIMITS.textMaxChars)
      : undefined;
    const proposalId = typeof input.proposalId === 'string' && input.proposalId.trim().length > 0
      ? input.proposalId.trim()
      : undefined;
    const recordInput: Record<string, unknown> = {
      kind: 'rating',
      taskId,
      value: decision === 'approved' ? 1 : -1,
      attributes: attrs({
        [LEARNING_SCENARIO_KEYS.scenario]: LEARNING_SCENARIO_NAMES.skillRefine,
        [LEARNING_SCENARIO_KEYS.proposal]: proposalId,
      }),
    };
    if (note !== undefined) recordInput.text = note;
    return writeResult(await learning.record(recordInput));
  }

  async function recall(query: unknown, limit?: unknown): Promise<ScenarioHintResult> {
    const text = assertText(query, 'query');
    const resolvedLimit = assertLimit(limit);
    if (learning === null) return DISABLED_HINT;
    return recallHints(learning, {
      query: clip(text, LEARNING_LIMITS.queryMaxChars),
      taskId,
      limit: resolvedLimit,
      attributes: attrs({ [LEARNING_SCENARIO_KEYS.scenario]: LEARNING_SCENARIO_NAMES.skillRefine }),
    });
  }

  async function flush(): Promise<void> {
    while (pendingSet.size > 0) {
      await Promise.all([...pendingSet]);
    }
  }

  return Object.freeze({
    contract: LEARNING_SCENARIO_CONTRACT,
    scenario: LEARNING_SCENARIO_NAMES.skillRefine,
    taskId,
    enabled: learning !== null,
    evaluate,
    evaluateDetail,
    preferenceSink,
    recordReview,
    recall,
    flush,
    stats: () => Object.freeze({ accepted, skipped, invalid, degraded, pending: pendingSet.size }),
  });
}
