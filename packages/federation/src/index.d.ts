// @agentix-e/operon-federation -- type declarations.

export const FEDERATION_ERRORS: Readonly<{
  REFERENCE_INVALID: 'E_FEDERATION_REFERENCE_INVALID';
  NOT_HOME: 'E_FEDERATION_NOT_HOME';
  NOT_MIRROR: 'E_FEDERATION_NOT_MIRROR';
  EPOCH_FENCED: 'E_FEDERATION_EPOCH_FENCED';
  PROMOTION: 'E_FEDERATION_PROMOTION';
  REPLICATION_CONFLICT: 'E_FEDERATION_REPLICATION_CONFLICT';
  SEQUENCE: 'E_FEDERATION_SEQUENCE';
  PARITY: 'E_FEDERATION_PARITY';
  SCHEMA: 'E_FEDERATION_SCHEMA';
  JOB_INVALID: 'E_FEDERATION_JOB_INVALID';
}>;

export class FederationError extends Error {
  constructor(code: string, message: string, details?: Record<string, unknown>);
  readonly code: string;
  readonly details: Record<string, unknown>;
}

export function canonical(value: unknown): string;
export function hash(value: unknown): string;

export interface FederationReference {
  readonly epoch: number;
  readonly lsn: number;
  readonly contentDigest: string;
  readonly digest: string;
}

export interface DecisionParity {
  readonly agree: true;
  readonly left: string;
  readonly right: string;
}

export function createReference(input: { epoch: number; lsn: number; content: unknown }): Readonly<FederationReference>;
export function verifyReference(reference: unknown): Readonly<FederationReference>;
export function decisionDigest(decision: unknown): string;
export function assertParity(left: unknown, right: unknown): Readonly<DecisionParity>;

export type SiteRole = 'home' | 'mirror';
export const SITE_ROLES: readonly ['home', 'mirror'];
export const SITE_CONTRACT: readonly ['read', 'append', 'accept', 'entries', 'assumeHome', 'assumeMirror'];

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

export function createSite(options?: { epoch?: number; role?: SiteRole; file?: string | null }): FederationSite;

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

export interface FederationEdge {
  write(content: unknown): Readonly<FederationReference>;
  replicate(): Readonly<ReplicationSummary>;
  setPartition(value: boolean): Readonly<{ partitioned: boolean }>;
  promote(nextEpoch: number): Readonly<PromotionResult>;
  read(): Readonly<EdgeProjection>;
  causal(): Readonly<CarriageStamp & { home: string; epoch: number }>;
  observe(remote: CarriageStamp): Readonly<CarriageStamp & { home: string; epoch: number }>;
}

export interface CarriageStamp {
  readonly wallTime: bigint;
  readonly logical: number;
  readonly nodeId: string;
  readonly key: string;
}

export interface SiteFenceState {
  readonly home: string;
  readonly epoch: number;
  readonly promotions: number;
}

export interface SiteFence {
  admit(stamp: { home: string; epoch: number }): Readonly<{ home: string; epoch: number }>;
  promote(nextHome: string, nextEpoch: number): Readonly<SiteFenceState>;
  state(): Readonly<SiteFenceState>;
}

export interface CausalClock {
  tick(): Readonly<CarriageStamp>;
  observe(remote: CarriageStamp): Readonly<CarriageStamp>;
  compare(left: CarriageStamp, right: CarriageStamp): number;
}

export function createSiteFence(options: { home: string; epoch: number }): SiteFence;
export function createCausalClock(options?: {
  nodeId?: string;
  initialWall?: bigint | null;
  initialLogical?: number;
}): CausalClock;

export function createFederation(options: {
  home: FederationSite;
  mirror: FederationSite;
  nodeId?: string;
  clock?: CausalClock;
}): FederationEdge;

export const FEDERATION_HTTP_DEFAULTS: Readonly<{ host: string; port: number; maxBodyBytes: number }>;
export const FEDERATION_HTTP_ROUTES: readonly string[];
export interface FederationSite {
  readonly read: () => Readonly<Record<string, unknown>>;
  readonly append: (content: unknown) => Readonly<Record<string, unknown>>;
  readonly accept: (reference: unknown, content: unknown) => Readonly<Record<string, unknown>>;
  readonly entries: () => readonly unknown[];
  readonly assumeHome: (epoch: number) => Readonly<Record<string, unknown>>;
  readonly assumeMirror: (maxEpoch: number) => Readonly<Record<string, unknown>>;
}
export interface FederationTlsMaterial {
  readonly key: string;
  readonly cert: string;
  readonly ca: string | null;
}
export interface FederationHttpServer {
  readonly server: import('node:http').Server | import('node:https').Server;
  listen(): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
  closeNow(): Promise<void>;
}
export function createFederationServer(options?: {
  site: FederationSite;
  host?: string;
  port?: number;
  tls?: Partial<FederationTlsMaterial> | null;
  maxBodyBytes?: number;
}): FederationHttpServer;

export const SERVE_DEFAULTS: Readonly<{
  host: string; port: number; shutdownTimeoutMs: number; role: 'home' | 'mirror'; epoch: number;
  file: string | null;
}>;
export const SERVE_SIGNALS: readonly ['SIGTERM', 'SIGINT'];
export interface ServeArgs {
  readonly config: string | null;
  readonly overrides: Readonly<Record<string, string>>;
}
export function parseServeArgs(argv?: readonly string[]): ServeArgs;
export function loadServeConfig(path: string): Record<string, unknown>;
export interface ServeOptions {
  readonly host: string;
  readonly port: number;
  readonly shutdownTimeoutMs: number;
  readonly role: 'home' | 'mirror';
  readonly epoch: number;
  readonly file: string | null;
  readonly tls: Readonly<{ key: string; cert: string; ca: string | null }> | null;
}
export function resolveServeOptions(input?: {
  overrides?: Record<string, string>;
  env?: Record<string, string | undefined>;
  file?: Record<string, unknown> | null;
}): ServeOptions;
export function loadTlsMaterial(tls?: { key?: string; cert?: string; ca?: string | null } | null): FederationTlsMaterial | null;
export function startServe(input?: {
  service: string;
  server: Pick<FederationHttpServer, 'listen' | 'close' | 'closeNow'>;
  options: Pick<ServeOptions, 'shutdownTimeoutMs'>;
  signals?: Pick<NodeJS.Process, 'on' | 'off'>;
  stdout?: Pick<NodeJS.WritableStream, 'write'>;
}): Promise<{
  readonly service: string;
  readonly address: { host: string; port: number; url: string };
  readonly stopped: Promise<Readonly<{ signal: string; forced: boolean }>>;
}>;
