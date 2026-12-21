// @agentix-e/operon-node -- public export surface.
//
// Capabilities: CAPABILITY_BITS, PROFILES, PROCESS_ROLES, BASE_BINS, isBit,
//               processesUnder, processCount, resolveCapabilities,
//               capabilityEcho, assertEcho, ambiguousBins, allBins
// Storage:      createNodeStorage (reference nine-method StoragePort),
//               StorageError, canonical, hash
// Assembly:     CLOCKS, SANDBOX_TIERS, validateStoragePort, createAssembly
// HTTP/serve:   NODE_HTTP_DEFAULTS, NODE_HTTP_ROUTES, createNodeServer,
//               SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig,
//               resolveServeOptions, loadTlsMaterial, startServe
// Errors:       NodeError, NODE_ERRORS, STORAGE_ERROR_CODES, STORAGE_METHODS,
//               STORAGE_ERRORS, STORAGE_IDEMPOTENCY_SCOPES

export {
  STORAGE_METHODS, STORAGE_ERRORS, STORAGE_IDEMPOTENCY_SCOPES,
} from '@agentix-e/operon-specs';
export { NodeError, NODE_ERRORS, StorageError, STORAGE_ERROR_CODES } from './errors.mjs';
export { canonical, hash } from './hash.mjs';
export {
  CAPABILITY_BITS, PROFILES, PROCESS_ROLES, BASE_BINS,
  isBit, processesUnder, processCount, resolveCapabilities,
  capabilityEcho, assertEcho, ambiguousBins, allBins,
} from './capabilities.mjs';
export { createNodeStorage } from './storage.mjs';
export { CLOCKS, SANDBOX_TIERS, validateStoragePort, createAssembly } from './assembly.mjs';
export { NODE_HTTP_DEFAULTS, NODE_HTTP_ROUTES, createNodeServer } from './http.mjs';
export {
  SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig, resolveServeOptions,
  loadTlsMaterial, startServe,
} from './serve.mjs';
