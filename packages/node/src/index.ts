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
export { NodeError, NODE_ERRORS, StorageError, STORAGE_ERROR_CODES } from './errors.js';
export { canonical, hash } from './hash.js';
export {
  CAPABILITY_BITS, PROFILES, PROCESS_ROLES, BASE_BINS,
  isBit, processesUnder, processCount, resolveCapabilities,
  capabilityEcho, assertEcho, ambiguousBins, allBins,
} from './capabilities.js';
export { createNodeStorage } from './storage.js';
export { CLOCKS, SANDBOX_TIERS, validateStoragePort, createAssembly } from './assembly.js';
export { NODE_HTTP_DEFAULTS, NODE_HTTP_ROUTES, createNodeServer } from './http.js';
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

export type * from './types.js';
