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

export function createSite(options?: { epoch?: number; role?: SiteRole }): FederationSite;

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
