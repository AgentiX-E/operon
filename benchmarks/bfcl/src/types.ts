import type { BfclPreconditionRecoveryMode } from './bfcl-precondition.js';

// BFCL fixture types (benchmark side only).
//
// Moved out of the runtime skills engine so the product export surface does
// not ship evaluation harness types. Shared tool-call types come from the
// product package through its public type exports.

import { skills as __skills } from '@agentix-e/operon-runtime';
type ChatStats = __skills.ChatStats;
type ToolCallMessage = __skills.ToolCallMessage;
type ToolCallStats = __skills.ToolCallStats;

import type { BfclLiteralArgsMode } from './bfcl-literal-args.js';

export type BfclCategory =
  | 'simple_python' | 'simple_java' | 'simple_javascript' | 'multiple' | 'parallel' | 'parallel_multiple' | 'irrelevance'
  | 'live_simple' | 'live_multiple' | 'live_parallel' | 'live_parallel_multiple'
  | 'live_relevance' | 'live_irrelevance';

export interface BfclEvaluation {
  schema: 'operon.apiskill.bfcl/v1';
  valid: boolean;
  errorType: string | null;
  errors: readonly string[];
}

export interface BfclRunItem {
  id: string;
  category: BfclCategory;
  messages: ToolCallMessage[];
  functions: Array<Record<string, unknown>>;
  groundTruth?: Array<Record<string, unknown>>;
}

export interface BfclCategoryRunStats {
  total: number;
  attempted: number;
  passed: number;
  failed: number;
  notRun: number;
  accuracy: number | null;
  errorsByType: Record<string, number>;
}

export type BfclToolChoice = 'auto' | 'none' | 'required';

export interface BfclArmReport {
  schema: 'operon.apiskill.bfcl-run/v1';
  status: 'completed' | 'budget-exhausted';
  selected: number;
  attempted: number;
  passed: number;
  failed: number;
  notRun: number;
  accuracy: number | null;
  coverage: number;
  categories: Record<string, BfclCategoryRunStats>;
  failures: Array<{ id: string; category: BfclCategory; errorType: string; errors: readonly string[] }>;
  budgetError: string | null;
  systemPromptHash: string | null;
  toolChoice: BfclToolChoice | null;
  /** Whether the deterministic call-schema repair turn was enabled (ablation switch). */
  schemaRepair: boolean;
  /** Items that received one schema repair turn. */
  repaired: number;
  /** Whether the one-turn abstention review was enabled (ablation switch). */
  abstentionReview: boolean;
  /** Items that received one abstention review turn. */
  reviewed: number;
  /** Literal-argument mode: `off` keeps the dataset schema, `string` asks for source-literal strings. */
  literalArgs: BfclLiteralArgsMode;
  client: ToolCallStats;
}

export interface BfclPromptModeCall {
  name: string;
  arguments: Record<string, unknown>;
  valid: boolean;
  error: string | null;
}

export interface BfclPromptArmReport {
  schema: 'operon.apiskill.bfcl-prompt-mode/v1';
  status: 'completed' | 'budget-exhausted';
  selected: number;
  attempted: number;
  passed: number;
  failed: number;
  notRun: number;
  accuracy: number | null;
  coverage: number;
  categories: Record<string, BfclCategoryRunStats>;
  failures: Array<{ id: string; category: BfclCategory; errorType: string; errors: readonly string[] }>;
  budgetError: string | null;
  systemPromptHash: string | null;
  protocolHash: string;
  client: ChatStats;
}

export interface BfclMultiTurnRunItem {
  id: string;
  category: BfclMultiTurnCategory;
  question: Array<Array<{ role: string; content: string }>>;
  involvedClasses: string[];
  initialConfig?: Record<string, unknown>;
  functions: Array<Record<string, unknown>>;
  groundTruth: string[][];
  missedFunction?: Record<string, Array<Record<string, unknown>>>;
}

export type BfclMultiTurnItemStatus = 'passed' | 'failed' | 'not-run';

/**
 * Turn prompt used when a `missed_function` holdout turn adds tools:
 * `upstream` sends the pinned official message verbatim, `describe` appends
 * the names of the functions that became available (MCP-style list-changed
 * notification carried in the user turn).
 */
export type BfclHoldoutPromptMode = 'upstream' | 'describe';

/**
 * Turn completion guard mode: `off` ends a turn as soon as the model stops
 * calling tools; `nudge` re-asks the model once per turn, with an ephemeral
 * user message outside the recorded history, whether the request still needs
 * tool calls before accepting that stop; `clarify` does the same nudge but
 * first accepts a no-call reply that is phrased as a clarifying question
 * (it contains `?`), so a turn whose request is under-specified may end
 * without a call while an idle prose stop is still nudged.
 */
export type BfclCompletionGuardMode = 'off' | 'nudge' | 'clarify';

/**
 * Deterministic tool-turn guard mode: `off` executes every decoded call;
 * `enforce` routes each call through the product `createToolTurnGuard` from
 * the runtime agent surface for the whole episode; `turn` does the same but
 * resets the guard at the start of every user turn, so only an identical
 * repeated call inside one turn is refused.
 */
export type BfclToolTurnGuardMode = 'off' | 'enforce' | 'turn';

/**
 * Deterministic value-fidelity mode: `off` executes decoded arguments as the
 * model wrote them; `enforce` records every string a tool returned and, before
 * dispatching a call, rewrites a quoted literal whose value is an unambiguous
 * noisy copy (whitespace, case or word order) of a recorded value back to the
 * exact recorded text.
 */
export type BfclToolFidelityMode = 'off' | 'enforce';

/**
 * Action-claim audit mode: `off` accepts a no-call reply as the end of the
 * turn; `nudge` audits that reply with the product action-claim guard and,
 * when it claims an action whose owning tool never succeeded, spends one
 * corrective user message before accepting the turn.
 */
export type BfclToolClaimsMode = 'off' | 'nudge';

/**
 * Tool-choice policy for the multi-turn arm: `off` passes `toolChoice` to
 * every request; `first_step_required` forces `tool_choice: 'required'` on the
 * first request of every user turn only, so a turn can never end without a
 * call while the rest of the turn keeps `auto` (and can therefore stop).
 */
export type BfclToolChoicePolicy = 'off' | 'first_step_required';

/** Per-item arm outcome with the token delta spent on that item. */
export interface BfclMultiTurnItemOutcome {
  readonly id: string;
  readonly category: BfclMultiTurnCategory;
  readonly status: BfclMultiTurnItemStatus;
  readonly tokens: number;
}

export interface BfclMultiTurnArmReport {
  schema: 'operon.apiskill.bfcl-multi-turn-run/v1';
  status: 'completed' | 'budget-exhausted';
  selected: number;
  attempted: number;
  passed: number;
  failed: number;
  notRun: number;
  accuracy: number | null;
  coverage: number;
  categories: Record<string, BfclCategoryRunStats>;
  failures: Array<{
    id: string;
    category: BfclMultiTurnCategory;
    errorType: string;
    errors: readonly string[];
    details?: Record<string, unknown>;
  }>;
  items: readonly BfclMultiTurnItemOutcome[];
  holdoutPrompt: BfclHoldoutPromptMode;
  completionGuard: BfclCompletionGuardMode;
  completionNudges: number;
  /** No-call replies accepted as clarifying questions under `clarify`. */
  clarifyAccepted: number;
  toolTurnGuard: BfclToolTurnGuardMode;
  guardBlocked: number;
  toolFidelity: BfclToolFidelityMode;
  /** Value-ledger replacements counted by `stats().matched` (kept for parity). */
  fidelityRepairs: number;
  /** Tool results handed to the value ledger (`stats().observed`). */
  fidelityObserved: number;
  /** Distinct string values the ledger remembered (`stats().recorded`). */
  fidelityRecorded: number;
  toolClaims: BfclToolClaimsMode;
  /** Corrective user messages sent because a reply claimed an uncalled action. */
  claimNudges: number;
  /** Unsupported action claims found in inspected no-call replies. */
  unsupportedClaims: number;
  toolChoicePolicy: BfclToolChoicePolicy;
  /** Whether the synthetic ask-the-user tool was offered to the model. */
  abstainTool: boolean;
  /** Synthetic ask-the-user calls converted into plain assistant text. */
  abstainCalls: number;
  preconditionRecovery: BfclPreconditionRecoveryMode;
  /** Refused calls recovered by satisfying the precondition the refusal named. */
  preconditionRepairs: number;
  budgetError: string | null;
  systemPromptHash: string | null;
  toolChoice: BfclToolChoice | null;
  client: ToolCallStats;
}

export type BfclMemoryScenario = 'student' | 'customer' | 'healthcare' | 'finance' | 'notetaker';
export type BfclMemoryBackend = 'memory_rec_sum' | 'memory_kv' | 'memory_vector';
export interface BfclMemoryKvState {
  core_memory: Record<string, string>;
  archival_memory: Record<string, string>;
}
/** One upstream `VectorStore.export()`: sequential next id plus id -> text store. */
export interface BfclMemoryVectorStoreState {
  next_id: number;
  store: ReadonlyArray<readonly [number, string]>;
}
/** Canonical state of the upstream `MemoryAPI_vector` backend. */
export interface BfclMemoryVectorState {
  core_memory: BfclMemoryVectorStoreState;
  archival_memory: BfclMemoryVectorStoreState;
}

export interface BfclAgenticEntryEvaluation {
  valid: boolean;
  errorType: string | null;
  errors: readonly string[];
  details: Record<string, unknown> | undefined;
}

export interface BfclAgenticRunItem {
  id: string;
  category: BfclMemoryBackend;
  scenario: BfclMemoryScenario;
  isPrereq: boolean;
  question: Array<Array<{ role: string; content: string }>>;
  involvedClasses: string[];
  initialConfig?: Record<string, unknown>;
  functions: Array<Record<string, unknown>>;
  possibleAnswers: string[];
}

export interface BfclAgenticMemoryEntries {
  core: number;
  archival: number;
}

export interface BfclAgenticScenarioPrereqStats {
  total: number;
  completed: number;
  failed: number;
  notRun: number;
  snapshotDigest: string | null;
  /** Code points held by the scenario snapshot when the prerequisites finish. */
  memoryCharacters: number;
  /** Entry counts per split store; null for single-string backends. */
  memoryEntries: BfclAgenticMemoryEntries | null;
  /** Tool-call counts by tool name across the scenario's completed prerequisites. */
  toolCalls: Record<string, number>;
  /** Tool results that start with the `Error during execution:` prefix, by tool name. */
  toolErrors: Record<string, number>;
}

export interface BfclAgenticPrereqStats {
  total: number;
  attempted: number;
  completed: number;
  failed: number;
  notRun: number;
  errorsByType: Record<string, number>;
  scenarios: Record<string, BfclAgenticScenarioPrereqStats>;
}

export interface BfclAgenticScenarioStats {
  total: number;
  attempted: number;
  passed: number;
  failed: number;
  notRun: number;
  accuracy: number | null;
  errorsByType: Record<string, number>;
}

export interface BfclAgenticFailure {
  id: string;
  category: BfclMemoryBackend;
  scenario: BfclMemoryScenario;
  errorType: string;
  errors: readonly string[];
  details: Record<string, unknown> | undefined;
}

export interface BfclAgenticArmReport {
  schema: 'operon.apiskill.bfcl-agentic-run/v1';
  status: 'completed' | 'budget-exhausted';
  selected: number;
  attempted: number;
  passed: number;
  failed: number;
  notRun: number;
  accuracy: number | null;
  coverage: number;
  categories: Record<string, BfclCategoryRunStats>;
  scenarios: Record<string, BfclAgenticScenarioStats>;
  prereq: BfclAgenticPrereqStats;
  failures: readonly BfclAgenticFailure[];
  budgetError: string | null;
  systemPromptHash: string | null;
  toolChoice: BfclToolChoice | null;
  client: ToolCallStats;
}

export type BfclMultiTurnCategory =
  | 'multi_turn_base' | 'multi_turn_long_context'
  | 'multi_turn_miss_func' | 'multi_turn_miss_param';

export interface BfclMultiTurnEvaluation {
  schema: 'operon.apiskill.bfcl-multi-turn/v1';
  valid: boolean;
  errorType: string | null;
  errors: readonly string[];
  details?: Record<string, unknown>;
}

export interface BfclAgenticEvaluation {
  schema: 'operon.apiskill.bfcl-agentic/v1';
  valid: boolean;
  errorType: string | null;
  errors: readonly string[];
  details?: Record<string, unknown>;
}

export interface BfclWorldSpec {
  involvedClasses: string[];
  initialConfig?: Record<string, unknown>;
  longContext?: boolean;
}

export interface ParsedBfclCall {
  name: string;
  positional: unknown[];
  keywords: Record<string, unknown>;
}
