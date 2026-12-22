// @agentix-e/operon-cluster -- public type declarations.

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export const CLUSTER_ERRORS: Readonly<Record<string, string>>;
export const PROBLEM_STATUS: Readonly<Record<string, number>>;
export const PROBLEM_CONTENT_TYPE: 'application/problem+json';
export const RETRYABLE_CODES: ReadonlySet<string>;

export class ClusterError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>);
}

export interface ProblemDocument {
  readonly type: 'about:blank';
  readonly title: string;
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly engineWriteDelta: 0;
}

export function problemOf(input: unknown): ProblemDocument;
export function canonical(value: unknown): string;
export function digestOf(value: unknown): string;

export const ENVELOPE_KEYS: readonly ['results', 'applied', 'degraded', 'checks', 'explain'];

export interface Envelope<T = unknown> {
  readonly results: readonly T[];
  readonly applied: number;
  readonly degraded: boolean;
  readonly checks: Record<string, unknown>;
  readonly explain: Record<string, unknown>;
}

export function createEnvelope<T = unknown>(input: Envelope<T>): Envelope<T>;
export function isEnvelope(value: unknown): boolean;

export const SCOPES: readonly ['read', 'admin', 'audit', 'platform'];
export function readHeader(headers: unknown, name: string): string | undefined;

export interface Principal {
  readonly sub: string;
  readonly tenant: string | null;
  readonly scopes: readonly string[];
}

export function authenticate(headers: unknown, options: {
  verify?: (token: string) => Principal | null | Promise<Principal | null>;
}): Promise<Principal>;
export function authorize(principal: Principal, route: ClusterRoute, context: {
  headers: unknown;
  params: Record<string, string>;
  multiTenant: boolean;
}): Principal;

export function readExpectedLsn(body: unknown): number | null;

export const FENCING_TOKEN_HEADER: 'x-operon-fencing-token';

export interface ClusterFence {
  admit(raw: unknown, context?: string): Readonly<{
    admitted: true;
    token: { term: number; index: number } | null;
    highest: { term: number; index: number } | null;
  }>;
  highest(): { term: number; index: number } | null;
}

export function parseClusterFencingToken(value: unknown): Readonly<{ term: number; index: number }>;
export function createClusterFence(options?: {
  initial?: string | { term: number; index: number } | null;
  requireToken?: boolean;
}): ClusterFence;

export interface IdempotencyDecision {
  readonly replay: { status: number; headers: Record<string, string>; body: Envelope } | null;
  readonly entered: boolean;
}

export interface IdempotencyStore {
  enter(input: { key: string; digest: string }): IdempotencyDecision;
  complete(key: string, response: { status: number; headers: Record<string, string>; body: Envelope }): unknown;
  abort(key: string): boolean;
  readonly size: number;
}

export function createIdempotencyStore(options?: { ttl?: number; now?: () => number }): IdempotencyStore;

export interface ClusterRoute {
  readonly method: string;
  readonly path: string;
  readonly operation: string;
  readonly scope: string;
  readonly write: boolean;
  readonly idempotent: boolean;
  readonly tenantScoped: boolean;
}

export const CLUSTER_ROUTES: readonly ClusterRoute[];
export function resolveRoute(method: string, pathname: string): { route: ClusterRoute; params: Record<string, string> };
export function splitTarget(target: string): {
  pathname: string;
  query: Record<string, string>;
  queryString: string;
};

export function parseCursor(headers: unknown): number | null;
export function resumeEvents(events: ReadonlyArray<unknown>, cursor: number | null): ReadonlyArray<{
  seq: number; type: string; data?: JsonValue;
}>;
export function encodeSseFrame(event: { seq: number; type: string; data?: unknown }): string;
export function encodeSseEvents(events: ReadonlyArray<{ seq: number; type: string; data?: unknown }>): string;

export interface ClusterRequest {
  method: string;
  path: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: unknown;
}

export interface ClusterResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface Cluster {
  handle(request: ClusterRequest): Promise<ClusterResponse>;
}

export function createCluster(options?: {
  ports?: Record<string, Record<string, (context: {
    route: ClusterRoute;
    params: Record<string, string>;
    query: Record<string, string>;
    body: unknown;
    headers: Record<string, unknown>;
    principal: Principal;
    expectedLsn: number | null;
    idempotencyKey: string | null;
  }) => unknown>>;
  verify?: (token: string) => Principal | null | Promise<Principal | null>;
  position?: () => number | Promise<number>;
  multiTenant?: boolean;
  idempotency?: IdempotencyStore;
  fence?: ClusterFence;
}): Cluster;

export interface AccessMappingRevision {
  id: string;
  revision: number;
  mappingsDigest: string;
  policiesDigest: string;
  assignmentsDigest: string;
}

export interface AccessControlContext {
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
  principal: Principal;
}

export interface AccessControl {
  publishMapping(input: AccessMappingRevision, principal?: Principal | null): {
    duplicate: boolean; mapping: AccessMappingRevision; revisionCount: number;
  };
  listMappings(): {
    mappings: ReadonlyArray<{ id: string; revisionCount: number; latest: AccessMappingRevision }>;
    count: number;
  };
  listRevisions(id: string): { id: string; revisions: ReadonlyArray<AccessMappingRevision> };
  simulate(input: {
    subject: unknown; catalog: unknown; mappings?: AccessMappingRevision;
    mappingId?: string; mappingRevision?: number; context?: Record<string, unknown>;
  }): {
    subjectDigest: string; mappingsDigest: string; catalogDigest: string; accessDigest: string;
    visible: { tools: readonly string[]; skills: readonly string[]; resources: readonly string[] };
    visibleItems: ReadonlyArray<unknown>;
    excluded: ReadonlyArray<unknown>;
  };
  recordDenial(record: unknown): { recordId: string; duplicate: boolean; seq: number; digest?: string };
  listDenials(): { count: number; entries: readonly unknown[]; head: unknown | null; verified: boolean };
  replayDenial(recordId: string, options?: Record<string, unknown> | null): Record<string, unknown>;
  stats(): { mappings: number; revisions: number; denials: number; cacheEntries: number };
  ports: Record<string, (context: AccessControlContext) => unknown>;
}

export function createAccessControl(options: {
  decide: (request: {
    subject: unknown; action: string; resource: unknown; context: Record<string, unknown>;
  }) => unknown;
  isSuperAdmin?: (principal: Principal | null, operation: string) => boolean;
  onEvent?: (event: Record<string, unknown>) => void;
}): AccessControl;

export interface TlsMaterial { key: string; cert: string; ca?: string | null }
export interface TlsPaths { key: string; cert: string; ca: string | null }

export const CLUSTER_HTTP_DEFAULTS: Readonly<{ host: string; port: number; maxBodyBytes: number }>;
export function createClusterServer(options: {
  cluster: Cluster; host?: string; port?: number; tls?: TlsMaterial | null; maxBodyBytes?: number;
}): {
  server: unknown;
  listen(): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
  closeNow(): Promise<void>;
};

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
