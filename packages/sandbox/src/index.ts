// @agentix-e/operon-sandbox -- public export surface.

export { SandboxError, SANDBOX_ERRORS } from './errors.js';
export { hash, canonical } from './hash.js';
export { TIERS, assertTier, resolveAdmission } from './tiers.js';
export type { Tier, AdmissionArgs, AdmissionResult } from './tiers.js';
export { createProviderRegistry } from './registry.js';
export type { SandboxProvider, ProviderRegistry } from './registry.js';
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
  EgressPolicyOptions, EgressDecisionKind,
} from './egress.js';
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
export { scriptedChannel, queuedChannel } from './hitl.js';
export type { ScriptedChannel, QueuedChannel } from './hitl.js';
export { createSandboxGateway } from './gateway.js';
export type { SandboxGatewayOptions, SandboxGatewayResult, SandboxGateway } from './gateway.js';
export { createSandboxSession } from './session.js';
export type { SandboxSessionOptions } from './session.js';
export {
  createSandboxHttpHandler, startSandboxHttpServer,
  SANDBOX_HTTP_DEFAULTS, SANDBOX_HTTP_ERRORS,
} from './server.js';
export type { SandboxHttpOptions, SandboxHttpServer } from './server.js';
