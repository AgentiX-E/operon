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

export { createAgent, createWorker, AgentConfigError } from './assembly.mjs';
export {
  planToDefinition, diagnose, compileDraft, repairDefinition, resolveCapabilities,
  replan, CompileError, COMPILER_ERRORS,
} from './compiler.mjs';
export { interpretStep, runGates, commitBatch, LOOP_ERRORS } from './loop.mjs';
export { parseVerdict, DecisionGuard, VERDICT_ERRORS } from './verdict.mjs';
export {
  createAskEnvelope, validateAskEnvelope, answerAsk, AskSession, AskError,
} from './askuser.mjs';
export { presentationRows, presentationDigest, freeTextProblem } from '@agentix-e/operon-specs';
export { toEvents, foldAgUiEvents, applyJsonPatch, AguiError, AGUI_ERRORS } from './agui.mjs';
export { BehaviorLog, redact, redactionComplete } from './history.mjs';
export { ReviewStore, ReviewError } from './review.mjs';
export { createOutboxEntry, planOutbox, dispatchOutbox, OUTBOX_ERRORS } from './outbox.mjs';
export { hash, canonical } from './hash.mjs';
export { createPreplanGate, AccessGateError } from './access.mjs';
