// @agentix-e/operon-federation -- public export surface.
//
// References: createReference, verifyReference, decisionDigest, assertParity
// Sites:      createSite, SITE_ROLES, SITE_CONTRACT
// Edge:       createFederation
// Fence:      createSiteFence
// Clock:      createCausalClock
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
