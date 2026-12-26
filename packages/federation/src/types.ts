// @agentix-e/operon-federation -- public structure types.

import type { ProtectedResourceInput } from '@agentix-e/operon-specs';

export interface FederationReference {
  readonly epoch: number;
  readonly lsn: number;
  readonly contentDigest: string;
  readonly digest: string;
}

export interface ReferenceInput {
  readonly epoch: number;
  readonly lsn: number;
  readonly content: unknown;
}

export interface DecisionParity {
  readonly agree: true;
  readonly left: string;
  readonly right: string;
}

export type SiteRole = 'home' | 'mirror';

export interface SiteProjection {
  readonly role: SiteRole;
  readonly epoch: number;
  readonly maxEpoch: number;
  readonly lsn: number;
}

export interface SiteEntry {
  readonly reference: Readonly<FederationReference>;
  readonly content: unknown;
}

export interface AcceptOutcome {
  readonly applied: boolean;
  readonly duplicate: boolean;
  readonly lsn: number;
  readonly watermark: number;
}

export interface FederationSite {
  read(): Readonly<SiteProjection>;
  append(content: unknown): Readonly<FederationReference>;
  accept(reference: unknown, content: unknown): Readonly<AcceptOutcome>;
  entries(): ReadonlyArray<Readonly<SiteEntry>>;
  assumeHome(epoch: number): Readonly<SiteProjection>;
  assumeMirror(maxEpoch: number): Readonly<SiteProjection>;
}

export interface SiteOptions {
  epoch?: number;
  role?: SiteRole;
  file?: string | null;
}

export interface ReplicationSummary {
  readonly transferred: number;
  readonly blocked: boolean;
  readonly watermark: number;
  readonly homeLsn: number;
}

export interface EdgeProjection {
  readonly role: SiteRole;
  readonly epoch: number;
  readonly mirrorEpoch: number;
  readonly maxEpoch: number;
  readonly lsn: number;
  readonly watermark: number;
  readonly homeLsn: number;
  readonly partitioned: boolean;
  readonly degraded: boolean;
}

export interface PromotionResult {
  readonly epoch: number;
  readonly lsn: number;
}

export interface PartitionProjection {
  readonly partitioned: boolean;
}

export interface HlcStamp {
  readonly wallTime: bigint;
  readonly logical: number;
  readonly nodeId: string;
}

export interface CarriageStamp extends HlcStamp {
  readonly key: string;
}

export interface CausalState extends CarriageStamp {
  readonly home: string;
  readonly epoch: number;
}

export interface CausalClock {
  tick(): Readonly<CarriageStamp>;
  observe(remote: HlcStamp): Readonly<CarriageStamp>;
  compare(left: HlcStamp, right: HlcStamp): number;
}

export interface FederationEdge {
  write(content: unknown): Readonly<FederationReference>;
  replicate(): Readonly<ReplicationSummary>;
  setPartition(value: boolean): Readonly<PartitionProjection>;
  promote(nextEpoch: number): Readonly<PromotionResult>;
  read(): Readonly<EdgeProjection>;
  causal(): Readonly<CausalState>;
  observe(remote: HlcStamp): Readonly<CausalState>;
}

export interface FederationOptions {
  home: FederationSite;
  mirror: FederationSite;
  nodeId?: string;
  clock?: CausalClock;
}

export interface CausalClockOptions {
  nodeId?: string;
  initialWall?: bigint | null;
  initialLogical?: number;
}

export interface StampCoordinates {
  readonly home: string;
  readonly epoch: number;
}

export interface SiteFenceState {
  readonly home: string;
  readonly epoch: number;
  readonly promotions: number;
}

export interface SiteFenceOptions {
  readonly home: string;
  readonly epoch: number;
}

export interface SiteFence {
  admit(stamp: StampCoordinates): Readonly<StampCoordinates>;
  promote(nextHome: string, nextEpoch: number): Readonly<SiteFenceState>;
  state(): Readonly<SiteFenceState>;
}

export interface FederationTlsMaterial {
  readonly key: string;
  readonly cert: string;
  readonly ca: string | null;
}

export interface FederationServerOptions {
  site?: FederationSite;
  host?: string;
  port?: number;
  tls?: Partial<FederationTlsMaterial> | null;
  maxBodyBytes?: number;
  /** The host's agent delegate port, mounted at POST /federation/agent/delegate. */
  readonly agentDelegate?: unknown;
  /**
   * Optional RFC 9728 protected-resource description served at
   * `GET /.well-known/oauth-protected-resource` for discovery metadata.
   */
  readonly protectedResource?: ProtectedResourceInput | null;
  /**
   * Optional `{ backend }` composed with `createFederationMemory`; omitted
   * routes use the site-log backend so memory replicates with the site log.
   */
  readonly memory?: unknown;
}

export interface BoundAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface FederationHttpServer {
  readonly server: import('node:http').Server | import('node:https').Server;
  listen(): Promise<BoundAddress>;
  close(): Promise<void>;
  closeNow(): Promise<void>;
}

export interface ServeArgs {
  readonly config: string | null;
  readonly overrides: Readonly<Record<string, string>>;
}

export interface ServeTlsPaths {
  readonly key: string;
  readonly cert: string;
  readonly ca: string | null;
}

export interface ServeOptions {
  readonly host: string;
  readonly port: number;
  readonly shutdownTimeoutMs: number;
  readonly role: SiteRole;
  readonly epoch: number;
  readonly file: string | null;
  readonly tls: Readonly<ServeTlsPaths> | null;
}

export interface ResolveServeOptionsInput {
  overrides?: Record<string, unknown> | undefined;
  env?: Record<string, unknown> | undefined;
  file?: Record<string, unknown> | null | undefined;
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
  readonly service?: string;
  readonly server?: ServeServer;
  readonly options?: Pick<ServeOptions, 'shutdownTimeoutMs'>;
  readonly signals?: ServeSignalSource | undefined;
  readonly stdout?: ServeStdout | undefined;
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
