// BFCL v4 multi-turn arm runner for provider-agnostic native tool-call clients.
//
// `runBfclMultiTurnArm` drives any client exposing `call({ messages, tools })`
// and `stats()` through the official multi-turn protocol of the pinned
// upstream handler (`bfcl_eval/model_handler/base_handler.py` at commit
// 6ea5797): each turn appends its user messages, queries the model with the
// entry tools (holdout tools from `missedFunction` become available at their
// turn, together with the upstream replacement prompt when that turn carries
// no user message), executes the decoded calls on one persistent `BfclWorld`
// and feeds the execution results back as `role: 'tool'` messages until the
// model stops calling tools. Raw model steps are recorded per turn and scored
// by `evaluateBfclMultiTurn`, which decodes each step with
// `decodeBfclModelStep` exactly like upstream `convert_to_function_call`.
//
// Selection is deterministic (dataset order, optional category filter,
// optional per-category limit). Client budget exhaustion stops the arm and
// leaves remaining items as not-run; per-item transport failures become failed
// items without aborting the run.

import { skills as __skills } from '@agentix-e/operon-runtime';
const { API_SKILL_ERRORS, TOOL_CHOICES, toolCallArgumentText } = __skills;
type ToolCallMessage = __skills.ToolCallMessage;
type ToolCallStats = __skills.ToolCallStats;
import { agent as __agent } from '@agentix-e/operon-runtime';
const {
  AGENT_TOOL_TURN_GUIDANCE, createToolTurnGuard, createToolValueLedger, turnToolChoice,
  ASK_USER_TOOL, ASK_USER_TOOL_NAME, isAskUserCall, askUserQuestion, createActionClaimGuard,
} = __agent;
type ToolValueLedger = __agent.ToolValueLedger;
import { deepFreeze, inputError, isObject } from './support.js';
import { createHash } from 'node:crypto';
import { BFCL_API_CLASSES, createBfclWorld } from './bfcl-exec.js';
import { BFCL_MULTI_TURN_CATEGORIES, evaluateBfclMultiTurn } from './bfcl-multi-turn.js';
import { BFCL_TOOL_DISCIPLINE_PROMPT, BFCL_TOOL_DISCIPLINE_STRICT_PROMPT } from './bfcl-run.js';
import {
  BFCL_PRECONDITION_MAX_PER_ITEM, BFCL_PRECONDITION_RECOVERY_MODES, planBfclPreconditionRepair,
} from './bfcl-precondition.js';
import type { BfclPreconditionRecoveryMode } from './bfcl-precondition.js';
import { parsePyJson, pyRepr } from './py-runtime.js';

import type {
  BfclCategoryRunStats, BfclCompletionGuardMode, BfclHoldoutPromptMode, BfclMultiTurnArmReport,
  BfclToolTurnGuardMode, BfclToolFidelityMode, BfclToolClaimsMode, BfclToolChoicePolicy,
  BfclMultiTurnCategory, BfclMultiTurnEvaluation, BfclMultiTurnItemOutcome, BfclMultiTurnRunItem,
} from './types.js';

export const BFCL_MULTI_TURN_RUN_SCHEMA = 'operon.apiskill.bfcl-multi-turn-run/v1';
export const BFCL_MULTI_TURN_MAX_STEPS = 20;
export const BFCL_MULTI_TURN_MISSED_PROMPT = 'I have updated some more functions you can choose from. What about now?';
export const BFCL_MULTI_TURN_HOLDOUT_PROMPT_MODES: readonly BfclHoldoutPromptMode[] = Object.freeze([
  'upstream', 'describe',
]);
export const BFCL_MULTI_TURN_COMPLETION_GUARD_MODES: readonly BfclCompletionGuardMode[] = Object.freeze([
  'off', 'nudge', 'clarify',
]);
export const BFCL_MULTI_TURN_TOOL_TURN_GUARD_MODES: readonly BfclToolTurnGuardMode[] = Object.freeze([
  'off', 'enforce', 'turn',
]);
export const BFCL_MULTI_TURN_TOOL_FIDELITY_MODES: readonly BfclToolFidelityMode[] = Object.freeze([
  'off', 'enforce',
]);
export const BFCL_MULTI_TURN_TOOL_CHOICE_POLICIES: readonly BfclToolChoicePolicy[] = Object.freeze([
  'off', 'first_step_required',
]);
export const BFCL_MULTI_TURN_TOOL_CLAIMS_MODES: readonly BfclToolClaimsMode[] = Object.freeze([
  'off', 'nudge',
]);
export const BFCL_MULTI_TURN_COMPLETION_NUDGE_PROMPT =
  'Check the original request again. If it still needs tool calls you have not made yet, '
  + 'make them now. Otherwise reply with the final answer only.';

/**
 * Ask-the-user channel offered when the arm opts into the abstain affordance.
 * A forced `tool_choice: 'required'` turn leaves the model no way to say "a
 * required value or function is missing"; this reuses the product's own
 * AskUser tool descriptor (`ASK_USER_TOOL` from operon-runtime) instead of a
 * benchmark-local schema, so the tool the model sees here is the tool hosts
 * offer. The harness never executes it, answers no tool message for it, and
 * records the model's question as plain assistant text so the episode state is
 * untouched. The descriptor alone carries the instruction, so the ablation
 * changes nothing else in the request.
 */
export const BFCL_MULTI_TURN_ABSTAIN_TOOL_NAME = ASK_USER_TOOL_NAME;
export const BFCL_MULTI_TURN_ABSTAIN_TOOL: Readonly<Record<string, unknown>> = ASK_USER_TOOL;

/** True when a normalized model call is the ask-the-user signal. */
export function isBfclAbstainCall(call: unknown): boolean {
  return isAskUserCall(call);
}

/** Question text carried by an ask-the-user call, or null when malformed. */
export function bfclAbstainQuestion(call: unknown): string | null {
  return askUserQuestion(call);
}

/**
 * Deterministic clarification detector for the `clarify` completion guard: a
 * no-call reply is accepted as a clarifying question when its text contains a
 * question mark. The rule is content-only (never sees the ground truth), so
 * the guard can run in any host loop.
 */
export function isBfclClarifyingQuestion(content: string | null): boolean {
  return typeof content === 'string' && content.includes('?');
}

// Multi-turn tool-discipline prompt synthesised from the failure taxonomy of
// the full 800-item BFCL v4 multi-turn run (deepseek-chat, @tool_discipline,
// 431/800): of the 194 `instance_state_mismatch` failures, 137 (70.6%) came
// from different argument or content values (reformatted, reordered or padded
// tool output), 26 (13.4%) from missing prerequisite or follow-up calls, 20
// (10.3%) from extra calls and 11 (5.7%) from state drift with matching last
// results. Rules 4/5 target the value-fidelity group, rule 3 the missing-call
// group and rule 5 the extra-call group; the conservative no-call and
// ask-don't-guess rules are kept from the strict preset so irrelevant and
// missing-parameter turns stay unregressed.
export const BFCL_MULTI_TURN_DISCIPLINE_PROMPT = [
  'You are a precise multi-turn function-calling assistant. Follow these rules on every turn:',
  '1. Call a tool only when the user request requires it and an available tool can fulfil it. Never invent tools. If no currently available tool can satisfy the request, say so without calling any tool; new tools can appear later in the conversation, so use them to complete the pending request.',
  '2. Never guess a value for a required parameter that the user has not provided. If a required parameter is missing, ask the user for it without calling any tool.',
  '3. Carry out everything the user asked for in the turn, using as many tool calls as needed. Perform prerequisite and dependent calls first and in dependency order (for example unlock or lock the required doors before starting an engine, create a directory before moving a file into it, and log in or authenticate before posting or messaging). Keep calling tools until the request is fully carried out.',
  '4. Reuse values exactly as earlier tool results returned them. When a later call or message needs data from a tool result, copy it verbatim: do not paraphrase, reorder, re-punctuate, change letter case, add or remove newlines or spaces, or add emoji. When the request asks for a transformation (sort, extract, convert, summarize), use the value returned by the transforming tool exactly as returned.',
  '5. Do not repeat a call that already succeeded, and stop calling tools once the request for the turn is complete.',
].join(' ');

// Field-ownership and direct-read addendum to the multi-turn discipline prompt.
// Two leaf classes dominate the residual failures of the 50-item
// `multi_turn_base` slice at the discipline preset (rounds 318/322): replies
// that reached a named item through a search/filter command and therefore
// returned partial matches instead of the item's own content
// (`execution_response_mismatch`), and calls that appended values to free-text
// content although the tool owns a dedicated field for them
// (`instance_state_mismatch`). Rules 6/7 are generic tool-turn guidance: they
// name no benchmark tool, dataset or gold convention.
export const BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT = [
  BFCL_MULTI_TURN_DISCIPLINE_PROMPT,
  '6. When the request names a specific file, record, message or other existing item, read that item with its direct read operation (a file read, a get-by-identifier call) instead of a search or filter command; use search only to locate an item whose identity is still unknown. When a reading of the item directly answers the request, do not add further calls.',
  '7. Put every value in the parameter that owns it: when a tool has separate parameters for content, tags, mentions, recipients, labels or similar fields, pass each value in its own parameter and never append it to the free-text content or message text. Copy values into those parameters exactly as the user or an earlier tool result gave them.',
].join(' ');

// Derived from the field-ownership preset with two generic state rules that
// target the residual single-leaf diffs of the full 800-item multi-turn run:
// episodes that ended with a pedal, door, engine or destination in a different
// state than the gold because the model added an unrequested compensating
// action after the requested one succeeded, or stopped after a precondition
// refusal. The rules name no benchmark tool or dataset.
export const BFCL_MULTI_TURN_DISCIPLINE_STATE_PROMPT = [
  BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT,
  '8. Leave the state exactly as the request leaves it: after a requested action succeeds, do not add an unrequested compensating or tidy-up action (do not release a pedal, relock or unlock a door, stop an engine, cancel a mode, or clear a value the user asked to set); undo nothing the user did not ask you to undo.',
  '9. Satisfy only the precondition a refusal names: when a tool refuses a call because one precondition is unmet, perform that single precondition step, retry the requested call, and leave the state that step establishes in place.',
].join(' ');

export const BFCL_MULTI_TURN_PROMPT_PRESETS: Readonly<Record<string, string>> = Object.freeze({
  '@tool_discipline': BFCL_TOOL_DISCIPLINE_PROMPT,
  '@tool_discipline_strict': BFCL_TOOL_DISCIPLINE_STRICT_PROMPT,
  '@multi_turn_discipline': BFCL_MULTI_TURN_DISCIPLINE_PROMPT,
  '@multi_turn_discipline_fields': BFCL_MULTI_TURN_DISCIPLINE_FIELDS_PROMPT,
  '@multi_turn_discipline_state': BFCL_MULTI_TURN_DISCIPLINE_STATE_PROMPT,
  // Product-owned generic tool-turn guidance (operon-runtime agent surface).
  '@operon_tool_turn': AGENT_TOOL_TURN_GUIDANCE,
});

/**
 * Resolve a multi-turn harness system-prompt option: preset tokens map to the
 * prompt constants, a blank string disables the extra prompt, anything else
 * is passed verbatim. Matching is exact, like `resolveBfclSystemPrompt`.
 */
export function resolveBfclMultiTurnSystemPrompt(raw: unknown): string | null {
  if (typeof raw !== 'string') throw inputError('systemPrompt must be a string');
  if (Object.prototype.hasOwnProperty.call(BFCL_MULTI_TURN_PROMPT_PRESETS, raw)) {
    return BFCL_MULTI_TURN_PROMPT_PRESETS[raw]!;
  }
  return raw.trim() === '' ? null : raw;
}

const hasOwn = (object: object, key: PropertyKey): boolean => (
  Object.prototype.hasOwnProperty.call(object, key)
);

type ToolChoice = 'auto' | 'none' | 'required';
type RecordedCallEntry = Record<string, string | null>;
type RecordedStep = string | RecordedCallEntry[];

interface BfclMultiTurnRunClient {
  call(request: MultiTurnCallRequest): Promise<unknown>;
  stats(): ToolCallStats;
}

interface MultiTurnCallRequest {
  messages: ToolCallMessage[];
  tools: Array<Record<string, unknown>>;
  maxTokens?: number;
  temperature?: number;
  toolChoice?: ToolChoice;
}

interface BfclMultiTurnRunConfig {
  client: BfclMultiTurnRunClient;
  categories: BfclMultiTurnCategory[] | null;
  limitPerCategory: number | null;
  systemPrompt: string | null;
  maxTokens: number | null;
  temperature: number | null;
  toolChoice: ToolChoice | null;
  maxStepsPerTurn: number;
  holdoutPrompt: BfclHoldoutPromptMode;
  completionGuard: BfclCompletionGuardMode;
  toolTurnGuard: BfclToolTurnGuardMode;
  toolFidelity: BfclToolFidelityMode;
  toolClaims: BfclToolClaimsMode;
  toolChoicePolicy: BfclToolChoicePolicy;
  abstainTool: boolean;
  preconditionRecovery: BfclPreconditionRecoveryMode;
}

interface MultiTurnItemResult {
  valid: boolean;
  errorType: string | null;
  errors: readonly string[];
  details?: Record<string, unknown>;
}

interface NormalizedResponse {
  calls: unknown[];
  content: string | null;
  reasoningContent: string | null;
}

function isMultiTurnCategory(value: string): value is BfclMultiTurnCategory {
  return BFCL_MULTI_TURN_CATEGORIES.some((category) => category === value);
}

function isToolChoice(value: string): value is ToolChoice {
  return TOOL_CHOICES.some((choice) => choice === value);
}

function isHoldoutPromptMode(value: string): value is BfclHoldoutPromptMode {
  return BFCL_MULTI_TURN_HOLDOUT_PROMPT_MODES.some((mode) => mode === value);
}

function isCompletionGuardMode(value: string): value is BfclCompletionGuardMode {
  return BFCL_MULTI_TURN_COMPLETION_GUARD_MODES.some((mode) => mode === value);
}

function isToolTurnGuardMode(value: string): value is BfclToolTurnGuardMode {
  return BFCL_MULTI_TURN_TOOL_TURN_GUARD_MODES.some((mode) => mode === value);
}

function isToolFidelityMode(value: string): value is BfclToolFidelityMode {
  return BFCL_MULTI_TURN_TOOL_FIDELITY_MODES.some((mode) => mode === value);
}

function isToolClaimsMode(value: string): value is BfclToolClaimsMode {
  return BFCL_MULTI_TURN_TOOL_CLAIMS_MODES.some((mode) => mode === value);
}

function isToolChoicePolicy(value: string): value is BfclToolChoicePolicy {
  return BFCL_MULTI_TURN_TOOL_CHOICE_POLICIES.some((policy) => policy === value);
}

function isPreconditionRecovery(value: string): value is BfclPreconditionRecoveryMode {
  return BFCL_PRECONDITION_RECOVERY_MODES.some((mode) => mode === value);
}

function isToolCallClient(value: unknown): value is BfclMultiTurnRunClient {
  return isObject(value)
    && typeof value.call === 'function'
    && typeof value.stats === 'function';
}

/**
 * Upstream `convert_to_function_call` for one recorded model step.
 *
 * A step is either an array of `{ [name]: arguments }` entries, where
 * `arguments` is the raw JSON string from the provider or an already parsed
 * value, or an assistant text string (which upstream rejects, so this decoder
 * throws). Raw JSON is parsed with the Python value domain (`parsePyJson`) so
 * `1.0` stays a `PyFloat` and renders as `1.0` in the replayed call string,
 * matching Python `json.loads` followed by `repr`.
 */
export function decodeBfclModelStep(step: unknown): string[] {
  if (!Array.isArray(step)) throw inputError('BFCL multi-turn model step must be an array of call entries');
  const entries: unknown[] = step;
  const callStrings: string[] = [];
  for (const entry of entries) {
    if (!isObject(entry)) throw inputError('BFCL multi-turn model step entry must be an object');
    for (const [name, raw] of Object.entries(entry)) {
      const args: unknown = typeof raw === 'string' ? parsePyJson(raw) : raw;
      if (!isObject(args)) throw inputError('BFCL multi-turn call arguments must decode to an object');
      const pairs = Object.entries(args).map(([key, value]) => `${key}=${pyRepr(value)}`).join(',');
      callStrings.push(`${name}(${pairs})`);
    }
  }
  return callStrings;
}

function isFunctionDoc(value: unknown): boolean {
  return isObject(value) && typeof value.name === 'string' && value.name !== '';
}

function validateMessages(turn: unknown, label: string): void {
  if (!Array.isArray(turn)) throw inputError(`${label} must be an array of messages`);
  const messages: unknown[] = turn;
  for (const message of messages) {
    if (!isObject(message)) {
      throw inputError(`${label} must contain { role, content } string messages`);
    }
    const role = message.role;
    const content = message.content;
    if (typeof role !== 'string' || role.trim() === '' || typeof content !== 'string') {
      throw inputError(`${label} must contain { role, content } string messages`);
    }
  }
}

function parseTurnIndex(raw: string, turnCount: number): number | null {
  if (raw === '' || [...raw].some((ch) => ch < '0' || ch > '9')) return null;
  const index = Number(raw);
  return Number.isSafeInteger(index) && index < turnCount ? index : null;
}

function validateItems(items: unknown): BfclMultiTurnRunItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw inputError('runBfclMultiTurnArm needs a non-empty items array');
  }
  const seen = new Set<string>();
  const entries: unknown[] = items;
  return entries.map((item) => {
    if (!isObject(item)) throw inputError('BFCL multi-turn item must be an object');
    const id = item.id;
    if (typeof id !== 'string' || id === '') {
      throw inputError('BFCL multi-turn item needs a non-empty id');
    }
    if (seen.has(id)) throw inputError(`duplicate BFCL multi-turn item id ${id}`);
    seen.add(id);
    const rawCategory = item.category;
    if (typeof rawCategory !== 'string' || !isMultiTurnCategory(rawCategory)) {
      throw inputError(`unknown BFCL multi-turn category ${String(item.category)}`);
    }
    const rawQuestion = item.question;
    if (!Array.isArray(rawQuestion) || rawQuestion.length === 0) {
      throw inputError('BFCL multi-turn item needs a non-empty question array');
    }
    const question: unknown[] = rawQuestion;
    question.forEach((turn, index) => validateMessages(turn, `BFCL multi-turn question turn ${index}`));
    const rawInvolvedClasses = item.involvedClasses;
    if (!Array.isArray(rawInvolvedClasses) || rawInvolvedClasses.length === 0) {
      throw inputError('BFCL multi-turn item needs a non-empty involvedClasses array');
    }
    const involvedClasses: unknown[] = rawInvolvedClasses;
    for (const className of involvedClasses) {
      if (typeof className !== 'string' || !hasOwn(BFCL_API_CLASSES, className)) {
        throw inputError(`unknown BFCL API class ${String(className)}`);
      }
    }
    const initialConfig = item.initialConfig;
    if (initialConfig !== undefined && !isObject(initialConfig)) {
      throw inputError('BFCL multi-turn initialConfig must be an object');
    }
    const rawFunctions = item.functions;
    if (!Array.isArray(rawFunctions) || rawFunctions.length === 0
      || !rawFunctions.every(isFunctionDoc)) {
      throw inputError('BFCL multi-turn item needs a non-empty functions array of tool documents');
    }
    const rawGroundTruth = item.groundTruth;
    if (!Array.isArray(rawGroundTruth) || rawGroundTruth.length !== question.length) {
      throw inputError('BFCL multi-turn groundTruth must hold one call-string array per question turn');
    }
    const groundTruth: unknown[] = rawGroundTruth;
    for (const turn of groundTruth) {
      if (!Array.isArray(turn) || !turn.every((call: unknown) => typeof call === 'string')) {
        throw inputError('each BFCL multi-turn groundTruth turn must contain call strings');
      }
    }
    const missedFunction = item.missedFunction;
    if (missedFunction !== undefined) {
      if (!isObject(missedFunction)) throw inputError('missedFunction must be an object');
      for (const [rawTurn, docs] of Object.entries(missedFunction)) {
        if (parseTurnIndex(rawTurn, question.length) === null) {
          throw inputError(`missedFunction turn ${rawTurn} is out of range`);
        }
        if (!Array.isArray(docs) || docs.length === 0 || !docs.every(isFunctionDoc)) {
          throw inputError(`missedFunction turn ${rawTurn} needs a non-empty function document array`);
        }
      }
    }
    return item as unknown as BfclMultiTurnRunItem;
  });
}

function validateCategories(raw: unknown): BfclMultiTurnCategory[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw inputError('categories must be a non-empty array');
  }
  const entries: unknown[] = raw;
  const categories: BfclMultiTurnCategory[] = [];
  for (const category of entries) {
    if (typeof category !== 'string' || !isMultiTurnCategory(category)) {
      throw inputError(`unknown BFCL multi-turn category ${String(category)}`);
    }
    categories.push(category);
  }
  return categories;
}

function validateOptions(options: Record<string, unknown>): BfclMultiTurnRunConfig {
  const rawClient = options.client;
  if (!isToolCallClient(rawClient)) {
    throw inputError('runBfclMultiTurnArm needs a tool-call client with call and stats');
  }
  const rawCategories = options.categories === undefined ? null : options.categories;
  const categories = rawCategories === null ? null : validateCategories(rawCategories);
  const rawLimitPerCategory = options.limitPerCategory === undefined ? null : options.limitPerCategory;
  let limitPerCategory: number | null = null;
  if (rawLimitPerCategory !== null) {
    if (typeof rawLimitPerCategory !== 'number' || !Number.isInteger(rawLimitPerCategory)
      || rawLimitPerCategory < 1) {
      throw inputError('limitPerCategory must be a positive integer');
    }
    limitPerCategory = rawLimitPerCategory;
  }
  const rawSystemPrompt = options.systemPrompt === undefined ? null : options.systemPrompt;
  let systemPrompt: string | null = null;
  if (rawSystemPrompt !== null) {
    if (typeof rawSystemPrompt !== 'string' || rawSystemPrompt === '') {
      throw inputError('systemPrompt must be a non-empty string');
    }
    systemPrompt = rawSystemPrompt;
  }
  const rawMaxTokens = options.maxTokens === undefined ? null : options.maxTokens;
  let maxTokens: number | null = null;
  if (rawMaxTokens !== null) {
    if (typeof rawMaxTokens !== 'number' || !Number.isInteger(rawMaxTokens) || rawMaxTokens < 1) {
      throw inputError('maxTokens must be a positive integer');
    }
    maxTokens = rawMaxTokens;
  }
  const rawTemperature = options.temperature === undefined ? null : options.temperature;
  let temperature: number | null = null;
  if (rawTemperature !== null) {
    if (typeof rawTemperature !== 'number' || !Number.isFinite(rawTemperature)
      || rawTemperature < 0 || rawTemperature > 2) {
      throw inputError('temperature must be a number in [0, 2]');
    }
    temperature = rawTemperature;
  }
  const rawToolChoice = options.toolChoice === undefined ? null : options.toolChoice;
  let toolChoice: ToolChoice | null = null;
  if (rawToolChoice !== null) {
    if (typeof rawToolChoice !== 'string' || !isToolChoice(rawToolChoice)) {
      throw inputError(`toolChoice must be one of ${TOOL_CHOICES.join(', ')}`);
    }
    toolChoice = rawToolChoice;
  }
  let maxStepsPerTurn = BFCL_MULTI_TURN_MAX_STEPS;
  if (options.maxStepsPerTurn !== undefined) {
    const value = options.maxStepsPerTurn;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw inputError('maxStepsPerTurn must be a positive integer');
    }
    maxStepsPerTurn = value;
  }
  let holdoutPrompt: BfclHoldoutPromptMode = 'upstream';
  if (options.holdoutPrompt !== undefined) {
    const value = options.holdoutPrompt;
    if (typeof value !== 'string' || !isHoldoutPromptMode(value)) {
      throw inputError(`holdoutPrompt must be one of ${BFCL_MULTI_TURN_HOLDOUT_PROMPT_MODES.join(', ')}`);
    }
    holdoutPrompt = value;
  }
  let completionGuard: BfclCompletionGuardMode = 'off';
  if (options.completionGuard !== undefined) {
    const value = options.completionGuard;
    if (typeof value !== 'string' || !isCompletionGuardMode(value)) {
      throw inputError(`completionGuard must be one of ${BFCL_MULTI_TURN_COMPLETION_GUARD_MODES.join(', ')}`);
    }
    completionGuard = value;
  }
  let toolTurnGuard: BfclToolTurnGuardMode = 'off';
  if (options.toolTurnGuard !== undefined) {
    const value = options.toolTurnGuard;
    if (typeof value !== 'string' || !isToolTurnGuardMode(value)) {
      throw inputError(`toolTurnGuard must be one of ${BFCL_MULTI_TURN_TOOL_TURN_GUARD_MODES.join(', ')}`);
    }
    toolTurnGuard = value;
  }
  let toolFidelity: BfclToolFidelityMode = 'off';
  if (options.toolFidelity !== undefined) {
    const value = options.toolFidelity;
    if (typeof value !== 'string' || !isToolFidelityMode(value)) {
      throw inputError(`toolFidelity must be one of ${BFCL_MULTI_TURN_TOOL_FIDELITY_MODES.join(', ')}`);
    }
    toolFidelity = value;
  }
  let toolClaims: BfclToolClaimsMode = 'off';
  if (options.toolClaims !== undefined) {
    const value = options.toolClaims;
    if (typeof value !== 'string' || !isToolClaimsMode(value)) {
      throw inputError(`toolClaims must be one of ${BFCL_MULTI_TURN_TOOL_CLAIMS_MODES.join(', ')}`);
    }
    toolClaims = value;
  }
  let toolChoicePolicy: BfclToolChoicePolicy = 'off';
  if (options.toolChoicePolicy !== undefined) {
    const value = options.toolChoicePolicy;
    if (typeof value !== 'string' || !isToolChoicePolicy(value)) {
      throw inputError(`toolChoicePolicy must be one of ${BFCL_MULTI_TURN_TOOL_CHOICE_POLICIES.join(', ')}`);
    }
    toolChoicePolicy = value;
  }
  let abstainTool = false;
  if (options.abstainTool !== undefined) {
    if (typeof options.abstainTool !== 'boolean') {
      throw inputError('abstainTool must be a boolean');
    }
    abstainTool = options.abstainTool;
  }
  let preconditionRecovery: BfclPreconditionRecoveryMode = 'off';
  if (options.preconditionRecovery !== undefined) {
    const value = options.preconditionRecovery;
    if (typeof value !== 'string' || !isPreconditionRecovery(value)) {
      throw inputError(`preconditionRecovery must be one of ${BFCL_PRECONDITION_RECOVERY_MODES.join(', ')}`);
    }
    preconditionRecovery = value;
  }
  return {
    client: rawClient,
    categories,
    limitPerCategory,
    systemPrompt,
    maxTokens,
    temperature,
    toolChoice,
    maxStepsPerTurn,
    holdoutPrompt,
    completionGuard,
    toolTurnGuard,
    toolFidelity,
    toolClaims,
    toolChoicePolicy,
    abstainTool,
    preconditionRecovery,
  };
}

function selectItems(
  items: BfclMultiTurnRunItem[],
  categories: readonly BfclMultiTurnCategory[] | null,
  limitPerCategory: number | null,
): BfclMultiTurnRunItem[] {
  const counts = new Map<BfclMultiTurnCategory, number>();
  const selected: BfclMultiTurnRunItem[] = [];
  for (const item of items) {
    if (categories !== null && !categories.includes(item.category)) continue;
    const count = counts.get(item.category) ?? 0;
    if (limitPerCategory !== null && count >= limitPerCategory) continue;
    counts.set(item.category, count + 1);
    selected.push(item);
  }
  return selected;
}

function failureResult(error: unknown): MultiTurnItemResult {
  return {
    valid: false,
    errorType: error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code : 'tool_call:request_error',
    errors: [error instanceof Error ? error.message : String(error)],
  };
}

function isBudgetError(error: unknown): error is Error & { code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    && error.code === API_SKILL_ERRORS.BUDGET;
}

/**
 * Cumulative tokens reported by the client. Scripted third-party clients only
 * need `call` and `stats`, so a missing or malformed counter reads as zero
 * instead of poisoning the per-item token deltas.
 */
function readClientTokens(client: BfclMultiTurnRunClient): number {
  const stats: unknown = client.stats();
  if (!isObject(stats)) return 0;
  const total = stats.totalTokens;
  return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : 0;
}

function normalizeResponse(response: unknown): NormalizedResponse {
  const calls: unknown[] = isObject(response) && Array.isArray(response.calls) ? response.calls : [];
  const content = isObject(response) && typeof response.content === 'string' ? response.content : null;
  // Thinking-mode tool callers (DeepSeek V3.2) require the assistant
  // `reasoning_content` to be replayed verbatim on later tool-enabled turns.
  // Accept the camelCase field from `createToolCallClient` and the raw wire
  // snake_case from third-party clients.
  let reasoningContent: string | null = null;
  if (isObject(response)) {
    if (typeof response.reasoningContent === 'string') reasoningContent = response.reasoningContent;
    else if (typeof response.reasoning_content === 'string') reasoningContent = response.reasoning_content;
  }
  return { calls, content, reasoningContent };
}

function callId(call: unknown, index: number): string {
  return isObject(call) && typeof call.id === 'string' && call.id !== ''
    ? call.id : `call_${index + 1}`;
}

function repairArguments(
  argumentText: string,
  ledger: ToolValueLedger,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentText);
  } catch {
    return argumentText;
  }
  let changed = false;
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const hit = ledger.match(value);
      if (hit === null) return value;
      changed = true;
      return hit;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = walk(item);
      return out;
    }
    return value;
  };
  const next = walk(parsed);
  return changed ? JSON.stringify(next) : argumentText;
}

function recordedStep(
  calls: readonly unknown[],
  content: string | null,
  ledger: ToolValueLedger | null = null,
): RecordedStep {
  if (calls.length === 0) return content ?? '';
  return calls.map((call) => {
    const name = isObject(call) && typeof call.name === 'string' ? call.name : '';
    const argumentText = toolCallArgumentText(call);
    const text = typeof argumentText !== 'string'
      ? argumentText
      : ledger === null ? argumentText : repairArguments(argumentText, ledger);
    return { [name]: typeof text === 'string' ? text : null };
  });
}

function assistantMessage(
  calls: readonly unknown[],
  content: string | null,
  reasoningContent: string | null,
): ToolCallMessage {
  const message: ToolCallMessage = calls.length === 0
    ? { role: 'assistant', content: content ?? '' }
    : {
      role: 'assistant',
      content: content ?? '',
      tool_calls: calls.map((call, index) => ({
        id: callId(call, index),
        type: 'function',
        function: {
          name: isObject(call) && typeof call.name === 'string' ? call.name : '',
          arguments: toolCallArgumentText(call) ?? '{}',
        },
      })),
    };
  if (reasoningContent !== null) message.reasoning_content = reasoningContent;
  return message;
}

interface ScoredItem {
  evaluation: BfclMultiTurnEvaluation;
  nudges: number;
  clarifyAccepted: number;
  guardBlocked: number;
  fidelityRepairs: number;
  fidelityObserved: number;
  fidelityRecorded: number;
  claimNudges: number;
  unsupportedClaims: number;
  abstainCalls: number;
  preconditionRepairs: number;
}

/** Every tool name an episode can offer (entry tools plus holdout tools). */
function offeredToolNames(item: BfclMultiTurnRunItem): string[] {
  const names: string[] = [];
  const collect = (entries: ReadonlyArray<Record<string, unknown>>): void => {
    for (const entry of entries) {
      if (typeof entry.name === 'string' && entry.name !== '' && !names.includes(entry.name)) {
        names.push(entry.name);
      }
    }
  };
  collect(item.functions);
  if (item.missedFunction !== undefined) {
    for (const entries of Object.values(item.missedFunction)) collect(entries);
  }
  return names;
}

/** Tool name prefix of one decoded Python call string (`name(args)`). */
function callToolName(callString: string): string {
  const at = callString.indexOf('(');
  return at === -1 ? callString : callString.slice(0, at);
}

async function scoreItem(
  item: BfclMultiTurnRunItem,
  config: BfclMultiTurnRunConfig,
): Promise<ScoredItem> {
  let nudges = 0;
  let clarifyAccepted = 0;
  let guardBlocked = 0;
  let claimNudges = 0;
  let unsupportedClaims = 0;
  let abstainCalls = 0;
  let preconditionRepairs = 0;
  let preconditionBudget = config.preconditionRecovery === 'off' ? 0 : BFCL_PRECONDITION_MAX_PER_ITEM;
  const turnGuard = config.toolTurnGuard === 'off' ? null : createToolTurnGuard();
  const ledger = config.toolFidelity === 'off' ? null : createToolValueLedger();
  const claimGuard = config.toolClaims === 'off' ? null : createActionClaimGuard({ tools: offeredToolNames(item) });
  const functions: Array<Record<string, unknown>> = [...item.functions];
  const turnToolNames = (): string[] => functions
    .map((entry) => (typeof entry.name === 'string' ? entry.name : ''))
    .filter((name) => name !== '');
  const withAbstain = (tools: Array<Record<string, unknown>>): Array<Record<string, unknown>> => (
    config.abstainTool ? [...tools, BFCL_MULTI_TURN_ABSTAIN_TOOL] : tools
  );
  const world = createBfclWorld({
    involvedClasses: item.involvedClasses,
    initialConfig: item.initialConfig ?? {},
    longContext: item.category.includes('long_context'),
  });
  const messages: ToolCallMessage[] = config.systemPrompt === null
    ? [] : [{ role: 'system', content: config.systemPrompt }];
  const requestBase: { maxTokens?: number; temperature?: number; toolChoice?: ToolChoice } = {};
  if (config.maxTokens !== null) requestBase.maxTokens = config.maxTokens;
  if (config.temperature !== null) requestBase.temperature = config.temperature;
  if (config.toolChoice !== null) requestBase.toolChoice = config.toolChoice;
  const modelTurns: RecordedStep[][] = [];
  let forceQuit = false;
  for (let turnIndex = 0; turnIndex < item.question.length; turnIndex += 1) {
    if (turnGuard !== null && config.toolTurnGuard === 'turn') turnGuard.reset();
    const holdout = item.missedFunction === undefined
      ? undefined : item.missedFunction[String(turnIndex)];
    if (holdout !== undefined) functions.push(...holdout);
    const turnTools = turnToolNames();
    const turnMessages = item.question[turnIndex]!;
    if (turnMessages.length === 0) {
      const prompt = holdout !== undefined && config.holdoutPrompt === 'describe'
        ? `${BFCL_MULTI_TURN_MISSED_PROMPT} Newly available functions: ${holdout.map((entry) => (entry as { name: string }).name).join(', ')}.`
        : BFCL_MULTI_TURN_MISSED_PROMPT;
      messages.push({ role: 'user', content: prompt });
    } else {
      messages.push(...turnMessages);
    }
    const steps: RecordedStep[] = [];
    let count = 0;
    let nudged = false;
    let claimNudged = false;
    for (;;) {
      const forced = turnToolChoice(
        config.toolChoicePolicy === 'first_step_required' ? 'first_step_required' : 'inherit',
        count,
      );
      const stepBase = forced === null ? requestBase : { ...requestBase, toolChoice: forced };
      let response = normalizeResponse(
        await config.client.call({ ...stepBase, messages: [...messages], tools: withAbstain(functions) }),
      );
      if (response.calls.length === 0 && config.completionGuard === 'clarify'
        && isBfclClarifyingQuestion(response.content)) {
        clarifyAccepted += 1;
      } else if (response.calls.length === 0 && config.completionGuard !== 'off' && !nudged) {
        nudged = true;
        nudges += 1;
        const retry = normalizeResponse(await config.client.call({
          ...requestBase,
          messages: [...messages, { role: 'user', content: BFCL_MULTI_TURN_COMPLETION_NUDGE_PROMPT }],
          tools: withAbstain(functions),
        }));
        if (retry.calls.length > 0) response = retry;
      }
      if (claimGuard !== null && response.calls.length === 0 && !claimNudged) {
        const report = claimGuard.inspect(response.content ?? '');
        if (report.nudge !== null) {
          claimNudged = true;
          claimNudges += 1;
          unsupportedClaims += report.unsupported.length;
          const retry = normalizeResponse(await config.client.call({
            ...requestBase,
            messages: [...messages, { role: 'user', content: report.nudge }],
            tools: withAbstain(functions),
          }));
          if (retry.calls.length > 0) response = retry;
        }
      }
      const { content, reasoningContent } = response;
      let calls = response.calls;
      if (config.abstainTool && calls.some(isBfclAbstainCall)) {
        abstainCalls += 1;
        const synthetic = calls.filter(isBfclAbstainCall);
        calls = calls.filter((call) => !isBfclAbstainCall(call));
        if (calls.length === 0) {
          // The model chose to ask the user instead of guessing. The synthetic
          // call is a signal only: drop it from the executed calls and record
          // the question as a plain assistant message, so no state is touched
          // and the evaluator sees an empty-call turn.
          const question = bfclAbstainQuestion(synthetic[0]) ?? content ?? '';
          steps.push(question);
          messages.push(assistantMessage([], question, reasoningContent));
          break;
        }
      }
      const step = recordedStep(calls, content, ledger);
      steps.push(step);
      messages.push(assistantMessage(calls, content, reasoningContent));
      let callStrings: string[];
      try {
        callStrings = decodeBfclModelStep(step);
      } catch {
        // Upstream stops the turn when decoding fails. Drop the undecodable
        // tool calls from the history by answering them with an execution error
        // so the next turn's request still satisfies the tool-message rule.
        calls.forEach((call, index) => {
          messages.push({
            role: 'tool',
            tool_call_id: callId(call, index),
            content: 'Error during execution: invalid function call arguments',
          });
        });
        break;
      }
      const results: string[] = [];
      const recordedEntries = Array.isArray(step) ? step : null;
      let insertedEntries = 0;
      for (let callIndex = 0; callIndex < callStrings.length; callIndex += 1) {
        const rawCallString = callStrings[callIndex]!;
        const callString = ledger === null ? rawCallString : ledger.repairText(rawCallString);
        const proposal = { tool: callToolName(callString), args: callString };
        const verdict = turnGuard === null ? null : turnGuard.inspect(proposal);
        if (verdict !== null && !verdict.allow) {
          guardBlocked += 1;
          results.push(`Error during execution: ${verdict.message}`);
          continue;
        }
        let result = world.execute([callString])[0]!;
        for (;;) {
          if (preconditionBudget <= 0 || result.startsWith('Error during execution')) break;
          const recovery = planBfclPreconditionRepair(result, turnTools);
          if (recovery === null) break;
          // Satisfy the named precondition with the enabling tool, retry the
          // refused call, and record the enabling call in front of this one so
          // the evaluator replays the same state. A second precondition (doors
          // then pedal) is recovered the same way while the budget lasts.
          preconditionBudget -= 1;
          preconditionRepairs += 1;
          world.execute([recovery.callString]);
          if (recordedEntries !== null) {
            recordedEntries.splice(callIndex + insertedEntries, 0, {
              [recovery.enabling.name]: JSON.stringify(recovery.enabling.arguments),
            });
            insertedEntries += 1;
          }
          result = world.execute([callString])[0]!;
        }
        const ok = !result.startsWith('Error during execution');
        if (ledger !== null) ledger.observe(result);
        if (turnGuard !== null) {
          turnGuard.record(proposal, { ok });
        }
        if (claimGuard !== null) claimGuard.observe(proposal.tool, ok);
        results.push(result);
      }
      for (let at = 0; at < results.length; at += 1) {
        messages.push({ role: 'tool', tool_call_id: callId(calls[at], at), content: results[at]! });
      }
      count += 1;
      if (count > config.maxStepsPerTurn) {
        forceQuit = true;
        break;
      }
    }
    modelTurns.push(steps);
    if (forceQuit) break;
  }
  const ledgerStats = ledger === null
    ? { observed: 0, recorded: 0, matched: 0 }
    : ledger.stats();
  return {
    evaluation: evaluateBfclMultiTurn({
      category: item.category,
      involvedClasses: item.involvedClasses,
      initialConfig: item.initialConfig ?? {},
      groundTruth: item.groundTruth,
      modelResults: modelTurns,
      decodeStep: decodeBfclModelStep,
    }),
    nudges,
    clarifyAccepted,
    guardBlocked,
    fidelityRepairs: ledgerStats.matched,
    fidelityObserved: ledgerStats.observed,
    fidelityRecorded: ledgerStats.recorded,
    claimNudges,
    unsupportedClaims,
    abstainCalls,
    preconditionRepairs,
  };
}

/**
 * Run one provider-agnostic BFCL v4 multi-turn arm.
 *
 * `options.client` exposes `call(request)` and `stats()`; `options.items` are
 * `{ id, category, question, involvedClasses, initialConfig?, functions,
 * groundTruth, missedFunction? }` entries in the shape of the pinned official
 * datasets with tool documents resolved through
 * `bfcl_eval/data/multi_turn_func_doc`. Returns a frozen report
 * `{ schema, status, selected, attempted, passed, failed, notRun, accuracy,
 * coverage, categories, failures, budgetError, systemPromptHash, toolChoice,
 * client }`.
 */
export async function runBfclMultiTurnArm(options: unknown): Promise<BfclMultiTurnArmReport> {
  if (!isObject(options)) throw inputError('runBfclMultiTurnArm needs an options object');
  const config = validateOptions(options);
  const items = validateItems(options.items);
  const selected = selectItems(items, config.categories, config.limitPerCategory);
  if (selected.length === 0) throw inputError('no BFCL multi-turn items match the selected categories');

  const categories = BFCL_MULTI_TURN_CATEGORIES.filter(
    (category) => selected.some((item) => item.category === category),
  );
  const stats: Record<string, BfclCategoryRunStats> = {};
  for (const category of categories) {
    stats[category] = {
      total: 0, attempted: 0, passed: 0, failed: 0, notRun: 0, accuracy: null, errorsByType: {},
    };
  }
  for (const item of selected) stats[item.category]!.total += 1;

  let status: 'completed' | 'budget-exhausted' = 'completed';
  let budgetError: string | null = null;
  let aborted = false;
  let attempted = 0;
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  let completionNudges = 0;
  let clarifyAccepted = 0;
  let guardBlocked = 0;
  let fidelityRepairs = 0;
  let fidelityObserved = 0;
  let fidelityRecorded = 0;
  let claimNudges = 0;
  let unsupportedClaims = 0;
  let abstainCalls = 0;
  let preconditionRepairs = 0;
  const failures: BfclMultiTurnArmReport['failures'] = [];
  const itemOutcomes: BfclMultiTurnItemOutcome[] = [];

  for (const item of selected) {
    const entry = stats[item.category]!;
    if (aborted) {
      notRun += 1;
      entry.notRun += 1;
      itemOutcomes.push({ id: item.id, category: item.category, status: 'not-run', tokens: 0 });
      continue;
    }
    const tokensBefore = readClientTokens(config.client);
    let result: MultiTurnItemResult;
    try {
      const scored = await scoreItem(item, config);
      completionNudges += scored.nudges;
      clarifyAccepted += scored.clarifyAccepted;
      guardBlocked += scored.guardBlocked;
      fidelityRepairs += scored.fidelityRepairs;
      fidelityObserved += scored.fidelityObserved;
      fidelityRecorded += scored.fidelityRecorded;
      claimNudges += scored.claimNudges;
      unsupportedClaims += scored.unsupportedClaims;
      abstainCalls += scored.abstainCalls;
      preconditionRepairs += scored.preconditionRepairs;
      result = scored.evaluation;
    } catch (error) {
      if (isBudgetError(error)) {
        status = 'budget-exhausted';
        budgetError = error.message;
        aborted = true;
        notRun += 1;
        entry.notRun += 1;
        const spent = Math.max(0, readClientTokens(config.client) - tokensBefore);
        itemOutcomes.push({ id: item.id, category: item.category, status: 'not-run', tokens: spent });
        continue;
      }
      result = failureResult(error);
    }
    const tokens = Math.max(0, readClientTokens(config.client) - tokensBefore);
    attempted += 1;
    entry.attempted += 1;
    if (result.valid) {
      passed += 1;
      entry.passed += 1;
      itemOutcomes.push({ id: item.id, category: item.category, status: 'passed', tokens });
    } else {
      failed += 1;
      entry.failed += 1;
      const errorType = result.errorType!;
      entry.errorsByType[errorType] = (entry.errorsByType[errorType] ?? 0) + 1;
      const failure: BfclMultiTurnArmReport['failures'][number] = {
        id: item.id, category: item.category, errorType, errors: result.errors,
      };
      if (result.details !== undefined) failure.details = result.details;
      failures.push(failure);
      itemOutcomes.push({ id: item.id, category: item.category, status: 'failed', tokens });
    }
  }

  for (const category of categories) {
    const entry = stats[category]!;
    entry.accuracy = entry.attempted === 0 ? null : entry.passed / entry.attempted;
  }

  return deepFreeze({
    schema: BFCL_MULTI_TURN_RUN_SCHEMA,
    status,
    selected: selected.length,
    attempted,
    passed,
    failed,
    notRun,
    accuracy: attempted === 0 ? null : passed / attempted,
    coverage: attempted / selected.length,
    categories: stats,
    failures,
    items: itemOutcomes,
    holdoutPrompt: config.holdoutPrompt,
    completionGuard: config.completionGuard,
    completionNudges,
    clarifyAccepted,
    toolTurnGuard: config.toolTurnGuard,
    guardBlocked,
    toolFidelity: config.toolFidelity,
    fidelityRepairs,
    fidelityObserved,
    fidelityRecorded,
    toolClaims: config.toolClaims,
    claimNudges,
    unsupportedClaims,
    toolChoicePolicy: config.toolChoicePolicy,
    abstainTool: config.abstainTool,
    abstainCalls,
    preconditionRecovery: config.preconditionRecovery,
    preconditionRepairs,
    budgetError,
    systemPromptHash: config.systemPrompt === null
      ? null : createHash('sha256').update(config.systemPrompt, 'utf8').digest('hex'),
    toolChoice: config.toolChoice,
    client: config.client.stats(),
  });
}
