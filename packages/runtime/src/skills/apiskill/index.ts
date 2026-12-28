// API-skill layer: descriptor ingestion (curl, Postman, Insomnia, OpenAPI,
// samples) into one catalog IR, deterministic composition, validation, and
// Arazzo 1.0.1 export.

export {
  API_SKILL_CATALOG_SCHEMA, API_SKILL_SCHEMA, API_SKILL_ERRORS, ApiSkillError, ProxyError, PlannerError,
  HitlHttpError,
} from './internal.js';
export { ingestApiSkill, classifyEnvironment, normalizePathTemplate } from './ingest.js';
export { composeSkill, API_SKILL_ENVIRONMENT_PARAMETER } from './compose.js';
export { validateSkill } from './validate.js';
export {
  resolveOperationAuth, resolveOperationHeaders, prepareOperationAuth, oauth2CredentialId,
  oauth2DpopCredential, assertOperationCredentialHosts,
} from './auth.js';
export { operationArgumentDigest, ARGUMENT_DIGEST_PREFIX } from './argument-digest.js';
export type {
  OperationAuthInjection, OperationAuthOptions, OperationDpopOptions,
} from './auth.js';
export {
  DPOP_RESOURCE_SCHEME, DPOP_RESOURCE_DEFAULTS,
  dpopResourceHeaders, dpopResourceNonce, dpopResourceChallenge,
} from './dpop-resource.js';
export type {
  DpopResourceHeaderOptions, DpopResourceHeaders, DpopResourceProofInput, DpopResourceSigner,
} from './dpop-resource.js';
export { createOAuth2TokenSource, OAUTH2_TOKEN_DEFAULTS } from './oauth.js';
export type {
  OAuth2RefreshTokenWriteback, OAuth2RefreshTokenWriter, OAuth2TokenFetcher, OAuth2TokenLease,
  OAuth2TokenRequest, OAuth2TokenSource, OAuth2TokenSourceOptions, OperationTokenSource,
} from './oauth.js';
export {
  OAUTH2_DPOP_DEFAULTS, OAUTH2_DPOP_MAX_NONCE_RETRIES, OAuth2DpopNonceChallenge,
  createOAuth2DpopTokenFetcher,
} from './oauth-dpop.js';
export {
  OAUTH2_FENCE_DEFAULTS, OAUTH2_FENCE_MAX_CLAIMS, createFencedOAuth2TokenSource,
} from './oauth-fence.js';
export type {
  FencedOAuth2TokenSourceOptions, OAuth2FencedRefreshTokenWriteback,
  OAuth2FencedRefreshTokenWriter, OAuth2RefreshRecord, OAuth2RefreshVault,
} from './oauth-fence.js';
export type {
  OAuth2DpopSigner, OAuth2DpopTokenRequest, OAuth2DpopTokenResponse,
  OAuth2DpopTokenFetcher, OAuth2DpopTokenFetcherOptions,
} from './oauth-dpop.js';
export { toArazzo, ARAZZO_VERSION } from './arazzo.js';
export {
  API_SKILL_SEMANTICS_SCHEMA, singularEntity, semanticTypeOfField, deriveSemantics, responseIdPath,
} from './semantics.js';
export { PROJECTION_DEFAULT_MAX_BYTES, projectResponse } from './projection.js';
export { API_SKILL_MCP_SCHEMA, toMcpTools } from './export.js';
export {
  API_SKILL_PLANNER_SCHEMA, API_SKILL_PLANNER_MAX_REPAIR_ROUNDS, plannerCatalogView, planSkill,
} from './planner.js';
export {
  API_SKILL_HTTP_PLANNER_SCHEMA, HTTP_PLANNER_DEFAULTS, createOpenAICompatiblePlanner,
} from './planner-http.js';
export {
  API_SKILL_RUNTIME_SCHEMA, ARAZZO_RUNTIME_DEFAULT_MAX_TRANSITIONS, fromArazzo, executeSkill, runArazzo,
} from './arazzo-runtime.js';
export {
  API_SKILL_A2A_SCHEMA, A2A_PROTOCOL_VERSION, A2A_SIGNATURE_ALGORITHMS, toA2ASkills,
  signA2AAgentCard, verifyA2AAgentCard,
} from './a2a.js';
export { jcsStringify, jcsBytes } from './jcs.js';
export { API_SKILL_ENVIRONMENTS, resolveTarget } from './environment.js';
export {
  API_SKILL_EVALUATION_SCHEMA, API_SKILL_EXECUTION_SCHEMA, API_SKILL_RELEASE_SCHEMA,
  API_SKILL_EVALUATION_TRANSPORT, ReleaseError,
  evaluateSkill, evaluationIsCurrent, executeReleasedSkill, executionIsCurrent,
  releaseManifest, buildReleaseChangeSet, networkFootprint, verifyChangeSetDigest,
} from './release.js';
export {
  API_SKILL_RELEASE_TASK_KIND, createReleaseHub, requestRelease, decideRelease,
} from './release-review.js';
export {
  JUDGE_PORT_DESCRIPTOR_SCHEMA, JUDGE_AUDIT_FAILURES, RELEASE_JUDGE_AUDIT_DEFAULTS,
  wilsonUpperBound, judgeDescriptorDigest, normalizeJudgeEvidence, normalizeIntervalEvidence, auditJudgeEvidence,
} from './judge-audit.js';
export {
  API_SKILL_FACT_SCHEMA, API_SKILL_FACT_KINDS, evaluatedFact, releaseRequestedFact, releaseApprovedFact,
  validateApiSkillFact, reduceApiSkillFacts, materializeApiSkillWhitelist,
} from './facts.js';
export {
  createStaffProxyObservabilityPort,
} from './observability.js';
export type {
  StaffProxyObservabilityOptions, StaffProxyObservabilityPort, StaffProxyObservabilitySource,
  StaffProxyObservabilityWatch, ObservabilityStreamUpdate,
} from './observability.js';
export {
  API_SKILL_STAFF_PROXY_SCHEMA, API_SKILL_STAFF_PROXY_METRICS_SCHEMA, CREDENTIAL_REAUTH_TASK_KIND,
  API_SKILL_PROXY_DEFAULTS, STAFF_PROXY_RETRY_DEFAULTS,
  fingerprintCredential, createCredentialGate, createStaffProxy, createStaffProxyClient,
} from './staff-proxy.js';
export {
  STAFF_PROXY_RPC_SCHEMA, STAFF_PROXY_RPC_DEFAULTS,
  createStaffProxyRpcServer, createStaffProxyRpcClient,
} from './staff-proxy-rpc.js';
export {
  HITL_HTTP_DEFAULTS, createHitlHttpClient,
} from './hitl-http.js';
export {
  HITL_TASK_KINDS, HITL_TASK_STATUSES, HITL_HUB_DEFAULTS, HITL_DECISION_RULES, createHitlHub,
  hitlTaskAcknowledged,
} from './hitl-hub.js';
export {
  ACCESS_MAPPING_SCHEMA, ACCESS_MAPPING_PURPOSE, ACCESS_MAPPING_TASK_KIND, ACCESS_MAPPING_EFFECTS,
  requestMappingTask, mappingAnswerValidator, submitMappingAnswer,
} from './access-mapping.js';
export {
  ACCESS_DISCLOSURE_SCHEMA, ACCESS_RELEASE_PURPOSE, AccessDisclosureError,
  normalizeAccessMapping, buildAccessDisclosure, assertAccessDisclosure, validateDisclosureAnnotations,
  requestAccessReleaseTask, accessReleaseValidator,
} from './access-disclosure.js';
export {
  ASK_DECISION_SCHEMA, buildAskTask, openAskTask, askDecisionValidator, askTaskView,
} from './ask-contract.js';
export {
  HITL_SERVER_DEFAULTS, encodeHitlEvent, createHitlHttpServer,
} from './hitl-server.js';
export {
  CONNECT_TRANSPORT_DEFAULTS, CONNECT_TRANSPORT_METRICS_SCHEMA, createConnectTransport,
} from './connect-transport.js';
export {
  HTTP_TRANSPORT_DEFAULTS, HTTP_TRANSPORT_METRICS_SCHEMA, createHttpTransport,
} from './http-transport.js';
export {
  catalogGrantImpact, createApiSkillLifecycle,
} from './lifecycle.js';
export {
  API_SKILL_CHAT_SCHEMA, API_SKILL_PLANNER_PROMPT, API_SKILL_PLANNER_REMINDER,
  API_SKILL_PLANNER_REPAIR_REMINDER, CHAT_DEFAULTS,
  createChatClient, createChatPlanner, extractJsonObject,
} from './chat.js';
export {
  API_SKILL_EMBEDDING_SCHEMA, EMBEDDING_DEFAULTS, createEmbeddingClient,
  createHashedEmbedding, cosineSimilarity,
} from './embedding.js';
export {
  REQUEST_GOVERNOR_SCHEMA, REQUEST_GOVERNOR_DEFAULTS, REQUEST_GOVERNOR_MAX_PENALTY, createRequestGovernor, resolveRateLimiter,
} from './rate-limit.js';
export type {
  RequestGovernorOptions, RequestGovernorStats, RequestLimiterLike, RequestGovernor,
} from './rate-limit.js';
export {
  API_SKILL_TOOL_CALL_SCHEMA, TOOL_CALL_DEFAULTS, TOOL_CHOICES, TOOL_CALL_CONTENT_LIMITS, normalizeOpenAITools,
  createToolCallClient, toolCallArgumentText, toolCallContentProblem,
} from './toolcall.js';
export {
  API_SKILL_TOOL_TRANSPORT_DEFAULTS, API_SKILL_TOOL_TRANSPORT_ERRORS, createApiCallTransport,
} from './tool-transport.js';
export type {
  ApiSkillToolInvoker, ApiSkillToolTransport, ApiSkillToolTransportError,
  ApiSkillToolTransportOptions, ApiSkillToolTransportResponse,
} from './tool-transport.js';
