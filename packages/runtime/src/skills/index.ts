// the skills engine inside @agentix-e/operon-runtime -- public export surface.

export { evaluateGates, allowedOps, FORBIDDEN_OPS, FETCH_OPS, PRODUCE_OPS } from './gates.js';
export { SkillWiki, AliasLedger, buildIndex, search, tokenize, BM25_K1, BM25_B, PATH_PRIOR } from './wiki.js';
export {
  ingest, candidateFromResource, INGEST_KINDS, IngestError,
  parseSkillBody, validateFrontmatter,
  E_SKILL_NO_STEPS, SKILL_FRONTMATTER_ERRORS, SKILL_NAME_MAX_LENGTH, SKILL_DESCRIPTION_MAX_LENGTH,
} from './ingest.js';
export type {
  SkillFrontmatter, SkillBody, SkillActionLine, FrontmatterIssue, FrontmatterValidation,
} from './ingest.js';
export {
  normalizeToGateVocabulary, classifyOp, NORMALIZE_RULES, MIDDLE_OPS, NORMALIZE_OPS,
} from './normalize.js';
export type {
  OpMatch, NormalizedStep, NormalizationEvidence, NormalizationResult,
} from './normalize.js';
export {
  DISPATCH_DEFAULTS, routeCategoryOf, softRerank, createSkillDispatcher,
} from './dispatch.js';
export type {
  DispatchOptions, DispatcherHit, SkillDispatcher,
} from './dispatch.js';
export { induceSkill, induceVariants } from './induce.js';
export { applyEdit, refineSkill, REFINE_DEFAULTS, SKILL_PREFERENCE_SCHEMA, RefineError } from './refine.js';
export {
  assertSkillOakPort, oakSkill, runOakSkillStep, SKILL_OAK_ERRORS, SkillOakError,
} from './oak.js';
export type { OakSkillOptions } from './oak.js';
export {
  resolveLifecycleConfig, admitTraces, dueDistill, refineSignal, LIFECYCLE_DEFAULTS,
} from './lifecycle.js';
export {
  denialSpanOf, skillOptSignalFromDenials, skillLensVerdictFromDenials,
} from './access-feedback.js';
export {
  SKILL_REVIEW_FILE, SKILL_REVIEW_STATES, SkillReviewError, skillReviewFiles, createSkillReview,
} from './review.js';
export {
  SKILL_REVIEW_PROVIDER_CONTRACT, SKILL_REVIEW_EVENTS, SKILL_REVIEW_PROVIDER_ERRORS,
  SKILL_REVIEW_SKIP_REASONS,
} from '@agentix-e/operon-specs';
export { hash, canonical, hashCanonicalJson } from './hash.js';
export {
  SKILL_MANIFEST_SCHEMA, SKILL_MANIFEST_LIMITS, SKILL_MANIFEST_ERRORS, SkillManifestError,
  fileDigest, buildSkillManifest, verifySkillManifestDigest, verifySkillManifestFiles,
} from './manifest.js';
export type { SkillManifest, SkillManifestEntry, SkillManifestFileInput } from './manifest.js';
export {
  SKILL_DELEGATE_ERRORS, createSkillDelegateExecutor,
} from './delegate.js';
export type {
  SkillDelegateAuthorization, SkillDelegateExecutor, SkillDelegateOptions,
  SkillDelegateResult, SkillDelegateTool,
} from './delegate.js';
export type {
  StaffProxyObservabilityOptions, StaffProxyObservabilityPort, StaffProxyObservabilitySource,
} from './apiskill/index.js';
export type {
  OperationAuthInjection, OperationAuthOptions, OperationDpopOptions,
  DpopResourceHeaderOptions, DpopResourceHeaders, DpopResourceProofInput, DpopResourceSigner,
  OAuth2RefreshTokenWriteback, OAuth2RefreshTokenWriter,
  OAuth2TokenFetcher, OAuth2TokenLease, OAuth2TokenRequest, OAuth2TokenSource, OAuth2TokenSourceOptions,
  OAuth2DpopSigner, OAuth2DpopTokenRequest, OAuth2DpopTokenResponse,
  OAuth2DpopTokenFetcher, OAuth2DpopTokenFetcherOptions,
  FencedOAuth2TokenSourceOptions, OAuth2FencedRefreshTokenWriteback,
  OAuth2FencedRefreshTokenWriter, OAuth2RefreshRecord, OAuth2RefreshVault,
  OperationTokenSource,
  ApiSkillToolInvoker, ApiSkillToolTransport, ApiSkillToolTransportError,
  ApiSkillToolTransportOptions, ApiSkillToolTransportResponse,
  RequestGovernorOptions, RequestGovernorStats, RequestLimiterLike, RequestGovernor,
} from './apiskill/index.js';
export {
  API_SKILL_CATALOG_SCHEMA, API_SKILL_SCHEMA, API_SKILL_ERRORS, ApiSkillError, ProxyError, PlannerError,
  HitlHttpError,
  ingestApiSkill, classifyEnvironment, normalizePathTemplate,
  composeSkill, API_SKILL_ENVIRONMENT_PARAMETER, validateSkill,
  resolveOperationAuth, resolveOperationHeaders, prepareOperationAuth, oauth2CredentialId,
  oauth2DpopCredential, assertOperationCredentialHosts,
  DPOP_RESOURCE_SCHEME, DPOP_RESOURCE_DEFAULTS,
  dpopResourceHeaders, dpopResourceNonce, dpopResourceChallenge,
  operationArgumentDigest, ARGUMENT_DIGEST_PREFIX,
  createOAuth2TokenSource, OAUTH2_TOKEN_DEFAULTS,
  OAUTH2_DPOP_DEFAULTS, OAUTH2_DPOP_MAX_NONCE_RETRIES, OAuth2DpopNonceChallenge,
  createOAuth2DpopTokenFetcher,
  OAUTH2_FENCE_DEFAULTS, OAUTH2_FENCE_MAX_CLAIMS, createFencedOAuth2TokenSource,
  toArazzo, ARAZZO_VERSION,
  API_SKILL_SEMANTICS_SCHEMA, singularEntity, semanticTypeOfField, deriveSemantics, responseIdPath,
  PROJECTION_DEFAULT_MAX_BYTES, projectResponse,
  API_SKILL_MCP_SCHEMA, toMcpTools,
  API_SKILL_PLANNER_SCHEMA, API_SKILL_PLANNER_MAX_REPAIR_ROUNDS, plannerCatalogView, planSkill,
  API_SKILL_HTTP_PLANNER_SCHEMA, HTTP_PLANNER_DEFAULTS, createOpenAICompatiblePlanner,
  API_SKILL_RUNTIME_SCHEMA, ARAZZO_RUNTIME_DEFAULT_MAX_TRANSITIONS, fromArazzo, executeSkill, runArazzo,
  API_SKILL_A2A_SCHEMA, A2A_PROTOCOL_VERSION, A2A_SIGNATURE_ALGORITHMS, toA2ASkills,
  signA2AAgentCard, verifyA2AAgentCard, jcsStringify, jcsBytes,
  API_SKILL_ENVIRONMENTS, resolveTarget,
  API_SKILL_EVALUATION_SCHEMA, API_SKILL_EXECUTION_SCHEMA, API_SKILL_RELEASE_SCHEMA, API_SKILL_EVALUATION_TRANSPORT,
  ReleaseError,
  evaluateSkill, evaluationIsCurrent, executeReleasedSkill, executionIsCurrent,
  releaseManifest, buildReleaseChangeSet, networkFootprint, verifyChangeSetDigest,
  API_SKILL_RELEASE_TASK_KIND, createReleaseHub, requestRelease, decideRelease,
  API_SKILL_FACT_SCHEMA, API_SKILL_FACT_KINDS, evaluatedFact, releaseRequestedFact, releaseApprovedFact,
  validateApiSkillFact, reduceApiSkillFacts, materializeApiSkillWhitelist,
  API_SKILL_STAFF_PROXY_SCHEMA, API_SKILL_STAFF_PROXY_METRICS_SCHEMA, CREDENTIAL_REAUTH_TASK_KIND,
  API_SKILL_PROXY_DEFAULTS, STAFF_PROXY_RETRY_DEFAULTS,
  fingerprintCredential, createCredentialGate, createStaffProxy, createStaffProxyClient,
  createStaffProxyObservabilityPort,
  STAFF_PROXY_RPC_SCHEMA, STAFF_PROXY_RPC_DEFAULTS,
  createStaffProxyRpcServer, createStaffProxyRpcClient,
  HITL_HTTP_DEFAULTS, createHitlHttpClient,
  ACCESS_MAPPING_SCHEMA, ACCESS_MAPPING_PURPOSE, ACCESS_MAPPING_TASK_KIND, ACCESS_MAPPING_EFFECTS,
  requestMappingTask, mappingAnswerValidator, submitMappingAnswer,
  ACCESS_DISCLOSURE_SCHEMA, ACCESS_RELEASE_PURPOSE, AccessDisclosureError,
  normalizeAccessMapping, buildAccessDisclosure, assertAccessDisclosure, validateDisclosureAnnotations,
  requestAccessReleaseTask, accessReleaseValidator,
  HITL_TASK_KINDS, HITL_TASK_STATUSES, HITL_HUB_DEFAULTS, HITL_DECISION_RULES, createHitlHub,
  hitlTaskAcknowledged,
  ASK_DECISION_SCHEMA, buildAskTask, openAskTask, askDecisionValidator, askTaskView,
  HITL_SERVER_DEFAULTS, encodeHitlEvent, createHitlHttpServer,
  API_SKILL_CHAT_SCHEMA, API_SKILL_PLANNER_PROMPT, API_SKILL_PLANNER_REMINDER,
  API_SKILL_PLANNER_REPAIR_REMINDER, CHAT_DEFAULTS,
  createChatClient, createChatPlanner, extractJsonObject,
  API_SKILL_EMBEDDING_SCHEMA, EMBEDDING_DEFAULTS, createEmbeddingClient,
  createHashedEmbedding, cosineSimilarity,
  REQUEST_GOVERNOR_SCHEMA, REQUEST_GOVERNOR_DEFAULTS, REQUEST_GOVERNOR_MAX_PENALTY, createRequestGovernor, resolveRateLimiter,
  CONNECT_TRANSPORT_DEFAULTS, CONNECT_TRANSPORT_METRICS_SCHEMA, createConnectTransport,
  HTTP_TRANSPORT_DEFAULTS, HTTP_TRANSPORT_METRICS_SCHEMA, createHttpTransport,
  API_SKILL_TOOL_CALL_SCHEMA, TOOL_CALL_DEFAULTS, TOOL_CHOICES, TOOL_CALL_CONTENT_LIMITS, normalizeOpenAITools,
  createToolCallClient, toolCallArgumentText, toolCallContentProblem,
  JUDGE_PORT_DESCRIPTOR_SCHEMA, JUDGE_AUDIT_FAILURES, RELEASE_JUDGE_AUDIT_DEFAULTS,
  wilsonUpperBound, judgeDescriptorDigest, normalizeJudgeEvidence, normalizeIntervalEvidence, auditJudgeEvidence,
  catalogGrantImpact, createApiSkillLifecycle,
  API_SKILL_TOOL_TRANSPORT_DEFAULTS, API_SKILL_TOOL_TRANSPORT_ERRORS, createApiCallTransport,
} from './apiskill/index.js';
export {
  VISUAL_RESOURCE_KIND, frameText, visualText, visualResourceFromFrames,
} from './visual.js';
export {
  MODEL_CANDIDATE_MODES, MODEL_SELECTOR_DEFAULTS, ModelSelectError, selectModelHeuristically,
  createModelSelector, selectModelBinding, resourceSelectionFeatures,
} from './model-selector.js';
export type {
  ModelCandidateMode, ModelAdvisor, ModelAdvisorRequest, ModelSelector, ModelSelectorOptions,
  ModelSelectorStats, ModelSelectionBinding, ModelSlot,
} from './model-selector.js';

export type * from './types.js';
export {
  PROACTIVE_SKILLS_ENV_NAME, PROACTIVE_SKILLS_DEFAULTS, PROACTIVE_SKILLS_ERRORS,
  ProactiveSkillError, resolveProactiveSkillsSwitch, createProactiveSkillSteward,
} from './proactive.js';
export type {
  ProactiveSkillsSwitch, ProactiveSkillSuggestion, ProactiveSkillDispatcher, ProactiveSkillWikiLike,
  ProactiveSkillStewardOptions, ProactiveSkillCensus, ProactiveSkillProposal, ConsiderResult,
  TraceReviewResult, HealthReviewResult, OutcomeRecordResult, ProactiveSkillSteward,
} from './proactive.js';
export {
  SKILL2SKILLS_OPERATIONS, SKILL_REWRITE_OPERATIONS, SKILL_DOC_DIAGNOSTICS, SKILL2SKILLS_DEFAULTS,
  SKILL_EXTENSION_INTENTS, Skill2SkillsError, SKILL_REWRITER_DEFAULTS, validateSkillDocument,
  fixSkillDocumentSync, optimizeSkillDocumentSync, optimizeSkillDocument, extendSkillDocument,
  planSkillExtension, applySkillExtension, optimizeSkillFromTraces,
  createDeterministicSkillRewriter, createOpenAICompatibleSkillRewriter,
} from './skill2skills.js';
export type {
  CodeCheckResult, CodeCheckPort, SkillDocumentInput, SkillMetrics, SkillValidation, SkillFixResult,
  SkillOptimizeResult, SkillRewriteRequest, SkillRewriteProvider, SkillExtensionIntent,
  SkillExtensionPlan, SkillExtensionResult, SkillTrace, SkillTraceEdit, SkillTraceOptimizeInput,
  SkillTraceOptimizeResult,
} from './skill2skills.js';
export * from './resource/index.js';
