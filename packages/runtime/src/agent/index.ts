// the agent engine inside @agentix-e/operon-runtime -- public export surface.
//
// Assembly:  createAgent, createWorker
// Compile:   planToDefinition, compileDraft, diagnose, repairDefinition,
//            resolveCapabilities, replan
// Loop:      interpretStep, runGates, commitBatch
// Verdict:   parseVerdict, DecisionGuard
// AskUser:   createAskEnvelope, validateAskEnvelope, answerAsk, AskSession,
//            presentationRows, presentationDigest, ASK_USER_TOOL,
//            isAskUserCall, askUserQuestion, askUserRequestFromCall
// AG-UI:     toEvents, foldAgUiEvents, applyJsonPatch, forkViews
// History:   BehaviorLog, redact, redactionComplete
// Review:    ReviewStore
// Access:    createPreplanGate, AccessGateError
// Memory:    createMemoryRuntime, fromAnswer, createReferenceMemoryProvider,
//            MemoryError
// Host:      createAgentHost, AgentHostError, HOST_ERRORS, HOST_GENESIS
// Turn:      createToolTurnGuard, AGENT_TOOL_TURN_GUIDANCE, TOOL_TURN_VERDICT_CODES
// Fidelity:  createToolValueLedger, TOOL_VALUE_REPAIR_MIN_LENGTH
// Claims:    createActionClaimGuard, ACTION_CLAIM_VERDICT_CODES
// Policy:    turnToolChoice, TURN_TOOL_CHOICE_POLICIES, createFinalizePolicy

export { createAgent, createWorker, AgentConfigError } from './assembly.js';
export {
  planToDefinition, diagnose, compileDraft, repairDefinition, resolveCapabilities,
  replan, CompileError, COMPILER_ERRORS,
} from './compiler.js';
export { interpretStep, runGates, commitBatch, LOOP_ERRORS } from './loop.js';
export { executeEffect, EFFECT_ERRORS } from './execute.js';
export type {
  PerceptionEnvelope, PerceptionChanges, PerceptionControlChange, PerceptionKeyframe, PerceptionSignals,
  PerceptionVisibility, ProactiveDecision, ProactiveRequest, ProactiveRecalled, ProactiveStatus,
  SessionContext, SessionScope, SessionSkillRef, SessionTurn, SessionTurnMeta, SessionRole, SessionOrigin,
} from '@agentix-e/operon-specs';
export type { EffectExecution, EffectExecutionOptions } from './execute.js';
export { isOakKernelPort, projectOakTools } from './oak.js';
export {
  initialHarnessSearch, screenHarnessEdits, acceptHarnessRound, planHarnessRound,
} from './evolution.js';
export type { HarnessCandidate } from './evolution.js';
export {
  createToolTurnGuard, TOOL_TURN_GUARD_SCHEMA, TOOL_TURN_VERDICT_CODES, AGENT_TOOL_TURN_GUIDANCE,
} from './tool-turn.js';
export type {
  ToolTurnCall, ToolTurnVerdict, ToolTurnGuardOptions, ToolTurnGuardStats, ToolTurnGuard,
} from './tool-turn.js';
export { createToolValueLedger, TOOL_VALUE_REPAIR_MIN_LENGTH } from './tool-fidelity.js';
export {
  createActionClaimGuard, ACTION_CLAIM_GUARD_SCHEMA, ACTION_CLAIM_VERDICT_CODES,
} from './action-claims.js';
export type {
  ActionClaimGuard, ActionClaimGuardStats, ActionClaimRecord, ActionClaimReport,
} from './action-claims.js';
export { turnToolChoice, TURN_TOOL_CHOICE_POLICIES } from './turn-policy.js';
export {
  createFinalizePolicy, DEFAULT_FINALIZE_RESERVE_STEPS, FINALIZE_ANSWER_GUIDANCE,
} from './finalize-policy.js';
export type { FinalizePolicy, FinalizePolicyOptions } from './finalize-policy.js';
export { createToolLoop, TOOL_LOOP_SCHEMA, TOOL_LOOP_ERRORS, ToolLoopError } from './tool-loop.js';
export type {
  ToolLoop, ToolLoopCall, ToolLoopCallContext, ToolLoopComplete, ToolLoopCompletion, ToolLoopEnding,
  ToolLoopErrorCode, ToolLoopMessage, ToolLoopOptions, ToolLoopRequest, ToolLoopRole, ToolLoopRunInput,
  ToolLoopRunResult, ToolLoopStats,
} from './tool-loop.js';

export type { TurnToolChoicePolicy } from './turn-policy.js';
export type {
  ToolValueLedger, ToolValueLedgerOptions, ToolValueLedgerStats,
} from './tool-fidelity.js';
export { parseVerdict, DecisionGuard, VERDICT_ERRORS } from './verdict.js';
export {
  createAskEnvelope, validateAskEnvelope, answerAsk, AskSession, AskError,
} from './askuser.js';
export {
  ASK_USER_TOOL_NAME, ASK_USER_TOOL, isAskUserCall, askUserToolArguments, askUserQuestion,
  askUserRequestFromCall,
} from './ask-tool.js';
export type { AskUserToolContext, AskUserRequest } from './ask-tool.js';
export {
  OPERON_BUILTIN_TOOL_NAMES, OPERON_BUILTIN_TOOLS, createAskUserToolExecutor,
} from './toolbox.js';
export type { BuiltinToolCall, AskUserToolExecutorOptions } from './toolbox.js';
export { presentationRows, presentationDigest, freeTextProblem } from '@agentix-e/operon-specs';
export {
  toEvents, foldAgUiEvents, applyJsonPatch, forkViews, AguiError, AGUI_ERRORS, AGUI_NAMESPACE_LIMITS,
  AGUI_METADATA_LIMITS, AGUI_OFFICIAL_EVENT_TYPES, annotateAguiEvents, validateAguiEvents,
} from './agui.js';
export type {
  AguiForkView, FoldedAgUiView, FoldedNamespace, FoldedMessage, AguiMetadataOptions, AguiInteropReport,
} from './agui.js';
export { BehaviorLog, redact, redactionComplete } from './history.js';
export { ReviewStore, ReviewError } from './review.js';
export { createOutboxEntry, planOutbox, dispatchOutbox, OUTBOX_ERRORS } from './outbox.js';
export { hash, canonical } from './hash.js';
export { createPreplanGate, AccessGateError } from './access.js';
export { createMemoryRuntime, fromAnswer, createReferenceMemoryProvider, MemoryError } from './memory.js';
export {
  PROACTIVE_ENV_NAME, PROACTIVE_DEFAULTS, PROACTIVE_ERRORS, ProactiveError,
  resolveProactiveSwitch, createProactiveController,
} from './proactive.js';
export type {
  ProactiveGate, ProactiveController, ProactiveControllerOptions, ProactiveCensus, ProactiveSwitch,
} from './proactive.js';
export {
  SESSION_ERRORS, SessionError, createSessionLedger,
} from './session.js';
export type {
  SessionLedger, SessionLedgerOptions, SessionTurnInput, SessionProposalEntry, SessionPropose, SessionSummary,
} from './session.js';
export { createAgentHost, AgentHostError, HOST_ERRORS, HOST_GENESIS, MAX_FORK_DEPTH } from './host.js';
export type {
  MemoryProvider, MemoryRecallRequest, MemoryProposeRequest, MemoryTicketReference,
  MemoryRecallOutcome, MemoryEnvelope, MemoryDegraded, MemoryItem, MemoryCounts,
  MemoryLocalState, MemoryAudit, MemoryEnrichOutcome, MemoryEnrichSuccess,
  MemoryAnswerFrame, MemoryAguiOutcome, MemoryAguiTriggered, MemoryAguiIgnored,
  MemoryProposeOutcome, MemoryProposeSuccess, MemoryRuntime, MemoryOrigin,
  MemoryLocalStatus, ReferenceMemoryProviderOptions, ReferenceMemoryTicket,
} from './memory.js';

export type {
  AgentHostBudget, AgentHostAuthority, AgentHostDelegateRequest, AgentHostDelegateResult,
  AgentHostDelegateMessage, AgentHostDelegate, AgentHostPolicy, AgentHostOptions, AgentHostRunOptions, AgentHostTraceEntry,
  AgentHostCounts, AgentHostStatus, AgentHostOutcome, AgentHostRuntime,
} from './host.js';
export type * from './types.js';
