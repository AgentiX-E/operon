// @agentix-e/operon-federation -- public export surface.
//
// References: createReference, verifyReference, decisionDigest, assertParity
// Sites:      createSite, SITE_ROLES, SITE_CONTRACT
// Edge:       createFederation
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
export { createSiteFence } from './fence.js';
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
