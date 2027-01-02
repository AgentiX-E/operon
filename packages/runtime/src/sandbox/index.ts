// the sandbox engine inside @agentix-e/operon-runtime -- public export surface.

export { SandboxError, SANDBOX_ERRORS } from './errors.js';
export { hash, canonical } from './hash.js';
export {
  TIERS, ISOLATION_TIERS, ISOLATION_TO_PROVIDER_TIER,
  PROVIDER_TIERS, providerTierClass, resolveProviderAdmission,
  assertTier, assertIsolationTier, assertProviderTier, providerTierForIsolation,
  resolveAdmission, resolveIsolationAdmission,
} from './tiers.js';
export type {
  Tier, IsolationTier, AdmissionArgs, AdmissionResult, IsolationAdmissionResult,
  ProviderTier, ProviderCandidate, ProviderAdmissionArgs, ProviderAdmissionResult,
} from './tiers.js';
export { createProviderRegistry } from './registry.js';
export type {
  SandboxProvider, ProviderRegistry, SandboxProviderDescription, SandboxProviderFilesystem,
} from './registry.js';
export {
  ENV_SYSTEM_PATH_ENTRIES, ENV_BINDING_LAYOUTS, ENV_BINDING_VARS,
  normalizeEnvBinding, resolveEnvBinding, buildEnvVars, assertExecutableInside,
} from './env.js';
export type { EnvBinding, EnvBindingLayout, EnvironmentResolver } from './env.js';
export {
  JUST_BASH_PROVIDER_ID, JUST_BASH_DEFAULT_CAPABILITIES, JUST_BASH_DEFAULT_LIMITS,
  shellJoin, justBashCommandLine, justBashLimits, snapshotVirtualFiles, createJustBashProvider,
} from './just-bash-provider.js';
export type { JustBashProviderOptions } from './just-bash-provider.js';
export {
  MONTY_PROVIDER_ID, MONTY_DEFAULT_CAPABILITIES, MONTY_DEFAULT_LIMITS,
  montyLimits, montySourceOf, createMontyProvider,
} from './monty-provider.js';
export type {
  MontyProviderOptions, MontySandboxProvider, MontyPoolLike, MontySessionLike,
} from './monty-provider.js';
export {
  CONTAINER_PROVIDER_ID, CONTAINER_ENV_MOUNT, CONTAINER_WORKDIR, createContainerSandboxProvider,
} from './container-provider.js';
export type {
  ContainerCreateSpec, ContainerEngine, ContainerHandle, ContainerHostConfig, ContainerImages,
  ContainerSandboxProviderOptions,
} from './container-provider.js';
export { validateRunRequest, RUN_REQUEST_FIELDS } from './request.js';
export {
  createMemoryWhitelistStore, createFileWhitelistStore, digestState, digestOf,
  normalizeWhitelistMethods, normalizeWhitelistTenant, normalizeWhitelistEntry,
  upsertWhitelistEntry, revokeWhitelistEntry, pruneExpiredWhitelistEntries,
  emptyWhitelistState, validateWhitelistState, WHITELIST_SCHEMA_VERSION,
} from './whitelist.js';
export type { EgressRule, WhitelistRevokeSelector, WhitelistState, WhitelistStore } from './whitelist.js';
export {
  createEgressPolicy, createEgressRule, normalizeUrl, normalizeHost,
  isPrivateHost, isPrivateAddress, EGRESS_DECISIONS,
} from './egress.js';
export type {
  NormalizedUrl, EgressAuthorizeArgs, EgressAuthorizeResult, EgressPolicy, EgressAsk,
  EgressPolicyOptions, EgressDecisionKind, EgressPermitsOptions, EgressPermitBudgetOptions,
  EgressPermitDpopOptions,
} from './egress.js';
export {
  DPOP_PROOF_TYP, DPOP_PROOF_ALG, DPOP_PROOF_ALGS, DPOP_DEFAULTS, DPOP_ERRORS,
  generateDpopKeyPair, dpopThumbprintOfPublicKey, dpopHtuOf,
  createDpopProver, createDpopNonceIssuer, createDpopVerifier,
} from './dpop-proof.js';
export type {
  DpopKeyPair, DpopProofAlg, DpopJwk, DpopEcJwk, DpopPublicJwk,
  DpopProveInput, DpopProverOptions, DpopProver,
  DpopNonceIssuerOptions, DpopNonceIssuer, DpopVerifyDemand, DpopVerification,
  DpopVerifierOptions, DpopVerifier,
} from './dpop-proof.js';
export {
  DPOP_SERVER_SCHEME, DPOP_SERVER_METADATA_KEY, DPOP_SERVER_DEFAULTS, DPOP_CHALLENGE_ERRORS,
  dpopServerChallenge, dpopServerMetadata, createDpopResourceServer,
} from './dpop-server.js';
export type {
  DpopServerErrorCode, DpopChallengeOptions, DpopServerMetadata,
  DpopServerTokenClaims, DpopServerTokenVerifier, DpopResourceServerOptions,
  DpopServerRequest, DpopServerPrincipal, DpopServerGrant, DpopServerDenial,
  DpopServerAuthorization, DpopResourceServer,
} from './dpop-server.js';
export { createEgressGuard } from './egress-guard.js';
export { createEgressFetch, EGRESS_FETCH_DEFAULTS } from './egress-fetch.js';
export type {
  EgressHopRequest, EgressHopResponse, EgressHop, EgressFetchRequest, EgressFetchOptions,
  EgressFetchHop, EgressFetchResult, EgressFetcher,
} from './egress-fetch.js';
export type {
  PinnedAddress, EgressGuardDecision, EgressGuardPolicy, EgressGuardOptions, EgressGuard,
} from './egress-guard.js';
export { createApprovalAuthority } from './approval.js';
export type { ApprovalToken, MintArgs, RedeemArgs, RedeemReceipt, ApprovalAuthority } from './approval.js';
export {
  PERMIT_RECEIPT_SCHEMA, PERMIT_HOLDER_PROOF_SCHEMA, PERMIT_HOLDER_PROOF_DEFAULTS,
  PERMIT_LEDGER_SCHEMA_VERSION, PERMIT_MAX_USES, PERMIT_REVOCATION_MODES, PERMIT_ERRORS,
  generatePermitKeyPair, permitReceiptSigningInput, permitReceiptDigest, permitOperationKeyOf,
  permitHolderProofSigningInput, createPermitSigner, createPermitHolderProofSigner,
  createPermitVerifier, createPermitLedger,
  createMemoryPermitLedgerStore, validatePermitLedgerState,
} from './permit-receipt.js';
export type {
  PermitReceiptClaims, PermitReceipt, PermitIssueInput, PermitDelegateInput,
  PermitHolderProofClaims, PermitHolderProof, PermitHolderProofInput,
  PermitHolderProofSignerOptions, PermitHolderProofSigner,
  PermitRevocationMode, PermitSignerOptions, PermitSigner, PermitDemand, PermitVerifierOptions, VerifiedPermit,
  PermitVerifier, PermitLedgerState, PermitLedgerStore, PermitLedgerOptions,
  PermitLedgerConsumption, PermitLedger,
} from './permit-receipt.js';
export {
  FILE_PERMIT_LEDGER_DEFAULTS, createFilePermitLedgerStore,
} from './permit-ledger-file.js';
export type { FilePermitLedgerStoreOptions } from './permit-ledger-file.js';
export {
  SPEND_LEDGER_SCHEMA_VERSION, SPEND_LEDGER_DEFAULTS, SPEND_REVOCATION_MODES,
  SPEND_OPERATION_OUTCOMES, SPEND_OPERATION_STATES, FILE_SPEND_LEDGER_DEFAULTS,
  validateSpendLedgerState, createMemorySpendLedgerStore, createFileSpendLedgerStore,
  createSpendLedger,
} from './spend-ledger.js';
export type {
  SpendRevocationMode, SpendOperationOutcome, SpendOperationStatus,
  SpendCapabilityState, SpendOperationState, SpendLedgerState, SpendLedgerStore,
  SpendLedgerOptions, FileSpendLedgerStoreOptions, SpendCapabilityView, SpendReservation,
  SpendOperationView, SpendRegisterInput, SpendRevokeInput, SpendReserveInput,
  SpendCommitInput, SpendReconcileInput, SpendLedger,
} from './spend-ledger.js';
export {
  PERMIT_BUDGET_SCHEMA_VERSION, validatePermitBudgetState,
  createMemoryPermitBudgetStore, createFilePermitBudgetStore, createPermitBudgetGate,
} from './permit-budget.js';
export type {
  PermitBudgetState, PermitBudgetStore, FilePermitBudgetStoreOptions,
  PermitBudgetGateOptions, PermitBudgetChargeInput, PermitBudgetCharge, PermitBudgetGate,
} from './permit-budget.js';
export {
  CONSENSUS_SPEND_DEFAULTS, CONSENSUS_SPEND_MAX_ATTEMPTS, CONSENSUS_SPEND_ERRORS,
  createConsensusSpendLedger,
} from './consensus-spend.js';
export type {
  ConsensusDecisionOutcome, ConsensusDecisionLog, ConsensusSpendLedgerOptions,
  ConsensusSpendLedger,
} from './consensus-spend.js';
export {
  TRANSPARENCY_LOG_SCHEMA_VERSION, TRANSPARENCY_LOG_DEFAULTS,
  TRANSPARENCY_LOG_MAX_ATTEMPTS, TRANSPARENCY_LOG_ERRORS,
  transparencyLeafHash, transparencyCheckpointInput,
  createTransparencySigner, createTransparencyVerifier,
  verifyTransparencyInclusion, verifyTransparencyConsistency,
  createTransparencyLog,
} from './transparency-log.js';
export type {
  TransparencyLogEntryInput, TransparencyLogEntry, TransparencyLogState,
  TransparencyLogCheckpoint, SignedTransparencyCheckpoint, TransparencyAppendResult,
  TransparencyLogLeaf, TransparencyInclusionProof, TransparencyConsistencyProof,
  TransparencySigner, Ed25519TransparencySignerOptions,
  TransparencyVerifier, TransparencyVerifierOptions,
  TransparencyLogOptions, TransparencyLog,
} from './transparency-log.js';
export {
  TRANSPARENCY_WITNESS_SCHEMA_VERSION, TRANSPARENCY_WITNESS_DEFAULTS,
  TRANSPARENCY_WITNESS_MAX_ATTEMPTS, TRANSPARENCY_WITNESS_ERRORS,
  TRANSPARENCY_WITNESS_STATUS, transparencyNoteKeyId,
  encodeTransparencyCheckpointNote, parseTransparencySignedNote,
  createTransparencyNoteSigner, createTransparencyCosigner,
  verifyTransparencyLogSignatures, verifyTransparencyNoteCosignatures,
  verifyTransparencyCosignedCheckpoint, transparencyOriginHash,
  createTransparencyWitness, startTransparencyWitnessServer,
} from './transparency-witness.js';
export type {
  TransparencyNoteCheckpoint, TransparencyNoteSignature, ParsedTransparencyNote,
  TransparencyNoteSignerOptions, TransparencyNoteSigner,
  TransparencyCosignerOptions, TransparencyCosigner, TransparencyCosignature,
  TransparencyCosignatureOptions, TransparencyCosignedCheckpointOptions,
  TransparencyCosignedCheckpoint, TransparencyWitnessResponse,
  TransparencyWitnessHttpRequest, TransparencyWitnessCheckpoint,
  TransparencyWitnessOptions, TransparencyWitness, TransparencyWitnessTlsOptions,
  TransparencyWitnessServerOptions, TransparencyWitnessServer,
} from './transparency-witness.js';
export {
  TRANSPARENCY_GOSSIP_DEFAULTS, TRANSPARENCY_GOSSIP_MAX_NOTE_BYTES,
  TRANSPARENCY_GOSSIP_ERRORS,
  createTransparencyGossipMonitor, createTransparencyGossipClient,
} from './transparency-gossip.js';
export type {
  TransparencyGossipStatus, TransparencyEquivocationReason,
  TransparencyGossipCheckpoint, TransparencyGossipProof,
  TransparencyGossipObservation, TransparencyEquivocationParty,
  TransparencyEquivocationEvidence, TransparencyGossipResult,
  TransparencyGossipMonitorOptions, TransparencyGossipMonitor,
  TransparencyGossipSource, TransparencyGossipProofRequest,
  TransparencyGossipProofProvider, TransparencyGossipClientOptions,
  TransparencyGossipSourceStatus, TransparencyGossipSourceResult,
  TransparencyGossipPollResult, TransparencyGossipClient,
} from './transparency-gossip.js';
export {
  TRANSPARENCY_POLICY_SCHEMA_VERSION, TRANSPARENCY_POLICY_LIMITS,
  TRANSPARENCY_POLICY_ERRORS, encodeTransparencyVKey, parseTransparencyVKey,
  parseTransparencyPolicy, formatTransparencyPolicy,
  verifyTransparencyPolicyCheckpoint,
} from './transparency-policy.js';
export type {
  TransparencyVKeyRole, TransparencyVKey, TransparencyVKeyOptions,
  TransparencyPolicyLog, TransparencyPolicyWitness, TransparencyPolicyGroupMode,
  TransparencyPolicyGroup, TransparencyPolicy, TransparencyPolicyOptions,
  TransparencyPolicyCosigner, TransparencyPolicyCheckpoint,
} from './transparency-policy.js';
export {
  TRANSPARENCY_PROOF_SCHEMA, TRANSPARENCY_PROOF_LIMITS, TRANSPARENCY_PROOF_ERRORS,
  encodeTransparencyProof, parseTransparencyProof, verifyTransparencyProof,
} from './transparency-proof.js';
export type {
  ParsedTransparencyProof, TransparencyProofInput,
  TransparencyProofVerificationOptions, VerifiedTransparencyProof,
} from './transparency-proof.js';
export {
  TRANSPARENCY_LIST_SCHEMA, TRANSPARENCY_LIST_LIMITS, TRANSPARENCY_LIST_ERRORS,
  parseTransparencyList, formatTransparencyList, verifyTransparencyListCheckpoint,
} from './transparency-list.js';
export type {
  TransparencyListLog, TransparencyList, TransparencyListCheckpointOptions,
  VerifiedTransparencyListCheckpoint,
} from './transparency-list.js';
export {
  TRANSPARENCY_MIRROR_SCHEMA_VERSION, TRANSPARENCY_MIRROR_DEFAULTS,
  TRANSPARENCY_MIRROR_MAX_ATTEMPTS, TRANSPARENCY_MIRROR_LIMITS,
  TRANSPARENCY_MIRROR_ERRORS, TRANSPARENCY_MIRROR_STATUS,
  createTransparencyMirror, startTransparencyMirrorServer,
} from './transparency-mirror.js';
export type {
  TransparencyMirrorResponse, TransparencyMirrorHttpRequest,
  TransparencyMirrorCheckpoint, TransparencyMirrorOptions, TransparencyMirror,
  TransparencyMirrorTlsOptions, TransparencyMirrorServerOptions,
  TransparencyMirrorServer,
} from './transparency-mirror.js';
export {
  TRANSPARENCY_MLDSA_SCHEMA_VERSION, TRANSPARENCY_MLDSA_SIGNATURE_TYPE,
  TRANSPARENCY_MLDSA_LENGTHS, TRANSPARENCY_MLDSA_ERRORS,
  encodeTransparencyMldsaCosignatureInput,
  createTransparencyMldsaKeyPair, transparencyMldsaKeyId,
  encodeTransparencyMldsaVKey, parseTransparencyMldsaVKey,
  createTransparencyMldsaCosigner, createTransparencyMldsaNoteSigner,
  verifyTransparencyMldsaCosignatures,
  verifyTransparencyMldsaSubtreeCosignature, verifyTransparencyMldsaCosignatureLine,
} from './transparency-mldsa.js';
export {
  TRANSPARENCY_SUBTREE_ERRORS, isTransparencySubtree,
  verifyTransparencySubtreeConsistency,
} from './transparency-subtree.js';
export type {
  TransparencySubtreeConsistencyProof,
} from './transparency-subtree.js';
export type {
  TransparencyMldsaKeyPair, TransparencyMldsaVKeyOptions, TransparencyMldsaVKey,
  TransparencyMldsaCosignerOptions, TransparencyMldsaNoteSignerOptions,
  TransparencyMldsaSubtree,
  TransparencyMldsaCosigner, TransparencyMldsaCosignatureOptions,
  TransparencyMldsaCosignatureInput, TransparencyMldsaSubtreeCosignatureInput,
  VerifiedTransparencyMldsaSubtreeCosignature,
} from './transparency-mldsa.js';
export { scriptedChannel, queuedChannel } from './hitl.js';
export type { ScriptedChannel, QueuedChannel } from './hitl.js';
export { createSandboxGateway, runResultToJson } from './gateway.js';
export type {
  SandboxGatewayOptions, SandboxGatewayResult, SandboxGateway, SandboxGatewayChecks,
} from './gateway.js';
export { createSandboxPortGroup } from './ports.js';
export type {
  SandboxPortGroup, SandboxPortGroupOptions, SandboxPortContext,
  SandboxArtifactStore, SandboxEgressPort, SandboxAuditEntry,
} from './ports.js';
export { createSandboxSession } from './session.js';
export type { SandboxSessionOptions } from './session.js';
export {
  createSandboxHttpHandler, startSandboxHttpServer,
  SANDBOX_HTTP_DEFAULTS, SANDBOX_HTTP_ERRORS,
} from './server.js';
export type { SandboxHttpOptions, SandboxHttpServer } from './server.js';

export {
  SANDBOX_TOOL_NAMES, SANDBOX_TOOL_ERRORS, TOOL_SERVICES_DEFAULTS,
  toolConfigError, toolInputError, isPlainRecord, assertOptionsObject, assertInputObject,
  positiveIntegerOption, boundedStringOption, deepFreeze, retryDelayMs,
} from './tool-types.js';
export type {
  SandboxToolName, SandboxToolContext, SandboxTool, SandboxToolDescriptor,
  SandboxToolResultError, SandboxToolResult, ToolServices,
} from './tool-types.js';
export {
  WEB_SEARCH_TOOL_NAME, WEB_SEARCH_ERRORS, WEB_SEARCH_DEFAULT_ENDPOINT, WEB_SEARCH_DEFAULTS,
  WEB_SEARCH_RRF_K, WEB_SEARCH_READABILITY_MIN_CHARS, WEB_SEARCH_CITATION_EXCERPT_MAX_CHARS,
  WEB_SEARCH_CAPABILITIES, resolveWebSearchCapabilities, createWebSearchTool,
} from './web-search.js';
export type {
  WebSearchCapabilityId, WebSearchCapabilityTier, WebSearchCapabilityResolution,
  WebSearchAntiBotPolicy, WebSearchAntiBotOptions, WebSearchRetryOptions, WebSearchCacheOptions,
  WebSearchDomainPolicy, WebSearchEngineOutcome, WebSearchFusion,
  WebSearchBackendRequest, WebSearchBackend, WebSearchToolOptions, WebSearchResult,
  WebSearchPage, WebSearchDegraded, WebSearchContentRiskOptions,
} from './web-search.js';
export {
  WEB_CONTENT_RISK_SCHEMA, WEB_CONTENT_RISK_SIGNALS,
  assessWebContentRisk, reviewWebSearchRisk,
} from './content-risk.js';
export type {
  WebContentRiskLevel, WebContentRiskAnswer, WebContentRiskSignal,
  WebContentRiskReport, WebContentRiskReviewOptions, WebContentRiskReview,
} from './content-risk.js';
export {
  API_CLIENT_TOOL_NAME, API_CLIENT_ERRORS, API_CLIENT_METHODS, API_CLIENT_DEFAULTS,
  API_CALL_FORBIDDEN_REQUEST_HEADERS, createApiClientTool,
} from './api-client.js';
export type {
  ApiCallMethod, ApiCredentialRequest, ApiCredentialResolver, ApiClientRetryOptions,
  ApiClientToolOptions,
} from './api-client.js';
export { SANDBOX_TOOLKIT_DEFAULTS, createSandboxToolkit } from './tools.js';
export { SEARCH_FUSION_RRF_K, fuseRankedResults } from './search-fusion.js';
export type { RankedSearchResult } from './search-fusion.js';
export { HOST_POLITENESS_DEFAULTS, HOST_COOLDOWN_STATUSES, createHostPoliteness } from './host-politeness.js';
export type {
  HostPolitenessOptions, HostPolitenessResponse, HostPolitenessStats, HostPoliteness,
} from './host-politeness.js';
export {
  QUERY_EXCERPT_MIN_PASSAGE_CHARS, QUERY_EXCERPT_SEPARATOR, extractRelevantExcerpt,
} from './query-excerpt.js';

export type { SandboxToolkitOptions, SandboxToolkit } from './tools.js';
export {
  TOOL_GATEWAY_DEFAULTS, TOOL_GATEWAY_ERRORS, createToolGateway,
} from './tool-gateway.js';
export type {
  ToolGateway, ToolGatewayCallOptions, ToolGatewayLedgerEntry, ToolGatewayOptions,
  ToolGatewayPolicy, ToolGatewayPolicyDecision, ToolGatewayPolicyInput, ToolGatewayStats,
} from './tool-gateway.js';
