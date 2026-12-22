// @agentix-e/operon-cluster -- public export surface.
//
// Errors:   ClusterError, CLUSTER_ERRORS, PROBLEM_STATUS, PROBLEM_CONTENT_TYPE,
//           RETRYABLE_CODES, problemOf
// Content:  canonical, digestOf
// Envelope: ENVELOPE_KEYS, createEnvelope, isEnvelope
// Auth:     SCOPES, readHeader, authenticate, authorize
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
} from './errors.mjs';
export { canonical, digestOf } from './hash.mjs';
export { ENVELOPE_KEYS, createEnvelope, isEnvelope } from './envelope.mjs';
export { SCOPES, readHeader, authenticate, authorize } from './auth.mjs';
export { readExpectedLsn } from './cas.mjs';
export { createIdempotencyStore } from './idempotency.mjs';
export { CLUSTER_ROUTES, resolveRoute, splitTarget } from './routes.mjs';
export { parseCursor, resumeEvents, encodeSseFrame, encodeSseEvents } from './sse.mjs';
export { FENCING_TOKEN_HEADER, parseClusterFencingToken, createClusterFence } from './fence.mjs';
export { createCluster } from './cluster.mjs';
export { createAccessControl } from './access.mjs';
export { CLUSTER_HTTP_DEFAULTS, createClusterServer } from './http.mjs';
export {
  SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig, resolveServeOptions,
  loadTlsMaterial, startServe,
} from './serve.mjs';
