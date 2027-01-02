// @agentix-e/operon-node -- public export surface.
//
// Capabilities: CAPABILITY_BITS, PROFILES, PROCESS_ROLES, BASE_BINS, isBit,
//               processesUnder, processCount, resolveCapabilities,
//               capabilityEcho, assertEcho, ambiguousBins, allBins
// Storage:      createNodeStorage (reference nine-method StoragePort),
//               StorageError, canonical, hash
// Memory:       createNodeMemoryHost (durable far-side provider + tickets),
//               NODE_MEMORY_KINDS, nodeMemoryRecallRequestInvalid,
//               nodeMemoryProposeRequestInvalid, nodeMemoryTicketRequestInvalid,
//               createCortexMemoryBackend (injected session-memory backend),
//               CORTEX_MEMORY_DEFAULTS
// Assembly:     CLOCKS, SANDBOX_TIERS, validateStoragePort, createAssembly
// HTTP/serve:   NODE_HTTP_DEFAULTS, NODE_HTTP_ROUTES, NODE_MEMORY_PATHS, createNodeServer,
//               SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig,
//               resolveServeOptions, loadTlsMaterial, startServe
// Errors:       NodeError, NODE_ERRORS, STORAGE_ERROR_CODES, STORAGE_METHODS,
//               STORAGE_ERRORS, STORAGE_IDEMPOTENCY_SCOPES

export {
  STORAGE_METHODS, STORAGE_ERRORS, STORAGE_IDEMPOTENCY_SCOPES, PACKAGE_ADAPTERS,
} from '@agentix-e/operon-specs';
export type { PackageAdapterId } from '@agentix-e/operon-specs';
export { NodeError, NODE_ERRORS, StorageError, STORAGE_ERROR_CODES } from './errors.js';
export { canonical, hash } from './hash.js';
export {
  CAPABILITY_BITS, PROFILES, PROCESS_ROLES, BASE_BINS,
  isBit, processesUnder, processCount, resolveCapabilities,
  capabilityEcho, assertEcho, ambiguousBins, allBins,
} from './capabilities.js';
export { createNodeStorage } from './storage.js';
export { CLOCKS, SANDBOX_TIERS, validateStoragePort, createAssembly } from './assembly.js';
export {
  NODE_HTTP_DEFAULTS, NODE_HTTP_ROUTES, NODE_MEMORY_PATHS, NODE_PROACTIVE_PATHS, NODE_SESSION_PATHS,
  NODE_SKILLS_PATHS, createNodeServer,
} from './http.js';
export {
  NODE_SESSION_DEFAULTS, nodeSessionTurnRequestInvalid, nodeSessionRecallRequestInvalid,
  createNodeSessionHost,
} from './session.js';
export type { NodeSessionHost, NodeSessionHostOptions } from './session.js';
export {
  NODE_PROACTIVE_DEFAULTS, NODE_PROACTIVE_KIND, NODE_PROACTIVE_SPOKEN_KIND, NODE_PROACTIVE_ERRORS,
  nodeProactiveConsultInvalid, nodeProactiveSpokenInvalid, createNodeProactiveAuthority,
} from './proactive.js';
export type {
  NodeProactiveLocalBranch, NodeProactiveRemoteBranch, NodeProactiveBranches,
  NodeProactiveConsultResult, NodeProactiveSpokenResult, NodeProactiveCensus,
  NodeProactiveAuthority, NodeProactiveAuthorityOptions,
} from './proactive.js';
export {
  createNodeAgentDelegate, nodeDelegateRequestInvalid, NODE_DELEGATE_KIND,
} from './delegate.js';
export type {
  NodeAgentDelegate, NodeAgentDelegateAuthority, NodeAgentDelegateExecute,
  NodeAgentDelegateOptions, NodeAgentDelegateRequest, NodeAgentDelegateResult,
} from './delegate.js';
export {
  SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig, resolveServeOptions,
  loadTlsMaterial, startServe,
} from './serve.js';

export {
  createNodeMemoryHost, NODE_MEMORY_KINDS, nodeMemoryRecallRequestInvalid,
  nodeMemoryProposeRequestInvalid, nodeMemoryTicketRequestInvalid,
} from './memory.js';
export type {
  NodeMemoryBackend, NodeMemoryBackendPropose, NodeMemoryBackendRecall, NodeMemoryDecision,
  NodeMemoryHost, NodeMemoryHostOptions, NodeMemoryItem, NodeMemoryProposeRequest,
  NodeMemoryProviderFields, NodeMemoryRecallRequest, NodeMemoryTicketReference,
} from './memory.js';
export { createCortexMemoryBackend, CORTEX_MEMORY_DEFAULTS } from './memory-cortex.js';
export { createNodeOakKernelPort, NODE_CORTEX_OAK_DEFAULTS } from './oak-cortex.js';
export type {
  CortexOntologyCompilerLike, CortexOntologyLike, NodeCortexOakOptions,
} from './oak-cortex.js';
export type {
  CortexMemoryBackendOptions, CortexMemoryHit, CortexMemoryIngestReport, CortexMemorySession,
  CortexMemorySessionLike, CortexMemoryTurn,
} from './memory-cortex.js';
export {
  PEP723_START, PEP723_END, parsePep723, parseNpmListing, parsePipReport, createPackagePlane,
  detectSkillPackage,
} from './assembly/package-plane.js';
export type {
  Pep723Declaration, PackageDetection, PackageStepResult, PackageSbomEntry, NpmListingParse,
  PipReportEntry,
  PackageResolution, PackageMountView, PackagePlaneOptions, PackagePlane,
} from './assembly/package-plane.js';
export {
  createPackageAdapters, sbomFromEnvironment, verifyLockSet,
} from './assembly/package-adapters.js';
export type {
  PackageAdapter, PackageAdapters, PackageInstallStep, AdapterPlanInput, LockDrift, LockVerification,
} from './assembly/package-adapters.js';
export {
  computeEnvironmentKey, createEnvironmentStore, createEnvironmentResolver,
} from './env-store.js';
export type {
  EnvironmentStore, EnvironmentStoreOptions, EnvironmentKeyInput, EnvironmentMaterializeInput,
  EnvironmentPlatform, EnvironmentRuntimes, EnvironmentLayout, EnvironmentCommandResult,
  EnvironmentRunner, EnvironmentStepRecord, MaterializeResult, EnvironmentVerifyResult,
  EnvironmentSummary, EnvironmentGcReport, EnvironmentResolution, EnvironmentResolver,
  EnvManifest, EnvManifestFile, EnvSubEnvironment, EnvironmentDeclarationDigest,
} from './env-store.js';
export {
  SUPPLY_CHAIN_PATTERN_IDS, SUPPLY_CHAIN_PATTERNS, scanTextForSupplyChain,
  scanSkillDirectory, toSecurityScanRecord,
} from './assembly/supply-chain-scan.js';
export type {
  SupplyChainPatternId, SupplyChainPattern, SupplyChainMatch, SupplyChainScanResult,
} from './assembly/supply-chain-scan.js';
export {
  GIT_PROVIDERS, resolveGitConfig, assertFeatureBranch, buildPrRequest,
} from './assembly/git-config.js';
export type {
  GitProvider, PrContract, GitRemoteConfigInput, GitRemoteConfig, PrRequestInput, PrRequest,
} from './assembly/git-config.js';
export {
  GIT_ALLOWED_SUBCOMMANDS, GIT_FORBIDDEN_SUBCOMMANDS, GIT_ENV_ALLOWLIST, GIT_COMMIT_MESSAGE,
  redactGitOutput, createGitTool,
} from './assembly/git-tool.js';
export type {
  GitToolOptions, GitToolInput, GitToolResult, GitToolDescriptor, GitTool,
} from './assembly/git-tool.js';
export {
  CALLBACK_PROVIDERS, hlcKey, parseSseCursor, resumeEvents, encodeSseFrame, createCallbackBus,
} from './assembly/callback-bus.js';
export type {
  CallbackProvider, CallbackConfig, CallbackEnvelope, SkillMergeEvent, WebhookResponse,
  WebhookSecretResolver, NodeConvergence, CallbackBusOptions, NodeCallbackResult, CallbackBus,
} from './assembly/callback-bus.js';

export {
  SKILL_IMPORT_STAGES, createSkillImport, listSkillFiles,
} from './assembly/skill-import.js';
export type {
  SkillImportStage, SkillImportInput, SkillImportOptions, SkillImportResult, SkillImportStageRecord,
  SkillImportLift, SkillImporter,
} from './assembly/skill-import.js';
export { createVmCodeCheck } from './assembly/code-check.js';
export type { VmCodeCheck, VmCodeCheckResult } from './assembly/code-check.js';
export { SKILL2SKILLS_IMPORT_STAGES, createSkill2Skills } from './assembly/skill2skills.js';
export type {
  Skill2Skills, Skill2SkillsOptions, Skill2SkillsImportStage, Skill2SkillsImportStageRecord,
  Skill2SkillsImportResult, Skill2SkillsSelection, Skill2SkillsOptimizeResult,
  Skill2SkillsOptimizeSyncResult, Skill2SkillsExtendResult, Skill2SkillsTraceResult,
} from './assembly/skill2skills.js';
export {
  SKILL_WORKFLOW_PROFILES, SKILL_WORKFLOW_PROFILE_SPECS, LFS_ARTIFACT_BYTES, createSkillWorkflow,
} from './assembly/skill-workflow.js';
export type {
  SkillWorkflowProfile, SkillWorkflowProfileSpec, SkillWorkflowOptions, ProposeInput, SkillPrProposal,
  SkillWorkflowStep, PrSubmitResult, ConvergenceResult, SkillWorkflow,
} from './assembly/skill-workflow.js';

export {
  API_SKILL_IMPORT_STAGES, createApiSkillImport, deriveApiSkillOntology, apiSkillMemoryNote,
} from './assembly/api-skill-import.js';
export type {
  ApiSkillImportStage, ApiSkillImportInput, ApiSkillImportOptions, ApiSkillImportResult,
  ApiSkillImportStageRecord, ApiSkillImportOntology, ApiSkillImportMemory, ApiSkillImportMemoryPort,
  ApiSkillImporter,
} from './assembly/api-skill-import.js';

export {
  EXTERNAL_SKILL_IMPORT_STAGES, createExternalSkillImport, deriveExternalSkillOntology,
  externalSkillMemoryNote,
} from './assembly/external-skill-import.js';
export type {
  ExternalSkillImportStage, ExternalSkillImportOptions, ExternalSkillImportResult,
  ExternalSkillImportStageRecord, ExternalSkillImportPackages, ExternalSkillImportOntology,
  ExternalSkillImportMemory, ExternalSkillImportMemoryPort, ExternalSkillImporter,
  ExternalSkillStepLike,
} from './assembly/external-skill-import.js';

export {
  SKILL_EVOLUTION_SCHEMA, SKILL_EVOLUTION_STATE_SCHEMA, SKILL_EVOLUTION_STAGES, SKILL_EVOLUTION_DEFAULTS,
  PROPOSAL_STATES, createSkillEvolution,
} from './assembly/skill-evolution.js';
export type {
  SkillEvolution, SkillEvolutionStage, SkillEvolutionVersionState,
  SkillEvolutionOptions, SkillEvolutionWiki, SkillEvolutionMemoryPort,
  SkillEvolutionMemory, SkillEvolutionProposalInput, SkillEvolutionProposalResult,
  SkillEvolutionDecisionInput, SkillEvolutionDecisionResult,
  SkillEvolutionApplyInput, SkillEvolutionApplyResult,
  SkillEvolutionRollbackInput, SkillEvolutionRollbackResult,
  SkillEvolutionStageRecord, SkillEvolutionVersion, SkillEvolutionHistory,
  SkillEvolutionStore, SkillEvolutionState, SkillEvolutionProposalState,
} from './assembly/skill-evolution.js';

export { createOpenAICompatibleVisionProvider, createNodeVisionRegistry, VisionAdapterError, VISION_ADAPTER_DEFAULTS } from './assembly/vision-provider.js';
export type {
  OpenAICompatibleVisionProvider, VisionProvider, VisionProviderRegistry, VisionRegistryOptions,
} from './assembly/vision-provider.js';
export {
  RESOURCE2SKILL_IMPORT_STAGES, createResource2SkillImport,
} from './assembly/resource2skill.js';
export type {
  Resource2SkillImportStage, Resource2SkillModelSelection, Resource2SkillSelection,
  Resource2SkillImportStageRecord, Resource2SkillImportResult, Resource2SkillImportOptions,
  Resource2SkillImportInput, Resource2SkillImporter,
} from './assembly/resource2skill.js';
export {
  DISTILL_ADAPTER_DEFAULTS, DistillAdapterError, createOpenAICompatibleDistillProvider,
} from './assembly/distill-provider.js';
export type {
  OpenAICompatibleDistillProvider, OpenAICompatibleDistillProviderOptions,
} from './assembly/distill-provider.js';
export {
  createOpenAICompatibleModelAdvisor, createNodeModelSelector, ModelAdvisorError,
  MODEL_ADVISOR_DEFAULTS,
} from './assembly/model-advisor.js';
export type { OpenAICompatibleModelAdvisorOptions } from './assembly/model-advisor.js';

export {
  NODE_SKILLS_PLANE_DEFAULTS, NODE_SKILLS_ENV, createNodeSkillsPlane, createNodeSkillsPlaneFromEnv,
} from './skills-plane.js';
export type {
  NodeSkillsEnvironment, NodeSkillsFetch, NodeSkillsFetchResponse, NodeSkillsPlane,
  NodeSkillsPlaneEnvDeps, NodeSkillsPlaneOptions, NodeSkillsVisionResult, NodeSkillsWikiHit,
  NodeSkillsWikiSearch,
} from './skills-plane.js';

export {
  ModelStoreError, createFileModelCache, loadModelDescriptors, verifyModelCache, modelStoreSha256,
} from './model-store.js';
export type { FileModelCache, CachedModelReport } from './model-store.js';
export { MODEL_PROXY_DEFAULTS, createModelProxy } from './model-proxy.js';
export type { ModelProxyAsset, ModelProxyResponse, NodeModelProxy } from './model-proxy.js';
export { MODELS_CLI_DEFAULTS, parseModelsArguments, runModelsCommand } from './models-cli.js';
export type { ModelsCliOptions, ModelsCliArguments } from './models-cli.js';
export type * from './types.js';
