// @agentix-e/operon-gateway -- private gateway package type declarations.

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export function canonical(value: unknown): string;
export function digestOf(value: unknown): string;

export const VIEW_ERRORS: Readonly<{
  DESCRIPTOR: 'E_GATEWAY_DESCRIPTOR_INVALID';
  UNKNOWN: 'E_GATEWAY_VIEW_UNKNOWN';
  REDACTION: 'E_GATEWAY_REDACTION_INVALID';
}>;

export interface ViewDescriptor {
  readonly viewId: string;
  readonly kind: string;
  readonly applicable: (state: unknown) => boolean;
  readonly project: (input: { state: unknown; lsn: number }) => unknown;
  readonly redact: string[];
}

export interface ViewSnapshot {
  viewId: string;
  lsn: number;
  payload: JsonValue;
  digest: string;
  omitted?: string[];
}

export class ViewRegistry {
  register(descriptor: {
    viewId: string;
    kind?: string;
    applicable?: (state: unknown) => boolean;
    project: (input: { state: unknown; lsn: number }) => unknown;
    redact?: string[];
  }): ViewDescriptor;
  readonly size: number;
  descriptors(): ViewDescriptor[];
  dispatch(state: unknown): ViewDescriptor[];
  snapshot(input: { viewId: string; state: unknown; lsn: number }): ViewSnapshot;
}

export const ARBITER_ERRORS: Readonly<{
  CONFLICT: 'E_GATEWAY_RENDERER_CONFLICT';
  CAPABILITY: 'E_GATEWAY_RENDERER_CAPABILITY';
  INPUT: 'E_GATEWAY_ARBITER_INPUT';
}>;

export const RENDER_CAPABILITIES: readonly ['patch', 'custom', 'trace'];

export interface Renderer {
  id: string;
  priority?: number;
  capabilities?: string[];
  views?: string[] | '*';
}

export interface ArbitrationResult {
  owner: string | null;
  ownerMode: 'patch' | 'snapshot';
  losers: Array<{ id: string; mode: 'snapshot'; reason: 'SECONDARY_RENDERER'; capability: string }>;
  conflict: boolean;
  reason: 'NO_RENDERER' | 'PRIORITY' | 'ONLY_CLAIMANT';
}

export function arbitrate(input: { renderers?: Renderer[]; viewId: string; strict?: boolean }): ArbitrationResult;

export const BUS_ERRORS: Readonly<{
  CLOSED: 'E_GATEWAY_BUS_CLOSED';
  SESSION: 'E_GATEWAY_SESSION_UNKNOWN';
  SUBSCRIBER: 'E_GATEWAY_SUBSCRIBER_UNKNOWN';
  CONFIG: 'E_GATEWAY_CONFIG_INVALID';
}>;

export interface BusEvent {
  seq: number;
  type: string;
  viewId?: string;
  payload?: unknown;
  [key: string]: unknown;
}

export class LinkageBus {
  constructor(options?: { capacity?: number });
  readonly capacity: number;
  readonly closed: boolean;
  readonly subscriberCount: number;
  open(sessionId: string): { sessionId: string; seq: number };
  subscribe(input: { sessionId: string; rendererId?: string; mode?: string }): { id: string; sessionId: string; rendererId: string; mode: string };
  pause(subscriberId: string): string;
  resume(subscriberId: string): string;
  unsubscribe(subscriberId: string): boolean;
  publish(input: { sessionId: string; event: Record<string, unknown> }): { seq: number; delivered: number };
  drain(subscriberId: string): { events: BusEvent[]; dropped: number; coalesced: number };
  sessions(): string[];
  close(): boolean;
}

export function subjectFromSession(session: unknown, options?: { agentId?: string }): Record<string, unknown>;

export const ACTION_ERRORS: Readonly<{
  SESSION: 'E_GATEWAY_SESSION_REQUIRED';
  SESSION_UNKNOWN: 'E_GATEWAY_SESSION_UNKNOWN';
  TOKEN: 'E_GATEWAY_TOKEN_IN_BROWSER';
  NOT_AUTHORITY: 'E_GATEWAY_NOT_AUTHORITY';
  UNWIRED: 'E_GATEWAY_ACTION_PATH_UNWIRED';
  INPUT: 'E_GATEWAY_ACTION_INPUT';
  DENIED: 'E_PERMISSION_DENIED';
  UNATTRIBUTED: 'E_ACTION_UNATTRIBUTED';
}>;

export function redactHeaders(headers?: Record<string, string>): Record<string, string>;

export interface Decision {
  effect: string;
  evaluationId?: string;
  actorScope?: string;
  action?: string;
  reason?: string | null;
  accessRequestId?: string | null;
  [key: string]: unknown;
}

export interface ActionPath {
  frames: Array<{ hop: string; payload: unknown }>;
  post(input: { headers?: Record<string, string>; body?: unknown }): { status: number; body: Record<string, unknown> };
}

export function createActionPath(input: {
  sessions: Map<string, Record<string, unknown>>;
  pep: { authorize(request: Record<string, unknown>): Decision };
  decisions: { put(decision: Decision): void; get(evaluationId: string): Decision | null | undefined };
  dispatcher: { dispatch(payload: { opId: string; actionId: string; args: unknown; evaluationId: string; actorScope: string }): Record<string, unknown> };
  frames?: Array<{ hop: string; payload: unknown }>;
}): ActionPath;

export interface Dispatcher {
  frames: Array<{ hop: string; payload: unknown }>;
  dispatch(payload?: { opId?: string; actionId?: string; args?: unknown; evaluationId?: string; actorScope?: string }): Record<string, unknown>;
}

export function createDispatcher(input: {
  decisions: { get(evaluationId: string): Decision | null | undefined };
  run?: (input: { evaluationId: string; actionId: string; args: unknown }) => Record<string, unknown>;
  frames?: Array<{ hop: string; payload: unknown }>;
}): Dispatcher;

export const DRAFT_ERRORS: Readonly<{
  UNWIRED: 'E_GATEWAY_DRAFTS_UNWIRED';
  INPUT: 'E_GATEWAY_DRAFTS_INPUT';
  LIMIT: 'E_GATEWAY_DRAFTS_LIMIT';
}>;

export const DRAFT_KEY_MAX: 240;
export const DRAFT_VALUE_MAX: 262144;

export interface DraftState {
  revision: number;
  entries: Record<string, string>;
  tombstones: Record<string, number>;
}

export interface DraftsPort {
  list(sessionId: string): DraftState | null;
  set(sessionId: string, key: string, value: string): boolean | null;
  delete(sessionId: string, key: string): boolean | null;
}

export interface SessionsPort {
  get(handle: string): unknown | null;
}

export const STREAM_ERRORS: Readonly<{
  DISABLED: 'E_GATEWAY_DISABLED';
  CONFIG: 'E_GATEWAY_CONFIG_INVALID';
  SESSION: 'E_GATEWAY_SESSION_REQUIRED';
  SESSION_UNKNOWN: 'E_GATEWAY_SESSION_UNKNOWN';
  ROUTE: 'E_GATEWAY_ROUTE_UNKNOWN';
  TOKEN: 'E_GATEWAY_TOKEN_IN_BROWSER';
  NOT_AUTHORITY: 'E_GATEWAY_NOT_AUTHORITY';
  CURSOR: 'E_GATEWAY_CURSOR_UNKNOWN';
  INTERNAL: 'E_GATEWAY_INTERNAL';
}>;

export const GATEWAY_ROUTES: readonly [
  Readonly<{ method: 'POST'; path: '/gateway/actions' }>,
  Readonly<{ method: 'GET'; path: '/gateway/stream' }>,
  Readonly<{ method: 'GET'; path: '/gateway/snapshot/{viewId}' }>,
  Readonly<{ method: 'POST'; path: '/gateway/drafts' }>,
];

export function foldEvents(events?: BusEvent[]): Record<string, unknown>;

export type Capabilities = { agent: boolean; sandbox: boolean; skills: boolean; gateway: boolean };

export interface GatewayStream {
  mode: 'snapshot' | 'resume';
  sessionId: string;
  reason?: string;
  snapshot?: { lsn: number; views: Record<string, unknown>; digest: string };
  events: BusEvent[];
}

export interface GatewayResponse {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

export class Gateway {
  constructor(input: {
    views: ViewRegistry;
    bus: LinkageBus;
    state?: unknown;
    enabled?: boolean;
    capabilities?: Capabilities | null;
    retain?: number;
    actions?: ActionPath | null;
    drafts?: DraftsPort | null;
    sessions?: SessionsPort | null;
  });
  readonly views: ViewRegistry;
  readonly bus: LinkageBus;
  readonly state: unknown;
  readonly enabled: boolean;
  readonly retain: number;
  openSession(sessionId: string): { sessionId: string };
  push(input: { sessionId: string; viewId: string; payload: unknown }): { seq: number; digest: string };
  snapshot(sessionId?: string | null): { lsn: number; views: Record<string, unknown>; digest: string };
  snapshotOf(viewId: string, sessionId?: string | null): { viewId: string; lsn: number; payload: unknown; digest: string };
  openStream(input?: { sessionId?: string; lastEventId?: string | number | null }): GatewayStream;
  handle(input?: { method?: string; path?: string; headers?: Record<string, string>; body?: unknown }): GatewayResponse;
}

export function encodeFrame(frame: { id?: number; event: string; data: unknown; retry?: number }): string;
export function encodeStream(stream: GatewayStream): string;

export interface GatewayServer {
  server: import('node:http').Server;
  listen(): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
  closeNow(): Promise<void>;
}

export interface TlsMaterial { key: string; cert: string; ca?: string | null }
export interface TlsPaths { key: string; cert: string; ca: string | null }

export const GATEWAY_HTTP_DEFAULTS: Readonly<{ host: string; port: number; maxBodyBytes: number }>;
export function createGatewayServer(input: {
  gateway: Gateway; host?: string; port?: number; tls?: TlsMaterial | null; maxBodyBytes?: number;
}): GatewayServer;

export const SERVE_DEFAULTS: Readonly<{ host: string; port: number; shutdownTimeoutMs: number }>;
export const SERVE_SIGNALS: readonly string[];
export function parseServeArgs(argv?: string[]): {
  config: string | null;
  overrides: Readonly<Record<string, string>>;
};
export function loadServeConfig(path: string): Record<string, unknown>;
export function resolveServeOptions(input?: {
  overrides?: Record<string, string | number>;
  env?: Record<string, string | undefined>;
  file?: Record<string, unknown> | null;
}): Readonly<{ host: string; port: number; shutdownTimeoutMs: number; tls: TlsPaths | null }>;
export function loadTlsMaterial(tls?: TlsPaths | null): Readonly<{ key: string; cert: string; ca: string | null }> | null;
export function startServe(input: {
  service: string;
  server: {
    listen(): Promise<{ host: string; port: number; url: string }>;
    close(): Promise<void> | void;
    closeNow(): Promise<void> | void;
  };
  options: { host: string; port: number; shutdownTimeoutMs: number };
  signals?: { on(event: string, listener: () => void): unknown; off(event: string, listener: () => void): unknown };
  stdout?: { write(chunk: string): unknown };
}): Promise<{
  service: string;
  address: { host: string; port: number; url: string };
  stopped: Promise<{ signal: string; forced: boolean }>;
}>;
