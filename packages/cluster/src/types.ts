// Public structural types for @agentix-e/operon-cluster.
// Runtime implementations live in their own modules and re-export these names.

import type { Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import type {
  AccessDenialRecord, AccessMappings, AccessProjection, DenialLedgerEntry,
  DenialSkillLensVerdict, DenialSkillOptSignal, DenialSpan, ProtectedResourceInput,
} from '@agentix-e/operon-specs';

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface ProblemDocument {
  readonly type: 'about:blank';
  readonly title: string;
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly engineWriteDelta: 0;
}

export interface Envelope<T = unknown> {
  readonly results: readonly T[];
  readonly applied: number;
  readonly degraded: boolean;
  readonly checks: Record<string, unknown>;
  readonly explain: Record<string, unknown>;
}

export interface Principal {
  readonly sub: string;
  readonly tenant: string | null;
  readonly scopes: readonly string[];
}

export interface PrincipalCandidate {
  readonly sub?: unknown;
  readonly tenant?: unknown;
  readonly scopes?: unknown;
}

export type VerifyResult = Principal | PrincipalCandidate | null | undefined;

export type Verify = (token: string) => VerifyResult | Promise<VerifyResult>;

export interface FencingToken {
  readonly term: number;
  readonly index: number;
}

export interface FenceAdmission {
  readonly admitted: true;
  readonly token: FencingToken | null;
  readonly highest: FencingToken | null;
}

export interface ClusterFence {
  admit(raw: unknown, context?: string): FenceAdmission;
  highest(): FencingToken | null;
}

export interface ClusterFenceOptions {
  readonly initial?: string | FencingToken | null | undefined;
  readonly requireToken?: boolean | undefined;
}

export interface StoredReply {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Envelope<unknown>;
}

export interface IdempotencyEntryInput {
  readonly key: string;
  readonly digest: string;
}

export interface IdempotencyDecision {
  readonly replay: StoredReply | null;
  readonly entered: boolean;
}

export interface IdempotencyStore {
  enter(input: IdempotencyEntryInput): IdempotencyDecision;
  complete(key: string, response: StoredReply): StoredReply;
  abort(key: string): boolean;
  readonly size: number;
}

export interface IdempotencyStoreOptions {
  readonly ttl?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface ClusterRoute {
  readonly method: string;
  readonly path: string;
  readonly operation: string;
  readonly scope: string;
  readonly write: boolean;
  readonly idempotent: boolean;
  readonly tenantScoped: boolean;
}

export interface RouteMatch {
  readonly route: ClusterRoute;
  readonly params: Record<string, string>;
}

export interface SplitTarget {
  readonly pathname: string;
  readonly query: Record<string, string>;
  readonly queryString: string;
}

export interface StreamEvent {
  readonly seq: number;
  readonly type: string;
  readonly data?: unknown;
}

export interface ClusterRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, unknown> | undefined;
  readonly body?: unknown;
}

export interface ClusterResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

export interface PortContext {
  readonly route: ClusterRoute;
  readonly params: Record<string, string>;
  readonly query: Record<string, string>;
  readonly body: unknown;
  readonly headers: Record<string, unknown>;
  readonly principal: Principal;
  readonly expectedLsn: number | null;
  readonly idempotencyKey: string | null;
}

export type PortHandler = (context: PortContext) => unknown;

export interface ClusterOptions {
  readonly ports?: Readonly<Record<string, Readonly<Record<string, PortHandler>>>> | undefined;
  readonly verify?: Verify | undefined;
  readonly position?: (() => number | Promise<number>) | undefined;
  readonly multiTenant?: boolean | undefined;
  readonly idempotency?: IdempotencyStore | undefined;
  readonly fence?: ClusterFence | undefined;
  /**
   * Optional RFC 9728 protected-resource description served at
   * `GET /.well-known/oauth-protected-resource`. When `scopesSupported` is
   * omitted the document advertises the cluster scope catalogue (`SCOPES`).
   */
  readonly protectedResource?: ProtectedResourceInput | null | undefined;
}

export interface Cluster {
  handle(request: ClusterRequest): Promise<ClusterResponse>;
}

export type AccessMappingRevision = AccessMappings;

export interface AccessPublishResult {
  readonly duplicate: boolean;
  readonly mapping: AccessMappingRevision;
  readonly revisionCount: number;
}

export interface AccessMappingListEntry {
  readonly id: string;
  readonly revisionCount: number;
  readonly latest: AccessMappingRevision;
}

export interface AccessMappingList {
  readonly mappings: ReadonlyArray<AccessMappingListEntry>;
  readonly count: number;
}

export interface AccessRevisionList {
  readonly id: string;
  readonly revisions: ReadonlyArray<AccessMappingRevision>;
}

export interface AccessControlContext {
  readonly params: Record<string, string>;
  readonly query: Record<string, string>;
  readonly body: unknown;
  readonly principal: Principal;
}

export interface AccessDenialRecordResult {
  readonly recordId: string;
  readonly duplicate: boolean;
  readonly seq: number;
  readonly digest: string;
}

export interface AccessDenialList {
  readonly count: number;
  readonly entries: readonly DenialLedgerEntry[];
  readonly head: DenialLedgerEntry | null;
  readonly verified: boolean;
}

export interface AccessDenialReplayFound {
  readonly found: true;
  readonly recordId: string;
  readonly record: AccessDenialRecord;
  readonly seq: number;
  readonly digest: string;
  readonly verified: boolean;
  readonly span: DenialSpan;
  readonly skillOptSignal: DenialSkillOptSignal;
  readonly skillLensVerdict: DenialSkillLensVerdict;
}

export interface AccessDenialReplayMissing {
  readonly found: false;
  readonly recordId: string;
  readonly verified: boolean;
}

export type AccessDenialReplay = AccessDenialReplayFound | AccessDenialReplayMissing;

export interface AccessControlStats {
  readonly mappings: number;
  readonly revisions: number;
  readonly denials: number;
  readonly cacheEntries: number;
}

export type AccessReplicaKind = 'AccessMappingRecorded' | 'PreplanDenied';

export interface AccessReplicaEntry {
  readonly kind: AccessReplicaKind;
  readonly idemKey: string;
  readonly runId: string | null;
  readonly taskPath: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly digest: string;
}

export interface AccessReplicaApplyResult {
  readonly kind: AccessReplicaKind;
  readonly idemKey: string;
  readonly duplicate: boolean;
  readonly digest: string;
  readonly seq: number;
}

export interface AccessControlOptions {
  readonly decide: (request: {
    subject: unknown; action: string; resource: unknown; context: Record<string, unknown>;
  }) => unknown;
  readonly isSuperAdmin?: ((principal: Principal | null, operation: string) => boolean) | undefined;
  readonly onEvent?: ((event: Record<string, unknown>) => void) | undefined;
}

export interface AccessControl {
  publishMapping(input: unknown, principal?: Principal | null): AccessPublishResult;
  listMappings(): AccessMappingList;
  listRevisions(id: string): AccessRevisionList;
  simulate(input: unknown): AccessProjection;
  recordDenial(record: AccessDenialRecord): AccessDenialRecordResult;
  applyReplica(entry: unknown): AccessReplicaApplyResult;
  listDenials(): AccessDenialList;
  replayDenial(recordId: string, options?: Record<string, unknown> | null): AccessDenialReplay;
  stats(): AccessControlStats;
  readonly ports: Readonly<Record<string, (context: AccessControlContext) => unknown>>;
}

export interface ClusterTlsMaterial {
  readonly key: string;
  readonly cert: string;
  readonly ca: string | null;
}

export interface TlsPaths {
  readonly key: string;
  readonly cert: string;
  readonly ca: string | null;
}

export interface BoundAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface ClusterServer {
  readonly server: HttpServer | HttpsServer;
  listen(): Promise<BoundAddress>;
  close(): Promise<void>;
  closeNow(): Promise<void>;
}

export interface ClusterServerOptions {
  readonly cluster?: Pick<Cluster, 'handle'> | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly tls?: unknown;
  readonly maxBodyBytes?: number | undefined;
}

export interface ServeArgs {
  readonly config: string | null;
  readonly overrides: Readonly<Record<string, string>>;
}

export interface ServeEnv {
  readonly host?: unknown;
  readonly port?: unknown;
  readonly shutdownTimeoutMs?: unknown;
  readonly tlsKey?: unknown;
  readonly tlsCert?: unknown;
  readonly tlsCa?: unknown;
}

export interface ResolveServeOptionsInput {
  readonly overrides?: unknown;
  readonly env?: unknown;
  readonly file?: unknown;
}

export interface ServeOptions {
  readonly host: string;
  readonly port: number;
  readonly shutdownTimeoutMs: number;
  readonly tls: TlsPaths | null;
}

export interface ServeServer {
  listen(): Promise<BoundAddress>;
  close(): Promise<void> | void;
  closeNow(): Promise<void> | void;
}

export interface ServeSignalSource {
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

export interface ServeStdout {
  write(chunk: string): unknown;
}

export interface StartServeInput {
  readonly service?: unknown;
  readonly server?: unknown;
  readonly options?: unknown;
  readonly signals?: unknown;
  readonly stdout?: unknown;
}

export interface ServeStopped {
  readonly signal: string;
  readonly forced: boolean;
}

export interface StartedServe {
  readonly service: string;
  readonly address: BoundAddress;
  readonly stopped: Promise<ServeStopped>;
}
