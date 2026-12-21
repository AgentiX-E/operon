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

export { FederationError, FEDERATION_ERRORS } from './errors.mjs';
export { canonical, hash } from './hash.mjs';
export {
  createReference, verifyReference, decisionDigest, assertParity,
} from './reference.mjs';
export { createSite, SITE_ROLES, SITE_CONTRACT } from './site.mjs';
export { createSiteFence } from './fence.mjs';
export { createCausalClock } from './causal.mjs';
export { createFederation } from './federation.mjs';
export {
  FEDERATION_HTTP_DEFAULTS, FEDERATION_HTTP_ROUTES, createFederationServer,
} from './http.mjs';
export {
  SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig, resolveServeOptions,
  loadTlsMaterial, startServe,
} from './serve.mjs';
