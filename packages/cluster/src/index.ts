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
export { ACCESS_REPLICA_KINDS, createAccessReplicaEntry, createAccessControl } from './access.js';
export { CLUSTER_HTTP_DEFAULTS, createClusterServer } from './http.js';
export {
  SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig, resolveServeOptions,
  loadTlsMaterial, startServe,
} from './serve.js';
export type * from './types.js';
