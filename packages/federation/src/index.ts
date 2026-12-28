// @agentix-e/operon-federation -- public export surface.
//
// References: createReference, verifyReference, decisionDigest, assertParity
// Sites:      createSite, SITE_ROLES, SITE_CONTRACT
// Edge:       createFederation
// Delegation: createFederationAgentDelegate, federationDelegateRequestInvalid,
//             FEDERATION_DELEGATE_KIND
// Memory:     createFederationMemory, FEDERATION_MEMORY_KINDS,
//             FEDERATION_MEMORY_DEFAULTS, createFederationCortexMemoryBackend,
//             FEDERATION_CORTEX_DEFAULTS
// Fence:      createSiteFence
// Clock:      createCausalClock
// HTTP/serve: FEDERATION_HTTP_DEFAULTS, FEDERATION_HTTP_ROUTES,
//             createFederationServer, SERVE_DEFAULTS, SERVE_SIGNALS,
//             parseServeArgs, loadServeConfig, resolveServeOptions,
//             loadTlsMaterial, startServe
// Errors:     FederationError, FEDERATION_ERRORS

export { FederationError, FEDERATION_ERRORS } from './errors.js';
export { canonical, hash } from './hash.js';
export {
  createReference, verifyReference, decisionDigest, assertParity,
} from './reference.js';
export { createSite, SITE_ROLES, SITE_CONTRACT } from './site.js';
export {
  createFederationAgentDelegate, federationDelegateRequestInvalid, FEDERATION_DELEGATE_KIND,
} from './delegate.js';
export type {
  FederationAgentDelegate, FederationAgentDelegateAuthority, FederationAgentDelegateExecute,
  FederationAgentDelegateOptions, FederationAgentDelegateRequest, FederationAgentDelegateResult,
  FederationAgentDelegateValue,
} from './delegate.js';
export { createSiteFence } from './fence.js';
export {
  createFederationMemory, FEDERATION_MEMORY_KINDS, FEDERATION_MEMORY_DEFAULTS,
} from './memory.js';
export type {
  FederationMemory, FederationMemoryBackend, FederationMemoryDecision,
  FederationMemoryEntryInput, FederationMemoryEraseOutcome, FederationMemoryEraseRequest,
  FederationMemoryItem, FederationMemoryOptions, FederationMemoryProposeRequest,
  FederationMemoryRecallRequest, FederationMemoryRecallResult,
} from './memory.js';
export {
  createFederationCortexMemoryBackend, FEDERATION_CORTEX_DEFAULTS,
} from './memory-cortex.js';
export { createFederationOakKernelPort, FEDERATION_CORTEX_OAK_DEFAULTS } from './oak-cortex.js';
export type {
  CortexOntologyCompilerLike, CortexOntologyLike, FederationCortexOakOptions,
} from './oak-cortex.js';
export type {
  FederationCortexMemoryBackendOptions, FederationCortexSessionSource,
} from './memory-cortex.js';
export { createCausalClock } from './causal.js';
export { createFederation } from './federation.js';
export {
  FEDERATION_HTTP_DEFAULTS, FEDERATION_HTTP_ROUTES, createFederationServer,
} from './http.js';
export {
  SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig, resolveServeOptions,
  loadTlsMaterial, startServe,
} from './serve.js';
export type * from './types.js';
