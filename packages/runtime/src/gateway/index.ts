// the gateway engine inside @agentix-e/operon-runtime -- export surface.
//
// Observability: OBSERVABILITY_ROUTE, OBSERVABILITY_ERRORS, isObservabilityPort
// Views:    ViewRegistry, VIEW_ERRORS
// Renderer: arbitrate, ARBITER_ERRORS, RENDER_CAPABILITIES
// Bus:      LinkageBus, BUS_ERRORS
// Actions:  createActionPath, createDispatcher, ACTION_ERRORS, redactHeaders, subjectFromSession
// Stream:   Gateway (incl. settle), foldEvents, STREAM_ERRORS, GATEWAY_ROUTES,
//           DRAFT_ERRORS, DRAFT_KEY_MAX, DRAFT_VALUE_MAX
// HTTP:     GATEWAY_HTTP_DEFAULTS, createGatewayServer, encodeFrame, encodeStream
// Remote:   createRemoteAgentDelegate, REMOTE_DELEGATE_DEFAULTS
// Pool:     createPooledAgentDelegate, POOLED_DELEGATE_DEFAULTS, POOLED_DELEGATE_STRATEGIES
// Serve:    SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig,
//           resolveServeOptions, loadTlsMaterial, startServe
// Content:  canonical, digestOf

export { canonical, digestOf } from './hash.js';
export { ViewRegistry, VIEW_ERRORS } from './views.js';
export type { ViewDescriptor, ViewRegistration, ViewSnapshot, SnapshotInput, ProjectInput } from './views.js';
export { LinkageBus, BUS_ERRORS } from './bus.js';
export type { BusEvent, SubscribeInput, PublishInput } from './bus.js';
export { arbitrate, ARBITER_ERRORS, RENDER_CAPABILITIES } from './arbitrate.js';
export type { Renderer, ArbitrateInput, ArbitrationResult, LosingRenderer } from './arbitrate.js';
export {
  OBSERVABILITY_ROUTE, OBSERVABILITY_STREAM_ROUTE, OBSERVABILITY_ERRORS, isObservabilityPort,
  isObservabilityStreamUpdate, isObservabilityWatch,
} from './observability.js';
export type {
  ObservabilityPort, ObservabilityWatch, ObservabilityStreamUpdate,
} from './observability.js';
export { subjectFromSession } from './subject.js';
export type { Subject } from './subject.js';
export { createActionPath, createDispatcher, ACTION_ERRORS, redactHeaders } from './actions.js';
export type {
  Frame, Decision, ActionRequest, ActionResponse, ActionPostInput, ActionPath, PepPort,
  DecisionSink, DecisionSource, DecisionStore, DispatchPayload, DispatchInput, DispatcherPort, Dispatcher, SessionLookup,
  ActionPathOptions, DispatcherOptions,
} from './actions.js';
export {
  Gateway, foldEvents, STREAM_ERRORS, GATEWAY_ROUTES, DRAFT_ERRORS, DRAFT_KEY_MAX, DRAFT_VALUE_MAX,
  DELEGATE_ERRORS,
} from './stream.js';
export type {
  DraftState, DraftsPort, SessionsPort, Capabilities, StreamSnapshot, SnapshotStream, ResumeStream,
  GatewayStream, GatewayRequest, GatewayResponse, GatewayOptions, OpenStreamInput, FoldableEvent,
  GatewayLiveStream, AgentDelegateRequest, AgentDelegatePort,
} from './stream.js';
export { GATEWAY_HTTP_DEFAULTS, createGatewayServer, encodeFrame, encodeStream, encodeStreamUpdate } from './http.js';
export type { BoundAddress, FrameInput, EncodableStream, GatewayLike, GatewayServerOptions, GatewayServer, LoadedTls } from './http.js';
export {
  SERVE_DEFAULTS, SERVE_SIGNALS, parseServeArgs, loadServeConfig, resolveServeOptions,
  loadTlsMaterial, startServe,
} from './serve.js';
export type {
  ParsedServeArgs, TlsPaths, ServeOptions, ServeServer, ServeSignals, ServeStdout, StartServeInput, ServeRunning,
} from './serve.js';
export {
  createRemoteAgentDelegate, REMOTE_DELEGATE_DEFAULTS,
} from './remote-delegate.js';
export type { RemoteAgentDelegateOptions, RemoteDelegateTls } from './remote-delegate.js';
export {
  createPooledAgentDelegate, POOLED_DELEGATE_DEFAULTS, POOLED_DELEGATE_STRATEGIES,
} from './pool.js';
export type {
  PooledDelegateWorker, PooledDelegateOptions, PooledDelegateStrategy, PooledDelegateWorkerStats,
  PooledDelegateStats, PooledAgentDelegate,
} from './pool.js';
