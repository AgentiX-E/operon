// Example host wiring for the gateway (not part of the gateway package export
// surface): file-backed sessions and decisions plus the reference policy
// decision point.

export { HOST_ERRORS, HostError, fail } from './errors.js';
export { writeAtomicJson } from './atomic.js';
export { createFileSessionStore, SESSION_FILE_VERSION, DEFAULT_SESSION_TTL_MS } from './sessions.js';
export { normalizeSubject } from './sessions.js';
export type { SessionSubject, IssuedSession, SessionStore, FileSessionStoreOptions } from './sessions.js';
export { createGrantPdp, PDP_EFFECTS } from './pdp.js';
export type { PdpEffect, NormalizedPolicy, AuthorizationDecision, PolicyDecisionPoint } from './pdp.js';
export { createFileDecisionStore, DECISION_FILE_VERSION } from './decisions.js';
export type { HostDecision, FileDecisionStore } from './decisions.js';
export {
  createFileDraftStore, DRAFT_FILE_VERSION, DRAFT_MAX_ENTRIES,
  isValidDraftKey, normalizeDraftSubject, draftBucketDigest,
} from './drafts.js';
export type { DraftSubject, DraftRecord, DraftBucket, DraftListState, FileDraftStore, FileDraftStoreOptions } from './drafts.js';
export { createHostStoragePorts, STORAGE_PORT_DEFAULTS } from './storage-port.js';
export type { HostStoragePorts, HostStoragePortsOptions } from './storage-port.js';
export { createHost } from './assemble.js';
export { default as createHostAssembly } from './assembly.js';
export type { DispatchSummary, HostOptions, HostDraftsPort, HostAssembly } from './assemble.js';
export { createReviewBoard, REVIEW_BOARD_STATUSES, REVIEW_BOARD_PENDING_MAX } from './review.js';
export type {
  ReviewBoardStatus, ReviewLine, ReviewHunk, ReviewFile, ReviewReply, ReviewThread, ReviewDocument,
  ThreadSpec, ReviewBoard,
} from './review.js';
export { createSkillReviewHost } from './skill-review.js';
export type { SkillReviewHost, SkillReviewHostOptions } from './skill-review.js';
export { createHostAskPort } from './host-ask.js';
export type {
  HostAskPort, HostAskPortOptions, HostAskOutcome, HostAskAnswerOptions, PendingQuestion,
} from './host-ask.js';
export { createHostAgent } from './agent-run.js';
export type { HostAgent, HostAgentOptions } from './agent-run.js';
export { createRuntimeHost } from './runtime-host.js';
export type {
  RuntimeHost, RuntimeHostOptions, RuntimeHostSandboxProvider, RuntimeHostSandboxTier,
  RuntimeHostServerOptions,
} from './runtime-host.js';
export { createRuntimeEffectExecutor } from './runtime-effect.js';
export type {
  RuntimeEffectExecutorOptions, RuntimeHostTool, RuntimeHostToolContext,
} from './runtime-effect.js';
export { createHostTelemetry, createHostOtlpTelemetry, createHostSdkTelemetry } from './telemetry.js';
export type { HostTelemetry, HostTelemetryCounters, HostTelemetryMode } from './telemetry.js';
export {
  createMicrogliaLearningPort, MICROGLIA_LEARNING_ADAPTER, MICROGLIA_LEARNING_KEYS,
  MICROGLIA_LEARNING_DEFAULT_TASK, MICROGLIA_LEARNING_MAX_TASK,
} from './adapters/microglia-learning.js';
export type {
  MicrogliaLike, MicrogliaLearningPort, MicrogliaLearningPortOptions, MicrogliaRecallQueryLike,
  MicrogliaRunStartLike,
} from './adapters/microglia-learning.js';
export {
  createRepairLearning, runRepairRounds, deriveRepairOutcome, createFeedbackLearning,
  createNodeEditLearning, createSkillEvolutionLearning, diffJson,
  LEARNING_SCENARIO_CONTRACT, LEARNING_SCENARIO_NAMES, LEARNING_SCENARIO_KEYS, LEARNING_SCENARIO_LIMITS,
  FEEDBACK_SOURCES,
} from './learning-scenarios.js';
export type {
  LearningRuntimeLike, ScenarioWriteResult, ScenarioHintResult, RepairOutcome, RepairLearning,
  RepairLearningOptions, RepairOutcomeWriteResult, RepairRoundInput, RepairRoundRecord, RepairLoopResult,
  RepairLoopOptions, FeedbackLearning, FeedbackLearningOptions, FeedbackSource, JsonDiff,
  NodeEditLearning, NodeEditLearningOptions, SkillEvolutionLearning, SkillEvolutionLearningOptions,
  SkillEvolutionStats, SkillScoreDetail,
} from './learning-scenarios.js';
export { createMicrogliaEvaluator, MICROGLIA_EVALUATOR_ADAPTER } from './adapters/microglia-evaluator.js';
export type {
  MicrogliaEvaluator, MicrogliaEvaluatorOptions, MicrogliaSkillScore, MicrogliaComparison,
  EvaluatorCandidateLike,
} from './adapters/microglia-evaluator.js';
export { createHostEgressFetch, createHostSandboxToolkit } from './egress.js';
export type { HostEgressOptions, HostSandboxToolkitOptions } from './egress.js';
export {
  RESOURCE_KINDS, createResourceIngestHost,
} from './resource-ingest.js';
export type {
  ResourceIngestHost, ResourceIngestHostOptions, ResourceIngestReply, ResourceIngestRequest,
  ResourceIngestSandbox, ResourceSource,
} from './resource-ingest.js';
export { createSkillLearnHost } from './skill-learn.js';
export type {
  LearnCandidateInput, LearnCandidateStep, LearnRun, SkillLearnHost, SkillLearnHostOptions,
  SkillLearnReply, SkillLearnRequest,
} from './skill-learn.js';
export { createSkillImproveHost } from './skill-improve.js';
export type {
  ImproveOpInput, ImproveProposalInput, ImproveTrialInput, SkillImproveHost,
  SkillImproveHostOptions, SkillImproveReply, SkillImproveRequest,
} from './skill-improve.js';
export { createAuditSurfaceHost } from './audit-surface.js';
export type {
  AuditSurfaceHost, AuditSurfaceHostOptions, AuditSurfaceReply, AuditSurfaceRequest, AuditTrailInput,
} from './audit-surface.js';
export { TASK_RUN_STATUSES, createTaskRunSurfaceHost } from './task-run-surface.js';
export type {
  TaskRunInput, TaskRunOutcomeRecord, TaskRunStatus, TaskRunStepRecord, TaskRunSurfaceHost,
  TaskRunSurfaceHostOptions, TaskRunSurfaceReply, TaskRunSurfaceRequest, TaskRunUsageRecord,
} from './task-run-surface.js';
export { SESSION_SURFACE_PATHS, createSessionSurfaceHost } from './session-surface.js';
export type {
  SessionSurfaceHost, SessionSurfaceHostOptions, SessionSurfaceReply, SessionSurfaceRequest,
} from './session-surface.js';
export { createBuildSurfaceHost } from './build-surface.js';
export type {
  BuildDiagnosticRecord, BuildDiagnosticsRecord, BuildGenerationRecord, BuildStepRecord,
  BuildSurfaceHost, BuildSurfaceHostOptions, BuildSurfaceReply, BuildSurfaceRequest, BuildSurfaceRun,
} from './build-surface.js';

export { createVisionHost } from './vision-host.js';
export type { VisionHost, VisionHostOptions } from './vision-host.js';
export { createSkillsPlaneHost } from './skills-plane-host.js';
export { createSessionHost } from './session-host.js';
export type { ScriptedTurn, SessionHost, SessionHostOptions } from './session-host.js';

export * from './skills-ai-host.js';
