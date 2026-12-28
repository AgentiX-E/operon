// @agentix-e/operon-cluster -- public export surface.
//
// Errors:   ClusterError, CLUSTER_ERRORS, PROBLEM_STATUS, PROBLEM_CONTENT_TYPE,
//           RETRYABLE_CODES, problemOf
// Content:  canonical, digestOf
// Envelope: ENVELOPE_KEYS, createEnvelope, isEnvelope
// Auth:     SCOPES, SCOPE_CATALOG, readHeader, authenticate, authorize
// CAS:      readExpectedLsn (format check only; comparison stays in commitCAS)
// Keys:     createIdempotencyStore
// Routes:   CLUSTER_ROUTES, resolveRoute, splitTarget
// Stream:   parseCursor, resumeEvents, encodeSseFrame, encodeSseEvents
// Fencing:  FENCING_TOKEN_HEADER, parseClusterFencingToken, createClusterFence
// Memory:   createClusterMemoryPorts, CLUSTER_MEMORY_DEFAULTS, CLUSTER_MEMORY_VISIBILITIES,
//           createClusterCortexMemoryBackend, CLUSTER_CORTEX_DEFAULTS
// Budgets:  createClusterBudgetPorts, CLUSTER_BUDGET_* (from budgets)
// TLog:     createClusterTransparencyPorts
// Assembly: createCluster, createClusterServer, CLUSTER_HTTP_DEFAULTS
// Serve:    SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig,
//           resolveServeOptions, loadTlsMaterial, startServe

export {
  ClusterError, CLUSTER_ERRORS, PROBLEM_STATUS, PROBLEM_CONTENT_TYPE, RETRYABLE_CODES, problemOf,
} from './errors.js';
export { canonical, digestOf } from './hash.js';
export { ENVELOPE_KEYS, createEnvelope, isEnvelope } from './envelope.js';
export { SCOPES, SCOPE_CATALOG, readHeader, authenticate, authorize } from './auth.js';
export { readExpectedLsn } from './cas.js';
export { createIdempotencyStore } from './idempotency.js';
export { CLUSTER_ROUTES, resolveRoute, splitTarget } from './routes.js';
export { parseCursor, resumeEvents, encodeSseFrame, encodeSseEvents } from './sse.js';
export { FENCING_TOKEN_HEADER, parseClusterFencingToken, createClusterFence } from './fence.js';
export { createCluster } from './cluster.js';
export {
  CLUSTER_MEMORY_DEFAULTS, CLUSTER_MEMORY_VISIBILITIES, createClusterMemoryPorts,
} from './memory.js';
export type {
  ClusterMemoryBackend, ClusterMemoryBackendErase, ClusterMemoryBackendPropose,
  ClusterMemoryBackendRecall, ClusterMemoryDecision, ClusterMemoryDisclosure,
  ClusterMemoryDisclosureEntry, ClusterMemoryEraseOutcome, ClusterMemoryItem,
  ClusterMemoryPorts, ClusterMemoryPortsOptions, ClusterMemoryQueryResult, ClusterMemoryVisibility,
} from './memory.js';
export { CLUSTER_CORTEX_DEFAULTS, createClusterCortexMemoryBackend } from './memory-cortex.js';
export { CLUSTER_CORTEX_OAK_DEFAULTS, createClusterOakKernelPort } from './oak-cortex.js';
export type {
  CortexOntologyCompilerLike, CortexOntologyLike, ClusterCortexOakOptions,
} from './oak-cortex.js';
export type {
  ClusterCortexMemoryBackendOptions, ClusterCortexScope, ClusterCortexSessionSource,
} from './memory-cortex.js';
export { ACCESS_REPLICA_KINDS, createAccessReplicaEntry, createAccessControl } from './access.js';
export { CLUSTER_HTTP_DEFAULTS, createClusterServer } from './http.js';
export {
  CLUSTER_BUDGET_OUTCOMES, CLUSTER_BUDGET_REVOCATION_MODES, createClusterBudgetPorts,
} from './budgets.js';
export type {
  ClusterBudgetCommitInput, ClusterBudgetLedger, ClusterBudgetOutcome, ClusterBudgetPorts,
  ClusterBudgetPortsOptions, ClusterBudgetReconcileInput, ClusterBudgetRegisterInput,
  ClusterBudgetReserveInput, ClusterBudgetRevocationMode, ClusterBudgetRevokeInput,
} from './budgets.js';
export {
  createClusterDecisionLog, createClusterDecisionReplica,
} from './consensus.js';
export type {
  ClusterDecisionOutcome, ClusterDecisionLogOptions, ClusterDecisionLog,
  ClusterDecisionReplicaOptions, ClusterDecisionReplica,
} from './consensus.js';
export { createClusterTransparencyPorts } from './transparency.js';
export type {
  ClusterTransparencyAppendInput, ClusterTransparencyLog, ClusterTransparencyPorts,
  ClusterTransparencyPortsOptions,
} from './transparency.js';
export {
  SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig, resolveServeOptions,
  loadTlsMaterial, startServe,
} from './serve.js';
export type * from './types.js';
