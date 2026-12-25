// @agentix-e/operon-agent -- public export surface.
//
// Assembly:  createAgent, createWorker
// Compile:   planToDefinition, compileDraft, diagnose, repairDefinition,
//            resolveCapabilities, replan
// Loop:      interpretStep, runGates, commitBatch
// Verdict:   parseVerdict, DecisionGuard
// AskUser:   createAskEnvelope, validateAskEnvelope, answerAsk, AskSession,
//            presentationRows, presentationDigest
// AG-UI:     toEvents, foldAgUiEvents, applyJsonPatch
// History:   BehaviorLog, redact, redactionComplete
// Review:    ReviewStore
// Access:    createPreplanGate, AccessGateError
// Memory:    createMemoryRuntime, fromAnswer, createReferenceMemoryProvider,
//            MemoryError

export { createAgent, createWorker, AgentConfigError } from './assembly.js';
export {
  planToDefinition, diagnose, compileDraft, repairDefinition, resolveCapabilities,
  replan, CompileError, COMPILER_ERRORS,
} from './compiler.js';
export { interpretStep, runGates, commitBatch, LOOP_ERRORS } from './loop.js';
export { executeEffect, EFFECT_ERRORS } from './execute.js';
export type { EffectExecution, EffectExecutionOptions } from './execute.js';
export { parseVerdict, DecisionGuard, VERDICT_ERRORS } from './verdict.js';
export {
  createAskEnvelope, validateAskEnvelope, answerAsk, AskSession, AskError,
} from './askuser.js';
export { presentationRows, presentationDigest, freeTextProblem } from '@agentix-e/operon-specs';
export { toEvents, foldAgUiEvents, applyJsonPatch, AguiError, AGUI_ERRORS } from './agui.js';
export { BehaviorLog, redact, redactionComplete } from './history.js';
export { ReviewStore, ReviewError } from './review.js';
export { createOutboxEntry, planOutbox, dispatchOutbox, OUTBOX_ERRORS } from './outbox.js';
export { hash, canonical } from './hash.js';
export { createPreplanGate, AccessGateError } from './access.js';
export { createMemoryRuntime, fromAnswer, createReferenceMemoryProvider, MemoryError } from './memory.js';
export type {
  MemoryProvider, MemoryRecallRequest, MemoryProposeRequest, MemoryTicketReference,
  MemoryRecallOutcome, MemoryEnvelope, MemoryDegraded, MemoryItem, MemoryCounts,
  MemoryLocalState, MemoryAudit, MemoryEnrichOutcome, MemoryEnrichSuccess,
  MemoryAnswerFrame, MemoryAguiOutcome, MemoryAguiTriggered, MemoryAguiIgnored,
  MemoryProposeOutcome, MemoryProposeSuccess, MemoryRuntime, MemoryOrigin,
  MemoryLocalStatus, ReferenceMemoryProviderOptions, ReferenceMemoryTicket,
} from './memory.js';

export type * from './types.js';
